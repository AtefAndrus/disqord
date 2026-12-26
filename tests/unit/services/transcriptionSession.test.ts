import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  AuthenticationError,
  BadRequestError,
  InsufficientCreditsError,
  ModelNotServedError,
  ModelUnavailableError,
  ModerationError,
  RateLimitError,
  TimeoutError,
} from "../../../src/errors";
import type { ITranscriptionClient } from "../../../src/llm/openrouter";
import {
  describeRejectedAttachments,
  type IAttachmentInput,
  MAX_AUDIO_BYTES,
} from "../../../src/services/attachmentParser";
import type { ITranscriptionModels } from "../../../src/services/mediaModelService";
import { TranscriptionSession } from "../../../src/services/transcriptionSession";

const originalFetch = globalThis.fetch;
type Transcribe = ITranscriptionClient["transcribe"];

function audio(id: string, overrides: Partial<IAttachmentInput> = {}): IAttachmentInput {
  return {
    id,
    name: `${id}.ogg`,
    url: `https://cdn.discordapp.com/attachments/1/${id}.ogg`,
    contentType: "audio/ogg; codecs=opus",
    size: 3,
    duration: 12.4,
    ...overrides,
  };
}

const DEFAULT = "default/stt";

function sessionOf(
  transcribe: Transcribe,
  selected: string | null = null,
  models: Partial<ITranscriptionModels> = {},
  deleted?: (id: string) => boolean,
): {
  session: TranscriptionSession;
  transcribe: ReturnType<typeof mock<Transcribe>>;
} {
  const spy = mock<Transcribe>(transcribe);
  const session = new TranscriptionSession(
    { transcribe: spy },
    "42",
    selected,
    {
      transcriptionZdr: true,
      resolveTranscriptionModel: async (choice) => choice ?? DEFAULT,
      ...models,
    },
    deleted,
  );
  return { session, transcribe: spy };
}

let logged: ReturnType<typeof spyOn>[];

beforeEach(() => {
  globalThis.fetch = mock(
    async () =>
      new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "audio/ogg" } }),
  ) as unknown as typeof fetch;
  logged = (["info", "warn", "error"] as const).map((level) =>
    spyOn(console, level).mockImplementation(() => {}),
  );
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  mock.restore();
});

describe("TranscriptionSession", () => {
  test("drops a recording deleted during download", async () => {
    let deleted = false;
    globalThis.fetch = mock(async () => {
      deleted = true;
      return new Response(new Uint8Array([1]), { headers: { "content-type": "audio/ogg" } });
    }) as unknown as typeof fetch;
    const { session, transcribe } = sessionOf(
      async () => ({ text: "x" }),
      null,
      {},
      (id) => deleted && id === "m",
    );
    await session.transcribe("m", audio("a"));
    expect(deleted).toBe(true);
    expect(transcribe).not.toHaveBeenCalled();
  });

  test("checks deletion again before sending to the fallback", async () => {
    let deleted = false;
    const { session, transcribe } = sessionOf(
      async () => {
        deleted = true;
        throw new BadRequestError("x");
      },
      "chosen",
      {},
      (id) => deleted && id === "m",
    );
    await session.transcribe("m", audio("a"));
    expect(transcribe).toHaveBeenCalledTimes(1);
  });
  test("sends the recording once however often it is asked for, and reports what it cost", async () => {
    const { session, transcribe } = sessionOf(async () => ({
      text: "こんにちは",
      seconds: 12,
      cost: 0.001,
    }));
    expect(session.usage).toBeUndefined();
    expect(await session.transcribe("m", audio("a"))).toEqual({ text: "こんにちは" });
    expect(await session.transcribe("m", audio("a"))).toEqual({ text: "こんにちは" });
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(transcribe.mock.calls[0]?.[0]).toEqual({
      model: DEFAULT,
      audio: "AQID",
      format: "ogg",
      zdr: true,
    });
    expect(session.usage).toEqual({ seconds: 12, cost: 0.001 });
  });

  test("never has two requests in flight, even when asked for several at once", async () => {
    let active = 0;
    let most = 0;
    const { session } = sessionOf(async () => {
      most = Math.max(most, ++active);
      await Bun.sleep(1);
      active -= 1;
      return { text: "x", seconds: 1, cost: 0.5 };
    });
    await Promise.all(["a", "b", "c"].map((id) => session.transcribe("m", audio(id))));
    expect(most).toBe(1);
    expect(session.usage).toEqual({ seconds: 3, cost: 1.5 });
  });

  test("marks each transcript as heard, and says so when nothing was", async () => {
    const texts = ["a line", ""];
    const { session } = sessionOf(async () => ({ text: texts.shift() ?? "" }));
    expect(
      await session.transcribeAll("m", [
        audio("voice", { waveform: "AAAA" }),
        audio("file", { duration: null }),
      ]),
    ).toEqual({
      texts: [
        "[音声メッセージ 13 秒の文字起こし]\na line",
        '[音声 "file.ogg"の文字起こし]\n（話し声を聞き取れなかった）',
      ],
      rejected: [],
    });
  });

  test("a missing cost leaves the total unknown; missing seconds fall back to Discord's", async () => {
    const results = [
      { text: "x", cost: 0.1 },
      { text: "x", seconds: 5 },
    ];
    const { session } = sessionOf(async () => results.shift() ?? { text: "" });
    await session.transcribe("m", audio("a"));
    expect(session.usage).toEqual({ seconds: 12.4, cost: 0.1 });
    await session.transcribe("m", audio("b"));
    expect(session.usage).toEqual({ seconds: 17.4 });
  });

  test("says what to do when the paying key is refused, and nothing for other failures", async () => {
    const shown = async (error: Error): Promise<string> => {
      const { session } = sessionOf(async () => {
        throw error;
      });
      const { rejected } = await session.transcribeAll("m", [audio("a")]);
      return describeRejectedAttachments(rejected, "on").split("\n").at(-1) ?? "";
    };
    const failed = "- a.ogg: 音声の文字起こしに失敗しました";
    expect(await shown(new AuthenticationError("x", "キーを接続し直してください。"))).toBe(
      `${failed}。キーを接続し直してください。`,
    );
    expect(await shown(new InsufficientCreditsError("x", "クレジットが不足しています。"))).toBe(
      `${failed}。クレジットが不足しています。`,
    );
    expect(await shown(new BadRequestError("x"))).toBe(failed);
    expect(await shown(new TimeoutError("x"))).toBe(failed);
  });

  test.each([
    ["a refusal, which is not billed", new BadRequestError("SECRET-SPEECH"), undefined],
    ["a lost connection, which may be", new Error("SECRET-SPEECH"), {}],
  ])("stops at %s, and logs nothing that was said", async (_name, error, usage) => {
    const { session, transcribe } = sessionOf(async () => {
      throw error;
    });
    expect(await session.transcribeAll("m", [audio("a"), audio("b")])).toEqual({
      texts: [],
      rejected: [{ filename: "a.ogg", reason: "TRANSCRIPTION_FAILED" }],
    });
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(session.usage).toEqual(usage as never);
    const output = JSON.stringify(logged.map((spy) => spy.mock.calls));
    expect(output).toContain("Transcription failed");
    expect(output).not.toContain("SECRET-SPEECH");
  });

  test.each([
    ["a body over the limit", new Uint8Array(MAX_AUDIO_BYTES + 1), "audio/ogg", "AUDIO_TOO_LARGE"],
    ["a body that is not audio", new Uint8Array(1), "text/html", "FETCH_FAILED"],
  ])("does not send %s", async (_name, body, type, reason) => {
    globalThis.fetch = mock(
      async () => new Response(body, { headers: { "content-type": type } }),
    ) as unknown as typeof fetch;
    const { session, transcribe } = sessionOf(async () => ({ text: "x" }));
    expect(await session.transcribe("m", audio("a"))).toEqual({ error: reason as never });
    expect(transcribe).not.toHaveBeenCalled();
    expect(session.usage).toBeUndefined();
  });

  test("does not fetch a recording from outside Discord", async () => {
    const { session } = sessionOf(async () => ({ text: "x" }));
    const result = await session.transcribe("m", audio("a", { url: "https://example.com/a.ogg" }));
    expect(result).toEqual({ error: "FETCH_FAILED" });
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  describe("with a chosen model", () => {
    const CHOSEN = "demo/stt";
    const modelsOf = (transcribe: ReturnType<typeof mock<Transcribe>>): string[] =>
      transcribe.mock.calls.map(([request]) => request.model);

    test.each([
      ["400", new BadRequestError("x")],
      ["403", new ModerationError("x")],
      ["404", new ModelNotServedError("x")],
      ["503", new ModelUnavailableError("x", 503)],
    ])(
      "a refusal with %s is retried once with the default, which the rest then use",
      async (_status, error) => {
        const { session, transcribe } = sessionOf(async ({ model }) => {
          if (model === CHOSEN) throw error;
          return { text: "x", seconds: 2, cost: 0.5 };
        }, CHOSEN);
        expect(await session.transcribe("m", audio("a"))).toEqual({ text: "x" });
        expect(await session.transcribe("m", audio("b"))).toEqual({ text: "x" });
        expect(modelsOf(transcribe)).toEqual([CHOSEN, DEFAULT, DEFAULT]);
        expect(session.usage).toEqual({ seconds: 4, cost: 1 });
      },
    );

    test.each<[string, Error, object | undefined]>([
      ["401", new AuthenticationError("x"), undefined],
      ["402", new InsufficientCreditsError("x"), undefined],
      ["408", new TimeoutError("x"), undefined],
      ["429", new RateLimitError("x"), undefined],
      ["502", new ModelUnavailableError("x", 502), undefined],
      ["a lost connection", new Error("x"), {}],
    ])("%s is not retried", async (_name, error, usage) => {
      const { session, transcribe } = sessionOf(async () => {
        throw error;
      }, CHOSEN);
      expect(await session.transcribe("m", audio("a"))).toMatchObject({
        error: "TRANSCRIPTION_FAILED",
      });
      expect(modelsOf(transcribe)).toEqual([CHOSEN]);
      expect(session.usage).toEqual(usage as never);
    });

    test.each([
      [CHOSEN, [CHOSEN, DEFAULT]],
      [null, [DEFAULT]],
      [DEFAULT, [DEFAULT]],
    ])("a refused default ends it (chosen: %s)", async (selected, expected) => {
      const { session, transcribe } = sessionOf(async () => {
        throw new ModelNotServedError("x");
      }, selected);
      expect(await session.transcribe("m", audio("a"))).toEqual({
        error: "TRANSCRIPTION_FAILED",
      });
      expect(modelsOf(transcribe)).toEqual(expected);
      expect(session.usage).toBeUndefined();
    });

    test("a recording is not sent to a default that may keep it", async () => {
      const { session, transcribe } = sessionOf(
        async () => {
          throw new ModelNotServedError("x");
        },
        CHOSEN,
        { resolveTranscriptionModel: async (choice) => choice },
      );
      expect(await session.transcribe("m", audio("a"))).toEqual({ error: "TRANSCRIPTION_FAILED" });
      expect(await session.transcribe("m", audio("b"))).toEqual({ error: "TRANSCRIPTION_FAILED" });
      expect(modelsOf(transcribe)).toEqual([CHOSEN]);
    });

    test("a model withdrawn during the response is not sent the next recording", async () => {
      let withdrawn = false;
      const { session, transcribe } = sessionOf(async () => ({ text: "x" }), CHOSEN, {
        resolveTranscriptionModel: async (choice) =>
          choice === null || withdrawn ? DEFAULT : choice,
      });
      await session.transcribe("m", audio("a"));
      withdrawn = true;
      await session.transcribe("m", audio("b"));
      expect(modelsOf(transcribe)).toEqual([CHOSEN, DEFAULT]);
    });

    test("nothing is downloaded or sent when no model may be used", async () => {
      const { session, transcribe } = sessionOf(async () => ({ text: "x" }), CHOSEN, {
        resolveTranscriptionModel: async () => null,
      });
      expect(await session.transcribe("m", audio("a"))).toEqual({ error: "TRANSCRIPTION_FAILED" });
      expect(globalThis.fetch).not.toHaveBeenCalled();
      expect(transcribe).not.toHaveBeenCalled();
      expect(session.usage).toBeUndefined();
    });

    test("a stopped reply is not retried", async () => {
      const stop = new AbortController();
      const { session, transcribe } = sessionOf(async () => {
        stop.abort();
        throw new ModelNotServedError("x");
      }, CHOSEN);
      await session.transcribe("m", audio("a"), stop.signal);
      expect(modelsOf(transcribe)).toEqual([CHOSEN]);
      expect(session.usage).toBeUndefined();
    });

    test("passes on whether providers may keep the recording, and logs the model that failed", async () => {
      const { session, transcribe } = sessionOf(
        async () => {
          throw new Error("x");
        },
        CHOSEN,
        { transcriptionZdr: false },
      );
      await session.transcribe("m", audio("a"));
      expect(transcribe.mock.calls[0]?.[0].zdr).toBe(false);
      expect(JSON.stringify(logged.map((spy) => spy.mock.calls))).toContain(CHOSEN);
    });
  });
});

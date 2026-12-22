import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { BadRequestError } from "../../../src/errors";
import type { ITranscriptionClient } from "../../../src/llm/openrouter";
import { type IAttachmentInput, MAX_AUDIO_BYTES } from "../../../src/services/attachmentParser";
import {
  TRANSCRIPTION_MODEL,
  TranscriptionSession,
} from "../../../src/services/transcriptionSession";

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

function sessionOf(transcribe: Transcribe): {
  session: TranscriptionSession;
  transcribe: ReturnType<typeof mock<Transcribe>>;
} {
  const spy = mock<Transcribe>(transcribe);
  return { session: new TranscriptionSession({ transcribe: spy }, "42"), transcribe: spy };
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
      model: TRANSCRIPTION_MODEL,
      audio: "AQID",
      format: "ogg",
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
});

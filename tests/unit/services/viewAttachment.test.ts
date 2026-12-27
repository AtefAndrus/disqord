import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { IReplyRecordRepository } from "../../../src/db/repositories/replyRecord";
import type { ITranscriptionClient } from "../../../src/llm/openrouter";
import { createViewAttachmentTool } from "../../../src/llm/tools/viewAttachment";
import { ConversationWindowService } from "../../../src/services/conversationWindow";
import type {
  DiscordMessageFetchResult,
  DiscordMessageListResult,
  IDiscordMessageReader,
} from "../../../src/services/discordMessageReader";
import type { ConversationAccess } from "../../../src/services/messageAuthorization";
import { TranscriptionSession } from "../../../src/services/transcriptionSession";
import type { RawDiscordMessage } from "../../../src/utils/discordMessageNormalizer";

import { createMockMediaModels } from "../../helpers/mockFactories";

const originalFetch = globalThis.fetch;
const now = Date.parse("2026-09-22T12:00:00.000Z");

function humanWithAttachments(): RawDiscordMessage {
  return {
    id: "100",
    channel_id: "channel",
    guild_id: "guild",
    content: "two images",
    timestamp: new Date(now).toISOString(),
    author: { id: "user", username: "user", bot: false },
    components: [],
    attachments: [
      {
        id: "attachment-one",
        filename: "one.png",
        url: "https://cdn.discordapp.com/attachments/1/one.png",
        content_type: "image/png",
        size: 3,
      },
      {
        id: "attachment-two",
        filename: "two.png",
        url: "https://cdn.discordapp.com/attachments/1/two.png",
        content_type: "image/png",
        size: 3,
      },
    ],
  };
}

function records(): IReplyRecordRepository {
  return {
    deletePendingWithoutPages: mock(() => true),
    createPending: () => true,
    appendPage: () => true,
    removePage: () => true,
    finalize: () => true,
    findByTrigger: () => null,
    findByPage: () => null,
    reopenLatest: () => false,
    findLatestReply: () => null,
    listPages: () => [],
    appendGenerations: () => 0,
    listGenerations: () => [],
    markPendingFailed: () => 0,
    deleteByGuild: () => 0,
    deleteByChannel: () => 0,
    deleteGuildsNotIn: () => 0,
  };
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("view_attachment", () => {
  test("opens a numbered GIF proxy through an allowed redirect and rejects an off-CDN redirect", async () => {
    const original: RawDiscordMessage = {
      ...humanWithAttachments(),
      embeds: [
        {
          type: "gifv",
          provider: { name: "Klipy" },
          thumbnail: { proxy_url: "https://images-ext-1.discordapp.net/gif" },
        },
        {
          type: "gifv",
          provider: { name: "Other" },
          thumbnail: { proxy_url: "https://images-ext-2.discordapp.net/gif" },
        },
      ],
    };
    const reader: IDiscordMessageReader = {
      list: mock(async () => ({ status: "ok" as const, messages: [original] })),
      fetch: mock(async () => ({ status: "found" as const, message: original })),
    };
    const service = new ConversationWindowService(reader, records(), () => now);
    const context = await service.build({
      current: {
        ...original,
        id: "101",
        content: "question",
        timestamp: new Date(now + 1000).toISOString(),
      },
      guildId: "guild",
      userId: "user",
      botUserId: "bot",
      botUser: {},
      channel: {},
      historyEnabled: true,
      authorize: async () => true,
    });
    const download = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.redirect).toBe("manual");
      switch (String(input)) {
        case "https://images-ext-1.discordapp.net/gif":
          return Response.redirect("https://media.discordapp.net/gif");
        case "https://media.discordapp.net/gif":
          return new Response(new Uint8Array([1]), { headers: { "content-type": "image/gif" } });
        case "https://images-ext-2.discordapp.net/gif":
          return Response.redirect("https://outside.example/gif");
        default:
          throw new Error(`Unexpected fetch: ${input}`);
      }
    });
    globalThis.fetch = download as unknown as typeof fetch;
    if (!context) throw new Error("missing context");
    const signal = new AbortController().signal;
    expect(await context.toolContext.viewAttachment("m1", 3, "model", signal)).toEqual([
      { type: "input_image", detail: "auto", image_url: "data:image/gif;base64,AQ==" },
    ]);
    expect(await context.toolContext.viewAttachment("m1", 4, "model", signal)).toBe(
      '{"error":"attachment_unavailable"}',
    );
    expect(download.mock.calls.map(([url]) => String(url))).toEqual([
      "https://images-ext-1.discordapp.net/gif",
      "https://media.discordapp.net/gif",
      "https://images-ext-2.discordapp.net/gif",
    ]);
  });
  test.each(["response stopped", "tool timeout"])(
    "stops waiting for hanging reauthorization when aborted (%s)",
    async (cause) => {
      const original = humanWithAttachments();
      const reader: IDiscordMessageReader = {
        list: mock(
          async (): Promise<DiscordMessageListResult> => ({ status: "ok", messages: [original] }),
        ),
        fetch: mock(
          async (): Promise<DiscordMessageFetchResult> => ({ status: "found", message: original }),
        ),
      };
      const reauthorize = mock(async (): Promise<ConversationAccess> => new Promise(() => {}));
      const service = new ConversationWindowService(reader, records(), () => now);
      const context = await service.build({
        current: {
          ...original,
          id: "101",
          content: "question",
          timestamp: new Date(now + 1000).toISOString(),
        },
        guildId: "guild",
        userId: "user",
        botUserId: "bot",
        botUser: {},
        channel: {},
        historyEnabled: true,
        authorize: async () => true,
        reauthorize,
      });
      if (!context) throw new Error("missing context");
      const controller = new AbortController();
      const signal = cause === "tool timeout" ? AbortSignal.timeout(10) : controller.signal;
      const pending = context.toolContext.viewAttachment("m1", 1, "model", signal);
      expect(reauthorize).toHaveBeenCalledTimes(1);
      if (cause === "response stopped") controller.abort();
      expect(await pending).toBe('{"error":"attachment_unavailable"}');
      expect(reader.fetch).not.toHaveBeenCalled();
    },
  );

  test.each(["capability check", "message fetch"])(
    "an image is given up on after 30 seconds while the %s ignores the signal",
    async (hanging) => {
      const original = humanWithAttachments();
      const deadline = new AbortController();
      const waiting = Promise.withResolvers<void>();
      const hang = (): Promise<never> => {
        waiting.resolve();
        return new Promise(() => {});
      };
      const service = new ConversationWindowService(
        {
          list: async () => ({ status: "ok", messages: [original] }),
          fetch: async () =>
            hanging === "message fetch" ? hang() : { status: "found", message: original },
        },
        records(),
        () => now,
        async () => (hanging === "capability check" ? hang() : true),
      );
      const context = await service.build({
        current: {
          ...original,
          id: "101",
          attachments: [],
          timestamp: new Date(now + 1_000).toISOString(),
        },
        guildId: "guild",
        userId: "user",
        botUserId: "bot",
        botUser: {},
        channel: {},
        historyEnabled: true,
        authorize: async () => true,
      });
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      const spy = spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
        ms === 30_000 ? deadline.signal : timeout(ms),
      );
      try {
        const pending = context?.toolContext.viewAttachment(
          "m1",
          1,
          "model",
          new AbortController().signal,
        );
        await waiting.promise;
        deadline.abort();
        expect(await Promise.race([pending, Bun.sleep(200)])).toBe(
          '{"error":"attachment_unavailable"}',
        );
      } finally {
        spy.mockRestore();
      }
    },
  );

  test("pins the attachment ID when a fresh message reorders attachments", async () => {
    const original = humanWithAttachments();
    const reordered = {
      ...original,
      attachments: [...(original.attachments ?? [])].reverse(),
    };
    const reader: IDiscordMessageReader = {
      list: mock(
        async (): Promise<DiscordMessageListResult> => ({ status: "ok", messages: [original] }),
      ),
      fetch: mock(
        async (): Promise<DiscordMessageFetchResult> => ({ status: "found", message: reordered }),
      ),
    };
    const service = new ConversationWindowService(
      reader,
      records(),
      () => now,
      async () => true,
    );
    const context = await service.build({
      current: {
        ...original,
        id: "101",
        content: "question",
        timestamp: new Date(now + 1_000).toISOString(),
      },
      guildId: "guild",
      userId: "user",
      botUserId: "bot",
      botUser: {},
      channel: {},
      historyEnabled: true,
      authorize: async () => true,
    });
    globalThis.fetch = mock(async (input: RequestInfo | URL) => {
      expect(String(input)).toBe("https://cdn.discordapp.com/attachments/1/one.png");
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    }) as unknown as typeof fetch;

    const result = await context?.toolContext.viewAttachment(
      "m1",
      1,
      "model",
      new AbortController().signal,
    );

    expect(result).toEqual([
      {
        type: "input_image",
        detail: "auto",
        image_url: "data:image/png;base64,AQID",
      },
    ]);
    const repeated = await context?.toolContext.viewAttachment(
      "m1",
      1,
      "model",
      new AbortController().signal,
    );
    expect(repeated).toBe('{"status":"already_loaded"}');
    expect(reader.fetch).toHaveBeenCalledTimes(1);
  });

  describe("audio", () => {
    async function open(
      options: {
        enabled?: boolean;
        budget?: number;
        fresh?: Partial<NonNullable<RawDiscordMessage["attachments"]>[number]>;
        attachments?: RawDiscordMessage["attachments"];
        transcribe?: ITranscriptionClient["transcribe"];
      } = {},
    ) {
      const voice = {
        id: "voice",
        filename: "voice-message.ogg",
        url: "https://cdn.discordapp.com/attachments/1/voice-message.ogg",
        content_type: "audio/ogg",
        size: 3,
        duration_secs: 12,
        waveform: "AAAA",
      };
      const original = {
        ...humanWithAttachments(),
        attachments: [voice, ...(options.attachments ?? [])],
      };
      const service = new ConversationWindowService(
        {
          list: async () => ({ status: "ok", messages: [original] }),
          fetch: async () => ({
            status: "found",
            message: { ...original, attachments: [{ ...voice, ...options.fresh }] },
          }),
        },
        records(),
        () => now,
        async () => true,
      );
      globalThis.fetch = mock(
        async () => new Response(new Uint8Array([1]), { headers: { "content-type": "audio/ogg" } }),
      ) as unknown as typeof fetch;
      const transcribe = mock(
        options.transcribe ?? (async () => ({ text: "heard", seconds: 12, cost: 0.001 })),
      );
      const context = await service.build({
        current: {
          ...original,
          id: "101",
          attachments: [],
          timestamp: new Date(now + 1_000).toISOString(),
        },
        guildId: "guild",
        userId: "user",
        botUserId: "bot",
        botUser: {},
        channel: {},
        historyEnabled: true,
        authorize: async () => true,
        ...(options.enabled !== false && {
          transcription: new TranscriptionSession(
            { transcribe },
            "101",
            null,
            createMockMediaModels(),
          ),
        }),
      });
      if (!context) throw new Error("missing context");
      const view = (index = 1) =>
        context.toolContext.viewAttachment(
          "m1",
          index,
          "model",
          new AbortController().signal,
          options.budget,
        );
      return { first: await view(), second: await view(), transcribe, view };
    }

    test("is offered only on the condition that transcription is on", () => {
      const { description } = createViewAttachmentTool();
      expect(description).toContain("Only where audio transcription is enabled");
      expect(description.split("Only where")[0]).not.toContain("audio");
    });

    test("comes back as a transcript, once", async () => {
      const { first, second, transcribe } = await open();
      expect(first).toEqual([
        { type: "input_text", text: "[音声メッセージ 12 秒の文字起こし]\nheard" },
      ]);
      expect(second).toBe('{"status":"already_loaded"}');
      expect(transcribe).toHaveBeenCalledTimes(1);
    });

    test.each<[string, Parameters<typeof open>[0], string]>([
      ["transcription is off", { enabled: false }, "transcription_disabled"],
      ["its length would not fit", { budget: 119 }, "result_budget_exhausted"],
      ["it is too long", { fresh: { duration_secs: 301 } }, "audio_too_long"],
      ["it is too large", { fresh: { size: 8 * 1024 * 1024 + 1 } }, "attachment_too_large"],
    ])("is not transcribed when %s", async (_name, options, error) => {
      const { first, transcribe } = await open(options);
      expect(first).toBe(`{"error":"${error}"}`);
      expect(transcribe).not.toHaveBeenCalled();
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    test.each([false, true])(
      "audio in another format takes no attachment slot (transcription %p)",
      async (enabled) => {
        const midi = ["a", "b"].map((id) => ({
          id,
          filename: `${id}.mid`,
          url: `https://cdn.discordapp.com/attachments/1/${id}.mid`,
          content_type: "audio/midi",
          size: 3,
        }));
        const zip = { ...midi[0], id: "zip", filename: "a.zip", content_type: "application/zip" };
        const { view } = await open({ enabled, attachments: [...midi, zip as never] });
        for (const index of [2, 3, 4])
          expect(await view(index)).toBe('{"error":"attachment_unavailable"}');
      },
    );

    test("reports a failure and a transcript over the budget without billing twice", async () => {
      const long = await open({
        budget: 200,
        transcribe: async () => ({ text: "話".repeat(500) }),
      });
      expect([long.first, long.second]).toEqual(
        Array(2).fill('{"error":"result_budget_exhausted"}'),
      );
      const failed = await open({
        transcribe: async () => {
          throw new Error("lost");
        },
      });
      expect([failed.first, failed.second]).toEqual(
        Array(2).fill('{"error":"transcription_failed"}'),
      );
      expect(long.transcribe).toHaveBeenCalledTimes(1);
      expect(failed.transcribe).toHaveBeenCalledTimes(1);
    });
  });

  describe("video", () => {
    async function open(
      options: {
        capable?: boolean;
        budget?: number;
        contentType?: string;
        freshSize?: number;
        /** Further attachments of the same message. */
        others?: { filename: string; content_type: string }[];
      } = {},
    ) {
      const clip = {
        id: "clip",
        filename: "clip.mp4",
        url: "https://cdn.discordapp.com/attachments/1/clip.mp4",
        content_type: options.contentType ?? "video/mp4",
        size: 3,
      };
      const others = (options.others ?? []).map((other, index) => ({
        ...clip,
        ...other,
        id: `other-${index}`,
        url: `https://cdn.discordapp.com/attachments/1/${other.filename}`,
      }));
      const original = { ...humanWithAttachments(), attachments: [clip, ...others] };
      const capability = mock(async (_model: string, _kind: string) => options.capable ?? true);
      const service = new ConversationWindowService(
        {
          list: async () => ({ status: "ok", messages: [original] }),
          fetch: async () => ({
            status: "found",
            message: {
              ...original,
              attachments: [{ ...clip, size: options.freshSize ?? 3 }, ...others],
            },
          }),
        },
        records(),
        () => now,
        capability,
      );
      globalThis.fetch = mock(
        async () => new Response(new Uint8Array([1]), { headers: { "content-type": "video/mp4" } }),
      ) as unknown as typeof fetch;
      const context = await service.build({
        current: {
          ...original,
          id: "101",
          attachments: [],
          timestamp: new Date(now + 1_000).toISOString(),
        },
        guildId: "guild",
        userId: "user",
        botUserId: "bot",
        botUser: {},
        channel: {},
        historyEnabled: true,
        authorize: async () => true,
      });
      if (!context) throw new Error("missing context");
      const view = (index: number): ReturnType<typeof context.toolContext.viewAttachment> =>
        context.toolContext.viewAttachment(
          "m1",
          index,
          "model",
          new AbortController().signal,
          options.budget,
        );
      return { result: await view(1), view, capability };
    }

    test("comes back as an input_video part once the model is known to take video", async () => {
      const { result, capability } = await open();
      expect(result).toEqual([{ type: "input_video", video_url: "data:video/mp4;base64,AQ==" }]);
      expect(capability.mock.calls).toEqual([["model", "video"]]);
    });

    test("a third attachment of one response is refused", async () => {
      const { result, view } = await open({
        others: [
          { filename: "b.mp4", content_type: "video/mp4" },
          { filename: "c.mp4", content_type: "video/mp4" },
        ],
      });
      expect([result, await view(2)]).toEqual(
        Array(2).fill([{ type: "input_video", video_url: "data:video/mp4;base64,AQ==" }]),
      );
      expect(await view(3)).toBe('{"error":"attachment_limit"}');
    });

    test("leaves the attachment slots to what the model can take", async () => {
      const { result, view } = await open({
        capable: false,
        others: [
          { filename: "b.mp4", content_type: "video/mp4" },
          { filename: "a.pdf", content_type: "application/pdf" },
        ],
      });
      expect([result, await view(2)]).toEqual(
        Array(2).fill('{"error":"model_does_not_support_videos"}'),
      );
      globalThis.fetch = mock(
        async () =>
          new Response(new Uint8Array([1]), { headers: { "content-type": "application/pdf" } }),
      ) as unknown as typeof fetch;
      expect(await view(3)).toMatchObject([{ type: "input_file", filename: "a.pdf" }]);
    });

    test.each<[string, Parameters<typeof open>[0], string]>([
      ["the model takes no video", { capable: false }, "model_does_not_support_videos"],
      ["its estimate would not fit", { budget: 40_000 }, "result_budget_exhausted"],
      ["it is too large", { freshSize: 20 * 1024 * 1024 + 1 }, "attachment_too_large"],
      ["its format is not listed", { contentType: "video/x-msvideo" }, "attachment_unavailable"],
    ])("is not downloaded when %s", async (_name, options, error) => {
      const { result } = await open(options);
      expect(result).toBe(`{"error":"${error}"}`);
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });
  });

  test("rejects oversized metadata before fetching the CDN body", async () => {
    const original = humanWithAttachments();
    const firstAttachment = original.attachments?.[0];
    if (!firstAttachment) throw new Error("fixture attachment missing");
    const oversized = {
      ...original,
      attachments: [
        {
          ...firstAttachment,
          size: 8 * 1024 * 1024 + 1,
        },
      ],
    };
    const reader: IDiscordMessageReader = {
      list: mock(
        async (): Promise<DiscordMessageListResult> => ({ status: "ok", messages: [original] }),
      ),
      fetch: mock(
        async (): Promise<DiscordMessageFetchResult> => ({ status: "found", message: oversized }),
      ),
    };
    const service = new ConversationWindowService(
      reader,
      records(),
      () => now,
      async () => true,
    );
    const context = await service.build({
      current: {
        ...original,
        id: "101",
        content: "question",
        timestamp: new Date(now + 1_000).toISOString(),
      },
      guildId: "guild",
      userId: "user",
      botUserId: "bot",
      botUser: {},
      channel: {},
      historyEnabled: true,
      authorize: async () => true,
    });
    const cdnFetch = mock(async () => new Response(new Uint8Array([1]), { status: 200 }));
    globalThis.fetch = cdnFetch as unknown as typeof fetch;

    const result = await context?.toolContext.viewAttachment(
      "m1",
      1,
      "model",
      new AbortController().signal,
    );

    expect(result).toBe('{"error":"attachment_too_large"}');
    expect(cdnFetch).not.toHaveBeenCalled();
  });

  test("stops reading an attachment stream as soon as it exceeds the image limit", async () => {
    const original = humanWithAttachments();
    const firstAttachment = original.attachments?.[0];
    if (!firstAttachment) throw new Error("fixture attachment missing");
    const undersizedMetadata = {
      ...original,
      attachments: [{ ...firstAttachment, size: 1 }],
    };
    const reader: IDiscordMessageReader = {
      list: mock(
        async (): Promise<DiscordMessageListResult> => ({ status: "ok", messages: [original] }),
      ),
      fetch: mock(
        async (): Promise<DiscordMessageFetchResult> => ({
          status: "found",
          message: undersizedMetadata,
        }),
      ),
    };
    const service = new ConversationWindowService(
      reader,
      records(),
      () => now,
      async () => true,
    );
    const context = await service.build({
      current: {
        ...original,
        id: "101",
        content: "question",
        timestamp: new Date(now + 1_000).toISOString(),
      },
      guildId: "guild",
      userId: "user",
      botUserId: "bot",
      botUser: {},
      channel: {},
      historyEnabled: true,
      authorize: async () => true,
    });
    let pulls = 0;
    let chunksEnqueued = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls === 1) {
          chunksEnqueued += 1;
          controller.enqueue(new Uint8Array(8 * 1024 * 1024));
        } else if (pulls === 2) {
          chunksEnqueued += 1;
          controller.enqueue(new Uint8Array([1]));
        } else {
          return new Promise<void>(() => {});
        }
      },
      cancel() {
        cancelled = true;
      },
    });
    globalThis.fetch = mock(
      async () =>
        new Response(body, {
          status: 200,
          headers: { "content-type": "image/png" },
        }),
    ) as unknown as typeof fetch;

    const result = await context?.toolContext.viewAttachment(
      "m1",
      1,
      "model",
      new AbortController().signal,
    );

    expect(result).toBe('{"error":"attachment_too_large"}');
    expect(chunksEnqueued).toBe(2);
    expect(cancelled).toBe(true);
  });

  test.each(["before", "during"])(
    "an attachment is not given out when its message is found deleted %s the download",
    async (found) => {
      const original = humanWithAttachments();
      const reader = {
        list: async (): Promise<DiscordMessageListResult> => ({
          status: "ok",
          messages: [original],
        }),
        fetch: mock(async (): Promise<DiscordMessageFetchResult> => ({ status: "not-found" })),
      };
      const service = new ConversationWindowService(
        reader,
        records(),
        () => now,
        async () => true,
      );
      const context = await service.build({
        current: {
          ...original,
          id: "101",
          attachments: [],
          timestamp: new Date(now + 1_000).toISOString(),
        },
        guildId: "guild",
        userId: "user",
        botUserId: "bot",
        botUser: {},
        channel: {},
        historyEnabled: true,
        authorize: async () => true,
      });
      if (!context) throw new Error("missing context");
      const view = (index: number): ReturnType<typeof context.toolContext.viewAttachment> =>
        context.toolContext.viewAttachment("m1", index, "model", new AbortController().signal);
      const unavailable = '{"error":"attachment_unavailable"}';

      if (found === "before") {
        expect(await view(2)).toBe(unavailable);
        expect(await view(1)).toBe(unavailable);
        // Discord is not asked again about a message known to be gone.
        expect(reader.fetch).toHaveBeenCalledTimes(1);
        return;
      }
      const downloading = Promise.withResolvers<void>();
      const download = Promise.withResolvers<Response>();
      globalThis.fetch = mock(() => {
        downloading.resolve();
        return download.promise;
      }) as unknown as typeof fetch;
      reader.fetch.mockResolvedValueOnce({ status: "found", message: original });
      const first = view(1);
      await downloading.promise;
      expect(await view(2)).toBe(unavailable);
      download.resolve(
        new Response(new Uint8Array([1]), { headers: { "content-type": "image/png" } }),
      );
      expect(await first).toBe(unavailable);
    },
  );

  test("returns a cached attachment error unchanged on repeat calls", async () => {
    const original = humanWithAttachments();
    const reader: IDiscordMessageReader = {
      list: mock(
        async (): Promise<DiscordMessageListResult> => ({ status: "ok", messages: [original] }),
      ),
      fetch: mock(
        async (): Promise<DiscordMessageFetchResult> => ({
          status: "found",
          message: { ...original, attachments: [] },
        }),
      ),
    };
    const service = new ConversationWindowService(
      reader,
      records(),
      () => now,
      async () => true,
    );
    const context = await service.build({
      current: {
        ...original,
        id: "101",
        content: "question",
        timestamp: new Date(now + 1_000).toISOString(),
      },
      guildId: "guild",
      userId: "user",
      botUserId: "bot",
      botUser: {},
      channel: {},
      historyEnabled: true,
      authorize: async () => true,
    });

    const first = await context?.toolContext.viewAttachment(
      "m1",
      1,
      "model",
      new AbortController().signal,
    );
    const second = await context?.toolContext.viewAttachment(
      "m1",
      1,
      "model",
      new AbortController().signal,
    );
    expect(first).toBe('{"error":"attachment_unavailable"}');
    expect(second).toBe(first);
  });
});

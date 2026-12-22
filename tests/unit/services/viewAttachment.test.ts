import { afterEach, describe, expect, mock, test } from "bun:test";
import type { IReplyRecordRepository } from "../../../src/db/repositories/replyRecord";
import { ConversationWindowService } from "../../../src/services/conversationWindow";
import type {
  DiscordMessageFetchResult,
  DiscordMessageListResult,
  IDiscordMessageReader,
} from "../../../src/services/discordMessageReader";
import type { ConversationAccess } from "../../../src/services/messageAuthorization";
import type { RawDiscordMessage } from "../../../src/utils/discordMessageNormalizer";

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

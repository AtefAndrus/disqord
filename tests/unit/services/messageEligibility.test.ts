import { Database } from "bun:sqlite";
import { describe, expect, mock, test } from "bun:test";
import type {
  IReplyRecordRepository,
  ReplyPage,
  ReplyRecord,
} from "../../../src/db/repositories/replyRecord";
import { ReplyRecordRepository } from "../../../src/db/repositories/replyRecord";
import { applyMigrations } from "../../../src/db/schema";
import type {
  DiscordMessageFetchResult,
  DiscordMessageListResult,
  IDiscordMessageReader,
} from "../../../src/services/discordMessageReader";
import { DiscordRestBudget } from "../../../src/services/discordMessageReader";
import {
  classifyNotFoundMessage,
  type MessageEligibilityCache,
  type MessageEligibilityExternalDeletionSet,
  MessageEligibilityService,
} from "../../../src/services/messageEligibility";
import type { RawDiscordMessage } from "../../../src/utils/discordMessageNormalizer";

const currentTimestampMs = Date.parse("2026-09-22T12:00:00.000Z");

function human(id: string): RawDiscordMessage {
  return {
    id,
    channel_id: "channel",
    guild_id: "guild",
    content: id,
    timestamp: new Date(currentTimestampMs - 1_000).toISOString(),
    author: { id: `user-${id}`, username: `user-${id}`, bot: false },
    components: [],
    attachments: [],
  };
}

function botPage(id: string): RawDiscordMessage {
  return {
    ...human(id),
    content: "",
    author: { id: "bot", username: "bot", bot: true },
  };
}

function record(status: ReplyRecord["status"] = "completed"): ReplyRecord {
  return {
    triggerMsgId: "trigger",
    channelId: "channel",
    guildId: "guild",
    status,
    pageCount: 1,
    finalizedAt: currentTimestampMs - 1_000,
    settledAt: currentTimestampMs - 1_000,
    createdAt: currentTimestampMs - 2_000,
  };
}

function setup(
  triggerRecord: ReplyRecord | null,
  pages: ReplyPage[],
  fetch: (id: string) => Promise<DiscordMessageFetchResult>,
): { service: MessageEligibilityService; budget: DiscordRestBudget } {
  const records: IReplyRecordRepository = {
    deletePendingWithoutPages: mock(() => true),
    createPending: mock(() => true),
    appendPage: mock(() => true),
    removePage: mock(() => true),
    finalize: mock(() => true),
    findByTrigger: mock((id: string) => (id === "trigger" ? triggerRecord : null)),
    findByPage: mock((id: string) =>
      pages.some((page) => page.pageMsgId === id) ? triggerRecord : null,
    ),
    reopenLatest: mock(() => false),
    findLatestReply: mock(() => null),
    listPages: mock(() => pages),
    appendGenerations: mock(() => 0),
    listGenerations: mock(() => []),
    markPendingFailed: mock(() => 0),
    deleteByGuild: mock(() => 0),
    deleteByChannel: mock(() => 0),
    deleteGuildsNotIn: mock(() => 0),
  };
  const reader: IDiscordMessageReader = {
    list: mock(async (): Promise<DiscordMessageListResult> => ({ status: "ok", messages: [] })),
    fetch: mock(async (_channelId: string, id: string) => fetch(id)),
  };
  return {
    service: new MessageEligibilityService(reader, records),
    budget: new DiscordRestBudget(),
  };
}

describe("MessageEligibilityService", () => {
  test("excludes a bot reply when its trigger message returns 404", async () => {
    const page = botPage("page");
    const { service, budget } = setup(
      record(),
      [{ pageMsgId: "page", triggerMsgId: "trigger", seq: 0 }],
      async (id) =>
        id === "trigger" ? { status: "not-found" } : { status: "found", message: page },
    );

    const result = await service.evaluate(
      page,
      {
        currentTimestampMs,
        readStartedAtMs: currentTimestampMs,
        botUserId: "bot",
        channelId: "channel",
      },
      budget,
      new Map([["page", page]]),
    );

    expect(result.eligible).toBe(false);
    expect(result.externallyDeleted).toBe(true);
    expect(result.reason).toBe("externally-deleted");
  });

  test("excludes a reply when any registered page returns 404", async () => {
    const trigger = human("trigger");
    const { service, budget } = setup(
      record(),
      [{ pageMsgId: "page", triggerMsgId: "trigger", seq: 0 }],
      async () => ({
        status: "not-found",
      }),
    );

    const result = await service.evaluate(
      trigger,
      {
        currentTimestampMs,
        readStartedAtMs: currentTimestampMs,
        botUserId: "bot",
        channelId: "channel",
      },
      budget,
      new Map([["trigger", trigger]]),
    );

    expect(result.eligible).toBe(false);
    expect(result.externallyDeleted).toBe(true);
  });

  test("keeps an exchange when its page was unregistered before the 404", async () => {
    const trigger = human("trigger");
    const page = botPage("page");
    const replyRecord = record();
    let pageListCalls = 0;
    const records: IReplyRecordRepository = {
      deletePendingWithoutPages: mock(() => true),
      createPending: mock(() => true),
      appendPage: mock(() => true),
      removePage: mock(() => true),
      finalize: mock(() => true),
      findByTrigger: mock((id: string) => (id === "trigger" ? replyRecord : null)),
      findByPage: mock((id: string) => (id === "page" ? replyRecord : null)),
      reopenLatest: mock(() => false),
      findLatestReply: mock(() => null),
      listPages: mock(() => {
        pageListCalls += 1;
        return pageListCalls === 1 ? [{ pageMsgId: "page", triggerMsgId: "trigger", seq: 0 }] : [];
      }),
      appendGenerations: mock(() => 0),
      listGenerations: mock(() => []),
      markPendingFailed: mock(() => 0),
      deleteByGuild: mock(() => 0),
      deleteByChannel: mock(() => 0),
      deleteGuildsNotIn: mock(() => 0),
    };
    const reader: IDiscordMessageReader = {
      list: mock(async (): Promise<DiscordMessageListResult> => ({ status: "ok", messages: [] })),
      fetch: mock(async (): Promise<DiscordMessageFetchResult> => ({ status: "not-found" })),
    };
    const service = new MessageEligibilityService(reader, records);
    const budget = new DiscordRestBudget();
    const cache: MessageEligibilityCache = new Map();
    const externalDeletions: MessageEligibilityExternalDeletionSet = new Set();
    const input = {
      currentTimestampMs,
      readStartedAtMs: currentTimestampMs,
      botUserId: "bot",
      channelId: "channel",
    };

    const pageResult = await service.evaluate(
      page,
      input,
      budget,
      new Map([["trigger", trigger]]),
      cache,
      externalDeletions,
    );
    const triggerResult = await service.evaluate(
      trigger,
      input,
      budget,
      new Map([["trigger", trigger]]),
      cache,
      externalDeletions,
    );

    expect(pageResult.reason).toBe("unconfirmable");
    expect(triggerResult.eligible).toBe(true);
    expect(triggerResult.externallyDeleted).toBe(false);
    expect(externalDeletions).toEqual(new Set());
  });

  test("excludes an exchange when its page remains registered at the 404", async () => {
    const trigger = human("trigger");
    const page = botPage("page");
    const { service, budget } = setup(
      record(),
      [{ pageMsgId: "page", triggerMsgId: "trigger", seq: 0 }],
      async () => ({ status: "not-found" }),
    );
    const cache: MessageEligibilityCache = new Map();
    const externalDeletions: MessageEligibilityExternalDeletionSet = new Set();
    const input = {
      currentTimestampMs,
      readStartedAtMs: currentTimestampMs,
      botUserId: "bot",
      channelId: "channel",
    };

    const triggerResult = await service.evaluate(
      trigger,
      input,
      budget,
      new Map([["trigger", trigger]]),
      cache,
      externalDeletions,
    );
    const pageResult = await service.evaluate(
      page,
      input,
      budget,
      new Map([["trigger", trigger]]),
      cache,
      externalDeletions,
    );

    expect(triggerResult.eligible).toBe(false);
    expect(triggerResult.externallyDeleted).toBe(true);
    expect(pageResult.eligible).toBe(false);
    expect(pageResult.externallyDeleted).toBe(true);
    expect(externalDeletions).toEqual(new Set(["trigger"]));
  });

  test("excludes a human message when no record exists at its 404", async () => {
    const trigger = human("trigger");
    const records: IReplyRecordRepository = {
      deletePendingWithoutPages: mock(() => true),
      createPending: mock(() => true),
      appendPage: mock(() => true),
      removePage: mock(() => true),
      finalize: mock(() => true),
      findByTrigger: mock(() => null),
      findByPage: mock(() => null),
      reopenLatest: mock(() => false),
      findLatestReply: mock(() => null),
      listPages: mock(() => []),
      appendGenerations: mock(() => 0),
      listGenerations: mock(() => []),
      markPendingFailed: mock(() => 0),
      deleteByGuild: mock(() => 0),
      deleteByChannel: mock(() => 0),
      deleteGuildsNotIn: mock(() => 0),
    };
    const reader: IDiscordMessageReader = {
      list: mock(async (): Promise<DiscordMessageListResult> => ({ status: "ok", messages: [] })),
      fetch: mock(async (): Promise<DiscordMessageFetchResult> => ({ status: "not-found" })),
    };
    const service = new MessageEligibilityService(reader, records);
    const budget = new DiscordRestBudget();
    const externalDeletions: MessageEligibilityExternalDeletionSet = new Set();

    classifyNotFoundMessage(trigger.id, records, externalDeletions);

    const result = await service.evaluate(
      trigger,
      {
        currentTimestampMs,
        readStartedAtMs: currentTimestampMs,
        botUserId: "bot",
        channelId: "channel",
      },
      budget,
      new Map(),
      new Map(),
      externalDeletions,
    );

    expect(result.eligible).toBe(false);
    expect(result.externallyDeleted).toBe(true);
    expect(externalDeletions).toEqual(new Set(["trigger"]));
  });

  test("applies external-deletion checks to tester-bot triggers", async () => {
    const trigger = {
      ...human("trigger"),
      author: { id: "tester", username: "tester", bot: true },
    };
    const { service, budget } = setup(
      record(),
      [{ pageMsgId: "page", triggerMsgId: "trigger", seq: 0 }],
      async (id) =>
        id === "page" ? { status: "not-found" } : { status: "found", message: trigger },
    );

    const result = await service.evaluate(
      trigger,
      {
        currentTimestampMs,
        readStartedAtMs: currentTimestampMs,
        botUserId: "bot",
        e2eTesterBotId: "tester",
        nodeEnv: "development",
        channelId: "channel",
      },
      budget,
      new Map([["trigger", trigger]]),
    );

    expect(result.eligible).toBe(false);
    expect(result.isHuman).toBe(true);
    expect(result.externallyDeleted).toBe(true);
    expect(result.reason).toBe("externally-deleted");
  });

  test("keeps the trigger eligible when the reply record is pending", async () => {
    const trigger = human("trigger");
    const { service, budget } = setup(record("pending"), [], async () => ({ status: "not-found" }));

    const result = await service.evaluate(
      trigger,
      {
        currentTimestampMs,
        readStartedAtMs: currentTimestampMs,
        botUserId: "bot",
        channelId: "channel",
      },
      budget,
      new Map([["trigger", trigger]]),
    );

    expect(result.eligible).toBe(true);
    expect(result.isHuman).toBe(true);
    expect(result.reason).toBe("pending");
  });

  test("excludes the trigger when a pending record's recorded page was externally deleted", async () => {
    const trigger = human("trigger");
    const { service, budget } = setup(
      record("pending"),
      [{ pageMsgId: "page", triggerMsgId: "trigger", seq: 0 }],
      async (id) =>
        id === "trigger" ? { status: "found", message: trigger } : { status: "not-found" },
    );

    const result = await service.evaluate(
      trigger,
      {
        currentTimestampMs,
        readStartedAtMs: currentTimestampMs,
        botUserId: "bot",
        channelId: "channel",
      },
      budget,
      new Map([["trigger", trigger]]),
    );

    expect(result.eligible).toBe(false);
    expect(result.externallyDeleted).toBe(true);
    expect(result.reason).toBe("externally-deleted");
  });

  test("excludes the trigger when a failed record's recorded page was externally deleted", async () => {
    const trigger = human("trigger");
    const { service, budget } = setup(
      record("failed"),
      [{ pageMsgId: "page", triggerMsgId: "trigger", seq: 0 }],
      async (id) =>
        id === "trigger" ? { status: "found", message: trigger } : { status: "not-found" },
    );

    const result = await service.evaluate(
      trigger,
      {
        currentTimestampMs,
        readStartedAtMs: currentTimestampMs,
        botUserId: "bot",
        channelId: "channel",
      },
      budget,
      new Map([["trigger", trigger]]),
    );

    expect(result.eligible).toBe(false);
    expect(result.externallyDeleted).toBe(true);
    expect(result.reason).toBe("externally-deleted");
  });

  test("caches the external-deletion check per response instead of refetching for each entry", async () => {
    const trigger = human("trigger");
    const page = botPage("page");
    let fetchCalls = 0;
    const { service, budget } = setup(
      record("completed"),
      [{ pageMsgId: "page", triggerMsgId: "trigger", seq: 0 }],
      async (id) => {
        fetchCalls += 1;
        return id === "trigger" ? { status: "found", message: trigger } : { status: "not-found" };
      },
    );
    const cache: MessageEligibilityCache = new Map();

    await service.evaluate(
      trigger,
      {
        currentTimestampMs,
        readStartedAtMs: currentTimestampMs,
        botUserId: "bot",
        channelId: "channel",
      },
      budget,
      new Map([["trigger", trigger]]),
      cache,
    );
    await service.evaluate(
      page,
      {
        currentTimestampMs,
        readStartedAtMs: currentTimestampMs,
        botUserId: "bot",
        channelId: "channel",
      },
      budget,
      new Map([["trigger", trigger]]),
      cache,
    );

    expect(fetchCalls).toBe(1);
  });

  test("remembers a page 404 even when the same evaluation also had a failed fetch", async () => {
    const trigger = human("trigger");
    const page = botPage("page");
    const { service, budget } = setup(
      record(),
      [{ pageMsgId: "page", triggerMsgId: "trigger", seq: 0 }],
      async (id) =>
        id === "trigger"
          ? { status: "failed", error: new Error("temporary failure") }
          : { status: "not-found" },
    );
    const cache: MessageEligibilityCache = new Map();
    const externalDeletions: MessageEligibilityExternalDeletionSet = new Set();
    const input = {
      currentTimestampMs,
      readStartedAtMs: currentTimestampMs,
      botUserId: "bot",
      channelId: "channel",
    };

    const first = await service.evaluate(page, input, budget, new Map(), cache, externalDeletions);
    const second = await service.evaluate(
      trigger,
      input,
      budget,
      new Map([["trigger", trigger]]),
      cache,
      externalDeletions,
    );

    expect(first.reason).toBe("externally-deleted");
    expect(cache.has("trigger")).toBe(false);
    expect(externalDeletions).toEqual(new Set(["trigger"]));
    expect(second.eligible).toBe(false);
    expect(second.externallyDeleted).toBe(true);
    expect(second.reason).toBe("externally-deleted");
  });

  test("does not cache an aborted trigger fetch as an excluded reply", async () => {
    const trigger = human("trigger");
    const page = botPage("page");
    let triggerFetches = 0;
    const { service, budget } = setup(
      record(),
      [{ pageMsgId: "page", triggerMsgId: "trigger", seq: 0 }],
      async (id) => {
        if (id === "trigger") {
          triggerFetches += 1;
          if (triggerFetches === 1) {
            return {
              status: "failed",
              error: new DOMException("The operation was aborted", "AbortError"),
            };
          }
          return { status: "found", message: trigger };
        }
        return { status: "found", message: page };
      },
    );
    const cache: MessageEligibilityCache = new Map();
    const input = {
      currentTimestampMs,
      readStartedAtMs: currentTimestampMs,
      botUserId: "bot",
      channelId: "channel",
    };
    const known = new Map([["page", page]]);

    const first = await service.evaluate(page, input, budget, known, cache);
    expect(first.eligible).toBe(false);
    expect(first.reason).toBe("unconfirmable");
    expect(cache.has("trigger")).toBe(false);

    const second = await service.evaluate(page, input, budget, known, cache);
    expect(second.eligible).toBe(true);
    expect(second.reason).toBe("human");
    expect(triggerFetches).toBe(2);
  });

  test.each(["before the reading", "during the reading", "still running"] as const)(
    "a page read around a regeneration that is %s",
    async (when) => {
      const trigger = human("1");
      const page = botPage("2");
      const database = new Database(":memory:");
      applyMigrations(database);
      const repository = new ReplyRecordRepository(database);
      repository.createPending({ triggerMsgId: "1", channelId: "channel", guildId: "guild" });
      repository.appendPage("1", "2");
      repository.finalize("1", "completed", 1, currentTimestampMs - 5_000);
      const regenerate = (): void => {
        repository.reopenLatest("1", currentTimestampMs - 5_000);
        if (when !== "still running")
          repository.finalize("1", "completed", 1, currentTimestampMs - 500);
      };
      if (when === "before the reading") regenerate();
      const reader: IDiscordMessageReader = {
        list: async () => ({ status: "ok", messages: [] }),
        fetch: async (_channelId, messageId) => {
          if (messageId === "2" && when !== "before the reading") regenerate();
          return { status: "found", message: messageId === "1" ? trigger : page };
        },
      };
      const result = await new MessageEligibilityService(reader, repository).evaluate(
        page,
        {
          currentTimestampMs,
          readStartedAtMs:
            when === "before the reading" ? currentTimestampMs - 400 : currentTimestampMs - 1_000,
          botUserId: "bot",
          channelId: "channel",
        },
        new DiscordRestBudget(),
      );
      expect(result.eligible).toBe(when === "before the reading");
    },
  );
});

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { ReplyRecordRepository } from "../../../src/db/repositories/replyRecord";
import { applyMigrations } from "../../../src/db/schema";
import type {
  DiscordMessageFetchResult,
  DiscordMessageListResult,
  IDiscordMessageReader,
} from "../../../src/services/discordMessageReader";
import { DiscordRestBudget } from "../../../src/services/discordMessageReader";
import { MessageEligibilityService } from "../../../src/services/messageEligibility";
import { ReplyRecordService } from "../../../src/services/replyRecordService";
import type { RawDiscordMessage } from "../../../src/utils/discordMessageNormalizer";

describe("ReplyRecordRepository", () => {
  let database: Database;
  let repository: ReplyRecordRepository;

  beforeEach(() => {
    database = new Database(":memory:");
    database.run("PRAGMA foreign_keys = ON");
    applyMigrations(database);
    repository = new ReplyRecordRepository(database);
  });

  afterEach(() => {
    database.close();
  });

  test("deletes only pending records without pages", () => {
    for (const triggerMsgId of ["empty", "paged", "finalized"]) {
      repository.createPending({ triggerMsgId, channelId: "channel", guildId: "guild" });
    }
    repository.appendPage("paged", "page");
    repository.finalize("finalized", "failed", 0);
    expect(repository.deletePendingWithoutPages("empty")).toBe(true);
    expect(repository.findByTrigger("empty")).toBeNull();
    expect(repository.deletePendingWithoutPages("empty")).toBe(false);
    expect(repository.deletePendingWithoutPages("paged")).toBe(false);
    expect(repository.findByTrigger("paged")?.status).toBe("pending");
    expect(repository.listPages("paged")).toHaveLength(1);
    expect(repository.deletePendingWithoutPages("finalized")).toBe(false);
    expect(repository.findByTrigger("finalized")?.status).toBe("failed");
  });

  test("records pages in sequence and finalizes with the surviving page count", () => {
    expect(
      repository.createPending({
        triggerMsgId: "trigger",
        channelId: "channel",
        guildId: "guild",
        createdAt: 100,
      }),
    ).toBe(true);
    expect(repository.appendPage("trigger", "page-1")).toBe(true);
    expect(repository.appendPage("trigger", "page-2")).toBe(true);
    expect(repository.removePage("page-1")).toBe(true);
    // 登録の無いページも「記録に残っていない」ので成功とし、呼び出し側は Discord の削除へ進める。
    expect(repository.removePage("never-registered")).toBe(true);
    expect(repository.finalize("trigger", "completed", 1, 200)).toBe(true);

    expect(repository.listPages("trigger")).toEqual([
      { pageMsgId: "page-2", triggerMsgId: "trigger", seq: 1 },
    ]);
    expect(repository.findByTrigger("trigger")).toMatchObject({
      status: "completed",
      pageCount: 1,
      finalizedAt: 200,
    });
    expect(repository.appendPage("trigger", "late-page")).toBe(false);
    expect(repository.listPages("trigger")).toHaveLength(1);
  });

  function finishedReply(triggerMsgId: string, pageMsgId: string, channelId = "channel"): void {
    repository.createPending({ triggerMsgId, channelId, guildId: "guild" });
    repository.appendPage(triggerMsgId, pageMsgId);
    repository.finalize(triggerMsgId, "completed", 1, 100);
  }

  test("finds the latest reply by its first page, as a number, and only among replies with pages", () => {
    finishedReply("1", "999");
    finishedReply("3", "1000");
    finishedReply("2", "1001");
    finishedReply("other", "5000", "other-channel");
    repository.createPending({ triggerMsgId: "4", channelId: "channel", guildId: "guild" });
    expect(repository.findLatestReply("channel")?.triggerMsgId).toBe("2");
    expect(repository.findLatestReply("empty-channel")).toBeNull();

    expect(repository.reopenLatest("2", 100)).toBe(true);
    repository.appendPage("4", "2000");
    repository.appendPage("2", "3000");
    expect(repository.findLatestReply("channel")?.triggerMsgId).toBe("4");
  });

  test("reopens only the latest finished reply, once, and keeps its first finalized time", () => {
    finishedReply("1", "1001");
    finishedReply("2", "1002");
    repository.appendGenerations("2", [{ id: "old", keySource: "default", serverTools: false }]);

    expect(repository.reopenLatest("1", 100)).toBe(false);
    expect(repository.reopenLatest("2", 99)).toBe(false);
    expect(repository.reopenLatest("missing", 100)).toBe(false);
    expect(repository.reopenLatest("2", 100)).toBe(true);
    expect(repository.reopenLatest("2", 100)).toBe(false);
    expect(repository.findByTrigger("1")?.status).toBe("completed");
    expect(repository.findByTrigger("2")?.status).toBe("pending");
    expect(repository.listGenerations("2")).toEqual([]);

    expect(repository.appendPage("2", "1003")).toBe(true);
    expect(repository.finalize("2", "stopped", 2, 500)).toBe(true);
    expect(repository.findByTrigger("2")).toMatchObject({
      status: "stopped",
      pageCount: 2,
      finalizedAt: 100,
      settledAt: 500,
    });
  });

  test("adds pages to a completed reply only while it is still the same answer", () => {
    finishedReply("1", "1001");
    finishedReply("2", "1002");
    const before = repository.findByTrigger("1");
    expect(repository.appendToCompleted("1", 99, ["2001"])).toBe(false);
    expect(repository.appendToCompleted("missing", 100, ["2001"])).toBe(false);
    expect(repository.findByTrigger("1")).toEqual(before);
    expect(repository.appendToCompleted("1", 100, ["2001", "2002"])).toBe(true);
    expect(repository.listPages("1").map(({ pageMsgId, seq }) => [pageMsgId, seq])).toEqual([
      ["1001", 0],
      ["2001", 1],
      ["2002", 2],
    ]);
    const after = repository.findByTrigger("1");
    expect(after).toMatchObject({ status: "completed", pageCount: 3, finalizedAt: 100 });
    // Nothing that was read before the pages came may act on the reply.
    expect(after?.settledAt).toBeGreaterThan(100);
    expect(repository.findLatestReply("channel")?.triggerMsgId).toBe("2");

    expect(repository.reopenLatest("2", 100)).toBe(true);
    expect(repository.appendToCompleted("2", 100, ["2003"])).toBe(false);
    expect(repository.listPages("2")).toHaveLength(1);
  });

  test("a second start of a regeneration keeps what the first one has recorded", () => {
    finishedReply("1", "1001");
    const running = { id: "new", keySource: "default" as const, serverTools: false };
    expect(repository.reopenLatest("1", 100)).toBe(true);
    repository.appendGenerations("1", [running]);
    expect(repository.reopenLatest("1", 100)).toBe(false);
    expect(repository.listGenerations("1")).toEqual([running]);
  });

  test("a reply is settled once, with the model that answered", () => {
    repository.createPending({ triggerMsgId: "1", channelId: "channel", guildId: "guild" });
    expect(repository.finalize("1", "completed", 1, 100, "first/model")).toBe(true);
    expect(repository.finalize("1", "failed", 0, 200, "second/model")).toBe(false);
    expect(
      database.query("SELECT status, page_count, settled_at, model FROM reply_records").get(),
    ).toEqual({ status: "completed", page_count: 1, settled_at: 100, model: "first/model" });
  });

  test("gives every finished answer its own settled time, whatever the clock says", () => {
    finishedReply("1", "1001");
    for (const expected of [101, 102]) {
      const settledAt = repository.findByTrigger("1")?.settledAt ?? null;
      expect(repository.reopenLatest("1", settledAt)).toBe(true);
      expect(repository.finalize("1", "completed", 1, 100)).toBe(true);
      expect(repository.findByTrigger("1")?.settledAt).toBe(expected);
    }
  });

  test("a reply whose first page was removed is not the latest until it gets another", () => {
    finishedReply("1", "1001");
    repository.createPending({ triggerMsgId: "2", channelId: "channel", guildId: "guild" });
    repository.appendPage("2", "1002");
    repository.removePage("1002");
    expect(repository.findLatestReply("channel")?.triggerMsgId).toBe("1");
    repository.appendPage("2", "1003");
    expect(repository.findLatestReply("channel")?.triggerMsgId).toBe("2");
  });

  test("finds the latest reply from the index alone, without sorting the channel's records", () => {
    const query = spyOn(database, "query");
    repository.findLatestReply("channel");
    const sql = query.mock.calls.at(-1)?.[0] ?? "";
    query.mockRestore();
    const plan = database
      .query<{ detail: string }, [string]>(`EXPLAIN QUERY PLAN ${sql}`)
      .all("channel")
      .map(({ detail }) => detail);
    expect(plan).toHaveLength(1);
    expect(plan[0]).toContain("idx_reply_records_latest (channel_id=? AND first_page_id>?)");
  });

  test("fills in the first page of records written without it on the next start", () => {
    finishedReply("1", "999");
    finishedReply("2", "1000");
    database.run("UPDATE reply_records SET first_page_id = NULL");
    expect(repository.findLatestReply("channel")).toBeNull();
    applyMigrations(database);
    expect(repository.findLatestReply("channel")?.triggerMsgId).toBe("2");
  });

  test("marks pending records failed and keeps records of any age", () => {
    repository.createPending({
      triggerMsgId: "pending",
      channelId: "channel",
      guildId: "guild",
      createdAt: 1,
    });
    repository.createPending({
      triggerMsgId: "fresh",
      channelId: "channel",
      guildId: "guild",
      createdAt: 172_799_901,
    });
    repository.createPending({
      triggerMsgId: "completed-old",
      channelId: "channel",
      guildId: "guild",
      createdAt: 172_799_999,
    });
    expect(repository.appendPage("completed-old", "page-old")).toBe(true);
    expect(repository.finalize("completed-old", "completed", 1, 1)).toBe(true);

    expect(repository.markPendingFailed()).toBe(2);
    expect(repository.findByTrigger("pending")?.status).toBe("failed");
    expect(repository.findByTrigger("pending")?.finalizedAt).toBeNull();

    expect(repository.findByTrigger("completed-old")).not.toBeNull();
    expect(repository.listPages("completed-old")).toHaveLength(1);
  });

  test("recovers a message once: unrecorded, or failed before any page by a dead process", () => {
    const input = (triggerMsgId: string) => ({
      triggerMsgId,
      channelId: "channel",
      guildId: "guild",
      createdAt: 1,
    });
    for (const triggerMsgId of ["pending", "died", "paged", "answered", "errored"])
      repository.createPending(input(triggerMsgId));
    repository.appendPage("paged", "page");
    repository.finalize("answered", "completed", 1);
    repository.finalize("errored", "failed", 0);
    for (const taken of ["pending", "died", "paged", "answered", "errored"]) {
      expect(repository.isRecoverable(taken)).toBe(false);
      expect(repository.claimRecovered(input(taken))).toBe(false);
    }

    repository.markPendingFailed();
    for (const triggerMsgId of ["died", "unrecorded"]) {
      expect(repository.isRecoverable(triggerMsgId)).toBe(true);
      expect(repository.claimRecovered(input(triggerMsgId))).toBe(true);
      expect(repository.findByTrigger(triggerMsgId)?.status).toBe("pending");
      expect(repository.claimRecovered(input(triggerMsgId))).toBe(false);
      expect(repository.createPending(input(triggerMsgId))).toBe(false);
    }
    for (const taken of ["paged", "answered", "errored"])
      expect(repository.claimRecovered(input(taken))).toBe(false);

    repository.markPendingFailed();
    for (const triggerMsgId of ["died", "unrecorded"]) {
      expect(repository.isRecoverable(triggerMsgId)).toBe(false);
      expect(repository.claimRecovered(input(triggerMsgId))).toBe(false);
    }
  });

  test("reports a late page for deletion only when this process finalized the record", async () => {
    const service = new ReplyRecordService(repository);
    const finalStatuses = { completed: "completed", stopped: "stopped", failed: "failed" } as const;
    for (const triggerMsgId of [...Object.keys(finalStatuses), "other-process"]) {
      repository.createPending({ triggerMsgId, channelId: "channel", guildId: "guild" });
      expect(await service.appendPage(triggerMsgId, `${triggerMsgId}-1`)).toEqual({
        recorded: true,
        finalized: false,
      });
    }
    for (const [triggerMsgId, status] of Object.entries(finalStatuses)) {
      expect(repository.finalize(triggerMsgId, status, 1)).toBe(true);
    }
    // A process starting on the same database while "other-process" is still streaming.
    expect(repository.markPendingFailed()).toBe(1);

    for (const triggerMsgId of Object.keys(finalStatuses)) {
      expect(await service.appendPage(triggerMsgId, `${triggerMsgId}-2`)).toEqual({
        recorded: false,
        finalized: true,
      });
    }
    expect(await service.appendPage("other-process", "other-process-2")).toEqual({
      recorded: false,
      finalized: false,
    });
    expect(repository.listPages("other-process")).toHaveLength(1);
  });

  test.each([
    { between: "another process's startup", finalized: false, status: "failed" },
    { between: "this process's finalize", finalized: true, status: "completed" },
  ])(
    "judges a page by the record left by $between between lookup and insert",
    async ({ between, finalized, status }) => {
      repository.createPending({ triggerMsgId: "racing", channelId: "channel", guildId: "guild" });
      let insertReturned = false;
      const inBetween = Object.assign(Object.create(repository), {
        appendPage: (triggerMsgId: string, pageMsgId: string): boolean => {
          if (between === "this process's finalize")
            repository.finalize(triggerMsgId, "completed", 0);
          else repository.markPendingFailed();
          const inserted = repository.appendPage(triggerMsgId, pageMsgId);
          insertReturned = true;
          return inserted;
        },
      }) as ReplyRecordRepository;

      expect(await new ReplyRecordService(inBetween).appendPage("racing", "racing-1")).toEqual({
        recorded: false,
        finalized,
      });
      // A thrown write also reports `finalized: false`; this path must not be that one.
      expect(insertReturned).toBe(true);
      expect(repository.findByTrigger("racing")?.status).toBe(status);
      expect(repository.listPages("racing")).toHaveLength(0);
    },
  );

  test("deletes records and pages only within the guild, channel, or guilds left", () => {
    // foreign_keys を切った接続でも、ページの行が記録と一緒に消えること。
    database.run("PRAGMA foreign_keys = OFF");
    const add = (trigger: string, channelId: string, guildId: string): void => {
      repository.createPending({ triggerMsgId: trigger, channelId, guildId, createdAt: 1 });
      repository.appendPage(trigger, `${trigger}-page`);
      repository.finalize(trigger, "completed", 1, 2);
      repository.appendGenerations(trigger, [
        { id: `gen-${trigger}`, serverTools: false, keySource: "default" },
      ]);
    };
    add("a1", "channel-a", "guild-a");
    add("a2", "thread-a", "guild-a");
    add("b1", "channel-b", "guild-b");
    add("c1", "channel-c", "guild-c");
    const pageRows = (): number =>
      database.query<{ count: number }, []>("SELECT COUNT(*) as count FROM reply_pages").get()
        ?.count ?? 0;

    expect(repository.deleteByChannel("thread-a")).toBe(1);
    expect(repository.findByTrigger("a2")).toBeNull();
    expect(repository.findByPage("a2-page")).toBeNull();
    expect(repository.findByTrigger("a1")).not.toBeNull();
    expect(pageRows()).toBe(3);

    expect(repository.deleteByGuild("guild-a")).toBe(1);
    expect(repository.findByTrigger("a1")).toBeNull();
    expect(pageRows()).toBe(2);

    expect(repository.deleteGuildsNotIn(["guild-b"])).toBe(1);
    expect(repository.findByTrigger("b1")).not.toBeNull();
    expect(repository.findByTrigger("c1")).toBeNull();
    expect(pageRows()).toBe(1);

    // No guild left at all: every record goes.
    expect(repository.deleteGuildsNotIn([])).toBe(1);
    expect(repository.findByTrigger("b1")).toBeNull();
    expect(pageRows()).toBe(0);
    expect(
      database.query<{ count: number }, []>("SELECT COUNT(*) as count FROM reply_generations").get()
        ?.count,
    ).toBe(0);
  });

  test("appends generations in order after the saved ones, only for an existing record", () => {
    const gen = (id: string, serverTools = false) => ({
      id,
      serverTools,
      keySource: "default" as const,
    });
    repository.createPending({ triggerMsgId: "trigger", channelId: "channel", guildId: "guild" });
    expect(repository.listGenerations("trigger")).toEqual([]);
    expect(repository.appendGenerations("trigger", [])).toBe(0);
    expect(repository.appendGenerations("trigger", [gen("gen-1"), gen("gen-2", true)])).toBe(2);
    repository.finalize("trigger", "failed", 0);
    expect(repository.appendGenerations("trigger", [gen("gen-3")])).toBe(1);
    expect(repository.listGenerations("trigger")).toEqual([
      gen("gen-1"),
      gen("gen-2", true),
      gen("gen-3"),
    ]);

    expect(repository.appendGenerations("missing", [gen("gen-4")])).toBe(0);
    expect(repository.listGenerations("missing")).toEqual([]);
  });

  test("keeps which replies read from an MCP server, also in a database made without the column", () => {
    const gen = { id: "gen-1", serverTools: false, keySource: "default" as const };
    database.run("ALTER TABLE reply_generations DROP COLUMN mcp");
    repository.createPending({ triggerMsgId: "trigger", channelId: "channel", guildId: "guild" });
    database.run(
      `INSERT INTO reply_generations (trigger_msg_id, seq, generation_id, server_tools, key_source)
       VALUES ('trigger', 0, 'gen-1', 0, 'default')`,
    );
    applyMigrations(database);
    applyMigrations(database);
    repository.appendGenerations("trigger", [{ ...gen, id: "gen-2", mcp: true }]);
    expect(repository.listGenerations("trigger")).toEqual([
      gen,
      { ...gen, id: "gen-2", mcp: true },
    ]);
  });

  test("resolves a registered bot page through real SQLite eligibility", async () => {
    const currentTimestampMs = 1_000_000;
    const trigger: RawDiscordMessage = {
      id: "trigger",
      channel_id: "channel",
      guild_id: "guild",
      content: "question",
      timestamp: new Date(currentTimestampMs - 2_000).toISOString(),
      author: { id: "user", username: "user", bot: false },
      components: [],
      attachments: [],
    };
    const page: RawDiscordMessage = {
      id: "page",
      channel_id: "channel",
      guild_id: "guild",
      content: "answer",
      timestamp: new Date(currentTimestampMs - 1_000).toISOString(),
      author: { id: "bot", username: "bot", bot: true },
      components: [],
      attachments: [],
    };
    repository.createPending({
      triggerMsgId: trigger.id,
      channelId: trigger.channel_id,
      guildId: trigger.guild_id ?? "guild",
      createdAt: currentTimestampMs - 2_000,
    });
    repository.appendPage(trigger.id, page.id);
    repository.finalize(trigger.id, "completed", 1, currentTimestampMs - 500);

    const reader: IDiscordMessageReader = {
      list: async (): Promise<DiscordMessageListResult> => ({ status: "ok", messages: [] }),
      fetch: async (
        _channelId: string,
        messageId: string,
        _budget: DiscordRestBudget,
      ): Promise<DiscordMessageFetchResult> =>
        messageId === trigger.id
          ? { status: "found", message: trigger }
          : { status: "found", message: page },
    };
    const service = new MessageEligibilityService(reader, repository);
    const result = await service.evaluate(
      page,
      {
        currentTimestampMs,
        readStartedAtMs: currentTimestampMs,
        botUserId: "bot",
        channelId: "channel",
      },
      new DiscordRestBudget(),
      new Map([
        [trigger.id, trigger],
        [page.id, page],
      ]),
    );

    expect(result.eligible).toBe(true);
    expect(result.reply?.record.triggerMsgId).toBe(trigger.id);
    expect(result.reply?.pages).toHaveLength(1);
  });
});

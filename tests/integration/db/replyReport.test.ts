import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { type Client, Collection, Events } from "discord.js";
import { ReplyRecordRepository } from "../../../src/db/repositories/replyRecord";
import { ReplyReportRepository } from "../../../src/db/repositories/replyReport";
import { applyMigrations } from "../../../src/db/schema";
import { trackGatewayConnection } from "../../../src/health";
import type {
  DiscordMessageFetchResult,
  DiscordMessageListResult,
  DiscordRestBudget,
} from "../../../src/services/discordMessageReader";
import { ReplyRecordService } from "../../../src/services/replyRecordService";
import {
  hasLeftGuildSince,
  type ReplyPagesState,
  ReplyReportService,
} from "../../../src/services/replyReportService";
import type { RawDiscordMessage } from "../../../src/utils/discordMessageNormalizer";
import { logger } from "../../../src/utils/logger";

const DAY_MS = 24 * 60 * 60_000;

function message(id: string): RawDiscordMessage {
  return {
    id,
    channel_id: "channel",
    content: `body of ${id}`,
    timestamp: "2026-01-01T00:00:00.000Z",
    author: { id: `author-${id}`, username: "someone" },
  };
}

describe("reply reports", () => {
  let database: Database;
  let records: ReplyRecordRepository;
  let service: ReplyReportService;
  let now: number;
  const fetch = mock(
    async (
      _channelId: string,
      id: string,
      budget: DiscordRestBudget,
    ): Promise<DiscordMessageFetchResult> =>
      budget.consume()
        ? { status: "found", message: message(id) }
        : { status: "failed", error: new Error("budget") },
  );
  const list = mock(
    async (
      _channelId: string,
      query: { before?: string; after?: string; limit: number },
      budget: DiscordRestBudget,
    ): Promise<DiscordMessageListResult> =>
      budget.consume()
        ? { status: "ok", messages: [message(query.before ? "earlier" : "later")] }
        : { status: "failed", messages: [] },
  );

  let leftGuild: boolean | null;

  function addReply(trigger: string, channelId = "channel", guildId = "guild", pages = 1): void {
    records.createPending({ triggerMsgId: trigger, channelId, guildId, createdAt: 1 });
    for (let page = 1; page <= pages; page++) records.appendPage(trigger, `${trigger}-${page}`);
    records.finalize(trigger, "completed", pages, 2, "answering/model");
  }

  function confirm(
    trigger: string,
    whilePresent?: () => Promise<unknown>,
  ): Promise<ReplyPagesState> {
    const record = records.findByTrigger(trigger);
    if (!record) throw new Error(`no record for ${trigger}`);
    return service.confirmPages(record, whilePresent);
  }

  function reportIdOf(trigger: string): number {
    const report = service.list().find(({ triggerMsgId }) => triggerMsgId === trigger);
    if (!report) throw new Error(`no report for ${trigger}`);
    return report.id;
  }

  beforeEach(() => {
    database = new Database(":memory:");
    database.run("PRAGMA foreign_keys = ON");
    applyMigrations(database);
    records = new ReplyRecordRepository(database);
    now = 1_000 * DAY_MS;
    leftGuild = false;
    fetch.mockClear();
    list.mockClear();
    service = new ReplyReportService(
      new ReplyReportRepository(database),
      records,
      { fetch, list },
      () => leftGuild,
      () => now,
    );
  });

  afterEach(() => database.close());

  test("reporting a reply again changes the reason and keeps one report per person", () => {
    addReply("t", "channel", "guild", 2);
    service.report("t", "alice", "slow");
    const id = reportIdOf("t");
    now += 5;
    service.report("t", "alice", "wrong_facts");
    expect(service.list()).toEqual([
      {
        id,
        triggerMsgId: "t",
        replyMsgId: "t-1",
        guildId: "guild",
        channelId: "channel",
        reporterId: "alice",
        reason: "wrong_facts",
        model: "answering/model",
        reportedAt: now,
      },
    ]);
    service.report("t", "bob", "slow");
    expect(service.list()).toHaveLength(2);
    expect(service.cancel("t", "alice")).toBe(true);
    expect(service.list().map(({ reporterId }) => reporterId)).toEqual(["bob"]);
  });

  test("a report past 90 days is unreadable before the cleanup runs and gone after it", async () => {
    addReply("old");
    addReply("new");
    service.report("old", "alice", "slow");
    const old = reportIdOf("old");
    now += 1;
    service.report("new", "alice", "slow");
    now += 90 * DAY_MS - 1;
    expect(service.list()).toHaveLength(2);
    now += 1;
    expect(service.list().map(({ triggerMsgId }) => triggerMsgId)).toEqual(["new"]);
    expect(service.list(0)).toHaveLength(1);
    expect(await service.readConversation(old)).toEqual({ status: "not-found" });
    expect(fetch).not.toHaveBeenCalled();

    service.deleteExpired();
    expect(database.query("SELECT trigger_msg_id FROM reply_reports").values()).toEqual([["new"]]);
  });

  test("a failed cleanup is logged and does not throw into its timer", () => {
    database.run("DROP TABLE reply_reports");
    const errors = spyOn(logger, "error").mockImplementation(() => {});
    try {
      expect(() => service.deleteExpired()).not.toThrow();
      expect(errors).toHaveBeenCalledWith("Failed to remove expired reply reports", {
        error: expect.any(Error),
      });
    } finally {
      errors.mockRestore();
    }
  });

  test("keeps the model the reply service was given", async () => {
    records.createPending({ triggerMsgId: "t", channelId: "channel", guildId: "guild" });
    records.appendPage("t", "t-1");
    await new ReplyRecordService(records).finalize("t", "completed", 1, "answered/model");
    service.report("t", "alice", "slow");
    expect(service.list()[0]?.model).toBe("answered/model");
  });

  test("reads the pages of the reported reply and ten messages on each side", async () => {
    addReply("t", "channel", "guild", 15);
    service.report("t", "alice", "slow");
    const result = await service.readConversation(reportIdOf("t"));
    if (result.status !== "ok") throw new Error(result.status);
    expect(result.reply.map(({ id }) => id)).toEqual(
      Array.from({ length: 15 }, (_, index) => `t-${index + 1}`),
    );
    expect(list.mock.calls.map(([channelId, query]) => [channelId, query])).toEqual([
      ["channel", { before: "t-1", limit: 10 }],
      ["channel", { after: "t-15", limit: 10 }],
    ]);
    expect(result.before.map(({ id }) => id)).toEqual(["earlier"]);
    expect(result.after.map(({ id }) => id)).toEqual(["later"]);
    expect(result.before[0]).toEqual({
      id: "earlier",
      content: "body of earlier",
      author: { username: "someone", bot: undefined },
    });
  });

  test("reads nothing for a reply without a report, including one whose report was withdrawn", async () => {
    addReply("t");
    addReply("unreported");
    service.report("t", "alice", "slow");
    const id = reportIdOf("t");
    service.cancel("t", "alice");
    service.report("unreported", "alice", "slow");
    // The withdrawn report's ID is not handed to the next one.
    expect(reportIdOf("unreported")).not.toBe(id);
    expect(await service.readConversation(id)).toEqual({ status: "not-found" });
    expect(fetch).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
  });

  const endings: [string, () => unknown][] = [
    ["withdrawn", () => service.cancel("t", "alice")],
    ["expired", () => (now += 90 * DAY_MS + 1)],
    ["ended by a page deletion", () => service.deleteByPages(["t-2"])],
    ["ended by a channel deletion", () => records.deleteByChannel("channel")],
    ["ended by leaving the guild", () => (leftGuild = true)],
  ];

  test.each(endings)("stops before the surroundings when the report is %s", async (_name, end) => {
    addReply("t", "channel", "guild", 2);
    service.report("t", "alice", "slow");
    fetch.mockImplementationOnce(async (_channelId, id) => {
      end();
      return { status: "found", message: message(id) };
    });
    expect(await service.readConversation(reportIdOf("t"))).toEqual({ status: "not-found" });
    expect(list).not.toHaveBeenCalled();
  });

  test.each(endings)("returns nothing it has read when the report is %s", async (_name, end) => {
    addReply("t", "channel", "guild", 2);
    service.report("t", "alice", "slow");
    list.mockImplementationOnce(async () => {
      end();
      return { status: "ok", messages: [message("earlier")] };
    });
    expect(await service.readConversation(reportIdOf("t"))).toEqual({ status: "not-found" });
    expect(list).toHaveBeenCalledTimes(2);
  });

  test("a reply with an unrecorded page is neither reportable nor readable", async () => {
    records.createPending({ triggerMsgId: "t", channelId: "channel", guildId: "guild" });
    for (const page of ["first", "last"]) records.appendPage("t", page);
    records.finalize("t", "completed", 3, 2);
    expect(await confirm("t")).toBe("incomplete");
    service.report("t", "alice", "slow");
    expect(await service.readConversation(reportIdOf("t"))).toEqual({ status: "unreadable" });
    expect(fetch).not.toHaveBeenCalled();
  });

  test("confirms a reply only while Discord still has every page", async () => {
    addReply("t", "channel", "guild", 3);
    service.report("t", "alice", "slow");
    expect(await confirm("t")).toBe("present");
    expect(fetch.mock.calls.map(([channelId, id]) => [channelId, id])).toEqual([
      ["channel", "t-1"],
      ["channel", "t-2"],
      ["channel", "t-3"],
    ]);

    fetch.mockImplementationOnce(async () => ({ status: "failed", error: new Error("503") }));
    expect(await confirm("t")).toBe("unconfirmed");
    expect(service.list()).toHaveLength(1);

    // The event of a deletion can arrive before the answer Discord gave ahead of it.
    fetch.mockImplementationOnce(async (_channelId, id) => {
      service.deleteByPages(["t-2"]);
      return { status: "found", message: message(id) };
    });
    expect(await confirm("t")).toBe("deleted");
    expect(await confirm("t")).toBe("present");
    expect(await confirm("t", async () => service.deleteByPages(["t-3"]))).toBe("deleted");
    const whilePresent = mock(async () => {});
    fetch.mockImplementationOnce(async () => ({ status: "failed", error: new Error("503") }));
    await confirm("t", whilePresent);
    expect(whilePresent).not.toHaveBeenCalled();

    service.report("t", "alice", "slow");
    fetch.mockImplementationOnce(async () => ({ status: "not-found" }));
    expect(await confirm("t")).toBe("deleted");
    expect(service.list()).toEqual([]);
  });

  test.each(["fetch", "whilePresent"])(
    "page deletion during %s after regeneration keeps the reply unconfirmed",
    async (phase) => {
      addReply("t", "channel", "guild", 2);
      service.report("t", "alice", "slow");
      function regenerate(): void {
        records.reopenLatest("t", 2);
        records.removePage("t-2");
        service.deleteByPages(["t-2"]);
        records.finalize("t", "completed", 1, 3, "model");
      }
      if (phase === "fetch") {
        fetch.mockImplementationOnce(async () => {
          regenerate();
          return { status: "found", message: message("t-1") };
        });
      }
      const state = await confirm(
        "t",
        phase === "whilePresent" ? async () => regenerate() : undefined,
      );
      expect(service.list()).toHaveLength(1);
      expect(state).toBe("unconfirmed");
    },
  );

  test.each(["read", "confirm"])("regeneration during %s keeps reports", async (mode) => {
    addReply("t", "channel", "guild", 2);
    service.report("t", "alice", "slow");
    const id = reportIdOf("t");
    fetch.mockImplementationOnce(async () => {
      expect(records.reopenLatest("t", 2)).toBe(true);
      records.removePage("t-2");
      records.finalize("t", "completed", 1, 3, "model");
      return { status: "not-found" };
    });
    const result = mode === "read" ? await service.readConversation(id) : await confirm("t");
    expect(service.list()).toHaveLength(1);
    expect(result).toEqual(mode === "read" ? { status: "unreadable" } : "unconfirmed");
  });

  test("regeneration while listing surrounding messages keeps the report unreadable", async () => {
    addReply("t", "channel", "guild", 2);
    service.report("t", "alice", "slow");
    const id = reportIdOf("t");
    list.mockImplementationOnce(async () => {
      expect(records.reopenLatest("t", 2)).toBe(true);
      records.removePage("t-2");
      records.finalize("t", "completed", 1, 3, "model");
      return { status: "ok", messages: [message("earlier")] };
    });
    expect(await service.readConversation(id)).toEqual({ status: "unreadable" });
    expect(service.list().map((report) => report.id)).toEqual([id]);
  });

  test("drops a report from before the bot left the guild, and only when that is known", async () => {
    addReply("t");
    service.report("t", "alice", "slow");
    const id = reportIdOf("t");
    leftGuild = null;
    expect(await service.readConversation(id)).toEqual({ status: "unreadable" });
    expect(service.list()).toHaveLength(1);
    leftGuild = true;
    expect(await service.readConversation(id)).toEqual({ status: "not-found" });
    expect(service.list()).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });

  test.each([
    ["is still in the guild", { available: true, joinedTimestamp: 10 }, true, false],
    ["rejoined after the time", { available: true, joinedTimestamp: 30 }, true, true],
    ["is not in the guild", undefined, true, true],
    ["is in an unavailable guild", { available: false, joinedTimestamp: 10 }, true, null],
    ["is disconnected", undefined, false, null],
    [
      "is disconnected with the guild cached",
      { available: true, joinedTimestamp: 10 },
      false,
      null,
    ],
  ])("tells whether the bot left when it %s", (_name, guild, ready, expected) => {
    const client = {
      guilds: { cache: new Map(guild ? [["guild", guild]] : []) },
    } as unknown as Client;
    expect(hasLeftGuildSince(client, () => ready, "guild", 20)).toBe(expected);
  });

  test("returns nothing once the Gateway disconnects, although the client stays ready", async () => {
    const client = Object.assign(new EventEmitter(), {
      isReady: () => true,
      ws: { shards: new Collection([[0, { id: 0 }]]) },
      guilds: { cache: new Map([["guild", { available: true, joinedTimestamp: 1 }]]) },
    }) as unknown as Client;
    const isConnected = trackGatewayConnection(client);
    client.emit(Events.Raw, { t: "READY" } as never, 0);
    const connected = new ReplyReportService(
      new ReplyReportRepository(database),
      records,
      { fetch, list },
      (guildId, since) => hasLeftGuildSince(client, isConnected, guildId, since),
      () => now,
    );
    addReply("t");
    connected.report("t", "alice", "slow");
    const id = reportIdOf("t");
    list.mockImplementationOnce(async () => {
      client.emit(Events.ShardReconnecting, 0);
      return { status: "ok", messages: [message("earlier")] };
    });
    expect(await connected.readConversation(id)).toEqual({ status: "unreadable" });
    expect(service.list()).toHaveLength(1);
    client.emit(Events.Raw, { t: "RESUMED" } as never, 0);
    expect((await connected.readConversation(id)).status).toBe("ok");
  });

  test("a channel found deleted while reading the surroundings ends the report", async () => {
    addReply("t");
    service.report("t", "alice", "slow");
    list.mockImplementationOnce(async () => ({
      status: "failed",
      messages: [],
      error: Object.assign(new Error("Unknown Channel"), { status: 404, code: 10003 }),
    }));
    expect(await service.readConversation(reportIdOf("t"))).toEqual({ status: "reply-deleted" });
    expect(service.list()).toEqual([]);
  });

  test("does not read the surroundings of a reply deleted from Discord", async () => {
    addReply("t");
    service.report("t", "alice", "slow");
    fetch.mockImplementationOnce(async () => ({ status: "not-found" }));
    expect(await service.readConversation(reportIdOf("t"))).toEqual({ status: "reply-deleted" });
    expect(service.list()).toEqual([]);
    service.report("t", "alice", "slow");
    fetch.mockImplementationOnce(async () => ({ status: "failed", error: new Error("403") }));
    expect(await service.readConversation(reportIdOf("t"))).toEqual({ status: "unreadable" });
    expect(list).not.toHaveBeenCalled();
    list.mockImplementationOnce(async () => ({ status: "forbidden", messages: [] }));
    expect(await service.readConversation(reportIdOf("t"))).toEqual({ status: "unreadable" });
  });

  test("a report goes with its reply, channel, or guild, and no other report does", () => {
    // As with the pages, the rows go even on a connection without foreign keys.
    database.run("PRAGMA foreign_keys = OFF");
    const rows = (): unknown[] =>
      database
        .query("SELECT trigger_msg_id FROM reply_reports ORDER BY id")
        .values()
        .map(([id]) => id);
    addReply("message", "channel", "guild", 2);
    addReply("channel", "deleted-channel");
    addReply("guild", "other", "left-guild");
    addReply("stopped", "other", "left-while-stopped");
    addReply("kept");
    for (const trigger of ["message", "channel", "guild", "stopped", "kept"])
      service.report(trigger, "alice", "slow");

    expect(service.deleteByPages(["unrelated", "message-2"])).toBe(1);
    expect(service.deleteByPages([])).toBe(0);
    expect(rows()).toEqual(["channel", "guild", "stopped", "kept"]);
    records.deleteByChannel("deleted-channel");
    expect(rows()).toEqual(["guild", "stopped", "kept"]);
    records.deleteByGuild("left-guild");
    expect(rows()).toEqual(["stopped", "kept"]);
    records.deleteGuildsNotIn(["guild"]);
    expect(rows()).toEqual(["kept"]);
  });

  test("adds the model column to an existing table, keeping its replies and pages", () => {
    const old = new Database(":memory:");
    // As in production, where rebuilding the parent table would cascade to the pages.
    old.run("PRAGMA foreign_keys = ON");
    old.run(`CREATE TABLE reply_records (
      trigger_msg_id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, guild_id TEXT NOT NULL,
      status TEXT NOT NULL, page_count INTEGER, finalized_at INTEGER, created_at INTEGER NOT NULL)`);
    old.run(`CREATE TABLE reply_pages (
      page_msg_id TEXT PRIMARY KEY,
      trigger_msg_id TEXT NOT NULL REFERENCES reply_records(trigger_msg_id) ON DELETE CASCADE,
      seq INTEGER NOT NULL, UNIQUE (trigger_msg_id, seq))`);
    old.run("INSERT INTO reply_records VALUES ('t', 'channel', 'guild', 'completed', 1, 2, 1)");
    old.run("INSERT INTO reply_pages VALUES ('page', 't', 0)");
    applyMigrations(old);
    applyMigrations(old);
    expect(new ReplyRecordRepository(old).findByPage("page")).toMatchObject({
      triggerMsgId: "t",
      status: "completed",
      pageCount: 1,
    });
    const repository = new ReplyReportRepository(old);
    repository.upsert("t", "alice", "slow", 5);
    expect(repository.listSince(0)[0]?.model).toBeNull();
    old.close();
  });
});

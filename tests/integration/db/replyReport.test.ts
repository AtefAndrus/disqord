import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { ReplyRecordRepository } from "../../../src/db/repositories/replyRecord";
import { ReplyReportRepository } from "../../../src/db/repositories/replyReport";
import { applyMigrations } from "../../../src/db/schema";
import type {
  DiscordMessageFetchResult,
  DiscordMessageListResult,
  DiscordRestBudget,
} from "../../../src/services/discordMessageReader";
import { ReplyReportService } from "../../../src/services/replyReportService";
import type { RawDiscordMessage } from "../../../src/utils/discordMessageNormalizer";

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

  function addReply(trigger: string, channelId = "channel", guildId = "guild", pages = 1): void {
    records.createPending({ triggerMsgId: trigger, channelId, guildId, createdAt: 1 });
    for (let page = 1; page <= pages; page++) records.appendPage(trigger, `${trigger}-${page}`);
    records.finalize(trigger, "completed", pages, 2, "answering/model");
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
    fetch.mockClear();
    list.mockClear();
    service = new ReplyReportService(
      new ReplyReportRepository(database),
      records,
      { fetch, list },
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

  test("a failed cleanup does not throw into its timer", () => {
    database.run("DROP TABLE reply_reports");
    expect(() => service.deleteExpired()).not.toThrow();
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

  test("does not read the surroundings of a reply deleted from Discord", async () => {
    addReply("t");
    service.report("t", "alice", "slow");
    fetch.mockImplementationOnce(async () => ({ status: "not-found" }));
    expect(await service.readConversation(reportIdOf("t"))).toEqual({ status: "reply-deleted" });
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

  test("adds the model column to an existing table and reads old replies as having no model", () => {
    const old = new Database(":memory:");
    old.run(`CREATE TABLE reply_records (
      trigger_msg_id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, guild_id TEXT NOT NULL,
      status TEXT NOT NULL, page_count INTEGER, finalized_at INTEGER, created_at INTEGER NOT NULL)`);
    old.run("INSERT INTO reply_records VALUES ('t', 'channel', 'guild', 'completed', 1, 2, 1)");
    applyMigrations(old);
    applyMigrations(old);
    old.run("INSERT INTO reply_pages VALUES ('page', 't', 0)");
    const repository = new ReplyReportRepository(old);
    repository.upsert("t", "alice", "slow", 5);
    expect(repository.listSince(0)[0]?.model).toBeNull();
    old.close();
  });
});

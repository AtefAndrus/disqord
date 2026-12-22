import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ReplyRecordRepository } from "../../../src/db/repositories/replyRecord";
import { ReplyResultRepository } from "../../../src/db/repositories/replyResult";
import { applyMigrations } from "../../../src/db/schema";

describe("ReplyResultRepository", () => {
  let database: Database;
  let records: ReplyRecordRepository;
  let results: ReplyResultRepository;

  beforeEach(() => {
    database = new Database(":memory:");
    applyMigrations(database);
    records = new ReplyRecordRepository(database);
    results = new ReplyResultRepository(database);
    records.createPending({ triggerMsgId: "trigger", channelId: "channel", guildId: "guild" });
  });
  afterEach(() => database.close());

  test("keeps results of a finished reply in order and out of its pages", () => {
    records.appendPage("trigger", "page");
    records.finalize("trigger", "completed", 1);
    expect(results.append("trigger", "result-2")).toBe(true);
    results.append("trigger", "result-1");
    expect(results.list("trigger")).toEqual(["result-2", "result-1"]);
    expect(records.listPages("trigger").map(({ pageMsgId }) => pageMsgId)).toEqual(["page"]);
    expect(records.findByPage("result-1")).toBeNull();
  });

  test("records nothing for a message without a reply record", () => {
    expect(results.append("unknown", "result")).toBe(false);
    expect(results.list("unknown")).toEqual([]);
  });

  test("leaves no row behind when the reply record goes, even without foreign keys", () => {
    database.run("PRAGMA foreign_keys = OFF");
    expect(results.append("trigger", "result")).toBe(true);
    records.deleteByChannel("channel");
    expect(results.list("trigger")).toEqual([]);
  });
});

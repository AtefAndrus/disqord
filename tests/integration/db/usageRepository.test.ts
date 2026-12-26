import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { type UsageLog, UsageRepository } from "../../../src/db/repositories/usageRepository";
import { applyMigrations } from "../../../src/db/schema";
import { StatsService } from "../../../src/services/statsService";

let db: Database;
let repository: UsageRepository;

beforeEach(() => {
  db = new Database(":memory:");
  applyMigrations(db);
  repository = new UsageRepository(db);
});

afterEach(() => db.close());

function insert(overrides: Partial<UsageLog> = {}, timestamp?: string): void {
  repository.insert({
    guildId: "guild",
    userId: "alice",
    channelId: "channel",
    source: "chat",
    model: "model-a",
    outcome: "completed",
    usageComplete: true,
    usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, cost: 0.125 },
    keySource: "default",
    latencyMs: 100,
    ...overrides,
  });
  if (timestamp !== undefined) {
    db.run("UPDATE usage_logs SET created_at = ? WHERE id = last_insert_rowid()", [timestamp]);
  }
}

test("preserves missing values as NULL and keeps reported zeroes", () => {
  insert({ outcome: "stopped", usageComplete: false, usage: undefined });
  applyMigrations(db);
  insert({
    source: "cron",
    keySource: "guild",
    usage: {
      prompt_tokens: 10,
      completion_tokens: 0,
      total_tokens: 10,
      cost: 0,
      prompt_tokens_details: { cached_tokens: 2, cache_write_tokens: 0 },
      completion_tokens_details: { reasoning_tokens: 0 },
      cost_details: { server_tool_cost: 0 },
      server_tool_use_details: { web_search_requests: 0 },
    },
  });
  expect(db.query("SELECT * FROM usage_logs ORDER BY id").all()).toMatchObject([
    {
      channel_id: "channel",
      outcome: "stopped",
      usage_complete: 0,
      prompt_tokens: null,
      completion_tokens: null,
      total_tokens: null,
      cached_tokens: null,
      cache_write_tokens: null,
      reasoning_tokens: null,
      web_search_requests: null,
      cost: null,
      server_tool_cost: null,
    },
    {
      source: "cron",
      key_source: "guild",
      usage_complete: 1,
      cached_tokens: 2,
      cache_write_tokens: 0,
      reasoning_tokens: 0,
      web_search_requests: 0,
      cost: 0,
      server_tool_cost: 0,
    },
  ]);
});

test("adds cache_write_tokens to an old table, leaving its rows unknown rather than zero", () => {
  insert({
    usage: {
      prompt_tokens: 100,
      completion_tokens: 20,
      total_tokens: 120,
      prompt_tokens_details: { cached_tokens: 5 },
    },
  });
  db.run("ALTER TABLE usage_logs DROP COLUMN cache_write_tokens");

  applyMigrations(db);
  applyMigrations(db);
  insert({
    usage: {
      prompt_tokens: 100,
      completion_tokens: 20,
      total_tokens: 120,
      prompt_tokens_details: { cached_tokens: 5, cache_write_tokens: 7 },
    },
  });

  expect(
    db
      .query("SELECT prompt_tokens, cached_tokens, cache_write_tokens FROM usage_logs ORDER BY id")
      .all(),
  ).toEqual([
    { prompt_tokens: 100, cached_tokens: 5, cache_write_tokens: null },
    { prompt_tokens: 100, cached_tokens: 5, cache_write_tokens: 7 },
  ]);
});

test("excludes partial usage from sums and computes latency from completed responses", () => {
  insert();
  insert({ outcome: "stopped", usageComplete: false, latencyMs: 200 });
  insert({ outcome: "failed", usageComplete: false, latencyMs: 500 });
  insert({
    usageComplete: false,
    latencyMs: 300,
    usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
  });
  expect(repository.totals({ guildId: "guild" })).toEqual({
    requests: 4,
    stopped: 1,
    failed: 1,
    incompleteCompleted: 1,
    incompleteInterrupted: 2,
    promptTokens: 100,
    completionTokens: 20,
    totalTokens: 120,
    cost: 0.125,
    unknownCost: 3,
    averageLatencyMs: 200,
  });
  expect(repository.totals({ guildId: "elsewhere" })).toMatchObject({
    requests: 0,
    cost: null,
    averageLatencyMs: null,
  });
});

test("adds the transcription's cost to the totals and keeps it in its own column", () => {
  insert({ transcription: { seconds: 12.5, cost: 0.25 } });
  insert({ usageComplete: false, transcription: {} });
  insert();
  expect(
    db.query("SELECT cost, transcription_seconds, transcription_cost FROM usage_logs").all(),
  ).toEqual([
    { cost: 0.125, transcription_seconds: 12.5, transcription_cost: 0.25 },
    { cost: 0.125, transcription_seconds: null, transcription_cost: null },
    { cost: 0.125, transcription_seconds: null, transcription_cost: null },
  ]);
  expect(repository.totals({ guildId: "guild" })).toMatchObject({ cost: 0.5, unknownCost: 1 });
});

test("adds the transcription columns to a table that predates them, keeping its rows", () => {
  insert();
  db.run("ALTER TABLE usage_logs DROP COLUMN transcription_seconds");
  db.run("ALTER TABLE usage_logs DROP COLUMN transcription_cost");
  applyMigrations(db);
  expect(repository.totals({ guildId: "guild" })).toMatchObject({ requests: 1, cost: 0.125 });
});

test("filters ranges in Japan time and ranks only matching rows from the current server", () => {
  const stats = new StatsService(repository, () => Date.parse("2026-01-08T01:00:00Z"));
  insert({}, "2026-01-07 14:59:59");
  insert({}, "2026-01-07 15:00:00");
  insert({ userId: "bob", model: "model-b" }, "2026-01-06 00:00:00");
  insert({ userId: "charlie", model: "model-c" }, "2025-12-20 00:00:00");
  insert({ userId: "dan", model: "model-d" }, "2025-12-11 00:00:00");
  insert({ userId: "alice", model: "model-old" }, "2025-12-01 00:00:00");
  insert({ guildId: "other", userId: "alice" }, "2026-01-08 00:00:00");

  expect(stats.getStats("guild", { type: "user", userId: "alice" }, "today")).toMatchObject({
    totals: { requests: 1 },
    topModels: [{ id: "model-a", requests: 1 }],
    topUsers: [],
  });
  expect(stats.getStats("guild", { type: "user", userId: "alice" }, "month").totals.requests).toBe(
    2,
  );
  expect(stats.getStats("guild", { type: "server" }, "week").totals.requests).toBe(3);
  expect(stats.getStats("guild", { type: "server" }, "month")).toMatchObject({
    totals: { requests: 5 },
    topModels: [
      { id: "model-a", requests: 2 },
      { id: "model-b", requests: 1 },
      { id: "model-c", requests: 1 },
    ],
    topUsers: [
      { id: "alice", requests: 2 },
      { id: "bob", requests: 1 },
      { id: "charlie", requests: 1 },
    ],
  });
  expect(
    stats
      .getStats("guild", { type: "model" }, "all")
      .models.map(({ model, requests }) => [model, requests]),
  ).toEqual([
    ["model-a", 2],
    ["model-b", 1],
    ["model-c", 1],
    ["model-d", 1],
    ["model-old", 1],
  ]);
  expect(stats.getStats("guild", { type: "model", model: "model-a" }, "all")).toMatchObject({
    totals: { requests: 2 },
    models: [],
  });
});

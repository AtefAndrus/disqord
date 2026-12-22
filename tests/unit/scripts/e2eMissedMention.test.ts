import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SnowflakeUtil } from "discord.js";
import {
  deleteUnansweredMention,
  printRecoveryLog,
  recordEarlierMentions,
} from "../../../scripts/e2e/missedMention";
import { ReplyRecordRepository } from "../../../src/db/repositories/replyRecord";
import { applyMigrations } from "../../../src/db/schema";

const MINUTE = 60_000;

interface Posted {
  id: string;
  author: { id: string };
  mentions: { id: string }[];
}

function posted(minutesAgo: number, author = "tester", mentioned = ["bot"]): Posted {
  return {
    id: SnowflakeUtil.generate({ timestamp: Date.now() - minutesAgo * MINUTE }).toString(),
    author: { id: author },
    mentions: mentioned.map((id) => ({ id })),
  };
}

describe("the missed-mention scenario", () => {
  let directory: string;
  let database: Database;
  let records: ReplyRecordRepository;
  let env: { databasePath: string; testerBotId: string };
  let messages: Posted[];
  let writes: string[];
  let log: ReturnType<typeof spyOn>;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "e2e-missed-mention-"));
    env = { databasePath: join(directory, "test.db"), testerBotId: "tester" };
    database = new Database(env.databasePath);
    applyMigrations(database);
    records = new ReplyRecordRepository(database);
    messages = [];
    writes = [];
    log = spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    log.mockRestore();
    database.close();
    rmSync(directory, { recursive: true });
  });

  const request = async (path: string, init?: RequestInit): Promise<Response> => {
    if (init?.method && init.method !== "GET") {
      writes.push(`${init.method} ${path}`);
      return new Response(null, { status: 204 });
    }
    if (path === "/channels/channel") return Response.json({ guild_id: "guild" });
    const url = new URL(path, "https://discord.test");
    const after = BigInt(url.searchParams.get("after") ?? 0);
    const page = messages
      .filter(({ id }) => BigInt(id) > after)
      .sort((left, right) => Number(BigInt(left.id) - BigInt(right.id)))
      .slice(0, Number(url.searchParams.get("limit")))
      .reverse();
    return Response.json(page);
  };

  const prepare = (): Promise<string[]> => recordEarlierMentions("channel", request, env, "bot");

  test("only the tester's mentions of the bot in the past hour are taken out of the recovery", async () => {
    const unrecorded = posted(5);
    const died = posted(4);
    const untouched = [
      posted(70),
      posted(3, "someone"),
      posted(2, "tester", []),
      posted(1, "tester", ["other"]),
    ];
    messages = [unrecorded, died, ...untouched];
    records.createPending({ triggerMsgId: died.id, channelId: "channel", guildId: "guild" });
    records.markPendingFailed();

    expect(await prepare()).toEqual([]);
    // What the bot does when it starts.
    records.markPendingFailed();

    for (const { id } of [unrecorded, died]) expect(records.isRecoverable(id)).toBe(false);
    for (const { id } of untouched) expect(records.findByTrigger(id)).toBeNull();
    expect(writes).toEqual([]);
  });

  test("the record of an answered mention stays as it is", async () => {
    const answered = posted(5);
    messages = [answered];
    records.createPending({ triggerMsgId: answered.id, channelId: "channel", guildId: "guild" });
    records.finalize(answered.id, "completed", 1);
    await prepare();
    expect(records.findByTrigger(answered.id)).toMatchObject({ status: "completed", pageCount: 1 });
  });

  test("mentions beyond the first page are recorded as well", async () => {
    const last = posted(1);
    messages = [...Array.from({ length: 120 }, (_, index) => posted(50 - index / 4, "x")), last];
    await prepare();
    expect(records.isRecoverable(last.id)).toBe(false);
  });

  test("a database without the recovered column is migrated first", async () => {
    const unrecorded = posted(5);
    messages = [unrecorded];
    database.run("ALTER TABLE reply_records DROP COLUMN recovered");
    expect(await prepare()).toEqual([]);
    expect(records.isRecoverable(unrecorded.id)).toBe(false);
  });

  test("a channel that cannot be read stops the run", async () => {
    const problems = await recordEarlierMentions(
      "channel",
      async (path) =>
        path === "/channels/channel"
          ? Response.json({ guild_id: "guild" })
          : new Response(null, { status: 403 }),
      env,
      "bot",
    );
    expect(problems).toEqual(["cannot read the earlier mentions: HTTP 403"]);
  });

  test("a failed run shows what the bot logged about missed messages, or that it logged nothing", () => {
    printRecoveryLog([
      '[t] [INFO] Read the history for missed messages {"pages":1,"found":0}',
      "[t] [INFO] Bot logged in",
      '[t] [INFO] Missed message not answered {"access":"denied"}',
    ]);
    printRecoveryLog([]);
    expect(log.mock.calls.flat()).toEqual([
      '     log: [t] [INFO] Read the history for missed messages {"pages":1,"found":0}',
      '     log: [t] [INFO] Missed message not answered {"access":"denied"}',
      "     log: nothing about missed messages in the bot's stdout",
    ]);
  });

  test.each([
    ["no record", undefined, true],
    ["a failed reply", "failed", true],
    ["a completed reply", "completed", false],
  ] as const)("cleanup with %s deletes the mention: %s", async (_name, status, deleted) => {
    if (status) {
      records.createPending({ triggerMsgId: "100", channelId: "channel", guildId: "guild" });
      records.finalize("100", status, 1);
    }
    expect(await deleteUnansweredMention("100", "channel", request, env)).toEqual([]);
    expect(writes).toEqual(deleted ? ["DELETE /channels/channel/messages/100"] : []);
  });

  test("cleanup before anything was posted deletes nothing", async () => {
    expect(await deleteUnansweredMention(undefined, "channel", request, env)).toEqual([]);
    expect(writes).toEqual([]);
  });
});

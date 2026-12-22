import { Database } from "bun:sqlite";
import { SnowflakeUtil } from "discord.js";
import { ReplyRecordRepository } from "../../src/db/repositories/replyRecord";
import { applyMigrations } from "../../src/db/schema";
import { MENTION_PERIOD_MS } from "../../src/services/missedMessageRecovery";
import { guildOf, type ScenarioEnv } from "./cron";

type Request = (path: string, init?: RequestInit) => Promise<Response>;

const PAGE_SIZE = 100;

function withRecords<T>(env: ScenarioEnv, use: (records: ReplyRecordRepository) => T): T {
  const db = new Database(env.databasePath, { readwrite: true, create: false });
  try {
    // The bot has not started yet, so the database can still lack the columns read here.
    applyMigrations(db);
    return use(new ReplyRecordRepository(db));
  } finally {
    db.close();
  }
}

/**
 * Records the tester's earlier mentions as handled, so that the bot answers only the scenario's own.
 * Without this it would answer those that a bot on another database answered, or that no run did.
 * They are recorded rather than deleted: a run from another worktree may still be reading them.
 */
export async function recordEarlierMentions(
  channelId: string,
  request: Request,
  env: ScenarioEnv,
  botId: string,
): Promise<string[]> {
  const guildId = await guildOf(channelId, request);
  const mentions: string[] = [];
  let after = SnowflakeUtil.generate({ timestamp: Date.now() - MENTION_PERIOD_MS }).toString();
  while (true) {
    const response = await request(
      `/channels/${channelId}/messages?after=${after}&limit=${PAGE_SIZE}`,
    );
    if (!response.ok) return [`cannot read the earlier mentions: HTTP ${response.status}`];
    // Newest first, whichever end the page was read from.
    const page = (await response.json()) as {
      id: string;
      author: { id: string };
      mentions: { id: string }[];
    }[];
    for (const message of page)
      if (message.author.id === env.testerBotId && message.mentions.some(({ id }) => id === botId))
        mentions.push(message.id);
    const newest = page[0]?.id;
    if (newest === undefined || page.length < PAGE_SIZE) break;
    after = newest;
  }
  withRecords(env, (records) => {
    // The bot's start turns these into failed records, which are never recovered again.
    for (const triggerMsgId of mentions)
      records.claimRecovered({ triggerMsgId, channelId, guildId });
  });
  return [];
}

/** The bot's warnings go to stderr, which the child shares, so only the lines of its stdout are kept here. */
export function printRecoveryLog(lines: readonly string[] = []): void {
  const found = lines.filter((line) => /missed message/i.test(line));
  if (found.length === 0)
    console.log("     log: nothing about missed messages in the bot's stdout");
  for (const line of found) console.log(`     log: ${line}`);
}

/** An unanswered mention would be answered by the next start of any bot whose database lacks its record. */
export async function deleteUnansweredMention(
  triggerId: string | undefined,
  channelId: string,
  request: Request,
  env: ScenarioEnv,
): Promise<string[]> {
  if (triggerId === undefined) return [];
  const status = withRecords(env, (records) => records.findByTrigger(triggerId)?.status);
  if (status === "completed") return [];
  const response = await request(`/channels/${channelId}/messages/${triggerId}`, {
    method: "DELETE",
  });
  return response.ok || response.status === 404
    ? []
    : [`cannot delete the unanswered mention: HTTP ${response.status}`];
}

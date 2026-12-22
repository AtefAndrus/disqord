import {
  type Client,
  Events,
  type Guild,
  type GuildTextBasedChannel,
  type Message,
  MessageType,
  type RESTGetAPIGuildMessagesSearchResult,
  Routes,
  SnowflakeUtil,
} from "discord.js";
import type { BotStateRepository } from "../db/repositories/botState";
import type { CreateReplyRecordInput, IRecoveryRecords } from "../db/repositories/replyRecord";
import type { GuildSettings } from "../types";
import { getChannelResponseMode } from "../utils/autoReplyChannel";
import { stopButtonCustomId } from "../utils/buttonBuilder";
import { logger } from "../utils/logger";
import type { ISettingsService } from "./settingsService";

export const MENTION_PERIOD_MS = 60 * 60 * 1000;
export const AUTO_REPLY_PERIOD_MS = 10 * 60 * 1000;
export const MAX_RECOVERED_PER_GUILD = 5;
/** Past the 8 seconds a stopping process keeps writing its replies (`CHAT_SHUTDOWN_TIMEOUT_MS`). */
export const STARTUP_DELAY_MS = 30_000;
export const RECEIPT_INTERVAL_MS = 30_000;
/** Longer than the heartbeat interval in Discord's example (45 s), so that a live connection always passes. */
export const HEARTBEAT_ACK_LIMIT_MS = 60_000;
/** Longer than `HEARTBEAT_ACK_LIMIT_MS`: a connection that died silently is written as receiving for that long. */
export const RECEIPT_MARGIN_MS = 2 * 60 * 1000;

const MAX_PAGES = 8;
const HISTORY_PAGE_SIZE = 100;
const MAX_ROLES_PER_SEARCH = 100;
const MAX_INDEX_WAIT_MS = 30_000;

interface Candidate {
  id: string;
  channelId: string;
  authorId: string;
}

interface Period {
  after: string;
  before: string;
}

type HandleRecovered = (
  message: Message,
  claim: (input: CreateReplyRecordInput) => boolean,
) => Promise<void>;

function snowflakeAt(timestamp: number): string {
  return SnowflakeUtil.generate({
    timestamp,
    increment: 0n,
    processId: 0n,
    workerId: 0n,
  }).toString();
}

function compareIds(left: string, right: string): number {
  return left.length - right.length || (left < right ? -1 : left > right ? 1 : 0);
}

function byId(left: { id: string }, right: { id: string }): number {
  return compareIds(left.id, right.id);
}

export class MissedMessageRecovery {
  private lastReceivedAt: number | null;
  /** Per shard, the READY whose guilds have not all arrived yet. */
  private readonly sessions = new Map<number, { readyAt: number; lastReceivedAt: number | null }>();
  private firstRunAt: number | undefined;
  private queue: Promise<void> = Promise.resolve();

  /** Construct before `login()`: the stored time has to be read before this process writes its own. */
  constructor(
    private readonly client: Client,
    private readonly settingsService: Pick<ISettingsService, "getGuildSettings">,
    private readonly records: IRecoveryRecords,
    private readonly botState: Pick<
      BotStateRepository,
      "readLastReceivedAt" | "writeLastReceivedAt"
    >,
    private readonly isGatewayConnected: () => boolean,
    private readonly handle: HandleRecovered,
    private readonly isClosing: () => boolean,
    private readonly e2eTesterBotId?: string,
    private readonly now: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = Bun.sleep,
  ) {
    this.lastReceivedAt = botState.readLastReceivedAt();
    client.on(Events.Raw, (packet: { t?: string | null }, shardId: number) => {
      if (packet.t === "READY")
        this.sessions.set(shardId, { readyAt: this.now(), lastReceivedAt: this.lastReceivedAt });
    });
    client.on(Events.ShardReady, (shardId) => {
      // The guild-wait timer of a closed session emits this too, with no READY of its own.
      const session = this.sessions.get(shardId);
      if (!session) return;
      this.sessions.delete(shardId);
      this.firstRunAt ??= this.now() + STARTUP_DELAY_MS;
      void this.start(shardId, session.readyAt, session.lastReceivedAt, this.firstRunAt);
    });
  }

  recordReceipt(): void {
    const now = this.now();
    if (
      !this.isGatewayConnected() ||
      this.client.ws.shards.some((shard) => now - shard.lastPingTimestamp > HEARTBEAT_ACK_LIMIT_MS)
    )
      return;
    this.lastReceivedAt = now;
    try {
      this.botState.writeLastReceivedAt(now);
    } catch (error) {
      logger.warn("Failed to store the last receipt time", { error });
    }
  }

  private async start(
    shardId: number,
    readyAt: number,
    lastReceivedAt: number | null,
    notBefore: number,
  ): Promise<void> {
    const delay = notBefore - this.now();
    if (delay > 0) await this.sleep(delay);
    this.queue = this.queue
      .then(() => this.recoverShard(shardId, readyAt, lastReceivedAt))
      .catch((error: unknown) => {
        logger.error("Missed message recovery failed", { shardId, error });
      });
  }

  private async recoverShard(
    shardId: number,
    readyAt: number,
    lastReceivedAt: number | null,
  ): Promise<void> {
    const startedAt = this.now();
    const before = snowflakeAt(readyAt);
    const mentions = { after: snowflakeAt(startedAt - MENTION_PERIOD_MS), before };
    const autoReplies =
      lastReceivedAt === null
        ? null
        : {
            after: snowflakeAt(
              Math.max(lastReceivedAt - RECEIPT_MARGIN_MS, startedAt - AUTO_REPLY_PERIOD_MS),
            ),
            before,
          };
    for (const guild of [...this.client.guilds.cache.values()]) {
      if (this.isClosing()) return;
      if (guild.shardId !== shardId || !guild.available) continue;
      try {
        await this.recoverGuild(guild, mentions, autoReplies);
      } catch (error) {
        logger.warn("Missed message recovery failed in a guild", { guildId: guild.id, error });
      }
    }
  }

  private async recoverGuild(
    guild: Guild,
    mentions: Period,
    autoReplies: Period | null,
  ): Promise<void> {
    const settings = await this.settingsService.getGuildSettings(guild.id);
    const found = [
      ...(await this.findMentions(guild, mentions)),
      ...(autoReplies ? await this.findAutoReplyMessages(guild, settings, autoReplies) : []),
    ].sort(byId);
    // Answered messages take part here: with them filtered out first, an earlier message of the
    // same author would become the last one and get an answer of its own.
    const last = new Map(found.map((item) => [`${item.channelId}:${item.authorId}`, item]));
    const targets = [...last.values()]
      .sort(byId)
      .filter((target) => this.records.isRecoverable(target.id));

    let attempted = 0;
    for (const [index, target] of targets.entries()) {
      if (this.isClosing()) return;
      if (attempted >= MAX_RECOVERED_PER_GUILD) {
        logger.warn("Missed messages over the limit are not answered", {
          guildId: guild.id,
          count: targets.length - index,
        });
        return;
      }
      try {
        await this.recoverMessage(guild, target);
      } catch (error) {
        logger.warn("Failed to recover a missed message", {
          guildId: guild.id,
          messageId: target.id,
          error,
        });
      }
      if (!this.records.isRecoverable(target.id)) attempted++;
    }
  }

  private async recoverMessage(guild: Guild, target: Candidate): Promise<void> {
    const channel = await this.client.channels.fetch(target.channelId);
    if (!channel?.isTextBased() || channel.isDMBased()) return;
    // The history rather than another search: it carries reactions and has no index to lag behind.
    const following = await channel.messages.fetch({
      after: String(BigInt(target.id) - 1n),
      limit: HISTORY_PAGE_SIZE,
      cache: false,
    });
    const message = following.get(target.id);
    if (!message || message.reactions.cache.some((reaction) => reaction.me)) return;
    const stopButton = JSON.stringify(stopButtonCustomId(target.id));
    if (
      following.some(
        (other) =>
          other.author.id === this.client.user?.id &&
          (other.reference?.messageId === target.id ||
            JSON.stringify(other.components).includes(stopButton)),
      )
    )
      return;
    // A message read over REST has no member, and without one the author's permissions cannot be read.
    await guild.members.fetch(target.authorId);
    if (this.isClosing()) return;
    logger.info("Recovering a missed message", { guildId: guild.id, messageId: target.id });
    await this.handle(message, (input) => this.records.claimRecovered(input));
  }

  private async findMentions(guild: Guild, period: Period): Promise<Candidate[]> {
    const botId = this.client.user?.id;
    if (!botId) return [];
    const me = guild.members.me ?? (await guild.members.fetchMe());
    const roleIds = [...me.roles.cache.keys()].filter((id) => id !== guild.id);
    // Two searches, because Discord does not document whether both filters in one mean "either".
    const users = await this.search(guild.id, "mentions", [botId], period);
    const roles = await this.search(
      guild.id,
      "mentions_role_id",
      roleIds.slice(0, MAX_ROLES_PER_SEARCH),
      period,
    );
    return [...users, ...roles];
  }

  private async search(
    guildId: string,
    filter: "mentions" | "mentions_role_id",
    ids: readonly string[],
    { after, before }: Period,
  ): Promise<Candidate[]> {
    const found: Candidate[] = [];
    if (ids.length === 0) return found;
    let minId = after;
    try {
      for (let page = 0; page < MAX_PAGES; page++) {
        const query = new URLSearchParams([
          ...ids.map((id) => [filter, id]),
          ["min_id", minId],
          ["max_id", before],
          ["include_nsfw", "true"],
          ["sort_by", "timestamp"],
          ["sort_order", "asc"],
        ]);
        const messages = (await this.searchPage(guildId, query)).sort(byId);
        // Not a short page: Discord documents that a page can hold fewer results than there are.
        const lastId = messages.at(-1)?.id;
        if (lastId === undefined || this.isClosing()) return found;
        for (const message of messages) {
          if (this.isAnswerable(message.author, message.webhook_id, message.type))
            found.push({
              id: message.id,
              channelId: message.channel_id,
              authorId: message.author.id,
            });
        }
        minId = lastId;
      }
      logger.warn("Missed mention search stopped at the page limit", { guildId, filter });
    } catch (error) {
      logger.warn("Missed mention search failed", { guildId, filter, error });
    }
    return found;
  }

  private async searchPage(
    guildId: string,
    query: URLSearchParams,
  ): Promise<
    Extract<RESTGetAPIGuildMessagesSearchResult, { messages: unknown }>["messages"][number]
  > {
    const get = async (): Promise<RESTGetAPIGuildMessagesSearchResult> =>
      (await this.client.rest.get(Routes.guildMessagesSearch(guildId), {
        query,
      })) as RESTGetAPIGuildMessagesSearchResult;
    let result = await get();
    if (!("messages" in result)) {
      await this.sleep(Math.min(Math.max(result.retry_after, 1) * 1000, MAX_INDEX_WAIT_MS));
      if (this.isClosing()) return [];
      result = await get();
    }
    if (!("messages" in result)) throw new Error("The message search index is not ready");
    return result.messages.flat();
  }

  private async findAutoReplyMessages(
    guild: Guild,
    settings: GuildSettings,
    { after, before }: Period,
  ): Promise<Candidate[]> {
    const found: Candidate[] = [];
    for (const channel of [...guild.channels.cache.values()]) {
      if (this.isClosing()) return found;
      const parentId = channel.isThread() ? channel.parentId : null;
      if (
        !channel.isTextBased() ||
        getChannelResponseMode(settings, channel.id, parentId) !== "automatic" ||
        !channel.lastMessageId ||
        compareIds(channel.lastMessageId, after) <= 0
      )
        continue;
      try {
        for (const message of await this.readHistory(channel, after, before)) {
          if (this.isAnswerable(message.author, message.webhookId, message.type))
            found.push({ id: message.id, channelId: channel.id, authorId: message.author.id });
        }
      } catch (error) {
        logger.warn("Failed to read an auto-reply channel for missed messages", {
          guildId: guild.id,
          channelId: channel.id,
          error,
        });
      }
    }
    return found;
  }

  private async readHistory(
    channel: GuildTextBasedChannel,
    after: string,
    before: string,
  ): Promise<Message[]> {
    const found: Message[] = [];
    let cursor = after;
    for (let page = 0; page < MAX_PAGES; page++) {
      const messages = [
        ...(
          await channel.messages.fetch({ after: cursor, limit: HISTORY_PAGE_SIZE, cache: false })
        ).values(),
      ].sort(byId);
      // Get Channel Messages takes only one of `before` and `after`.
      found.push(...messages.filter(({ id }) => compareIds(id, before) < 0));
      const last = messages.at(-1);
      if (
        !last ||
        messages.length < HISTORY_PAGE_SIZE ||
        compareIds(last.id, before) >= 0 ||
        this.isClosing()
      )
        return found;
      cursor = last.id;
    }
    logger.warn("Missed message history stopped at the page limit", { channelId: channel.id });
    return found;
  }

  private isAnswerable(
    author: { id: string; bot?: boolean },
    webhookId: string | null | undefined,
    type: MessageType,
  ): boolean {
    return (
      !webhookId &&
      (!author.bot || author.id === this.e2eTesterBotId) &&
      (type === MessageType.Default || type === MessageType.Reply)
    );
  }
}

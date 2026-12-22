import {
  ChannelType,
  type Client,
  Events,
  type Guild,
  type GuildMember,
  type GuildTextBasedChannel,
  type Message,
  MessageType,
  PermissionFlagsBits,
  SnowflakeUtil,
} from "discord.js";
import type { BotStateRepository } from "../db/repositories/botState";
import type { CreateReplyRecordInput, IRecoveryRecords } from "../db/repositories/replyRecord";
import type { GuildSettings } from "../types";
import { getChannelResponseMode } from "../utils/autoReplyChannel";
import { stopButtonCustomId } from "../utils/buttonBuilder";
import { logger } from "../utils/logger";
import { DiscordRestBudget } from "./discordMessageReader";
import { type AuthorizationChannelLike, checkConversationAccess } from "./messageAuthorization";
import type { ISettingsService } from "./settingsService";

export const MENTION_PERIOD_MS = 60 * 60 * 1000;
export const AUTO_REPLY_PERIOD_MS = 10 * 60 * 1000;
export const MAX_RECOVERED_PER_GUILD = 5;
/** From READY. Shards and guilds wait for each other's replies, so the last ones can come up long after it. */
export const ANSWER_LIMIT_MS = MENTION_PERIOD_MS;
/** Past the 8 seconds a stopping process keeps writing its replies (`CHAT_SHUTDOWN_TIMEOUT_MS`). */
export const STARTUP_DELAY_MS = 30_000;
export const RECEIPT_INTERVAL_MS = 30_000;
/** Longer than the heartbeat interval in Discord's example (45 s), so that a live connection always passes. */
export const HEARTBEAT_ACK_LIMIT_MS = 60_000;
/** Longer than `HEARTBEAT_ACK_LIMIT_MS`: a connection that died silently is written as receiving for that long. */
export const RECEIPT_MARGIN_MS = 2 * 60 * 1000;

/** Keeps one busy channel from using up the pages of its guild. */
const MAX_PAGES_PER_CHANNEL = 8;
/** One second's worth of the 50 requests per second that Discord allows a bot over all routes. */
const MAX_REQUESTS_PER_GUILD = 50;
/** The following history, the author, the channel, its parent, and the author's thread membership. */
const MAX_REQUESTS_PER_CHECK = 5;
/** Leaves enough to check as many messages as can be answered, or a guild this busy would get no answer. */
const MAX_PAGES_PER_GUILD =
  MAX_REQUESTS_PER_GUILD - MAX_RECOVERED_PER_GUILD * MAX_REQUESTS_PER_CHECK;
const HISTORY_PAGE_SIZE = 100;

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

function canRead(channel: GuildTextBasedChannel, member: GuildMember): boolean {
  const permissions = channel.permissionsFor(member);
  return (
    permissions?.has(PermissionFlagsBits.ViewChannel) === true &&
    permissions.has(PermissionFlagsBits.ReadMessageHistory) &&
    (!channel.isVoiceBased() || permissions.has(PermissionFlagsBits.Connect))
  );
}

/**
 * Read and post. Thread permissions come from the parent channel, so the state of the thread itself
 * (private without the bot, or locked) is checked apart.
 */
function canBotAnswer(channel: GuildTextBasedChannel, me: GuildMember): boolean {
  if (!canRead(channel, me)) return false;
  const permissions = channel.permissionsFor(me);
  if (!channel.isThread()) return permissions?.has(PermissionFlagsBits.SendMessages) === true;
  return (
    permissions?.has(PermissionFlagsBits.SendMessagesInThreads) === true &&
    (permissions.has(PermissionFlagsBits.ManageThreads) ||
      (!channel.locked && (channel.type !== ChannelType.PrivateThread || channel.joined)))
  );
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
    // Both ends come from READY: counted from now, the replies of earlier shards would shorten the period.
    const before = snowflakeAt(readyAt);
    const period = { after: snowflakeAt(readyAt - MENTION_PERIOD_MS), before };
    const autoReplyAfter =
      lastReceivedAt === null
        ? null
        : snowflakeAt(Math.max(lastReceivedAt - RECEIPT_MARGIN_MS, readyAt - AUTO_REPLY_PERIOD_MS));
    const answerBy = readyAt + ANSWER_LIMIT_MS;
    for (const guild of [...this.client.guilds.cache.values()]) {
      if (this.isClosing()) return;
      if (this.now() > answerBy) {
        logger.warn("Missed message recovery ran out of time", { shardId });
        return;
      }
      if (guild.shardId !== shardId || !guild.available) continue;
      try {
        await this.recoverGuild(guild, period, autoReplyAfter, answerBy);
      } catch (error) {
        logger.warn("Missed message recovery failed in a guild", { guildId: guild.id, error });
      }
    }
  }

  private async recoverGuild(
    guild: Guild,
    period: Period,
    autoReplyAfter: string | null,
    answerBy: number,
  ): Promise<void> {
    const settings = await this.settingsService.getGuildSettings(guild.id);
    const me = guild.members.me ?? (await guild.members.fetchMe());
    const pages = new DiscordRestBudget(MAX_PAGES_PER_GUILD);
    const found = (
      await this.findCandidates(guild, me, settings, period, autoReplyAfter, pages)
    ).sort(byId);
    // Answered messages take part here: with them filtered out first, an earlier message of the
    // same author would become the last one and get an answer of its own.
    const last = new Map(found.map((item) => [`${item.channelId}:${item.authorId}`, item]));
    const targets = [...last.values()]
      .sort(byId)
      .filter((target) => this.records.isRecoverable(target.id));

    const requests = new DiscordRestBudget(MAX_REQUESTS_PER_GUILD - pages.used);
    let attempted = 0;
    for (const [index, target] of targets.entries()) {
      if (this.isClosing()) return;
      const tooLate = this.now() > answerBy;
      if (tooLate || attempted >= MAX_RECOVERED_PER_GUILD) {
        logger.warn("Missed messages over the limit are not answered", {
          guildId: guild.id,
          count: targets.length - index,
          limit: tooLate ? "time" : "count",
        });
        return;
      }
      try {
        await this.recoverMessage(guild, me, target, answerBy, requests);
      } catch (error) {
        logger.warn("Failed to recover a missed message", {
          guildId: guild.id,
          messageId: target.id,
          error,
        });
      }
      // Messages that end without a record, as those nobody pays for, never reach the count above.
      if (requests.refused) {
        logger.warn("Missed messages over the limit are not answered", {
          guildId: guild.id,
          count: targets.length - index,
          limit: "requests",
        });
        return;
      }
      if (!this.records.isRecoverable(target.id)) attempted++;
    }
  }

  /** The loop's own check is not enough: the requests of `recoverMessage` can outlast both. */
  private mustStop(target: Candidate, answerBy: number): boolean {
    if (this.isClosing()) return true;
    if (this.now() <= answerBy) return false;
    logger.warn("Missed message recovery ran out of time", { messageId: target.id });
    return true;
  }

  private async recoverMessage(
    guild: Guild,
    me: GuildMember,
    target: Candidate,
    answerBy: number,
    requests: DiscordRestBudget,
  ): Promise<void> {
    const cached = guild.channels.cache.get(target.channelId);
    if (!cached?.isTextBased() || !canBotAnswer(cached, me) || !requests.consume()) return;
    // Not the messages already read: those end at READY, and a stopping process can reply after it.
    const following = await cached.messages.fetch({
      after: String(BigInt(target.id) - 1n),
      limit: HISTORY_PAGE_SIZE,
      cache: false,
    });
    const message = following.get(target.id);
    if (!message) return;
    const stopButton = JSON.stringify(stopButtonCustomId(target.id));
    if (
      message.reactions.cache.some((reaction) => reaction.me) ||
      following.some(
        (other) =>
          other.author.id === this.client.user?.id &&
          (other.reference?.messageId === target.id ||
            JSON.stringify(other.components).includes(stopButton)),
      )
    ) {
      logger.info("Missed message already answered", { messageId: target.id });
      return;
    }
    if (this.mustStop(target, answerBy) || !requests.consume()) return;
    // Forced: role changes are among the events missed while the bot was down. Cached: a message
    // read over REST takes its member from the cache.
    const author = await guild.members.fetch({ user: target.authorId, force: true });
    // Forced as well: the connection can have dropped since READY, and overwrites changed meanwhile.
    // A thread takes its permissions from its parent.
    if (cached.isThread()) {
      if (!cached.parentId || !requests.consume()) return;
      await this.client.channels.fetch(cached.parentId, { force: true });
    }
    if (!requests.consume()) return;
    const channel = await this.client.channels.fetch(target.channelId, { force: true });
    if (!channel?.isTextBased() || channel.isDMBased()) return;
    const access =
      canBotAnswer(channel, me) && canRead(channel, author)
        ? await checkConversationAccess(
            {
              channel: channel as unknown as AuthorizationChannelLike,
              author: message.author,
              member: author,
              client: this.client,
            },
            me,
            requests,
          )
        : "denied";
    if (access !== "allowed") {
      logger.info("Missed message not answered", { messageId: target.id, access });
      return;
    }
    if (this.mustStop(target, answerBy)) return;
    logger.info("Recovering a missed message", { guildId: guild.id, messageId: target.id });
    await this.handle(message, (input) => this.records.claimRecovered(input));
  }

  /** Reads the channels posted in since the period began, and keeps what the normal path would answer. */
  private async findCandidates(
    guild: Guild,
    me: GuildMember,
    settings: GuildSettings,
    period: Period,
    autoReplyAfter: string | null,
    pages: DiscordRestBudget,
  ): Promise<Candidate[]> {
    const modeOf = (channel: GuildTextBasedChannel): ReturnType<typeof getChannelResponseMode> =>
      getChannelResponseMode(settings, channel.id, channel.isThread() ? channel.parentId : null);
    const channels = [...guild.channels.cache.values()]
      .filter(
        (channel): channel is GuildTextBasedChannel =>
          channel.isTextBased() &&
          !!channel.lastMessageId &&
          compareIds(channel.lastMessageId, period.after) > 0 &&
          modeOf(channel) !== "blocked" &&
          canBotAnswer(channel, me),
      )
      .sort((left, right) => compareIds(right.lastMessageId ?? "", left.lastMessageId ?? ""));
    const found: Candidate[] = [];
    for (const [index, channel] of channels.entries()) {
      const automaticAfter = modeOf(channel) === "automatic" ? autoReplyAfter : null;
      try {
        for await (const message of this.readHistory(channel, period, pages)) {
          if (
            this.isAnswerable(message) &&
            (message.mentions.has(me.id, { ignoreEveryone: true }) ||
              (automaticAfter !== null && compareIds(message.id, automaticAfter) > 0))
          )
            found.push({ id: message.id, channelId: channel.id, authorId: message.author.id });
        }
      } catch (error) {
        logger.warn("Failed to read a channel for missed messages", {
          guildId: guild.id,
          channelId: channel.id,
          error,
        });
      }
      if (pages.refused) {
        logger.warn("Missed message history stopped at the page limit of a guild", {
          guildId: guild.id,
          unfinishedChannels: channels.length - index,
        });
        break;
      }
    }
    if (pages.used > 0)
      logger.info("Read the history for missed messages", {
        guildId: guild.id,
        pages: pages.used,
        found: found.length,
      });
    return found;
  }

  /** Newest first: a limit then cuts off the oldest messages, never the last one of an author. */
  private async *readHistory(
    channel: GuildTextBasedChannel,
    { after, before }: Period,
    pages: DiscordRestBudget,
  ): AsyncGenerator<Message> {
    let cursor = before;
    for (let page = 0; page < MAX_PAGES_PER_CHANNEL; page++) {
      if (this.isClosing() || !pages.consume()) return;
      const messages = [
        ...(
          await channel.messages.fetch({ before: cursor, limit: HISTORY_PAGE_SIZE, cache: false })
        ).values(),
      ].sort(byId);
      // Get Channel Messages takes only one of `before` and `after`.
      yield* messages.filter(({ id }) => compareIds(id, after) > 0);
      const oldest = messages[0];
      if (!oldest || messages.length < HISTORY_PAGE_SIZE || compareIds(oldest.id, after) <= 0)
        return;
      cursor = oldest.id;
    }
    logger.warn("Missed message history stopped at the page limit of a channel", {
      channelId: channel.id,
    });
  }

  private isAnswerable({ author, webhookId, type }: Message): boolean {
    return (
      !webhookId &&
      (!author.bot || author.id === this.e2eTesterBotId) &&
      (type === MessageType.Default || type === MessageType.Reply)
    );
  }
}

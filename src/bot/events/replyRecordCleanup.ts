import type { IReplyRecordService } from "../../services/replyRecordService";
import { logger } from "../../utils/logger";

type ReplyRecordDeleter = Pick<
  IReplyRecordService,
  "deleteByGuild" | "deleteByChannel" | "deleteGuildsNotIn"
>;

export interface ReplyRecordCleanupHandlers {
  guildDelete(guild: { id: string }): Promise<void>;
  channelDelete(channel: { id: string }): Promise<void>;
  threadDelete(thread: { id: string }): Promise<void>;
  /** Handles the deletions discord.js does not report, or reports only for what is in its cache. */
  rawPacket(packet: { t?: string | null; d?: unknown }, shardId: number): Promise<void>;
  /** Run once the client is ready, with every guild it is in, to catch guilds left while stopped. */
  reconcileGuilds(guildIds: Iterable<string>): Promise<void>;
}

/**
 * Reply records are kept without a time limit and removed only when their
 * range can no longer be read. Some deletions leave them behind: a thread
 * under a deleted parent, and anything deleted while the bot was disconnected
 * other than a whole guild. Those channels are never read again, so the rows
 * only take space.
 *
 * Reports of a reply go with its record. Message and thread deletions are
 * taken from the raw packets because discord.js emits `messageDelete` and
 * `threadDelete` only for what is in its cache, which lacks older messages and
 * threads archived before the bot started. A new session sends no GUILD_DELETE
 * for a guild left while disconnected, and discord.js keeps that guild cached,
 * so the guild list in READY is compared with the cache.
 */
export function createReplyRecordCleanupHandlers(
  service: ReplyRecordDeleter,
  cron?: {
    deleteByGuild(guildId: string): number;
    deleteByChannel(channelId: string): number;
    deleteGuildsNotIn(guildIds: readonly string[]): number;
  },
  apiKeys?: {
    removeGuild(guildId: string): void;
    removeGuildsNotIn(guildIds: readonly string[]): void;
  },
  reports?: { deleteByPages(pageMsgIds: readonly string[]): number },
  cachedGuildIds: (shardId: number) => Iterable<string> = () => [],
  waiting?: { delete(messageIds: readonly string[]): void },
  mcp?: {
    deleteByGuild(guildId: string): number;
    deleteGuildsNotIn(guildIds: readonly string[]): number;
  },
): ReplyRecordCleanupHandlers {
  const log = (scope: string, id: string, removed: number): void => {
    if (removed > 0)
      logger.info(
        `[replyRecord] removed ${removed} records ${id ? `for ${scope} ${id}` : `of ${scope}`}`,
      );
  };
  const clean = async (
    scope: string,
    id: string,
    replyDelete: () => Promise<number>,
    cronDelete: () => number | undefined,
    apiKeyDelete: () => void = () => {},
    mcpDelete: () => number | undefined = () => undefined,
  ): Promise<void> => {
    const [reply, cronResult, apiKeyResult, mcpResult] = await Promise.allSettled([
      Promise.resolve().then(replyDelete),
      Promise.resolve().then(cronDelete),
      Promise.resolve().then(apiKeyDelete),
      Promise.resolve().then(mcpDelete),
    ]);
    if (mcpResult.status === "rejected") logger.error("MCP server cleanup failed", { scope, id });
    else if (mcpResult.value)
      logger.info(
        `[mcp] removed ${mcpResult.value} servers ${id ? `for ${scope} ${id}` : `of ${scope}`}`,
      );
    if (apiKeyResult.status === "rejected") logger.error("API key cleanup failed", { scope, id });
    if (reply.status === "fulfilled") log(scope, id, reply.value);
    if (cronResult.status === "fulfilled" && cronResult.value !== undefined && cronResult.value > 0)
      logger.info(
        `[cron] removed ${cronResult.value} records ${id ? `for ${scope} ${id}` : `of ${scope}`}`,
      );
    if (reply.status === "rejected") {
      // Only one error can be thrown, so the cron one is logged here rather than lost.
      if (cronResult.status === "rejected")
        logger.error("Cron cleanup failed", { scope, id, error: cronResult.reason });
      throw reply.reason;
    }
    if (cronResult.status === "rejected") throw cronResult.reason;
    if (apiKeyResult.status === "rejected") throw apiKeyResult.reason;
    if (mcpResult.status === "rejected") throw mcpResult.reason;
  };
  const handlers: ReplyRecordCleanupHandlers = {
    guildDelete: async (guild) => {
      await clean(
        "guild",
        guild.id,
        () => service.deleteByGuild(guild.id),
        () => cron?.deleteByGuild(guild.id),
        () => apiKeys?.removeGuild(guild.id),
        () => mcp?.deleteByGuild(guild.id),
      );
    },
    channelDelete: async (channel) => {
      await clean(
        "channel",
        channel.id,
        () => service.deleteByChannel(channel.id),
        () => cron?.deleteByChannel(channel.id),
      );
    },
    threadDelete: async (thread) => {
      await clean(
        "thread",
        thread.id,
        () => service.deleteByChannel(thread.id),
        () => cron?.deleteByChannel(thread.id),
      );
    },
    rawPacket: async (packet, shardId) => {
      if (packet.t === "THREAD_DELETE")
        return handlers.threadDelete({ id: (packet.d as { id: string }).id });
      if (packet.t === "READY") {
        const { guilds } = packet.d as { guilds: { id: string }[] };
        const joined = new Set(guilds.map(({ id }) => id));
        const left = [...cachedGuildIds(shardId)].filter((id) => !joined.has(id));
        await Promise.all(left.map((id) => handlers.guildDelete({ id })));
        return;
      }
      if (packet.t !== "MESSAGE_DELETE" && packet.t !== "MESSAGE_DELETE_BULK") return;
      const { id, ids } = packet.d as { id?: string; ids?: string[] };
      const deleted = ids ?? (id ? [id] : []);
      waiting?.delete(deleted);
      reports?.deleteByPages(deleted);
    },
    reconcileGuilds: async (guildIds) => {
      const ids = [...guildIds];
      await clean(
        "guilds left",
        "",
        () => service.deleteGuildsNotIn(ids),
        () => cron?.deleteGuildsNotIn(ids),
        () => apiKeys?.removeGuildsNotIn(ids),
        () => mcp?.deleteGuildsNotIn(ids),
      );
    },
  };
  return handlers;
}

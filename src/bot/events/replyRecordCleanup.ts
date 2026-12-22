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
  /** Removes the reports of replies whose page a MESSAGE_DELETE or MESSAGE_DELETE_BULK names. */
  rawPacket(packet: { t?: string | null; d?: unknown }): Promise<void>;
  /** Run once the client is ready, with every guild it is in, to catch guilds left while stopped. */
  reconcileGuilds(guildIds: Iterable<string>): Promise<void>;
}

/**
 * Reply records are kept without a time limit and removed only when their
 * range can no longer be read. Deletions discord.js does not report are left
 * behind: a thread outside the cache, a thread under a deleted parent, and
 * anything deleted while the bot was stopped other than a whole guild. Those
 * channels are never read again, so the rows only take space.
 *
 * Reports of a reply go with its record. Message deletions are taken from the
 * raw packets because discord.js emits `messageDelete` only for a message in
 * its cache, and a reported reply is usually older than that.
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
): ReplyRecordCleanupHandlers {
  const log = (scope: string, id: string, removed: number): void => {
    if (removed > 0)
      console.info(
        `[replyRecord] removed ${removed} records ${id ? `for ${scope} ${id}` : `of ${scope}`}`,
      );
  };
  const clean = async (
    scope: string,
    id: string,
    replyDelete: () => Promise<number>,
    cronDelete: () => number | undefined,
    apiKeyDelete: () => void = () => {},
  ): Promise<void> => {
    const [reply, cronResult, apiKeyResult] = await Promise.allSettled([
      Promise.resolve().then(replyDelete),
      Promise.resolve().then(cronDelete),
      Promise.resolve().then(apiKeyDelete),
    ]);
    if (apiKeyResult.status === "rejected") logger.error("API key cleanup failed", { scope, id });
    if (reply.status === "fulfilled") log(scope, id, reply.value);
    if (cronResult.status === "fulfilled" && cronResult.value !== undefined && cronResult.value > 0)
      console.info(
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
  };
  return {
    guildDelete: async (guild) => {
      await clean(
        "guild",
        guild.id,
        () => service.deleteByGuild(guild.id),
        () => cron?.deleteByGuild(guild.id),
        () => apiKeys?.removeGuild(guild.id),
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
    rawPacket: async (packet) => {
      if (packet.t !== "MESSAGE_DELETE" && packet.t !== "MESSAGE_DELETE_BULK") return;
      const { id, ids } = packet.d as { id?: string; ids?: string[] };
      reports?.deleteByPages(ids ?? (id ? [id] : []));
    },
    reconcileGuilds: async (guildIds) => {
      const ids = [...guildIds];
      await clean(
        "guilds left",
        "",
        () => service.deleteGuildsNotIn(ids),
        () => cron?.deleteGuildsNotIn(ids),
        () => apiKeys?.removeGuildsNotIn(ids),
      );
    },
  };
}

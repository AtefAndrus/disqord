import type { IConversationBoundaryRepository } from "../../db/repositories/conversationBoundary";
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
  messageDelete(message: { id: string }): void;
  /** Run once the client is ready, with every guild it is in, to catch guilds left while stopped. */
  reconcileGuilds(guildIds: Iterable<string>): Promise<void>;
}

/**
 * Reply records are kept without a time limit and removed only when their
 * range can no longer be read. Deletions discord.js does not report are left
 * behind: a thread outside the cache, a thread under a deleted parent, and
 * anything deleted while the bot was stopped other than a whole guild. Those
 * channels are never read again, so the rows only take space.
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
  boundaries?: Pick<
    IConversationBoundaryRepository,
    "deleteByGuild" | "deleteByChannel" | "deleteGuildsNotIn" | "deleteByMessage"
  >,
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
  const cleanBoundaries = (scope: string, id: string, remove: () => number): void => {
    try {
      remove();
    } catch (error) {
      logger.error("Conversation boundary cleanup failed", { scope, id, error });
    }
  };
  return {
    guildDelete: async (guild) => {
      if (boundaries) cleanBoundaries("guild", guild.id, () => boundaries.deleteByGuild(guild.id));
      await clean(
        "guild",
        guild.id,
        () => service.deleteByGuild(guild.id),
        () => cron?.deleteByGuild(guild.id),
        () => apiKeys?.removeGuild(guild.id),
      );
    },
    channelDelete: async (channel) => {
      if (boundaries)
        cleanBoundaries("channel", channel.id, () => boundaries.deleteByChannel(channel.id));
      await clean(
        "channel",
        channel.id,
        () => service.deleteByChannel(channel.id),
        () => cron?.deleteByChannel(channel.id),
      );
    },
    threadDelete: async (thread) => {
      if (boundaries)
        cleanBoundaries("thread", thread.id, () => boundaries.deleteByChannel(thread.id));
      await clean(
        "thread",
        thread.id,
        () => service.deleteByChannel(thread.id),
        () => cron?.deleteByChannel(thread.id),
      );
    },
    reconcileGuilds: async (guildIds) => {
      const ids = [...guildIds];
      if (boundaries) cleanBoundaries("guilds left", "", () => boundaries.deleteGuildsNotIn(ids));
      await clean(
        "guilds left",
        "",
        () => service.deleteGuildsNotIn(ids),
        () => cron?.deleteGuildsNotIn(ids),
        () => apiKeys?.removeGuildsNotIn(ids),
      );
    },
    messageDelete: (message) => {
      if (boundaries)
        cleanBoundaries("message", message.id, () => boundaries.deleteByMessage(message.id));
    },
  };
}

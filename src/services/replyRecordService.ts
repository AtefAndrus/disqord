import type {
  CreateReplyRecordInput,
  IReplyRecordRepository,
  ReplyGeneration,
  ReplyPage,
  ReplyRecord,
  ReplyRecordStatus,
} from "../db/repositories/replyRecord";

export interface AppendReplyPageResult {
  recorded: boolean;
  finalized: boolean;
}

export interface IReplyRecordService {
  deletePendingWithoutPages(triggerMsgId: string): Promise<boolean>;
  createPending(input: CreateReplyRecordInput): Promise<boolean>;
  appendPage(triggerMsgId: string, pageMsgId: string): Promise<AppendReplyPageResult>;
  removePage(pageMsgId: string): Promise<boolean>;
  finalize(
    triggerMsgId: string,
    status: Exclude<ReplyRecordStatus, "pending">,
    pageCount: number,
    model?: string,
  ): Promise<boolean>;
  reopenLatest(triggerMsgId: string, settledAt: number | null): Promise<boolean>;
  findLatestReply(channelId: string): ReplyRecord | null;
  findByTrigger(triggerMsgId: string): ReplyRecord | null;
  findByPage(pageMsgId: string): ReplyRecord | null;
  listPages(triggerMsgId: string): ReplyPage[];
  /** Appends the OpenRouter generations of a reply after the ones already saved, in the given order. */
  saveGenerations(triggerMsgId: string, generations: readonly ReplyGeneration[]): Promise<boolean>;
  listGenerations(triggerMsgId: string): ReplyGeneration[];
  markPendingFailed(): Promise<number>;
  deleteByGuild(guildId: string): Promise<number>;
  deleteByChannel(channelId: string): Promise<number>;
  deleteGuildsNotIn(guildIds: readonly string[]): Promise<number>;
}

function operationError(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/**
 * Only `finalize` sets `finalizedAt`; a startup's `markPendingFailed` leaves it as it was, which is
 * null unless the reply was being regenerated.
 * A record failed that way may belong to another process still streaming into the
 * same database, so its late pages are left in Discord instead of being deleted.
 */
function isFinalized(record: ReplyRecord | null): boolean {
  return record !== null && record.status !== "pending" && record.finalizedAt !== null;
}

export class ReplyRecordService implements IReplyRecordService {
  constructor(private readonly repository: IReplyRecordRepository) {}

  async deletePendingWithoutPages(triggerMsgId: string): Promise<boolean> {
    try {
      return this.repository.deletePendingWithoutPages(triggerMsgId);
    } catch (error) {
      console.error("[replyRecord] deletePendingWithoutPages failed", operationError(error));
      return false;
    }
  }

  async createPending(input: CreateReplyRecordInput): Promise<boolean> {
    try {
      return this.repository.createPending(input);
    } catch (error) {
      console.error("[replyRecord] createPending failed", operationError(error));
      return false;
    }
  }

  async appendPage(triggerMsgId: string, pageMsgId: string): Promise<AppendReplyPageResult> {
    try {
      const record = this.repository.findByTrigger(triggerMsgId);
      if (record?.status !== "pending") {
        return { recorded: false, finalized: isFinalized(record) };
      }
      const recorded = this.repository.appendPage(triggerMsgId, pageMsgId);
      if (!recorded) {
        return {
          recorded: false,
          finalized: isFinalized(this.repository.findByTrigger(triggerMsgId)),
        };
      }
      return {
        recorded: true,
        finalized: false,
      };
    } catch (error) {
      console.error("[replyRecord] appendPage failed", operationError(error));
      return { recorded: false, finalized: false };
    }
  }

  async removePage(pageMsgId: string): Promise<boolean> {
    try {
      return this.repository.removePage(pageMsgId);
    } catch (error) {
      console.error("[replyRecord] removePage failed", operationError(error));
      return false;
    }
  }

  async finalize(
    triggerMsgId: string,
    status: Exclude<ReplyRecordStatus, "pending">,
    pageCount: number,
    model?: string,
  ): Promise<boolean> {
    try {
      return this.repository.finalize(triggerMsgId, status, pageCount, undefined, model);
    } catch (error) {
      console.error("[replyRecord] finalize failed", operationError(error));
      return false;
    }
  }

  async reopenLatest(triggerMsgId: string, settledAt: number | null): Promise<boolean> {
    try {
      return this.repository.reopenLatest(triggerMsgId, settledAt);
    } catch (error) {
      console.error("[replyRecord] reopenLatest failed", operationError(error));
      return false;
    }
  }

  findLatestReply(channelId: string): ReplyRecord | null {
    try {
      return this.repository.findLatestReply(channelId);
    } catch (error) {
      console.error("[replyRecord] findLatestReply failed", operationError(error));
      return null;
    }
  }

  findByTrigger(triggerMsgId: string): ReplyRecord | null {
    try {
      return this.repository.findByTrigger(triggerMsgId);
    } catch (error) {
      console.error("[replyRecord] findByTrigger failed", operationError(error));
      return null;
    }
  }

  findByPage(pageMsgId: string): ReplyRecord | null {
    try {
      return this.repository.findByPage(pageMsgId);
    } catch (error) {
      console.error("[replyRecord] findByPage failed", operationError(error));
      return null;
    }
  }

  listPages(triggerMsgId: string): ReplyPage[] {
    try {
      return this.repository.listPages(triggerMsgId);
    } catch (error) {
      console.error("[replyRecord] listPages failed", operationError(error));
      return [];
    }
  }

  async saveGenerations(
    triggerMsgId: string,
    generations: readonly ReplyGeneration[],
  ): Promise<boolean> {
    try {
      return this.repository.appendGenerations(triggerMsgId, generations) === generations.length;
    } catch (error) {
      console.error("[replyRecord] saveGenerations failed", operationError(error));
      return false;
    }
  }

  listGenerations(triggerMsgId: string): ReplyGeneration[] {
    try {
      return this.repository.listGenerations(triggerMsgId);
    } catch (error) {
      console.error("[replyRecord] listGenerations failed", operationError(error));
      return [];
    }
  }

  async markPendingFailed(): Promise<number> {
    try {
      return this.repository.markPendingFailed();
    } catch (error) {
      console.error("[replyRecord] markPendingFailed failed", operationError(error));
      return 0;
    }
  }

  async deleteByGuild(guildId: string): Promise<number> {
    try {
      return this.repository.deleteByGuild(guildId);
    } catch (error) {
      console.error("[replyRecord] deleteByGuild failed", operationError(error));
      return 0;
    }
  }

  async deleteByChannel(channelId: string): Promise<number> {
    try {
      return this.repository.deleteByChannel(channelId);
    } catch (error) {
      console.error("[replyRecord] deleteByChannel failed", operationError(error));
      return 0;
    }
  }

  async deleteGuildsNotIn(guildIds: readonly string[]): Promise<number> {
    try {
      return this.repository.deleteGuildsNotIn(guildIds);
    } catch (error) {
      console.error("[replyRecord] deleteGuildsNotIn failed", operationError(error));
      return 0;
    }
  }
}

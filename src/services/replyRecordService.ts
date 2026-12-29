import type {
  CreateReplyRecordInput,
  IReplyRecordRepository,
  ReplyGeneration,
  ReplyPage,
  ReplyRecord,
  ReplyRecordStatus,
} from "../db/repositories/replyRecord";
import { errorName } from "../utils/errorName";
import { logger } from "../utils/logger";

export interface AppendReplyPageResult {
  recorded: boolean;
  finalized: boolean;
}

/** The reads without the fallback: they throw, for a caller that would act on "no record". */
export type ReplyRecordReads = Pick<
  IReplyRecordRepository,
  "findLatestReply" | "findByTrigger" | "listPages"
>;

export interface IReplyRecordService {
  readonly strict: ReplyRecordReads;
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

/** A database error is logged under the method's name and answered with `fallback`, so a reply goes on without its record. */
function guard<T>(name: string, fallback: T, run: () => T): T {
  try {
    return run();
  } catch (error) {
    logger.error(`[replyRecord] ${name} failed`, { error: errorName(error) });
    return fallback;
  }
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
  readonly strict: ReplyRecordReads;

  constructor(private readonly repository: IReplyRecordRepository) {
    this.strict = repository;
  }

  async deletePendingWithoutPages(triggerMsgId: string): Promise<boolean> {
    return guard("deletePendingWithoutPages", false, () =>
      this.repository.deletePendingWithoutPages(triggerMsgId),
    );
  }

  async createPending(input: CreateReplyRecordInput): Promise<boolean> {
    return guard("createPending", false, () => this.repository.createPending(input));
  }

  async appendPage(triggerMsgId: string, pageMsgId: string): Promise<AppendReplyPageResult> {
    return guard("appendPage", { recorded: false, finalized: false }, () => {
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
    });
  }

  async removePage(pageMsgId: string): Promise<boolean> {
    return guard("removePage", false, () => this.repository.removePage(pageMsgId));
  }

  async finalize(
    triggerMsgId: string,
    status: Exclude<ReplyRecordStatus, "pending">,
    pageCount: number,
    model?: string,
  ): Promise<boolean> {
    return guard("finalize", false, () =>
      this.repository.finalize(triggerMsgId, status, pageCount, undefined, model),
    );
  }

  async reopenLatest(triggerMsgId: string, settledAt: number | null): Promise<boolean> {
    return guard("reopenLatest", false, () =>
      this.repository.reopenLatest(triggerMsgId, settledAt),
    );
  }

  findLatestReply(channelId: string): ReplyRecord | null {
    return guard("findLatestReply", null, () => this.repository.findLatestReply(channelId));
  }

  findByTrigger(triggerMsgId: string): ReplyRecord | null {
    return guard("findByTrigger", null, () => this.repository.findByTrigger(triggerMsgId));
  }

  findByPage(pageMsgId: string): ReplyRecord | null {
    return guard("findByPage", null, () => this.repository.findByPage(pageMsgId));
  }

  listPages(triggerMsgId: string): ReplyPage[] {
    return guard("listPages", [], () => this.repository.listPages(triggerMsgId));
  }

  async saveGenerations(
    triggerMsgId: string,
    generations: readonly ReplyGeneration[],
  ): Promise<boolean> {
    return guard(
      "saveGenerations",
      false,
      () => this.repository.appendGenerations(triggerMsgId, generations) === generations.length,
    );
  }

  listGenerations(triggerMsgId: string): ReplyGeneration[] {
    return guard("listGenerations", [], () => this.repository.listGenerations(triggerMsgId));
  }

  async markPendingFailed(): Promise<number> {
    return guard("markPendingFailed", 0, () => this.repository.markPendingFailed());
  }

  async deleteByGuild(guildId: string): Promise<number> {
    return guard("deleteByGuild", 0, () => this.repository.deleteByGuild(guildId));
  }

  async deleteByChannel(channelId: string): Promise<number> {
    return guard("deleteByChannel", 0, () => this.repository.deleteByChannel(channelId));
  }

  async deleteGuildsNotIn(guildIds: readonly string[]): Promise<number> {
    return guard("deleteGuildsNotIn", 0, () => this.repository.deleteGuildsNotIn(guildIds));
  }
}

import { type Client, RESTJSONErrorCodes } from "discord.js";
import type { IReplyRecordRepository, ReplyRecord } from "../db/repositories/replyRecord";
import type {
  IReplyReportRepository,
  ReplyReport,
  ReplyReportReason,
} from "../db/repositories/replyReport";
import type { RawDiscordMessage } from "../utils/discordMessageNormalizer";
import { logger } from "../utils/logger";
import {
  type DiscordMessageFetchResult,
  DiscordRestBudget,
  type IDiscordMessageReader,
} from "./discordMessageReader";

export const REPORT_RETENTION_DAYS = 90;
/** Messages shown to the operator on each side of a reported reply. */
export const REPORT_CONTEXT_MESSAGES = 10;
const REPORT_RETENTION_MS = REPORT_RETENTION_DAYS * 24 * 60 * 60_000;

/** The parts of a Discord message `scripts/admin.ts` prints, under Discord's own field names. */
export interface ReportedMessage {
  id: string;
  content: string;
  author: { username: string; bot?: boolean };
  message_reference?: { message_id?: string };
  components?: unknown[];
  embeds?: { url?: string; description?: string }[];
  attachments?: { filename: string }[];
}

export type ReportedConversation =
  | {
      status: "ok";
      report: ReplyReport;
      before: ReportedMessage[];
      reply: ReportedMessage[];
      after: ReportedMessage[];
    }
  /** No report with this ID, including one past the retention period. */
  | { status: "not-found" }
  /** The reply or its channel was deleted from Discord, so nothing around it is read either. */
  | { status: "reply-deleted" }
  | { status: "unreadable" };

/** "incomplete" means a page was never recorded, so nothing would tell when that page is deleted. */
export type ReplyPagesState = "present" | "deleted" | "incomplete" | "unconfirmed";

export interface IReplyReportService {
  /**
   * Asks Discord for every page of the reply. Reports left behind by a missed deletion are removed.
   * `whilePresent` runs once every page was found, and a page deleted during it still counts.
   */
  confirmPages(
    record: ReplyRecord,
    whilePresent?: () => Promise<unknown>,
  ): Promise<ReplyPagesState>;
  report(triggerMsgId: string, reporterId: string, reason: ReplyReportReason): void;
  cancel(triggerMsgId: string, reporterId: string): boolean;
  list(since?: number): ReplyReport[];
  readConversation(id: number, signal?: AbortSignal): Promise<ReportedConversation>;
  deleteByPages(pageMsgIds: readonly string[]): number;
  deleteExpired(): void;
}

function toReportedMessage(message: RawDiscordMessage): ReportedMessage {
  return {
    id: message.id,
    content: message.content,
    author: { username: message.author.username, bot: message.author.bot },
    ...(message.message_reference?.message_id && {
      message_reference: { message_id: message.message_reference.message_id },
    }),
    ...(message.components && { components: message.components }),
    ...(message.embeds && {
      embeds: message.embeds.map(({ url, description }) => ({ url, description })),
    }),
    ...(message.attachments && {
      attachments: message.attachments.map(({ filename }) => ({ filename })),
    }),
  };
}

/**
 * Whether the bot has been out of the guild at any time since `since`; null when the Gateway
 * cannot tell. The join time catches a guild the bot left and rejoined without seeing either event.
 */
export function hasLeftGuildSince(
  client: Pick<Client, "guilds">,
  /** From `trackGatewayConnection`: deletions and departures are not seen while disconnected. */
  isGatewayConnected: () => boolean,
  guildId: string,
  since: number,
): boolean | null {
  if (!isGatewayConnected()) return null;
  const guild = client.guilds.cache.get(guildId);
  if (!guild) return true;
  // The cached join time of an unavailable guild may predate a rejoin.
  return guild.available && guild.joinedTimestamp ? guild.joinedTimestamp > since : null;
}

export class ReplyReportService implements IReplyReportService {
  /** The pages `confirmPages` is asking for, from which a deletion event takes its own. */
  private readonly confirming = new Set<Set<string>>();

  constructor(
    private readonly repository: IReplyReportRepository,
    private readonly replyRecords: Pick<IReplyRecordRepository, "findByTrigger" | "listPages">,
    private readonly messageReader: IDiscordMessageReader,
    private readonly leftGuildSince: (guildId: string, since: number) => boolean | null,
    private readonly now: () => number = Date.now,
  ) {}

  async confirmPages(
    record: ReplyRecord,
    whilePresent?: () => Promise<unknown>,
  ): Promise<ReplyPagesState> {
    const pageIds = this.recordedPages(record.triggerMsgId);
    if (!pageIds) return "incomplete";
    const remaining = new Set(pageIds);
    this.confirming.add(remaining);
    try {
      const pages = await this.fetchPages(
        record.channelId,
        pageIds,
        new DiscordRestBudget(pageIds.length),
      );
      const present = pages.every(({ status }) => status === "found");
      if (!this.sameReply(record, pageIds)) return "unconfirmed";
      // Discord may have answered before a deletion whose event arrived first.
      if (remaining.size < pageIds.length) return "deleted";
      if (present && whilePresent) {
        await whilePresent();
        if (!this.sameReply(record, pageIds)) return "unconfirmed";
        if (remaining.size < pageIds.length) return "deleted";
      }
      if (pages.some(({ status }) => status === "not-found")) {
        this.repository.deleteByPages(pageIds);
        return "deleted";
      }
      return present ? "present" : "unconfirmed";
    } finally {
      this.confirming.delete(remaining);
    }
  }

  report(triggerMsgId: string, reporterId: string, reason: ReplyReportReason): void {
    const reportId = this.repository.upsert(triggerMsgId, reporterId, reason, this.now());
    // Without the reporter or the reply: log files are not covered by the retention period.
    logger.info("Reply reported", { reportId, reason });
  }

  cancel(triggerMsgId: string, reporterId: string): boolean {
    return this.repository.delete(triggerMsgId, reporterId);
  }

  list(since = 0): ReplyReport[] {
    return this.repository.listSince(Math.max(since, this.oldestKept()));
  }

  async readConversation(id: number, signal?: AbortSignal): Promise<ReportedConversation> {
    const target = this.readable(id);
    if (target.status !== "ok") return target;
    const { pageIds, report } = target;
    const record = this.replyRecords.findByTrigger(report.triggerMsgId);
    if (!record) return { status: "unreadable" };
    const budget = new DiscordRestBudget(pageIds.length + 2);
    const pages = await this.fetchPages(report.channelId, pageIds, budget, signal);
    const afterPages = this.readable(id);
    if (afterPages.status !== "ok") return afterPages;
    if (!this.sameReply(record, pageIds)) return { status: "unreadable" };
    // One missing page is enough, as in `deleteByPages`, which its event would have called.
    if (pages.some(({ status }) => status === "not-found")) {
      this.repository.deleteByPages(pageIds);
      return { status: "reply-deleted" };
    }
    const reply = pages.flatMap((page) =>
      page.status === "found" ? [toReportedMessage(page.message)] : [],
    );
    if (reply.length < pageIds.length) return { status: "unreadable" };

    const [before, after] = await Promise.all(
      [{ before: pageIds[0] }, { after: pageIds.at(-1) }].map((cursor) =>
        this.messageReader.list(
          report.channelId,
          { ...cursor, limit: REPORT_CONTEXT_MESSAGES },
          budget,
          signal,
        ),
      ),
    );
    const afterContext = this.readable(id);
    if (afterContext.status !== "ok") return afterContext;
    if (
      [before, after].some(
        (result) =>
          (result?.error as { code?: unknown } | undefined)?.code ===
          RESTJSONErrorCodes.UnknownChannel,
      )
    ) {
      this.repository.deleteByPages(pageIds);
      return { status: "reply-deleted" };
    }
    if (!this.sameReply(record, pageIds)) return { status: "unreadable" };
    if (before?.status !== "ok" || after?.status !== "ok") return { status: "unreadable" };
    return {
      status: "ok",
      report: afterContext.report,
      before: before.messages.map(toReportedMessage),
      reply,
      after: after.messages.map(toReportedMessage),
    };
  }

  deleteByPages(pageMsgIds: readonly string[]): number {
    for (const remaining of this.confirming) for (const id of pageMsgIds) remaining.delete(id);
    return this.repository.deleteByPages(pageMsgIds);
  }

  /** Never throws: it runs from a timer, where an exception would shut the bot down. */
  deleteExpired(): void {
    try {
      const removed = this.repository.deleteBefore(this.oldestKept());
      if (removed > 0) logger.info("Expired reply reports removed", { removed });
    } catch (error) {
      logger.error("Failed to remove expired reply reports", { error });
    }
  }

  /** Everything that can end while Discord is answering, so it is asked again after each wait. */
  private readable(
    id: number,
  ):
    | { status: "ok"; report: ReplyReport; pageIds: string[] }
    | { status: "not-found" | "unreadable" } {
    const report = this.repository.findSince(id, this.oldestKept());
    if (!report) return { status: "not-found" };
    const left = this.leftGuildSince(report.guildId, report.reportedAt);
    if (left) {
      this.repository.delete(report.triggerMsgId, report.reporterId);
      return { status: "not-found" };
    }
    const pageIds = this.recordedPages(report.triggerMsgId);
    return left === null || !pageIds ? { status: "unreadable" } : { status: "ok", report, pageIds };
  }

  private sameReply(record: ReplyRecord, pageIds: readonly string[]): boolean {
    const current = this.replyRecords.findByTrigger(record.triggerMsgId);
    if (!current || current.status === "pending" || current.settledAt !== record.settledAt)
      return false;
    const pages = this.recordedPages(record.triggerMsgId);
    return (
      pages !== null &&
      pages.length === pageIds.length &&
      pages.every((id, index) => id === pageIds[index])
    );
  }

  /** Null unless every page the reply was finalized with is recorded. */
  private recordedPages(triggerMsgId: string): string[] | null {
    const pages = this.replyRecords.listPages(triggerMsgId);
    return pages.length > 0 &&
      pages.length === this.replyRecords.findByTrigger(triggerMsgId)?.pageCount
      ? pages.map(({ pageMsgId }) => pageMsgId)
      : null;
  }

  private fetchPages(
    channelId: string,
    pageIds: readonly string[],
    budget: DiscordRestBudget,
    signal?: AbortSignal,
  ): Promise<DiscordMessageFetchResult[]> {
    return Promise.all(
      pageIds.map((pageId) => this.messageReader.fetch(channelId, pageId, budget, signal)),
    );
  }

  private oldestKept(): number {
    return this.now() - REPORT_RETENTION_MS;
  }
}

import type { IReplyRecordRepository } from "../db/repositories/replyRecord";
import type {
  IReplyReportRepository,
  ReplyReport,
  ReplyReportReason,
} from "../db/repositories/replyReport";
import type { RawDiscordMessage } from "../utils/discordMessageNormalizer";
import { logger } from "../utils/logger";
import { DiscordRestBudget, type IDiscordMessageReader } from "./discordMessageReader";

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
  /** The reply was deleted from Discord, so nothing around it is read either. */
  | { status: "reply-deleted" }
  | { status: "unreadable" };

export interface IReplyReportService {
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

export class ReplyReportService implements IReplyReportService {
  constructor(
    private readonly repository: IReplyReportRepository,
    private readonly replyRecords: Pick<IReplyRecordRepository, "listPages">,
    private readonly messageReader: IDiscordMessageReader,
    private readonly now: () => number = Date.now,
  ) {}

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
    const report = this.repository.findSince(id, this.oldestKept());
    if (!report) return { status: "not-found" };
    const pageIds = this.replyRecords
      .listPages(report.triggerMsgId)
      .map(({ pageMsgId }) => pageMsgId);
    const [first, last] = [pageIds[0], pageIds.at(-1)];
    if (!first || !last) return { status: "not-found" };

    const budget = new DiscordRestBudget(pageIds.length + 2);
    const pages = await Promise.all(
      pageIds.map((pageId) => this.messageReader.fetch(report.channelId, pageId, budget, signal)),
    );
    // One missing page is enough, as in `deleteByPages`: the reply was deleted while the bot was stopped.
    if (pages.some(({ status }) => status === "not-found")) return { status: "reply-deleted" };
    const reply = pages.flatMap((page) =>
      page.status === "found" ? [toReportedMessage(page.message)] : [],
    );
    if (reply.length < pageIds.length) return { status: "unreadable" };

    const [before, after] = await Promise.all(
      [{ before: first }, { after: last }].map((cursor) =>
        this.messageReader.list(
          report.channelId,
          { ...cursor, limit: REPORT_CONTEXT_MESSAGES },
          budget,
          signal,
        ),
      ),
    );
    if (before?.status !== "ok" || after?.status !== "ok") return { status: "unreadable" };
    return {
      status: "ok",
      report,
      before: before.messages.map(toReportedMessage),
      reply,
      after: after.messages.map(toReportedMessage),
    };
  }

  deleteByPages(pageMsgIds: readonly string[]): number {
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

  private oldestKept(): number {
    return this.now() - REPORT_RETENTION_MS;
  }
}

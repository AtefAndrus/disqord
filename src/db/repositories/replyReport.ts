import type { Database } from "bun:sqlite";

export const REPLY_REPORT_REASONS = [
  "wrong_facts",
  "off_target",
  "interruption",
  "slow",
  "error",
  "other",
] as const;

export type ReplyReportReason = (typeof REPLY_REPORT_REASONS)[number];

export interface ReplyReport {
  id: number;
  triggerMsgId: string;
  /** The reply's first page. */
  replyMsgId: string;
  guildId: string;
  channelId: string;
  reporterId: string;
  reason: ReplyReportReason;
  /** Null for a reply finished before the model was recorded. */
  model: string | null;
  reportedAt: number;
}

export interface IReplyReportRepository {
  /** Returns the report's ID, the same one when the reporter had already reported the reply. */
  upsert(
    triggerMsgId: string,
    reporterId: string,
    reason: ReplyReportReason,
    reportedAt: number,
  ): number;
  delete(triggerMsgId: string, reporterId: string): boolean;
  findSince(id: number, since: number): ReplyReport | null;
  listSince(since: number): ReplyReport[];
  deleteByPages(pageMsgIds: readonly string[]): number;
  deleteBefore(time: number): number;
}

// The inner join on the page keeps a report whose reply has no recorded page out of every read.
const SELECT_REPORT = `
  SELECT reply_reports.id,
         reply_reports.trigger_msg_id as triggerMsgId,
         reply_pages.page_msg_id as replyMsgId,
         reply_records.guild_id as guildId,
         reply_records.channel_id as channelId,
         reply_reports.reporter_id as reporterId,
         reply_reports.reason,
         reply_records.model,
         reply_reports.reported_at as reportedAt
  FROM reply_reports
  JOIN reply_records ON reply_records.trigger_msg_id = reply_reports.trigger_msg_id
  JOIN reply_pages ON reply_pages.trigger_msg_id = reply_reports.trigger_msg_id
   AND reply_pages.seq =
     (SELECT MIN(seq) FROM reply_pages WHERE trigger_msg_id = reply_reports.trigger_msg_id)
`;

export class ReplyReportRepository implements IReplyReportRepository {
  constructor(private readonly db: Database) {}

  upsert(
    triggerMsgId: string,
    reporterId: string,
    reason: ReplyReportReason,
    reportedAt: number,
  ): number {
    const row = this.db
      .query<{ id: number }, [string, string, string, number]>(
        `INSERT INTO reply_reports (trigger_msg_id, reporter_id, reason, reported_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (trigger_msg_id, reporter_id)
         DO UPDATE SET reason = excluded.reason, reported_at = excluded.reported_at
         RETURNING id`,
      )
      .get(triggerMsgId, reporterId, reason, reportedAt);
    if (!row) throw new Error("reply report was not saved");
    return row.id;
  }

  delete(triggerMsgId: string, reporterId: string): boolean {
    return (
      this.db
        .query("DELETE FROM reply_reports WHERE trigger_msg_id = ? AND reporter_id = ?")
        .run(triggerMsgId, reporterId).changes > 0
    );
  }

  findSince(id: number, since: number): ReplyReport | null {
    return this.db
      .query<ReplyReport, [number, number]>(
        `${SELECT_REPORT} WHERE reply_reports.id = ? AND reply_reports.reported_at >= ?`,
      )
      .get(id, since);
  }

  listSince(since: number): ReplyReport[] {
    return this.db
      .query<ReplyReport, [number]>(
        `${SELECT_REPORT} WHERE reply_reports.reported_at >= ?
         ORDER BY reply_reports.reported_at ASC, reply_reports.id ASC`,
      )
      .all(since);
  }

  deleteByPages(pageMsgIds: readonly string[]): number {
    if (pageMsgIds.length === 0) return 0;
    return this.db
      .query(
        `DELETE FROM reply_reports WHERE trigger_msg_id IN
           (SELECT trigger_msg_id FROM reply_pages
            WHERE page_msg_id IN (${pageMsgIds.map(() => "?").join(", ")}))`,
      )
      .run(...pageMsgIds).changes;
  }

  deleteBefore(time: number): number {
    return this.db.query("DELETE FROM reply_reports WHERE reported_at < ?").run(time).changes;
  }
}

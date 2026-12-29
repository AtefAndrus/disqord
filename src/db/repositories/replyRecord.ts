import type { Database } from "bun:sqlite";
import type { ApiKeySource } from "../../types";

export type ReplyRecordStatus = "pending" | "completed" | "stopped" | "failed";

export interface ReplyRecord {
  triggerMsgId: string;
  channelId: string;
  guildId: string;
  status: ReplyRecordStatus;
  pageCount: number | null;
  /** When the reply was first finished; a regeneration keeps it. */
  finalizedAt: number | null;
  /** When the reply was last finished. Strictly increasing, so it also tells two answers apart. */
  settledAt: number | null;
  createdAt: number;
}

export interface ReplyPage {
  pageMsgId: string;
  triggerMsgId: string;
  seq: number;
}

export interface ReplyGeneration {
  id: string;
  keySource: ApiKeySource;
  // OpenRouter keeps no input for a request that carried a server tool: its generation record
  // stays empty, and no other generation id reaches the client.
  serverTools: boolean;
  /** The reply asked an MCP server to run a reading tool, whose result a later request holds. */
  mcp?: boolean;
}

export interface CreateReplyRecordInput {
  triggerMsgId: string;
  channelId: string;
  guildId: string;
  createdAt?: number;
}

/** What the recovery of missed messages does with reply records. */
export interface IRecoveryRecords {
  /** False once the message has any record other than one its process died on, before a page, in the normal path. */
  isRecoverable(triggerMsgId: string): boolean;
  /** Takes the message's only recovery attempt; false when another path or an earlier recovery has it. */
  claimRecovered(input: CreateReplyRecordInput): boolean;
}

export interface IReplyRecordRepository {
  deletePendingWithoutPages(triggerMsgId: string): boolean;
  createPending(input: CreateReplyRecordInput): boolean;
  appendPage(triggerMsgId: string, pageMsgId: string): boolean;
  removePage(pageMsgId: string): boolean;
  finalize(
    triggerMsgId: string,
    status: Exclude<ReplyRecordStatus, "pending">,
    pageCount: number,
    at?: number,
    model?: string,
  ): boolean;
  /**
   * Takes a finished reply back to `pending` while it is still the channel's latest and still the
   * answer that was finished at `settledAt`; false otherwise.
   */
  reopenLatest(triggerMsgId: string, settledAt: number | null): boolean;
  /** The reply whose first page is the newest in the channel. */
  findLatestReply(channelId: string): ReplyRecord | null;
  findByTrigger(triggerMsgId: string): ReplyRecord | null;
  findByPage(pageMsgId: string): ReplyRecord | null;
  listPages(triggerMsgId: string): ReplyPage[];
  appendGenerations(triggerMsgId: string, generations: readonly ReplyGeneration[]): number;
  listGenerations(triggerMsgId: string): ReplyGeneration[];
  markPendingFailed(): number;
  deleteByGuild(guildId: string): number;
  deleteByChannel(channelId: string): number;
  deleteGuildsNotIn(guildIds: readonly string[]): number;
}

export interface IContinuedRecords {
  /**
   * Adds pages to a completed reply that is still the answer finished at `settledAt`; false
   * otherwise. The status stays, so that the reply remains readable while its next pages are made.
   */
  appendToCompleted(
    triggerMsgId: string,
    settledAt: number | null,
    pageMsgIds: readonly string[],
  ): boolean;
}

interface RawReplyRecord {
  triggerMsgId: string;
  channelId: string;
  guildId: string;
  status: ReplyRecordStatus;
  pageCount: number | null;
  finalizedAt: number | null;
  settledAt: number | null;
  createdAt: number;
}

interface RawReplyPage {
  pageMsgId: string;
  triggerMsgId: string;
  seq: number;
}

// Only markPendingFailed leaves a failed record without a page count.
const DIED_BEFORE_PAGE = `status = 'failed' AND page_count IS NULL AND recovered = 0
  AND NOT EXISTS (SELECT 1 FROM reply_pages WHERE reply_pages.trigger_msg_id = reply_records.trigger_msg_id)`;

const SELECT_RECORD = `
  SELECT reply_records.trigger_msg_id as triggerMsgId,
         reply_records.channel_id as channelId,
         reply_records.guild_id as guildId,
         reply_records.status,
         reply_records.page_count as pageCount,
         reply_records.finalized_at as finalizedAt,
         reply_records.settled_at as settledAt,
         reply_records.created_at as createdAt
  FROM reply_records
`;

function toReplyRecord(row: RawReplyRecord): ReplyRecord {
  return row;
}

export class ReplyRecordRepository
  implements IReplyRecordRepository, IRecoveryRecords, IContinuedRecords
{
  private readonly createPendingInTransaction: {
    immediate: (input: CreateReplyRecordInput) => boolean;
  };

  constructor(private readonly db: Database) {
    this.createPendingInTransaction = this.db.transaction((input: CreateReplyRecordInput) => {
      const createdAt = input.createdAt ?? Date.now();
      const result = this.db
        .query(
          `INSERT OR IGNORE INTO reply_records
             (trigger_msg_id, channel_id, guild_id, status, page_count, finalized_at, created_at)
           VALUES (?, ?, ?, 'pending', NULL, NULL, ?)`,
        )
        .run(input.triggerMsgId, input.channelId, input.guildId, createdAt);
      return result.changes > 0;
    });
  }

  createPending(input: CreateReplyRecordInput): boolean {
    return this.createPendingInTransaction.immediate(input);
  }

  isRecoverable(triggerMsgId: string): boolean {
    return (
      this.db
        .query(`SELECT 1 FROM reply_records WHERE trigger_msg_id = ? AND NOT (${DIED_BEFORE_PAGE})`)
        .get(triggerMsgId) === null
    );
  }

  claimRecovered(input: CreateReplyRecordInput): boolean {
    return (
      this.db
        .query(
          `INSERT INTO reply_records
             (trigger_msg_id, channel_id, guild_id, status, page_count, finalized_at, created_at, recovered)
           VALUES (?, ?, ?, 'pending', NULL, NULL, ?, 1)
           ON CONFLICT(trigger_msg_id) DO UPDATE SET status = 'pending', recovered = 1
           WHERE ${DIED_BEFORE_PAGE}`,
        )
        .run(input.triggerMsgId, input.channelId, input.guildId, input.createdAt ?? Date.now())
        .changes > 0
    );
  }

  deletePendingWithoutPages(triggerMsgId: string): boolean {
    return (
      this.db
        .query(`DELETE FROM reply_records
      WHERE trigger_msg_id = ? AND status = 'pending'
      AND NOT EXISTS (SELECT 1 FROM reply_pages WHERE reply_pages.trigger_msg_id = reply_records.trigger_msg_id)`)
        .run(triggerMsgId).changes > 0
    );
  }

  appendPage(triggerMsgId: string, pageMsgId: string): boolean {
    return this.db
      .transaction((triggerId: string, pageId: string): boolean => {
        const result = this.db
          .query(
            `INSERT INTO reply_pages (page_msg_id, trigger_msg_id, seq)
             SELECT ?, ?, COALESCE(
               (SELECT MAX(seq) + 1 FROM reply_pages WHERE trigger_msg_id = ?),
               0
             )
             WHERE EXISTS (
               SELECT 1 FROM reply_records
               WHERE trigger_msg_id = ? AND status = 'pending'
             )`,
          )
          .run(pageId, triggerId, triggerId, triggerId);
        if (result.changes === 0) return false;
        this.db
          .query(
            `UPDATE reply_records SET first_page_id = CAST(? AS INTEGER)
             WHERE trigger_msg_id = ?
             AND EXISTS (SELECT 1 FROM reply_pages WHERE page_msg_id = ? AND seq = 0)`,
          )
          .run(pageId, triggerId, pageId);
        return true;
      })
      .immediate(triggerMsgId, pageMsgId);
  }

  // 返り値は「このページが記録に残っていないこと」であり、消した件数ではない。
  // 呼び出し側は Discord の削除を進めてよいかを判断するので、もともと登録が無いページも成功とする。
  // 書き込みに失敗したときだけ false になり、その場合は Discord から消さずに残す。
  removePage(pageMsgId: string): boolean {
    return this.db
      .transaction((pageId: string): boolean => {
        this.db
          .query(
            `UPDATE reply_records SET first_page_id = NULL
             WHERE trigger_msg_id = (
               SELECT trigger_msg_id FROM reply_pages WHERE page_msg_id = ? AND seq = 0
             )`,
          )
          .run(pageId);
        this.db.query("DELETE FROM reply_pages WHERE page_msg_id = ?").run(pageId);
        return true;
      })
      .immediate(pageMsgId);
  }

  finalize(
    triggerMsgId: string,
    status: Exclude<ReplyRecordStatus, "pending">,
    pageCount: number,
    at = Date.now(),
    model?: string,
  ): boolean {
    return this.db
      .transaction(
        (
          triggerId: string,
          nextStatus: Exclude<ReplyRecordStatus, "pending">,
          expectedPageCount: number,
          time: number,
        ) => {
          const result = this.db
            .query(
              `UPDATE reply_records
             SET status = ?, page_count = ?, finalized_at = COALESCE(finalized_at, ?),
                 settled_at = MAX(?, COALESCE(settled_at, 0) + 1), model = ?
             WHERE trigger_msg_id = ? AND status = 'pending'`,
            )
            .run(nextStatus, expectedPageCount, time, time, model ?? null, triggerId);
          return result.changes > 0;
        },
      )
      .immediate(triggerMsgId, status, pageCount, at);
  }

  reopenLatest(triggerMsgId: string, settledAt: number | null): boolean {
    return this.db
      .transaction((triggerId: string, expected: number | null): boolean => {
        const record = this.findByTrigger(triggerId);
        if (!record || this.findLatestReply(record.channelId)?.triggerMsgId !== triggerId)
          return false;
        // finalized_at stays: moving it would take the reply out of the window of every message
        // posted since it was first finished (`finalized-after-current`).
        const reopened =
          this.db
            .query(
              `UPDATE reply_records SET status = 'pending'
               WHERE trigger_msg_id = ? AND status != 'pending' AND settled_at IS ?`,
            )
            .run(triggerId, expected).changes > 0;
        // They belong to the answer that is about to be replaced.
        if (reopened)
          this.db.query("DELETE FROM reply_generations WHERE trigger_msg_id = ?").run(triggerId);
        return reopened;
      })
      .immediate(triggerMsgId, settledAt);
  }

  appendToCompleted(
    triggerMsgId: string,
    settledAt: number | null,
    pageMsgIds: readonly string[],
  ): boolean {
    return this.db
      .transaction((): boolean => {
        // finalized_at stays, as in `reopenLatest`.
        const updated = this.db
          .query(
            `UPDATE reply_records
             SET page_count = page_count + ?, settled_at = MAX(?, COALESCE(settled_at, 0) + 1)
             WHERE trigger_msg_id = ? AND status = 'completed' AND settled_at IS ?`,
          )
          .run(pageMsgIds.length, Date.now(), triggerMsgId, settledAt);
        if (updated.changes === 0) return false;
        const insert = this.db.query(
          `INSERT INTO reply_pages (page_msg_id, trigger_msg_id, seq)
           SELECT ?, ?, COALESCE(MAX(seq) + 1, 0) FROM reply_pages WHERE trigger_msg_id = ?`,
        );
        for (const id of pageMsgIds) insert.run(id, triggerMsgId, triggerMsgId);
        return true;
      })
      .immediate();
  }

  // Not the newest page: a regeneration can add a page after a newer reply has started. Records
  // without a page are left out, because a reaction-only reply may leave one behind.
  findLatestReply(channelId: string): ReplyRecord | null {
    const row = this.db
      .query<RawReplyRecord, [string]>(
        `${SELECT_RECORD} WHERE channel_id = ? AND first_page_id IS NOT NULL
         ORDER BY first_page_id DESC LIMIT 1`,
      )
      .get(channelId);
    return row ? toReplyRecord(row) : null;
  }

  findByTrigger(triggerMsgId: string): ReplyRecord | null {
    const row = this.db
      .query<RawReplyRecord, [string]>(`${SELECT_RECORD} WHERE reply_records.trigger_msg_id = ?`)
      .get(triggerMsgId);
    return row ? toReplyRecord(row) : null;
  }

  findByPage(pageMsgId: string): ReplyRecord | null {
    const row = this.db
      .query<RawReplyRecord, [string]>(
        `${SELECT_RECORD} JOIN reply_pages ON reply_pages.trigger_msg_id = reply_records.trigger_msg_id
         WHERE reply_pages.page_msg_id = ?`,
      )
      .get(pageMsgId);
    return row ? toReplyRecord(row) : null;
  }

  listPages(triggerMsgId: string): ReplyPage[] {
    return this.db
      .query<RawReplyPage, [string]>(
        `SELECT page_msg_id as pageMsgId, trigger_msg_id as triggerMsgId, seq
         FROM reply_pages WHERE trigger_msg_id = ? ORDER BY seq ASC`,
      )
      .all(triggerMsgId);
  }

  // 記録の無いトリガーには書かない。返り値は書いた件数である。
  appendGenerations(triggerMsgId: string, generations: readonly ReplyGeneration[]): number {
    if (generations.length === 0) return 0;
    return this.db
      .transaction((triggerId: string, items: readonly ReplyGeneration[]): number => {
        if (!this.db.query("SELECT 1 FROM reply_records WHERE trigger_msg_id = ?").get(triggerId))
          return 0;
        const next =
          this.db
            .query<{ seq: number | null }, [string]>(
              "SELECT MAX(seq) + 1 as seq FROM reply_generations WHERE trigger_msg_id = ?",
            )
            .get(triggerId)?.seq ?? 0;
        const insert = this.db.query(
          `INSERT INTO reply_generations (trigger_msg_id, seq, generation_id, server_tools, key_source, mcp)
           VALUES (?, ?, ?, ?, ?, ?)`,
        );
        for (const [index, item] of items.entries())
          insert.run(
            triggerId,
            next + index,
            item.id,
            item.serverTools ? 1 : 0,
            item.keySource,
            item.mcp ? 1 : 0,
          );
        return items.length;
      })
      .immediate(triggerMsgId, generations);
  }

  listGenerations(triggerMsgId: string): ReplyGeneration[] {
    return this.db
      .query<{ id: string; serverTools: number; keySource: ApiKeySource; mcp: number }, [string]>(
        `SELECT generation_id as id, server_tools as serverTools, key_source as keySource, mcp FROM reply_generations
         WHERE trigger_msg_id = ? ORDER BY seq ASC`,
      )
      .all(triggerMsgId)
      .map((row) => ({
        id: row.id,
        serverTools: row.serverTools === 1,
        keySource: row.keySource,
        ...(row.mcp === 1 && { mcp: true }),
      }));
  }

  markPendingFailed(): number {
    return this.db
      .query("UPDATE reply_records SET status = 'failed' WHERE status = 'pending'")
      .run().changes;
  }

  // 返答を送った記録は期限では消さない。返答のページやトリガーが消えたと分かったときにも消さない。
  // 消すと、そのトリガーが記録の無い人の発言として次の応答で再び読めるようになるからである。
  // 消すのは、その範囲がもう読まれないと分かったとき（guild からの退出、チャンネルの削除）だけである。
  deleteByGuild(guildId: string): number {
    return this.deleteWhere("guild_id = ?", [guildId]);
  }

  deleteByChannel(channelId: string): number {
    return this.deleteWhere("channel_id = ?", [channelId]);
  }

  // 呼び出し側は ClientReady 時点の参加中の guild をすべて渡すので、空の一覧は「どの guild にも居ない」を意味する。
  deleteGuildsNotIn(guildIds: readonly string[]): number {
    if (guildIds.length === 0) return this.deleteWhere("1 = 1", []);
    const placeholders = guildIds.map(() => "?").join(", ");
    return this.deleteWhere(`guild_id NOT IN (${placeholders})`, guildIds);
  }

  private deleteWhere(condition: string, params: readonly string[]): number {
    return this.db
      .transaction((): number => {
        // foreign_keys が無効な接続でも子の行を残さないよう、ON DELETE CASCADE に頼らず先に消す。
        for (const table of [
          "reply_reports",
          "reply_pages",
          "reply_generations",
          "reply_results",
        ]) {
          this.db
            .query(
              `DELETE FROM ${table} WHERE trigger_msg_id IN
                 (SELECT trigger_msg_id FROM reply_records WHERE ${condition})`,
            )
            .run(...params);
        }
        return this.db.query(`DELETE FROM reply_records WHERE ${condition}`).run(...params).changes;
      })
      .immediate();
  }
}

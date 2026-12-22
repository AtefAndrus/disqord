import type { Database } from "bun:sqlite";

/** The messages that show a reply's shell results, which are not pages of the answer. */
export interface IReplyResultRepository {
  /** False when the trigger has no reply record, and then nothing is recorded. */
  append(triggerMsgId: string, resultMsgId: string): boolean;
  list(triggerMsgId: string): string[];
}

export class ReplyResultRepository implements IReplyResultRepository {
  constructor(private readonly db: Database) {}

  append(triggerMsgId: string, resultMsgId: string): boolean {
    const { changes } = this.db
      .query(
        `INSERT INTO reply_results (result_msg_id, trigger_msg_id)
         SELECT ?, trigger_msg_id FROM reply_records WHERE trigger_msg_id = ?`,
      )
      .run(resultMsgId, triggerMsgId);
    return changes > 0;
  }

  list(triggerMsgId: string): string[] {
    return this.db
      .query<{ id: string }, [string]>(
        "SELECT result_msg_id as id FROM reply_results WHERE trigger_msg_id = ? ORDER BY rowid ASC",
      )
      .all(triggerMsgId)
      .map(({ id }) => id);
  }
}

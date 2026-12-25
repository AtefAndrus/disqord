import type { Database } from "bun:sqlite";

/** `mcp_card` asks for the approval of a write to an MCP server, and shows how it went. */
export type ReplyResultKind = "shell" | "mcp_card";

/** The messages that belong to a reply and are not pages of the answer. */
export interface IReplyResultRepository {
  /** False when the trigger has no reply record, and then nothing is recorded. */
  append(triggerMsgId: string, resultMsgId: string, kind: ReplyResultKind): boolean;
  list(triggerMsgId: string, kind: ReplyResultKind): string[];
}

export class ReplyResultRepository implements IReplyResultRepository {
  constructor(private readonly db: Database) {}

  append(triggerMsgId: string, resultMsgId: string, kind: ReplyResultKind): boolean {
    const { changes } = this.db
      .query(
        `INSERT INTO reply_results (result_msg_id, trigger_msg_id, kind)
         SELECT ?, trigger_msg_id, ? FROM reply_records WHERE trigger_msg_id = ?`,
      )
      .run(resultMsgId, kind, triggerMsgId);
    return changes > 0;
  }

  list(triggerMsgId: string, kind: ReplyResultKind): string[] {
    return this.db
      .query<{ id: string }, [string, string]>(
        "SELECT result_msg_id as id FROM reply_results WHERE trigger_msg_id = ? AND kind = ? ORDER BY rowid ASC",
      )
      .all(triggerMsgId, kind)
      .map(({ id }) => id);
  }
}

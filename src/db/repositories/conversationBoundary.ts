import type { Database } from "bun:sqlite";

export interface ConversationBoundary {
  messageId: string;
  guildId: string;
  channelId: string;
  createdBy: string;
  createdAt: number;
}

export interface IConversationBoundaryRepository {
  create(boundary: ConversationBoundary): void;
  findByMessage(messageId: string): ConversationBoundary | null;
  listBefore(
    channelId: string,
    before: string,
    atOrAfter?: string,
    limit?: number,
  ): ConversationBoundary[];
  deleteByMessage(messageId: string): number;
  deleteByGuild(guildId: string): number;
  deleteByChannel(channelId: string): number;
  deleteGuildsNotIn(guildIds: readonly string[]): number;
}

const SELECT_BOUNDARY = `
  SELECT message_id AS messageId, guild_id AS guildId, channel_id AS channelId,
         created_by AS createdBy, created_at AS createdAt
  FROM conversation_boundaries
`;

export class ConversationBoundaryRepository implements IConversationBoundaryRepository {
  constructor(private readonly db: Database) {}

  create(boundary: ConversationBoundary): void {
    this.db
      .query(`INSERT INTO conversation_boundaries
        (message_id, guild_id, channel_id, created_by, created_at) VALUES (?, ?, ?, ?, ?)`)
      .run(
        boundary.messageId,
        boundary.guildId,
        boundary.channelId,
        boundary.createdBy,
        boundary.createdAt,
      );
  }

  findByMessage(messageId: string): ConversationBoundary | null {
    return this.db
      .query<ConversationBoundary, [string]>(`${SELECT_BOUNDARY} WHERE message_id = ?`)
      .get(messageId);
  }

  listBefore(
    channelId: string,
    before: string,
    atOrAfter = "0",
    limit = -1,
  ): ConversationBoundary[] {
    // Snowflakes are unsigned 64-bit IDs, so compare decimal length before text.
    return this.db
      .query<ConversationBoundary, [string, string, string, number]>(`
        ${SELECT_BOUNDARY}
        WHERE channel_id = ?1
          AND (length(message_id), message_id) < (length(?2), ?2)
          AND (length(message_id), message_id) >= (length(?3), ?3)
        ORDER BY length(message_id) DESC, message_id DESC LIMIT ?4
      `)
      .all(channelId, before, atOrAfter, limit);
  }

  deleteByMessage(messageId: string): number {
    return this.db.query("DELETE FROM conversation_boundaries WHERE message_id = ?").run(messageId)
      .changes;
  }

  deleteByGuild(guildId: string): number {
    return this.db.query("DELETE FROM conversation_boundaries WHERE guild_id = ?").run(guildId)
      .changes;
  }

  deleteByChannel(channelId: string): number {
    return this.db.query("DELETE FROM conversation_boundaries WHERE channel_id = ?").run(channelId)
      .changes;
  }

  deleteGuildsNotIn(guildIds: readonly string[]): number {
    if (guildIds.length === 0)
      return this.db.query("DELETE FROM conversation_boundaries").run().changes;
    const placeholders = guildIds.map(() => "?").join(", ");
    return this.db
      .query(`DELETE FROM conversation_boundaries WHERE guild_id NOT IN (${placeholders})`)
      .run(...guildIds).changes;
  }
}

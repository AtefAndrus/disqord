import type { Database } from "bun:sqlite";
import type { AggregatedUsage } from "../../llm/toolLoop";
import type { ApiKeySource } from "../../types";

export interface UsageLog {
  guildId: string;
  userId: string;
  channelId: string;
  source: "chat" | "cron";
  model: string;
  outcome: "completed" | "stopped" | "failed";
  usageComplete: boolean;
  usage: AggregatedUsage | undefined;
  /** Absent when nothing was transcribed; its cost is not part of `usage.cost`. */
  transcription?: { seconds?: number; cost?: number };
  keySource: ApiKeySource;
  latencyMs: number;
}

export interface UsageFilter {
  guildId: string;
  since?: string;
  userId?: string;
  model?: string;
}

export interface UsageTotals {
  requests: number;
  stopped: number;
  failed: number;
  incompleteCompleted: number;
  incompleteInterrupted: number;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  cost: number | null;
  unknownCost: number;
  averageLatencyMs: number | null;
}

export interface UsageRank {
  id: string;
  requests: number;
}

const TOTALS = `
  COUNT(*) AS requests,
  COUNT(*) FILTER (WHERE outcome = 'stopped') AS stopped,
  COUNT(*) FILTER (WHERE outcome = 'failed') AS failed,
  COUNT(*) FILTER (WHERE outcome = 'completed' AND usage_complete = 0) AS incompleteCompleted,
  COUNT(*) FILTER (WHERE outcome <> 'completed' AND usage_complete = 0) AS incompleteInterrupted,
  SUM(prompt_tokens) FILTER (WHERE usage_complete = 1) AS promptTokens,
  SUM(completion_tokens) FILTER (WHERE usage_complete = 1) AS completionTokens,
  SUM(total_tokens) FILTER (WHERE usage_complete = 1) AS totalTokens,
  SUM(cost + COALESCE(transcription_cost, 0)) FILTER (WHERE usage_complete = 1) AS cost,
  COUNT(*) FILTER (WHERE usage_complete = 0 OR cost IS NULL) AS unknownCost,
  AVG(latency_ms) FILTER (WHERE outcome = 'completed') AS averageLatencyMs
`;

function where(filter: UsageFilter): { sql: string; values: string[] } {
  const conditions = ["guild_id = ?"];
  const values = [filter.guildId];
  if (filter.since !== undefined) {
    conditions.push("created_at >= ?");
    values.push(filter.since);
  }
  if (filter.userId !== undefined) {
    conditions.push("user_id = ?");
    values.push(filter.userId);
  }
  if (filter.model !== undefined) {
    conditions.push("model = ?");
    values.push(filter.model);
  }
  return { sql: conditions.join(" AND "), values };
}

export class UsageRepository {
  constructor(private readonly db: Database) {}

  insert(log: UsageLog): void {
    const { usage } = log;
    this.db
      .query(`
        INSERT INTO usage_logs (
          guild_id, user_id, channel_id, source, model, outcome, usage_complete,
          prompt_tokens, completion_tokens, total_tokens, cached_tokens, cache_write_tokens,
          reasoning_tokens, web_search_requests, cost, server_tool_cost, transcription_seconds,
          transcription_cost, key_source, latency_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        log.guildId,
        log.userId,
        log.channelId,
        log.source,
        log.model,
        log.outcome,
        log.usageComplete ? 1 : 0,
        usage?.prompt_tokens ?? null,
        usage?.completion_tokens ?? null,
        usage?.total_tokens ?? null,
        usage?.prompt_tokens_details?.cached_tokens ?? null,
        usage?.prompt_tokens_details?.cache_write_tokens ?? null,
        usage?.completion_tokens_details?.reasoning_tokens ?? null,
        usage?.server_tool_use_details?.web_search_requests ?? null,
        usage?.cost ?? null,
        usage?.cost_details?.server_tool_cost ?? null,
        log.transcription?.seconds ?? null,
        log.transcription?.cost ?? null,
        log.keySource,
        log.latencyMs,
      );
  }

  totals(filter: UsageFilter): UsageTotals {
    const { sql, values } = where(filter);
    const totals = this.db
      .query<UsageTotals, string[]>(`SELECT ${TOTALS} FROM usage_logs WHERE ${sql}`)
      .get(...values);
    if (totals === null) throw new Error("Usage aggregate returned no row");
    return totals;
  }

  byModel(filter: UsageFilter): Array<UsageTotals & { model: string }> {
    const { sql, values } = where(filter);
    return this.db
      .query<UsageTotals & { model: string }, string[]>(`
        SELECT model, ${TOTALS} FROM usage_logs WHERE ${sql}
        GROUP BY model ORDER BY requests DESC, model
      `)
      .all(...values);
  }

  top(filter: UsageFilter, column: "model" | "user_id"): UsageRank[] {
    const { sql, values } = where(filter);
    return this.db
      .query<UsageRank, string[]>(`
        SELECT ${column} AS id, COUNT(*) AS requests FROM usage_logs WHERE ${sql}
        GROUP BY ${column} ORDER BY requests DESC, id LIMIT 3
      `)
      .all(...values);
  }
}

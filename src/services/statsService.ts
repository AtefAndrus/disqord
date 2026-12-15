import type {
  UsageFilter,
  UsageRank,
  UsageRepository,
  UsageTotals,
} from "../db/repositories/usageRepository";

export type StatsPeriod = "today" | "week" | "month" | "all";

export type StatsScope =
  | { type: "user"; userId: string }
  | { type: "server" }
  | { type: "model"; model?: string };

export interface UsageStats {
  totals: UsageTotals;
  topModels: UsageRank[];
  topUsers: UsageRank[];
  models: Array<UsageTotals & { model: string }>;
}

const DAY_MS = 86_400_000;
const JST_OFFSET_MS = 9 * 3_600_000;

function since(period: StatsPeriod, now: number): string | undefined {
  if (period === "all") return undefined;
  const start =
    period === "today"
      ? Math.floor((now + JST_OFFSET_MS) / DAY_MS) * DAY_MS - JST_OFFSET_MS
      : now - (period === "week" ? 7 : 30) * DAY_MS;
  return new Date(start).toISOString().slice(0, 19).replace("T", " ");
}

export class StatsService {
  constructor(
    private readonly repository: Pick<UsageRepository, "totals" | "top" | "byModel">,
    private readonly now: () => number = Date.now,
  ) {}

  getStats(guildId: string, scope: StatsScope, period: StatsPeriod): UsageStats {
    const filter: UsageFilter = { guildId, since: since(period, this.now()) };
    if (scope.type === "user") filter.userId = scope.userId;
    if (scope.type === "model") filter.model = scope.model;

    return {
      totals: this.repository.totals(filter),
      topModels: this.repository.top(filter, "model"),
      topUsers: scope.type === "server" ? this.repository.top(filter, "user_id") : [],
      models:
        scope.type === "model" && scope.model === undefined ? this.repository.byModel(filter) : [],
    };
  }
}

import {
  type APIMessageSearchIndexNotReadyResponse,
  type APIMessageSearchResult,
  Routes,
} from "discord.js";
import type { RawDiscordMessage } from "../utils/discordMessageNormalizer";

const INDEX_NOT_READY_CODE = 110000;

export interface DiscordRestClient {
  get(
    route: string,
    options?: { query?: DiscordRestQuery; signal?: AbortSignal },
  ): Promise<unknown>;
}

export type DiscordRestQuery = Record<string, string | number | boolean | readonly string[]>;

/** Discord takes an array as repeated keys (`id=1&id=2`), which URLSearchParams would join by commas. */
export function toSearchParams(query: DiscordRestQuery): URLSearchParams {
  return new URLSearchParams(
    Object.entries(query).flatMap(([key, value]) =>
      (Array.isArray(value) ? value : [value]).map((item) => [key, String(item)]),
    ),
  );
}

export type DiscordMessageFetchResult =
  | { status: "found"; message: RawDiscordMessage }
  | { status: "not-found" }
  | { status: "failed"; error: unknown };

export interface DiscordMessageListResult {
  status: "ok" | "forbidden" | "failed";
  messages: RawDiscordMessage[];
  error?: unknown;
}

export interface SearchedThread {
  id: string;
  type: number;
  name: string;
  parent_id?: string | null;
}

export type DiscordMessageSearchResult =
  | { status: "ok"; messages: RawDiscordMessage[]; threads: SearchedThread[]; total: number }
  | { status: "not-ready"; retryAfterSeconds: number }
  | { status: "forbidden" | "failed" };

export interface IGuildMessageSearcher {
  search(
    guildId: string,
    query: DiscordRestQuery,
    budget: DiscordRestBudget,
    signal?: AbortSignal,
  ): Promise<DiscordMessageSearchResult>;
}

export interface IDiscordMessageReader {
  list(
    channelId: string,
    query: { before?: string; after?: string; limit: number },
    budget: DiscordRestBudget,
    signal?: AbortSignal,
  ): Promise<DiscordMessageListResult>;
  fetch(
    channelId: string,
    messageId: string,
    budget: DiscordRestBudget,
    signal?: AbortSignal,
  ): Promise<DiscordMessageFetchResult>;
}

/** Counts application REST calls; discord.js's internal retry attempts are outside this counter. */
export class DiscordRestBudget {
  private count = 0;
  private refusedCall = false;

  constructor(readonly limit = 12) {}

  get used(): number {
    return this.count;
  }

  /** True once a call was turned away because the budget was spent. */
  get refused(): boolean {
    return this.refusedCall;
  }

  consume(): boolean {
    if (this.count >= this.limit) {
      this.refusedCall = true;
      return false;
    }
    this.count += 1;
    return true;
  }
}

function asRawMessage(value: unknown): RawDiscordMessage | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const message = value as Partial<RawDiscordMessage>;
  if (
    typeof message.id !== "string" ||
    typeof message.channel_id !== "string" ||
    typeof message.content !== "string" ||
    typeof message.timestamp !== "string" ||
    typeof message.author !== "object" ||
    message.author === null ||
    typeof message.author.id !== "string" ||
    typeof message.author.username !== "string"
  ) {
    return null;
  }
  return message as RawDiscordMessage;
}

function statusOf(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const status = (error as { status?: unknown }).status;
  return typeof status === "number" ? status : undefined;
}

function sortOldestFirst(messages: RawDiscordMessage[]): RawDiscordMessage[] {
  return [...messages].sort((left, right) => {
    try {
      const leftId = BigInt(left.id);
      const rightId = BigInt(right.id);
      return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
    } catch {
      return left.id.localeCompare(right.id);
    }
  });
}

export class DiscordMessageReader implements IDiscordMessageReader, IGuildMessageSearcher {
  constructor(private readonly rest: DiscordRestClient) {}

  async list(
    channelId: string,
    query: { before?: string; after?: string; limit: number },
    budget: DiscordRestBudget,
    signal?: AbortSignal,
  ): Promise<DiscordMessageListResult> {
    if (!budget.consume()) return { status: "failed", messages: [] };
    try {
      const response = await this.rest.get(Routes.channelMessages(channelId), {
        query,
        ...(signal && { signal }),
      });
      if (!Array.isArray(response)) return { status: "failed", messages: [] };
      const messages = response.flatMap((value) => {
        const message = asRawMessage(value);
        return message ? [message] : [];
      });
      return { status: "ok", messages: sortOldestFirst(messages) };
    } catch (error) {
      return {
        status: statusOf(error) === 403 ? "forbidden" : "failed",
        messages: [],
        error,
      };
    }
  }

  async search(
    guildId: string,
    query: DiscordRestQuery,
    budget: DiscordRestBudget,
    signal?: AbortSignal,
  ): Promise<DiscordMessageSearchResult> {
    if (!budget.consume()) return { status: "failed" };
    try {
      const response = (await this.rest.get(`/guilds/${guildId}/messages/search`, {
        query,
        ...(signal && { signal }),
      })) as Partial<APIMessageSearchResult & APIMessageSearchIndexNotReadyResponse> | null;
      // The REST client resolves a 202 like a 200, so only the body tells them apart.
      if (response?.code === INDEX_NOT_READY_CODE) {
        return { status: "not-ready", retryAfterSeconds: Number(response.retry_after) || 0 };
      }
      if (!Array.isArray(response?.messages) || typeof response.total_results !== "number") {
        return { status: "failed" };
      }
      return {
        status: "ok",
        messages: response.messages.flat().flatMap((value) => asRawMessage(value) ?? []),
        threads: (response.threads ?? []) as SearchedThread[],
        total: response.total_results,
      };
    } catch (error) {
      return { status: statusOf(error) === 403 ? "forbidden" : "failed" };
    }
  }

  async fetch(
    channelId: string,
    messageId: string,
    budget: DiscordRestBudget,
    signal?: AbortSignal,
  ): Promise<DiscordMessageFetchResult> {
    if (!budget.consume()) return { status: "failed", error: new Error("REST budget exhausted") };
    try {
      const response = await this.rest.get(Routes.channelMessage(channelId, messageId), {
        ...(signal && { signal }),
      });
      const message = asRawMessage(response);
      return message
        ? { status: "found", message }
        : { status: "failed", error: new Error("Invalid message response") };
    } catch (error) {
      return statusOf(error) === 404 ? { status: "not-found" } : { status: "failed", error };
    }
  }
}

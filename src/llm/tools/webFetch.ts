import type { ServerTool, WebFetchCall } from "../../types";
import {
  DEFAULT_CONTEXT_BUDGET_TOKENS,
  FETCHED_TOKENS_PER_CONTENT_TOKEN,
  MAX_FETCH_CONTEXT_SHARE,
  WEB_FETCH_TOOL_TYPE,
} from "../contextBudget";

/** Fetches per request; later ones return an error to the model. */
export const MAX_FETCHES = 3;
const MAX_CONTENT_TOKENS = 6_000;
/** OpenRouter's Exa rate. A fetch that failed was not billed (measured 2026-12-22). */
const COST_PER_FETCH = 0.001;

/**
 * X posts are read by tweet expansion and `read_x_post`, which a guild can
 * turn off, and Discord links by the history tools, which check what the
 * requester may read. Subdomains are not listed: blocking `example.com` also
 * refused `www.example.com` (measured 2026-12-22).
 */
const BLOCKED_DOMAINS = [
  "x.com",
  "twitter.com",
  "fxtwitter.com",
  "fixupx.com",
  "vxtwitter.com",
  "discord.com",
  "discord.gg",
  "discordapp.com",
  "discordapp.net",
];

/**
 * `openrouter:web_fetch`, sent wherever `openrouter:web_search` is.
 *
 * The engine is fixed to Exa. `openrouter` is free but returns raw HTML, whose
 * `<head>` and scripts used up the content cap, and it could not read PDFs;
 * `parallel` returned 600 characters of a news index (38 calls, 2026-12-22).
 * `auto` and `native` leave the price and the domain filter to the provider.
 *
 * Without `max_content_tokens` one English Wikipedia page added about 120,000
 * input tokens. It is lowered on a model whose context cannot hold
 * `MAX_FETCHES` full pages, because a request that overflows fails the reply.
 */
export function buildWebFetchServerTool(contextLength: number | null): ServerTool {
  const share =
    contextLength !== null && contextLength > 0
      ? contextLength * MAX_FETCH_CONTEXT_SHARE
      : DEFAULT_CONTEXT_BUDGET_TOKENS;
  return {
    type: WEB_FETCH_TOOL_TYPE,
    parameters: {
      engine: "exa",
      max_uses: MAX_FETCHES,
      max_content_tokens: Math.max(
        1,
        Math.min(
          MAX_CONTENT_TOKENS,
          Math.floor(share / (MAX_FETCHES * FETCHED_TOKENS_PER_CONTENT_TOKEN)),
        ),
      ),
      blocked_domains: BLOCKED_DOMAINS,
    },
  };
}

export const FETCH_BILLING_NOTE = `ページの読み取りは、読めたページ1件ごとに $${COST_PER_FETCH} かかり、モデルへのリクエスト1回あたり最大${MAX_FETCHES}件です。読んだ本文の分だけ入力トークンの費用も増えます。`;

const STATUS_PATTERN = /^[a-z_]{1,32}$/;

/**
 * Reads a finished `openrouter:web_fetch` item. Only the host and the states
 * are kept: the path and query can carry a token, `error` is free text that
 * may quote the URL, and `content` is the whole page. An item without a string
 * `status` is skipped rather than failing a turn whose answer is otherwise fine.
 */
export function readWebFetchCall(item: Record<string, unknown>): WebFetchCall | undefined {
  if (typeof item.status !== "string") return undefined;
  const host = typeof item.url === "string" ? URL.parse(item.url)?.hostname : undefined;
  return {
    host: host || "unknown",
    status: STATUS_PATTERN.test(item.status) ? item.status : "other",
    ...(typeof item.httpStatus === "number" && { httpStatus: item.httpStatus }),
  };
}

export function countFetchedPages(calls: readonly WebFetchCall[] | undefined): number {
  return calls?.filter(({ status }) => status === "completed").length ?? 0;
}

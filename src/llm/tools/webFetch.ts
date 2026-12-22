import type { ServerTool, WebFetchCall } from "../../types";

export const WEB_FETCH_TOOL_TYPE = "openrouter:web_fetch";
/** Fetches per request; later ones return an error to the model. */
const MAX_FETCHES = 3;
const MAX_CONTENT_TOKENS = 6_000;
/**
 * Fetched pages join the input inside OpenRouter, so the tool loop's budget
 * never sees them. They are left to the quarter of the room that
 * `CONTEXT_BUDGET_SAFETY_FACTOR` keeps from the client tools: three pages are
 * at most about 28,800 tokens (Japanese measured up to 1.6 tokens per token of
 * `max_content_tokens`, 2026-12-22), so the room has to be 115,200. With
 * 16,384 for the output, 200,000 leaves 68,416 for the first request.
 *
 * Reserving the pages out of the client tools' budget instead is not done: on
 * a 32,768-token model it left `view_attachment` too little for a PDF, on
 * turns that fetched nothing.
 */
export const MIN_FETCH_CONTEXT_LENGTH = 200_000;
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
 * `openrouter:web_fetch`, sent along with `openrouter:web_search` where `hasRoomForWebFetch()`.
 *
 * The engine is fixed to Exa. `openrouter` is free but returns raw HTML, whose
 * `<head>` and scripts used up the content cap, and it could not read PDFs;
 * `parallel` returned 600 characters of a news index (38 calls, 2026-12-22).
 * `auto` and `native` leave the price and the domain filter to the provider.
 *
 * Without `max_content_tokens` one English Wikipedia page added about 120,000
 * input tokens.
 */
export function buildWebFetchServerTool(): ServerTool {
  return {
    type: WEB_FETCH_TOOL_TYPE,
    parameters: {
      engine: "exa",
      max_uses: MAX_FETCHES,
      max_content_tokens: MAX_CONTENT_TOKENS,
      blocked_domains: BLOCKED_DOMAINS,
    },
  };
}

/** False when the context length is unknown: a page could exceed a small model's whole context. */
export function hasRoomForWebFetch(contextLength: number | null): boolean {
  return contextLength !== null && contextLength >= MIN_FETCH_CONTEXT_LENGTH;
}

export const FETCH_BILLING_NOTE = `ページの読み取りは、読めたページ1件ごとに $${COST_PER_FETCH} かかり、モデルへのリクエスト1回あたり最大${MAX_FETCHES}件です。読んだ本文の分だけ入力トークンの費用も増えます。コンテキスト長が ${MIN_FETCH_CONTEXT_LENGTH.toLocaleString("en-US")} トークンより短いモデルでは、ページを読みません。`;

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

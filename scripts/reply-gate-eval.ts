/**
 * Runs reply-gate cases through decision models and prints, per model and per
 * case set, how well the "should reply" probability separates the cases and
 * what each threshold would do with them, in the terms of the pass criterion
 * in docs/changes/reply-gate-tuning/design.md (採否の基準).
 *
 * The state and question come from `src/services/replyGateService.ts`, so a
 * run measures what the bot would send. A bot reply is marked as an
 * auto-reply unless the line before it mentions the bot, standing in for the
 * gate's memory of which messages it answered. Judgments time out at the
 * production `REPLY_GATE_TIMEOUT_MS`, and a timed-out or failed judgment
 * counts as a reply, as it does in production.
 *
 * Usage:
 *   bun scripts/reply-gate-eval.ts [--runs N] [--thresholds 0.3,0.4,0.5]
 *     [--originals <file>] [--extra <file>]
 *     [--sets hand,held-out,production,original,extra] [--split train|test|all]
 *     [--only id,id] [--per-case] [model ...]
 *
 * Every case is in the train or the test split, fixed in the case files: the
 * hand-written cases of `reply-gate-cases.ts` and the production thread are
 * train, `held-out` (`reply-gate-test-cases.ts`) is test. Each set is
 * reported per split, then each split's total. Cases of the test split are
 * reported only in totals, without `--per-case` or the per-case lines under a
 * threshold, and only at the first threshold given, so a change can be judged
 * on them without being fitted to them.
 *
 * - `--extra` reads more cases, a JSON array of `ReplyGateCase`, as the train
 *   set `extra`, for cases kept outside the repository. Held-out cases belong
 *   in the repository's test files: a file of one test case would show its
 *   result through the totals.
 * - `--originals` reads the original lines of the production threads, one
 *   comma-separated file per thread in the order of `productionThreads` (an
 *   empty entry skips a thread), each a JSON array of `<author>: <text>`
 *   strings kept outside the repository; they use the judgments of
 *   `scripts/reply-gate-thread-cases.ts`.
 * - `--per-case` prints each case's judgments, for comparing a paraphrase
 *   with its original; `--only` limits a run to the listed case IDs.
 *
 * Defaults to `REPLY_GATE_MODEL`, 3 runs, and REPLY_GATE_THRESHOLD or its default.
 * Reads OPENROUTER_API_KEY from the environment; Bun loads `.env`. Costs
 * about $0.002 per 100 judgments on Jev.
 */

import { readFileSync } from "node:fs";
import { envVarDefinitions } from "../src/config/envVars";
import { OpenRouterClient } from "../src/llm/openrouter";
import {
  buildReplyGateQuestion,
  buildReplyGateState,
  REPLY_GATE_MODEL,
  REPLY_GATE_TIMEOUT_MS,
} from "../src/services/replyGateService";
import { authorNames, type NormalizedMessage } from "../src/utils/discordMessageNormalizer";
import { silenceClientLogs } from "./eval-logs";
import {
  BOT_NAME,
  casesFromThread,
  type EvalSplit,
  type ReplyGateCase,
  replyGateCases,
} from "./reply-gate-cases";
import { replyGateTestCases } from "./reply-gate-test-cases";
import { productionThreads } from "./reply-gate-thread-cases";

type SetName = "hand" | "held-out" | "production" | "original" | "extra";

interface EvalCase {
  set: SetName;
  split: EvalSplit;
  c: ReplyGateCase;
}

interface Judgment {
  set: SetName;
  split: EvalSplit;
  id: string;
  expect: boolean;
  restraint: boolean;
  required: boolean;
  /** Absent when the judgment timed out or failed, which production answers as a reply. */
  noul?: number;
  ms: number;
  cost: number;
  error?: string;
}

function splitLine(line: string): { author: string; text: string } {
  const at = line.indexOf(": ");
  return at < 0
    ? { author: "", text: line }
    : { author: line.slice(0, at), text: line.slice(at + 2) };
}

const BOT_USER_ID = "1";

const usernames = new Map<string, string>();

/**
 * Names a case's speaker as production does, `<display name> (@<username>)`.
 * The cases give display names only, so each distinct one in a case gets a
 * made-up username.
 */
function labelFor(displayName: string): string {
  let username = usernames.get(displayName);
  if (username === undefined) {
    username = `user${usernames.size + 2}`;
    usernames.set(displayName, username);
  }
  return authorNames({ id: username, username, global_name: displayName }).label;
}

/** Shapes a history line the way the conversation window does, where the bot's reply has author "assistant". */
function toNormalized(line: string, index: number): NormalizedMessage {
  const { author, text } = splitLine(line);
  const isBot = author === BOT_NAME;
  return {
    id: String(index + 1),
    channelId: "0",
    kind: isBot ? "assistant" : "user",
    author: isBot ? "assistant" : labelFor(author),
    time: "",
    timestampMs: index * 60_000,
    text,
    attachments: [],
    exchangeId: String(index + 1),
  };
}

function stateFor(c: ReplyGateCase): Record<string, unknown> {
  // Numbered per case, so a case gets the same input whichever other cases run with it.
  usernames.clear();
  const { author } = splitLine(c.current);
  const lines = [...c.history, ...(c.fragments ?? []).map((text) => `${author}: ${text}`)];
  const messages = lines.map(toNormalized);
  const targetIndex = c.replyTarget === undefined ? -1 : c.history.indexOf(c.replyTarget);
  if (c.replyTarget !== undefined && targetIndex < 0)
    throw new Error(`${c.id}: replyTarget is not one of its history lines`);
  const replyTarget = targetIndex < 0 ? undefined : messages[targetIndex];
  const current = splitLine(c.current);
  return buildReplyGateState({
    botName: BOT_NAME,
    botUserId: BOT_USER_ID,
    current: { ...current, author: labelFor(current.author), attachments: c.attachments ?? [] },
    fragments: messages.slice(c.history.length),
    conversation: { messages, ...(replyTarget && { replyTarget }) },
    isReplyToBot: replyTarget?.kind === "assistant",
    isAutoReply: (reply) => {
      const previous = c.history[Number(reply.id) - 2] ?? "";
      return !previous.includes(`<@${BOT_USER_ID}>`);
    },
  });
}

function auc(positive: number[], negative: number[]): number {
  let score = 0;
  for (const p of positive) for (const n of negative) score += p > n ? 1 : p === n ? 0.5 : 0;
  return score / (positive.length * negative.length);
}

async function judgeAll(
  client: OpenRouterClient,
  model: string,
  cases: EvalCase[],
  runs: number,
): Promise<Judgment[]> {
  const judgments: Judgment[] = [];
  for (let run = 0; run < runs; run++) {
    // Sequential per model: Perplexity's decision models answered 429 to a few requests a second.
    for (const { set, split, c } of cases) {
      const started = performance.now();
      const base = {
        set,
        split,
        id: c.id,
        expect: c.expect,
        restraint: c.restraint === true,
        required: c.required === true,
      };
      try {
        const result = await client.decideNoul(
          {
            model,
            state: stateFor(c),
            questions: { should_reply: buildReplyGateQuestion(BOT_NAME) },
          },
          "should_reply",
          AbortSignal.timeout(REPLY_GATE_TIMEOUT_MS),
        );
        judgments.push({
          ...base,
          noul: result.noul,
          ms: performance.now() - started,
          cost: result.cost ?? 0,
        });
      } catch (error) {
        judgments.push({
          ...base,
          ms: performance.now() - started,
          cost: 0,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  return judgments;
}

/** Whether production replies on this judgment at this threshold; a failed judgment replies. */
function replies(j: Judgment, threshold: number): boolean {
  return j.noul === undefined || j.noul >= threshold;
}

function percentile(sorted: number[], p: number): number {
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0);
}

/** `showCases` is false for the test split, whose cases are reported only in totals. */
function reportGroup(
  label: string,
  ofSet: Judgment[],
  thresholds: number[],
  perCase: boolean,
  showCases: boolean,
): void {
  if (ofSet.length === 0) return;
  const byCase = new Map<string, Judgment[]>();
  for (const j of ofSet) byCase.set(j.id, [...(byCase.get(j.id) ?? []), j]);
  const mean = (values: Judgment[]): number | undefined => {
    const numbers = values.flatMap((j) => (j.noul === undefined ? [] : [j.noul]));
    return numbers.length === 0 ? undefined : numbers.reduce((a, b) => a + b, 0) / numbers.length;
  };
  const means = [...byCase].map(([id, values]) => ({
    id,
    expect: values[0]?.expect ?? false,
    restraint: values[0]?.restraint ?? false,
    mean: mean(values),
    values,
  }));
  const positive = means.flatMap((m) => (m.expect && m.mean !== undefined ? [m.mean] : []));
  const negative = means.flatMap((m) => (!m.expect && m.mean !== undefined ? [m.mean] : []));
  const ms = ofSet.map((j) => j.ms).sort((a, b) => a - b);
  const failed = ofSet.filter((j) => j.noul === undefined);
  const reply = ofSet.filter((j) => j.expect);
  const silent = ofSet.filter((j) => !j.expect);
  const silentCases = means.filter((m) => !m.expect);

  console.log(`\n### ${label} (${byCase.size} cases, ${ofSet.length} judgments)`);
  console.log(
    [
      positive.length > 0 && negative.length > 0
        ? `AUC ${auc(positive, negative).toFixed(3)}`
        : "AUC n/a",
      // A single score or error text can identify one test case.
      ...(showCases
        ? [
            `lowest single reply judgment ${Math.min(...reply.flatMap((j) => (j.noul === undefined ? [] : [j.noul]))).toFixed(2)}`,
          ]
        : []),
      `failed (timeout or error, counted as replies) ${failed.length}/${ofSet.length}${showCases && failed[0] ? `: ${failed[0].error}` : ""}`,
      `latency median ${percentile(ms, 0.5)}ms p90 ${percentile(ms, 0.9)}ms`,
      `cost $${ofSet.reduce((sum, j) => sum + j.cost, 0).toFixed(6)}`,
    ].join("\n"),
  );
  for (const threshold of thresholds) {
    const missed = reply.filter((j) => !replies(j, threshold)).length;
    const requiredWrong = ofSet.filter(
      (j) => j.required && j.expect !== replies(j, threshold),
    ).length;
    const answered = silent.filter((j) => replies(j, threshold)).length;
    const restraintAnswered = silent.filter((j) => j.restraint && replies(j, threshold)).length;
    const silencedCases = silentCases.filter((m) => m.values.every((j) => !replies(j, threshold)));
    console.log(
      `  threshold ${threshold}: missed ${missed}/${reply.length} reply judgments, answered ${answered}/${silent.length} silent judgments, restraint answered ${restraintAnswered}, wrong required judgments ${requiredWrong}, silent cases silenced every run ${silencedCases.length}/${silentCases.length}`,
    );
    for (const m of showCases ? means : []) {
      const crossing = m.values.filter((j) =>
        m.expect ? !replies(j, threshold) : replies(j, threshold),
      );
      if (crossing.length === 0) continue;
      console.log(
        `    ${m.expect ? "MISSED  " : "ANSWERED"} ${m.id}${m.restraint ? " (restraint)" : ""} ${crossing.map((j) => (j.noul === undefined ? "fail" : j.noul.toFixed(2))).join(" ")}`,
      );
    }
  }
  if (perCase && showCases) {
    for (const m of means) {
      console.log(
        `  ${m.id} expect=${m.expect ? "reply" : "silent"} mean=${m.mean?.toFixed(3) ?? "n/a"} [${m.values.map((j) => (j.noul === undefined ? "fail" : j.noul.toFixed(2))).join(" ")}]`,
      );
    }
  }
}

function option(args: string[], name: string): string | undefined {
  const at = args.indexOf(name);
  if (at < 0) return undefined;
  const value = args[at + 1];
  // Read as absent, a forgotten value would start the default, paid run.
  if (value === undefined || value.startsWith("--")) throw new Error(`${name} needs a value`);
  return value;
}

const args = process.argv.slice(2);
// The client logs an API error's body before the eval sees it, and a body can identify a test case.
silenceClientLogs();
const valued = new Set([
  "--runs",
  "--thresholds",
  "--originals",
  "--sets",
  "--split",
  "--only",
  "--extra",
]);
const models = args.filter((arg, i) => !arg.startsWith("--") && !valued.has(args[i - 1] ?? ""));
const runs = Number(option(args, "--runs") ?? "3");
if (!Number.isInteger(runs) || runs < 1) throw new Error("--runs takes a positive integer");
const defaultThreshold = envVarDefinitions.find((v) => v.name === "REPLY_GATE_THRESHOLD")?.default;
const thresholds = (
  option(args, "--thresholds") ??
  (process.env.REPLY_GATE_THRESHOLD || defaultThreshold || "")
)
  .split(",")
  // Number("") is 0, which would score every judgment as a reply.
  .map((t) => (t.trim() === "" ? Number.NaN : Number(t)));
if (thresholds.some((t) => !Number.isFinite(t) || t < 0 || t > 1))
  throw new Error("--thresholds takes numbers from 0 to 1, comma-separated");
const originalsPath = option(args, "--originals");
const sets = (
  option(args, "--sets") ??
  (originalsPath ? "hand,held-out,production,original" : "hand,held-out,production")
).split(",") as SetName[];
if (option(args, "--extra") && !sets.includes("extra"))
  throw new Error("--extra is read only with --sets including extra");
const splitOption = option(args, "--split") ?? "all";
if (!["train", "test", "all"].includes(splitOption))
  throw new Error("--split takes train, test, or all");
const splits: EvalSplit[] = splitOption === "all" ? ["train", "test"] : [splitOption as EvalSplit];
const apiKey = process.env.OPENROUTER_API_KEY;
if (!apiKey) throw new Error("OPENROUTER_API_KEY is not set");

const cases: EvalCase[] = [];
if (sets.includes("hand"))
  cases.push(...replyGateCases.map((c) => ({ set: "hand" as const, split: "train" as const, c })));
if (sets.includes("held-out"))
  cases.push(
    ...replyGateTestCases.map((c) => ({ set: "held-out" as const, split: "test" as const, c })),
  );
if (sets.includes("production"))
  for (const { prefix, thread } of productionThreads)
    cases.push(
      ...casesFromThread(thread, prefix).map((c) => ({
        set: "production" as const,
        split: thread.split,
        c,
      })),
    );
const extraPath = option(args, "--extra");
if (sets.includes("extra")) {
  if (!extraPath) throw new Error("--sets extra needs --extra <file>");
  const extra = JSON.parse(readFileSync(extraPath, "utf8")) as ReplyGateCase[];
  // Extra cases count as train, so one sharing a built-in id would show a test case one by one.
  const builtIn = new Set(
    [
      ...replyGateCases,
      ...replyGateTestCases,
      ...productionThreads.flatMap(({ prefix, thread }) => casesFromThread(thread, prefix)),
    ].map((c) => c.id),
  );
  const clash = extra.find(
    (c, i) => builtIn.has(c.id) || extra.findIndex((other) => other.id === c.id) !== i,
  );
  // The id is left out of the message, since it can name a test case.
  if (clash)
    throw new Error("--extra: a case reuses the id of a built-in case or another extra case");
  cases.push(...extra.map((c) => ({ set: "extra" as const, split: "train" as const, c })));
}
if (sets.includes("original")) {
  if (!originalsPath) throw new Error("--sets original needs --originals <file>");
  // One file per production thread, in the order of `productionThreads`; an empty entry skips one.
  for (const [i, path] of originalsPath.split(",").entries()) {
    const entry = productionThreads[i];
    if (!entry)
      throw new Error(`--originals: more files than the ${productionThreads.length} threads`);
    if (path === "") continue;
    const lines: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!Array.isArray(lines) || !lines.every((line) => typeof line === "string"))
      throw new Error(`${path}: expected a JSON array of "<author>: <text>" strings`);
    if (lines.length !== entry.thread.lines.length)
      throw new Error(`${path}: expected ${entry.thread.lines.length} lines, got ${lines.length}`);
    const originals = casesFromThread({ lines, judgments: entry.thread.judgments }, entry.prefix);
    cases.push(
      ...originals.map((c) => ({ set: "original" as const, split: entry.thread.split, c })),
    );
  }
}
const only = option(args, "--only")?.split(",");
cases.splice(
  0,
  cases.length,
  // `--only` picks train cases alone: run on one test case, the totals are that case's result.
  ...cases.filter(
    ({ split, c }) =>
      splits.includes(split) && (!only || (split === "train" && only.includes(c.id))),
  ),
);
if (cases.length === 0) throw new Error("no case matches --sets, --split, and --only");

const client = new OpenRouterClient(apiKey);
const targets = models.length > 0 ? models : [REPLY_GATE_MODEL];
console.log(`runs ${runs}, timeout ${REPLY_GATE_TIMEOUT_MS}ms`);
const results = await Promise.all(targets.map((model) => judgeAll(client, model, cases, runs)));
for (const [i, model] of targets.entries()) {
  console.log(`\n## ${model}`);
  const judgments = results[i] ?? [];
  const perCase = args.includes("--per-case");
  for (const split of splits) {
    const ofSplit = judgments.filter((j) => j.split === split);
    // A threshold picked from the test split's sweep would be fitted to it.
    const shown = split === "train" ? thresholds : thresholds.slice(0, 1);
    for (const set of sets)
      reportGroup(
        `${set} / ${split}`,
        ofSplit.filter((j) => j.set === set),
        shown,
        perCase,
        split === "train",
      );
    // The originals repeat the production thread in other words, so a total counts only one of them.
    reportGroup(
      `${split} total`,
      ofSplit.filter((j) => j.set !== "original"),
      shown,
      false,
      false,
    );
    // A production case is swapped for its original only where a thread's original was given.
    const originalIds = new Set(ofSplit.filter((j) => j.set === "original").map((j) => j.id));
    if (originalIds.size > 0)
      reportGroup(
        `${split} total with the original wording`,
        ofSplit.filter((j) => j.set !== "production" || !originalIds.has(j.id)),
        shown,
        false,
        false,
      );
  }
}

/**
 * Runs `scripts/reaction-gate-cases.ts` through the reaction gate and prints,
 * per case set, how often it chose a reaction where text was needed (`wrong`)
 * and text where a reaction was enough (`lost`), at the production thresholds
 * and at others for `accepts`. The questions and state come from the bot's own
 * code, so a run measures what the bot would send.
 *
 * Usage: bun scripts/reaction-gate-eval.ts [--runs N] [--split train|test|all] [--per-case] [model]
 *
 * Each set is in the train or the test split (`REACTION_GATE_TEST_SETS`), and
 * each split gets a total. The test split prints counts only, without case
 * IDs or `--per-case` lines, so a change can be judged on it without being
 * fitted to it.
 *
 * Defaults to `REPLY_GATE_MODEL`. Judgments time out at the production
 * `REACTION_GATE_TIMEOUT_MS`, and a timed-out, failed, or invalid judgment
 * counts as answering in text, as it does in production.
 *
 * Reads OPENROUTER_API_KEY from the environment; Bun loads `.env`. Three runs
 * cost about $0.05.
 */

import { OpenRouterClient } from "../src/llm/openrouter";
import {
  ACCEPTS_THRESHOLD,
  buildReactionGateQuestions,
  NEEDS_TEXT_THRESHOLD,
  REACTION_GATE_TIMEOUT_MS,
  withBotMessageEnd,
} from "../src/services/reactionGateService";
import { buildReplyGateState, REPLY_GATE_MODEL } from "../src/services/replyGateService";
import type { NormalizedMessage } from "../src/utils/discordMessageNormalizer";
import { silenceClientLogs } from "./eval-logs";
import {
  QUESTION,
  REACTION_GATE_SETS,
  REACTION_GATE_TEST_SETS,
  type ReactionGateCase,
} from "./reaction-gate-cases";

const CONCURRENCY = 6;
const BOT_NAME = "Bot";
const BOT_USER_ID = "1";
const AUTHOR = "佐藤 (@user2)";

function message(id: number, kind: "user" | "assistant", text: string): NormalizedMessage {
  return {
    id: String(id),
    channelId: "0",
    kind,
    author: kind === "assistant" ? "assistant" : AUTHOR,
    time: "",
    timestampMs: id * 60_000,
    text,
    attachments: [],
    exchangeId: "1",
  };
}

interface Run {
  set: string;
  c: ReactionGateCase;
  needsText: number;
  accepts: number;
  emoji: string;
  ms: number;
  cost: number;
  error?: string;
}

const apiKey = process.env.OPENROUTER_API_KEY;
if (!apiKey) throw new Error("OPENROUTER_API_KEY is not set");
const client = new OpenRouterClient(apiKey);
const args = process.argv.slice(2);
// The client logs an API error's body before the eval sees it, and a body can identify a test case.
silenceClientLogs();
const runsAt = args.indexOf("--runs");
const runs = runsAt >= 0 ? Number(args[runsAt + 1]) : 3;
if (!Number.isInteger(runs) || runs < 1) throw new Error("--runs takes a positive integer");
const splitAt = args.indexOf("--split");
const splitOption = splitAt >= 0 ? args[splitAt + 1] : "all";
if (splitOption !== "train" && splitOption !== "test" && splitOption !== "all")
  throw new Error("--split takes train, test, or all");
const model =
  args.find(
    (arg, i) => !arg.startsWith("--") && args[i - 1] !== "--runs" && args[i - 1] !== "--split",
  ) ?? REPLY_GATE_MODEL;
const splitOf = (set: string): "train" | "test" =>
  REACTION_GATE_TEST_SETS.has(set) ? "test" : "train";
const selectedSets = Object.keys(REACTION_GATE_SETS).filter(
  (set) => splitOption === "all" || splitOf(set) === splitOption,
);
const questions = buildReactionGateQuestions(BOT_NAME, []);

async function judge(set: string, c: ReactionGateCase): Promise<Run> {
  const conversation = {
    messages: [message(1, "user", QUESTION), message(2, "assistant", c.bot)],
  };
  const state = withBotMessageEnd(
    buildReplyGateState({
      botName: BOT_NAME,
      botUserId: BOT_USER_ID,
      current: {
        author: AUTHOR,
        text: `<@${BOT_USER_ID}> ${c.text}`,
        attachments: c.attachments ?? [],
      },
      conversation,
      isReplyToBot: false,
    }),
    conversation,
  );
  const startedAt = Date.now();
  try {
    const { answers, cost } = await client.decide(
      { model, state, questions },
      AbortSignal.timeout(REACTION_GATE_TIMEOUT_MS),
    );
    const value = (key: string, field: string): unknown =>
      (answers[key] as Record<string, unknown> | undefined)?.[field];
    const needsText = value("needs_text", "noul");
    const accepts = value("accepts", "noul");
    const emoji = value("emoji", "choice");
    const isNoul = (x: unknown): x is number => typeof x === "number" && x >= 0 && x <= 1;
    const valid =
      isNoul(needsText) &&
      isNoul(accepts) &&
      typeof emoji === "string" &&
      Object.hasOwn(questions.emoji.criteria, emoji);
    return {
      set,
      c,
      // An invalid answer makes production answer in text, as needsText 1 does here.
      needsText: valid ? needsText : 1,
      accepts: valid ? accepts : 1,
      emoji: valid ? emoji : "invalid",
      ms: Date.now() - startedAt,
      cost: cost ?? 0,
      ...(!valid && { error: "invalid answer" }),
    };
  } catch (error) {
    // A timeout or error makes production answer in text.
    return {
      set,
      c,
      needsText: 1,
      accepts: 1,
      emoji: "error",
      ms: Date.now() - startedAt,
      cost: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

// Production asks the gate only about a message without attachments, so a case with one measures nothing.
const withAttachment = selectedSets
  .flatMap((set) => REACTION_GATE_SETS[set] ?? [])
  .find((c) => (c.attachments?.length ?? 0) > 0);
if (withAttachment)
  throw new Error("a reaction-gate case has attachments, which never reach the gate");
const jobs = selectedSets.flatMap((set) =>
  (REACTION_GATE_SETS[set] ?? []).flatMap((c) => Array.from({ length: runs }, () => ({ set, c }))),
);
const results: Run[] = [];
await Promise.all(
  Array.from({ length: CONCURRENCY }, async () => {
    for (let job = jobs.shift(); job; job = jobs.shift()) results.push(await judge(job.set, job.c));
  }),
);

function report(name: string, rows: Run[], acceptsBelow: number, showIds: boolean): void {
  const reacts = (run: Run): boolean =>
    run.needsText < NEEDS_TEXT_THRESHOLD && run.accepts < acceptsBelow;
  const needText = rows.filter((run) => run.c.label === "text");
  const enough = rows.filter((run) => run.c.label === "reaction");
  const wrong = needText.filter(reacts);
  const lost = enough.filter((run) => !reacts(run));
  const ids = (list: Run[]): string =>
    showIds ? [...new Set(list.map((run) => run.c.id))].join(",") : "";
  console.log(
    `${name}: wrong ${wrong.length}/${needText.length} ${ids(wrong)} | lost ${lost.length}/${enough.length} ${ids(lost)}`,
  );
}

// The thresholds are the service's constants, so the line shows which values a run measured.
console.log(`needs_text below ${NEEDS_TEXT_THRESHOLD}, accepts below ${ACCEPTS_THRESHOLD}`);
for (const set of selectedSets)
  report(
    `${set} (${splitOf(set)})`,
    results.filter((run) => run.set === set),
    ACCEPTS_THRESHOLD,
    splitOf(set) === "train",
  );
for (const split of ["train", "test"] as const) {
  const ofSplit = results.filter((run) => splitOf(run.set) === split);
  if (ofSplit.length === 0) continue;
  report(`${split} total`, ofSplit, ACCEPTS_THRESHOLD, false);
  // A threshold picked from the test split's sweep would be fitted to it.
  if (split === "test") continue;
  for (const threshold of [0.3, 0.4, 0.5, 0.55, 0.6])
    report(`${split} accepts < ${threshold}`, ofSplit, threshold, false);
}
if (args.includes("--per-case")) {
  for (const run of results.filter(
    (item, index, all) =>
      splitOf(item.set) === "train" && all.findIndex((other) => other.c === item.c) === index,
  ))
    console.log(
      `${run.c.label.padEnd(8)} ${run.c.id.padEnd(18)} needs ${run.needsText.toFixed(2)} accepts ${run.accepts.toFixed(2)} ${run.emoji}`,
    );
}
const failed = results.filter((run) => run.error !== undefined);
// An error text can identify one test case, so the example comes from train.
const trainFailure = failed.find((run) => splitOf(run.set) === "train");
console.log(
  `model ${model}; failed (timeout, error, or invalid answer; answered in text) ${failed.length}/${results.length}${trainFailure ? `: ${trainFailure.error}` : ""}`,
);
const times = results.map((run) => run.ms).sort((a, b) => a - b);
console.log(
  `latency p50 ${times[Math.floor(times.length / 2)]}ms, p90 ${times[Math.floor(times.length * 0.9)]}ms; cost $${results.reduce((sum, run) => sum + run.cost, 0).toFixed(4)}`,
);

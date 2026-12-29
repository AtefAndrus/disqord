import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  type InteractionReplyOptions,
} from "discord.js";
import type { McpCallResult, McpFailure } from "../llm/mcpClient";
import type { McpGrant, McpRefusal } from "../services/mcpService";
import { EmbedColors } from "../types/embed";
import {
  MAX_TOTAL_BYTES_PER_MESSAGE,
  MAX_TOTAL_CHARS_PER_MESSAGE,
  measureTextBudget,
  splitTextByCharsAndBytes,
  type TextBudget,
  toNoticePayload,
} from "../utils/chatContainerBuilder";
import { revealInvisible } from "../utils/visibleText";
import { breakFences, codeBlock } from "./shellResultPublisher";

/** Not `mcp:`, which the panel of `/config` uses. */
export const MCP_APPROVAL_PREFIX = "mcpw:";
const MAX_RESULT_CHARS = 2_500;
/** What a result gets in a card that its arguments fill: they were shown whole before the press. */
const MIN_RESULT: TextBudget = { chars: 1_000, bytes: 3_000 };

const CANCEL_REASONS = {
  declined: "「やめる」が押されました。",
  expired: "期限が切れました。",
  stopped: "返答が停止されました。",
  too_late: "カードを送り終える前に、返答が停止されたか、時間切れになりました。",
  regenerated: "返答が作り直されました。",
  deleted: "元の発言が削除されました。",
  not_sent: "カードを正しく送れませんでした。",
} as const;

const NOT_RUN_REASONS = {
  server_removed: "MCP サーバの登録が削除されました。",
  user_not_allowed: "この MCP サーバを使える人に入っていません。",
  registrant_not_allowed:
    "MCP サーバを登録した人が、今もサーバーの設定を変えられることを確認できませんでした。",
  signin_required:
    "MCP サーバへのサインインが切れています。登録した人が `/config` からサインインし直すと使えます。",
  signin_changed: "登録した人が MCP サーバにサインインし直しました。もう一度頼んでください。",
  tool_changed: "ツールの定義か設定が変わりました。もう一度頼むと、今の定義で確認できます。",
  tool_unavailable: "MCP サーバの今の一覧に、このツールがありません。",
  timeout: "MCP サーバの応答が時間内に終わりませんでした。",
  unauthorized: "MCP サーバに認証を断られました。",
  token_unreadable: "保存した token を読み取れません。",
  failed: "MCP サーバに接続できませんでした。",
  closing: "Bot が再起動します。起動した後にもう一度頼んでください。",
  no_response: "ボタンの操作に応答できませんでした。もう一度頼んでください。",
} as const;

export type McpCancelReason = keyof typeof CANCEL_REASONS;
export type McpNotRunReason = keyof typeof NOT_RUN_REASONS;

export type McpCardState =
  | { kind: "waiting" | "running" | "succeeded" | "failed" | "unknown" }
  | { kind: "cancelled"; reason: McpCancelReason }
  | { kind: "not_run"; reason: McpNotRunReason };

export interface McpCard {
  grant: McpGrant;
  args: Record<string, unknown>;
  expiresAt: number;
  id: string;
}

export function toNotRunReason(failure: McpRefusal | McpFailure): McpNotRunReason {
  return failure in NOT_RUN_REASONS ? (failure as McpNotRunReason) : "failed";
}

function describe(state: McpCardState): { heading: string; note?: string; color: number } {
  switch (state.kind) {
    case "waiting":
      return { heading: "この操作を実行しますか？", color: EmbedColors.BLURPLE };
    case "running":
      return { heading: "実行しています", color: EmbedColors.BLURPLE };
    case "succeeded":
      return { heading: "実行しました", color: EmbedColors.GREEN };
    case "failed":
      return {
        heading: "失敗しました",
        note: "MCP サーバがエラーを返しました。",
        color: EmbedColors.RED,
      };
    case "unknown":
      return {
        heading: "実行されたか分かりません",
        note: "接続先で確認してください。確認せずに頼み直すと、二重に実行されることがあります。",
        color: EmbedColors.ORANGE,
      };
    case "cancelled":
      return {
        heading: "取り消しました",
        note: CANCEL_REASONS[state.reason],
        color: EmbedColors.ORANGE,
      };
    case "not_run":
      return {
        heading: "実行していません",
        note: NOT_RUN_REASONS[state.reason],
        color: EmbedColors.RED,
      };
  }
}

/** Names that an MCP server or a model chose, which could otherwise hold a mention or a link. */
function codeSpan(name: string): string {
  return `\`${revealInvisible(name).replaceAll("`", "\\u0060")}\``;
}

/** The arguments as they will be sent. An escape of JSON keeps a run of backticks from closing the block. */
function showArguments(args: Record<string, unknown>): string {
  const json = JSON.stringify(args, null, 2).replace(/`{3,}/g, (ticks) =>
    "\\u0060".repeat(ticks.length),
  );
  return revealInvisible(json, { keepNewlines: true });
}

function cut(text: string, { chars, bytes }: TextBudget): string {
  const whole = measureTextBudget(text);
  if (whole.chars <= chars && whole.bytes <= bytes) return text;
  const ellipsis = measureTextBudget("…");
  const [start = ""] = splitTextByCharsAndBytes(
    text,
    chars - ellipsis.chars,
    bytes - ellipsis.bytes,
  );
  return `${start}…`;
}

function showResult({ text, omitted }: McpCallResult): { text: string; note: string } {
  return {
    // The breaks make the text longer, so they come before the cut.
    text: cut(breakFences(revealInvisible(text, { keepNewlines: true })), {
      chars: MAX_RESULT_CHARS,
      bytes: Number.POSITIVE_INFINITY,
    }),
    note: omitted > 0 ? `-# 画像など、文字列でない内容を ${omitted} 件省きました。` : "",
  };
}

interface CardTexts {
  head: string;
  args: string;
  /** What the tool gave back, which everybody who reads the channel can open. */
  result: string;
  /** Only while the card waits for an answer. */
  footnote: string;
}

function cardTexts(
  { grant, args, expiresAt }: McpCard,
  state: McpCardState,
  result?: McpCallResult,
): CardTexts {
  const { heading, note } = describe(state);
  const shown = result && showResult(result);
  const texts = {
    head: `### ${heading}\n${note ? `${note}\n` : ""}**接続先:** ${codeSpan(grant.serverName)}（${codeSpan(grant.serverHost)}）\n**ツール:** ${codeSpan(grant.tool.name)}${shown?.note ? `\n${shown.note}` : ""}`,
    args: codeBlock(showArguments(args), "json"),
    result: "",
    footnote:
      state.kind === "waiting"
        ? `-# <@${grant.userId}> だけが操作できます。結果はこのカードに出て、チャンネルを読める人が見られます。<t:${Math.floor(expiresAt / 1000)}:R> に期限が切れます。`
        : "",
  };
  if (!shown?.text) return texts;
  const frame = measureTextBudget(texts.head + codeBlock("", "json") + codeBlock(""));
  const left = (text: string): TextBudget => {
    const { chars, bytes } = measureTextBudget(text);
    return {
      chars: MAX_TOTAL_CHARS_PER_MESSAGE - frame.chars - chars,
      bytes: MAX_TOTAL_BYTES_PER_MESSAGE - frame.bytes - bytes,
    };
  };
  const wholeArgs = showArguments(args);
  const beside = left(wholeArgs);
  const shownResult = cut(shown.text, {
    chars: Math.max(beside.chars, MIN_RESULT.chars),
    bytes: Math.max(beside.bytes, MIN_RESULT.bytes),
  });
  return {
    ...texts,
    args: codeBlock(cut(wholeArgs, left(shownResult)), "json"),
    result: codeBlock(shownResult),
  };
}

function addFolded(
  container: ContainerBuilder,
  label: string,
  text: string,
  expanded: boolean,
): void {
  container.addCollapsibleComponents((collapsible) =>
    collapsible.addItems((item) =>
      item
        .setLabel(label)
        .setExpanded(expanded)
        .addTextDisplayComponents((display) => display.setContent(text)),
    ),
  );
}

/** An error is what the person has to read, so it is not hidden. */
function addResult(container: ContainerBuilder, text: string, state: McpCardState): void {
  addFolded(container, "結果", text, state.kind !== "succeeded");
}

const ALL_STATES: readonly McpCardState[] = [
  ...(["waiting", "running", "succeeded", "failed", "unknown"] as const).map((kind) => ({ kind })),
  ...(Object.keys(CANCEL_REASONS) as McpCancelReason[]).map((reason) => ({
    kind: "cancelled" as const,
    reason,
  })),
  ...(Object.keys(NOT_RUN_REASONS) as McpNotRunReason[]).map((reason) => ({
    kind: "not_run" as const,
    reason,
  })),
];

/** Whether the card can show all of the arguments, now and after every change of its state. */
export function fitsInCard(card: McpCard): boolean {
  // First, because the rest takes long for arguments of any length, and the indent alone grows
  // with the square of the depth. No step shortens them.
  for (const indent of [0, 2])
    if (JSON.stringify(card.args, null, indent).length > MAX_TOTAL_CHARS_PER_MESSAGE) return false;
  return ALL_STATES.every((state) => {
    const { chars, bytes } = measureTextBudget(Object.values(cardTexts(card, state)).join(""));
    return chars <= MAX_TOTAL_CHARS_PER_MESSAGE && bytes <= MAX_TOTAL_BYTES_PER_MESSAGE;
  });
}

export function buildMcpApprovalCard(
  card: McpCard,
  state: McpCardState,
  returned?: McpCallResult,
): ContainerBuilder {
  const { head, args, result, footnote } = cardTexts(card, state, returned);
  const container = new ContainerBuilder()
    .setAccentColor(describe(state).color)
    .addTextDisplayComponents((display) => display.setContent(head));
  // Open while it waits: the arguments are what the person agrees to.
  addFolded(container, "引数", args, state.kind === "waiting");
  if (result) addResult(container, result, state);
  if (footnote) container.addTextDisplayComponents((display) => display.setContent(footnote));
  if (state.kind === "waiting")
    container.addActionRowComponents(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`${MCP_APPROVAL_PREFIX}run:${card.id}`)
          .setLabel("実行")
          .setStyle(ButtonStyle.Danger),
        new ButtonBuilder()
          .setCustomId(`${MCP_APPROVAL_PREFIX}stop:${card.id}`)
          .setLabel("やめる")
          .setStyle(ButtonStyle.Secondary),
      ),
    );
  return container;
}

export function parseMcpApprovalId(
  customId: string,
): { action: "run" | "stop"; id: string } | undefined {
  const [, action, id] = /^mcpw:(run|stop):([0-9a-f-]+)$/.exec(customId) ?? [];
  return action && id ? { action: action as "run" | "stop", id } : undefined;
}

/** What the person who pressed is told, and nobody else. */
export function buildMcpNotice(text: string): InteractionReplyOptions {
  return toNoticePayload(noticeContainer(text), true);
}

function noticeContainer(text: string): ContainerBuilder {
  return new ContainerBuilder()
    .setAccentColor(EmbedColors.BLURPLE)
    .addTextDisplayComponents((display) => display.setContent(text));
}

export function describeMcpState(state: McpCardState): string {
  if (state.kind === "running")
    return "いま実行しています。結果が出るまで待ってください。もう一度頼むと、二重に実行されることがあります。";
  const { heading, note } = describe(state);
  return `このカードはもう操作できません。${heading}。${note ?? ""}`;
}

/** How it ended, for the person who pressed when the card cannot show it. */
export function buildMcpOutcome(
  state: McpCardState,
  result: McpCallResult | undefined,
): InteractionReplyOptions {
  const { heading, note } = describe(state);
  const shown = result && showResult(result);
  const container = noticeContainer(
    [`### ${heading}`, note, shown?.note].filter(Boolean).join("\n"),
  );
  if (shown?.text) addResult(container, codeBlock(shown.text), state);
  return toNoticePayload(container, true);
}

/** For a card whose approval this process does not hold: it cannot tell why. */
export const MCP_CARD_GONE_MESSAGE =
  "このカードはもう使えません。実行済みかもしれないので、接続先で確認してから頼み直してください。";

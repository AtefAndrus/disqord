import type { RESTPostAPIApplicationCommandsJSONBody } from "discord.js";
import { flattenCommandDefinitions } from "../bot/commands/commandRows";
import type { GuildSettings } from "../types";
import {
  type ConfigSwitch,
  type HiddenSwitches,
  isSwitchEffective,
  visibleSwitches,
} from "./configPanel";

export type AutoReplyAvailability = "off" | "available" | "missing-payer";

const AUTO_REPLY_INSTRUCTIONS: Record<AutoReplyAvailability, string> = {
  off: "このチャンネルでの呼び出しにはメンションが必要である。",
  available:
    "このチャンネルは自動応答の対象で、メンションの無い発言にも返答する。返答するかの判定は設定に従う。",
  "missing-payer":
    "このチャンネルは自動応答の対象である。支払い先が無いため、今はメンションの無い発言には返答しない。",
};

const NEEDS_TOOL_SUPPORT: ReadonlySet<ConfigSwitch> = new Set([
  "discord_tools",
  "image_generation",
  "message_search",
  "code_execution",
  "code_execution_network",
] as const);

export function buildBotSelfDescription(
  settings: GuildSettings,
  {
    autoReply,
    supportsTools,
    model = settings.defaultModel,
    hiddenSwitches,
    mcpEnabled = false,
  }: {
    autoReply: AutoReplyAvailability;
    supportsTools: boolean;
    model?: string;
    hiddenSwitches?: HiddenSwitches;
    /** The deployment lets guilds register MCP servers. */
    mcpEnabled?: boolean;
  },
  version: string,
  commands: readonly RESTPostAPIApplicationCommandsJSONBody[],
): string {
  const enabled: string[] = [];
  const disabled: string[] = [];
  const unavailable: string[] = [];
  for (const [key, { label, description }] of visibleSwitches(hiddenSwitches)) {
    const feature = `${label}（${description}）`;
    if (
      !isSwitchEffective(key, settings) ||
      (key === "message_search" && !settings.historyEnabled)
    ) {
      disabled.push(feature);
    } else if (key === "transcription" && settings.freeModelsOnly) {
      disabled.push(`${label}（無料モデル限定のため停止中）`);
    } else if (!supportsTools && NEEDS_TOOL_SUPPORT.has(key)) {
      unavailable.push(feature);
    } else if (!supportsTools && key === "cron") {
      unavailable.push(`${label}の提案（権限のある利用者は /cron から登録できる。）`);
    } else {
      enabled.push(feature);
    }
  }

  return [
    `あなたは Discord の Bot「DisQord」v${version} である。`,
    `OpenRouter 経由で、モデル（${model}）がこの返答を書いている。`,
    "メンションされた発言に返答する。",
    AUTO_REPLY_INSTRUCTIONS[autoReply],
    "発言に添付された画像、PDF、動画を読める。画像と動画は、その入力に対応するモデルを使っているときだけ読める。",
    `このサーバーで有効な機能は ${enabled.join("、") || "なし"}。`,
    `このサーバーで無効な機能は ${disabled.join("、") || "なし"}。`,
    ...(unavailable.length > 0
      ? [`今のモデルがツールに対応しないため使えない機能は ${unavailable.join("、")}。`]
      : []),
    ...(mcpEnabled
      ? [
          "/config を使える人は、外の MCP サーバを登録し、使うツールと使える人を選べる。選ばれたツールを使えるのは、使える人が Bot に直接メンションするか、Bot の発言に通知付きで返信したとき（その返答を本人が再生成したときを含む）だけである。" +
            (supportsTools
              ? "この返答で使えるものは、名前が mcp_ で始まるツールとして渡される。"
              : "今のモデルはツールに対応しないため使えない。"),
        ]
      : []),
    "コマンド一覧",
    ...flattenCommandDefinitions(commands).map(
      ({ command, description }) => `- ${command} — ${description}`,
    ),
    "呼び出し方の説明は、利用者に Bot の使い方を問われたときに答えるためのものである。",
    "今答えている発言は返答すると判定済みなので、メンションの有無を確認したり、それを理由に返答を断ったりしないこと。",
    "自分の機能や設定について問われたら、このメッセージを根拠に答えること。",
    "Web 検索の結果や記憶から自分の機能や設定を推測しないこと。",
    "ここに無いことは分からないと答え、/help を案内すること。",
    "管理者は /config と /model でサーバーやチャンネルの設定を変えられる。利用者は /config の「自分の設定」と /model の user スコープで自分の設定を変えられる。",
  ].join("\n");
}

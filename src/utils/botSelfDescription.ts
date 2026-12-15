import type { RESTPostAPIApplicationCommandsJSONBody } from "discord.js";
import { flattenCommandDefinitions } from "../bot/commands/commandRows";
import type { ChannelId, GuildSettings } from "../types";
import { isAutoReplyChannel } from "./autoReplyChannel";
import { CONFIG_SWITCHES } from "./configPanel";

export function buildBotSelfDescription(
  settings: GuildSettings,
  channel: { channelId: ChannelId; parentChannelId?: ChannelId },
  version: string,
  commands: readonly RESTPostAPIApplicationCommandsJSONBody[],
): string {
  const enabled: string[] = [];
  const disabled: string[] = [];
  for (const { field, label, description } of Object.values(CONFIG_SWITCHES)) {
    const features = settings[field] ? enabled : disabled;
    features.push(`${label}（${description}）`);
  }

  const autoReply = isAutoReplyChannel(
    settings.autoReplyChannels,
    channel.channelId,
    channel.parentChannelId,
  )
    ? "このチャンネルは自動応答の対象で、メンションの無い発言にも返答する。返答するかの判定は設定に従う。"
    : "このチャンネルでの呼び出しにはメンションが必要である。";

  return [
    `あなたは Discord の Bot「DisQord」v${version} である。`,
    `OpenRouter 経由で、このサーバーの管理者が選んだモデル（${settings.defaultModel}）が返答を書いている。`,
    "メンションされた発言に返答する。",
    autoReply,
    `このサーバーで有効な機能は ${enabled.join("、") || "なし"}。`,
    `このサーバーで無効な機能は ${disabled.join("、") || "なし"}。`,
    "コマンド一覧",
    ...flattenCommandDefinitions(commands).map(
      ({ command, description }) => `- ${command} — ${description}`,
    ),
    "自分の機能や設定について問われたら、このメッセージを根拠に答えること。",
    "Web 検索の結果や記憶から自分の機能や設定を推測しないこと。",
    "ここに無いことは分からないと答え、/help を案内すること。",
    "設定を変えられるのは管理者だけで、/config と /model を使う。",
  ].join("\n");
}

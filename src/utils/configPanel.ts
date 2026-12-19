import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelSelectMenuBuilder,
  ChannelType,
  ContainerBuilder,
  MessageFlags,
  RoleSelectMenuBuilder,
  StringSelectMenuBuilder,
} from "discord.js";
import type { ConnectionStatus, ConnectionTarget } from "../services/apiKeyService";
import type { GuildSettings } from "../types";

const USER_PAYER_DESCRIPTION =
  "Bot への直接のメンションと、Bot の発言への通知付きの返信（ロールへのメンションを添えていても）には、自分の接続が使われます。";

function addConnectionSection(
  container: ContainerBuilder,
  scope: ConnectionTarget["scope"],
  connection?: ConnectionStatus,
  balance?: string,
): void {
  const title =
    scope === "user" ? "自分の OpenRouter アカウント" : "サーバーの OpenRouter アカウント";
  const status = connection?.status;
  const state = !connection
    ? "この Bot では使えません"
    : status === "unreadable"
      ? "キーを読み取れません（接続し直してください）"
      : status === "connected"
        ? "接続済み"
        : "未接続";
  const lines = [`### ${title}`, `**状態**: ${state}`];
  if (scope === "user" && connection && connection.status !== "disconnected") {
    lines.push(`**残額**: ${balance ?? "取得できません"}`);
    if (connection.status === "connected") {
      lines.push(
        `[キー設定](https://openrouter.ai/keys/${connection.keyHash}) ・ [利用ログ](https://openrouter.ai/logs?api_key_hash=${connection.keyHash})`,
      );
    }
    lines.push(
      `-# ${USER_PAYER_DESCRIPTION}サーバーで設定されたモデルで、自分のクレジットから支払われます。ロールだけへのメンション、自動応答、定期実行には使われません。`,
    );
  }
  container.addTextDisplayComponents((text) => text.setContent(lines.join("\n")));
  if (!connection) return;
  const revision = connection.revision ?? "none";
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`connect:start:${scope}:${revision}`)
      .setLabel(status === "disconnected" ? "接続する" : "接続し直す")
      .setStyle(ButtonStyle.Primary),
  );
  if (status !== "disconnected") {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`connect:remove:${scope}:${revision}`)
        .setLabel("接続を解除する")
        .setStyle(ButtonStyle.Danger),
    );
    if (scope === "guild" && status === "connected") {
      row.addComponents(
        new ButtonBuilder()
          .setCustomId("connect:balance:guild")
          .setLabel("残額を見る")
          .setStyle(ButtonStyle.Secondary),
      );
    }
  }
  container.addActionRowComponents(row);
}

export function buildAccountPanel(
  connection?: ConnectionStatus,
  balance?: string,
): ContainerBuilder {
  const container = new ContainerBuilder();
  addConnectionSection(container, "user", connection, balance);
  return container;
}

export const CONFIG_PAGES = {
  response: "応答",
  features: "機能",
  channels: "チャンネル",
  admin: "管理",
} as const;
export type ConfigPage = keyof typeof CONFIG_PAGES;
export const CONFIG_SWITCHES = {
  free_only: {
    page: "response",
    field: "freeModelsOnly",
    label: "無料モデル限定",
    description: "無料モデルだけを利用します。",
  },
  llm_details: {
    page: "response",
    field: "showLlmDetails",
    label: "LLM 詳細表示",
    description: "モデル名、使用量と費用を応答に表示します。",
  },
  reasoning_display: {
    page: "response",
    field: "reasoningDisplayEnabled",
    label: "推論表示",
    description: "モデルの推論内容をチャンネルに公開します。",
  },
  twitter_expand: {
    page: "response",
    field: "twitterExpandEnabled",
    label: "ツイート展開",
    description: "ツイートのリンク先を取得してモデルに渡します。",
  },
  reply_gate: {
    page: "response",
    field: "replyGateEnabled",
    label: "自動応答の取捨選択",
    description:
      "自動応答チャンネルで、メンションの無い発言に返答するかを判定してから返答します。無料モデル限定が有効なときは判定せず、すべてに返答します。",
  },
  web_search: {
    page: "features",
    field: "webSearchEnabled",
    label: "Web 検索",
    description: "最新情報を検索します。検索ごとに費用が発生します。",
  },
  history: {
    page: "features",
    field: "historyEnabled",
    label: "会話履歴",
    description: "チャンネルの会話履歴をモデルに渡します。",
  },
  discord_tools: {
    page: "features",
    field: "discordToolsEnabled",
    label: "Discord 操作",
    description: "リアクション、投票、スレッド作成、ピン留め、イベント作成をモデルに許可します。",
  },
  cron: {
    page: "features",
    field: "cronEnabled",
    label: "定期実行",
    description: "登録したプロンプトを指定時刻に実行して投稿します。",
  },
} as const;
export type ConfigSwitch = keyof typeof CONFIG_SWITCHES;
/** The most options a select can hold or preselect. */
export const CHANNEL_SELECT_LIMIT = 25;
export type ChannelList = "auto" | "allowed";
export type ConfigAction =
  | { action: "open" | "page" }
  | { action: "set"; page: "response" | "features"; key: ConfigSwitch; enabled: boolean }
  | { action: "edit"; page: "channels"; list: ChannelList; version: number }
  | {
      action: "add" | "remove";
      page: "channels";
      list: ChannelList;
      autoPage?: number;
      allowedPage?: number;
    }
  | {
      action: "list";
      page: "channels";
      list: ChannelList;
      index: number;
      autoPage?: number;
      allowedPage?: number;
    }
  | { action: "role" | "clear" | "release" | "release-clear"; page: "admin" };

export function isConfigPage(value: string): value is ConfigPage {
  return Object.hasOwn(CONFIG_PAGES, value);
}

export function configCustomId(action: ConfigAction): string {
  if (action.action === "open" || action.action === "page") return `cfg:${action.action}`;
  if (action.action === "set")
    return `cfg:${action.page}:set:${action.key}:${action.enabled ? "on" : "off"}`;
  if (action.action === "edit") return `cfg:channels:edit:${action.list}:${action.version}`;
  if (action.action === "list" || action.action === "add" || action.action === "remove") {
    const positions =
      action.autoPage === undefined && action.allowedPage === undefined
        ? ""
        : `:${action.autoPage ?? 0}:${action.allowedPage ?? 0}`;
    return `cfg:channels:${action.action}:${action.list}${action.action === "list" ? `:${action.index}` : ""}${positions}`;
  }
  return `cfg:admin:${action.action}`;
}

export function parseConfigCustomId(value: string): ConfigAction | undefined {
  if (value.length > 100) return undefined;
  if (value === "cfg:open") return { action: "open" };
  if (value === "cfg:page") return { action: "page" };
  const parts = value.split(":");
  const [prefix, page, action, key, state] = parts;
  if (prefix !== "cfg") return undefined;
  if (
    (page === "response" || page === "features") &&
    action === "set" &&
    parts.length === 5 &&
    Object.hasOwn(CONFIG_SWITCHES, key) &&
    (state === "on" || state === "off")
  ) {
    const typedKey = key as ConfigSwitch;
    if (CONFIG_SWITCHES[typedKey].page !== page) return undefined;
    return { page, action, key: typedKey, enabled: state === "on" };
  }
  if (page === "channels" && (key === "auto" || key === "allowed")) {
    if (action === "edit")
      return parts.length === 5 &&
        /^(0|[1-9]\d*)$/.test(state) &&
        Number.isSafeInteger(Number(state))
        ? { page, action, list: key, version: Number(state) }
        : undefined;
    const positionOffset = action === "list" ? 5 : 4;
    if (
      (action === "list" || action === "add" || action === "remove") &&
      parts.length === positionOffset + 2
    ) {
      const positions = parts.slice(positionOffset);
      if (
        !positions.every(
          (part) => /^(0|[1-9]\d*)$/.test(part) && Number.isSafeInteger(Number(part)),
        )
      )
        return undefined;
      const base = parseConfigCustomId(parts.slice(0, positionOffset).join(":"));
      if (base && (base.action === "list" || base.action === "add" || base.action === "remove"))
        return { ...base, autoPage: Number(positions[0]), allowedPage: Number(positions[1]) };
      return undefined;
    }
    if ((action === "add" || action === "remove") && parts.length === 4)
      return { page, action, list: key };
    if (
      action === "list" &&
      parts.length === 5 &&
      /^(0|[1-9]\d*)$/.test(state) &&
      Number.isSafeInteger(Number(state))
    )
      return { page, action, list: key, index: Number(state) };
  }
  if (
    page === "admin" &&
    (action === "role" ||
      action === "clear" ||
      action === "release" ||
      action === "release-clear") &&
    parts.length === 3
  )
    return { page, action };
  return undefined;
}

export interface IConfigPanelOptions {
  autoPage?: number;
  allowedPage?: number;
  /** `name` is null for a channel the bot cannot view, whose name Discord withholds. */
  channel?: (id: string) => { name: string | null; parentId: string | null } | undefined;
  guildConnection?: ConnectionStatus;
}

export function buildConfigPanel(
  page: ConfigPage,
  settings: GuildSettings,
  options: IConfigPanelOptions = {},
): {
  components: ContainerBuilder[];
  flags: MessageFlags.IsComponentsV2;
  allowedMentions: { parse: [] };
} {
  const container = new ContainerBuilder().addActionRowComponents(
    new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId(configCustomId({ action: "page" }))
        .setPlaceholder("設定ページを選択")
        .addOptions(
          Object.entries(CONFIG_PAGES).map(([value, label]) => ({
            value,
            label,
            default: value === page,
          })),
        ),
    ),
  );
  const changedAt = Math.floor(new Date(settings.updatedAt).getTime() / 1000);
  const lastChange =
    settings.updatedBy === null && settings.settingsVersion === 0
      ? ""
      : `最終変更: ${settings.updatedBy ? `<@${settings.updatedBy}> ` : ""}（<t:${changedAt}:R>）\n`;
  container.addTextDisplayComponents((text) =>
    text.setContent(`${lastChange}## 設定 · ${CONFIG_PAGES[page]}`),
  );
  for (const key of Object.keys(CONFIG_SWITCHES) as ConfigSwitch[]) {
    const entry = CONFIG_SWITCHES[key];
    if (entry.page !== page) continue;
    const enabled = settings[entry.field];
    container.addSectionComponents((section) =>
      section
        .addTextDisplayComponents((text) =>
          text.setContent(`**${entry.label}: ${enabled ? "有効" : "無効"}**\n${entry.description}`),
        )
        .setButtonAccessory(
          new ButtonBuilder()
            .setCustomId(
              configCustomId({ action: "set", page: entry.page, key, enabled: !enabled }),
            )
            .setLabel(enabled ? "無効にする" : "有効にする")
            // Green marks a setting that is on, so the panel reads as a column of states.
            .setStyle(enabled ? ButtonStyle.Success : ButtonStyle.Secondary),
        ),
    );
  }
  if (page === "channels") {
    const clampPage = (length: number, index = 0): number =>
      Math.max(0, Math.min(Math.max(0, Math.ceil(length / 25) - 1), Math.floor(index)));
    const positions = {
      autoPage: clampPage(settings.autoReplyChannels.length, options.autoPage),
      allowedPage: clampPage(settings.allowedChannels?.length ?? 0, options.allowedPage),
    };
    for (const list of ["auto", "allowed"] as const) {
      const label = list === "auto" ? "自動応答チャンネル" : "許可チャンネル";
      const channels =
        list === "auto" ? settings.autoReplyChannels : (settings.allowedChannels ?? []);
      const maxPage = Math.max(0, Math.ceil(channels.length / 25) - 1);
      const index = list === "auto" ? positions.autoPage : positions.allowedPage;
      const visible = channels.slice(index * 25, (index + 1) * 25);
      const lines = visible.map((id) => {
        const channel = options.channel?.(id);
        if (channel?.name === null) return `<#${id}> — Bot が閲覧できないチャンネル`;
        const parentId = channel?.parentId;
        const outside =
          list === "auto" &&
          settings.allowedChannels !== null &&
          !settings.allowedChannels.includes(id) &&
          !(parentId && settings.allowedChannels.includes(parentId));
        return `<#${id}>${outside ? (channel ? " — 許可チャンネル外のため応答しない" : " — 親チャンネルが不明のため応答可否を確認できません") : ""}`;
      });
      container.addTextDisplayComponents((text) =>
        text.setContent(
          `### ${label}（${channels.length} 件）\n${lines.join("\n") || (list === "auto" ? "自動応答なし" : "全チャンネルで応答")}\n${list === "allowed" ? "最後の 1 件を削除すると全チャンネルで応答します。" : "メンションがなくても応答します。"}`,
        ),
      );
      const addRemoveSelect = (ids: string[], placeholder: string): void => {
        if (ids.length === 0) return;
        container.addActionRowComponents(
          new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
            new StringSelectMenuBuilder()
              .setCustomId(configCustomId({ page, action: "remove", list, ...positions }))
              .setPlaceholder(placeholder)
              .addOptions(
                ids.map((id) => {
                  const name = options.channel?.(id)?.name;
                  return {
                    label: (name ?? `ID: ${id}`).slice(0, 100),
                    value: id,
                    // An ID alone does not tell the presser which line of the list it is.
                    ...(!name && { description: `上の一覧の ${visible.indexOf(id) + 1} 番目` }),
                  };
                }),
              ),
          ),
        );
      };
      if (channels.length < CHANNEL_SELECT_LIMIT) {
        // One select holds the whole list: checking adds a channel, unchecking removes it.
        // A full select (25 preselected) leaves no room to check one more, so from 25 on
        // the list keeps the add/remove pair below.
        container.addActionRowComponents(
          new ActionRowBuilder<ChannelSelectMenuBuilder>().addComponents(
            new ChannelSelectMenuBuilder()
              .setCustomId(
                configCustomId({ page, action: "edit", list, version: settings.settingsVersion }),
              )
              .setPlaceholder(`${label}を選択`)
              .setChannelTypes(ChannelType.GuildText, ChannelType.PublicThread)
              .setDefaultChannels(channels)
              .setMinValues(0)
              .setMaxValues(CHANNEL_SELECT_LIMIT),
          ),
        );
        // Unchecking such a channel above is not enough to remove it: the bot cannot tell
        // whether the presser sees it, so the handler keeps it unless they are an administrator.
        addRemoveSelect(
          visible.filter((id) => options.channel?.(id)?.name === null),
          `Bot が閲覧できない${label}を削除`,
        );
        continue;
      }
      container.addActionRowComponents(
        new ActionRowBuilder<ChannelSelectMenuBuilder>().addComponents(
          new ChannelSelectMenuBuilder()
            .setCustomId(configCustomId({ page, action: "add", list, ...positions }))
            .setPlaceholder(`${label}を追加`)
            .setChannelTypes(ChannelType.GuildText, ChannelType.PublicThread)
            .setMinValues(1)
            .setMaxValues(1),
        ),
      );
      addRemoveSelect(visible, `${label}を削除`);
      if (maxPage > 0) {
        container.addActionRowComponents(
          new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder()
              .setCustomId(
                configCustomId({
                  page,
                  action: "list",
                  list,
                  index: Math.max(0, index - 1),
                  ...positions,
                }),
              )
              .setLabel(`${label}: 前へ`)
              .setStyle(ButtonStyle.Secondary)
              .setDisabled(index === 0),
            new ButtonBuilder()
              .setCustomId(
                configCustomId({ page, action: "list", list, index: index + 1, ...positions }),
              )
              .setLabel(`${label}: 次へ (${index + 1}/${maxPage + 1})`)
              .setStyle(ButtonStyle.Secondary)
              .setDisabled(index === maxPage),
          ),
        );
      }
    }
  }
  if (page === "admin") {
    container.addTextDisplayComponents((text) =>
      text.setContent(
        `### リリース通知先\n${settings.releaseAnnounceChannelId ? `<#${settings.releaseAnnounceChannelId}>` : "通知しない"}`,
      ),
    );
    container.addActionRowComponents(
      new ActionRowBuilder<ChannelSelectMenuBuilder>().addComponents(
        new ChannelSelectMenuBuilder()
          .setCustomId(configCustomId({ page, action: "release" }))
          .setPlaceholder("リリース通知先を選択")
          .setChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
          .setMinValues(1)
          .setMaxValues(1),
      ),
    );
    container.addActionRowComponents(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(configCustomId({ page, action: "release-clear" }))
          .setLabel("リリース通知先を解除")
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(settings.releaseAnnounceChannelId === null),
      ),
    );
    container.addTextDisplayComponents((text) =>
      text.setContent(
        `### 管理ロール\n${settings.adminRoleId ? `<@&${settings.adminRoleId}>` : "`ManageGuild` の持ち主だけが変更できる"}\n管理ロールの変更と解除には「サーバーの管理」権限が必要です。`,
      ),
    );
    container.addActionRowComponents(
      new ActionRowBuilder<RoleSelectMenuBuilder>().addComponents(
        new RoleSelectMenuBuilder()
          .setCustomId(configCustomId({ page, action: "role" }))
          .setPlaceholder("管理ロールを選択")
          .setMinValues(1)
          .setMaxValues(1),
      ),
    );
    container.addActionRowComponents(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(configCustomId({ page, action: "clear" }))
          .setLabel("管理ロールを解除")
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(settings.adminRoleId === null),
      ),
    );
    addConnectionSection(container, "guild", options.guildConnection);
  }
  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] },
  };
}

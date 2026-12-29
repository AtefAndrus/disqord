import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelSelectMenuBuilder,
  ChannelType,
  ContainerBuilder,
  escapeMarkdown,
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  RoleSelectMenuBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import type { MediaModel } from "../llm/openrouter";
import {
  formatParameterValues,
  type LlmParameters,
  PARAMETER_FORM_LABELS,
  type ParameterForm,
  type ParameterFormValues,
  parameterFields,
  parseLlmParameters,
  supportsLlmParameter,
} from "../llm/parameters";
import type { ConnectionStatus, ConnectionTarget } from "../services/apiKeyService";
import type { GuildSettings } from "../types";
import type {
  ResolvedLlmParameters,
  ResolvedSettings,
  ScopedSettings,
  ScopedSettingsTarget,
  SettingsSource,
} from "../types/settings";
import { addMcpList, type McpListView, mcpCustomId } from "./mcpPanel";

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
      `-# ${USER_PAYER_DESCRIPTION}実際に使うモデルは \`/config\` の「自分の設定」で確認できます。ロールだけへのメンション、自動応答、定期実行には使われません。`,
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
  prompts: "プロンプトとパラメータ",
  mcp: "MCP",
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
    description:
      "最新情報を検索し、貼られた URL や検索で見つけたページを読みます。コンテキスト長の短いモデルでは検索だけを行います。検索と読み取りごとに費用が発生します。",
  },
  history: {
    page: "features",
    field: "historyEnabled",
    label: "会話履歴",
    description: "チャンネルの会話履歴をモデルに渡します。",
  },
  message_search: {
    page: "features",
    field: "messageSearchEnabled",
    label: "メッセージ検索",
    description:
      "全員が読めるチャンネルと呼び出されたチャンネルの過去の発言を検索します。会話履歴が有効なときだけ使えます。",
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
  image_generation: {
    page: "features",
    field: "imageGenerationEnabled",
    label: "画像生成",
    description: "頼まれたときに画像を作って返信に付けます。1 枚ごとに費用が発生します。",
  },
  code_execution: {
    page: "features",
    field: "codeExecutionEnabled",
    label: "コード実行",
    description:
      "モデルが必要と判断したコマンドを、OpenRouter のサンドボックスで実行します。実行した時間に応じて費用が発生します。",
  },
  code_execution_network: {
    page: "features",
    field: "codeExecutionNetworkEnabled",
    label: "コード実行からの通信",
    description: "コード実行のサンドボックスから、一覧のホストへの通信を許可します。",
  },
  transcription: {
    page: "features",
    field: "transcriptionEnabled",
    label: "音声の文字起こし",
    description:
      "音声メッセージと音声ファイルを外部の文字起こしサービスへ送り、文字にしてモデルに渡します。自動応答チャンネルでは、返答しない発言の音声も送ります。音声の長さに応じて費用が発生します。無料モデル限定が有効なときは使えません。",
  },
} as const;
export type ConfigSwitch = keyof typeof CONFIG_SWITCHES;
/** Switches of features the deployment turned off: shown nowhere, their stored values left alone. */
export type HiddenSwitches = ReadonlySet<ConfigSwitch>;

export function visibleSwitches(
  hidden?: HiddenSwitches,
): [ConfigSwitch, (typeof CONFIG_SWITCHES)[ConfigSwitch]][] {
  return (Object.keys(CONFIG_SWITCHES) as ConfigSwitch[])
    .filter((key) => !hidden?.has(key))
    .map((key) => [key, CONFIG_SWITCHES[key]]);
}
/** Turning one of these on takes a second press, on a message that says what it means. */
export type ConfirmedSwitch = "code_execution" | "code_execution_network";

export function needsConfirmation(key: ConfigSwitch): key is ConfirmedSwitch {
  return key === "code_execution" || key === "code_execution_network";
}

/** The stored network switch survives turning code execution off, and does nothing until it is back on. */
export function isSwitchEffective(key: ConfigSwitch, settings: GuildSettings): boolean {
  return (
    settings[CONFIG_SWITCHES[key].field] &&
    (key !== "code_execution_network" || settings.codeExecutionEnabled)
  );
}
/** The most options a select can hold or preselect. */
export const CHANNEL_SELECT_LIMIT = 25;
export type ChannelList = "auto" | "allowed";
export type ConfigAction =
  | { action: "open" | "page" }
  | { action: "set"; page: "response" | "features"; key: ConfigSwitch; enabled: boolean }
  | { action: "confirm"; page: "features"; key: ConfirmedSwitch }
  | { action: "stt-open"; page: "features" }
  | { action: "stt-list"; page: "features"; index: number }
  | { action: "stt-pick" | "stt-reset"; page: "features"; version: number }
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
  if (action.action === "confirm") return `cfg:${action.page}:confirm:${action.key}`;
  if (action.action === "stt-open") return `cfg:${action.page}:${action.action}`;
  if (action.action === "stt-list") return `cfg:${action.page}:${action.action}:${action.index}`;
  if (action.action === "stt-pick" || action.action === "stt-reset")
    return `cfg:${action.page}:${action.action}:${action.version}`;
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
  if (
    page === "features" &&
    action === "confirm" &&
    parts.length === 4 &&
    needsConfirmation(key as ConfigSwitch)
  ) {
    return { page, action, key: key as ConfirmedSwitch };
  }
  if (value === "cfg:features:stt-open") return { action: "stt-open", page: "features" };
  const transcription = /^cfg:features:(stt-list|stt-pick|stt-reset):(0|[1-9]\d*)$/.exec(value);
  if (transcription) {
    const number = Number(transcription[2]);
    if (!Number.isSafeInteger(number)) return undefined;
    const name = transcription[1] as "stt-list" | "stt-pick" | "stt-reset";
    return name === "stt-list"
      ? { action: name, page: "features", index: number }
      : { action: name, page: "features", version: number };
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
  scopedSettings?: ScopedSettingsView;
  hiddenSwitches?: HiddenSwitches;
  /** Whether the operator turned MCP on; its page is not offered otherwise. */
  mcpEnabled?: boolean;
  /** Absent for a panel that others can see: registrations name users and destinations. */
  mcpList?: McpListView;
  /** What recordings are transcribed with now, null when no model may be used; not shown when absent. */
  usedTranscriptionModel?: string | null;
}

function describeTranscriptionModel(selected: string | null, used: string | null): string {
  if (used === null) return "使えるモデルがありません";
  if (selected === null) return `\`${used}\`（既定）`;
  return selected === used
    ? `\`${used}\``
    : `\`${used}\`（選んだ \`${selected}\` を使えることを確認できないため、既定のモデルを使います）`;
}

const TRANSCRIPTION_MODELS_PER_PAGE = 25;

export interface TranscriptionModelsView {
  settings: Pick<GuildSettings, "transcriptionModel" | "settingsVersion">;
  used: string | null;
  /** Null when the list could not be read. */
  models: readonly MediaModel[] | null;
  /** Whether `models` holds only those whose providers keep no recording. */
  zdr: boolean;
  /** The page of the chosen model when absent. */
  index?: number;
}

export function buildTranscriptionModelsPanel({
  settings,
  used,
  models,
  zdr,
  index,
}: TranscriptionModelsView): ContainerBuilder {
  const selected = settings.transcriptionModel;
  const count = models?.length ?? 0;
  const lastPage = Math.max(0, Math.ceil(count / TRANSCRIPTION_MODELS_PER_PAGE) - 1);
  const selectedIndex = models?.findIndex((model) => model.id === selected) ?? -1;
  const page = Math.min(
    index ?? Math.floor(Math.max(0, selectedIndex) / TRANSCRIPTION_MODELS_PER_PAGE),
    lastPage,
  );
  const first = page * TRANSCRIPTION_MODELS_PER_PAGE;
  const last = Math.min(first + TRANSCRIPTION_MODELS_PER_PAGE, count);
  const notes = !models
    ? ["モデルの一覧を取得できませんでした。時間をおいて開き直してください。"]
    : count === 0
      ? ["選べるモデルがありません。"]
      : [
          "日本語に対応しないモデルがあります。",
          ...(zdr
            ? [
                "録音を保存しない事業者だけが提供するモデルを表示しています。([ZDR - OpenRouter](https://openrouter.ai/docs/guides/features/zdr))",
              ]
            : []),
          ...(lastPage > 0
            ? [
                `全 ${count} 件のうち、${first + 1 === last ? last : `${first + 1}〜${last}`} 件目を選べます。残りは「前へ」「次へ」で切り替えます。`,
              ]
            : []),
        ];
  const container = new ContainerBuilder().addTextDisplayComponents((text) =>
    text.setContent(
      [
        "### 文字起こしのモデル",
        `**今のモデル** ${describeTranscriptionModel(selected, used)}`,
        ...notes,
        "-# 設定パネルの表示は、ページを選び直すと更新されます。",
      ].join("\n"),
    ),
  );
  if (models && count > 0) {
    container.addActionRowComponents(
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(
            configCustomId({
              action: "stt-pick",
              page: "features",
              version: settings.settingsVersion,
            }),
          )
          .setPlaceholder("文字起こしのモデルを選択")
          .addOptions(
            models.slice(first, last).map(({ id, name }) => ({
              label: name.slice(0, 100).replace(/[\uD800-\uDBFF]$/u, ""),
              description: id,
              value: id,
              default: id === selected,
            })),
          ),
      ),
    );
  }
  const buttons = new ActionRowBuilder<ButtonBuilder>();
  if (lastPage > 0) {
    buttons.addComponents(
      new ButtonBuilder()
        .setCustomId(
          configCustomId({ action: "stt-list", page: "features", index: Math.max(0, page - 1) }),
        )
        .setLabel("前へ")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(page === 0),
      new ButtonBuilder()
        .setCustomId(configCustomId({ action: "stt-list", page: "features", index: page + 1 }))
        .setLabel(`次へ (${page + 1}/${lastPage + 1})`)
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(page === lastPage),
    );
  }
  buttons.addComponents(
    new ButtonBuilder()
      .setCustomId(
        configCustomId({
          action: "stt-reset",
          page: "features",
          version: settings.settingsVersion,
        }),
      )
      .setLabel("既定に戻す")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(selected === null),
  );
  return container.addActionRowComponents(buttons);
}

export function buildSwitchConfirmation(
  key: ConfirmedSwitch,
  allowedDomains: readonly string[],
): ContainerBuilder {
  const { label, page } = CONFIG_SWITCHES[key];
  const lines =
    key === "code_execution"
      ? [
          "実行するコマンド、その出力、作られたファイルは、OpenRouter のサンドボックスに渡ります。",
          "サンドボックスの home に置かれたファイルは、最後に使われてから 30 日間残ります。それより前に削除する方法はありません。",
          "実行した時間に応じて費用が発生し、返答の費用と同じ支払い先に請求されます。",
        ]
      : [
          `サンドボックスから通信できるようになるホスト: ${allowedDomains.map((host) => `\`${host}\``).join("、")}`,
          "許可するのはこれらのホストへの通信で、用途は制限できません。",
          "パッケージのインストールでは、配布元のコードがサンドボックスで実行されます。",
          "コード実行が無効の間は、有効にしても通信しません。",
        ];
  return new ContainerBuilder()
    .addTextDisplayComponents((text) =>
      text.setContent(
        `### ${label}を有効にしますか\n${lines.map((line) => `- ${line}`).join("\n")}`,
      ),
    )
    .addActionRowComponents(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(configCustomId({ action: "confirm", page, key }))
          .setLabel("有効にする")
          .setStyle(ButtonStyle.Primary),
      ),
    );
}

export function buildConfigPanel(
  page: ConfigPage,
  settings: GuildSettings,
  options: IConfigPanelOptions = {},
): {
  components: [ContainerBuilder];
  flags: MessageFlags.IsComponentsV2;
  allowedMentions: { parse: [] };
} {
  const container = new ContainerBuilder().addActionRowComponents(
    new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId(configCustomId({ action: "page" }))
        .setPlaceholder("設定ページを選択")
        .addOptions(
          Object.entries(CONFIG_PAGES)
            .filter(([value]) => value !== "mcp" || options.mcpEnabled)
            .map(([value, label]) => ({ value, label, default: value === page })),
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
  for (const [key, entry] of visibleSwitches(options.hiddenSwitches)) {
    if (entry.page !== page) continue;
    const enabled = settings[entry.field];
    const idleNote =
      enabled && !isSwitchEffective(key, settings)
        ? "\n-# 保存値は有効ですが、コード実行が無効なので、実効値は無効です。"
        : "";
    const usedModel = key === "transcription" ? options.usedTranscriptionModel : undefined;
    const modelLine =
      usedModel === undefined
        ? ""
        : `\n**モデル** ${describeTranscriptionModel(settings.transcriptionModel, usedModel)}`;
    container.addSectionComponents((section) =>
      section
        .addTextDisplayComponents((text) =>
          text.setContent(
            `**${entry.label}: ${enabled ? "有効" : "無効"}**\n${entry.description}${idleNote}${modelLine}`,
          ),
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
    if (usedModel !== undefined) {
      container.addActionRowComponents(
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(configCustomId({ action: "stt-open", page: "features" }))
            .setLabel("モデルを選ぶ")
            .setStyle(ButtonStyle.Secondary),
        ),
      );
    }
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
  if (page === "prompts") addScopedSettings(container, options.scopedSettings);
  if (page === "mcp") {
    if (options.mcpList) addMcpList(container, options.mcpList);
    else
      container
        .addTextDisplayComponents((text) =>
          text.setContent(
            "このパネルはほかの人にも見えるため、MCP サーバの登録は、ボタンを押した人にだけ表示します。",
          ),
        )
        .addActionRowComponents(
          new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder()
              .setCustomId(mcpCustomId({ action: "open" }))
              .setLabel("登録の一覧を開く")
              .setStyle(ButtonStyle.Primary),
          ),
        );
  }
  container.addActionRowComponents(
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId("cfg:personal")
        .setLabel("自分の設定")
        .setStyle(ButtonStyle.Secondary),
    ),
  );
  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] },
  };
}

const SETTING_LABELS = {
  model: "モデル",
  imageModel: "画像生成のモデル",
  llmParams: "LLM パラメータ",
  systemPrompt: "システムプロンプト",
} as const;
const SOURCE_LABELS: Record<SettingsSource, string> = {
  guild: "サーバー",
  channel: "チャンネル",
  parent_channel: "親チャンネル",
  user: "自分",
  model_default: "モデル既定値",
};
type SettingItem = keyof typeof SETTING_LABELS;
type ModelItem = "model" | "imageModel";
export type EditableSettingItem = Exclude<SettingItem, ModelItem>;
export type EditableSettingForm = "systemPrompt" | ParameterForm;

function isSettingForm(name: string): name is EditableSettingForm {
  return name === "systemPrompt" || Object.hasOwn(PARAMETER_FORM_LABELS, name);
}

export function settingItemForForm(form: EditableSettingForm): EditableSettingItem {
  return form === "systemPrompt" ? "systemPrompt" : "llmParams";
}

function isModelItem(item: SettingItem): item is ModelItem {
  return item === "model" || item === "imageModel";
}
type PersonalTarget = Extract<ScopedSettingsTarget, { scope: "user" }>;

export interface ScopedSettingsView {
  target: ScopedSettingsTarget;
  stored: ScopedSettings;
  resolved: ResolvedSettings;
  payerNote?: string;
  supportedParameters?: readonly string[];
  /** The deployment's image model; image models are not shown without it. */
  defaultImageModel?: string;
}
export type ScopedConfigAction =
  | { action: "personal" }
  | { action: "scope" | "channel" }
  | { action: "draft"; id: string }
  | { action: "edit"; form: EditableSettingForm; target: ScopedSettingsTarget }
  | { action: "remove"; item: SettingItem; version: number; target: ScopedSettingsTarget }
  | { action: "submit"; form: EditableSettingForm; target: ScopedSettingsTarget; version: number };

function targetId(target: ScopedSettingsTarget): string {
  if (target.scope === "guild") return target.scope;
  const id = target.scope === "channel" ? target.channelId : target.userId;
  return `${target.scope}:${id}`;
}

export function parseScopedConfigId(
  value: string,
  actorId: string,
): ScopedConfigAction | undefined {
  if (value.length > 100) return undefined;
  if (value === "cfg:personal") return { action: "personal" };
  if (value === "cfg:prompts:scope") return { action: "scope" };
  if (value === "cfg:prompts:channel") return { action: "channel" };
  const draft = /^cfg:draft:([\w-]{12})$/.exec(value);
  if (draft) return { action: "draft", id: draft[1] };
  const match =
    /^cfg:(modal|prompts:edit|prompts:remove):(\w+):(guild|channel:\d{1,20}|user)(?::(\d{1,20}))?(?::(\d{1,20}))?$/.exec(
      value,
    );
  if (!match) return undefined;
  const [, action, name, rawTarget, argument, last] = match;
  if (last !== undefined && (action !== "prompts:remove" || rawTarget !== "user")) return undefined;
  const [scope, id] = rawTarget.split(":");
  const target: ScopedSettingsTarget =
    scope === "channel"
      ? { scope, channelId: id }
      : scope === "user"
        ? { scope, userId: action === "modal" ? actorId : argument }
        : { scope: "guild" };
  if (action === "modal") {
    const version = Number(argument);
    if (!isSettingForm(name) || !Number.isSafeInteger(version)) return undefined;
    return { action: "submit", form: name, target, version };
  }
  if (action === "prompts:edit") {
    if ((scope === "user") !== (argument !== undefined)) return undefined;
    return isSettingForm(name) ? { action: "edit", form: name, target } : undefined;
  }
  const version = Number(scope === "user" ? last : argument);
  if (!Number.isSafeInteger(version)) return undefined;
  if (!Object.hasOwn(SETTING_LABELS, name) || (name === "model" && scope === "guild"))
    return undefined;
  return { action: "remove", item: name as SettingItem, target, version };
}

export function scopedEditId(form: EditableSettingForm, target: ScopedSettingsTarget): string {
  return `cfg:prompts:edit:${form}:${targetId(target)}`;
}

export function buildSettingsModal(
  form: EditableSettingForm,
  target: ScopedSettingsTarget,
  version: number,
  value: string | null,
  draft?: ParameterFormValues,
): ModalBuilder {
  const scope = target.scope === "user" ? "user" : targetId(target);
  if (form === "systemPrompt") {
    const label = SETTING_LABELS.systemPrompt;
    const input = new TextInputBuilder()
      .setCustomId("value")
      .setStyle(TextInputStyle.Paragraph)
      .setMaxLength(2000)
      .setRequired(false);
    if (value) input.setValue(value);
    return new ModalBuilder()
      .setCustomId(`cfg:modal:systemPrompt:${scope}:${version}`)
      .setTitle(`${label}を編集`)
      .addLabelComponents(new LabelBuilder().setLabel(label).setTextInputComponent(input));
  }

  const parsed = value ? parseLlmParameters(value) : null;
  const stored: LlmParameters = parsed && "value" in parsed ? parsed.value : {};
  const modal = new ModalBuilder()
    .setCustomId(`cfg:modal:${form}:${scope}:${version}`)
    .setTitle(`${PARAMETER_FORM_LABELS[form]}を編集`);
  for (const field of parameterFields(form)) {
    const label = new LabelBuilder().setLabel(field.key).setDescription(field.description);
    if (field.kind === "enum") {
      const raw = draft ? draft[field.key] : stored[field.key];
      const selected = typeof raw === "string" && field.options.includes(raw) ? raw : "unset";
      const select = new StringSelectMenuBuilder()
        .setCustomId(field.key)
        .setRequired(false)
        .addOptions(
          { label: "上書きしない", value: "unset", default: selected === "unset" },
          ...field.options.map((option) => ({
            label: option,
            value: option,
            default: option === selected,
          })),
        );
      modal.addLabelComponents(label.setStringSelectMenuComponent(select));
      continue;
    }
    const prefill = draft
      ? (draft[field.key] ?? "")
      : stored[field.key] !== undefined
        ? String(stored[field.key])
        : "";
    const input = new TextInputBuilder()
      .setCustomId(field.key)
      .setStyle(TextInputStyle.Short)
      .setRequired(false);
    if (prefill) input.setValue(prefill);
    modal.addLabelComponents(label.setTextInputComponent(input));
  }
  return modal;
}

const CHANGE_HINTS: Partial<Record<SettingItem, string>> = {
  model: "\n-# 変更するには `/model` を使います。",
  imageModel: "\n-# 変更するには `/model kind:画像生成` を使います。",
};

function settingsPreview(value: string | null): string {
  if (value === null) return "未設定";
  const head = Array.from(value).slice(0, 140).join("");
  return (
    escapeMarkdown(head.replace(/\s+/g, " ").trim() || "（空白）") +
    (head.length < value.length ? "…" : "")
  );
}

function savedSettingText(item: SettingItem, saved: string | null): string {
  if (saved === null) return "未設定";
  if (item === "llmParams") {
    const parsed = parseLlmParameters(saved);
    if ("error" in parsed) return `\`${saved}\``;
    return formatParameterValues(parsed.value) || "未設定";
  }
  return item === "systemPrompt" ? settingsPreview(saved) : `\`${saved}\``;
}

function addScopedSettings(container: ContainerBuilder, view?: ScopedSettingsView): void {
  const scope = view?.target.scope ?? "channel";
  if (scope !== "user") {
    container.addActionRowComponents(
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId("cfg:prompts:scope")
          .setPlaceholder("設定する範囲を選択")
          .addOptions(
            { label: "サーバー", value: "guild", default: scope === "guild" },
            { label: "チャンネル", value: "channel", default: scope === "channel" },
          ),
      ),
    );
    if (scope === "channel") {
      const selected = view?.target.scope === "channel" ? [view.target.channelId] : [];
      container.addActionRowComponents(
        new ActionRowBuilder<ChannelSelectMenuBuilder>().addComponents(
          new ChannelSelectMenuBuilder()
            .setCustomId("cfg:prompts:channel")
            .setPlaceholder("対象のチャンネルを選択")
            .setChannelTypes(
              ChannelType.GuildText,
              ChannelType.GuildAnnouncement,
              ChannelType.GuildForum,
              ChannelType.GuildMedia,
              ChannelType.PublicThread,
              ChannelType.PrivateThread,
              ChannelType.AnnouncementThread,
            )
            .setDefaultChannels(selected)
            .setMinValues(1)
            .setMaxValues(1),
        ),
      );
    }
  }
  if (!view) return;
  const { target, stored, resolved, payerNote, supportedParameters, defaultImageModel } = view;
  if (target.scope === "channel") {
    container.addTextDisplayComponents((text) => text.setContent(`対象 <#${target.channelId}>`));
  }
  if (payerNote) container.addTextDisplayComponents((text) => text.setContent(`-# ${payerNote}`));
  const params = Object.entries(resolved.llmParams).map(([name, { value, source }]) => {
    const unavailable =
      source !== "model_default" &&
      supportedParameters &&
      !supportsLlmParameter(name as keyof ResolvedLlmParameters, supportedParameters);
    return `\`${name}\` ${value}（${SOURCE_LABELS[source]}${unavailable ? "、モデル非対応" : ""}）`;
  });
  const effective = {
    model:
      resolved.modelError ??
      `\`${resolved.model.value}\`（${SOURCE_LABELS[resolved.model.source]}）`,
    imageModel: resolved.imageModel
      ? `\`${resolved.imageModel.value}\`（${SOURCE_LABELS[resolved.imageModel.source]}）`
      : `\`${defaultImageModel}\`（Bot の既定）`,
    llmParams: params.length ? params.join("\n") : "未設定",
    systemPrompt: resolved.systemPrompt
      ? `${settingsPreview(resolved.systemPrompt.value)}（${SOURCE_LABELS[resolved.systemPrompt.source]}）`
      : "未設定",
  };
  for (const item of ["model", "imageModel", "llmParams", "systemPrompt"] as const) {
    if (item === "imageModel" && !defaultImageModel) continue;
    const saved = stored[item];
    const savedText = savedSettingText(item, saved);
    container.addTextDisplayComponents((text) =>
      text.setContent(
        `### ${SETTING_LABELS[item]}\n**保存値** ${savedText}\n**実効値** ${item === "llmParams" && params.length ? "\n" : ""}${effective[item]}${CHANGE_HINTS[item] ?? ""}`,
      ),
    );
    const buttons = new ActionRowBuilder<ButtonBuilder>();
    if (item === "llmParams") {
      for (const form of Object.keys(PARAMETER_FORM_LABELS) as ParameterForm[]) {
        buttons.addComponents(
          new ButtonBuilder()
            .setCustomId(scopedEditId(form, target))
            .setLabel(`${PARAMETER_FORM_LABELS[form]}を編集`)
            .setStyle(ButtonStyle.Primary),
        );
      }
    } else if (!isModelItem(item)) {
      buttons.addComponents(
        new ButtonBuilder()
          .setCustomId(scopedEditId(item, target))
          .setLabel("編集")
          .setStyle(ButtonStyle.Primary),
      );
    }
    if (item !== "model" || target.scope !== "guild") {
      buttons.addComponents(
        new ButtonBuilder()
          .setCustomId(`cfg:prompts:remove:${item}:${targetId(target)}:${stored.version}`)
          .setLabel("上書きを削除")
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(stored[item] === null),
      );
    }
    if (buttons.components.length) container.addActionRowComponents(buttons);
  }
}

export function buildPersonalSettingsPanel(
  view: ScopedSettingsView & { target: PersonalTarget },
): ReturnType<typeof buildConfigPanel> {
  const container = new ContainerBuilder().addTextDisplayComponents((text) =>
    text.setContent("## 自分の設定"),
  );
  addScopedSettings(container, view);
  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] },
  };
}

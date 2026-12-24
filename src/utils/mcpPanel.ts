import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  LabelBuilder,
  ModalBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  UserSelectMenuBuilder,
} from "discord.js";
import type { McpAccess, McpToolRecord } from "../db/repositories/mcpServer";
import type { McpToolDefinition } from "../llm/mcpClient";
import {
  isDeclaredWrite,
  MAX_MCP_SERVERS_PER_GUILD,
  MAX_MCP_USERS,
  type McpServerView,
  parseDefinition,
} from "../services/mcpService";
import { EmbedColors } from "../types/embed";
import {
  MAX_TOTAL_BYTES_PER_MESSAGE,
  MAX_TOTAL_CHARS_PER_MESSAGE,
  measureTextBudget,
  splitTextByCharsAndBytes,
  type TextBudget,
} from "./chatContainerBuilder";
import { revealInvisible } from "./visibleText";

/** Discord's limit on the options of a select menu. */
const TOOLS_PER_PAGE = 25;
/** Without the menus, which show whole names, a page holds few enough tools not to cut a name. */
const TOOLS_PER_PAGE_WITHOUT_MENUS = 10;
const MAX_NAME_CHARS = 100;
const MAX_DESCRIPTION_CHARS = 150;
/** What a long name leaves for the description of the same tool. */
const DESCRIPTION_RESERVE: TextBudget = { chars: 24, bytes: 60 };

export const MCP_MODAL_FIELDS = { name: "name", url: "url", token: "token" } as const;

const GUILD_ACTIONS = ["open", "list", "add", "register"] as const;
const SERVER_ACTIONS = [
  "view",
  "tools",
  "users",
  "definitions",
  "remove",
  "refresh",
  "delete",
  "use",
  "read",
  "self",
  "everyone",
  "people",
] as const;

/** What a control of one server's panel does, and which version and page of it the panel showed. */
export interface McpServerAction {
  action: (typeof SERVER_ACTIONS)[number];
  serverId: string;
  version: number;
  page: number;
}
export type McpAction = { action: (typeof GUILD_ACTIONS)[number] } | McpServerAction;

export function mcpCustomId(action: McpAction): string {
  return "serverId" in action
    ? `mcp:${action.action}:${action.serverId}:${action.version}:${action.page}`
    : `mcp:${action.action}`;
}

export function parseMcpCustomId(value: string): McpAction | undefined {
  const [, name, serverId, version, page] =
    /^mcp:([a-z]+)(?::([0-9a-f-]{36}):(\d{1,15}):(\d{1,3}))?$/.exec(value) ?? [];
  if (serverId === undefined) {
    const action = GUILD_ACTIONS.find((known) => known === name);
    return action && { action };
  }
  const action = SERVER_ACTIONS.find((known) => known === name);
  return action && { action, serverId, version: Number(version), page: Number(page) };
}

/**
 * Text that an MCP server chose, as inline code: Discord reads neither Markdown
 * nor a mention there. A backtick would end the code.
 */
function literal(text: string, { chars, bytes }: TextBudget): string {
  const shown = revealInvisible(text).replaceAll("`", "\\u0060");
  const { chars: length, bytes: size } = measureTextBudget(shown);
  if (length <= chars - 2 && size <= bytes - 2) return `\`${shown}\``;
  return `\`${splitTextByCharsAndBytes(shown, chars - 3, bytes - 5)[0]}…\``;
}

function subtract(budget: TextBudget, text: string): TextBudget {
  const used = measureTextBudget(text);
  return { chars: budget.chars - used.chars, bytes: budget.bytes - used.bytes };
}

function hostOf({ server }: McpServerView): string {
  // A host can hold characters that Markdown reads, such as `*` and `~`.
  return literal(new URL(server.url).host, { chars: 260, bytes: 260 });
}

function usedTools(view: McpServerView): McpToolRecord[] {
  return view.tools.filter(({ access }) => access !== "unused");
}

function describeTools(view: McpServerView): string {
  const used = usedTools(view);
  const unconfirmed = used.filter(({ access }) => access === "read").length;
  const changed = view.tools.filter((tool) => tool.changed).length;
  return [
    `**使うツール** ${used.length} 個${used.length > 0 ? `（確認なし ${unconfirmed} 個、確認あり ${used.length - unconfirmed} 個）` : ""}`,
    ...(changed > 0 ? [`**変更あり** ${changed} 個（選び直すまで使われません）`] : []),
  ].join("\n");
}

function button(
  action: McpAction,
  label: string,
  style: ButtonStyle = ButtonStyle.Secondary,
): ButtonBuilder {
  return new ButtonBuilder().setCustomId(mcpCustomId(action)).setLabel(label).setStyle(style);
}

function row(...buttons: ButtonBuilder[]): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(buttons);
}

function panel(...texts: string[]): ContainerBuilder {
  const container = new ContainerBuilder().setAccentColor(EmbedColors.BLURPLE);
  for (const content of texts)
    container.addTextDisplayComponents((text) => text.setContent(content));
  return container;
}

function serverActions(
  { server }: McpServerView,
  page = 0,
): (action: McpServerAction["action"], toPage?: number) => McpServerAction {
  return (action, toPage = page) => ({
    action,
    serverId: server.id,
    version: server.version,
    page: toPage,
  });
}

export function isMcpRegistrant({ server }: McpServerView, userId: string): boolean {
  return server.registeredBy === userId;
}

export function buildMcpList(
  views: readonly McpServerView[],
  acceptsTokens: boolean,
): ContainerBuilder {
  const container = panel(
    [
      `## MCP サーバ（${views.length} / ${MAX_MCP_SERVERS_PER_GUILD} 件）`,
      views.length > 0
        ? "登録を開くと、使うツールと使える人を確認できます。"
        : "登録はありません。",
    ].join("\n"),
  );
  for (const view of views) {
    const { server, users } = view;
    const scope = server.everyone
      ? "サーバーの全員"
      : users.length > 0
        ? `登録した人と、選んだ ${users.length} 人`
        : "登録した人だけ";
    container.addSectionComponents((section) =>
      section
        .addTextDisplayComponents((text) =>
          text.setContent(
            [
              `### ${server.name}`,
              `**接続先** ${hostOf(view)}`,
              `**登録した人** <@${server.registeredBy}>`,
              `**使える人** ${scope}`,
              describeTools(view),
            ].join("\n"),
          ),
        )
        .setButtonAccessory(button(serverActions(view)("view"), "開く")),
    );
  }
  if (views.length < MAX_MCP_SERVERS_PER_GUILD) {
    if (!acceptsTokens)
      container.addTextDisplayComponents((text) =>
        text.setContent(
          "-# この Bot は token を保存できない設定なので、token の要る MCP サーバは登録できません。",
        ),
      );
    container.addActionRowComponents(row(button({ action: "add" }, "追加", ButtonStyle.Primary)));
  }
  return container;
}

export function buildMcpRegistrationModal(acceptsTokens: boolean): ModalBuilder {
  const modal = new ModalBuilder()
    .setCustomId(mcpCustomId({ action: "register" }))
    .setTitle("MCP サーバを追加")
    .addLabelComponents(
      new LabelBuilder()
        .setLabel("名前")
        .setDescription("英小文字と数字で 16 文字まで。後から変えられません。")
        .setTextInputComponent(
          new TextInputBuilder()
            .setCustomId(MCP_MODAL_FIELDS.name)
            .setStyle(TextInputStyle.Short)
            .setMaxLength(16)
            .setRequired(true),
        ),
      new LabelBuilder()
        .setLabel("URL")
        .setDescription("URL は暗号化せずに保存します。URL に鍵を含めないでください。")
        .setTextInputComponent(
          new TextInputBuilder()
            .setCustomId(MCP_MODAL_FIELDS.url)
            .setStyle(TextInputStyle.Short)
            .setPlaceholder("https://example.com/mcp")
            .setRequired(true),
        ),
    );
  if (acceptsTokens)
    modal.addLabelComponents(
      new LabelBuilder()
        .setLabel("token（要る場合だけ）")
        .setDescription(
          "入力は Discord を通って Bot に届きます。Bot は暗号化して保存し、画面に表示しません。",
        )
        .setTextInputComponent(
          new TextInputBuilder()
            .setCustomId(MCP_MODAL_FIELDS.token)
            .setStyle(TextInputStyle.Short)
            .setRequired(false),
        ),
    );
  return modal;
}

const VISIBILITY_WARNING = "返答はチャンネルを読める全員に見えます。";
const PROVIDER_WARNING =
  "読んだ内容は、OpenRouter とモデルの事業者に渡ります。事業者によっては、保存や学習に使われることがあります。";
const PAYER_WARNING =
  "ほかの人にも使わせると、その人の返答を支払う OpenRouter アカウントの持ち主が、読んだ内容を見られることがあります。";

const RISKS = [
  "### 個人のデータを読む MCP サーバを使う前に",
  `- ${VISIBILITY_WARNING}自分だけが読めるチャンネルで使ってください。`,
  `- ${PROVIDER_WARNING}`,
  "- 管理者を信頼できるサーバーでだけ登録してください。ほかの管理者は、システムプロンプトを変えたり、別の MCP サーバを登録したりして、読んだ内容を引き出せます。",
  "- `/account` で自分の OpenRouter アカウントを接続してください。返答を支払うアカウントの持ち主は、読んだ内容を見られることがあります。",
  `- ${PAYER_WARNING}`,
  "### データを保存しない設定（ZDR）が効く範囲",
  "- OpenRouter の ZDR で決まるのは、どのモデルの事業者を使うかだけです。",
  "- MCP サーバに渡した内容には、ZDR は効きません。保存するかどうかは、MCP サーバの運営者が決めます。",
].join("\n");

function describeUsers({ server, users }: McpServerView): string {
  if (server.everyone) return "サーバーの全員";
  const registrant = `<@${server.registeredBy}>`;
  return users.length > 0
    ? `${[registrant, ...users.map((id) => `<@${id}>`)].join(" ")}`
    : `${registrant} だけ`;
}

/** Only the registrant gets the controls that change the registration. */
export function buildMcpDetail(
  view: McpServerView,
  userId: string,
  note?: string,
): ContainerBuilder {
  const { server } = view;
  const to = serverActions(view);
  const container = panel(
    ...(note ? [note] : []),
    [
      `## ${server.name}`,
      `**接続先** ${hostOf(view)}`,
      `**登録した人** <@${server.registeredBy}>`,
      `**使える人** ${describeUsers(view)}`,
      describeTools(view),
    ].join("\n"),
    RISKS,
  );
  if (isMcpRegistrant(view, userId))
    return container
      .addActionRowComponents(
        row(
          button(to("tools"), "使うツールを選ぶ", ButtonStyle.Primary),
          button(to("users"), "使える人を選ぶ", ButtonStyle.Primary),
          button(to("refresh"), "ツールを更新"),
          button(to("definitions"), "定義の全文"),
        ),
      )
      .addActionRowComponents(
        row(
          button(to("remove"), "削除", ButtonStyle.Danger),
          button({ action: "list" }, "一覧へ戻る"),
        ),
      );
  return container
    .addTextDisplayComponents((text) =>
      text.setContent("-# 使うツールと使える人を変えられるのは、登録した人だけです。"),
    )
    .addActionRowComponents(
      row(
        button(to("tools"), "使うツールを見る"),
        button(to("remove"), "削除", ButtonStyle.Danger),
        button({ action: "list" }, "一覧へ戻る"),
      ),
    );
}

/** What each menu of a page of the tool list offers, for drawing the page and for reading a choice made on it. */
export function mcpToolPage(
  tools: readonly McpToolRecord[],
  requested: number,
  perPage = TOOLS_PER_PAGE,
): { page: number; pages: number; tools: McpToolRecord[]; readable: McpToolRecord[] } {
  const pages = Math.max(1, Math.ceil(tools.length / perPage));
  const page = Math.min(requested, pages - 1);
  const shown = tools.slice(page * perPage, (page + 1) * perPage);
  return {
    page,
    pages,
    tools: shown,
    readable: shown.filter(
      ({ access, definition }) =>
        access !== "unused" && !isDeclaredWrite(parseDefinition(definition)),
    ),
  };
}

/**
 * The label and the value of a tool in a menu. `McpService` accepts only tools
 * that stay unique like this, and a value without outer spaces comes back as sent.
 */
export function mcpToolOption(tool: McpToolRecord): string {
  return revealInvisible(tool.name).trim().replace(/ +/g, " ");
}

const ACCESS_LABELS: Record<McpAccess, string> = {
  unused: "使わない",
  read: "確認なしで使う",
  write: "確認してから使う",
};

function describeHints({ annotations }: McpToolDefinition): string {
  const hints = [
    ...(annotations?.readOnlyHint === undefined
      ? []
      : [annotations.readOnlyHint ? "読み取りだけ" : "書き込みあり"]),
    ...(annotations?.destructiveHint === undefined
      ? []
      : [annotations.destructiveHint ? "破壊的な変更あり" : "破壊的な変更なし"]),
  ];
  return hints.length > 0 ? `注釈: ${hints.join("、")}` : "注釈なし";
}

function toolLine(tool: McpToolRecord, share: TextBudget): string {
  const definition = parseDefinition(tool.definition);
  const state = `・${ACCESS_LABELS[tool.access]}${tool.changed ? "・**変更あり**" : ""}・${describeHints(definition)}\n-# `;
  const rest = subtract(share, state);
  const name = literal(tool.name, {
    chars: Math.min(MAX_NAME_CHARS + 2, rest.chars - DESCRIPTION_RESERVE.chars),
    bytes: rest.bytes - DESCRIPTION_RESERVE.bytes,
  });
  const left = subtract(rest, name);
  const head = definition.description
    ?.replace(/[ \t\r\n]+/g, " ")
    .trim()
    .slice(0, MAX_DESCRIPTION_CHARS * 2)
    .replaceAll("`", "'");
  const description = head
    ? literal(head, { ...left, chars: Math.min(MAX_DESCRIPTION_CHARS, left.chars) })
    : "説明なし";
  return `${name}${state}${description}`;
}

function toolMenu(
  action: McpServerAction,
  placeholder: string,
  tools: readonly McpToolRecord[],
  isChosen: (tool: McpToolRecord) => boolean,
): ActionRowBuilder<StringSelectMenuBuilder> {
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId(mcpCustomId(action))
      .setPlaceholder(placeholder)
      .setMinValues(0)
      .setMaxValues(tools.length)
      .addOptions(
        tools.map((tool) => ({
          label: mcpToolOption(tool),
          value: mcpToolOption(tool),
          default: isChosen(tool),
        })),
      ),
  );
}

/** Others see only the tools in use, which is what they may check before removing the server. */
export function buildMcpTools(
  view: McpServerView,
  userId: string,
  requestedPage: number,
): ContainerBuilder {
  const editable = isMcpRegistrant(view, userId);
  const { page, pages, tools, readable } = mcpToolPage(
    editable ? view.tools : usedTools(view),
    requestedPage,
    editable ? TOOLS_PER_PAGE : TOOLS_PER_PAGE_WITHOUT_MENUS,
  );
  const to = serverActions(view, page);
  const heading = [
    `## ${view.server.name} のツール`,
    describeTools(view),
    "-# 注釈は MCP サーバの自己申告で、正しいとは限りません。",
    ...(editable
      ? [
          "-# 説明に紛れた指示にモデルが従うことがあります。選ぶ前に「定義の全文」で確認してください。",
        ]
      : []),
  ].join("\n");
  const useHeading =
    "### 使うツール\n新しく選んだツールは、実行の前に、頼んだ人に確認のカードを出します。";
  const readHeading =
    "### 確認なしで使う、読み取りだけのツール\n書き込みをしないと確認したツールだけを選んでください。";
  const fixed = [heading, ...(editable ? [useHeading, readHeading] : [])].reduce(subtract, {
    chars: MAX_TOTAL_CHARS_PER_MESSAGE,
    bytes: MAX_TOTAL_BYTES_PER_MESSAGE,
  });
  const share: TextBudget = {
    chars: Math.floor(fixed.chars / tools.length) - 1,
    bytes: Math.floor(fixed.bytes / tools.length) - 1,
  };
  const container = panel(
    heading,
    tools.length > 0
      ? tools.map((tool) => toolLine(tool, share)).join("\n")
      : editable
        ? "この MCP サーバに使えるツールはありません。"
        : "使うツールは選ばれていません。",
  );
  if (editable && tools.length > 0) {
    container
      .addTextDisplayComponents((text) => text.setContent(useHeading))
      .addActionRowComponents(
        toolMenu(to("use"), "使うツールを選択", tools, ({ access }) => access !== "unused"),
      );
    if (readable.length > 0)
      container
        .addTextDisplayComponents((text) => text.setContent(readHeading))
        .addActionRowComponents(
          toolMenu(
            to("read"),
            "確認なしで使うツールを選択",
            readable,
            ({ access }) => access === "read",
          ),
        );
  }
  return container.addActionRowComponents(
    row(
      ...(pages > 1
        ? [
            button(to("tools", Math.max(0, page - 1)), "前へ").setDisabled(page === 0),
            button(to("tools", page + 1), `次へ (${page + 1}/${pages})`).setDisabled(
              page === pages - 1,
            ),
          ]
        : []),
      ...(editable ? [button(to("definitions"), "定義の全文")] : []),
      button(to("view"), "戻る"),
    ),
  );
}

export function buildMcpUsers(view: McpServerView): ContainerBuilder {
  const { server, users } = view;
  const to = serverActions(view);
  return panel(
    [
      `## ${server.name} を使える人`,
      `**今の設定** ${describeUsers(view)}`,
      `- ${VISIBILITY_WARNING}`,
      `- ${PROVIDER_WARNING}`,
      `- ${PAYER_WARNING}`,
    ].join("\n"),
  )
    .addActionRowComponents(
      row(
        button(to("self"), "自分だけ").setDisabled(!server.everyone && users.length === 0),
        button(to("everyone"), "サーバーの全員").setDisabled(server.everyone),
      ),
    )
    .addTextDisplayComponents((text) =>
      text.setContent(
        `**選んだ人** ${MAX_MCP_USERS} 人まで選べます。自分は、選ばなくても使えます。Bot は選べません。`,
      ),
    )
    .addActionRowComponents(
      new ActionRowBuilder<UserSelectMenuBuilder>().addComponents(
        new UserSelectMenuBuilder()
          .setCustomId(mcpCustomId(to("people")))
          .setPlaceholder("使える人を選択")
          .setDefaultUsers(users)
          .setMinValues(0)
          .setMaxValues(MAX_MCP_USERS),
      ),
    )
    .addActionRowComponents(row(button(to("view"), "戻る")));
}

export function buildMcpRemoval(view: McpServerView): ContainerBuilder {
  const to = serverActions(view);
  return panel(
    [
      `## ${view.server.name} を削除しますか`,
      `**接続先** ${hostOf(view)}`,
      "登録、使える人、使うツールの選択、保存した token を消します。元に戻せません。",
      "MCP サーバの側では token が有効なままなので、不要なら MCP サーバの側でも無効にしてください。",
    ].join("\n"),
  ).addActionRowComponents(
    row(button(to("delete"), "削除する", ButtonStyle.Danger), button(to("view"), "やめる")),
  );
}

/**
 * The stored definitions as a JSON file, with one field of a tool on a line.
 * Indenting would let a definition nested thousands deep grow to gigabytes.
 * Characters that a viewer would not show are written as JSON escapes, which
 * keeps the file valid.
 */
export function formatMcpDefinitions({ tools }: McpServerView): string {
  const objects = tools.map(({ definition }) => {
    const fields = Object.entries(parseDefinition(definition)).map(
      ([key, value]) => `${JSON.stringify(key)}: ${JSON.stringify(value)}`,
    );
    return `{\n${fields.join(",\n")}\n}`;
  });
  return `[${objects.join(",\n")}]`.replace(/[^\n -~]/gu, (character) =>
    revealInvisible(character) === character
      ? character
      : Array.from(
          { length: character.length },
          (_, index) => `\\u${character.charCodeAt(index).toString(16).padStart(4, "0")}`,
        ).join(""),
  );
}

import {
  ActionRowBuilder,
  type APICheckboxGroupOption,
  ButtonBuilder,
  ButtonStyle,
  CheckboxGroupBuilder,
  ContainerBuilder,
  LabelBuilder,
  MentionableSelectMenuBuilder,
  ModalBuilder,
  RadioGroupBuilder,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import type { McpAccess, McpToolRecord } from "../db/repositories/mcpServer";
import type { McpToolDefinition } from "../llm/mcpClient";
import {
  MAX_MCP_SERVERS_PER_GUILD,
  MAX_MCP_USERS,
  type McpPolicy,
  type McpServerView,
  type McpSignInView,
  parseDefinition,
  summarizeMcpTool,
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

/** Discord's limit on the checkboxes of a group. */
const TOOLS_PER_GROUP = 10;
/** Discord's limit on the inputs of a modal. */
const GROUPS_PER_MODAL = 5;
const MAX_NAME_CHARS = 100;
/** A name of nothing but characters that are written out, as `\\u0060`, in its code span. */
const WHOLE_NAME: TextBudget = { chars: MAX_NAME_CHARS * 6 + 2, bytes: MAX_NAME_CHARS * 6 + 2 };
/** Discord's limit on the label of an input. */
const MAX_LABEL_CHARS = 45;
/** Discord's limit on the description of a select option. */
const MAX_OPTION_DESCRIPTION_CHARS = 100;
/** Discord's limit on the URL of a link button. */
const MAX_BUTTON_URL_CHARS = 512;

export const MCP_MODAL_FIELDS = {
  name: "name",
  url: "url",
  token: "token",
  readPolicy: "read",
  writePolicy: "write",
  address: "address",
} as const;

const GUILD_ACTIONS = ["open", "list", "add", "register"] as const;
const SERVER_ACTIONS = [
  "view",
  "read",
  "write",
  "unknown",
  "trust-read",
  "trust-write",
  "trust-unknown",
  "policy",
  "save-policy",
  "save-read",
  "save-write",
  "save-unknown",
  "save-trust-read",
  "save-trust-write",
  "save-trust-unknown",
  "users",
  "definitions",
  "remove",
  "refresh",
  "delete",
  "self",
  "everyone",
  "people",
  "signin",
] as const;
const SIGN_IN_ACTIONS = ["paste", "answer"] as const;

/** What a control of one server's panel does, and which version and page of it the panel showed. */
export interface McpServerAction {
  action: (typeof SERVER_ACTIONS)[number];
  serverId: string;
  version: number;
  page: number;
}
/** What a control of a sign-in does that waits for the user. */
export interface McpSignInAction {
  action: (typeof SIGN_IN_ACTIONS)[number];
  signInId: string;
}
export type McpAction =
  { action: (typeof GUILD_ACTIONS)[number] } | McpServerAction | McpSignInAction;

export function mcpCustomId(action: McpAction): string {
  if ("signInId" in action) return `mcp:${action.action}:${action.signInId}`;
  return "serverId" in action
    ? `mcp:${action.action}:${action.serverId}:${action.version}:${action.page}`
    : `mcp:${action.action}`;
}

export function parseMcpCustomId(value: string): McpAction | undefined {
  const [, name, id, version, page] =
    /^mcp:([a-z-]+)(?::([0-9a-f-]{36})(?::(\d{1,15}):(\d{1,3}))?)?$/.exec(value) ?? [];
  if (id === undefined) {
    const action = GUILD_ACTIONS.find((known) => known === name);
    return action && { action };
  }
  if (version === undefined) {
    const action = SIGN_IN_ACTIONS.find((known) => known === name);
    return action && { action, signInId: id };
  }
  const action = SERVER_ACTIONS.find((known) => known === name);
  return action && { action, serverId: id, version: Number(version), page: Number(page) };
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

/** A host can hold characters that Markdown reads, such as `*` and `~`. */
function showHost(host: string): string {
  return literal(host, { chars: 260, bytes: 260 });
}

function hostOf({ server }: McpServerView): string {
  return showHost(new URL(server.url).host);
}

const SIGNED_OUT = "**サインインが切れています。** サインインし直すまで、ツールは使われません。";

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

export interface McpListView {
  servers: readonly McpServerView[];
  acceptsTokens: boolean;
}

/** Adds the registrations to the page of `/config`. */
export function addMcpList(
  container: ContainerBuilder,
  { servers, acceptsTokens }: McpListView,
): void {
  container.addTextDisplayComponents((text) =>
    text.setContent(
      [
        "外のサービスの MCP サーバを登録すると、Bot がそのサービスのツールを使って答えられるようになります。",
        `**登録** ${servers.length} / ${MAX_MCP_SERVERS_PER_GUILD} 件`,
      ].join("\n"),
    ),
  );
  for (const view of servers) {
    const { server, users, roles } = view;
    const chosen = [
      ...(users.length > 0 ? [` ${users.length} 人`] : []),
      ...(roles.length > 0 ? [`ロール ${roles.length} 個`] : []),
    ];
    const scope = server.everyone
      ? "サーバーの全員"
      : chosen.length > 0
        ? `登録した人と、選んだ${chosen.join("、")}`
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
              ...(view.signedOut ? [SIGNED_OUT] : []),
            ].join("\n"),
          ),
        )
        .setButtonAccessory(button(serverActions(view)("view"), "開く")),
    );
  }
  if (servers.length < MAX_MCP_SERVERS_PER_GUILD) {
    if (!acceptsTokens)
      container.addTextDisplayComponents((text) =>
        text.setContent(
          "-# この Bot は token を保存できない設定なので、token の要る MCP サーバは登録できません。",
        ),
      );
    container.addActionRowComponents(row(button({ action: "add" }, "追加", ButtonStyle.Primary)));
  }
}

/** `chosen` holds what is selected when the modal opens. */
function policyFields(
  chosen: { read?: McpAccess; write?: McpAccess },
  required: boolean,
): LabelBuilder[] {
  const field = (
    name: string,
    label: string,
    description: string,
    choices: readonly McpAccess[],
    selected?: McpAccess,
  ): LabelBuilder =>
    new LabelBuilder()
      .setLabel(label)
      .setDescription(`${description}${required ? "" : "選ばなければ、今のまま変えません。"}`)
      .setRadioGroupComponent(
        new RadioGroupBuilder()
          .setCustomId(name)
          .setRequired(required)
          .addOptions(
            choices.map((access) => ({
              label: ACCESS_LABELS[access],
              value: access,
              default: access === selected,
            })),
          ),
      );
  return [
    field(
      MCP_MODAL_FIELDS.readPolicy,
      "読み取りだけのツール",
      "読み取りだけかどうかは、MCP サーバの自己申告です。",
      ["read", "write", "unused"],
      chosen.read,
    ),
    field(
      MCP_MODAL_FIELDS.writePolicy,
      "そのほかのツール",
      "書き込みをするツールと、読み取りだけだと申告していないツールです。",
      ["write", "unused"],
      chosen.write,
    ),
  ];
}

/** Null when a value is not one that the modal offers. What was left open is missing. */
export function readMcpPolicy(
  choiceOf: (field: string) => string | null,
): Partial<McpPolicy> | null {
  const given = {
    read: choiceOf(MCP_MODAL_FIELDS.readPolicy),
    write: choiceOf(MCP_MODAL_FIELDS.writePolicy),
  };
  const read = (["read", "write", "unused"] as const).find((access) => access === given.read);
  const write = (["write", "unused"] as const).find((access) => access === given.write);
  if ((given.read && !read) || (given.write && !write)) return null;
  return { ...(read && { read }), ...(write && { write }) };
}

/** Selects what all tools of a kind have now, and nothing when they differ. */
export function buildMcpPolicyModal(view: McpServerView): ModalBuilder {
  const common = (isRead: boolean): McpAccess | undefined => {
    const found = new Set(
      view.tools
        .filter(({ definition }) => (kindOf(parseDefinition(definition)) === "read") === isRead)
        .map(({ access }) => access),
    );
    return found.size === 1 ? [...found][0] : undefined;
  };
  return new ModalBuilder()
    .setCustomId(mcpCustomId(serverActions(view)("save-policy")))
    .setTitle(`${view.server.name} · すべてのツールをまとめて設定`)
    .addLabelComponents(policyFields({ read: common(true), write: common(false) }, false));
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
          "空のまま送ると、認証が要る場合はサインインに進みます。入力は Discord を通って Bot に届きます。Bot は暗号化して保存します。",
        )
        .setTextInputComponent(
          new TextInputBuilder()
            .setCustomId(MCP_MODAL_FIELDS.token)
            .setStyle(TextInputStyle.Short)
            .setRequired(false),
        ),
    );
  return modal.addLabelComponents(policyFields({ read: "read", write: "write" }, true));
}

/** The link itself is all that is needed to have another account registered, so only the presser sees it. */
export function buildMcpSignIn(signIn: McpSignInView, note?: string): ContainerBuilder {
  const { current, url } = signIn;
  const fitsButton = url.length <= MAX_BUTTON_URL_CHARS;
  const container = panel(
    ...(note ? [note] : []),
    [
      `## ${signIn.name} へのサインイン`,
      `**接続先** ${showHost(signIn.serverHost)}`,
      `**サインインするページ** ${showHost(signIn.signInHost)}`,
    ].join("\n"),
    ...(current
      ? [
          [
            `**使える人** ${describeUsers(current)}`,
            describeTools(current),
            "サインインしたアカウントは、すぐに、使える人の全員に使われます。アカウントやワークスペースを変える場合は、先に使える人を確認してください。",
          ].join("\n"),
        ]
      : []),
    [
      fitsButton
        ? "1. 「サインインのページを開く」を押し、ブラウザで承認します。"
        : `1. [サインインのページを開く](${url})を押し、ブラウザで承認します。`,
      "2. 承認すると「接続できません」のようなページになりますが、失敗ではありません。そのページのアドレスを、すべてコピーします。",
      "3. 「アドレスを貼り付ける」を押し、コピーしたアドレスを貼り付けます。",
      `-# <t:${Math.floor(signIn.expiresAt / 1000)}:R> に期限が切れます。リンクをほかの人に渡さず、自分で承認したページのアドレスだけを貼り付けてください。`,
    ].join("\n"),
  );
  return container.addActionRowComponents(
    row(
      ...(fitsButton
        ? [
            new ButtonBuilder()
              .setStyle(ButtonStyle.Link)
              .setURL(url)
              .setLabel("サインインのページを開く"),
          ]
        : []),
      button({ action: "paste", signInId: signIn.id }, "アドレスを貼り付ける", ButtonStyle.Primary),
      button({ action: "list" }, "一覧へ戻る"),
    ),
  );
}

export function buildMcpAddressModal(signInId: string): ModalBuilder {
  return new ModalBuilder()
    .setCustomId(mcpCustomId({ action: "answer", signInId }))
    .setTitle("アドレスを貼り付ける")
    .addLabelComponents(
      new LabelBuilder()
        .setLabel("承認した後のページのアドレス")
        .setDescription("http://127.0.0.1 で始まるアドレスを、最後まで貼り付けてください。")
        .setTextInputComponent(
          new TextInputBuilder()
            .setCustomId(MCP_MODAL_FIELDS.address)
            .setStyle(TextInputStyle.Paragraph)
            .setRequired(true),
        ),
    );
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

function describeUsers({ server, users, roles }: McpServerView): string {
  if (server.everyone) return "サーバーの全員";
  const registrant = `<@${server.registeredBy}>`;
  const chosen = [...users.map((id) => `<@${id}>`), ...roles.map((id) => `<@&${id}>`)];
  return chosen.length > 0 ? [registrant, ...chosen].join(" ") : `${registrant} だけ`;
}

/** What the longest note of `mcpPanelHandler.ts` takes. */
const NOTE_SPACE: TextBudget = { chars: 200, bytes: 600 };
const REGISTRANT_ONLY = "-# 使うツールと使える人を変えられるのは、登録した人だけです。";

/** Only the registrant gets the controls that change the registration. */
export function buildMcpDetail(
  view: McpServerView,
  userId: string,
  { note, page: requested = 0 }: { note?: string; page?: number } = {},
): ContainerBuilder {
  const { server } = view;
  const to = serverActions(view);
  const head = [
    `## ${server.name}`,
    `**接続先** ${hostOf(view)}`,
    `**登録した人** <@${server.registeredBy}>`,
    `**使える人** ${describeUsers(view)}`,
    describeTools(view),
    ...(view.signedOut ? [SIGNED_OUT] : []),
  ].join("\n");
  // The pages after the first come without the note, and have to begin where it ended.
  const noted = measureTextBudget(note ?? "");
  const budget = [head, RISKS, REGISTRANT_ONLY].reduce(subtract, {
    chars: MAX_TOTAL_CHARS_PER_MESSAGE - Math.max(noted.chars, NOTE_SPACE.chars),
    bytes: MAX_TOTAL_BYTES_PER_MESSAGE - Math.max(noted.bytes, NOTE_SPACE.bytes),
  });
  const pages = listPages(view, budget);
  const page = Math.max(0, Math.min(requested, pages.length - 1));
  const container = panel(
    ...(note ? [note] : []),
    head,
    ...(pages[page] ? [pages[page]] : []),
    RISKS,
  );
  if (pages.length > 1)
    container.addActionRowComponents(
      row(
        button(to("view", Math.max(0, page - 1)), "前のツール").setDisabled(page === 0),
        button(to("view", page + 1), `次のツール (${page + 1}/${pages.length})`).setDisabled(
          page === pages.length - 1,
        ),
      ),
    );
  if (!isMcpRegistrant(view, userId))
    return container
      .addTextDisplayComponents((text) => text.setContent(REGISTRANT_ONLY))
      .addActionRowComponents(
        row(
          button(to("remove"), "削除", ButtonStyle.Danger),
          button({ action: "list" }, "一覧へ戻る"),
        ),
      );
  const openers = (choices: readonly McpToolChoice[]): ActionRowBuilder<ButtonBuilder>[] => {
    const buttons = choices.flatMap((choice) => {
      const modals = Math.ceil(groupsOf(view.tools, choice).length / GROUPS_PER_MODAL);
      return Array.from({ length: modals }, (_, index) =>
        button(
          to(choice, index),
          `${CHOICES[choice].opener}${modals > 1 ? ` (${index + 1}/${modals})` : ""}`,
        ),
      );
    });
    return chunk(buttons, 5).map((part) => row(...part));
  };
  return container
    .addActionRowComponents(
      row(
        ...(view.tools.length > 0
          ? [button(to("policy"), "まとめて設定", ButtonStyle.Primary)]
          : []),
        button(to("users"), "使える人を選ぶ", ButtonStyle.Primary),
      ),
      ...openers(["read", "write", "unknown"]),
      ...openers(["trust-read", "trust-write", "trust-unknown"]),
    )
    .addActionRowComponents(
      row(
        button(to("definitions"), "説明の全文"),
        button(to("refresh"), "ツールを更新"),
        ...(server.signInId !== null
          ? [
              button(
                to("signin"),
                "サインインし直す",
                view.signedOut ? ButtonStyle.Primary : ButtonStyle.Secondary,
              ),
            ]
          : []),
        button(to("remove"), "削除", ButtonStyle.Danger),
        button({ action: "list" }, "一覧へ戻る"),
      ),
    );
}

type McpToolKind = "read" | "write" | "unknown";

/** A modal chooses the used tools of one kind, or which of those need no card. */
export type McpToolChoice = McpToolKind | `trust-${McpToolKind}`;

const CHOICES: Record<McpToolChoice, { opener: string; title: string; warning?: string }> = {
  read: { opener: "使うツール: 読み取り", title: "読み取りだけのツール" },
  write: { opener: "使うツール: 書き込み", title: "書き込みもするツール" },
  unknown: { opener: "使うツール: ほか", title: "読み取りだけか分からないツール" },
  "trust-read": {
    opener: "確認なし: 読み取り",
    title: "確認なしで使う読み取り",
    warning: "選ばないツールは、実行の前に、頼んだ人に確認のカードを出します。",
  },
  "trust-write": {
    opener: "確認なし: 書き込み",
    title: "確認なしで使う書き込み",
    warning:
      "選ぶと、カードを出さずに書き込みます。読んだ文章に紛れた指示に従うことや、「再生成」でもう一度書き込むことがあります。",
  },
  "trust-unknown": {
    opener: "確認なし: ほか",
    title: "確認なしで使うツール",
    warning: "書き込みをしないと確認したツールだけを選んでください。",
  },
};

export function isTrust(choice: McpToolChoice): boolean {
  return choice.startsWith("trust-");
}

function kindOf({ annotations }: McpToolDefinition): McpToolKind {
  if (annotations?.readOnlyHint === undefined) return "unknown";
  return annotations.readOnlyHint ? "read" : "write";
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, index) =>
    items.slice(index * size, (index + 1) * size),
  );
}

/** The words of a name such as `notion-get-users`, `list_pages`, or `getPage`. */
function wordsOf(tool: McpToolRecord): string[] {
  return mcpToolOption(tool)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[\s._/:-]+/)
    .filter((word) => word !== "");
}

interface McpToolGroup {
  label: string;
  tools: McpToolRecord[];
}

/**
 * Splits tools into menus between two first words, so that a menu can be named
 * after the words it holds. Words that every tool of the server begins with do not count.
 */
function groupTools(
  offered: readonly McpToolRecord[],
  all: readonly McpToolRecord[],
): McpToolGroup[] {
  const names = all.map(wordsOf);
  let common = 0;
  while (
    names.length > 0 &&
    names.every((words) => words.length > common + 1 && words[common] === names[0]?.[common])
  )
    common++;
  const byWord = Map.groupBy(offered, (tool) => wordsOf(tool)[common] ?? mcpToolOption(tool));
  const menus: { words: string[]; tools: McpToolRecord[] }[] = [];
  for (const [word, tools] of byWord)
    for (const [index, part] of chunk(tools, TOOLS_PER_GROUP).entries()) {
      const last = menus.at(-1);
      if (last && last.tools.length + part.length <= TOOLS_PER_GROUP) {
        last.tools.push(...part);
        last.words.push(word);
      } else
        menus.push({
          words: [index > 0 ? `${word}（続き）` : word],
          tools: [...part],
        });
    }
  // Menus that are not full can take more modals, and so more buttons than a message holds.
  const plain = chunk(offered, TOOLS_PER_GROUP);
  if (Math.ceil(menus.length / GROUPS_PER_MODAL) > Math.ceil(plain.length / GROUPS_PER_MODAL))
    return plain.map((tools) => ({
      label: `${mcpToolOption(tools[0])} から`,
      tools,
    }));
  return menus.map(({ words, tools }) => {
    const label = words.join("、");
    return {
      label: label.length > MAX_LABEL_CHARS ? `${words[0]} から ${words.at(-1)} まで` : label,
      tools,
    };
  });
}

function groupsOf(tools: readonly McpToolRecord[], choice: McpToolChoice): McpToolGroup[] {
  const offered = tools.filter((tool) => {
    const kind = kindOf(parseDefinition(tool.definition));
    return kind === choice || (tool.access !== "unused" && `trust-${kind}` === choice);
  });
  return groupTools(offered, tools);
}

/** The tools that each menu of a modal offers now. Its field is named by its place. */
export function mcpModalGroups(
  tools: readonly McpToolRecord[],
  choice: McpToolChoice,
  page: number,
): McpToolGroup[] {
  return groupsOf(tools, choice).slice(page * GROUPS_PER_MODAL, (page + 1) * GROUPS_PER_MODAL);
}

/** Null when nothing is left to choose from. */
export function buildMcpToolModal(
  view: McpServerView,
  choice: McpToolChoice,
  page: number,
): ModalBuilder | null {
  const menus = mcpModalGroups(view.tools, choice, page);
  if (menus.length === 0) return null;
  const { title, warning } = CHOICES[choice];
  return new ModalBuilder()
    .setCustomId(mcpCustomId(serverActions(view)(`save-${choice}`, page)))
    .setTitle(`${view.server.name} · ${title}`)
    .addLabelComponents(
      menus.map(({ label, tools }, index) => {
        const field = new LabelBuilder()
          .setLabel(menus.length > 1 ? cutText(label, MAX_LABEL_CHARS) : title)
          .setCheckboxGroupComponent(
            new CheckboxGroupBuilder()
              .setCustomId(`${index}`)
              .setMinValues(0)
              .setRequired(false)
              .addOptions(
                tools.map((tool) =>
                  toolOption(
                    tool,
                    isTrust(choice) ? tool.access === "read" : tool.access !== "unused",
                  ),
                ),
              ),
          );
        if (warning && index === 0) field.setDescription(warning);
        return field;
      }),
    );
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
  write: "実行の前に確認する",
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
  return hints.length > 0 ? hints.join("、") : "注釈なし";
}

/** For text that Discord shows without reading Markdown. */
function cutText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const [head = ""] = splitTextByCharsAndBytes(text, maxChars - 1, maxChars * 4);
  return `${head.trimEnd()}…`;
}

function toolOption(tool: McpToolRecord, isChosen: boolean): APICheckboxGroupOption {
  const summary = summarizeMcpTool(parseDefinition(tool.definition));
  const text = [
    ...(tool.changed ? ["変更あり"] : []),
    ...(summary ? [revealInvisible(summary)] : []),
  ]
    .join(" · ")
    .trim();
  return {
    label: mcpToolOption(tool),
    value: mcpToolOption(tool),
    default: isChosen,
    ...(text && { description: cutText(text, MAX_OPTION_DESCRIPTION_CHARS) }),
  };
}

const LIST_GROUPS = [
  { title: ACCESS_LABELS.read, holds: ({ access }: McpToolRecord) => access === "read" },
  { title: ACCESS_LABELS.write, holds: ({ access }: McpToolRecord) => access === "write" },
  {
    title: "定義が変わったため止めている",
    holds: ({ access, changed }: McpToolRecord) => access === "unused" && changed,
  },
];

/**
 * The names on one line for each first word that several of them share, as
 * 「**get-** users、teams」, and one line for the rest.
 */
function nameLines(names: readonly string[]): string[] {
  // Only these can stand outside of inline code: nothing in them is a link or a mention.
  const isPlain = (name: string): boolean => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name);
  const headOf = (name: string): string =>
    (isPlain(name) && /^(?:[A-Z]?[a-z0-9]+|[A-Z0-9]+)[._-]*/.exec(name)?.[0]) || name;
  const escapeName = (text: string): string => text.replaceAll("_", "\\_");
  const lines: string[] = [];
  const rest: string[] = [];
  for (const [head, group] of Map.groupBy(names, headOf)) {
    const tails = group.map((name) => name.slice(head.length));
    if (tails.length > 1 && !tails.includes(""))
      lines.push(`- **${escapeName(head)}** ${tails.map(escapeName).join("、")}`);
    else
      rest.push(
        ...group.map((name) => (isPlain(name) ? escapeName(name) : literal(name, WHOLE_NAME))),
      );
  }
  return rest.length > 0 ? [...lines, `- ${rest.join("、")}`] : lines;
}

/** The tools by what happens when the model calls them, over as many pages as they need. */
function listPages({ server, tools }: McpServerView, budget: TextBudget): string[] {
  // The heading of the panel already says the name of the server.
  const prefix = new RegExp(`^${server.name}[._-]+(?=[A-Za-z0-9])`, "i");
  const names = new Set(tools.map(({ name }) => name));
  const byShortName = Map.groupBy(tools, ({ name }) => name.replace(prefix, ""));
  const shorten = (name: string): string => {
    const short = name.replace(prefix, "");
    return !names.has(short) && byShortName.get(short)?.length === 1 ? short : name;
  };
  const entries = LIST_GROUPS.flatMap(({ title, holds }) =>
    tools.filter(holds).map(({ name }) => ({
      title,
      name: shorten(name),
    })),
  );
  const render = (part: typeof entries): string =>
    [...Map.groupBy(part, ({ title }) => title)]
      .flatMap(([title, group]) => [`### ${title}`, ...nameLines(group.map(({ name }) => name))])
      .join("\n");
  const pages: string[] = [];
  let start = 0;
  let text = "";
  for (let end = 1; end <= entries.length; end++) {
    const longer = render(entries.slice(start, end));
    const { chars, bytes } = subtract(budget, longer);
    if (text !== "" && (chars < 0 || bytes < 0)) {
      pages.push(text);
      start = end - 1;
      text = render(entries.slice(start, end));
    } else text = longer;
  }
  return text === "" ? pages : [...pages, text];
}

export function buildMcpUsers(view: McpServerView): ContainerBuilder {
  const { server, users, roles } = view;
  const to = serverActions(view);
  return panel(
    [
      `## ${server.name} を使える人`,
      `**今の設定** ${describeUsers(view)}`,
      ...(server.token
        ? ["- 使える人は全員、登録した人のアカウントの権限で、この MCP サーバを使います。"]
        : []),
      `- ${VISIBILITY_WARNING}`,
      `- ${PROVIDER_WARNING}`,
      `- ${PAYER_WARNING}`,
    ].join("\n"),
  )
    .addActionRowComponents(
      row(
        button(to("self"), "自分だけ").setDisabled(
          !server.everyone && users.length === 0 && roles.length === 0,
        ),
        button(to("everyone"), "サーバーの全員").setDisabled(server.everyone),
      ),
    )
    .addTextDisplayComponents((text) =>
      text.setContent(
        [
          `**選んだ人とロール** 合わせて ${MAX_MCP_USERS} 件まで選べます。自分は、選ばなくても使えます。Bot は選べません。`,
          "ロールを選ぶと、そのロールが付いている人が使えます。後から付いた人も使えます。ロールが外れると、ほかに選ばれていない人は使えなくなります。",
        ].join("\n"),
      ),
    )
    .addActionRowComponents(
      new ActionRowBuilder<MentionableSelectMenuBuilder>().addComponents(
        new MentionableSelectMenuBuilder()
          .setCustomId(mcpCustomId(to("people")))
          .setPlaceholder("使える人とロールを選択")
          .addDefaultUsers(users)
          .addDefaultRoles(roles)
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
      "MCP サーバの側では、token やサインインの許可が有効なままなので、不要なら MCP サーバの側でも無効にしてください。",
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

/** The descriptions for reading, which the JSON file shows with escaped line breaks. */
export function formatMcpDescriptions({ tools }: McpServerView): string {
  return tools
    .map((tool) => {
      const definition = parseDefinition(tool.definition);
      return [
        `■ ${revealInvisible(tool.name)}`,
        `${ACCESS_LABELS[tool.access]}${tool.changed ? "（定義が変わったため止めている）" : ""} / ${describeHints(definition)}`,
        "",
        revealInvisible((definition.description ?? "説明なし").replaceAll("\r\n", "\n").trim(), {
          keepNewlines: true,
        }),
      ].join("\n");
    })
    .join("\n\n\n");
}

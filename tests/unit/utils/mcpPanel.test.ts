import { describe, expect, test } from "bun:test";
import { ComponentType, ContainerBuilder, type ModalBuilder } from "discord.js";
import type { McpAccess, McpToolRecord } from "../../../src/db/repositories/mcpServer";
import type { McpToolDefinition } from "../../../src/llm/mcpClient";
import {
  MAX_MCP_USERS,
  type McpServerView,
  type McpSignInView,
  serializeDefinition,
} from "../../../src/services/mcpService";
import {
  addMcpList,
  buildMcpAddressModal,
  buildMcpDetail,
  buildMcpPolicyModal,
  buildMcpRegistrationModal,
  buildMcpRemoval,
  buildMcpSignIn,
  buildMcpToolModal,
  buildMcpUsers,
  formatMcpDefinitions,
  formatMcpDescriptions,
  type McpAction,
  type McpToolChoice,
  mcpCustomId,
  parseMcpCustomId,
} from "../../../src/utils/mcpPanel";

const SERVER_ID = "01234567-89ab-cdef-0123-456789abcdef";
const OWNER = "2".repeat(20);

function tool(
  name: string,
  access: McpAccess = "unused",
  extra: Partial<McpToolDefinition> = {},
  changed = false,
): McpToolRecord {
  const definition = serializeDefinition({ name, inputSchema: { type: "object" }, ...extra });
  return { name, definition, access, changed };
}

function view(
  tools: McpToolRecord[] = [],
  server: Partial<McpServerView["server"]> = {},
  users: string[] = [],
  roles: string[] = [],
): McpServerView {
  return {
    server: {
      id: SERVER_ID,
      guildId: "1",
      name: "docs",
      url: "https://docs.example/mcp",
      registeredBy: OWNER,
      everyone: false,
      token: { ciphertext: "CIPHERTEXT", iv: "IV", authTag: "TAG" },
      signInId: null,
      version: 7,
      createdAt: 0,
      ...server,
    },
    signedOut: false,
    users,
    roles,
    tools,
  };
}

function nodes(container: ContainerBuilder): Record<string, unknown>[] {
  const found: Record<string, unknown>[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (typeof value === "object" && value !== null) {
      const node = value as Record<string, unknown>;
      // Options and default values of a menu are not components.
      if (typeof node.type === "number") found.push(node);
      walk(node.components);
      walk(node.accessory);
    }
  };
  walk(container.toJSON());
  return found;
}

function textOf(container: ContainerBuilder): string {
  return nodes(container)
    .flatMap(({ content }) => (typeof content === "string" ? [content] : []))
    .join("\n");
}

function list(servers: McpServerView[], acceptsTokens = true): ContainerBuilder {
  const container = new ContainerBuilder();
  addMcpList(container, { servers, acceptsTokens });
  return container;
}

interface ModalField {
  label: string;
  description?: string;
  component: {
    custom_id: string;
    options: { label: string; value: string; description?: string; default?: boolean }[];
  };
}

function fieldsOf(modal: ModalBuilder | null): ModalField[] {
  return (modal?.toJSON().components ?? []) as unknown as ModalField[];
}

/** The offered tools of a modal by group, with a `*` before those that are checked. */
function offered(server: McpServerView, choice: McpToolChoice, page = 0): string[][] {
  return fieldsOf(buildMcpToolModal(server, choice, page)).map(({ component }) =>
    component.options.map(({ value, default: checked }) => (checked ? `*${value}` : value)),
  );
}

function menu(container: ContainerBuilder, action: string): Record<string, unknown> | undefined {
  return nodes(container).find(({ custom_id }) => String(custom_id).startsWith(`mcp:${action}:`));
}

describe("custom ids", () => {
  const largest = { serverId: SERVER_ID, version: 999_999_999_999_999, page: 999 };
  test.each<McpAction>([
    { action: "open" },
    { action: "register" },
    { action: "definitions", ...largest },
    { action: "save-trust-unknown", ...largest },
    { action: "people", serverId: SERVER_ID, version: 3, page: 0 },
  ])("%o comes back as it was, within 100 characters", (action) => {
    const id = mcpCustomId(action);
    expect(id.length).toBeLessThanOrEqual(100);
    expect(parseMcpCustomId(id)).toEqual(action);
  });

  test.each([
    "mcp:",
    "mcp:unknown",
    "mcp:delete",
    `mcp:list:${SERVER_ID}:1:0`,
    `mcp:other:${SERVER_ID}:1:0`,
    `mcp:delete:${SERVER_ID}`,
    `mcp:delete:${SERVER_ID}:-1:0`,
    `mcp:delete:${SERVER_ID}:1:0:x`,
    "cfg:open",
  ])("%s is not read", (id) => expect(parseMcpCustomId(id)).toBeUndefined());
});

describe("Discord's limits on one message", () => {
  const users = Array.from({ length: MAX_MCP_USERS }, (_, i) => `${i}`.padStart(20, "1"));
  const host = `${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(60)}.example`;
  const worst = (character: string): McpServerView =>
    view(
      Array.from({ length: 200 }, (_, i) =>
        tool(
          `${i}`.padStart(3, "0") + character.repeat(97),
          i % 4 === 3 ? "unused" : i % 2 === 0 ? "read" : "write",
          {
            description: `${character}\n`.repeat(300),
            // About 67 tools of each kind, which take two modals.
            annotations: i % 3 === 2 ? {} : { readOnlyHint: i % 3 === 0 },
          },
          i % 4 === 3,
        ),
      ),
      { name: "n".repeat(16), url: `https://${host}/mcp` },
      // The mention of a role is longer than that of a user.
      users.slice(0, 1),
      users.slice(1),
    );

  test.each([
    ["ASCII", "a"],
    ["Japanese", "あ"],
    ["Markdown", "*"],
    ["backticks", "`"],
  ])(
    "holds with 200 tools, 25 users and roles, and names of 100 characters: %s",
    (_, character) => {
      const server = worst(character);
      const detailAt = (page: number): ContainerBuilder =>
        buildMcpDetail(server, OWNER, { page, note: "note".repeat(50) });
      const pageCount = Number(/\(1\/(\d+)\)/.exec(JSON.stringify(detailAt(0).toJSON()))?.[1]);
      expect(pageCount).toBeGreaterThan(1);
      const everyPage = Array.from({ length: pageCount }, (_, page) => detailAt(page));
      const five = Array.from({ length: 5 }, (_, i) => ({
        ...server,
        server: { ...server.server, id: SERVER_ID.replace("0", `${i}`) },
      }));
      const containers = [
        ...everyPage,
        list(five),
        list(five.slice(1), false),
        buildMcpDetail(server, "other"),
        buildMcpUsers(server),
        buildMcpRemoval(server),
      ];
      for (const container of containers) {
        const found = nodes(container);
        const text = textOf(container);
        expect(found.length).toBeLessThanOrEqual(40);
        expect(text.length).toBeLessThanOrEqual(4000);
        expect(Buffer.byteLength(text)).toBeLessThanOrEqual(9000);
        const ids = found.flatMap(({ custom_id }) => (custom_id ? [custom_id] : []));
        expect(new Set(ids).size).toBe(ids.length);
      }
      // Each tool that is used or was withdrawn is on some page, whole.
      const shown = everyPage.map(textOf).join("\n");
      for (let i = 0; i < 200; i++) {
        const tail = (character === "`" ? "\\u0060" : character).repeat(97);
        expect(shown).toContain(`${i}`.padStart(3, "0") + tail);
      }
      const choices = ["read", "write", "unknown", "trust-read", "trust-write", "trust-unknown"];
      for (const choice of choices as McpToolChoice[])
        for (const page of choice.startsWith("trust-") ? [0] : [0, 1]) {
          const modal = buildMcpToolModal(server, choice, page);
          const fields = fieldsOf(modal);
          expect(fields.length).toBeGreaterThan(0);
          expect(fields.length).toBeLessThanOrEqual(5);
          expect(modal?.toJSON().title.length).toBeLessThanOrEqual(45);
          for (const { label, description = "", component } of fields) {
            expect(label.length).toBeLessThanOrEqual(45);
            expect(description.length).toBeLessThanOrEqual(100);
            expect(component.options.length).toBeLessThanOrEqual(10);
            for (const option of component.options)
              expect(option.description?.length ?? 0).toBeLessThanOrEqual(100);
          }
        }
    },
  );
});

describe("text that the MCP server chose", () => {
  test("is shown as code, with invisible characters and backticks written out", () => {
    const text = textOf(buildMcpDetail(view([tool("a\u200b`**b**<@1>", "write")]), OWNER));
    expect(text).toContain("### 実行の前に確認する\n- `a\\u200b\\u0060**b**<@1>`");
  });

  test("checkboxes offer the name with invisible characters written out", () => {
    const server = view([tool(" a\u200b  b ", "write", { description: "x\u202e\ny. Z" })]);
    expect(fieldsOf(buildMcpToolModal(server, "unknown", 0))[0]?.component.options).toEqual([
      { label: "a\\u200b b", value: "a\\u200b b", default: true, description: "x\\u202e y." },
    ]);
  });

  test("the description file keeps lines, and shows invisible characters", () => {
    const server = view([
      tool("a", "read", { description: "x\r\n\u200by", annotations: { readOnlyHint: true } }),
      tool("b", "unused", {}, true),
    ]);
    expect(formatMcpDescriptions(server)).toBe(
      "■ a\n確認なしで使う / 読み取りだけ\n\nx\n\\u200by\n\n\n■ b\n使わない（定義が変わったため止めている） / 注釈なし\n\n説明なし",
    );
  });

  test("the definition file grows with what is stored, however deep a definition nests", () => {
    const x: unknown = JSON.parse("[".repeat(1000) + "]".repeat(1000));
    const server = view([tool("deep", "unused", { inputSchema: { type: "object", x } })]);
    const stored = server.tools[0]?.definition.length ?? 0;
    expect(formatMcpDefinitions(server).length).toBeLessThan(stored + 100);
  });

  test("the definition file stays valid JSON and shows invisible characters", () => {
    const description = 'line\n"\u200b\u{e0041}\u007f 日本語 \\u{e0041}';
    const server = view([tool("a", "unused", { description }), tool("b", "read")]);
    const json = formatMcpDefinitions(server);
    expect(json).toContain("\\u200b\\udb40\\udc41\\u007f 日本語 \\\\u{e0041}");
    expect(JSON.parse(json)).toEqual([
      { name: "a", description, inputSchema: { type: "object" } },
      { name: "b", inputSchema: { type: "object" } },
    ]);
  });
});

describe("the tools of a server", () => {
  const reads = { annotations: { readOnlyHint: true } };
  const writes = { annotations: { readOnlyHint: false } };
  const tools = [
    tool("docs-get-page", "read", reads),
    tool("docs-get-user", "read", reads),
    tool("docs-search", "read", reads),
    tool("docs-list", "unused", reads),
    tool("docs-create-page", "write", writes),
    tool("docs-send_mail", "read", writes),
    tool("docs-ask", "write"),
    tool("docs-new", "unused", {}, true),
  ];

  test("are listed by what happens on a call, on one line for each shared first word", () => {
    for (const user of [OWNER, "other"]) {
      const text = textOf(buildMcpDetail(view(tools), user));
      expect(text).toContain(
        "### 確認なしで使う\n- **get-** page、user\n- search、send\\_mail\n### 実行の前に確認する\n- create-page、ask\n### 定義が変わったため止めている\n- new",
      );
      expect(text).not.toContain("docs-");
      expect(text).not.toMatch(/\blist\b/);
    }
  });

  test("are all shown when the page after a note comes without it", () => {
    const names = Array.from(
      { length: 60 },
      (_, i) => `t${`${i}`.padStart(2, "0")}${"a".repeat(95)}`,
    );
    const server = view(names.map((name) => tool(name, "read")));
    const first = textOf(buildMcpDetail(server, OWNER, { note: "あ".repeat(150) }));
    const next = [1, 2, 3].map((page) => textOf(buildMcpDetail(server, OWNER, { page })));
    for (const name of names) expect([first, ...next].join("\n")).toContain(name);
  });

  test("keep the name of the server where two tools would look the same", () => {
    const text = textOf(
      buildMcpDetail(
        view([tool("docs-a", "read"), tool("a", "write"), tool("docs-b", "read")]),
        OWNER,
      ),
    );
    expect(text).toContain("確認なしで使う\n- docs-a、b\n### 実行の前に確認する\n- a\n");
    // The short name of the second is the whole name that the first keeps.
    const nested = [tool("docs-a", "read"), tool("docs-docs-a", "write"), tool("a", "read")];
    const shown = textOf(buildMcpDetail(view(nested), OWNER));
    expect(shown).toContain("確認なしで使う\n- docs-a、a\n### 実行の前に確認する\n- docs-docs-a\n");
  });

  test("keep a name whole that the first word would leave empty", () => {
    const text = textOf(buildMcpDetail(view([tool("get", "read"), tool("get-a", "read")]), OWNER));
    expect(text).toContain("- get、get-a");
  });

  test("are offered by what the server says of them, and without a card only when in use", () => {
    const server = view(tools);
    expect(offered(server, "read")).toEqual([
      ["*docs-get-page", "*docs-get-user", "*docs-search", "docs-list"],
    ]);
    expect(offered(server, "write")).toEqual([["*docs-create-page", "*docs-send_mail"]]);
    expect(offered(server, "unknown")).toEqual([["*docs-ask", "docs-new"]]);
    expect(offered(server, "trust-read")).toEqual([
      ["*docs-get-page", "*docs-get-user", "*docs-search"],
    ]);
    expect(offered(server, "trust-write")).toEqual([["docs-create-page", "*docs-send_mail"]]);
    expect(offered(server, "trust-unknown")).toEqual([["docs-ask"]]);
    expect(buildMcpToolModal(view(), "read", 0)).toBeNull();
    const [write] = fieldsOf(buildMcpToolModal(server, "trust-write", 0));
    expect(write?.description).toContain("カードを出さずに書き込みます");
  });

  test("are grouped by their first words, ten at most in a group", () => {
    const names = (word: string, count: number): string[] =>
      Array.from({ length: count }, (_, i) => `docs-${word}-${i}`);
    const all = [...names("add", 4), ...names("get", 13), ...names("list", 5), ...names("set", 4)];
    const server = view(all.map((name) => tool(name)));
    const groups = fieldsOf(buildMcpToolModal(server, "unknown", 0)).map(({ label, component }) => [
      label,
      component.options.length,
    ]);
    expect(groups).toEqual([
      ["add", 4],
      ["get", 10],
      ["get（続き）、list", 8],
      ["set", 4],
    ]);
  });

  test("fill their groups when the first words would take another modal", () => {
    const names = Array.from({ length: 48 }, (_, i) => `w${Math.floor(i / 8)}-${i}`);
    const server = view(names.map((name) => tool(name)));
    expect(offered(server, "unknown").map(({ length }) => length)).toEqual([10, 10, 10, 10, 8]);
    expect(buildMcpToolModal(server, "unknown", 1)).toBeNull();
    expect(offered(server, "unknown").flat()).toEqual(names);
  });

  test("have one policy preselected only where all of a kind agree", () => {
    const selected = (server: McpServerView): (string | undefined)[] =>
      fieldsOf(buildMcpPolicyModal(server)).map(
        ({ component }) => component.options.find((option) => option.default)?.value,
      );
    expect(selected(view(tools))).toEqual([undefined, undefined]);
    expect(selected(view([tool("a", "read", reads), tool("b", "write", writes)]))).toEqual([
      "read",
      "write",
    ]);
    // 「確認なし」 is not offered for all tools that write at once.
    expect(
      fieldsOf(buildMcpPolicyModal(view(tools))).map(({ component }) =>
        component.options.map(({ value }) => value).sort(),
      ),
    ).toEqual([
      ["read", "unused", "write"],
      ["unused", "write"],
    ]);
    expect(selected(view([tool("a", "unused", reads), tool("b", "read", writes)]))).toEqual([
      "unused",
      undefined,
    ]);
  });
});

describe("registration screens", () => {
  test("the list names the host, the registrant, the users, the tools, and a changed tool", () => {
    const text = textOf(
      list([
        view([tool("a", "read"), tool("b", "write"), tool("c", "unused", {}, true)], {}, ["3"]),
      ]),
    );
    expect(text).toContain("### docs");
    expect(text).toContain("`docs.example`");
    expect(text).toContain(`**登録した人** <@${OWNER}>`);
    expect(text).toContain("選んだ 1 人");
    const usersOf = (users: string[], roles: string[], everyone = false): string | undefined =>
      /\*\*使える人\*\* (.*)/.exec(textOf(list([view([], { everyone }, users, roles)])))?.[1];
    expect(usersOf(["3"], ["7", "8"])).toBe("登録した人と、選んだ 1 人、ロール 2 個");
    expect(usersOf([], ["7"])).toBe("登録した人と、選んだロール 1 個");
    expect(usersOf([], [])).toBe("登録した人だけ");
    expect(usersOf([], [], true)).toBe("サーバーの全員");
    expect(text).toContain("**使うツール** 2 個（確認なし 1 個、確認あり 1 個）");
    expect(text).toContain("**変更あり** 1 個");
  });

  test("adding is offered up to the fifth server", () => {
    const offers = (count: number): boolean =>
      nodes(list(Array(count).fill(view()))).some(({ custom_id }) => custom_id === "mcp:add");
    expect([0, 4, 5].map(offers)).toEqual([true, true, false]);
  });

  test("without a key, the form has no token field and the list says why", () => {
    const withKey = JSON.stringify(buildMcpRegistrationModal(true));
    expect(withKey).toContain('"custom_id":"token"');
    expect(withKey).toContain("Discord を通って Bot に届きます");
    const withoutKey = JSON.stringify(buildMcpRegistrationModal(false));
    expect(withoutKey).toContain('"custom_id":"url"');
    expect(withoutKey).not.toContain("token");
    expect(textOf(list([], false))).toContain("token の要る MCP サーバは登録できません");
    expect(textOf(list([]))).not.toContain("token");
  });

  test.each([OWNER, "other"])(
    "the detail tells %s every risk, and no part of the token",
    (user) => {
      const container = buildMcpDetail(view(), user);
      const text = textOf(container);
      for (const part of [
        "返答はチャンネルを読める全員に見えます。",
        "自分だけが読めるチャンネル",
        "読んだ内容は、OpenRouter とモデルの事業者に渡ります。",
        "管理者を信頼できるサーバーでだけ登録",
        "`/account` で自分の OpenRouter アカウントを接続",
        "ほかの人にも使わせると、その人の返答を支払う",
        "OpenRouter の ZDR で決まるのは、どのモデルの事業者を使うかだけ",
        "MCP サーバに渡した内容には、ZDR は効きません。",
      ])
        expect(text).toContain(part);
      expect(JSON.stringify(container)).not.toMatch(/CIPHERTEXT|TAG/);
    },
  );

  test("only the registrant is offered what changes the registration", () => {
    const actions = (user: string, server = view()): string[] =>
      nodes(buildMcpDetail(server, user)).flatMap(({ custom_id }) =>
        custom_id ? [String(custom_id).split(":")[1] ?? ""] : [],
      );
    const always = ["users", "definitions", "refresh", "remove", "list"];
    expect(actions(OWNER)).toEqual(always);
    expect(actions(OWNER, view([tool("a", "write")]))).toEqual([
      "policy",
      "users",
      "unknown",
      "trust-unknown",
      ...always.slice(1),
    ]);
    expect(actions("other", view([tool("a", "write")]))).toEqual(["remove", "list"]);
  });

  test("the user screen shows the chosen roles and lets them be taken back", () => {
    const container = buildMcpUsers(view([], {}, ["3"], ["7"]));
    expect(textOf(container)).toContain(`**今の設定** <@${OWNER}> <@3> <@&7>`);
    expect(menu(container, "people")).toMatchObject({
      type: ComponentType.MentionableSelect,
      default_values: [
        { id: "3", type: "user" },
        { id: "7", type: "role" },
      ],
    });
    const isSelfDisabled = (roles: string[]): unknown =>
      menu(buildMcpUsers(view([], {}, [], roles)), "self")?.disabled;
    expect([["7"], []].map(isSelfDisabled)).toEqual([false, true]);
  });

  test("the user screen repeats who sees the replies and who receives what is read", () => {
    const container = buildMcpUsers(view([], {}, ["3", "4"]));
    expect(textOf(container)).toContain("返答はチャンネルを読める全員に見えます。");
    expect(textOf(container)).toContain("読んだ内容は、OpenRouter とモデルの事業者に渡ります。");
    expect(menu(container, "people")).toMatchObject({
      min_values: 0,
      max_values: 25,
      default_values: [
        { id: "3", type: "user" },
        { id: "4", type: "user" },
      ],
    });
  });
});

describe("sign-in", () => {
  const signIn: McpSignInView = {
    id: SERVER_ID,
    name: "notes",
    serverHost: "mcp.example",
    signInHost: "auth.example",
    url: "https://auth.example/authorize?state=1",
    expiresAt: 1_800_000_000_000,
  };
  const linkOf = (container: ContainerBuilder): unknown =>
    nodes(container).find(({ url }) => url !== undefined)?.url;
  const idsOf = (container: ContainerBuilder): unknown[] =>
    nodes(container).flatMap(({ custom_id }) => (custom_id === undefined ? [] : [custom_id]));

  test("shows both hosts and the link, in the text when a button cannot hold it", () => {
    const panel = buildMcpSignIn(signIn);
    expect(textOf(panel)).toContain("`mcp.example`");
    expect(textOf(panel)).toContain("`auth.example`");
    expect(textOf(panel)).toContain("<t:1800000000:R>");
    expect(linkOf(panel)).toBe(signIn.url);

    const fits = `${signIn.url}${"0".repeat(512 - signIn.url.length)}`;
    expect(linkOf(buildMcpSignIn({ ...signIn, url: fits }))).toBe(fits);
    const long = buildMcpSignIn({ ...signIn, url: `${fits}1` });
    expect(linkOf(long)).toBeUndefined();
    expect(textOf(long)).toContain(`](${fits}1)`);
  });

  test("warns who will use a new account of a registration", () => {
    const current = view([tool("a", "read")], { signInId: "s" }, ["3"]);
    const text = textOf(buildMcpSignIn({ ...signIn, current }));
    expect(text).toContain(`<@${OWNER}> <@3>`);
    expect(text).toContain("**使うツール** 1 個");
    expect(textOf(buildMcpSignIn(signIn))).not.toContain("使える人");
  });

  test("its controls name the sign-in", () => {
    for (const action of ["paste", "answer"] as const)
      expect(parseMcpCustomId(mcpCustomId({ action, signInId: SERVER_ID }))).toEqual({
        action,
        signInId: SERVER_ID,
      });
    expect(parseMcpCustomId(`mcp:view:${SERVER_ID}`)).toBeUndefined();
    expect(parseMcpCustomId(`mcp:paste:${SERVER_ID}:1:0`)).toBeUndefined();
    expect(parseMcpCustomId("mcp:paste")).toBeUndefined();
    expect(idsOf(buildMcpSignIn(signIn))).toContain(`mcp:paste:${SERVER_ID}`);
    expect(JSON.stringify(buildMcpAddressModal(SERVER_ID))).toContain(`mcp:answer:${SERVER_ID}`);
  });

  test("a registration says that it ended, and offers it to its registrant alone", () => {
    const ended = { ...view([], { signInId: "s" }), signedOut: true };
    const id = mcpCustomId({ action: "signin", serverId: SERVER_ID, version: 7, page: 0 });
    expect(textOf(list([ended]))).toContain("サインインが切れています");
    expect(textOf(buildMcpDetail(ended, OWNER))).toContain("サインインが切れています");
    expect(idsOf(buildMcpDetail(ended, OWNER))).toContain(id);
    expect(idsOf(buildMcpDetail(ended, "3"))).not.toContain(id);
    const working = view([], { signInId: "s" });
    expect(textOf(buildMcpDetail(working, OWNER))).not.toContain("サインインが切れています");
    expect(idsOf(buildMcpDetail(working, OWNER))).toContain(id);
    expect(idsOf(buildMcpDetail(view(), OWNER))).not.toContain(id);
  });
});

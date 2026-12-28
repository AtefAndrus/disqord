import { describe, expect, test } from "bun:test";
import type { ContainerBuilder } from "discord.js";
import type { McpAccess, McpToolRecord } from "../../../src/db/repositories/mcpServer";
import type { McpToolDefinition } from "../../../src/llm/mcpClient";
import {
  MAX_MCP_USERS,
  type McpServerView,
  type McpSignInView,
  serializeDefinition,
} from "../../../src/services/mcpService";
import {
  buildMcpAddressModal,
  buildMcpDetail,
  buildMcpList,
  buildMcpRegistrationModal,
  buildMcpRemoval,
  buildMcpSignIn,
  buildMcpTools,
  buildMcpUsers,
  formatMcpDefinitions,
  type McpAction,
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

function menu(container: ContainerBuilder, action: string): Record<string, unknown> | undefined {
  return nodes(container).find(({ custom_id }) => String(custom_id).startsWith(`mcp:${action}:`));
}

describe("custom ids", () => {
  const largest = { serverId: SERVER_ID, version: 999_999_999_999_999, page: 999 };
  test.each<McpAction>([
    { action: "open" },
    { action: "register" },
    { action: "definitions", ...largest },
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
    `mcp:unknown:${SERVER_ID}:1:0`,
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
          i % 2 === 0 ? "read" : "unused",
          {
            description: `${character}\n`.repeat(3000),
            annotations: { readOnlyHint: true, destructiveHint: false },
          },
          i % 2 === 1,
        ),
      ),
      { name: "n".repeat(16), url: `https://${host}/mcp` },
      users,
    );

  test.each([
    ["ASCII", "a"],
    ["Japanese", "あ"],
    ["Markdown", "*"],
    ["backticks", "`"],
  ])("holds with 200 tools, 25 users, and names of 100 characters: %s", (_, character) => {
    const server = worst(character);
    const everyPage = Array.from({ length: 8 }, (_, page) => buildMcpTools(server, OWNER, page));
    const five = Array.from({ length: 5 }, (_, i) => ({
      ...server,
      server: { ...server.server, id: SERVER_ID.replace("0", `${i}`) },
    }));
    const containers = [
      ...everyPage,
      buildMcpTools(server, "other", 0),
      buildMcpList(five, true),
      buildMcpList(five.slice(1), false),
      buildMcpDetail(server, OWNER, "note".repeat(50)),
      buildMcpDetail(server, "other"),
      buildMcpUsers(server),
      buildMcpRemoval(server),
    ];
    for (const container of containers) {
      expect(nodes(container).length).toBeLessThanOrEqual(40);
      expect(textOf(container).length).toBeLessThanOrEqual(4000);
      expect(Buffer.byteLength(textOf(container))).toBeLessThanOrEqual(9000);
      const ids = nodes(container).flatMap(({ custom_id }) => (custom_id ? [custom_id] : []));
      expect(new Set(ids).size).toBe(ids.length);
    }
    for (const container of everyPage) {
      expect(menu(container, "use")?.options).toHaveLength(25);
      // Every tool of the page has its two lines, however long its name is.
      expect(textOf(container).match(/^-# `/gm)).toHaveLength(25);
    }
  });
});

describe("text that the MCP server chose", () => {
  test("is shown as code, with invisible characters and backticks written out", () => {
    const name = "a\u200b`**b**<@1>";
    const text = textOf(
      buildMcpTools(view([tool(name, "write", { description: "x `y`\n# <@&2>\u202e" })]), OWNER, 0),
    );
    expect(text).toContain("`a\\u200b\\u0060**b**<@1>`・確認してから使う");
    expect(text).toContain("-# `x 'y' # <@&2>\\u202e`");
  });

  test("menus offer the name with invisible characters written out", () => {
    const container = buildMcpTools(view([tool(" a\u200b  b ", "write")]), OWNER, 0);
    const option = { label: "a\\u200b b", value: "a\\u200b b", default: true };
    expect(menu(container, "use")?.options).toEqual([option]);
    expect(menu(container, "read")?.options).toEqual([{ ...option, default: false }]);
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

describe("tool page", () => {
  const tools = [
    tool("asks", "write"),
    tool("reads", "read", { annotations: { readOnlyHint: true } }),
    tool("writes", "write", { annotations: { readOnlyHint: false, destructiveHint: true } }),
    tool("off"),
    tool("new", "unused", {}, true),
  ];

  test("shows the state, the hints, and the mark of a changed definition", () => {
    const text = textOf(buildMcpTools(view(tools), OWNER, 0));
    expect(text).toContain("`asks`・確認してから使う・注釈なし\n-# 説明なし");
    expect(text).toContain("`reads`・確認なしで使う・注釈: 読み取りだけ");
    expect(text).toContain("`writes`・確認してから使う・注釈: 書き込みあり、破壊的な変更あり");
    expect(text).toContain("`new`・使わない・**変更あり**");
    expect(text).toContain("注釈は MCP サーバの自己申告");
  });

  test("offers only the used tools not declared as writing for use without a card", () => {
    const options = menu(buildMcpTools(view(tools), OWNER, 0), "read")?.options;
    expect(options).toEqual([
      { label: "asks", value: "asks", default: false },
      { label: "reads", value: "reads", default: true },
    ]);
  });

  test("leaves out a menu without options", () => {
    const unused = buildMcpTools(view([tool("off")]), OWNER, 0);
    expect(menu(unused, "use")).toBeDefined();
    expect(menu(unused, "read")).toBeUndefined();
    expect(menu(buildMcpTools(view(), OWNER, 0), "use")).toBeUndefined();
  });

  test("shows others the tools in use, without a control that changes them", () => {
    const container = buildMcpTools(view(tools), "other", 0);
    expect(textOf(container)).toContain("`asks`");
    expect(textOf(container)).not.toContain("`off`");
    for (const action of ["use", "read", "definitions"])
      expect(menu(container, action)).toBeUndefined();
  });

  test("shows others whole names, which no menu shows them", () => {
    const names = Array.from({ length: 25 }, (_, i) => `${"あ".repeat(98)}${i + 10}`);
    const annotations = { readOnlyHint: false, destructiveHint: true };
    const server = view(names.map((name) => tool(name, "write", { annotations })));
    const pages = [0, 1, 2].map((page) => textOf(buildMcpTools(server, "other", page))).join("\n");
    for (const name of names) expect(pages).toContain(`\`${name}\``);
  });

  test("a page past the end is the last one", () => {
    const many = Array.from({ length: 26 }, (_, i) => tool(`t${i}`));
    expect(textOf(buildMcpTools(view(many), OWNER, 9))).toContain("`t25`");
  });
});

describe("registration screens", () => {
  test("the list names the host, the registrant, the users, the tools, and a changed tool", () => {
    const text = textOf(
      buildMcpList(
        [view([tool("a", "read"), tool("b", "write"), tool("c", "unused", {}, true)], {}, ["3"])],
        true,
      ),
    );
    expect(text).toContain("### docs");
    expect(text).toContain("`docs.example`");
    expect(text).toContain(`**登録した人** <@${OWNER}>`);
    expect(text).toContain("選んだ 1 人");
    expect(text).toContain("**使うツール** 2 個（確認なし 1 個、確認あり 1 個）");
    expect(text).toContain("**変更あり** 1 個");
  });

  test("adding is offered up to the fifth server", () => {
    const offers = (count: number): boolean =>
      nodes(buildMcpList(Array(count).fill(view()), true)).some(
        ({ custom_id }) => custom_id === "mcp:add",
      );
    expect([0, 4, 5].map(offers)).toEqual([true, true, false]);
  });

  test("without a key, the form has no token field and the list says why", () => {
    const withKey = JSON.stringify(buildMcpRegistrationModal(true));
    expect(withKey).toContain('"custom_id":"token"');
    expect(withKey).toContain("Discord を通って Bot に届きます");
    const withoutKey = JSON.stringify(buildMcpRegistrationModal(false));
    expect(withoutKey).toContain('"custom_id":"url"');
    expect(withoutKey).not.toContain("token");
    expect(textOf(buildMcpList([], false))).toContain("token の要る MCP サーバは登録できません");
    expect(textOf(buildMcpList([], true))).not.toContain("token");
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
    const offered = (user: string): string[] =>
      nodes(buildMcpDetail(view(), user)).flatMap(({ custom_id }) =>
        custom_id ? [String(custom_id).split(":")[1] ?? ""] : [],
      );
    expect(offered(OWNER)).toEqual(["tools", "users", "refresh", "definitions", "remove", "list"]);
    expect(offered("other")).toEqual(["tools", "remove", "list"]);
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
    const long = buildMcpSignIn({ ...signIn, url: `${fits}(1)` });
    expect(linkOf(long)).toBeUndefined();
    expect(textOf(long)).toContain(`](${fits}%281%29)`);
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
    expect(textOf(buildMcpList([ended], true))).toContain("サインインが切れています");
    expect(textOf(buildMcpDetail(ended, OWNER))).toContain("サインインが切れています");
    expect(idsOf(buildMcpDetail(ended, OWNER))).toContain(id);
    expect(idsOf(buildMcpDetail(ended, "3"))).not.toContain(id);
    const working = view([], { signInId: "s" });
    expect(textOf(buildMcpDetail(working, OWNER))).not.toContain("サインインが切れています");
    expect(idsOf(buildMcpDetail(working, OWNER))).toContain(id);
    expect(idsOf(buildMcpDetail(view(), OWNER))).not.toContain(id);
  });
});

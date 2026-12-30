import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  Collection,
  type Interaction,
  MessageFlags,
  PermissionFlagsBits,
  PermissionsBitField,
} from "discord.js";
import {
  type CommandHandlers,
  createInteractionCreateHandler,
} from "../../../../src/bot/events/interactionCreate";
import { MCP_ERROR_MESSAGES } from "../../../../src/bot/events/mcpPanelHandler";
import { McpServerRepository } from "../../../../src/db/repositories/mcpServer";
import { applyMigrations } from "../../../../src/db/schema";
import {
  type IMcpClient,
  McpClientError,
  type McpEndpoint,
  type McpToolDefinition,
} from "../../../../src/llm/mcpClient";
import { type IMcpOAuth, McpOAuthError, type McpOAuthGrant } from "../../../../src/llm/mcpOAuth";
import type { IChatService } from "../../../../src/services/chatService";
import type { ICronService } from "../../../../src/services/cronService";
import { CryptoService } from "../../../../src/services/cryptoService";
import { type McpServerView, McpService } from "../../../../src/services/mcpService";
import type { IModelService } from "../../../../src/services/modelService";
import { logger } from "../../../../src/utils/logger";
import {
  type McpServerAction,
  type McpToolChoice,
  mcpCustomId,
} from "../../../../src/utils/mcpPanel";
import { createMockSettingsService } from "../../../helpers/mockFactories";

const GUILD = "1";
const OWNER = "owner";
const SECRET = "token-value";

interface Options {
  kind?: "button" | "string" | "mentionable" | "modal";
  /** The chosen users. */
  values?: string[];
  roles?: string[];
  bots?: string[];
  user?: string;
  manage?: boolean;
  fields?: Record<string, string>;
  /** The checked tools of each group of a modal. */
  checks?: Record<string, string[]>;
  sizeLimit?: number;
}

function press(customId: string, options: Options = {}) {
  const kind = options.kind ?? "button";
  const fields = options.fields ?? {};
  const checks = options.checks ?? {};
  const order: string[] = [];
  const answer = (name: string) =>
    mock(async (_payload?: unknown): Promise<void> => {
      order.push(name);
      if (name.startsWith("defer")) fixture.deferred = true;
      else if (name !== "followUp" && name !== "editReply") fixture.replied = true;
    });
  const fixture = {
    order,
    customId,
    guildId: GUILD,
    user: { id: options.user ?? OWNER },
    values: [...(options.values ?? []), ...(options.roles ?? [])],
    users: new Collection(
      (options.values ?? []).map((id) => [id, { id, bot: options.bots?.includes(id) === true }]),
    ),
    roles: new Collection((options.roles ?? []).map((id) => [id, { id }])),
    member: { roles: [] as string[] },
    memberPermissions: new PermissionsBitField(
      options.manage === false ? [] : [PermissionFlagsBits.ManageGuild],
    ),
    attachmentSizeLimit: options.sizeLimit ?? 10 * 1024 * 1024,
    fields: {
      fields: new Collection(Object.entries({ ...fields, ...checks })),
      getRadioGroup: (id: string): string | null => fields[id] ?? null,
      getCheckboxGroup: (id: string): string[] => {
        if (!(id in checks)) throw new Error(`no group ${id}`);
        return checks[id];
      },
      getTextInputValue: (id: string): string => {
        if (!(id in fields)) throw new Error(`no field ${id}`);
        return fields[id];
      },
    },
    isAutocomplete: () => false,
    isButton: () => kind === "button",
    isStringSelectMenu: () => kind === "string",
    isUserSelectMenu: () => false,
    isMentionableSelectMenu: () => kind === "mentionable",
    isChannelSelectMenu: () => false,
    isRoleSelectMenu: () => false,
    isModalSubmit: () => kind === "modal",
    replied: false,
    deferred: false,
    reply: answer("reply"),
    followUp: answer("followUp"),
    update: answer("update"),
    editReply: answer("editReply"),
    deferUpdate: answer("deferUpdate"),
    deferReply: answer("deferReply"),
    showModal: answer("showModal"),
  };
  return fixture;
}
type Fixture = ReturnType<typeof press>;

function payloads(calls: Fixture["reply"][]): string {
  return JSON.stringify(calls.flatMap(({ mock: { calls } }) => calls.map(([payload]) => payload)));
}
const panelOf = (fixture: Fixture): string => payloads([fixture.update, fixture.editReply]);
const noticeOf = (fixture: Fixture): string => payloads([fixture.reply, fixture.followUp]);

describe("MCP panel", () => {
  let db: Database;
  let repository: McpServerRepository;
  let service: McpService;
  let handler: (interaction: Interaction) => Promise<void>;
  let tools: McpToolDefinition[];
  let open: (endpoint: McpEndpoint) => void | Promise<void>;

  function build(crypto: CryptoService | null = new CryptoService("12".repeat(32))): void {
    const client: IMcpClient = {
      open: async (endpoint) => {
        await open(endpoint);
        return { tools, callTool: mock(), close: async () => {} };
      },
    };
    service = new McpService(
      repository,
      client,
      crypto,
      new Map(),
      async () => true,
      async () => [],
      () => {},
    );
    handler = handlerWith(service);
  }
  const handlerWith = (mcp?: McpService) =>
    createInteractionCreateHandler(
      {} as CommandHandlers,
      createMockSettingsService(),
      {} as IModelService,
      { isClosing: false } as unknown as IChatService,
      "perplexity",
      {} as ICronService,
      ...(Array(9).fill(undefined) as []),
      ...([mcp] as [undefined]),
    );

  beforeEach(() => {
    db = new Database(":memory:");
    db.run("PRAGMA foreign_keys = ON");
    applyMigrations(db);
    repository = new McpServerRepository(db);
    tools = ["alpha", "beta", "gamma"].map((name) => ({ name, inputSchema: { type: "object" } }));
    tools.push({
      name: "writer",
      inputSchema: { type: "object" },
      annotations: { readOnlyHint: false },
    });
    open = () => {};
    build();
  });
  afterEach(() => {
    db.close();
    mock.restore();
  });

  async function registered(): Promise<string> {
    const result = await service.register({
      guildId: GUILD,
      userId: OWNER,
      name: "docs",
      url: "https://docs.example/mcp",
      token: SECRET,
    });
    if (!("server" in result)) throw new Error(JSON.stringify(result));
    return result.server.id;
  }
  const viewOf = (id: string): McpServerView => {
    const view = service.get(GUILD, id);
    if (!view) throw new Error("no server");
    return view;
  };
  const accessOf = (id: string): Record<string, string> =>
    Object.fromEntries(viewOf(id).tools.map(({ name, access }) => [name, access]));
  async function send(customId: string, options?: Options): Promise<Fixture> {
    const fixture = press(customId, options);
    await handler(fixture as unknown as Interaction);
    return fixture;
  }
  const act = (
    action: McpServerAction["action"],
    serverId: string,
    options: Options & { version?: number; page?: number } = {},
  ): Promise<Fixture> =>
    send(
      mcpCustomId({
        action,
        serverId,
        version: options.version ?? viewOf(serverId).server.version,
        page: options.page ?? 0,
      }),
      options,
    );
  /** Submits the modal that chooses tools, with only its first group filled in. */
  const save = (
    choice: McpToolChoice,
    serverId: string,
    values: string[],
    options: Options & { version?: number } = {},
  ): Promise<Fixture> =>
    act(`save-${choice}`, serverId, { kind: "modal", checks: { "0": values }, ...options });
  const submit = (fields: Record<string, string>): Promise<Fixture> =>
    send("mcp:register", { kind: "modal", fields });

  test("every action needs the permission of /config", async () => {
    const id = await registered();
    const before = viewOf(id);
    const kinds: Record<McpServerAction["action"], Options> = {
      view: {},
      users: {},
      definitions: {},
      remove: {},
      refresh: {},
      delete: {},
      read: {},
      write: {},
      unknown: {},
      policy: {},
      "trust-read": {},
      "trust-write": {},
      "trust-unknown": {},
      "save-policy": { kind: "modal", fields: { write: "write" } },
      "save-read": { kind: "modal" },
      "save-write": { kind: "modal", checks: { "0": ["writer"] } },
      "save-unknown": { kind: "modal", checks: { "0": ["alpha"] } },
      "save-trust-read": { kind: "modal" },
      "save-trust-write": { kind: "modal" },
      "save-trust-unknown": { kind: "modal" },
      self: {},
      everyone: {},
      people: { kind: "mentionable", values: ["3"] },
      signin: {},
    };
    const refused = [
      ...(await Promise.all(
        Object.entries(kinds).map(([action, options]) =>
          act(action as McpServerAction["action"], id, { ...options, manage: false }),
        ),
      )),
      ...(await Promise.all(
        ["open", "list", "add"].map((action) => send(`mcp:${action}`, { manage: false })),
      )),
      await send("mcp:register", {
        kind: "modal",
        manage: false,
        fields: { name: "other", url: "https://other.example/" },
      }),
    ];
    for (const fixture of refused) {
      expect(fixture.order).toEqual(["reply"]);
      expect(noticeOf(fixture)).toContain("サーバーの管理");
    }
    expect(service.list(GUILD)).toEqual([before]);
  });

  test("the list opens for the presser alone, and the form opens from it", async () => {
    await registered();
    const opened = await send("mcp:open");
    expect(opened.reply.mock.calls[0]?.[0]).toMatchObject({
      flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
    expect(noticeOf(opened)).toContain("docs.example");
    expect(payloads([(await send("mcp:add")).showModal])).toContain('"custom_id":"token"');
    build(null);
    const withoutKey = payloads([(await send("mcp:add")).showModal]);
    expect(withoutKey).toContain('"custom_id":"url"');
    expect(withoutKey).not.toContain('"custom_id":"token"');
  });

  test("a registration defers before it connects, then shows the server", async () => {
    let deferred: boolean | undefined;
    const fixture = press("mcp:register", {
      kind: "modal",
      fields: { name: "docs", url: "https://docs.example/mcp", token: SECRET },
    });
    open = (endpoint) => {
      deferred = fixture.deferred;
      expect(endpoint.token).toBe(SECRET);
    };
    tools.push({ name: " ", inputSchema: { type: "object" } });
    await handler(fixture as unknown as Interaction);
    expect(deferred).toBe(true);
    expect(panelOf(fixture)).toContain("登録しました");
    expect(panelOf(fixture)).toContain("1 個を一覧から除きました");
    expect(panelOf(fixture) + noticeOf(fixture)).not.toContain(SECRET);
    const [view] = service.list(GUILD);
    expect(view?.server.registeredBy).toBe(OWNER);
    expect(Object.values(accessOf(view?.server.id ?? ""))).toEqual(Array(4).fill("unused"));
  });

  test("a form without a token field registers a server without a token", async () => {
    build(null);
    await submit({ name: "docs", url: "https://docs.example/mcp" });
    expect(service.list(GUILD)[0]?.server.token).toBeNull();
  });

  test("a refused registration tells the presser why, and stores nothing", async () => {
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    open = () => {
      throw new McpClientError("unauthorized", 401);
    };
    const fixture = await submit({ name: "docs", url: "https://docs.example/mcp", token: SECRET });
    expect(noticeOf(fixture)).toContain(MCP_ERROR_MESSAGES.unauthorized);
    expect(fixture.followUp.mock.calls[0]?.[0]).toMatchObject({
      flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral,
    });
    expect(service.list(GUILD)).toEqual([]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(SECRET);
  });

  test("an unexpected failure is logged by its kind alone", async () => {
    const logged = spyOn(logger, "error").mockImplementation(() => {});
    spyOn(service, "register").mockRejectedValue(new TypeError(`${SECRET} server text`));
    const fixture = await submit({ name: "docs", url: "https://docs.example/mcp", token: SECRET });
    expect(noticeOf(fixture)).toContain("操作中にエラーが発生しました。");
    expect(noticeOf(fixture)).not.toContain("server text");
    expect(logged.mock.calls).toEqual([
      ["MCP panel interaction failed", { errorType: "TypeError" }],
    ]);
  });

  test("a newly used tool asks first, a tool in use keeps its access, and a deselected one is off", async () => {
    const id = await registered();
    await save("unknown", id, ["alpha", "beta"]);
    const off = { alpha: "unused", beta: "unused", gamma: "unused", writer: "unused" };
    expect(accessOf(id)).toEqual({ ...off, alpha: "write", beta: "write" });
    await save("trust-unknown", id, ["alpha"]);
    expect(accessOf(id)).toEqual({ ...off, alpha: "read", beta: "write" });
    const shown = await save("unknown", id, ["alpha", "gamma"]);
    expect(accessOf(id)).toEqual({ ...off, alpha: "read", gamma: "write" });
    expect(shown.order).toEqual(["deferUpdate", "editReply"]);
    expect(panelOf(shown)).toContain("## docs");
    await save("trust-unknown", id, ["gamma"]);
    expect(accessOf(id)).toEqual({ ...off, alpha: "write", gamma: "read" });
  });

  test("a tool that writes can be used without a card, and only that kind changes", async () => {
    const id = await registered();
    await save("unknown", id, ["alpha"]);
    await save("write", id, ["writer"]);
    expect(accessOf(id)).toMatchObject({ alpha: "write", writer: "write" });
    await save("trust-write", id, ["writer"]);
    expect(accessOf(id)).toMatchObject({ alpha: "write", writer: "read" });
    await save("trust-write", id, []);
    expect(accessOf(id)).toMatchObject({ alpha: "write", writer: "write" });
  });

  test("a modal changes the tools of its own page only", async () => {
    tools = Array.from({ length: 60 }, (_, i) => ({
      name: `t${String(i).padStart(2, "0")}`,
      inputSchema: { type: "object" as const },
    }));
    const id = await registered();
    const kind = "modal";
    await act("save-unknown", id, { kind, checks: { "0": ["t00"], "4": ["t49"] } });
    await act("save-unknown", id, { kind, checks: { "0": ["t59"] }, page: 1 });
    await act("save-trust-unknown", id, { kind, checks: { "0": ["t59"] } });
    const used = Object.entries(accessOf(id)).filter(([, access]) => access !== "unused");
    expect(used).toEqual([
      ["t00", "write"],
      ["t49", "write"],
      ["t59", "read"],
    ]);
  });

  test("each button opens its modal for the registrant, and an outdated one opens none", async () => {
    const id = await registered();
    await save("unknown", id, ["alpha"]);
    await save("write", id, ["writer"]);
    for (const action of ["unknown", "write", "trust-unknown", "trust-write", "policy"] as const) {
      expect(payloads([(await act(action, id)).showModal])).toContain(`mcp:save-${action}:${id}:`);
      const other = await act(action, id, { user: "other" });
      expect(noticeOf(other)).toContain(MCP_ERROR_MESSAGES.not_registrant);
      const old = await act(action, id, { version: 1 });
      expect(noticeOf(old)).toContain(MCP_ERROR_MESSAGES.stale);
      for (const refused of [other, old]) expect(refused.showModal).not.toHaveBeenCalled();
    }
    // No tool says that it only reads.
    expect(noticeOf(await act("read", id))).toContain(MCP_ERROR_MESSAGES.stale);
  });

  describe("the policy for all tools", () => {
    beforeEach(() => {
      tools.push({
        name: "reader",
        inputSchema: { type: "object" },
        annotations: { readOnlyHint: true },
      });
    });
    const policy = (id: string, fields: Record<string, string>): Promise<Fixture> =>
      act("save-policy", id, { kind: "modal", fields });

    test("goes by what the server says of each tool, and keeps the kind that was left open", async () => {
      const id = await registered();
      const off = { alpha: "unused", beta: "unused", gamma: "unused", writer: "unused" };
      await policy(id, { read: "read" });
      expect(accessOf(id)).toEqual({ ...off, reader: "read" });
      const shown = await policy(id, { write: "write" });
      expect(accessOf(id)).toEqual({
        alpha: "write",
        beta: "write",
        gamma: "write",
        writer: "write",
        reader: "read",
      });
      expect(panelOf(shown)).toContain("## docs");
      await policy(id, { read: "unused", write: "unused" });
      expect(accessOf(id)).toEqual({ ...off, reader: "unused" });
    });

    test("never runs a tool that writes without a card", async () => {
      const id = await registered();
      const before = viewOf(id);
      const refused = await policy(id, { read: "read", write: "read" });
      expect(noticeOf(refused)).toContain(MCP_ERROR_MESSAGES.stale);
      expect(viewOf(id)).toEqual(before);
    });

    test("is dropped with a notice when it chooses more tools than fit", async () => {
      tools = Array.from({ length: 200 }, (_, i) => ({
        name: `t${i}`,
        description: "x".repeat(400),
        inputSchema: { type: "object" as const },
      }));
      const fields = {
        name: "docs",
        url: "https://docs.example/mcp",
        read: "read",
        write: "write",
      };
      const shown = await submit({ ...fields, token: SECRET });
      expect(panelOf(shown)).toContain("まだどのツールも使いません");
      expect(new Set(Object.values(accessOf(service.list(GUILD)[0]?.server.id ?? "")))).toEqual(
        new Set(["unused"]),
      );
    });

    test("is taken with the registration", async () => {
      const shown = await submit({
        name: "docs",
        url: "https://docs.example/mcp",
        token: SECRET,
        read: "read",
        write: "write",
      });
      expect(panelOf(shown)).not.toContain("まだどのツールも使いません");
      expect(accessOf(service.list(GUILD)[0]?.server.id ?? "")).toMatchObject({
        reader: "read",
        writer: "write",
        alpha: "write",
      });
    });
  });

  test("a changed definition stays marked until that tool is chosen again", async () => {
    const id = await registered();
    await save("unknown", id, ["alpha", "beta"]);
    tools = tools.map((tool) => ({ ...tool, description: "changed" }));
    const refreshed = await act("refresh", id);
    expect(refreshed.order[0]).toBe("deferUpdate");
    expect(panelOf(refreshed)).toContain("更新しました");
    const changed = (): string[] =>
      viewOf(id).tools.flatMap((tool) => (tool.changed ? [tool.name] : []));
    expect(changed()).toEqual(["alpha", "beta"]);
    await act("save-policy", id, { kind: "modal", fields: { read: "read", write: "unused" } });
    expect(changed()).toEqual(["alpha", "beta"]);
    await save("unknown", id, ["alpha"]);
    expect(changed()).toEqual(["beta"]);
  });

  test.each([
    ["unknown", "missing"],
    ["unknown", "writer"],
    ["trust-unknown", "gamma"],
  ] as const)("%s refuses %s, which the modal does not offer", async (choice, value) => {
    const id = await registered();
    await save("unknown", id, ["alpha"]);
    const before = viewOf(id);
    const fixture = await save(choice, id, [value]);
    expect(viewOf(id)).toEqual(before);
    expect(noticeOf(fixture)).toContain(MCP_ERROR_MESSAGES.stale);
    expect(panelOf(fixture)).toContain("## docs");
  });

  test("a panel drawn before the last change saves nothing and is drawn again", async () => {
    const id = await registered();
    await save("unknown", id, ["alpha"]);
    const before = viewOf(id);
    const opened = mock();
    open = opened;
    const old = { version: before.server.version - 1 };
    for (const fixture of [
      await save("unknown", id, ["beta"], old),
      await save("trust-unknown", id, ["alpha"], old),
      await act("save-policy", id, { kind: "modal", fields: { write: "write" }, ...old }),
      await act("people", id, { kind: "mentionable", values: ["3"], ...old }),
      await act("everyone", id, old),
      await act("self", id, old),
      await act("refresh", id, old),
      await act("delete", id, old),
    ]) {
      expect(noticeOf(fixture)).toContain(MCP_ERROR_MESSAGES.stale);
      expect(panelOf(fixture)).toContain(`:${before.server.version}:`);
    }
    expect(viewOf(id)).toEqual(before);
    expect(opened).not.toHaveBeenCalled();
  });

  test("another manager can look and remove, and nothing else", async () => {
    const id = await registered();
    await save("unknown", id, ["alpha"]);
    const before = viewOf(id);
    const other = { user: "other" };
    for (const fixture of [
      await save("unknown", id, ["beta"], other),
      await save("trust-unknown", id, ["alpha"], other),
      await act("save-policy", id, { kind: "modal", fields: { write: "write" }, ...other }),
      await act("people", id, { kind: "mentionable", values: ["other"], ...other }),
      await act("everyone", id, other),
      await act("self", id, other),
      await act("refresh", id, other),
      await act("definitions", id, other),
    ])
      expect(noticeOf(fixture)).toContain(MCP_ERROR_MESSAGES.not_registrant);
    expect(viewOf(id)).toEqual(before);
    const users = panelOf(await act("users", id, other));
    expect(users).toContain("mcp:remove:");
    expect(users).not.toContain("mcp:people:");
    expect(panelOf(await act("view", id, other))).toContain("alpha");
    await act("delete", id, other);
    expect(service.list(GUILD)).toEqual([]);
  });

  test("the users are the registrant, the chosen people, or everyone", async () => {
    const id = await registered();
    await act("people", id, { kind: "mentionable", values: ["3", OWNER, "4"] });
    expect(viewOf(id)).toMatchObject({ users: ["3", "4"], server: { everyone: false } });
    await act("everyone", id);
    expect(viewOf(id)).toMatchObject({ users: [], server: { everyone: true } });
    await act("people", id, { kind: "mentionable", values: ["3"] });
    expect(viewOf(id)).toMatchObject({ users: ["3"], server: { everyone: false } });
    const shown = await act("self", id);
    expect(viewOf(id)).toMatchObject({ users: [], server: { everyone: false } });
    expect(panelOf(shown)).toContain("docs を使える人");
  });

  test("roles are chosen with people or alone, and end with the other settings", async () => {
    const id = await registered();
    const shown = await act("people", id, { kind: "mentionable", values: ["3"], roles: ["7"] });
    expect(viewOf(id)).toMatchObject({ users: ["3"], roles: ["7"], server: { everyone: false } });
    expect(panelOf(shown)).toContain("<@3> <@&7>");
    await act("people", id, { kind: "mentionable", roles: ["8", "7"] });
    expect(viewOf(id)).toMatchObject({ users: [], roles: ["8", "7"] });
    for (const action of ["everyone", "self"] as const) {
      await act("people", id, { kind: "mentionable", roles: ["7"] });
      await act(action, id);
      expect(viewOf(id)).toMatchObject({ users: [], roles: [] });
    }
  });

  test("@everyone cannot be chosen as a role", async () => {
    const id = await registered();
    const before = viewOf(id);
    const fixture = await act("people", id, { kind: "mentionable", roles: ["7", GUILD] });
    expect(noticeOf(fixture)).toContain("@everyone は選べません");
    expect(viewOf(id)).toEqual(before);
  });

  test("a bot cannot be chosen", async () => {
    const id = await registered();
    const before = viewOf(id);
    const fixture = await act("people", id, {
      kind: "mentionable",
      values: ["3", "9"],
      bots: ["9"],
    });
    expect(noticeOf(fixture)).toContain("Bot は選べません");
    expect(viewOf(id)).toEqual(before);
  });

  test("removal asks once more", async () => {
    const id = await registered();
    const asked = await act("remove", id);
    expect(panelOf(asked)).toContain("docs を削除しますか");
    expect(service.list(GUILD)).toHaveLength(1);
    expect(panelOf(await act("delete", id))).toContain("**登録** 0 / 5 件");
    expect(service.list(GUILD)).toEqual([]);
  });

  test("a control of a removed server leads back to the list", async () => {
    const id = await registered();
    service.remove(GUILD, id);
    const fixture = await act("view", id, { version: 1 });
    expect(panelOf(fixture)).toContain("**登録** 0 / 5 件");
    expect(noticeOf(fixture)).toContain(MCP_ERROR_MESSAGES.stale);
  });

  test("the definitions go to the presser alone as files of the stored rows", async () => {
    const id = await registered();
    tools = [];
    const fixture = await act("definitions", id);
    expect(fixture.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    const { files } = fixture.editReply.mock.calls[0][0] as {
      files: { attachment: Buffer; name: string }[];
    };
    expect(files.map(({ name }) => name)).toEqual(["mcp-docs-tools.txt", "mcp-docs-tools.json"]);
    expect(String(files[0]?.attachment)).toContain("■ alpha\n使わない / 注釈なし");
    const names = (JSON.parse(String(files[1]?.attachment)) as McpToolDefinition[]).map(
      ({ name }) => name,
    );
    expect(names).toEqual(["alpha", "beta", "gamma", "writer"]);

    const large = await act("definitions", id, { sizeLimit: 64 * 1024 + 10 });
    expect(JSON.stringify(large.editReply.mock.calls)).toContain("大きすぎる");
  });

  test.each([
    ["mcp:unknown", {}],
    ["mcp:register", {}],
    ["mcp:list", { kind: "string" }],
  ] as [string, Options][])("%s from %o is invalid", async (customId, options) => {
    expect(noticeOf(await send(customId, options))).toContain("この操作は無効です");
  });

  describe("sign-in", () => {
    const grant = { server: { issuer: "https://auth.example" } } as McpOAuthGrant;
    let requests: number;
    const oauth: IMcpOAuth = {
      prepare: async () => grant,
      authorize: async () => {
        requests += 1;
        const state = `state-${requests}`;
        return { url: `https://auth.example/?state=${state}`, state, codeVerifier: "v" };
      },
      exchange: async () => ({ accessToken: SECRET }),
      refresh: async () => {
        throw new McpOAuthError("signin_rejected");
      },
    };
    const address = (state: string): string =>
      `http://127.0.0.1:47631/callback?code=${SECRET}&state=${state}&iss=https%3A%2F%2Fauth.example`;
    const paste = (id: string, value: string, options: Options = {}): Promise<Fixture> =>
      send(`mcp:answer:${id}`, { kind: "modal", fields: { address: value }, ...options });
    const idIn = (fixture: Fixture): string =>
      /mcp:paste:([0-9a-f-]{36})/.exec(panelOf(fixture))?.[1] ?? "";
    /** Holds the first connection of `slow` until `fast` offers a link, then fails it. */
    async function race(
      fail: () => Error,
      slow: () => Promise<Fixture>,
      fast: () => Promise<Fixture>,
    ): Promise<{ slow: Fixture; fast: Fixture }> {
      const reached = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      let first = true;
      open = async () => {
        if (!first) throw new McpClientError("unauthorized", 401);
        first = false;
        reached.resolve();
        await gate.promise;
        throw fail();
      };
      const slowRun = slow();
      await reached.promise;
      const fastRun = await fast();
      gate.resolve();
      return { slow: await slowRun, fast: fastRun };
    }

    beforeEach(() => {
      requests = 0;
      open = ({ token }) => {
        if (!token) throw new McpClientError("unauthorized", 401);
      };
      const client: IMcpClient = {
        open: async (endpoint) => {
          await open(endpoint);
          return { tools, callTool: mock(), close: async () => {} };
        },
      };
      service = new McpService(
        repository,
        client,
        new CryptoService("12".repeat(32)),
        new Map(),
        async () => true,
        async () => [],
        () => {},
        Date.now,
        oauth,
      );
      handler = handlerWith(service);
      spyOn(logger, "warn").mockImplementation(() => {});
    });

    test("leads from a form without a token to the registration", async () => {
      const started = await submit({ name: "notes", url: "https://notes.example/mcp", token: "" });
      expect(panelOf(started)).toContain("https://auth.example/?state=state-1");
      expect(service.list(GUILD)).toEqual([]);
      const id = idIn(started);
      expect(payloads([(await send(`mcp:paste:${id}`)).showModal])).toContain(`mcp:answer:${id}`);

      const wrong = await paste(id, address("other"));
      expect(wrong.order[0]).toBe("deferUpdate");
      expect(noticeOf(wrong)).toContain(MCP_ERROR_MESSAGES.signin_wrong_address);
      expect(panelOf(wrong)).toContain("state=state-1");
      const denied = await paste(id, "http://127.0.0.1/?state=state-1&error=access_denied");
      expect(noticeOf(denied)).toContain(MCP_ERROR_MESSAGES.signin_denied);
      expect(panelOf(denied)).toContain("state=state-2");

      const done = await paste(id, address("state-2"));
      expect(panelOf(done)).toContain("サインインして、登録しました");
      expect(panelOf(done) + noticeOf(done)).not.toContain(SECRET);
      expect(service.list(GUILD)).toHaveLength(1);

      for (const late of [await paste(id, address("state-2")), await send(`mcp:paste:${id}`)]) {
        expect(noticeOf(late)).toContain(MCP_ERROR_MESSAGES.signin_expired);
        expect(panelOf(late)).toContain("notes.example");
      }
    });

    test("needs the permission of /config, and the user who started it", async () => {
      const started = await submit({ name: "notes", url: "https://notes.example/mcp", token: "" });
      const id = idIn(started);
      for (const fixture of [
        await send(`mcp:paste:${id}`, { manage: false }),
        await paste(id, address("state-1"), { manage: false }),
      ]) {
        expect(fixture.order).toEqual(["reply"]);
        expect(noticeOf(fixture)).toContain("サーバーの管理");
      }
      expect(noticeOf(await paste(id, address("state-1"), { user: "2" }))).toContain(
        MCP_ERROR_MESSAGES.signin_expired,
      );
      expect(service.list(GUILD)).toEqual([]);
    });

    test("replaces the account from the panel of the registration", async () => {
      const started = await submit({ name: "notes", url: "https://notes.example/mcp", token: "" });
      await paste(idIn(started), address("state-1"));
      const [{ server }] = service.list(GUILD);
      expect(noticeOf(await act("signin", server.id, { user: "2" }))).toContain(
        MCP_ERROR_MESSAGES.not_registrant,
      );
      const again = await act("signin", server.id);
      expect(again.order[0]).toBe("deferUpdate");
      expect(panelOf(again)).toContain("使える人");
      const done = await paste(idIn(again), address("state-2"));
      expect(panelOf(done)).toContain("サインインし直しました");
      expect(viewOf(server.id).server.signInId).not.toBe(server.signInId);
    });

    test("keeps a later sign-in on the panel when an earlier submit fails", async () => {
      for (const [failure, notice] of [
        [new McpClientError("unauthorized", 401), MCP_ERROR_MESSAGES.signin_expired],
        [new McpClientError("timeout"), MCP_ERROR_MESSAGES.timeout],
      ] as const) {
        const { slow, fast } = await race(
          () => failure,
          () => submit({ name: "first", url: "https://first.example/mcp", token: "" }),
          () => submit({ name: "second", url: "https://second.example/mcp", token: "" }),
        );
        const fastId = idIn(fast);
        expect(fastId).not.toBe("");
        expect(panelOf(slow)).toContain(`mcp:paste:${fastId}`);
        expect(noticeOf(slow)).toContain(notice);
      }
    });

    test("keeps a later sign-in on the panel when an earlier signInAgain fails", async () => {
      const started = await submit({ name: "notes", url: "https://notes.example/mcp", token: "" });
      await paste(idIn(started), address("state-1"));
      const [{ server }] = service.list(GUILD);
      for (const failure of [
        new McpClientError("unauthorized", 401),
        new McpClientError("timeout"),
      ]) {
        const { slow, fast } = await race(
          () => failure,
          () => act("signin", server.id),
          () => act("signin", server.id),
        );
        const fastId = idIn(fast);
        expect(fastId).not.toBe("");
        expect(panelOf(slow)).toContain(`mcp:paste:${fastId}`);
        expect(noticeOf(slow)).toContain(MCP_ERROR_MESSAGES.signin_expired);
      }
    });

    test("does not show a later link for users that changed after it", async () => {
      const started = await submit({ name: "notes", url: "https://notes.example/mcp", token: "" });
      await paste(idIn(started), address("state-1"));
      const [{ server }] = service.list(GUILD);
      const { slow, fast } = await race(
        () => new McpClientError("timeout"),
        () => act("signin", server.id),
        async () => {
          const later = await act("signin", server.id);
          await act("everyone", server.id);
          return later;
        },
      );
      expect(idIn(fast)).not.toBe("");
      expect(panelOf(slow)).not.toContain("mcp:paste:");
      expect(panelOf(slow)).toContain("サーバーの全員");
    });

    test("keeps a sign-in on the panel that started while an earlier code was exchanged", async () => {
      const first = await submit({ name: "first", url: "https://first.example/mcp", token: "" });
      let second = "";
      spyOn(oauth, "exchange").mockImplementationOnce(async () => {
        const input = { name: "second", url: "https://second.example/mcp", token: "" };
        second = idIn(await submit(input));
        return { accessToken: SECRET };
      });
      const late = await paste(idIn(first), address("state-1"));
      expect(second).not.toBe("");
      expect(panelOf(late)).toContain(`mcp:paste:${second}`);
      expect(noticeOf(late)).toContain(MCP_ERROR_MESSAGES.signin_expired);
      expect(service.list(GUILD)).toEqual([]);
    });

    test("shows the list when a submit fails while the same sign-in still waits", async () => {
      const started = await submit({ name: "notes", url: "https://notes.example/mcp", token: "" });
      const id = idIn(started);
      const failed = await submit({ name: "NOPE", url: "https://other.example/mcp", token: "" });
      expect(noticeOf(failed)).toContain(MCP_ERROR_MESSAGES.invalid_name);
      expect(panelOf(failed)).not.toContain("mcp:paste:");
      expect(panelOf(failed)).toContain("**登録** 0 / 5 件");
      expect(service.findSignIn(GUILD, OWNER, id)).not.toBeNull();
    });

    test("keeps the account when a wrong address cannot redraw the panel after a change", async () => {
      const logged = spyOn(logger, "error").mockImplementation(() => {});
      const started = await submit({ name: "notes", url: "https://notes.example/mcp", token: "" });
      await paste(idIn(started), address("state-1"));
      const [{ server }] = service.list(GUILD);
      const again = await act("signin", server.id);
      expect(panelOf(again)).toContain("state=state-2");
      await act("everyone", server.id);
      const id = idIn(again);
      const wrong = press(`mcp:answer:${id}`, {
        kind: "modal",
        fields: { address: address("other") },
      });
      wrong.editReply.mockImplementationOnce(async () => {
        throw new Error("Discord failed to redraw the panel");
      });
      await handler(wrong as unknown as Interaction);
      expect(logged).toHaveBeenCalledWith("MCP panel interaction failed", { errorType: "Error" });
      const last = await paste(id, address("state-2"));
      expect(noticeOf(last)).toContain(MCP_ERROR_MESSAGES.signin_wrong_address);
      expect(panelOf(last)).toContain("state=state-3");
      expect(viewOf(server.id).server.signInId).toBe(server.signInId);
    });
  });

  test("answers nothing while MCP is off", async () => {
    spyOn(logger, "warn").mockImplementation(() => {});
    const fixture = press("mcp:open");
    await handlerWith(undefined)(fixture as unknown as Interaction);
    expect(fixture.order).toEqual([]);
  });
});

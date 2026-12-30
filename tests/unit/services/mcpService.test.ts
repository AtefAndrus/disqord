import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, jest, mock, spyOn, test } from "bun:test";
import { McpServerRepository } from "../../../src/db/repositories/mcpServer";
import { applyMigrations } from "../../../src/db/schema";
import {
  type IMcpClient,
  McpClientError,
  type McpEndpoint,
  type McpToolDefinition,
} from "../../../src/llm/mcpClient";
import { CryptoService } from "../../../src/services/cryptoService";
import {
  describeMcpTool,
  type McpChange,
  McpService,
  summarizeMcpTool,
} from "../../../src/services/mcpService";
import { logger } from "../../../src/utils/logger";

const GUILD = "1";
const OWNER = "owner";

function tool(name: string, extra: Partial<McpToolDefinition> = {}): McpToolDefinition {
  return { name, description: `does ${name}`, inputSchema: { type: "object" }, ...extra };
}

describe("McpService", () => {
  let db: Database;
  let repository: McpServerRepository;
  let service: McpService;
  let managers: Set<string>;
  let tools: McpToolDefinition[];
  let opened: McpEndpoint[];
  let signals: (AbortSignal | undefined)[];
  let onOpen: () => void;
  let roles: Record<string, string[]> = {};
  const canManage = mock(async (_guildId: string, userId: string) => managers.has(userId));
  const fetchRoleIds = mock(async (_guildId: string, userId: string) => roles[userId] ?? []);

  function build(crypto: CryptoService | null = new CryptoService("12".repeat(32))): McpService {
    const client: IMcpClient = {
      open: async (endpoint, signal) => {
        opened.push(endpoint);
        signals.push(signal);
        onOpen();
        return { tools, callTool: mock(), close: async () => {} };
      },
    };
    return new McpService(
      repository,
      client,
      crypto,
      new Map([[GUILD, new Set(["http://mcp.internal:8080"])]]),
      canManage,
      fetchRoleIds,
      () => {},
    );
  }

  async function register(name = "docs", extra: object = {}): Promise<string> {
    const result = await service.register({
      guildId: GUILD,
      userId: OWNER,
      name,
      url: `https://${name}.example/mcp`,
      ...extra,
    });
    if (!("server" in result)) throw new Error(JSON.stringify(result));
    return result.server.id;
  }

  function change(serverId: string, extra: Partial<McpChange> = {}): McpChange {
    const version = repository.find(serverId)?.version ?? 0;
    return { guildId: GUILD, serverId, userId: OWNER, version, ...extra };
  }

  beforeEach(() => {
    db = new Database(":memory:");
    db.run("PRAGMA foreign_keys = ON");
    applyMigrations(db);
    repository = new McpServerRepository(db);
    managers = new Set([OWNER, "admin"]);
    roles = {};
    fetchRoleIds.mockClear();
    tools = [tool("search"), tool("write")];
    opened = [];
    signals = [];
    onOpen = () => {};
    service = build();
  });
  afterEach(() => db.close());

  describe("register", () => {
    test("stores every listed tool as unused, for the registrant alone", async () => {
      const id = await register();
      expect(service.get(GUILD, id)).toMatchObject({
        server: { name: "docs", registeredBy: OWNER, everyone: false, token: null, version: 1 },
        users: [],
        tools: [
          { name: "search", access: "unused", changed: false },
          { name: "write", access: "unused", changed: false },
        ],
      });
      expect(await service.grantsFor(GUILD, OWNER)).toEqual([]);
    });

    test.each([
      ["Docs", "https://a.example/", "invalid_name"],
      ["a_b", "https://a.example/", "invalid_name"],
      ["a".repeat(17), "https://a.example/", "invalid_name"],
      ["docs", "not a url", "invalid_url"],
      ["docs", "ftp://a.example/", "invalid_url"],
      ["docs", "http://a.example/", "invalid_url"],
      ["docs", "https://user@a.example/", "invalid_url"],
      ["docs", "https://:pass@a.example/", "invalid_url"],
      ["docs", "https://a.example/?key=1", "invalid_url"],
      ["docs", "https://a.example/?", "invalid_url"],
      ["docs", "https://a.example/#x", "invalid_url"],
    ] as const)("refuses %s at %s before connecting", async (name, url, error) => {
      expect(await service.register({ guildId: GUILD, userId: OWNER, name, url })).toEqual({
        error,
      });
      expect(opened).toEqual([]);
    });

    test("lifts the address check only for the origin and the guild the operator paired", async () => {
      await register("internal", { url: "http://mcp.internal:8080/mcp" });
      expect(opened[0]).toMatchObject({ allowPrivate: true });
      await register("public");
      expect(opened[1]).toMatchObject({ allowPrivate: false });
      expect(
        await service.register({
          guildId: "2",
          userId: OWNER,
          name: "other",
          url: "http://mcp.internal:8080/mcp",
        }),
      ).toEqual({ error: "invalid_url" });
      expect(
        await service.register({
          guildId: GUILD,
          userId: OWNER,
          name: "other",
          url: "http://mcp.internal:9090/mcp",
        }),
      ).toEqual({ error: "invalid_url" });
    });

    test("encrypts the token for its own row", async () => {
      const id = await register("docs", { token: " secret " });
      expect(opened[0].token).toBe("secret");
      const stored = repository.find(id);
      expect(JSON.stringify(stored)).not.toContain("secret");
      expect(await service.refresh(GUILD, id, OWNER)).toEqual({ excluded: 0 });
      expect(opened[1].token).toBe("secret");

      const other = await register("other", { token: "different" });
      db.run(`UPDATE mcp_servers SET encrypted_token = ?, iv = ?, auth_tag = ? WHERE id = ?`, [
        stored?.token?.ciphertext,
        stored?.token?.iv,
        stored?.token?.authTag,
        other,
      ] as string[]);
      expect(await service.refresh(GUILD, other, OWNER)).toEqual({ error: "token_unreadable" });
    });

    test("refuses a token without an encryption key, and accepts a server without one", async () => {
      service = build(null);
      expect(service.acceptsTokens).toBe(false);
      expect(
        await service.register({
          guildId: GUILD,
          userId: OWNER,
          name: "docs",
          url: "https://a.example/",
          token: "secret",
        }),
      ).toEqual({ error: "token_unsupported" });
      expect(opened).toEqual([]);
      await register("docs", { token: "  " });
    });

    test("needs the permission again after the connection", async () => {
      managers.delete(OWNER);
      const input = { guildId: GUILD, userId: OWNER, name: "docs", url: "https://a.example/" };
      expect(await service.register(input)).toEqual({ error: "not_permitted" });
      expect(opened).toEqual([]);
      managers.add(OWNER);
      onOpen = () => managers.delete(OWNER);
      expect(await service.register(input)).toEqual({ error: "not_permitted" });
      expect(repository.list(GUILD)).toEqual([]);
    });

    test("holds the count and the name also against a registration made meanwhile", async () => {
      for (const name of ["a", "b", "c", "d"]) await register(name);
      const input = { guildId: GUILD, userId: OWNER, url: "https://a.example/" };
      expect(await service.register({ ...input, name: "a" })).toEqual({ error: "name_taken" });
      expect(
        await Promise.all([
          service.register({ ...input, name: "e" }),
          service.register({ ...input, name: "f" }),
        ]),
      ).toMatchObject([{ server: { name: "e" } }, { error: "too_many_servers" }]);
      expect(await service.register({ ...input, name: "g" })).toEqual({
        error: "too_many_servers",
      });
    });

    test("reports why the connection failed, and logs no text of the server", async () => {
      const warn = spyOn(logger, "warn").mockImplementation(() => {});
      try {
        onOpen = () => {
          throw new McpClientError("unauthorized", 401);
        };
        const input = {
          guildId: GUILD,
          userId: OWNER,
          name: "docs",
          url: "https://a.example/",
          token: "wrong",
        };
        expect(await service.register(input)).toEqual({ error: "unauthorized" });
        onOpen = () => {
          throw new Error("private detail");
        };
        expect(await service.register(input)).toEqual({ error: "failed" });
        expect(warn.mock.calls.map(([, detail]) => detail)).toEqual([
          { failure: "unauthorized", status: 401 },
          { failure: "failed", status: undefined },
        ]);
        expect(repository.list(GUILD)).toEqual([]);
      } finally {
        warn.mockRestore();
      }
    });

    test("does not convert a name that is too long to show", async () => {
      const long = "\u200b".repeat(400_000);
      tools = [tool("search"), ...Array.from({ length: 199 }, (_, index) => tool(long + index))];
      const before = performance.now();
      const id = await register();
      expect(performance.now() - before).toBeLessThan(2_000);
      expect(service.get(GUILD, id)?.tools.map(({ name }) => name)).toEqual(["search"]);
    });

    test("leaves out the tools that a menu cannot tell apart, and says how many", async () => {
      tools = [
        tool("kept"),
        tool("same"),
        tool("same"),
        tool("hidden\u200b"),
        tool("hidden\\u200b"),
        tool(" "),
        tool("x".repeat(101)),
        // 96 characters, and 101 when the invisible one is written out.
        tool(`${"y".repeat(95)}\u200b`),
        tool("z".repeat(100)),
        tool("two words"),
        tool("two  words "),
        tool("caf\u00e9"),
        tool("cafe\u0301"),
        tool("lone\ud800"),
        tool("lone\ud801"),
        tool("huge", { description: "x".repeat(32_000) }),
        tool("large", { description: "x".repeat(31_900) }),
      ];
      const result = await service.register({
        guildId: GUILD,
        userId: OWNER,
        name: "docs",
        url: "https://a.example/",
      });
      if (!("server" in result)) throw new Error(JSON.stringify(result));
      expect(result.excluded).toBe(14);
      expect(service.get(GUILD, result.server.id)?.tools.map(({ name }) => name)).toEqual([
        "kept",
        "large",
        "z".repeat(100),
      ]);
    });

    test("refuses a server with more than 200 tools", async () => {
      tools = Array.from({ length: 201 }, (_, index) => tool(`t${index}`));
      const input = { guildId: GUILD, userId: OWNER, name: "docs", url: "https://a.example/" };
      expect(await service.register(input)).toEqual({ error: "too_many_tools" });
      tools.pop();
      expect(await service.register(input)).toMatchObject({ excluded: 0 });
    });
  });

  describe("changes", () => {
    test("are for the registrant alone, while removal is not", async () => {
      const id = await register();
      const access = new Map([["search", "read" as const]]);
      const users = { everyone: true, userIds: ["admin"], roleIds: [] };
      const admin = change(id, { userId: "admin" });
      expect(service.setUsers(admin, users)).toBe("not_registrant");
      expect(service.setAccess(admin, access)).toBe("not_registrant");
      expect(await service.refresh(GUILD, id, "admin")).toEqual({ error: "not_registrant" });
      expect(service.get(GUILD, id)).toMatchObject({ server: { everyone: false }, users: [] });

      expect(service.remove("2", id)).toBe(false);
      expect(service.remove(GUILD, id)).toBe(true);
      expect(service.get(GUILD, id)).toBeNull();
    });

    test("from a panel built before another change are refused", async () => {
      const id = await register();
      const old = change(id);
      expect(service.setUsers(old, { everyone: false, userIds: ["u"], roleIds: [] })).toBeNull();
      expect(service.setUsers(old, { everyone: true, userIds: [], roleIds: [] })).toBe("stale");
      expect(service.setAccess(old, new Map([["search", "read"]]))).toBe("stale");
      expect(service.setAccess(change(id, { guildId: "2" }), new Map())).toBe("stale");
      expect(service.setAccess(change(id), new Map([["gone", "read"]]))).toBe("stale");
      expect(service.setAccess(change("missing"), new Map())).toBe("stale");
      expect(service.get(GUILD, id)?.users).toEqual(["u"]);
    });

    test("count users and roles together against the limit of 25", async () => {
      const id = await register();
      const ids = (count: number): string[] => Array.from({ length: count }, (_, i) => `${i}`);
      const set = (users: number, roleCount: number) =>
        service.setUsers(change(id), {
          everyone: false,
          userIds: ids(users),
          roleIds: ids(roleCount),
        });
      expect(set(13, 13)).toBe("too_many_users");
      expect(set(0, 26)).toBe("too_many_users");
      expect(set(12, 13)).toBeNull();
      expect(service.get(GUILD, id)).toMatchObject({ users: ids(12), roles: ids(13) });
    });

    test("hold the limit of 25 users", async () => {
      const id = await register();
      const userIds = Array.from({ length: 26 }, (_, index) => `u${index}`);
      expect(service.setUsers(change(id), { everyone: false, userIds, roleIds: [] })).toBe(
        "too_many_users",
      );
      expect(
        service.setUsers(change(id), { everyone: false, userIds: userIds.slice(1), roleIds: [] }),
      ).toBeNull();
    });

    test("can use a tool without a card that the server declares as writing", async () => {
      tools = [tool("declared", { annotations: { readOnlyHint: false } })];
      const id = await register();
      expect(service.setAccess(change(id), new Map([["declared", "read"]]))).toBeNull();
      expect(await service.grantsFor(GUILD, OWNER)).toMatchObject([{ access: "read" }]);
    });

    test("take more definitions than go into a request, as long as their index fits", async () => {
      // About 5,000 tokens each, and a line in the index.
      const big = (name: string) => tool(name, { description: `Reads. ${"x".repeat(20_000)}` });
      tools = [big("a"), big("b")];
      const first = await register("a");
      tools = [big("c")];
      const second = await register("b");
      const both = new Map([
        ["a", "read" as const],
        ["b", "write" as const],
      ]);
      expect(service.setAccess(change(first), both)).toBeNull();
      expect(service.setAccess(change(second), new Map([["c", "read"]]))).toBeNull();
      expect(await service.grantsFor(GUILD, OWNER)).toHaveLength(3);
    });

    test("hold the size of the index over every server of the guild", async () => {
      const policy = { read: "read", write: "write" } as const;
      // About 60 tokens each in the index: 100 fit, and 200 do not, on one server or on two.
      tools = Array.from({ length: 100 }, (_, index) =>
        tool(`t${index}`, { description: "x".repeat(400) }),
      );
      const first = await register("a", { policy });
      const second = await register("b", { policy });
      const used = (id: string): number =>
        service.get(GUILD, id)?.tools.filter(({ access }) => access !== "unused").length ?? 0;
      expect([used(first), used(second)]).toEqual([100, 0]);
      const all = new Map(tools.map(({ name }) => [name, "write" as const]));
      expect(service.setAccess(change(second), all)).toBe("too_many_tokens");
      expect(used(second)).toBe(0);
      expect(service.setAccess(change(second), new Map([["t0", "write"]]))).toBeNull();
      const off = new Map(tools.map(({ name }) => [name, "unused" as const]));
      expect(service.setAccess(change(first), off)).toBeNull();
      expect(service.setAccess(change(second), all)).toBeNull();
    });
  });

  test("no tool takes the name of those that stand for all", () => {
    for (const [server, name] of [
      ["describe", "tools"],
      ["call", "tool"],
    ] as const) {
      const described = describeMcpTool(server, tool(name), "read");
      expect(described.name).toMatch(new RegExp(`^mcp_${server}_${name}_[0-9a-f]{6}$`));
    }
    expect(describeMcpTool("call", tool("tools"), "read").name).toBe("mcp_call_tools");
  });

  test("the size of the index is that of the whole list", async () => {
    const policy = { read: "read", write: "write" } as const;
    // Each line alone rounds down, so that the lines together are 40 tokens larger.
    tools = Array.from({ length: 160 }, (_, index) =>
      tool(`t${`${index}`.padStart(3, "0")}`, {
        description: "x".repeat(183),
        annotations: { readOnlyHint: true },
      }),
    );
    const input = { guildId: GUILD, userId: OWNER, name: "docs", url: "https://docs.example/mcp" };
    expect(await service.register({ ...input, policy })).toMatchObject({ policyDropped: true });
    tools = tools.slice(0, 150);
    const smaller = { ...input, name: "less", policy };
    expect(await service.register(smaller)).toMatchObject({ policyDropped: false });
  });

  describe("a policy", () => {
    test("counts a tool that does not say that it only reads as one that writes", async () => {
      tools = [
        tool("reads", { annotations: { readOnlyHint: true } }),
        tool("silent"),
        tool("writes", { annotations: { readOnlyHint: false } }),
      ];
      const id = await register("docs", { policy: { read: "read", write: "write" } });
      expect(service.get(GUILD, id)?.tools.map(({ name, access }) => [name, access])).toEqual([
        ["reads", "read"],
        ["silent", "write"],
        ["writes", "write"],
      ]);
      expect(await service.grantsFor(GUILD, "admin")).toEqual([]);
    });
  });

  test.each([
    ["Reads a page. Then more.", "Reads a page."],
    ["Reads pages, e.g. a wiki page. More.", "Reads pages, e.g. a wiki page."],
    ["Reads\n a\tpage\n\nMore.", "Reads a page"],
    ["ページを読む。詳しくは次のとおり。", "ページを読む。"],
    ["Version 1.2 of it", "Version 1.2 of it"],
    ["  ", undefined],
    [undefined, undefined],
  ])("the summary of %j is %j", (description, expected) => {
    expect(summarizeMcpTool(tool("a", { description }))).toBe(expected);
  });

  describe("refresh", () => {
    test("withdraws a chosen tool whose definition changed until it is chosen again", async () => {
      const inputSchema = {
        type: "object" as const,
        properties: { a: { type: "string", enum: ["y", "x"] }, b: { type: "string" } },
      };
      tools = [tool("kept", { inputSchema }), tool("edited"), tool("unchosen"), tool("dropped")];
      const id = await register();
      service.setAccess(
        change(id),
        new Map([
          ["kept", "read" as const],
          ["edited", "write" as const],
          ["dropped", "read" as const],
        ]),
      );
      const before = change(id);
      tools = [
        tool("edited", { description: "new" }),
        // The same definition with its keys in another order, at every depth.
        {
          inputSchema: {
            properties: { b: { type: "string" }, a: { enum: ["y", "x"], type: "string" } },
            type: "object",
          },
          description: "does kept",
          name: "kept",
        },
        tool("unchosen", { description: "new" }),
        tool("added"),
      ];
      expect(await service.refresh(GUILD, id, OWNER)).toEqual({ excluded: 0 });
      const rows = (): unknown =>
        service.get(GUILD, id)?.tools.map(({ name, access, changed }) => [name, access, changed]);
      expect(rows()).toEqual([
        ["added", "unused", false],
        ["edited", "unused", true],
        ["kept", "read", false],
        ["unchosen", "unused", false],
      ]);
      expect(service.setAccess(before, new Map([["edited", "write"]]))).toBe("stale");

      // It stays marked when it changes once more, and choosing it clears the mark.
      tools[0] = tool("edited", { description: "newer" });
      await service.refresh(GUILD, id, OWNER);
      expect(rows()).toContainEqual(["edited", "unused", true]);
      expect(service.setAccess(change(id), new Map([["edited", "write"]]))).toBeNull();
      expect(rows()).toContainEqual(["edited", "write", false]);
    });

    test("saves nothing when the server was removed while it was connecting", async () => {
      const id = await register();
      onOpen = () => service.remove(GUILD, id);
      expect(await service.refresh(GUILD, id, OWNER)).toEqual({ error: "stale" });
      expect(db.query("SELECT * FROM mcp_server_tools").all()).toEqual([]);
    });
  });

  describe("grants", () => {
    async function grantTo(userId: string) {
      return (await service.grantsFor(GUILD, userId)).map(({ serverName, tool: { name } }) => [
        serverName,
        name,
      ]);
    }

    test("follow the users of each server", async () => {
      const own = await register("own");
      const some = await register("some");
      const all = await register("all");
      await register("none");
      for (const id of [own, some, all])
        service.setAccess(change(id), new Map([["search", "read"]]));
      service.setUsers(change(some), { everyone: false, userIds: ["friend"], roleIds: [] });
      service.setUsers(change(all), { everyone: true, userIds: [], roleIds: [] });
      expect(await grantTo(OWNER)).toEqual([
        ["own", "search"],
        ["some", "search"],
        ["all", "search"],
      ]);
      expect(await grantTo("friend")).toEqual([
        ["some", "search"],
        ["all", "search"],
      ]);
      // An administrator is not a user of a server by that alone.
      expect(await grantTo("admin")).toEqual([["all", "search"]]);
      expect(await service.grantsFor("2", OWNER)).toEqual([]);
    });

    test("end when the registrant loses the permission or cannot be checked", async () => {
      const id = await register();
      service.setAccess(change(id), new Map([["search", "read"]]));
      const [grant] = await service.grantsFor(GUILD, OWNER);
      expect(await service.check(grant)).toBeNull();
      managers.clear();
      expect(await service.grantsFor(GUILD, OWNER)).toEqual([]);
      expect(await service.check(grant)).toBe("registrant_not_allowed");
      canManage.mockRejectedValueOnce(new Error("Unknown Member"));
      expect(await service.check(grant)).toBe("registrant_not_allowed");
    });

    test("end when Discord does not answer about the registrant within 5 seconds", async () => {
      const id = await register();
      service.setAccess(change(id), new Map([["search", "read"]]));
      const [grant] = await service.grantsFor(GUILD, OWNER);
      jest.useFakeTimers();
      try {
        canManage.mockImplementationOnce(() => new Promise(() => {}));
        const checked = service.check(grant);
        let settled = false;
        void checked.then(() => {
          settled = true;
        });
        jest.advanceTimersByTime(4_999);
        // Far more turns than the check takes to settle once its timer has fired.
        for (let turn = 0; turn < 100; turn++) await Promise.resolve();
        expect(settled).toBe(false);
        jest.advanceTimersByTime(1);
        expect(await checked).toBe("registrant_not_allowed");
      } finally {
        jest.useRealTimers();
      }
    });

    test("follow a withdrawal made while Discord is asked about the registrant", async () => {
      const id = await register();
      service.setUsers(change(id), { everyone: false, userIds: ["friend"], roleIds: [] });
      service.setAccess(change(id), new Map([["search", "read"]]));
      const [grant] = await service.grantsFor(GUILD, "friend");
      const during = (act: () => void): void => {
        canManage.mockImplementationOnce(async () => {
          act();
          return true;
        });
      };
      during(() => service.setAccess(change(id), new Map([["search", "unused"]])));
      expect(await service.check(grant)).toBe("tool_changed");
      service.setAccess(change(id), new Map([["search", "read"]]));
      during(() => service.setAccess(change(id), new Map([["search", "unused"]])));
      expect(await service.grantsFor(GUILD, "friend")).toEqual([]);
      service.setAccess(change(id), new Map([["search", "read"]]));
      during(() => service.setUsers(change(id), { everyone: false, userIds: [], roleIds: [] }));
      expect(await service.grantsFor(GUILD, "friend")).toEqual([]);
    });

    describe("by a role", () => {
      async function registerForRole(): Promise<string> {
        const id = await register();
        service.setUsers(change(id), { everyone: false, userIds: [], roleIds: ["r1", "r2"] });
        service.setAccess(change(id), new Map([["search", "read"]]));
        return id;
      }

      test("go to whoever has one of the roles, and end when the role is taken away", async () => {
        await registerForRole();
        roles = { friend: ["other", "r2"], stranger: ["other"] };
        expect(await grantTo("friend")).toEqual([["docs", "search"]]);
        expect(await grantTo("stranger")).toEqual([]);
        expect(fetchRoleIds.mock.calls).toEqual([
          [GUILD, "friend"],
          [GUILD, "stranger"],
        ]);
        const [grant] = await service.grantsFor(GUILD, "friend");
        expect(service.checkStored(grant)).toBeNull();
        fetchRoleIds.mockClear();
        expect(await service.check(grant)).toBeNull();
        expect(fetchRoleIds.mock.calls).toEqual([[GUILD, "friend"]]);
        // Another role of the server is as good as the first one.
        roles = { friend: ["r1"] };
        expect(await service.check(grant)).toBeNull();
        roles = { friend: ["other"] };
        expect(await service.check(grant)).toBe("user_not_allowed");
        expect(await grantTo("friend")).toEqual([]);
      });

      test("end when the registrant withdraws the role, also during the wait", async () => {
        const id = await registerForRole();
        roles = { friend: ["r1"] };
        const withdraw = (): unknown =>
          service.setUsers(change(id), { everyone: false, userIds: [], roleIds: ["r2"] });
        const [grant] = await service.grantsFor(GUILD, "friend");
        fetchRoleIds.mockImplementationOnce(async () => {
          withdraw();
          return ["r1"];
        });
        expect(await service.check(grant)).toBe("user_not_allowed");
        expect(service.checkStored(grant)).toBe("user_not_allowed");

        service.setUsers(change(id), { everyone: false, userIds: [], roleIds: ["r1"] });
        expect(service.checkStored(grant)).toBeNull();
        fetchRoleIds.mockImplementationOnce(async () => {
          withdraw();
          return ["r1"];
        });
        expect(await service.grantsFor(GUILD, "friend")).toEqual([]);
      });

      test("are judged by the roles of the last check, not by those of the offer", async () => {
        const id = await registerForRole();
        roles = { friend: ["r1", "r2"] };
        const [grant] = await service.grantsFor(GUILD, "friend");
        roles = { friend: ["r2"] };
        expect(await service.check(grant)).toBeNull();
        // While the connection opens, only the role is left that the user has lost.
        service.setUsers(change(id), { everyone: false, userIds: [], roleIds: ["r1"] });
        expect(service.checkStored(grant)).toBe("user_not_allowed");
        roles = { friend: ["r1"] };
        expect(await service.check(grant)).toBeNull();
        expect(service.checkStored(grant)).toBeNull();
      });

      test("go on when a role takes the place of the chosen user", async () => {
        const id = await registerForRole();
        service.setUsers(change(id), { everyone: false, userIds: ["friend"], roleIds: [] });
        const [grant] = await service.grantsFor(GUILD, "friend");
        roles = { friend: ["r1"] };
        service.setUsers(change(id), { everyone: false, userIds: [], roleIds: ["r1"] });
        expect(await service.check(grant)).toBeNull();
      });

      test("are not given when Discord does not tell the roles within 5 seconds", async () => {
        await registerForRole();
        roles = { friend: ["r1"] };
        const [grant] = await service.grantsFor(GUILD, "friend");
        jest.useFakeTimers();
        try {
          for (const [ask, refused] of [
            [() => service.check(grant), "user_not_allowed"],
            [() => service.grantsFor(GUILD, "friend"), []],
          ] as const) {
            fetchRoleIds.mockImplementationOnce(() => new Promise(() => {}));
            const asked: Promise<unknown> = ask();
            let settled = false;
            void asked.then(() => {
              settled = true;
            });
            jest.advanceTimersByTime(4_999);
            for (let turn = 0; turn < 100; turn++) await Promise.resolve();
            expect(settled).toBe(false);
            jest.advanceTimersByTime(1);
            expect(await asked).toEqual(refused);
          }
        } finally {
          jest.useRealTimers();
        }
        // One failure does not end the grant.
        expect(await service.check(grant)).toBeNull();
      });

      test("are not given when Discord does not tell the roles", async () => {
        await registerForRole();
        roles = { friend: ["r1"] };
        const [grant] = await service.grantsFor(GUILD, "friend");
        fetchRoleIds.mockRejectedValueOnce(new Error("Unknown Member"));
        expect(await service.check(grant)).toBe("user_not_allowed");
        fetchRoleIds.mockRejectedValueOnce(new Error("Unknown Member"));
        expect(await service.grantsFor(GUILD, "friend")).toEqual([]);
      });

      test("still need the permission of the registrant", async () => {
        await registerForRole();
        roles = { friend: ["r1"] };
        const [grant] = await service.grantsFor(GUILD, "friend");
        managers.clear();
        expect(await service.check(grant)).toBe("registrant_not_allowed");
        expect(await service.grantsFor(GUILD, "friend")).toEqual([]);
      });

      test("ask for the roles only when they decide", async () => {
        const id = await registerForRole();
        const [own] = await service.grantsFor(GUILD, OWNER);
        expect(await service.check(own)).toBeNull();
        service.setUsers(change(id), { everyone: false, userIds: ["friend"], roleIds: ["r1"] });
        const [friend] = await service.grantsFor(GUILD, "friend");
        expect(await service.check(friend)).toBeNull();
        service.setAccess(change(id), new Map([["search", "unused"]]));
        expect(await service.grantsFor(GUILD, "stranger")).toEqual([]);
        service.setUsers(change(id), { everyone: false, userIds: ["friend"], roleIds: [] });
        service.setAccess(change(id), new Map([["search", "read"]]));
        expect(await service.grantsFor(GUILD, "stranger")).toEqual([]);
        expect(fetchRoleIds).not.toHaveBeenCalled();
      });
    });

    test("read no definition that nobody chose, and none for a user without access", async () => {
      const id = await register();
      service.setAccess(change(id), new Map([["search", "read"]]));
      const listed = spyOn(repository, "listTools");
      try {
        expect(await service.grantsFor(GUILD, "stranger")).toEqual([]);
        expect(listed).not.toHaveBeenCalled();
        expect(await service.grantsFor(GUILD, OWNER)).toHaveLength(1);
        expect(listed.mock.results.map(({ value }) => (value as unknown[]).length)).toEqual([1, 1]);
        expect(repository.listTools(id)).toHaveLength(2);
      } finally {
        listed.mockRestore();
      }
    });

    test("connect with the stored token, and send nothing when it cannot be read", async () => {
      const id = await register("docs", { token: "secret" });
      service.setAccess(change(id), new Map([["search", "read"]]));
      const [grant] = await service.grantsFor(GUILD, OWNER);
      const { signal } = new AbortController();
      expect((await service.connect(grant, signal)).tools).toEqual(tools);
      expect(opened.at(-1)).toEqual({
        url: "https://docs.example/mcp",
        token: "secret",
        allowPrivate: false,
      });
      expect(signals.at(-1)).toBe(signal);
      const before = opened.length;
      await expect(
        build(new CryptoService("34".repeat(32))).connect(grant, signal),
      ).rejects.toMatchObject({ failure: "token_unreadable" });
      expect(opened).toHaveLength(before);
    });

    test("ask nothing of Discord for a user without a usable tool", async () => {
      await register();
      canManage.mockClear();
      expect(await service.grantsFor(GUILD, OWNER)).toEqual([]);
      expect(canManage).not.toHaveBeenCalled();
    });

    test("are refused after a change that concerns them, and only then", async () => {
      const id = await register();
      service.setUsers(change(id), { everyone: false, userIds: ["friend"], roleIds: [] });
      service.setAccess(change(id), new Map([["search", "read"]]));
      const [grant] = await service.grantsFor(GUILD, "friend");
      service.setAccess(change(id), new Map([["write", "write"]]));
      expect(service.checkStored(grant)).toBeNull();

      service.setAccess(change(id), new Map([["search", "write"]]));
      expect(service.checkStored(grant)).toBe("tool_changed");
      service.setAccess(change(id), new Map([["search", "read"]]));
      expect(service.checkStored(grant)).toBeNull();
      service.setUsers(change(id), { everyone: false, userIds: [], roleIds: [] });
      expect(service.checkStored(grant)).toBe("user_not_allowed");
      service.remove(GUILD, id);
      expect(service.checkStored(grant)).toBe("server_removed");
      await expect(service.connect(grant)).rejects.toMatchObject({ failure: "failed" });
    });
  });

  describe("comparison with the current definition", () => {
    async function granted() {
      const id = await register();
      service.setAccess(
        change(id),
        new Map([
          ["search", "read" as const],
          ["write", "write" as const],
        ]),
      );
      return { id, grant: (await service.grantsFor(GUILD, OWNER))[0] };
    }

    test("withdraws the changed tool and leaves the others", async () => {
      const { id, grant } = await granted();
      expect(service.compareWithCurrent(grant, tools)).toBeNull();
      const edited = tool("search", { description: "new" });
      const stored = (name: string, description: string): string =>
        `{"description":"${description}","inputSchema":{"type":"object"},"name":"${name}"}`;
      expect(service.compareWithCurrent(grant, [edited, tool("write")])).toBe("tool_changed");
      expect(service.get(GUILD, id)?.tools).toEqual([
        {
          name: "search",
          definition: stored("search", "new"),
          access: "unused",
          changed: true,
        },
        {
          name: "write",
          definition: stored("write", "does write"),
          access: "write",
          changed: false,
        },
      ]);
    });

    test("does not overwrite a definition that was chosen meanwhile", async () => {
      const { id, grant } = await granted();
      tools = [tool("search", { description: "newer" }), tool("write")];
      await service.refresh(GUILD, id, OWNER);
      service.setAccess(change(id), new Map([["search", "read"]]));
      const chosen = service.get(GUILD, id);
      expect(
        service.compareWithCurrent(grant, [tool("search", { description: "in between" })]),
      ).toBe("tool_changed");
      expect(service.get(GUILD, id)).toEqual(chosen);
    });

    test("takes no list longer than a registration may have", async () => {
      const { grant } = await granted();
      const list = Array.from({ length: 200 }, (_, index) => tool(index ? `t${index}` : "search"));
      expect(service.compareWithCurrent(grant, list)).toBeNull();
      expect(service.compareWithCurrent(grant, [...list, tool("more")])).toBe("tool_unavailable");
    });

    test("keeps the choice of a tool that is missing or listed twice", async () => {
      const { id, grant } = await granted();
      expect(service.compareWithCurrent(grant, [])).toBe("tool_unavailable");
      expect(service.compareWithCurrent(grant, [tool("search"), tool("search")])).toBe(
        "tool_unavailable",
      );
      expect(service.get(GUILD, id)?.tools[0].access).toBe("read");
    });
  });

  test("offers one tool when two names become the same for the model", async () => {
    const { name } = describeMcpTool("docs", tool("a b"), "read");
    tools = [tool("a b"), tool(name.replace("mcp_docs_", ""))];
    const id = await register();
    service.setAccess(change(id), new Map(tools.map((entry) => [entry.name, "read" as const])));
    expect(await service.grantsFor(GUILD, OWNER)).toHaveLength(1);
  });
});

describe("describeMcpTool", () => {
  test("keeps a name the model can use, and marks a changed one with a hash", () => {
    const names = ["search", "a.b", "a b", "検索", "x".repeat(60), `${"x".repeat(60)}y`].map(
      (name) => describeMcpTool("docs", tool(name), "read").name,
    );
    expect(names[0]).toBe("mcp_docs_search");
    expect(names[1]).toMatch(/^mcp_docs_a_b_[0-9a-f]{6}$/);
    for (const name of names) expect(name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    expect(new Set(names).size).toBe(names.length);
  });

  test("fills in a missing description, and says of a writing tool that it waits", () => {
    const silent = { name: "t", inputSchema: { type: "object" as const } };
    expect(describeMcpTool("docs", silent, "read").description).toBe(
      "docs の t。説明は提供されていない",
    );
    expect(describeMcpTool("docs", tool("t"), "read").description).toBe("does t");
    expect(describeMcpTool("docs", tool("t"), "write").description).toMatch(
      /^does t\n\nThis tool does not run now\..* only if the user approves it/,
    );
  });
});

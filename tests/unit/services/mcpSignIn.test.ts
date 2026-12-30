import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { McpServerRepository } from "../../../src/db/repositories/mcpServer";
import { applyMigrations } from "../../../src/db/schema";
import { McpClient } from "../../../src/llm/mcpClient";
import { McpOAuth } from "../../../src/llm/mcpOAuth";
import { CryptoService } from "../../../src/services/cryptoService";
import { type McpGrant, McpService, type McpSignInView } from "../../../src/services/mcpService";
import { createInFlightTracker } from "../../../src/utils/inFlight";
import { logger } from "../../../src/utils/logger";
import {
  approvedAddress,
  type FakeAuthServer,
  startFakeAuthServer,
} from "../../helpers/fakeAuthServer";
import { ECHO_TOOL } from "../../helpers/fakeMcpServer";

const GUILD = "1";
const OWNER = "owner";
const MINUTE = 60_000;

let auth: FakeAuthServer;
let db: Database;
let repository: McpServerRepository;
let service: McpService;
let managers: Set<string>;
let clock: number;
/** Runs before the MCP server answers. */
let beforeAnswer: ((method: string) => Promise<Response | undefined>) | undefined;
let warn: ReturnType<typeof spyOn<typeof logger, "warn">>;

function build(
  crypto: CryptoService | null = new CryptoService("12".repeat(32)),
  track: (work: Promise<unknown>) => void = () => {},
): McpService {
  const origins = new Set([new URL(auth.url).origin, new URL(auth.mcp.url).origin]);
  return new McpService(
    repository,
    new McpClient(),
    crypto,
    new Map([[GUILD, origins]]),
    async (_guildId, userId) => managers.has(userId),
    async () => [],
    track,
    () => clock,
  );
}

beforeEach(() => {
  beforeAnswer = undefined;
  auth = startFakeAuthServer({
    intercept: async (method) => beforeAnswer?.(method),
  });
  db = new Database(":memory:");
  db.run("PRAGMA foreign_keys = ON");
  applyMigrations(db);
  repository = new McpServerRepository(db);
  managers = new Set([OWNER]);
  clock = 1_800_000_000_000;
  service = build();
  warn = spyOn(logger, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  // Whatever happened, no secret reached the log.
  expect(JSON.stringify(warn.mock.calls)).not.toMatch(
    /access-|refresh-|private-code|private detail/,
  );
  warn.mockRestore();
  db.close();
  await auth.stop();
});

const register = (name = "notes") =>
  service.register({ guildId: GUILD, userId: OWNER, name, url: auth.mcp.url });

async function begin(name?: string): Promise<McpSignInView> {
  const result = await register(name);
  if (!("signIn" in result)) throw new Error(JSON.stringify(result));
  return result.signIn;
}

const complete = (signIn: McpSignInView, address = approvedAddress(signIn.url)) =>
  service.completeSignIn(GUILD, OWNER, signIn.id, address);

async function signedIn(): Promise<string> {
  const result = await complete(await begin());
  if (!("server" in result)) throw new Error(JSON.stringify(result));
  return result.server.id;
}

/** A registration whose tool is chosen, and the grant of that tool. */
async function granted(): Promise<{ id: string; grant: McpGrant }> {
  const id = await signedIn();
  const version = repository.find(id)?.version ?? 0;
  service.setAccess(
    { guildId: GUILD, serverId: id, userId: OWNER, version },
    new Map([[ECHO_TOOL.name, "read"]]),
  );
  const [grant] = await service.grantsFor(GUILD, OWNER);
  return { id, grant };
}

const again = async (id: string, version = repository.find(id)?.version ?? 0) =>
  service.signInAgain({ guildId: GUILD, serverId: id, userId: OWNER, version });

const lastToken = (): string | null | undefined => auth.mcp.headers.at(-1)?.get("authorization");
const refreshes = (): number =>
  auth.tokenRequests.filter(({ grant_type }) => grant_type === "refresh_token").length;
const failWith = (error: string) => () =>
  Response.json({ error, error_description: "private detail" }, { status: 400 });

/** Runs `step` while the next sign-in asks the servers. */
function duringNextStart(step: () => unknown): void {
  const prepare = McpOAuth.prototype.prepare;
  const spy = spyOn(McpOAuth.prototype, "prepare").mockImplementation(async function (
    this: McpOAuth,
    ...args
  ) {
    spy.mockRestore();
    await step();
    return prepare.apply(this, args);
  });
}

/** Runs `step` while the next connection to an MCP server waits for it. */
function duringNextOpen(step: () => unknown): void {
  const open = McpClient.prototype.open;
  const spy = spyOn(McpClient.prototype, "open").mockImplementation(async function (
    this: McpClient,
    ...args
  ) {
    spy.mockRestore();
    await step();
    return open.apply(this, args);
  });
}

describe("a registration without a token", () => {
  test("is stored only after the sign-in, with the tokens encrypted", async () => {
    const signIn = await begin();
    expect(signIn).toMatchObject({
      name: "notes",
      serverHost: new URL(auth.mcp.url).host,
      signInHost: new URL(auth.url).host,
      expiresAt: clock + 15 * MINUTE,
    });
    expect(signIn.current).toBeUndefined();
    expect(repository.list(GUILD)).toEqual([]);

    expect(await complete(signIn)).toMatchObject({ server: { name: "notes" }, excluded: 0 });
    const [view] = service.list(GUILD);
    expect(view).toMatchObject({
      server: { registeredBy: OWNER, everyone: false, signInId: expect.any(String) },
      signedOut: false,
      tools: [{ name: ECHO_TOOL.name, access: "unused" }],
    });
    expect(JSON.stringify(view)).not.toMatch(/access-1|refresh-1/);
    expect(service.findSignIn(GUILD, OWNER, signIn.id)).toBeNull();
  });

  test("asks for no sign-in when a token was given or none can be stored", async () => {
    const input = { guildId: GUILD, userId: OWNER, name: "notes", url: auth.mcp.url };
    expect(await service.register({ ...input, token: "wrong" })).toEqual({ error: "unauthorized" });
    service = build(null);
    expect(await register()).toEqual({ error: "token_unsupported" });
    expect(auth.registrations).toEqual([]);
  });

  test("says that a server without a usable sign-in is not supported", async () => {
    auth.metadata = { registration_endpoint: undefined };
    expect(await register()).toEqual({ error: "signin_unsupported" });
    expect(warn.mock.calls.at(-1)?.[1]).toEqual({
      stage: "start",
      failure: "signin_unsupported",
      status: undefined,
    });
  });

  test("does not offer a link that is too long for a panel", async () => {
    const endpoint = `${auth.url}/authorize`;
    auth.metadata = { authorization_endpoint: endpoint + "0".repeat(1_500) };
    expect(await register()).toHaveProperty("signIn");
    for (const rest of ["0".repeat(2_000), "(".repeat(600)]) {
      auth.metadata = { authorization_endpoint: endpoint + rest };
      expect(await register()).toEqual({ error: "signin_unsupported" });
    }
    auth.metadata = { authorization_endpoint: `${endpoint}(1)` };
    expect((await begin()).url).toContain("/authorize%281%29?");
  });
});

describe("the pasted address", () => {
  test("can be pasted again when it is not that of this sign-in", async () => {
    const signIn = await begin();
    const other = approvedAddress(signIn.url, { state: "other" });
    for (const address of [
      "hello",
      "",
      signIn.url,
      other,
      approvedAddress(signIn.url, { code: null }),
    ])
      expect(await complete(signIn, address)).toEqual({ error: "signin_wrong_address", signIn });
    expect(auth.tokenRequests).toEqual([]);
    // Some browsers leave out the scheme.
    const address = ` ${approvedAddress(signIn.url).replace("http://", "")}\n`;
    expect(await complete(signIn, address)).toHaveProperty("server");
  });

  test.each([
    ["a refusal", { code: null, error: "access_denied" }, "signin_denied"],
    ["another error", { code: null, error: "server_error" }, "signin_failed"],
    ["no issuer", { iss: null }, "signin_failed"],
    ["another issuer", { iss: "https://other.example" }, "signin_failed"],
  ])("with %s leads to a new link, and no code is sent", async (_name, changes, error) => {
    const signIn = await begin();
    const result = await complete(signIn, approvedAddress(signIn.url, changes));
    if (!("signIn" in result) || !result.signIn) throw new Error(JSON.stringify(result));
    expect(result).toMatchObject({ error, signIn: { id: signIn.id, name: "notes" } });
    expect(auth.tokenRequests).toEqual([]);
    expect(await complete(signIn)).toMatchObject({ error: "signin_wrong_address" });
    expect(await complete(result.signIn)).toHaveProperty("server");
  });

  test("is exchanged once when it is sent twice", async () => {
    const signIn = await begin();
    const results = await Promise.all([complete(signIn), complete(signIn)]);
    expect(results).toMatchObject([{ server: {} }, { error: "signin_expired" }]);
    expect(auth.tokenRequests).toHaveLength(1);
  });

  test("works for 15 minutes, for the last sign-in of the same user alone", async () => {
    const first = await begin();
    const second = await begin("other");
    expect(await complete(first)).toEqual({ error: "signin_expired" });
    for (const [guildId, userId] of [
      [GUILD, "2"],
      ["2", OWNER],
    ])
      expect(
        await service.completeSignIn(guildId, userId, second.id, approvedAddress(second.url)),
      ).toEqual({ error: "signin_expired" });
    clock += 15 * MINUTE;
    expect(await complete(second)).toEqual({ error: "signin_expired" });
    expect(auth.tokenRequests).toEqual([]);
  });

  test("works for the sign-in that started last, also when it was ready first", async () => {
    let second: McpSignInView | undefined;
    duringNextStart(async () => {
      second = await begin("other");
    });
    expect(await register()).toEqual({ error: "signin_expired" });
    if (!second) throw new Error("not started");
    expect(await complete(second)).toMatchObject({ server: { name: "other" } });
  });

  test("keeps the later link when the first connection of an earlier start is slow", async () => {
    let later: McpSignInView | undefined;
    duringNextOpen(async () => {
      later = await begin("other");
    });
    expect(await register()).toEqual({ error: "signin_expired" });
    if (!later) throw new Error("not started");
    expect(await complete(later)).toMatchObject({ server: { name: "other" } });
  });

  test("expires an earlier start after a later sign-in completed during its preparation", async () => {
    duringNextStart(async () => {
      const later = await begin("other");
      expect(await complete(later)).toMatchObject({ server: { name: "other" } });
    });
    expect(await register()).toEqual({ error: "signin_expired" });
  });

  test("expires an earlier signInAgain when a later one completed during its tool list", async () => {
    const firstId = await signedIn();
    const secondStarted = await complete(await begin("other"));
    if (!("server" in secondStarted)) throw new Error(JSON.stringify(secondStarted));
    const secondId = secondStarted.server.id;
    let completed: Awaited<ReturnType<typeof complete>> | undefined;
    let laterError: string | undefined;
    duringNextOpen(async () => {
      const later = await again(secondId);
      if ("signIn" in later) completed = await complete(later.signIn);
      else laterError = later.error;
    });
    expect(await again(firstId)).toEqual({ error: "signin_expired" });
    expect(laterError).toBeUndefined();
    expect(completed).toMatchObject({ server: { id: secondId } });
  });

  test("leaves an earlier link usable when a later start fails before offering one", async () => {
    const first = await begin();
    auth.metadata = { registration_endpoint: undefined };
    expect(await register("other")).toEqual({ error: "signin_unsupported" });
    auth.metadata = {};
    expect(await complete(first)).toMatchObject({ server: { name: "notes" } });
  });

  test("keeps the link of an earlier start when a later one fails while it prepares", async () => {
    let later: Awaited<ReturnType<typeof register>> | undefined;
    duringNextStart(async () => {
      auth.metadata = { registration_endpoint: undefined };
      later = await register("other");
      auth.metadata = {};
    });
    const earlier = await register("notes");
    expect(later).toEqual({ error: "signin_unsupported" });
    if (!("signIn" in earlier)) throw new Error(JSON.stringify(earlier));
    expect(await complete(earlier.signIn)).toMatchObject({ server: { name: "notes" } });
  });

  test("keeps the link of an earlier start when a later one fails in its first connection", async () => {
    let later: Awaited<ReturnType<typeof register>> | undefined;
    duringNextOpen(async () => {
      auth.metadata = { registration_endpoint: undefined };
      later = await register("other");
      auth.metadata = {};
    });
    const earlier = await register("notes");
    expect(later).toEqual({ error: "signin_unsupported" });
    if (!("signIn" in earlier)) throw new Error(JSON.stringify(earlier));
    expect(await complete(earlier.signIn)).toMatchObject({ server: { name: "notes" } });
  });

  test("works while other users sign in as well", async () => {
    managers.add("2");
    const input = { guildId: GUILD, userId: "2", name: "other", url: auth.mcp.url };
    const other = await service.register(input);
    if (!("signIn" in other)) throw new Error("no sign-in");
    expect(await complete(await begin())).toHaveProperty("server");
    const { id, url } = other.signIn;
    expect(await service.completeSignIn(GUILD, "2", id, approvedAddress(url))).toMatchObject({
      server: { registeredBy: "2" },
    });
  });

  test("saves nothing when another sign-in started during the exchange", async () => {
    const signIn = await begin();
    const newTokens = { access_token: "access-x", token_type: "Bearer" };
    auth.accepted.add("access-x");
    auth.answer = async () => {
      await begin("other");
      return Response.json(newTokens);
    };
    expect(await complete(signIn)).toEqual({ error: "signin_expired" });
    expect(repository.list(GUILD)).toEqual([]);
  });

  test.each(["invalid_grant", "invalid_client"])(
    "that fails with %s leaves the sign-in that started in the meantime",
    async (error) => {
      const signIn = await begin();
      const started: McpSignInView[] = [];
      auth.answer = async () => {
        started.push(await begin("other"));
        return failWith(error)();
      };
      const result = await complete(signIn);
      expect(result).toHaveProperty("error");
      expect(result).not.toHaveProperty("signIn");
      auth.answer = undefined;
      expect(await complete(started[0])).toMatchObject({ server: { name: "other" } });
    },
  );

  test("starts over when the server forgot the client, and tries again otherwise", async () => {
    const signIn = await begin();
    auth.answer = failWith("invalid_grant");
    const result = await complete(signIn);
    if (!("signIn" in result) || !result.signIn) throw new Error(JSON.stringify(result));
    expect(result.error).toBe("signin_failed");
    auth.answer = failWith("invalid_client");
    expect(await complete(result.signIn)).toEqual({ error: "signin_rejected" });
    // The first one is the refusal that led to the sign-in.
    expect(warn.mock.calls.slice(1).map(([, detail]) => detail)).toEqual([
      { stage: "exchange", failure: "signin_failed", status: 400 },
      { stage: "exchange", failure: "signin_rejected", status: 400 },
    ]);
    expect(service.findSignIn(GUILD, OWNER, signIn.id)).toBeNull();
  });

  test("needs the permission, a free name, and a working token at the end", async () => {
    const signIn = await begin();
    auth.answer = () => Response.json({ access_token: "refused", token_type: "Bearer" });
    const result = await complete(signIn);
    if (!("signIn" in result) || !result.signIn) throw new Error(JSON.stringify(result));
    expect(result.error).toBe("unauthorized");
    auth.answer = undefined;
    managers.clear();
    expect(await complete(result.signIn)).toEqual({ error: "not_permitted" });
    expect(repository.list(GUILD)).toEqual([]);

    managers.add(OWNER);
    const late = await begin();
    repository.insert({
      id: "x",
      guildId: GUILD,
      name: "notes",
      url: "https://a.example/",
      registeredBy: "2",
      everyone: false,
      token: null,
      signInId: null,
      version: 1,
      createdAt: 1,
    });
    expect(await complete(late)).toEqual({ error: "name_taken" });
  });
});

describe("a stored sign-in", () => {
  test("is renewed once before a connection when less than 5 minutes are left", async () => {
    const { id, grant } = await granted();
    clock += 55 * MINUTE;
    await service.connect(grant);
    expect(lastToken()).toBe("Bearer access-1");
    expect(refreshes()).toBe(0);
    clock += 1;
    await Promise.all([service.connect(grant), service.connect(grant)]);
    expect(lastToken()).toBe("Bearer access-2");
    expect(refreshes()).toBe(1);
    // The same account, so the tools stay usable.
    expect(await service.check(grant)).toBeNull();
    clock += 56 * MINUTE;
    service = build();
    await service.connect(grant);
    expect(auth.tokenRequests.at(-1)?.refresh_token).toBe("refresh-2");
    expect(service.get(GUILD, id)?.signedOut).toBe(false);
  });

  test("is renewed after the server refuses the token, but not a token just received", async () => {
    const { id, grant } = await granted();
    auth.accepted.clear();
    await expect(service.connect(grant)).rejects.toMatchObject({ failure: "unauthorized" });
    expect(refreshes()).toBe(0);
    clock += MINUTE;
    await service.connect(grant);
    expect(lastToken()).toBe("Bearer access-2");
    expect(refreshes()).toBe(1);

    clock += MINUTE;
    auth.accepted.clear();
    auth.answer = () => Response.json({ access_token: "refused", token_type: "Bearer" });
    await expect(service.connect(grant)).rejects.toMatchObject({ failure: "unauthorized" });
    expect(refreshes()).toBe(2);
    expect(service.get(GUILD, id)?.signedOut).toBe(false);
  });

  test("counts the age of its first token from the time it arrived", async () => {
    beforeAnswer = async (method) => {
      if (method === "tools/list") {
        beforeAnswer = undefined;
        clock += MINUTE / 2;
      }
      return undefined;
    };
    const { grant } = await granted();
    clock += MINUTE / 2;
    auth.accepted.clear();
    await service.connect(grant);
    expect(lastToken()).toBe("Bearer access-2");
  });

  test("is renewed after a refused call, which is not repeated", async () => {
    const { grant } = await granted();
    const connection = await service.connect(grant);
    clock += MINUTE;
    auth.accepted.clear();
    auth.mcp.received.length = 0;
    await expect(connection.callTool(grant.tool, {}, { timeoutMs: 5_000 })).rejects.toMatchObject({
      failure: "unauthorized",
    });
    expect(auth.mcp.received).toEqual(["tools/call"]);
    expect(refreshes()).toBe(1);
    await service.connect(grant);
    expect(lastToken()).toBe("Bearer access-2");
    expect(refreshes()).toBe(1);
  });

  test("is renewed once for two connections that used the same token", async () => {
    const { grant } = await granted();
    const connections = [await service.connect(grant), await service.connect(grant)];
    clock += MINUTE;
    auth.accepted.clear();
    auth.mcp.received.length = 0;
    for (const connection of connections)
      await expect(connection.callTool(grant.tool, {}, { timeoutMs: 5_000 })).rejects.toMatchObject(
        { failure: "unauthorized" },
      );
    expect(auth.mcp.received).toEqual(["tools/call", "tools/call"]);
    expect(refreshes()).toBe(1);
  });

  test("is not renewed after a failure other than a refusal", async () => {
    const { grant } = await granted();
    const connection = await service.connect(grant);
    clock += MINUTE;
    beforeAnswer = async () => new Response("private detail", { status: 503 });
    await expect(connection.callTool(grant.tool, {}, { timeoutMs: 5_000 })).rejects.toMatchObject({
      failure: "failed",
    });
    await expect(service.connect(grant)).rejects.toMatchObject({ failure: "failed" });
    expect(refreshes()).toBe(0);
  });

  test("is not renewed again in the use whose first refresh failed", async () => {
    const { grant } = await granted();
    clock += 56 * MINUTE;
    auth.answer = () => new Response(null, { status: 503 });
    const connection = await service.connect(grant);
    expect(refreshes()).toBe(1);
    auth.accepted.clear();
    const unauthorized = { failure: "unauthorized" };
    await expect(connection.callTool(grant.tool, {}, { timeoutMs: 5_000 })).rejects.toMatchObject(
      unauthorized,
    );
    expect(refreshes()).toBe(1);
    await expect(service.connect(grant)).rejects.toMatchObject(unauthorized);
    expect(refreshes()).toBe(2);
    auth.answer = undefined;
    await service.connect(grant);
    expect(lastToken()).toBe("Bearer access-2");
  });

  test("ends when the server rejects it, and keeps the tools and a ciphertext", async () => {
    const { id, grant } = await granted();
    clock += 56 * MINUTE;
    auth.answer = failWith("invalid_grant");
    expect(service.checkStored(grant)).toBeNull();
    await expect(service.connect(grant)).rejects.toMatchObject({ failure: "signin_required" });
    await expect(service.connect(grant)).rejects.toMatchObject({ failure: "signin_required" });
    expect(refreshes()).toBe(1);
    // The first one is the refusal that led to the sign-in.
    expect(warn.mock.calls.slice(1).map(([, detail]) => detail)).toEqual([
      { serverId: id, failure: "signin_rejected", status: 400 },
    ]);
    // Also for a reply that connected before, whose token the MCP server still accepts.
    expect(await service.check(grant)).toBe("signin_required");
    expect(service.get(GUILD, id)).toMatchObject({
      server: { token: { ciphertext: expect.any(String) } },
      signedOut: true,
      tools: [{ access: "read" }],
    });
    expect(await service.grantsFor(GUILD, OWNER)).toHaveLength(1);
    expect(await service.refresh(GUILD, id, OWNER)).toEqual({ error: "signin_required" });
  });

  test("outlives a failure of the authorization server", async () => {
    const { id, grant } = await granted();
    auth.answer = () => new Response("private detail", { status: 503 });
    clock += 56 * MINUTE;
    await service.connect(grant);
    expect(lastToken()).toBe("Bearer access-1");
    clock += 4 * MINUTE;
    await expect(service.connect(grant)).rejects.toMatchObject({ failure: "failed" });
    expect(service.get(GUILD, id)?.signedOut).toBe(false);
    auth.answer = undefined;
    await service.connect(grant);
    expect(lastToken()).toBe("Bearer access-2");
  });

  test("does not connect with a token that ended during a refresh that failed", async () => {
    const { grant } = await granted();
    clock += 59 * MINUTE;
    auth.answer = () => {
      clock += MINUTE;
      return new Response(null, { status: 503 });
    };
    const before = auth.mcp.headers.length;
    await expect(service.connect(grant)).rejects.toMatchObject({ failure: "failed" });
    expect(auth.mcp.headers).toHaveLength(before);
  });

  test.each([
    ["its end", () => (clock += MINUTE)],
    ["a refusal", () => auth.accepted.clear()],
  ])("without a refresh token lasts until %s", async (_name, end) => {
    auth.accepted.add("only");
    auth.answer = () =>
      Response.json({ access_token: "only", token_type: "Bearer", expires_in: 3600 });
    const { id, grant } = await granted();
    clock += 59 * MINUTE;
    await service.connect(grant);
    expect(service.get(GUILD, id)?.signedOut).toBe(false);
    end();
    await expect(service.connect(grant)).rejects.toMatchObject({ failure: "signin_required" });
    expect(service.get(GUILD, id)?.signedOut).toBe(true);
    expect(refreshes()).toBe(0);
  });

  test("saves the new tokens also when the reply that needed them was stopped", async () => {
    const { grant } = await granted();
    clock += 56 * MINUTE;
    const stop = new AbortController();
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    auth.answer = async () => {
      asked.resolve();
      await answer.promise;
      auth.accepted.add("access-late");
      return Response.json({ access_token: "access-late", token_type: "Bearer" });
    };
    const connecting = service.connect(grant, stop.signal);
    await asked.promise;
    stop.abort();
    await expect(connecting).rejects.toMatchObject({ failure: "cancelled" });
    answer.resolve();
    await service.connect(grant);
    expect(lastToken()).toBe("Bearer access-late");
    expect(refreshes()).toBe(1);
  });

  test("logs a failure to save a refreshed token, and still connects with the old one", async () => {
    const { id, grant } = await granted();
    clock += 56 * MINUTE;
    warn.mockClear();
    db.run("PRAGMA query_only = ON");
    try {
      await service.connect(grant);
      expect(lastToken()).toBe("Bearer access-1");
      expect(warn.mock.calls).toEqual([
        ["Saving the token of an MCP server failed", { serverId: id, errorType: "SQLiteError" }],
      ]);
    } finally {
      db.run("PRAGMA query_only = OFF");
    }
  });

  test("keeps a stopped connection's refresh alive until its tokens are saved at shutdown", async () => {
    const { id, grant } = await granted();
    clock += 56 * MINUTE;
    const tracker = createInFlightTracker();
    service = build(new CryptoService("12".repeat(32)), tracker.track);
    const before = repository.find(id)?.token;
    const stop = new AbortController();
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    auth.answer = async () => {
      asked.resolve();
      await answer.promise;
      auth.accepted.add("access-late");
      return Response.json({ access_token: "access-late", token_type: "Bearer" });
    };
    const connecting = service.connect(grant, stop.signal);
    await asked.promise;
    stop.abort();
    await expect(connecting).rejects.toMatchObject({ failure: "cancelled" });
    let drained: number | undefined;
    const draining = tracker.drain(8_000).then((count) => {
      drained = count;
      return count;
    });
    await Bun.sleep(5);
    expect(drained).toBeUndefined();
    answer.resolve();
    expect(await draining).toBe(0);
    expect(repository.find(id)?.token).not.toEqual(before);
    await service.connect(grant);
    expect(lastToken()).toBe("Bearer access-late");
    expect(refreshes()).toBe(1);
  });

  test("tracks one refresh shared by two connections", async () => {
    const { grant } = await granted();
    clock += 56 * MINUTE;
    const tracker = createInFlightTracker();
    let tracked = 0;
    service = build(new CryptoService("12".repeat(32)), (work) => {
      tracked += 1;
      tracker.track(work);
    });
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    auth.answer = async () => {
      asked.resolve();
      await answer.promise;
      return Response.json({ access_token: "access-shared", token_type: "Bearer" });
    };
    auth.accepted.add("access-shared");
    const connections = [service.connect(grant), service.connect(grant)];
    await asked.promise;
    answer.resolve();
    await Promise.all(connections);
    expect(refreshes()).toBe(1);
    expect(tracked).toBe(1);
    expect(await tracker.drain(8_000)).toBe(0);
  });

  test("cannot be read as a fixed token, which an earlier version would send", async () => {
    const { grant } = await granted();
    db.run("UPDATE mcp_servers SET sign_in_id = NULL");
    const before = auth.mcp.headers.length;
    await expect(service.connect({ ...grant, signInId: null })).rejects.toMatchObject({
      failure: "token_unreadable",
    });
    expect(auth.mcp.headers).toHaveLength(before);
  });
});

test("a ciphertext moved to another registration cannot be read", async () => {
  const { id, grant } = await granted();
  expect(await complete(await begin("other"))).toHaveProperty("server");
  const other = repository.list(GUILD).find((server) => server.id !== id);
  if (!other?.token) throw new Error("not registered");
  expect(repository.replaceToken(id, repository.find(id)?.token?.iv ?? "", other.token)).toBe(true);
  await expect(service.connect(grant)).rejects.toMatchObject({ failure: "token_unreadable" });
  expect(service.get(GUILD, id)?.signedOut).toBe(false);
});

describe("signing in again", () => {
  test("replaces the account, keeps the choices, and ends what the old account was asked", async () => {
    const { id, grant } = await granted();
    const result = await again(id);
    if (!("signIn" in result)) throw new Error(result.error);
    expect(result.signIn.current?.server.id).toBe(id);
    expect(await service.check(grant)).toBeNull();

    expect(await complete(result.signIn)).toMatchObject({ server: { id } });
    expect(service.get(GUILD, id)?.tools).toMatchObject([{ access: "read", changed: false }]);
    expect(service.checkStored(grant)).toBe("signin_changed");
    const [current] = await service.grantsFor(GUILD, OWNER);
    expect(await service.check(current)).toBeNull();
    await service.connect(current);
    expect(lastToken()).toBe("Bearer access-2");

    // The old connection's list is not taken for that of the new account.
    const edited = { ...ECHO_TOOL, description: "of the old account" };
    service.compareWithCurrent(grant, [edited]);
    expect(service.checkStored(current)).toBeNull();
  });

  test("takes in the tools that the new account lists", async () => {
    const { id } = await granted();
    const result = await again(id);
    if (!("signIn" in result)) throw new Error(result.error);
    auth.mcp.tools = [{ ...ECHO_TOOL, description: "of the new account" }];
    expect(await complete(result.signIn)).toHaveProperty("server");
    expect(service.get(GUILD, id)?.tools).toMatchObject([{ access: "unused", changed: true }]);
  });

  test("works after the sign-in ended, and when the server lists its tools to anyone", async () => {
    const { id, grant } = await granted();
    clock += 60 * MINUTE;
    auth.answer = failWith("invalid_grant");
    await expect(service.connect(grant)).rejects.toMatchObject({ failure: "signin_required" });
    auth.answer = undefined;
    // Stands for a request without a token.
    auth.accepted.add("");
    const result = await again(id);
    if (!("signIn" in result)) throw new Error(result.error);
    expect(service.get(GUILD, id)?.signedOut).toBe(true);
    await complete(result.signIn);
    expect(service.get(GUILD, id)?.signedOut).toBe(false);
  });

  test("is not saved for people or tools that its panel did not show", async () => {
    const { id } = await granted();
    const before = repository.find(id);
    const result = await again(id);
    if (!("signIn" in result)) throw new Error(result.error);
    service.setUsers(
      { guildId: GUILD, serverId: id, userId: OWNER, version: before?.version ?? 0 },
      { everyone: true, userIds: [], roleIds: [] },
    );
    const refused = await complete(result.signIn);
    if (!("signIn" in refused) || !refused.signIn) throw new Error(JSON.stringify(refused));
    expect(refused).toMatchObject({
      error: "signin_sharing_changed",
      signIn: { current: { server: { everyone: true } } },
    });
    expect(repository.find(id)?.token).toEqual(before?.token ?? null);
    expect(await complete(refused.signIn)).toHaveProperty("server");
    const signInId = repository.find(id)?.signInId;
    expect(signInId).toEqual(expect.any(String));
    expect(signInId).not.toBe(before?.signInId);
  });

  test("is saved after a change that its panel already showed", async () => {
    const { id } = await granted();
    duringNextStart(() => {
      const version = repository.find(id)?.version ?? 0;
      service.setUsers(
        { guildId: GUILD, serverId: id, userId: OWNER, version },
        { everyone: true, userIds: [], roleIds: [] },
      );
    });
    const result = await again(id);
    if (!("signIn" in result)) throw new Error(result.error);
    expect(result.signIn.current?.server.everyone).toBe(true);
    expect(await complete(result.signIn)).toHaveProperty("server");
  });

  test("is for the registrant, from a current panel", async () => {
    const id = await signedIn();
    const version = repository.find(id)?.version ?? 0;
    const change = { guildId: GUILD, serverId: id, userId: OWNER, version };
    expect(await service.signInAgain({ ...change, userId: "2" })).toEqual({
      error: "not_registrant",
    });
    expect(await service.signInAgain({ ...change, version: version + 1 })).toEqual({
      error: "stale",
    });
    expect(await service.signInAgain({ ...change, guildId: "2" })).toEqual({ error: "stale" });
    const result = await again(id);
    if (!("signIn" in result)) throw new Error(result.error);
    service.remove(GUILD, id);
    expect(await complete(result.signIn)).toEqual({ error: "stale" });
  });

  test("is not overwritten by a refresh of the old account", async () => {
    const { id, grant } = await granted();
    const result = await again(id);
    if (!("signIn" in result)) throw new Error(result.error);
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    auth.answer = async (form) => {
      const token = form.get("grant_type") === "refresh_token" ? "access-old" : "access-new";
      auth.accepted.add(token);
      if (token === "access-old") {
        asked.resolve();
        await answer.promise;
      }
      return Response.json({ access_token: token, token_type: "Bearer" });
    };
    clock += MINUTE;
    auth.accepted.clear();
    const connecting = service.connect(grant);
    await asked.promise;
    expect(await complete(result.signIn)).toHaveProperty("server");
    answer.resolve();
    await connecting;
    expect(lastToken()).toBe("Bearer access-new");
    const [current] = await service.grantsFor(GUILD, OWNER);
    await service.connect(current);
    expect(lastToken()).toBe("Bearer access-new");
  });

  test.each([
    ["fails", () => new Response(null, { status: 503 })],
    ["is rejected", failWith("invalid_grant")],
  ])("is not held up or ended by a refresh of the old account that %s", async (_name, end) => {
    const { id, grant } = await granted();
    clock += 56 * MINUTE;
    const result = await again(id);
    if (!("signIn" in result)) throw new Error(result.error);
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    auth.answer = async (form) => {
      if (form.get("refresh_token") === "refresh-1") {
        asked.resolve();
        await answer.promise;
        return end();
      }
      const name = form.has("refresh_token") ? "new-2" : "new-1";
      auth.accepted.add(name);
      // Ends so soon that the next connection renews it.
      const expires = name === "new-1" ? 60 : 3600;
      return Response.json({
        access_token: name,
        refresh_token: `of ${name}`,
        token_type: "Bearer",
        expires_in: expires,
      });
    };
    const connecting = service.connect(grant);
    await asked.promise;
    expect(await complete(result.signIn)).toHaveProperty("server");
    const [current] = await service.grantsFor(GUILD, OWNER);
    await service.connect(current);
    expect(lastToken()).toBe("Bearer new-2");
    answer.resolve();
    await connecting;
    expect(lastToken()).toBe("Bearer new-2");
    expect(service.get(GUILD, id)?.signedOut).toBe(false);
  });

  test("is not renewed or ended by a refused call of the old sign-in with the same token", async () => {
    const { id, grant } = await granted();
    const connection = await service.connect(grant);
    const result = await again(id);
    if (!("signIn" in result)) throw new Error(result.error);
    auth.answer = () => Response.json({ access_token: "access-1", token_type: "Bearer" });
    expect(await complete(result.signIn)).toHaveProperty("server");
    clock += MINUTE;
    auth.accepted.clear();
    await expect(connection.callTool(grant.tool, {}, { timeoutMs: 5_000 })).rejects.toMatchObject({
      failure: "unauthorized",
    });
    expect(refreshes()).toBe(0);
    expect(service.get(GUILD, id)?.signedOut).toBe(false);
  });

  test("is not given the tools that the old account listed", async () => {
    const { id } = await granted();
    const result = await again(id);
    if (!("signIn" in result)) throw new Error(result.error);
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    beforeAnswer = async (method) => {
      if (method !== "tools/list") return undefined;
      beforeAnswer = undefined;
      asked.resolve();
      await answer.promise;
      auth.mcp.tools = [];
      return undefined;
    };
    const listing = service.refresh(GUILD, id, OWNER);
    await asked.promise;
    expect(await complete(result.signIn)).toHaveProperty("server");
    answer.resolve();
    expect(await listing).toEqual({ error: "stale" });
    expect(service.get(GUILD, id)?.tools).toHaveLength(1);
  });

  test("keeps a link for the users that its panel showed, also after a wrong address", async () => {
    const { id } = await granted();
    const before = repository.find(id);
    const started = await again(id);
    if (!("signIn" in started)) throw new Error(started.error);
    const first = started.signIn;
    service.setUsers(
      { guildId: GUILD, serverId: id, userId: OWNER, version: before?.version ?? 0 },
      { everyone: true, userIds: [], roleIds: [] },
    );
    const changed = await complete(first, approvedAddress(first.url, { state: "other" }));
    if (!("signIn" in changed) || !changed.signIn) throw new Error(JSON.stringify(changed));
    expect(changed).toMatchObject({
      error: "signin_sharing_changed",
      signIn: { current: { server: { everyone: true } } },
    });
    expect(changed.signIn.url).not.toBe(first.url);
    expect(await complete(first)).toEqual({
      error: "signin_wrong_address",
      signIn: changed.signIn,
    });
    expect(repository.find(id)?.signInId).toBe(before?.signInId);
    expect(await complete(changed.signIn)).toMatchObject({ server: { id } });

    const second = await again(id);
    if (!("signIn" in second)) throw new Error(second.error);
    const wrong = await complete(
      second.signIn,
      approvedAddress(second.signIn.url, { state: "other" }),
    );
    expect(wrong).toEqual({ error: "signin_wrong_address", signIn: second.signIn });
    expect(await complete(second.signIn)).toMatchObject({ server: { id } });
  });

  test("leaves one new link when two wrong addresses race after a change of users", async () => {
    const { id } = await granted();
    const before = repository.find(id);
    const started = await again(id);
    if (!("signIn" in started)) throw new Error(started.error);
    const first = started.signIn;
    service.setUsers(
      { guildId: GUILD, serverId: id, userId: OWNER, version: before?.version ?? 0 },
      { everyone: true, userIds: [], roleIds: [] },
    );
    const wrong = approvedAddress(first.url, { state: "other" });
    const results = await Promise.all([complete(first, wrong), complete(first, wrong)]);
    const links = results.filter((result) => "signIn" in result && result.signIn !== undefined);
    expect(links).toHaveLength(1);
    expect(results).toContainEqual({ error: "signin_expired" });
    expect(links[0]).toMatchObject({
      error: "signin_sharing_changed",
      signIn: { id: first.id },
    });
    const changed = results.find((result) => "signIn" in result && result.signIn !== undefined);
    if (!changed || !("signIn" in changed) || !changed.signIn)
      throw new Error(JSON.stringify(results));
    expect(await complete(changed.signIn)).toMatchObject({ server: { id } });
  });
});

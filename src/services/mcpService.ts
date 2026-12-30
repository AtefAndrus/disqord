import { createHash } from "node:crypto";
import type {
  IMcpServerRepository,
  McpAccess,
  McpServerRecord,
  McpToolRecord,
  McpUsers,
} from "../db/repositories/mcpServer";
import {
  type IMcpClient,
  type IMcpConnection,
  type McpChallenge,
  McpClientError,
  type McpFailure,
  type McpToolDefinition,
} from "../llm/mcpClient";
import {
  type IMcpOAuth,
  type McpAuthorizationRequest,
  McpOAuth,
  McpOAuthError,
  type McpOAuthFailure,
  type McpOAuthGrant,
  type McpTokens,
} from "../llm/mcpOAuth";
import { logger } from "../utils/logger";
import { isPlainObject } from "../utils/plainObject";
import { estimateTextTokens } from "../utils/tokenEstimate";
import { revealInvisible } from "../utils/visibleText";
import type { ICryptoService } from "./cryptoService";
import { McpTokenStore } from "./mcpTokenStore";

export const MAX_MCP_SERVERS_PER_GUILD = 5;
export const MAX_MCP_TOOLS_PER_SERVER = 200;
/** The most that Discord's select menu returns, users and roles together. */
export const MAX_MCP_USERS = 25;
/** Up to this, the definitions of the tools go into every request; above it, only an index of them. */
export const MAX_MCP_DEFINITION_TOKENS = 8_000;
/** The index of the tools of every server of a guild together. */
export const MAX_MCP_INDEX_TOKENS = 8_000;
/** Discord's limit on the label of a select option. */
const MAX_TOOL_LABEL_CHARS = 100;
/** Bounds what a guild can store. */
const MAX_DEFINITION_CHARS = 32_000;
const DISCORD_TIMEOUT_MS = 5_000;
const MAX_FUNCTION_NAME_CHARS = 64;
/** The tools that `McpToolSession` offers in place of too many definitions. */
export const MCP_DESCRIBE_TOOL = "mcp_describe_tools";
export const MCP_CALL_TOOL = "mcp_call_tool";
const RESERVED_NAMES: readonly string[] = [MCP_DESCRIBE_TOOL, MCP_CALL_TOOL];
const SIGN_IN_TIMEOUT_MS = 15 * 60_000;

const WRITE_NOTICE =
  "This tool does not run now. It sends the user a card that shows the arguments, and runs only if the user approves it there. The result does not come back while you write this reply. Once the user has decided on every card of the reply, you are given the results and can go on with it. Tell the user to check the card, and do not say that the action was done.";

/** One tool of one server, as offered to one user in one response. */
export interface McpGrant {
  serverId: string;
  serverName: string;
  /** The host part of the URL, to show on a card. */
  serverHost: string;
  guildId: string;
  userId: string;
  /** The user's roles at the offer or the last `check`. Empty when no role had to decide. */
  roleIds: readonly string[];
  /** The sign-in whose account the tool was offered for. Null for a server without one. */
  signInId: string | null;
  access: Exclude<McpAccess, "unused">;
  tool: McpToolDefinition;
  /** The stored text of `tool`, compared before the tool runs. */
  definition: string;
}

export type McpRefusal =
  | "server_removed"
  | "user_not_allowed"
  | "registrant_not_allowed"
  | "signin_changed"
  | "signin_required"
  | "tool_changed"
  | "tool_unavailable";

export type McpRegistrationError =
  | "invalid_name"
  | "invalid_url"
  | "token_unsupported"
  | "not_permitted"
  | "too_many_servers"
  | "name_taken"
  | "too_many_tools"
  | McpFailure
  | McpOAuthFailure;

/** `stale` when the panel was built before the last change, or the server is gone. */
export type McpChangeError = "stale" | "not_registrant" | "too_many_users" | "too_many_tokens";

export type McpSignInError =
  | McpRegistrationError
  | McpChangeError
  /** The time ran out, or the user started another one. */
  | "signin_expired"
  | "signin_wrong_address"
  | "signin_denied"
  /** The users or the tools are not those that the panel of the sign-in showed. */
  | "signin_sharing_changed";

/** A sign-in that waits for the user, to show in a panel. */
export interface McpSignInView {
  id: string;
  name: string;
  serverHost: string;
  /** The host whose page the user signs in on. */
  signInHost: string;
  url: string;
  expiresAt: number;
  /** The registration that is signed in to again. */
  current?: McpServerView;
}

export interface McpServerView {
  server: McpServerRecord;
  /** The registrant has to sign in again before any tool runs. */
  signedOut: boolean;
  users: string[];
  roles: string[];
  tools: McpToolRecord[];
}

export interface McpRegistration {
  guildId: string;
  userId: string;
  name: string;
  url: string;
  token?: string;
  /** Without one, no tool is used until the registrant chooses it. */
  policy?: McpPolicy;
}

/** What a registrant decides for all tools of a server at once. */
export interface McpPolicy {
  read: McpAccess;
  write: Exclude<McpAccess, "read">;
}

interface PendingSignIn {
  readonly id: string;
  readonly guildId: string;
  readonly userId: string;
  readonly name: string;
  readonly url: string;
  /** The registration to sign in to again, as the last panel showed it. */
  readonly existing?: { serverId: string; version: number };
  readonly policy?: McpPolicy;
  readonly grant: McpOAuthGrant;
  readonly expiresAt: number;
  /** Missing while its code is exchanged, because a code is used only once. */
  readonly request?: McpAuthorizationRequest;
}

/** `policyDropped` when the tools it chose are more than `MAX_MCP_INDEX_TOKENS` holds. */
export interface McpRegistered {
  server: McpServerRecord;
  excluded: number;
  policyDropped?: boolean;
}
type ListedTools = { tools: McpToolDefinition[]; excluded: number };

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sortKeys(value[key])]),
  );
}

/** Ignores the order of the keys, which a server may change between two lists. */
export function serializeDefinition(tool: McpToolDefinition): string {
  return JSON.stringify(sortKeys(tool));
}

export function parseDefinition(definition: string): McpToolDefinition {
  return JSON.parse(definition) as McpToolDefinition;
}

/** What the model sees of a tool. */
export function describeMcpTool(
  serverName: string,
  tool: McpToolDefinition,
  access: McpAccess,
): { name: string; description: string; parameters: Record<string, unknown> } {
  const full = `mcp_${serverName}_${tool.name}`;
  const safe = full.replace(/[^a-zA-Z0-9_-]/g, "_");
  const name =
    safe === full && safe.length <= MAX_FUNCTION_NAME_CHARS && !RESERVED_NAMES.includes(safe)
      ? safe
      : `${safe.slice(0, MAX_FUNCTION_NAME_CHARS - 7)}_${createHash("sha256").update(full).digest("hex").slice(0, 6)}`;
  const description =
    tool.description?.trim() || `${serverName} の ${tool.name}。説明は提供されていない`;
  return {
    name,
    description: access === "write" ? `${description}\n\n${WRITE_NOTICE}` : description,
    parameters: tool.inputSchema,
  };
}

/**
 * Leaves out the tools that a menu cannot show, those whose names look the same
 * there, since which of them a user chose could not be told, and those too
 * large to store. SQLite would store two names with lone surrogates as one.
 */
function acceptTools(listed: readonly McpToolDefinition[]): McpToolDefinition[] {
  // First, because the conversion of a name of any length would block the process. It never shortens one.
  const tools = listed.filter(({ name }) => name.length <= MAX_TOOL_LABEL_CHARS);
  const labels = tools.map(({ name }) => revealInvisible(name));
  const looks = labels.map((label) => label.normalize("NFC").trim().replace(/ +/g, " "));
  return tools.filter((tool, index) => {
    const look = looks[index];
    return (
      look.length > 0 &&
      labels[index].length <= MAX_TOOL_LABEL_CHARS &&
      looks.indexOf(look) === looks.lastIndexOf(look) &&
      tool.name.isWellFormed() &&
      JSON.stringify(tool).length <= MAX_DEFINITION_CHARS
    );
  });
}

function withDefinition(row: McpToolRecord, definition: string): McpToolRecord {
  if (row.definition === definition) return row;
  return {
    ...row,
    definition,
    access: "unused",
    changed: row.changed || row.access !== "unused",
  };
}

export class McpService {
  /** By guild and user, who have one at a time. A restart ends them. */
  private readonly signIns = new Map<string, PendingSignIn>();
  private startedSignIns = 0;
  /**
   * The order of the latest link offered for each user. Kept after a sign-in ends and never pruned,
   * one number for every user since startup, because an earlier start can still be waiting.
   */
  private readonly lastSignInOrders = new Map<string, number>();
  private readonly tokens: McpTokenStore;

  constructor(
    private readonly repository: IMcpServerRepository,
    private readonly client: IMcpClient,
    /** Null when the operator set no `ENCRYPTION_KEY`; a server with a token cannot be registered then. */
    private readonly crypto: ICryptoService | null,
    /** The origins that skip the address check, by guild. */
    private readonly privateOrigins: ReadonlyMap<string, ReadonlySet<string>>,
    /** Whether the user is in the guild and may use `/config`, asked of Discord each time. */
    private readonly canManage: (guildId: string, userId: string) => Promise<boolean>,
    /** The roles that the user has in the guild now, asked of Discord each time. */
    private readonly fetchRoleIds: (guildId: string, userId: string) => Promise<readonly string[]>,
    track: (work: Promise<unknown>) => void,
    private readonly now: () => number = Date.now,
    private readonly oauth: IMcpOAuth = new McpOAuth(),
  ) {
    this.tokens = new McpTokenStore(
      repository,
      client,
      crypto,
      oauth,
      (guildId, url) => this.isPrivateAllowed(guildId, url),
      now,
      track,
    );
  }

  get acceptsTokens(): boolean {
    return this.crypto !== null;
  }

  list(guildId: string): McpServerView[] {
    return this.repository.list(guildId).map((server) => this.view(server));
  }

  get(guildId: string, serverId: string): McpServerView | null {
    const server = this.repository.find(serverId);
    return server?.guildId === guildId ? this.view(server) : null;
  }

  /**
   * Connects before saving, so a server that cannot be used is never stored. A server that asks for
   * a token none was given for is stored by `completeSignIn`.
   */
  async register(
    input: McpRegistration,
  ): Promise<
    McpRegistered | { signIn: McpSignInView } | { error: McpRegistrationError | "signin_expired" }
  > {
    const { guildId, userId, name } = input;
    const token = input.token?.trim() || undefined;
    if (!/^[a-z0-9]{1,16}$/.test(name)) return { error: "invalid_name" };
    const url = this.parseUrl(guildId, input.url);
    if (!url) return { error: "invalid_url" };
    if (token && !this.crypto) return { error: "token_unsupported" };
    const order = this.nextSignInOrder();
    if (!(await this.mayManage(guildId, userId))) return { error: "not_permitted" };
    const conflict = this.findConflict(guildId, name);
    if (conflict) return { error: conflict };

    const listed = await this.fetchTools(() => this.openWith(guildId, url, token));
    if ("error" in listed) {
      if (listed.error !== "unauthorized" || token) return { error: listed.error };
      if (!this.crypto) return { error: "token_unsupported" };
      return this.startSignIn(
        { guildId, userId, name, url, policy: input.policy, order },
        listed.challenge,
      );
    }
    if (!(await this.mayManage(guildId, userId))) return { error: "not_permitted" };

    const id = crypto.randomUUID();
    return this.insert(
      {
        id,
        guildId,
        name,
        url,
        registeredBy: userId,
        token: token ? this.tokens.sealFixed(guildId, id, token) : null,
        signInId: null,
      },
      listed,
      input.policy,
    );
  }

  /** The sign-in with this id, while it waits for the user. */
  findSignIn(guildId: string, userId: string, id: string): McpSignInView | null {
    return this.waitingView(this.pendingSignIn(guildId, userId, id));
  }

  /**
   * The sign-in of this user that waits for the user now, whatever its id. Null also after a change
   * of its registration, because its link is not for the users and tools that a panel would show.
   */
  waitingSignIn(guildId: string, userId: string): McpSignInView | null {
    const pending = this.pendingSignIn(guildId, userId);
    const existing = pending?.existing;
    if (existing && this.repository.find(existing.serverId)?.version !== existing.version)
      return null;
    return this.waitingView(pending);
  }

  /**
   * Starts to replace the account of a registration, which stays as it is until `completeSignIn`.
   * The caller checks that the user may still use `/config`, as for a `McpChange`.
   */
  async signInAgain(
    change: McpChange,
  ): Promise<{ signIn: McpSignInView } | { error: McpSignInError }> {
    const { guildId, serverId, userId, version } = change;
    const server = this.repository.find(serverId);
    if (server?.guildId !== guildId || server.version !== version) return { error: "stale" };
    if (server.registeredBy !== userId) return { error: "not_registrant" };
    if (server.signInId === null) return { error: "stale" };
    const { name, url } = server;
    const order = this.nextSignInOrder();
    // Only to be told where to sign in. A server can list its tools to anyone, and ask later.
    const listed = await this.fetchTools(() => this.openWith(guildId, url));
    return this.startSignIn(
      { guildId, userId, name, url, existing: { serverId, version }, order },
      "error" in listed ? listed.challenge : undefined,
    );
  }

  /**
   * Takes the address that the browser ended on. After a failure that another try can solve, the
   * sign-in goes on with a new link, which the result holds.
   */
  async completeSignIn(
    guildId: string,
    userId: string,
    id: string,
    address: string,
  ): Promise<McpRegistered | { error: McpSignInError; signIn?: McpSignInView }> {
    const pending = this.pendingSignIn(guildId, userId, id);
    if (!pending?.request) return { error: "signin_expired" };
    const { request, grant } = pending;
    const answer = readAnswer(address);
    if (answer?.state !== request.state) {
      const existing = pending.existing && this.repository.find(pending.existing.serverId);
      if (existing && existing.version !== pending.existing?.version) {
        const using: PendingSignIn = { ...pending, request: undefined };
        this.signIns.set(signInKey(using), using);
        return this.renewSignIn(using, "signin_sharing_changed");
      }
      return { error: "signin_wrong_address", signIn: this.viewSignIn(pending, request) };
    }

    // Before any wait, so that the code is sent once.
    const using: PendingSignIn = { ...pending, request: undefined };
    this.signIns.set(signInKey(using), using);
    const retry = (error: McpSignInError): ReturnType<McpService["renewSignIn"]> =>
      this.renewSignIn(using, error);
    if (answer.code === undefined)
      return retry(answer.error === "access_denied" ? "signin_denied" : "signin_failed");
    // The only sign that the page the user approved belongs to the server that will get the code.
    if (answer.iss !== grant.server.issuer) return retry("signin_failed");

    let tokens: McpTokens;
    try {
      tokens = await this.oauth.exchange(
        grant,
        { code: answer.code, iss: answer.iss, codeVerifier: request.codeVerifier },
        (url) => this.isPrivateAllowed(guildId, url),
      );
    } catch (error) {
      const failure = logSignInFailure("exchange", error);
      if (failure !== "signin_rejected" && failure !== "signin_unsupported") return retry(failure);
      this.endSignIn(using);
      return { error: failure };
    }
    const receivedAt = this.now();
    const listed = await this.fetchTools(() =>
      this.openWith(guildId, using.url, tokens.accessToken),
    );
    if ("error" in listed) return retry(listed.error);
    const permitted = await this.mayManage(guildId, userId);
    if (this.pendingSignIn(guildId, userId, id) !== using) return { error: "signin_expired" };
    if (!permitted) {
      this.endSignIn(using);
      return { error: "not_permitted" };
    }
    const saved = this.saveSignIn(using, tokens, receivedAt, listed);
    if ("error" in saved && saved.error === "signin_sharing_changed") return retry(saved.error);
    this.endSignIn(using);
    return saved;
  }

  /** Any user of `/config` can remove a server; the caller checks that permission. */
  remove(guildId: string, serverId: string): boolean {
    return this.get(guildId, serverId) !== null && this.repository.delete(serverId);
  }

  setUsers(change: McpChange, { everyone, userIds, roleIds }: McpUsers): McpChangeError | null {
    if (userIds.length + roleIds.length > MAX_MCP_USERS) return "too_many_users";
    return this.change(change, () => {
      this.repository.setUsers(change.serverId, {
        everyone,
        userIds: [...new Set(userIds)],
        roleIds: [...new Set(roleIds)],
      });
      return null;
    });
  }

  /** Sets the access of the tools named, and leaves the others as they are. */
  setAccess(change: McpChange, access: ReadonlyMap<string, McpAccess>): McpChangeError | null {
    return this.change(change, () => {
      const tools = this.repository.listTools(change.serverId);
      const chosen: McpToolRecord[] = [];
      for (const [name, next] of access) {
        const tool = tools.find((row) => row.name === name);
        if (!tool) return "stale";
        chosen.push({ ...tool, access: next, changed: false });
      }
      for (const tool of chosen) this.repository.putTool(change.serverId, tool);
      return this.exceedsLimit(change.guildId) ? "too_many_tokens" : null;
    });
  }

  /**
   * Takes in the server's current list. A chosen tool whose definition changed has to be chosen
   * again. The caller checks that the user may still use `/config`, as for a `McpChange`.
   */
  async refresh(
    guildId: string,
    serverId: string,
    userId: string,
  ): Promise<{ excluded: number } | { error: McpRegistrationError | McpChangeError }> {
    const server = this.repository.find(serverId);
    if (server?.guildId !== guildId) return { error: "stale" };
    if (server.registeredBy !== userId) return { error: "not_registrant" };
    const listed = await this.fetchTools(() => this.tokens.open(server));
    if ("error" in listed) return { error: listed.error };
    return this.repository.transaction(() => {
      // The list of another account must not replace that of the present one.
      if (this.repository.find(serverId)?.signInId !== server.signInId)
        return { error: "stale" as const };
      this.takeIn(serverId, listed.tools);
      return { excluded: listed.excluded };
    });
  }

  /** The tools a user may have in one response, in a stable order, which keeps the prompt cache valid. */
  async grantsFor(guildId: string, userId: string): Promise<McpGrant[]> {
    const usable = (
      isUser: (server: McpServerRecord) => boolean,
    ): { server: McpServerRecord; tools: McpToolRecord[] }[] =>
      this.repository
        .list(guildId)
        .filter(isUser)
        .map((server) => ({ server, tools: this.repository.listTools(server.id, true) }))
        .filter(({ tools }) => tools.length > 0);
    const candidates = usable(
      (server) =>
        this.isAllowedUser(server, userId, []) || this.repository.listRoles(server.id).length > 0,
    );
    const needsRoles = candidates.some(({ server }) => !this.isAllowedUser(server, userId, []));
    const registrants = [...new Set(candidates.map(({ server }) => server.registeredBy))];
    const [roleIds, managers] = await Promise.all([
      needsRoles ? this.rolesOf(guildId, userId) : [],
      Promise.all(registrants.map(async (id) => ((await this.mayManage(guildId, id)) ? id : null))),
    ]);
    const allowed = new Set(managers.filter((id) => id !== null));
    const names = new Set<string>();
    const grants: McpGrant[] = [];
    // Read again: the registrant can withdraw a tool or a user during the wait.
    for (const { server, tools } of usable((server) =>
      this.isAllowedUser(server, userId, roleIds),
    )) {
      if (!allowed.has(server.registeredBy)) continue;
      for (const { access, definition } of tools) {
        if (access === "unused") continue;
        const tool = parseDefinition(definition);
        // A server can choose names that become the same one after the replacement.
        const { name } = describeMcpTool(server.name, tool, access);
        if (names.has(name)) continue;
        names.add(name);
        grants.push({
          serverId: server.id,
          serverName: server.name,
          serverHost: new URL(server.url).host,
          guildId,
          userId,
          roleIds,
          signInId: server.signInId,
          access,
          tool,
          definition,
        });
      }
    }
    return grants;
  }

  /** Whether the database still allows what the grant says, by the roles that the grant holds. */
  checkStored(grant: McpGrant): McpRefusal | null {
    const server = this.repository.find(grant.serverId);
    if (!server) return "server_removed";
    if (!this.isAllowedUser(server, grant.userId, grant.roleIds)) return "user_not_allowed";
    if (server.signInId !== grant.signInId) return "signin_changed";
    // A connection from before the sign-in ended could still work.
    if (this.tokens.isSignedOut(server)) return "signin_required";
    const tool = this.repository.findTool(server.id, grant.tool.name);
    return tool?.definition === grant.definition && tool.access === grant.access
      ? null
      : "tool_changed";
  }

  /**
   * `checkStored`, and whether the registrant still has the permission and a user who is allowed
   * by a role still has one. The grant then holds the roles of now, for a later `checkStored`.
   */
  async check(grant: McpGrant): Promise<McpRefusal | null> {
    const refusal = this.checkStored(grant);
    const server = this.repository.find(grant.serverId);
    if (!server) return "server_removed";
    const mayHaveRole = this.repository.listRoles(server.id).length > 0;
    // The roles in the grant are those of an earlier time, so they alone refuse nobody.
    if (refusal && !(refusal === "user_not_allowed" && mayHaveRole)) return refusal;
    const { guildId, userId } = grant;
    const [permitted, roleIds] = await Promise.all([
      this.mayManage(guildId, server.registeredBy),
      this.isAllowedUser(server, userId, []) ? [] : this.rolesOf(guildId, userId),
    ]);
    grant.roleIds = roleIds;
    if (!permitted) return "registrant_not_allowed";
    // The registrant can withdraw the tool or the user during the wait.
    return this.checkStored(grant);
  }

  /** Rejects with `McpClientError`. The caller closes the connection. */
  async connect(grant: McpGrant, signal?: AbortSignal): Promise<IMcpConnection> {
    const server = this.repository.find(grant.serverId);
    if (!server) throw new McpClientError("failed");
    return this.tokens.open(server, signal);
  }

  /**
   * Compares the definition that the model was given with the server's current
   * one, and stores a changed one to be chosen again. A definition that was
   * stored in the meantime stays, and so does a tool that is missing: a later
   * refresh removes it, and until then the server may list it again.
   */
  compareWithCurrent(
    grant: McpGrant,
    current: readonly McpToolDefinition[],
  ): "tool_changed" | "tool_unavailable" | null {
    // As at the registration. `acceptTools` would block the process over a list of any length.
    if (current.length > MAX_MCP_TOOLS_PER_SERVER) return "tool_unavailable";
    const tool = acceptTools(current).find(({ name }) => name === grant.tool.name);
    if (!tool) return "tool_unavailable";
    const definition = serializeDefinition(tool);
    if (definition === grant.definition) return null;
    this.repository.transaction(() => {
      if (this.repository.find(grant.serverId)?.signInId !== grant.signInId) return;
      const row = this.repository.findTool(grant.serverId, grant.tool.name);
      if (row?.definition !== grant.definition) return;
      this.repository.putTool(grant.serverId, withDefinition(row, definition));
      this.repository.bumpVersion(grant.serverId);
    });
    return "tool_changed";
  }

  private isAllowedUser(
    server: McpServerRecord,
    userId: string,
    roleIds: readonly string[],
  ): boolean {
    return (
      server.everyone ||
      server.registeredBy === userId ||
      this.repository.listUsers(server.id).includes(userId) ||
      this.repository.listRoles(server.id).some((role) => roleIds.includes(role))
    );
  }

  private view(server: McpServerRecord): McpServerView {
    return {
      server,
      signedOut: this.tokens.isSignedOut(server),
      users: this.repository.listUsers(server.id),
      roles: this.repository.listRoles(server.id),
      tools: this.repository.listTools(server.id),
    };
  }

  private parseUrl(guildId: string, input: string): string | null {
    const url = URL.parse(input.trim());
    if (!url || url.username || url.password || /[?#]/.test(input)) return null;
    const allowed =
      url.protocol === "https:" ||
      (url.protocol === "http:" && this.isPrivateAllowed(guildId, url.href));
    return allowed ? url.href : null;
  }

  private isPrivateAllowed(guildId: string, url: string): boolean {
    return this.privateOrigins.get(guildId)?.has(new URL(url).origin) === true;
  }

  private findConflict(guildId: string, name: string): "too_many_servers" | "name_taken" | null {
    const servers = this.repository.list(guildId);
    if (servers.some((server) => server.name === name)) return "name_taken";
    return servers.length >= MAX_MCP_SERVERS_PER_GUILD ? "too_many_servers" : null;
  }

  private pendingSignIn(guildId: string, userId: string, id?: string): PendingSignIn | undefined {
    const pending = this.signIns.get(signInKey({ guildId, userId }));
    if (!pending || this.now() >= pending.expiresAt) return undefined;
    return id === undefined || pending.id === id ? pending : undefined;
  }

  /** The view of a pending sign-in, unless its code is being exchanged. */
  private waitingView(pending: PendingSignIn | undefined): McpSignInView | null {
    return pending?.request ? this.viewSignIn(pending, pending.request) : null;
  }

  private endSignIn(pending: PendingSignIn): void {
    if (this.signIns.get(signInKey(pending)) === pending) this.signIns.delete(signInKey(pending));
  }

  /** Taken before the first wait, so the order follows the user's actions, not the servers' answers. */
  private nextSignInOrder(): number {
    this.startedSignIns += 1;
    return this.startedSignIns;
  }

  private async startSignIn(
    target: Pick<PendingSignIn, "guildId" | "userId" | "name" | "url" | "existing" | "policy"> & {
      order: number;
    },
    challenge: McpChallenge = {},
  ): Promise<{ signIn: McpSignInView } | { error: McpOAuthFailure | "signin_expired" }> {
    const { order, ...fields } = target;
    let grant: McpOAuthGrant;
    let request: McpAuthorizationRequest;
    try {
      grant = await this.oauth.prepare(target.url, challenge, (url) =>
        this.isPrivateAllowed(target.guildId, url),
      );
      request = await this.oauth.authorize(grant);
    } catch (error) {
      return { error: logSignInFailure("start", error) };
    }
    const now = this.now();
    for (const [key, { expiresAt }] of this.signIns) if (expiresAt <= now) this.signIns.delete(key);
    const key = signInKey(target);
    if ((this.lastSignInOrders.get(key) ?? 0) > order) return { error: "signin_expired" };
    const pending: PendingSignIn = {
      ...fields,
      id: crypto.randomUUID(),
      grant,
      expiresAt: now + SIGN_IN_TIMEOUT_MS,
    };
    const signIn = this.offerSignIn(pending, request);
    this.lastSignInOrders.set(key, order);
    return { signIn };
  }

  /** Reports `error` with a link for another try, unless the user has started another sign-in. */
  private async renewSignIn(
    pending: PendingSignIn,
    error: McpSignInError,
  ): Promise<{ error: McpSignInError; signIn?: McpSignInView }> {
    const request = await this.oauth.authorize(pending.grant);
    if (!this.pendingSignIn(pending.guildId, pending.userId, pending.id))
      return { error: "signin_expired" };
    return { error, signIn: this.offerSignIn(pending, request) };
  }

  /** Takes only a new request: the users of a link must not change while it is shown. */
  private offerSignIn(pending: PendingSignIn, request: McpAuthorizationRequest): McpSignInView {
    const { existing } = pending;
    const version = existing && this.repository.find(existing.serverId)?.version;
    this.signIns.set(signInKey(pending), {
      ...pending,
      request,
      ...(existing && version !== undefined && { existing: { ...existing, version } }),
    });
    return this.viewSignIn(pending, request);
  }

  private viewSignIn(pending: PendingSignIn, { url }: McpAuthorizationRequest): McpSignInView {
    const { existing, guildId } = pending;
    return {
      id: pending.id,
      name: pending.name,
      serverHost: new URL(pending.url).host,
      signInHost: new URL(url).host,
      url,
      expiresAt: pending.expiresAt,
      current: (existing && this.get(guildId, existing.serverId)) ?? undefined,
    };
  }

  private saveSignIn(
    { guildId, userId, name, url, existing, policy, grant }: PendingSignIn,
    tokens: McpTokens,
    receivedAt: number,
    listed: ListedTools,
  ): McpRegistered | { error: McpSignInError } {
    const signInId = crypto.randomUUID();
    if (!existing) {
      const id = crypto.randomUUID();
      const token = this.tokens.sealSignIn(guildId, id, grant, tokens, receivedAt);
      return this.insert(
        { id, guildId, name, url, registeredBy: userId, token, signInId },
        listed,
        policy,
      );
    }
    const { serverId, version } = existing;
    return this.repository.transaction(() => {
      const server = this.repository.find(serverId);
      if (!server) return { error: "stale" as const };
      if (server.version !== version) return { error: "signin_sharing_changed" as const };
      const token = this.tokens.sealSignIn(guildId, serverId, grant, tokens, receivedAt);
      this.repository.setSignIn(serverId, signInId, token);
      this.takeIn(serverId, listed.tools);
      return { server: { ...server, token, signInId }, excluded: listed.excluded };
    });
  }

  private insert(
    registration: Omit<McpServerRecord, "everyone" | "version" | "createdAt">,
    { tools, excluded }: ListedTools,
    policy?: McpPolicy,
  ): McpRegistered | { error: McpRegistrationError } {
    const server = { ...registration, everyone: false, version: 1, createdAt: this.now() };
    return this.repository.transaction(() => {
      const taken = this.findConflict(server.guildId, server.name);
      if (taken) return { error: taken };
      this.repository.insert(server);
      for (const tool of tools)
        this.repository.putTool(server.id, {
          name: tool.name,
          definition: serializeDefinition(tool),
          access: policy ? accessByPolicy(tool, policy) : "unused",
          changed: false,
        });
      const policyDropped = this.exceedsLimit(server.guildId);
      if (policyDropped)
        for (const tool of this.repository.listTools(server.id))
          this.repository.putTool(server.id, { ...tool, access: "unused" });
      return { server, excluded, policyDropped };
    });
  }

  /** Replaces the stored list by the server's current one. Runs in a transaction of the caller. */
  private takeIn(serverId: string, tools: readonly McpToolDefinition[]): void {
    const current = new Map(tools.map((tool) => [tool.name, serializeDefinition(tool)]));
    for (const row of this.repository.listTools(serverId)) {
      const definition = current.get(row.name);
      if (definition === undefined) this.repository.deleteTool(serverId, row.name);
      else this.repository.putTool(serverId, withDefinition(row, definition));
      current.delete(row.name);
    }
    for (const [name, definition] of current)
      this.repository.putTool(serverId, { name, definition, access: "unused", changed: false });
    this.repository.bumpVersion(serverId);
  }

  private openWith(guildId: string, url: string, token?: string): Promise<IMcpConnection> {
    return this.client.open({ url, token, allowPrivate: this.isPrivateAllowed(guildId, url) });
  }

  private async fetchTools(
    open: () => Promise<IMcpConnection>,
  ): Promise<ListedTools | { error: "too_many_tools" | McpFailure; challenge?: McpChallenge }> {
    let connection: IMcpConnection;
    try {
      connection = await open();
    } catch (error) {
      const failure = error instanceof McpClientError ? error.failure : "failed";
      logger.warn("Listing the tools of an MCP server failed", {
        failure,
        status: error instanceof McpClientError ? error.status : undefined,
      });
      return {
        error: failure,
        challenge: error instanceof McpClientError ? error.challenge : undefined,
      };
    }
    void connection.close();
    if (connection.tools.length > MAX_MCP_TOOLS_PER_SERVER) return { error: "too_many_tools" };
    const tools = acceptTools(connection.tools);
    return { tools, excluded: connection.tools.length - tools.length };
  }

  private change(change: McpChange, apply: () => McpChangeError | null): McpChangeError | null {
    const rollback = Symbol("rollback");
    let error: McpChangeError | null = null;
    try {
      this.repository.transaction(() => {
        const server = this.repository.find(change.serverId);
        if (server?.guildId !== change.guildId) error = "stale";
        else if (server.registeredBy !== change.userId) error = "not_registrant";
        else if (server.version !== change.version) error = "stale";
        else error = apply();
        if (error) throw rollback;
        this.repository.bumpVersion(change.serverId);
      });
    } catch (thrown) {
      if (thrown !== rollback) throw thrown;
    }
    return error;
  }

  private exceedsLimit(guildId: string): boolean {
    let definitions = 0;
    const index: string[] = [];
    for (const { server, tools } of this.list(guildId))
      for (const { access, definition } of tools) {
        if (access === "unused") continue;
        const tool = parseDefinition(definition);
        definitions += mcpDefinitionTokens(server.name, tool, access);
        index.push(describeMcpIndexEntry(server.name, tool, access));
      }
    return (
      definitions > MAX_MCP_DEFINITION_TOKENS &&
      estimateTextTokens(index.join("\n")) > MAX_MCP_INDEX_TOKENS
    );
  }

  /** False also when Discord does not confirm it in time. */
  private mayManage(guildId: string, userId: string): Promise<boolean> {
    return answerInTime(() => this.canManage(guildId, userId), false);
  }

  /** None also when Discord does not tell them in time. */
  private rolesOf(guildId: string, userId: string): Promise<readonly string[]> {
    return answerInTime(() => this.fetchRoleIds(guildId, userId), []);
  }
}

/** What Discord answers, or `fallback` when it fails or takes too long. */
async function answerInTime<T>(ask: () => Promise<T>, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), DISCORD_TIMEOUT_MS);
  });
  try {
    return await Promise.race([ask(), timeout]);
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A change from a panel: who made it, and the version of the server the panel showed. The caller
 * checks that this user may still use `/config`, as Discord says it with each interaction.
 */
export interface McpChange {
  guildId: string;
  serverId: string;
  userId: string;
  version: number;
}

function signInKey({ guildId, userId }: { guildId: string; userId: string }): string {
  return `${guildId}:${userId}`;
}

/** What the authorization server put into the address of the callback, or null for other text. */
function readAnswer(
  address: string,
): { state: string; iss?: string; code?: string; error?: string } | null {
  const text = address.trim();
  // Some browsers copy the address without its scheme.
  const url = URL.parse(/^https?:\/\//i.test(text) ? text : `http://${text}`);
  const read = (name: string): string | undefined => url?.searchParams.get(name) ?? undefined;
  const [state, code, error] = [read("state"), read("code"), read("error")];
  if (state === undefined || (code === undefined && error === undefined)) return null;
  return { state, iss: read("iss"), code, error };
}

function logSignInFailure(stage: "start" | "exchange", error: unknown): McpOAuthFailure {
  if (!(error instanceof McpOAuthError)) throw error;
  const { failure, status } = error;
  logger.warn("Signing in to an MCP server failed", { stage, failure, status });
  return failure;
}

/** A tool without the annotation counts as one that writes. */
export function accessByPolicy<Policy extends Partial<McpPolicy>>(
  tool: McpToolDefinition,
  policy: Policy,
): Policy["read"] | Policy["write"] {
  return tool.annotations?.readOnlyHint === true ? policy.read : policy.write;
}

export function mcpDefinitionTokens(
  serverName: string,
  tool: McpToolDefinition,
  access: McpAccess,
): number {
  return estimateTextTokens(JSON.stringify(describeMcpTool(serverName, tool, access)));
}

const MAX_SUMMARY_CHARS = 200;

/** The first sentence, because a description can be as long as a page. */
export function summarizeMcpTool({ description }: McpToolDefinition): string | undefined {
  const [paragraph = ""] = (description ?? "")
    .trim()
    .slice(0, 1000)
    .split(/\n\s*\n/);
  const text = paragraph.replace(/[ \t\r\n]+/g, " ").trim();
  // A small letter after the period means an abbreviation such as "e.g.".
  return /^.*?(?:[。！？]|[.!?](?= [^a-z])|$)/u.exec(text)?.[0] || undefined;
}

/** What the model sees of a tool before it asks for the definition. */
export function describeMcpIndexEntry(
  serverName: string,
  tool: McpToolDefinition,
  access: McpAccess,
): string {
  const { name } = describeMcpTool(serverName, tool, access);
  const summary = (summarizeMcpTool(tool) ?? "").slice(0, MAX_SUMMARY_CHARS).toWellFormed();
  return `- ${name}${access === "write" ? " [asks the user]" : ""}: ${summary}`;
}

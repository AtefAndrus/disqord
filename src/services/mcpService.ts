import { createHash } from "node:crypto";
import type {
  IMcpServerRepository,
  McpAccess,
  McpServerRecord,
  McpToolRecord,
} from "../db/repositories/mcpServer";
import {
  type IMcpClient,
  type IMcpConnection,
  McpClientError,
  type McpFailure,
  type McpToolDefinition,
} from "../llm/mcpClient";
import { logger } from "../utils/logger";
import { isPlainObject } from "../utils/plainObject";
import { estimateTextTokens } from "../utils/tokenEstimate";
import { revealInvisible } from "../utils/visibleText";
import type { ICryptoService } from "./cryptoService";

export const MAX_MCP_SERVERS_PER_GUILD = 5;
export const MAX_MCP_TOOLS_PER_SERVER = 200;
/** The most that Discord's user select menu returns. */
export const MAX_MCP_USERS = 25;
/** The chosen definitions of every server of a guild together. */
export const MAX_MCP_DEFINITION_TOKENS = 8_000;
/** Discord's limit on the label of a select option. */
const MAX_TOOL_LABEL_CHARS = 100;
/** Bounds what a guild can store. A larger definition would hardly fit `MAX_MCP_DEFINITION_TOKENS` either. */
const MAX_DEFINITION_CHARS = 32_000;
const PERMISSION_TIMEOUT_MS = 5_000;
const MAX_FUNCTION_NAME_CHARS = 64;

const WRITE_NOTICE =
  "This tool does not run now. It sends the user a card that shows the arguments, and runs only if the user approves it there. The result never returns to you. Tell the user to check the card, and do not say that the action was done.";

/** One tool of one server, as offered to one user in one response. */
export interface McpGrant {
  serverId: string;
  serverName: string;
  /** The host part of the URL, to show on a card. */
  serverHost: string;
  guildId: string;
  userId: string;
  access: Exclude<McpAccess, "unused">;
  tool: McpToolDefinition;
  /** The stored text of `tool`, compared before the tool runs. */
  definition: string;
}

export type McpRefusal =
  | "server_removed"
  | "user_not_allowed"
  | "registrant_not_allowed"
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
  | McpFailure;

/** `stale` when the panel was built before the last change, or the server is gone. */
export type McpChangeError =
  | "stale"
  | "not_registrant"
  | "too_many_users"
  | "declared_write"
  | "too_many_tokens";

export interface McpServerView {
  server: McpServerRecord;
  users: string[];
  tools: McpToolRecord[];
}

export interface McpRegistration {
  guildId: string;
  userId: string;
  name: string;
  url: string;
  token?: string;
}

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
    safe === full && safe.length <= MAX_FUNCTION_NAME_CHARS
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
  constructor(
    private readonly repository: IMcpServerRepository,
    private readonly client: IMcpClient,
    /** Null when the operator set no `ENCRYPTION_KEY`; a server with a token cannot be registered then. */
    private readonly crypto: ICryptoService | null,
    /** The origins that skip the address check, by guild. */
    private readonly privateOrigins: ReadonlyMap<string, ReadonlySet<string>>,
    /** Whether the user is in the guild and may use `/config`, asked of Discord each time. */
    private readonly canManage: (guildId: string, userId: string) => Promise<boolean>,
    private readonly now: () => number = Date.now,
  ) {}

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

  /** Connects before saving, so a server that cannot be used is never stored. */
  async register(
    input: McpRegistration,
  ): Promise<{ server: McpServerRecord; excluded: number } | { error: McpRegistrationError }> {
    const { guildId, userId, name } = input;
    const token = input.token?.trim() || undefined;
    if (!/^[a-z0-9]{1,16}$/.test(name)) return { error: "invalid_name" };
    const url = this.parseUrl(guildId, input.url);
    if (!url) return { error: "invalid_url" };
    if (token && !this.crypto) return { error: "token_unsupported" };
    if (!(await this.mayManage(guildId, userId))) return { error: "not_permitted" };
    const conflict = this.findConflict(guildId, name);
    if (conflict) return { error: conflict };

    const listed = await this.fetchTools({
      url,
      token,
      allowPrivate: this.isPrivateAllowed(guildId, url),
    });
    if ("error" in listed) return listed;
    if (!(await this.mayManage(guildId, userId))) return { error: "not_permitted" };

    const id = crypto.randomUUID();
    const server: McpServerRecord = {
      id,
      guildId,
      name,
      url,
      registeredBy: userId,
      everyone: false,
      token: token && this.crypto ? this.crypto.encrypt(token, tokenContext(guildId, id)) : null,
      version: 1,
      createdAt: this.now(),
    };
    return this.repository.transaction(() => {
      const taken = this.findConflict(guildId, name);
      if (taken) return { error: taken };
      this.repository.insert(server);
      for (const tool of listed.tools)
        this.repository.putTool(id, {
          name: tool.name,
          definition: serializeDefinition(tool),
          access: "unused",
          changed: false,
        });
      return { server, excluded: listed.excluded };
    });
  }

  /** Any user of `/config` can remove a server; the caller checks that permission. */
  remove(guildId: string, serverId: string): boolean {
    return this.get(guildId, serverId) !== null && this.repository.delete(serverId);
  }

  setUsers(
    change: McpChange,
    users: { everyone: boolean; userIds: readonly string[] },
  ): McpChangeError | null {
    if (users.userIds.length > MAX_MCP_USERS) return "too_many_users";
    return this.change(change, () => {
      this.repository.setUsers(change.serverId, users.everyone, [...new Set(users.userIds)]);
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
        if (next === "read" && isDeclaredWrite(parseDefinition(tool.definition)))
          return "declared_write";
        chosen.push({ ...tool, access: next, changed: false });
      }
      for (const tool of chosen) this.repository.putTool(change.serverId, tool);
      return this.definitionTokens(change.guildId) > MAX_MCP_DEFINITION_TOKENS
        ? "too_many_tokens"
        : null;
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
    const endpoint = this.endpointOf(server);
    if (!endpoint) return { error: "token_unreadable" };
    const listed = await this.fetchTools(endpoint);
    if ("error" in listed) return listed;
    return this.repository.transaction(() => {
      if (!this.repository.find(serverId)) return { error: "stale" as const };
      const current = new Map(listed.tools.map((tool) => [tool.name, serializeDefinition(tool)]));
      for (const row of this.repository.listTools(serverId)) {
        const definition = current.get(row.name);
        if (definition === undefined) this.repository.deleteTool(serverId, row.name);
        else this.repository.putTool(serverId, withDefinition(row, definition));
        current.delete(row.name);
      }
      for (const [name, definition] of current)
        this.repository.putTool(serverId, { name, definition, access: "unused", changed: false });
      this.repository.bumpVersion(serverId);
      return { excluded: listed.excluded };
    });
  }

  /** The tools a user may have in one response, in a stable order, which keeps the prompt cache valid. */
  async grantsFor(guildId: string, userId: string): Promise<McpGrant[]> {
    const usable = (): { server: McpServerRecord; tools: McpToolRecord[] }[] =>
      this.repository
        .list(guildId)
        .filter((server) => this.isAllowedUser(server, userId))
        .map((server) => ({ server, tools: this.repository.listTools(server.id, true) }))
        .filter(({ tools }) => tools.length > 0);
    const registrants = [...new Set(usable().map(({ server }) => server.registeredBy))];
    const allowed = new Set(
      (
        await Promise.all(
          registrants.map(async (id) => ((await this.mayManage(guildId, id)) ? id : null)),
        )
      ).filter((id) => id !== null),
    );
    const names = new Set<string>();
    const grants: McpGrant[] = [];
    // Read again: the registrant can withdraw a tool or a user during the wait.
    for (const { server, tools } of usable()) {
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
          access,
          tool,
          definition,
        });
      }
    }
    return grants;
  }

  /** Whether the database still allows what the grant says. */
  checkStored(grant: McpGrant): McpRefusal | null {
    const server = this.repository.find(grant.serverId);
    if (!server) return "server_removed";
    if (!this.isAllowedUser(server, grant.userId)) return "user_not_allowed";
    const tool = this.repository.findTool(server.id, grant.tool.name);
    return tool?.definition === grant.definition && tool.access === grant.access
      ? null
      : "tool_changed";
  }

  /** `checkStored`, and whether the registrant still has the permission. */
  async check(grant: McpGrant): Promise<McpRefusal | null> {
    const refusal = this.checkStored(grant);
    if (refusal) return refusal;
    const server = this.repository.find(grant.serverId);
    if (!server || !(await this.mayManage(grant.guildId, server.registeredBy)))
      return "registrant_not_allowed";
    // The registrant can withdraw the tool or the user during the wait.
    return this.checkStored(grant);
  }

  /** Rejects with `McpClientError`. The caller closes the connection. */
  async connect(grant: McpGrant, signal?: AbortSignal): Promise<IMcpConnection> {
    const server = this.repository.find(grant.serverId);
    if (!server) throw new McpClientError("failed");
    const endpoint = this.endpointOf(server);
    if (!endpoint) throw new McpClientError("token_unreadable");
    return this.client.open(endpoint, signal);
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
      const row = this.repository.findTool(grant.serverId, grant.tool.name);
      if (row?.definition !== grant.definition) return;
      this.repository.putTool(grant.serverId, withDefinition(row, definition));
      this.repository.bumpVersion(grant.serverId);
    });
    return "tool_changed";
  }

  private isAllowedUser(server: McpServerRecord, userId: string): boolean {
    return (
      server.everyone ||
      server.registeredBy === userId ||
      this.repository.listUsers(server.id).includes(userId)
    );
  }

  private view(server: McpServerRecord): McpServerView {
    return {
      server,
      users: this.repository.listUsers(server.id),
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

  private async fetchTools(
    endpoint: Parameters<IMcpClient["open"]>[0],
  ): Promise<
    { tools: McpToolDefinition[]; excluded: number } | { error: "too_many_tools" | McpFailure }
  > {
    let connection: IMcpConnection;
    try {
      connection = await this.client.open(endpoint);
    } catch (error) {
      const failure = error instanceof McpClientError ? error.failure : "failed";
      logger.warn("Listing the tools of an MCP server failed", {
        failure,
        status: error instanceof McpClientError ? error.status : undefined,
      });
      return { error: failure };
    }
    void connection.close();
    if (connection.tools.length > MAX_MCP_TOOLS_PER_SERVER) return { error: "too_many_tools" };
    const tools = acceptTools(connection.tools);
    return { tools, excluded: connection.tools.length - tools.length };
  }

  private endpointOf(server: McpServerRecord): Parameters<IMcpClient["open"]>[0] | null {
    const endpoint = {
      url: server.url,
      allowPrivate: this.isPrivateAllowed(server.guildId, server.url),
    };
    if (!server.token) return endpoint;
    try {
      const { ciphertext, iv, authTag } = server.token;
      const token = this.crypto?.decrypt(
        ciphertext,
        iv,
        authTag,
        tokenContext(server.guildId, server.id),
      );
      return token === undefined ? null : { ...endpoint, token };
    } catch {
      return null;
    }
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

  private definitionTokens(guildId: string): number {
    let tokens = 0;
    for (const { server, tools } of this.list(guildId))
      for (const { access, definition } of tools)
        if (access !== "unused")
          tokens += estimateTextTokens(
            JSON.stringify(describeMcpTool(server.name, parseDefinition(definition), access)),
          );
    return tokens;
  }

  /** False also when Discord does not confirm it in time. */
  private async mayManage(guildId: string, userId: string): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), PERMISSION_TIMEOUT_MS);
    });
    try {
      return await Promise.race([this.canManage(guildId, userId), timeout]);
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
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

/** Bound to the row, so that a ciphertext moved to another row cannot be decrypted. */
function tokenContext(guildId: string, serverId: string): string {
  return `mcp:${guildId}:${serverId}`;
}

/** The server itself says that the tool writes, so the registrant cannot say that it only reads. */
export function isDeclaredWrite(tool: McpToolDefinition): boolean {
  return tool.annotations?.readOnlyHint === false;
}

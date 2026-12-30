import type { Database } from "bun:sqlite";

export type McpAccess = "unused" | "read" | "write";

export interface EncryptedToken {
  ciphertext: string;
  /** Different for every encryption, so it also tells whether the token was replaced. */
  iv: string;
  authTag: string;
}

export interface McpServerRecord {
  id: string;
  guildId: string;
  name: string;
  url: string;
  registeredBy: string;
  everyone: boolean;
  token: EncryptedToken | null;
  /** Of the last sign-in in a browser, which `token` then holds the result of. Null for a fixed token. */
  signInId: string | null;
  /** Increases with every change to the users, the definitions, or the access. */
  version: number;
  createdAt: number;
}

/** Who may use a server besides its registrant. */
export interface McpUsers {
  everyone: boolean;
  userIds: readonly string[];
  /** Whoever has one of these roles when a tool is offered and when its run starts. */
  roleIds: readonly string[];
}

export interface McpToolRecord {
  name: string;
  /** JSON written by `serializeDefinition`, so that equal definitions are equal strings. */
  definition: string;
  access: McpAccess;
  /** The definition changed after the tool was chosen, and it waits to be chosen again. */
  changed: boolean;
}

interface ServerRow {
  id: string;
  guild_id: string;
  name: string;
  url: string;
  registered_by: string;
  everyone: number;
  encrypted_token: string | null;
  iv: string | null;
  auth_tag: string | null;
  sign_in_id: string | null;
  version: number;
  created_at: number;
}

interface ToolRow {
  name: string;
  definition: string;
  access: McpAccess;
  changed: number;
}

export interface IMcpServerRepository {
  /** Runs `work`, which must not await, as one transaction that an error rolls back. */
  transaction<T>(work: () => T): T;
  /** In the order of registration. */
  list(guildId: string): McpServerRecord[];
  find(id: string): McpServerRecord | null;
  insert(server: McpServerRecord): void;
  bumpVersion(id: string): void;
  /** Only while the stored token is still the one with `iv`. */
  replaceToken(id: string, iv: string, token: EncryptedToken): boolean;
  setSignIn(id: string, signInId: string, token: EncryptedToken): void;
  delete(id: string): boolean;
  deleteByGuild(guildId: string): number;
  deleteGuildsNotIn(guildIds: readonly string[]): number;
  listUsers(id: string): string[];
  listRoles(id: string): string[];
  /** Replaces the users and the roles. */
  setUsers(id: string, users: McpUsers): void;
  /** In the order of the names. With `chosen`, only those that a reply may use. */
  listTools(id: string, chosen?: boolean): McpToolRecord[];
  findTool(id: string, name: string): McpToolRecord | null;
  putTool(id: string, tool: McpToolRecord): void;
  deleteTool(id: string, name: string): void;
}

function toServer(row: ServerRow): McpServerRecord {
  return {
    id: row.id,
    guildId: row.guild_id,
    name: row.name,
    url: row.url,
    registeredBy: row.registered_by,
    everyone: row.everyone === 1,
    token:
      row.encrypted_token !== null && row.iv !== null && row.auth_tag !== null
        ? { ciphertext: row.encrypted_token, iv: row.iv, authTag: row.auth_tag }
        : null,
    signInId: row.sign_in_id,
    version: row.version,
    createdAt: row.created_at,
  };
}

function toTool(row: ToolRow): McpToolRecord {
  return { ...row, changed: row.changed === 1 };
}

export class McpServerRepository implements IMcpServerRepository {
  constructor(private readonly db: Database) {}

  transaction<T>(work: () => T): T {
    return this.db.transaction(work).immediate();
  }

  list(guildId: string): McpServerRecord[] {
    return this.db
      .query<ServerRow, [string]>(
        "SELECT * FROM mcp_servers WHERE guild_id = ? ORDER BY created_at, rowid",
      )
      .all(guildId)
      .map(toServer);
  }

  find(id: string): McpServerRecord | null {
    const row = this.db
      .query<ServerRow, [string]>("SELECT * FROM mcp_servers WHERE id = ?")
      .get(id);
    return row ? toServer(row) : null;
  }

  insert(server: McpServerRecord): void {
    this.db
      .query(
        `INSERT INTO mcp_servers
           (id, guild_id, name, url, registered_by, everyone, encrypted_token, iv, auth_tag, sign_in_id, version, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        server.id,
        server.guildId,
        server.name,
        server.url,
        server.registeredBy,
        server.everyone ? 1 : 0,
        server.token?.ciphertext ?? null,
        server.token?.iv ?? null,
        server.token?.authTag ?? null,
        server.signInId,
        server.version,
        server.createdAt,
      );
  }

  bumpVersion(id: string): void {
    this.db.query("UPDATE mcp_servers SET version = version + 1 WHERE id = ?").run(id);
  }

  replaceToken(id: string, iv: string, token: EncryptedToken): boolean {
    return (
      this.db
        .query(
          "UPDATE mcp_servers SET encrypted_token = ?, iv = ?, auth_tag = ? WHERE id = ? AND iv = ?",
        )
        .run(token.ciphertext, token.iv, token.authTag, id, iv).changes > 0
    );
  }

  setSignIn(id: string, signInId: string, token: EncryptedToken): void {
    this.db
      .query(
        "UPDATE mcp_servers SET encrypted_token = ?, iv = ?, auth_tag = ?, sign_in_id = ? WHERE id = ?",
      )
      .run(token.ciphertext, token.iv, token.authTag, signInId, id);
  }

  delete(id: string): boolean {
    return this.db.query("DELETE FROM mcp_servers WHERE id = ?").run(id).changes > 0;
  }

  deleteByGuild(guildId: string): number {
    const count = this.list(guildId).length;
    this.db.query("DELETE FROM mcp_servers WHERE guild_id = ?").run(guildId);
    return count;
  }

  deleteGuildsNotIn(guildIds: readonly string[]): number {
    const left = this.db
      .query<{ guild_id: string }, []>("SELECT DISTINCT guild_id FROM mcp_servers")
      .all()
      .filter(({ guild_id }) => !guildIds.includes(guild_id));
    return left.reduce((removed, { guild_id }) => removed + this.deleteByGuild(guild_id), 0);
  }

  listUsers(id: string): string[] {
    return this.db
      .query<{ user_id: string }, [string]>(
        "SELECT user_id FROM mcp_server_users WHERE server_id = ? ORDER BY rowid",
      )
      .all(id)
      .map(({ user_id }) => user_id);
  }

  listRoles(id: string): string[] {
    return this.db
      .query<{ role_id: string }, [string]>(
        "SELECT role_id FROM mcp_server_roles WHERE server_id = ? ORDER BY rowid",
      )
      .all(id)
      .map(({ role_id }) => role_id);
  }

  setUsers(id: string, { everyone, userIds, roleIds }: McpUsers): void {
    this.db.query("UPDATE mcp_servers SET everyone = ? WHERE id = ?").run(everyone ? 1 : 0, id);
    this.db.query("DELETE FROM mcp_server_users WHERE server_id = ?").run(id);
    for (const userId of userIds)
      this.db
        .query("INSERT INTO mcp_server_users (server_id, user_id) VALUES (?, ?)")
        .run(id, userId);
    this.db.query("DELETE FROM mcp_server_roles WHERE server_id = ?").run(id);
    for (const roleId of roleIds)
      this.db
        .query("INSERT INTO mcp_server_roles (server_id, role_id) VALUES (?, ?)")
        .run(id, roleId);
  }

  listTools(id: string, chosen = false): McpToolRecord[] {
    return this.db
      .query<ToolRow, [string, number]>(
        `SELECT name, definition, access, changed FROM mcp_server_tools
         WHERE server_id = ? AND (? = 0 OR access <> 'unused') ORDER BY name`,
      )
      .all(id, chosen ? 1 : 0)
      .map(toTool);
  }

  findTool(id: string, name: string): McpToolRecord | null {
    const row = this.db
      .query<ToolRow, [string, string]>(
        "SELECT name, definition, access, changed FROM mcp_server_tools WHERE server_id = ? AND name = ?",
      )
      .get(id, name);
    return row ? toTool(row) : null;
  }

  putTool(id: string, tool: McpToolRecord): void {
    this.db
      .query(
        `INSERT INTO mcp_server_tools (server_id, name, definition, access, changed) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(server_id, name) DO UPDATE SET
           definition = excluded.definition, access = excluded.access, changed = excluded.changed`,
      )
      .run(id, tool.name, tool.definition, tool.access, tool.changed ? 1 : 0);
  }

  deleteTool(id: string, name: string): void {
    this.db.query("DELETE FROM mcp_server_tools WHERE server_id = ? AND name = ?").run(id, name);
  }
}

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type McpServerRecord, McpServerRepository } from "../../../src/db/repositories/mcpServer";
import { applyMigrations, assertEncryptionKeyConfigured } from "../../../src/db/schema";

function server(id: string, guildId = "g1", overrides: Partial<McpServerRecord> = {}) {
  return {
    id,
    guildId,
    name: id,
    url: `https://${id}.example/mcp`,
    registeredBy: "owner",
    everyone: false,
    token: null,
    signInId: null,
    version: 1,
    createdAt: 1,
    ...overrides,
  };
}

describe("MCP server persistence", () => {
  let db: Database;
  let repo: McpServerRepository;
  beforeEach(() => {
    db = new Database(":memory:");
    db.run("PRAGMA foreign_keys = ON");
    applyMigrations(db);
    repo = new McpServerRepository(db);
  });
  afterEach(() => db.close());

  test("returns what was stored, in the order of registration", () => {
    const later = server("a", "g1", { createdAt: 2 });
    const earlier = server("b", "g1", {
      everyone: true,
      token: { ciphertext: "cipher", iv: "iv", authTag: "tag" },
    });
    repo.insert(later);
    repo.insert(earlier);
    repo.insert(server("c", "g2"));
    expect(repo.list("g1")).toEqual([earlier, later]);
    expect(repo.find("b")).toEqual(earlier);
    expect(repo.find("missing")).toBeNull();
  });

  test("replaces the users and the roles, and updates one tool without touching the others", () => {
    repo.insert(server("a"));
    repo.setUsers("a", { everyone: false, userIds: ["u2", "u1"], roleIds: ["r1"] });
    repo.setUsers("a", { everyone: true, userIds: ["u3"], roleIds: ["r3", "r2"] });
    expect(repo.listUsers("a")).toEqual(["u3"]);
    expect(repo.listRoles("a")).toEqual(["r3", "r2"]);
    expect(repo.find("a")?.everyone).toBe(true);

    const tool = { name: "z", definition: "{}", access: "unused", changed: false } as const;
    repo.putTool("a", tool);
    repo.putTool("a", { ...tool, name: "b" });
    repo.putTool("a", { ...tool, definition: "new", access: "write", changed: true });
    expect(repo.listTools("a")).toEqual([
      { ...tool, name: "b" },
      { ...tool, definition: "new", access: "write", changed: true },
    ]);
    repo.deleteTool("a", "b");
    expect(repo.findTool("a", "b")).toBeNull();
    expect(repo.findTool("a", "z")?.definition).toBe("new");
  });

  test("removes the users, the roles, and the tools with their server, and only the guilds left", () => {
    for (const [id, guildId] of [
      ["a", "g1"],
      ["b", "g1"],
      ["c", "g2"],
      ["d", "g3"],
    ]) {
      repo.insert(server(id, guildId));
      repo.setUsers(id, { everyone: false, userIds: ["u"], roleIds: ["r"] });
      repo.putTool(id, { name: "t", definition: "{}", access: "read", changed: false });
    }
    expect(repo.delete("a")).toBe(true);
    expect(repo.delete("a")).toBe(false);
    expect(repo.deleteByGuild("g1")).toBe(1);
    expect(repo.deleteGuildsNotIn(["g3"])).toBe(1);
    for (const table of ["mcp_server_users", "mcp_server_roles", "mcp_server_tools"])
      expect(db.query(`SELECT DISTINCT server_id AS id FROM ${table}`).all()).toEqual([
        { id: "d" },
      ]);
    expect(repo.deleteGuildsNotIn([])).toBe(1);
  });

  test("replaces a token only while it is the one that was read", () => {
    const token = (iv: string) => ({ ciphertext: `of ${iv}`, iv, authTag: "tag" });
    repo.insert(server("a", "g1", { token: token("1"), signInId: "first" }));
    repo.insert(server("b", "g1", { token: token("1") }));
    expect(repo.replaceToken("a", "1", token("2"))).toBe(true);
    expect(repo.replaceToken("a", "1", token("3"))).toBe(false);
    expect(repo.find("a")).toMatchObject({ token: token("2"), signInId: "first" });
    repo.setSignIn("a", "second", token("4"));
    expect(repo.find("a")).toMatchObject({ token: token("4"), signInId: "second" });
    expect(repo.find("b")).toMatchObject({ token: token("1"), signInId: null });
    expect(repo.replaceToken("missing", "1", token("2"))).toBe(false);
  });

  test("a registration of an earlier version has no sign-in", () => {
    repo.insert(server("a"));
    db.run("ALTER TABLE mcp_servers DROP COLUMN sign_in_id");
    applyMigrations(db);
    expect(repo.find("a")).toEqual(server("a"));
  });

  test("undoes a transaction that throws", () => {
    expect(() =>
      repo.transaction(() => {
        repo.insert(server("a"));
        throw new Error("stop");
      }),
    ).toThrow("stop");
    expect(repo.find("a")).toBeNull();
  });

  test("startup needs ENCRYPTION_KEY only while a token is stored", () => {
    repo.insert(server("a"));
    expect(() => assertEncryptionKeyConfigured(db, undefined)).not.toThrow();
    repo.insert(server("b", "g1", { token: { ciphertext: "c", iv: "i", authTag: "t" } }));
    expect(() => assertEncryptionKeyConfigured(db, undefined)).toThrow("mcp_servers");
    expect(() => assertEncryptionKeyConfigured(db, "12".repeat(32))).not.toThrow();
  });
});

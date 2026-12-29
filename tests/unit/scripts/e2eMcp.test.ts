import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  entryTitles,
  MCP_TOOL_LABEL,
  missingEntries,
  registerMcpFixture,
  removeMcpFixture,
  resultsShown,
  verifyMcpCard,
} from "../../../scripts/e2e/mcp";
import { type DiscordMessage, SCENARIOS } from "../../../scripts/e2e/scenarios";
import { McpServerRepository } from "../../../src/db/repositories/mcpServer";
import { applyMigrations } from "../../../src/db/schema";
import { buildFinalContainer } from "../../../src/utils/chatContainerBuilder";

describe("e2e: MCP fixture", () => {
  test("reads the titles of the asked entries, and none of a deeper one", () => {
    const contents = [
      "Available pages:",
      "- 2 Core",
      "  - 2.1 Global Object",
      "    - 2.1.1 Details",
      "- 3 Tools",
      "  - 3.1 Lexer and Parser",
      "  - 3.10 Others",
    ].join("\n");
    expect(entryTitles(contents)).toEqual(["Global Object", "Lexer and Parser"]);
    expect(entryTitles("- 2.1.1 Details")).toEqual([]);
  });

  test("stops before anything is posted when the deployment has MCP off", async () => {
    const request = async (): Promise<Response> => {
      throw new Error("no request expected");
    };
    const env = { databasePath: "/nonexistent", testerBotId: "1" };
    expect(await registerMcpFixture("2", request, env, "read")).toEqual([
      expect.stringContaining("MCP_ENABLED=true"),
    ]);
  });

  test("wants the card to answer the request and to show the argument", async () => {
    const card = {
      author: { id: "bot" },
      message_reference: { message_id: "9" },
      referenced_message: { content: "oven-sh/bun" },
      components: [{ custom_id: "mcpw:run:0" }, { content: "oven-sh/bun" }],
    };
    const verify = (messages: unknown[]): Promise<string[]> =>
      verifyMcpCard("9", "2", async () => Response.json(messages), "bot");
    expect(await verify([card])).toEqual([]);
    for (const other of [
      { ...card, author: { id: "x" } },
      { ...card, message_reference: { message_id: "8" } },
      { ...card, components: [{ content: "oven-sh/bun" }] },
    ])
      expect(await verify([other])).toEqual([expect.stringContaining("no card with")]);
    expect(await verify([{ ...card, components: [card.components[0]] }])).toEqual([
      expect.stringContaining("no card shows"),
    ]);
  });

  test("the tool's name counts in the reasoning, for the read and against the card", () => {
    const container = buildFinalContainer({
      text: "答え",
      modelName: "m",
      color: 1,
      isFirst: true,
      isLast: true,
      metadata: { showDetails: false },
      reasoning: { text: `**使ったツール:** \`${MCP_TOOL_LABEL}\``, needsFile: false },
    }).toJSON();
    const message = {
      id: "1",
      content: "",
      author: { id: "2", username: "b" },
      components: [container],
    };
    const problems = (name: string): string =>
      (
        SCENARIOS.find((scenario) => scenario.name === name)?.check({
          messages: [message as unknown as DiscordMessage],
          body: "答え",
          footers: [],
          isError: false,
        }) ?? []
      ).join();
    expect(problems("mcp")).not.toContain("nor the footer names");
    expect(problems("mcp-card")).toContain(MCP_TOOL_LABEL);
  });

  test("a reply without the tool's name fails, and one whose entries are not known", () => {
    const scenario = SCENARIOS.find(({ name }) => name === "mcp");
    const problems = scenario?.check({ messages: [], body: "", footers: [], isError: false });
    expect(problems).toContainEqual(expect.stringContaining("nor the footer names"));
    expect(problems).toContainEqual(expect.stringContaining("not known"));
  });

  test("tells a reply with the server's text from one without it", () => {
    const entries = ["Global Object", "Lexer"];
    expect(missingEntries("Global Object, Lexer", entries)).toEqual([]);
    expect(missingEntries("Lexer", entries)).toEqual([expect.stringContaining("Global Object")]);
    const footer = "Tokens: 1";
    expect(resultsShown({ body: "press the button", footer }, entries)).toEqual([]);
    expect(resultsShown({ body: "Lexer", footer }, entries)).toHaveLength(1);
    expect(
      resultsShown(
        { body: "", footer: "使った MCP ツール: `e2ewiki/read_wiki_structure`" },
        entries,
      ),
    ).toHaveLength(1);
  });

  test("the cleanup removes the scenario's registration with its tools, and no other", () => {
    const dir = mkdtempSync(join(tmpdir(), "e2e-mcp-"));
    try {
      const databasePath = join(dir, "bot.db");
      const db = new Database(databasePath);
      applyMigrations(db);
      const repository = new McpServerRepository(db);
      const add = (id: string, guildId: string, name: string, registeredBy: string): void => {
        repository.insert({
          id,
          guildId,
          name,
          url: "https://mcp.example/",
          registeredBy,
          everyone: false,
          token: null,
          signInId: null,
          version: 1,
          createdAt: 1,
        });
        repository.putTool(id, { name: "t", definition: "{}", access: "read", changed: false });
      };
      add("fixture", "guild", "e2ewiki", "tester");
      add("other-name", "guild", "docs", "tester");
      add("other-person", "guild2", "e2ewiki", "someone");
      expect(removeMcpFixture({ databasePath, testerBotId: "tester" })).toEqual([]);
      expect(repository.list("guild").map(({ id }) => id)).toEqual(["other-name"]);
      expect(repository.list("guild2").map(({ id }) => id)).toEqual(["other-person"]);
      expect(repository.listTools("fixture")).toEqual([]);
      expect(repository.listTools("other-name")).toHaveLength(1);
      db.close();
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

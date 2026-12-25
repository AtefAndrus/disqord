import { describe, expect, test } from "bun:test";
import { entryTitles, registerMcpFixture, verifyMcpCard } from "../../../scripts/e2e/mcp";
import { SCENARIOS } from "../../../scripts/e2e/scenarios";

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

  test("a reply without the server's text or the tool's name fails", () => {
    const scenario = SCENARIOS.find(({ name }) => name === "mcp");
    const reply = { messages: [], body: "", footers: [], isError: false };
    expect(scenario?.check(reply)).toContainEqual(expect.stringContaining("does not name"));
  });
});

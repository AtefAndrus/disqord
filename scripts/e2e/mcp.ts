import { Database } from "bun:sqlite";
import { MCP_APPROVAL_PREFIX } from "../../src/bot/mcpApprovalCard";
import { McpServerRepository } from "../../src/db/repositories/mcpServer";
import { McpClient } from "../../src/llm/mcpClient";
import { McpService } from "../../src/services/mcpService";
import { cronPreconditions, guildOf, type ScenarioEnv } from "./cron";

type Request = (path: string, init?: RequestInit) => Promise<Response>;

/** Public, needs no token, and answers with the table of contents of a repository's documentation. */
const URL = "https://mcp.deepwiki.com/mcp";
const TOOL = "read_wiki_structure";
const SERVER_NAME = "e2ewiki";
export const MCP_TOOL_NAME = `mcp_${SERVER_NAME}_${TOOL}` as const;
export const MCP_TOOL_LABEL = `${SERVER_NAME}/${TOOL}`;
export const MCP_REPOSITORY = "oven-sh/bun";
/** The entries the bot is asked for; what they are called is known only from the tool's result. */
export const MCP_ENTRIES = ["2.1", "3.1"] as const;

let titles: string[] = [];

/** The titles of `MCP_ENTRIES` in a table of contents such as `  - 2.1 Event Loop`. */
export function entryTitles(contents: string): string[] {
  return MCP_ENTRIES.flatMap((number) => {
    const line = contents.split("\n").find((entry) => entry.trim().startsWith(`- ${number} `));
    return line ? [line.trim().slice(`- ${number} `.length)] : [];
  });
}

/** Why the body does not show that the tool's result reached the model. */
export function missingEntries(body: string, expected: readonly string[] = titles): string[] {
  if (expected.length === 0) return ["the entries to look for are not known"];
  return expected
    .filter((title) => !body.includes(title))
    .map((title) => `the reply does not have the entry "${title}"`);
}

/** Why the reply shows that a writing tool ran before anybody approved it. */
export function resultsShown(
  { body, footer }: { body: string; footer: string },
  expected: readonly string[] = titles,
): string[] {
  return [
    ...(footer.includes(MCP_TOOL_LABEL) ? [`the footer names ${MCP_TOOL_LABEL} as used`] : []),
    ...expected
      .filter((title) => body.includes(title))
      .map((title) => `the reply has "${title}", which only the tool returns`),
  ];
}

function openDatabase(path: string): Database {
  const db = new Database(path, { readwrite: true, create: false });
  // The bot writes to the same file.
  db.run("PRAGMA busy_timeout = 5000");
  db.run("PRAGMA foreign_keys = ON");
  return db;
}

/**
 * Registers the server as the tester, who alone may use it then. The bot asks Discord whether
 * the tester may use `/config`, so the tester needs that permission, as for a proposed job.
 */
export async function registerMcpFixture(
  channelId: string,
  request: Request,
  env: ScenarioEnv,
  access: "read" | "write",
): Promise<string[]> {
  if (!env.mcpEnabled) return ["MCP is off for this deployment: set MCP_ENABLED=true in .env"];
  const blockers = await cronPreconditions(channelId, request, env);
  if (blockers.length > 0) return blockers;
  const guildId = await guildOf(channelId, request);
  // A killed run leaves its row, whose name would be taken.
  removeMcpFixture(env);

  const client = new McpClient();
  const connection = await client.open({ url: URL, allowPrivate: false });
  try {
    const tool = connection.tools.find(({ name }) => name === TOOL);
    if (!tool) return [`${URL} no longer offers ${TOOL}`];
    const result = await connection.callTool(
      tool,
      { repoName: MCP_REPOSITORY },
      { timeoutMs: 30_000 },
    );
    titles = entryTitles(result.text);
    if (result.isError || titles.length < MCP_ENTRIES.length)
      return [`${TOOL} did not return the entries ${MCP_ENTRIES.join(" and ")}`];
  } finally {
    await connection.close();
  }

  if (env.interrupted?.aborted) return ["interrupted before the server was registered"];
  const db = openDatabase(env.databasePath);
  try {
    const service = new McpService(
      new McpServerRepository(db),
      client,
      null,
      new Map(),
      async () => !env.interrupted?.aborted,
      async () => [],
      () => {},
    );
    const userId = env.testerBotId;
    const registered = await service.register({ guildId, userId, name: SERVER_NAME, url: URL });
    if (!("server" in registered))
      return [
        `cannot register the server: ${"error" in registered ? registered.error : "it asks for a sign-in"}`,
      ];
    const { id: serverId, version } = registered.server;
    const refused = service.setAccess(
      { guildId, serverId, userId, version },
      new Map([[TOOL, access]]),
    );
    return refused ? [`cannot choose the tool: ${refused}`] : [];
  } finally {
    db.close();
  }
}

/** The card that asks for the approval of a write; `excludeFromReply` hides it from the reply. */
export function isMcpCard(message: { components?: unknown[] }): boolean {
  return JSON.stringify(message.components ?? []).includes(`"${MCP_APPROVAL_PREFIX}run:`);
}

/** The approval is left out: a bot cannot press a button. */
export async function verifyMcpCard(
  triggerId: string,
  channelId: string,
  request: Request,
  botId: string,
): Promise<string[]> {
  const recent = await request(`/channels/${channelId}/messages?after=${triggerId}&limit=50`);
  if (!recent.ok) return [`cannot read messages: HTTP ${recent.status}`];
  const messages = (await recent.json()) as {
    author?: { id?: string };
    message_reference?: { message_id?: string };
    components?: unknown[];
  }[];
  const cards = messages.filter(
    (message) =>
      message.author?.id === botId &&
      message.message_reference?.message_id === triggerId &&
      isMcpCard(message),
  );
  if (cards.length === 0) return ["no card with a 実行 button replied to the request"];
  // The message as a whole also holds the request it answers, which names the argument.
  return cards.some(({ components }) => JSON.stringify(components).includes(MCP_REPOSITORY))
    ? []
    : [`no card shows the argument ${MCP_REPOSITORY}`];
}

/** Asks Discord nothing, so that it also works when Discord does not answer. No person registers as the tester. */
export function removeMcpFixture(env: ScenarioEnv): string[] {
  const db = openDatabase(env.databasePath);
  try {
    db.query("DELETE FROM mcp_servers WHERE name=? AND registered_by=?").run(
      SERVER_NAME,
      env.testerBotId,
    );
    return [];
  } finally {
    db.close();
  }
}

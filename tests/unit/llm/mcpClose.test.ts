import { expect, test } from "bun:test";
import { McpClient } from "../../../src/llm/mcpClient";
import { startFakeMcpServer } from "../../helpers/fakeMcpServer";

// A separate file lets Bun run other tests during the real three-second timeout.
test("do not wait longer than 3 seconds for the end of a session", async () => {
  const server = startFakeMcpServer({
    era: "legacy",
    intercept: (method) => (method === "DELETE" ? new Promise(() => {}) : undefined),
  });
  try {
    const connection = await new McpClient().open({ url: server.url, allowPrivate: true });
    const before = performance.now();
    await connection.close();
    expect(performance.now() - before).toBeWithin(2_900, 4_500);
    expect(server.received).toContain("DELETE");
  } finally {
    await server.stop();
  }
});

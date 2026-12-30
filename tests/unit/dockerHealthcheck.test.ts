import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The script of the Dockerfile's exec-form `HEALTHCHECK CMD ["bun", "-e", ...]`. */
function healthcheckScript(): string {
  const dockerfile = readFileSync(join(import.meta.dir, "../../Dockerfile"), "utf-8");
  const command = /^HEALTHCHECK [\s\S]*?CMD (\[.*\])$/m.exec(dockerfile)?.[1];
  if (!command) throw new Error("HEALTHCHECK CMD not found in Dockerfile");
  return (JSON.parse(command) as string[])[2] ?? "";
}

async function requestedUrl(env: Record<string, string>): Promise<string> {
  let requested = "";
  const fetchStub = (url: string): Promise<{ ok: boolean }> => {
    requested = url;
    return Promise.resolve({ ok: true });
  };
  const run = new Function("fetch", "process", `return ${healthcheckScript()}`);
  await run(fetchStub, { env, exit: (): void => {} });
  return requested;
}

describe("Dockerfile HEALTHCHECK", () => {
  test("requests the port in HEALTH_PORT", async () => {
    expect(await requestedUrl({ HEALTH_PORT: "3187" })).toBe("http://localhost:3187/health");
  });

  test("requests port 3000 without HEALTH_PORT", async () => {
    expect(await requestedUrl({})).toBe("http://localhost:3000/health");
  });
});

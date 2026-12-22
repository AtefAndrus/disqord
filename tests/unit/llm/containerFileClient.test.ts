import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { ContainerFileClient } from "../../../src/llm/containerFileClient";

const FILE = {
  type: "container_file_citation" as const,
  container_id: "run_1_abcdef01",
  file_id: "cfile_b3V0L2EuY3N2",
  filename: "out/a.csv",
  start_index: 0,
  end_index: 0,
};
const URL_BASE = "https://openrouter.ai/api/v1/containers/run_1_abcdef01/files/cfile_b3V0L2EuY3N2";
const originalFetch = globalThis.fetch;
let respond: () => Response;
let fetchMock: ReturnType<typeof mock>;

beforeEach(() => {
  fetchMock = mock(async () => respond());
  globalThis.fetch = fetchMock as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("ContainerFileClient", () => {
  const client = new ContainerFileClient("test-key");
  const { signal } = new AbortController();

  test("reads the size and the content with the key that ran the shell", async () => {
    respond = () => Response.json({ bytes: 3, path: "out/a.csv" });
    expect(await client.size(FILE, signal)).toBe(3);
    respond = () => new Response(new Uint8Array([1, 2, 3]));
    expect([...(await client.download(FILE, 3, signal))]).toEqual([1, 2, 3]);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([URL_BASE, `${URL_BASE}/content`]);
    for (const [, init] of fetchMock.mock.calls) {
      expect(init.headers).toEqual({ Authorization: "Bearer test-key" });
      expect(init.signal).toBe(signal);
    }
  });

  test("refuses a file that is larger than allowed, whatever Content-Length says", async () => {
    let pulled = 0;
    respond = () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            pulled += 1;
            controller.enqueue(new Uint8Array(1024));
          },
        }),
        { headers: { "Content-Length": "1" } },
      );
    await expect(client.download(FILE, 4096, signal)).rejects.toThrow("exceeds 4096 bytes");
    await Bun.sleep(5);
    expect(pulled).toBeLessThan(10);
  });

  test.each([
    ["an HTTP error", () => Response.json({ error: { message: "secret" } }, { status: 404 })],
    ["a missing size", () => Response.json({ path: "out/a.csv" })],
    ["a negative size", () => Response.json({ bytes: -1 })],
    ["a body that is not JSON", () => new Response("<html>")],
  ])("rejects %s", async (_name, response) => {
    respond = response;
    await expect(client.size(FILE, signal)).rejects.toThrow();
  });

  test("does not repeat a malformed metadata body, which the caller would log", async () => {
    respond = () => new Response("secret_token {");
    const error = await client.size(FILE, signal).catch((reason: unknown) => reason);
    expect(String(error)).toContain("not JSON");
    expect(String(error)).not.toContain("secret_token");
  });

  test("does not repeat what an error response says", async () => {
    respond = () => Response.json({ error: { message: "secret" } }, { status: 403 });
    const error = await client.download(FILE, 10, signal).catch((reason: unknown) => reason);
    expect(String(error)).toContain("HTTP 403");
    expect(String(error)).not.toContain("secret");
  });
});

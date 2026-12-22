import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { DiscordAPIError, type Message, type MessageCreateOptions, MessageType } from "discord.js";
import { createMessageCreateHandler } from "../../../../src/bot/events/messageCreate";
import type { ShellRunRecord } from "../../../../src/llm/toolLoop";
import type { IChatService } from "../../../../src/services/chatService";
import type { IModelService } from "../../../../src/services/modelService";
import {
  createMockApiKeyService,
  createMockGuildSettings,
  createMockSettingsService,
} from "../../../helpers/mockFactories";

const CONTAINER = "run_trigger_abcdef01";
const SHELL: ShellRunRecord = {
  containerId: CONTAINER,
  items: [
    {
      type: "openrouter:shell",
      status: "completed",
      container_id: CONTAINER,
      action: { commands: ["python3 sum.py"] },
      output: [{ stdout: "5050", stderr: "", outcome: { type: "exit", exit_code: 0 } }],
      files: [
        {
          type: "container_file_citation",
          container_id: CONTAINER,
          file_id: "cfile_abc",
          filename: "sum.csv",
          start_index: 0,
          end_index: 0,
        },
      ],
    },
  ],
  unreadableCount: 0,
  omittedCount: 0,
  aborted: false,
};
const originalFetch = globalThis.fetch;
let log: string[];
let requests: { url: string; authorization: string }[];
let triggerDeleted: boolean;
let editFails: boolean;

beforeEach(() => {
  log = [];
  requests = [];
  triggerDeleted = false;
  editFails = false;
  globalThis.fetch = mock(async (url: string, init: RequestInit) => {
    requests.push({ url, authorization: new Headers(init.headers).get("authorization") ?? "" });
    return url.endsWith("/content") ? new Response("a,b") : Response.json({ bytes: 3 });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

function contentOf(payload: MessageCreateOptions): string {
  return JSON.stringify(payload.components);
}

async function reply(result: Record<string, unknown>, isClosing = false): Promise<void> {
  let sent = 0;
  const channel = {
    id: "channel",
    isThread: () => false,
    send: mock(async (payload: MessageCreateOptions) => {
      sent += 1;
      const id = `m${sent}`;
      const text = contentOf(payload);
      const kind = payload.files ? "files" : text.includes("### コード実行") ? "run" : "page";
      log.push(`send ${kind} ${id}`);
      return {
        id,
        edit: mock(async () => {
          if (editFails) throw new Error("edit failed");
          log.push(`edit ${id}`);
        }),
        delete: mock(async () => log.push(`delete ${id}`)),
      };
    }),
    messages: {
      fetch: mock(async () => {
        if (triggerDeleted)
          throw new DiscordAPIError({ code: 10008, message: "" }, 10008, 404, "GET", "x", {});
      }),
      delete: mock(async (id: string) => log.push(`delete ${id}`)),
    },
  };
  const message = {
    id: "trigger",
    content: "<@bot> request",
    type: MessageType.Default,
    channel,
    mentions: { has: mock(() => true) },
    author: { id: "user", username: "user", bot: false },
    member: null,
    client: { user: { id: "bot" } },
    guild: { id: "guild", members: { me: null } },
    attachments: { values: () => [] },
    reply: mock(async () => log.push("error notice")),
  } as unknown as Message;
  const closing = new AbortController();
  const chatService = {
    get isClosing() {
      return closing.signal.aborted;
    },
    closingSignal: closing.signal,
    generateChatResponse: mock(async () => {
      if (isClosing) closing.abort();
      return { history: [], generations: [], shellRuns: SHELL, ...result };
    }),
  };
  const apiKeyService = createMockApiKeyService();
  apiKeyService.resolveForMention = mock(() => ({
    key: "member-key",
    source: "user" as const,
  })) as typeof apiKeyService.resolveForMention;
  await createMessageCreateHandler(
    chatService as unknown as IChatService,
    {
      ...createMockSettingsService(),
      getGuildSettings: mock(async () => createMockGuildSettings({ historyEnabled: false })),
    },
    { getModelName: mock(async () => "model") } as unknown as IModelService,
    apiKeyService,
    {
      replyResults: { append: (_trigger, id) => log.push(`record ${id}`) > 0, list: () => [] },
    },
  )(message);
}

const FINAL = { status: "final", text: "answer" };

describe("shell results after a reply", () => {
  test("follow the finished answer, which is not written again", async () => {
    await reply({ ...FINAL, finishReason: "stop" });
    expect(log).toEqual([
      "send page m1",
      "edit m1",
      "send run m2",
      "record m2",
      "send files m3",
      "record m3",
    ]);
  });

  test("are read with the key that paid for the reply", async () => {
    await reply({ ...FINAL, finishReason: "stop" });
    const base = `https://openrouter.ai/api/v1/containers/${CONTAINER}/files/cfile_abc`;
    expect(requests).toEqual([
      { url: base, authorization: "Bearer member-key" },
      { url: `${base}/content`, authorization: "Bearer member-key" },
    ]);
  });

  test.each([
    ["length", { ...FINAL, finishReason: "length" }],
    ["content_filter", { ...FINAL, finishReason: "content_filter" }],
    [
      "an unfinished run",
      { ...FINAL, finishReason: "stop", shellRuns: { ...SHELL, aborted: true } },
    ],
    ["an error", { status: "error", error: new Error("failed") }],
  ])("leave the files out after %s", async (_name, result) => {
    await reply(result);
    expect(log.filter((line) => line.startsWith("send run"))).toHaveLength(1);
    expect(log.some((line) => line.startsWith("send files"))).toBe(false);
    expect(log.at(-1)).toStartWith("record");
    expect(requests).toEqual([]);
  });

  test("come after the notice of a failed reply", async () => {
    await reply({ status: "error", error: new Error("failed") });
    expect(log.indexOf("error notice")).toBeGreaterThan(-1);
    expect(log.indexOf("error notice")).toBeLessThan(
      log.findIndex((l) => l.startsWith("send run")),
    );
  });

  test.each([
    ["a stopped reply", { status: "cancelled" }, false],
    ["a shutdown", { ...FINAL, finishReason: "stop" }, true],
    [
      "a reply without a shell run",
      { ...FINAL, finishReason: "stop", shellRuns: undefined },
      false,
    ],
  ])("are absent after %s", async (_name, result, isClosing) => {
    await reply(result, isClosing);
    expect(log.filter((line) => line.startsWith("send"))).toEqual(["send page m1"]);
    expect(requests).toEqual([]);
  });

  test("are absent after a stopped reply whose last page could not be written", async () => {
    editFails = true;
    await reply({ status: "cancelled" });
    expect(log).toContain("error notice");
    expect(log.some((line) => line.startsWith("send run"))).toBe(false);
  });

  test("are not sent when the message was deleted meanwhile", async () => {
    triggerDeleted = true;
    await reply({ ...FINAL, finishReason: "stop" });
    expect(log.some((line) => line.startsWith("send run"))).toBe(false);
  });
});

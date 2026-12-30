import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import {
  type APIContainerComponent,
  type ButtonInteraction,
  ComponentType,
  type Message,
  MessageFlags,
} from "discord.js";
import {
  buildMcpApprovalCard,
  buildMcpOutcome,
  fitsInCard,
  type McpCard,
  type McpCardState,
} from "../../../src/bot/mcpApprovalCard";
import { McpApprovals, type McpProposalOutcome } from "../../../src/bot/mcpApprovals";
import {
  type McpCallResult,
  McpClientError,
  type McpToolDefinition,
} from "../../../src/llm/mcpClient";
import type { McpGrant, McpRefusal } from "../../../src/services/mcpService";
import type { McpContinuation, McpRequest } from "../../../src/services/mcpToolSession";
import {
  MAX_TOTAL_BYTES_PER_MESSAGE,
  MAX_TOTAL_CHARS_PER_MESSAGE,
  measureTextBudget,
} from "../../../src/utils/chatContainerBuilder";
import type { RawDiscordMessage } from "../../../src/utils/discordMessageNormalizer";
import { logger } from "../../../src/utils/logger";

const REQUEST: McpRequest = {
  text: "頼み",
  message: {} as RawDiscordMessage,
  attachments: [],
  otherIds: [],
};
const TRIGGER = "100";
const CARD = "200";
const TOOL: McpToolDefinition = { name: "post", inputSchema: { type: "object" } };
const GRANT: McpGrant = {
  serverId: "s1",
  serverName: "notes",
  serverHost: "notes.example",
  guildId: "1",
  userId: "3",
  roleIds: [],
  signInId: null,
  access: "write",
  tool: TOOL,
  definition: JSON.stringify(TOOL),
};
const ARGS = { title: "SECRET-ARGUMENT" };

interface Payload {
  components: { toJSON(): unknown }[];
  flags?: number;
}
/** The TextDisplays, those inside a Collapsible included. */
const textsIn = (node: unknown): string[] => {
  if (typeof node !== "object" || node === null) return [];
  const { content } = node as { content?: unknown };
  return typeof content === "string" ? [content] : Object.values(node).flatMap(textsIn);
};
const foldedIn = (container: { toJSON(): unknown }): unknown[] =>
  (container.toJSON() as APIContainerComponent).components.flatMap((part) =>
    part.type === ComponentType.Collapsible
      ? part.items.map(({ label, expanded }) => [label, expanded ?? false])
      : [],
  );
const textOf = (payload: Payload): string =>
  JSON.stringify(payload.components.map((component) => component.toJSON()));

describe("McpApprovals", () => {
  const callTool = mock(
    async (..._args: unknown[]): Promise<McpCallResult> => ({
      isError: false,
      text: "",
      omitted: 0,
    }),
  );
  const close = mock(async () => {});
  const service = {
    check: mock(async (_grant: McpGrant): Promise<McpRefusal | null> => null),
    checkStored: mock((_grant: McpGrant): McpRefusal | null => null),
    connect: mock(async (_grant: McpGrant, _signal?: AbortSignal) => ({
      tools: [],
      callTool,
      close,
    })),
    compareWithCurrent: mock((): "tool_changed" | "tool_unavailable" | null => null),
  };
  const closeUnused = mock(async () => {});
  const append = mock((_trigger: string, _card: string, _kind: string) => true);
  const deleteMessage = mock(async (_id: string) => {});
  const warn = spyOn(logger, "warn");
  const track = mock((_work: Promise<unknown>) => {});
  const goOn = mock(async (_trigger: Message, _continuation: McpContinuation) => {});
  let card: string;
  /** Every heading the card had, in order. */
  let headings: (string | undefined)[];
  let deleted: boolean;
  let approvals: McpApprovals;
  let sentPayload: (Payload & Record<string, unknown>) | undefined;
  /** What happens between the arrival of the card and the answer of Discord to the bot. */
  let whileSending: () => unknown;

  const channel = { messages: { delete: deleteMessage } };
  const draw = async (payload: Payload): Promise<void> => {
    card = textOf(payload);
    headings.push(card.match(/### ([^"\\]*)/)?.[1]);
  };
  const trigger = {
    id: TRIGGER,
    reply: async (payload: Payload & Record<string, unknown>) => {
      sentPayload = payload;
      await draw(payload);
      await whileSending();
      return { id: CARD, edit: draw, channel };
    },
  } as unknown as Message;

  function propose(
    args: Record<string, unknown> = ARGS,
    { grant = GRANT, signal = new AbortController().signal } = {},
  ): Promise<McpProposalOutcome> {
    return approvals.propose({ trigger, grant, args, signal });
  }

  function press(
    action: "run" | "stop",
    {
      userId = "3",
      guildId = "1",
      customId = "",
      update = draw,
      editReply = draw,
      followUp = undefined as (() => Promise<void>) | undefined,
      reply = undefined as (() => Promise<void>) | undefined,
    } = {},
  ): { done: Promise<void>; notices: string[] } {
    const notices: string[] = [];
    const tell = async (payload: Payload): Promise<void> => {
      expect((payload.flags ?? 0) & MessageFlags.Ephemeral).toBe(MessageFlags.Ephemeral);
      notices.push(textOf(payload));
    };
    const found = textOf(sentPayload ?? { components: [] }).match(
      new RegExp(`mcpw:${action}:[0-9a-f-]+`),
    )?.[0];
    const done = approvals.press({
      customId: customId || found,
      guildId,
      user: { id: userId },
      message: { id: CARD, edit: draw, channel },
      update: async (payload: Payload) => update(payload),
      editReply,
      reply: reply ?? tell,
      followUp: followUp ?? tell,
    } as unknown as ButtonInteraction);
    return { done, notices };
  }

  beforeEach(() => {
    for (const each of [
      callTool,
      close,
      append,
      deleteMessage,
      track,
      goOn,
      ...Object.values(service),
    ])
      each.mockClear();
    callTool.mockImplementation(async () => ({
      isError: false,
      text: "SECRET-RESULT",
      omitted: 0,
    }));
    warn.mockClear();
    warn.mockImplementation(() => {});
    card = "";
    headings = [];
    deleted = false;
    sentPayload = undefined;
    whileSending = () => {};
    approvals = new McpApprovals(
      service,
      { append, list: () => [] },
      (id) => id === TRIGGER && deleted,
      track,
      goOn,
    );
  });
  afterEach(() => {
    // Until then, the arguments wait for the model to go on.
    approvals.replyEnded(TRIGGER);
    const kept = Bun.inspect(approvals, { depth: 9 });
    if (!card.includes("mcpw:run:")) expect(kept).not.toContain("SECRET-ARGUMENT");
    expect(Bun.inspect(warn.mock.calls, { depth: 9 })).not.toContain("SECRET");
    setSystemTime();
  });

  test("shows what would be sent and where, and runs nothing yet", async () => {
    const proposing = propose();
    // Whoever stops the reply does not wait for the card, so a shutdown has to.
    expect(track.mock.calls).toEqual([[proposing]]);
    expect(await proposing).toBe("awaiting_approval");
    for (const shown of ["`notes`", "`notes.example`", "`post`", "SECRET-ARGUMENT", "<@3>"])
      expect(card).toContain(shown);
    expect(sentPayload).toMatchObject({
      allowedMentions: { parse: [], repliedUser: false },
      enforceNonce: true,
      nonce: expect.any(String),
    });
    expect(append).toHaveBeenCalledWith(TRIGGER, CARD, "mcp_card");
    expect(service.connect).not.toHaveBeenCalled();
  });

  test("runs once with the shown arguments, however often it is pressed", async () => {
    await propose();
    const connecting = Promise.withResolvers<void>();
    service.connect.mockImplementationOnce(async () => {
      await connecting.promise;
      return { tools: [], callTool, close };
    });
    const first = press("run");
    const second = press("run");
    await second.done;
    expect(second.notices.join()).toContain("いま実行しています");
    expect(card).toContain("実行しています");
    expect(card).not.toContain("mcpw:");
    connecting.resolve();
    await first.done;
    expect(callTool.mock.calls).toEqual([[TOOL, ARGS, { timeoutMs: 60_000 }]]);
    expect(close).toHaveBeenCalledTimes(1);
    expect(card).toContain("実行しました");
    expect(card).toContain("SECRET-ARGUMENT");
    expect(card).toContain("SECRET-RESULT");
    expect(first.notices).toEqual([]);
    const third = press("run");
    await third.done;
    expect(third.notices.join()).toContain("実行しました");
    expect(callTool).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["someone else", { userId: "4" }, "本人だけ"],
    ["someone in another guild", { guildId: "2" }, "実行済みかもしれない"],
    [
      "a card from before a restart",
      { customId: "mcpw:run:00000000-0000-0000-0000-000000000000" },
      "実行済みかもしれない",
    ],
    ["an unknown button", { customId: "mcpw:other" }, "実行済みかもしれない"],
  ])("refuses %s, and leaves the card as it is", async (_name, options, reason) => {
    await propose();
    const before = card;
    const { done, notices } = press("run", options);
    await done;
    expect(notices.join()).toContain(reason);
    expect(card).toBe(before);
    expect(callTool).not.toHaveBeenCalled();
  });

  test("does not run a card that was declined", async () => {
    await propose();
    await press("stop").done;
    expect(card).toContain("取り消しました");
    expect(card).not.toContain("mcpw:");
    const { done, notices } = press("run");
    await done;
    expect(notices.join()).toContain("「やめる」が押されました");
    expect(callTool).not.toHaveBeenCalled();
  });

  test("does not run a card that has expired", async () => {
    approvals = new McpApprovals(service, { append, list: () => [] }, () => false, track, goOn, 5);
    await propose();
    await Bun.sleep(20);
    expect(card).toContain("期限が切れました");
    const { done, notices } = press("run");
    await done;
    expect(notices.join()).toContain("期限が切れました");
    expect(callTool).not.toHaveBeenCalled();
  });

  test("does not run a card whose time has passed, also when the timer is late", async () => {
    await propose();
    setSystemTime(Date.now() + 15 * 60_000);
    const { done, notices } = press("run");
    await done;
    for (const shown of [card, notices.join()]) expect(shown).toContain("期限が切れました");
    expect(card).not.toContain("mcpw:");
    expect(callTool).not.toHaveBeenCalled();
  });

  test("disables a declined card also when Discord does not take the answer to the press", async () => {
    await propose();
    const update = async (): Promise<void> => {
      throw new Error("Unknown interaction");
    };
    await press("stop", { update }).done;
    expect(card).toContain("取り消しました");
    expect(card).not.toContain("mcpw:");
  });

  test.each<[string, () => unknown, string]>([
    [
      "the permission is gone",
      () => service.check.mockImplementationOnce(async () => "user_not_allowed"),
      "使える人に入っていません",
    ],
    [
      "the server cannot be reached",
      () =>
        service.connect.mockImplementationOnce(async () => {
          throw new McpClientError("unauthorized", 401);
        }),
      "認証を断られました",
    ],
    [
      "the definition is another one now",
      () => service.compareWithCurrent.mockImplementationOnce(() => "tool_changed"),
      "定義か設定が変わりました",
    ],
    [
      "the registration was removed during the connection",
      () => service.checkStored.mockImplementationOnce(() => "server_removed"),
      "登録が削除されました",
    ],
    [
      "the bot began to shut down during the connection",
      () =>
        service.connect.mockImplementationOnce(async () => {
          approvals.close();
          return { tools: [], callTool, close };
        }),
      "再起動します",
    ],
    [
      "the permission check was given up for a shutdown",
      () =>
        service.check.mockImplementationOnce(() => {
          approvals.close();
          return new Promise(() => {});
        }),
      "再起動します",
    ],
    [
      "the connection was given up for a shutdown",
      () =>
        service.connect.mockImplementationOnce(async (_grant, signal) => {
          approvals.close();
          if (signal?.aborted) throw new McpClientError("cancelled");
          return { tools: [], callTool, close: closeUnused };
        }),
      "再起動します",
    ],
    [
      "something unexpected went wrong",
      () =>
        service.check.mockImplementationOnce(async () => {
          throw new Error("SECRET");
        }),
      "接続できませんでした",
    ],
  ])("does not run when %s, and says so", async (_name, prepare, reason) => {
    await propose();
    prepare();
    const { done, notices } = press("run");
    await done;
    expect(callTool).not.toHaveBeenCalled();
    expect(closeUnused).not.toHaveBeenCalled();
    expect(card).toContain("実行していません");
    expect(card).toContain(reason);
    expect(notices).toEqual([]);
  });

  test("does not run when Discord does not take the answer to the press", async () => {
    await propose();
    const update = async (): Promise<void> => {
      throw new Error("Unknown interaction");
    };
    await press("run", { update }).done;
    expect(service.check).not.toHaveBeenCalled();
    expect(card).toContain("実行していません");
    expect(card).not.toContain("mcpw:");
  });

  test("tells an error of the tool from a write whose end is not known", async () => {
    callTool.mockImplementationOnce(async () => ({
      isError: true,
      text: "no such page",
      omitted: 2,
    }));
    await propose();
    const refused = press("run");
    await refused.done;
    expect(card).toContain("失敗しました");
    expect(card).toContain("no such page");
    expect(card).toContain("2 件");
    expect(refused.notices).toEqual([]);
    for (const error of [new McpClientError("timeout"), new Error("SECRET")]) {
      callTool.mockImplementationOnce(async () => {
        throw error;
      });
      await propose();
      const { done, notices } = press("run");
      await done;
      expect(card).toContain("実行されたか分かりません");
      expect(notices).toEqual([]);
    }
    expect(warn).toHaveBeenCalledTimes(2);
  });

  test("shows the result also when the card is gone with its message", async () => {
    await propose();
    callTool.mockImplementationOnce(async () => {
      deleted = true;
      await approvals.cancel(TRIGGER, "deleted");
      return { isError: false, text: "SECRET-RESULT", omitted: 0 };
    });
    const { done, notices } = press("run");
    await done;
    expect(notices.join()).toContain("SECRET-RESULT");
    expect(card).not.toContain("SECRET-RESULT");
  });

  test("tells the result to the person who pressed when the card cannot be changed", async () => {
    await propose();
    const { done, notices } = press("run", {
      editReply: async () => {
        throw new Error("Unknown Message");
      },
    });
    await done;
    expect(notices.join()).toContain("SECRET-RESULT");
  });

  describe("while the card is being sent", () => {
    const controller = (): AbortController => new AbortController();

    test.each<[string, (stop: AbortController) => unknown, string]>([
      ["the reply is stopped", (stop) => stop.abort(), "カードを送り終える前に"],
      [
        "the reply is made again",
        () => approvals.cancel(TRIGGER, "regenerated"),
        "返答が作り直されました",
      ],
    ])("and %s, the card is disabled", async (_name, act, reason) => {
      const stop = controller();
      whileSending = () => act(stop);
      expect(await propose(ARGS, { signal: stop.signal })).toBe("cancelled");
      expect(card).toContain(reason);
      expect(card).not.toContain("mcpw:");
      await press("run").done;
      expect(callTool).not.toHaveBeenCalled();
    });

    test("and the message is deleted, the card is deleted too", async () => {
      whileSending = async () => {
        deleted = true;
        await approvals.cancel(TRIGGER, "deleted");
      };
      expect(await propose()).toBe("cancelled");
      expect(deleteMessage.mock.calls).toEqual([[CARD]]);
      expect(append).not.toHaveBeenCalled();
      card = "";
    });

    test.each([
      ["the sending seems to fail", true, true],
      ["the card cannot be recorded", false, false],
    ])("and it is pressed, %s does not take it back", async (_name, fails, records) => {
      append.mockImplementation(() => records);
      whileSending = async () => {
        await press("run").done;
        if (fails) throw new Error("SECRET");
      };
      expect(await propose()).toBe("awaiting_approval");
      expect(callTool).toHaveBeenCalledTimes(1);
      expect(card).toContain("実行しました");
      expect(deleteMessage).not.toHaveBeenCalled();
      append.mockImplementation(() => true);
    });
  });

  test("a card whose sending seemed to fail does not run, and is recorded by a press", async () => {
    whileSending = () => {
      throw new Error("SECRET");
    };
    expect(await propose()).toBe("discord_failed");
    expect(append).not.toHaveBeenCalled();
    const { done, notices } = press("run");
    await done;
    expect(notices.join()).toContain("取り消しました");
    expect(append).toHaveBeenCalledWith(TRIGGER, CARD, "mcp_card");
    expect(callTool).not.toHaveBeenCalled();
    card = "";
  });

  test("a card whose sending seemed to fail goes with a press when its message is gone", async () => {
    whileSending = () => {
      throw new Error("SECRET");
    };
    await propose();
    deleted = true;
    const { done, notices } = press("run");
    await done;
    expect(notices.join()).toContain("取り消しました");
    const reply = async (): Promise<void> => {
      throw new Error("Unknown interaction");
    };
    await press("run", { reply }).done;
    expect(deleteMessage.mock.calls).toEqual([[CARD], [CARD]]);
    card = "";
  });

  test("keeps the arguments only while the card can still be changed or the reply can go on", async () => {
    const kept = (): boolean =>
      /SECRET-(ARGUMENT|RESULT)/.test(Bun.inspect(approvals, { depth: 9 }));
    await propose();
    expect(kept()).toBe(true);
    approvals.replyEnded(TRIGGER, {
      request: REQUEST,
      answer: "",
      earlier: [],
    });
    await press("stop").done;
    expect(kept()).toBe(false);
    await propose();
    await press("run").done;
    expect(kept()).toBe(true);
    approvals.replyEnded(TRIGGER);
    expect(kept()).toBe(false);
  });

  test.each([
    ["is refused", () => false],
    [
      "fails",
      () => {
        throw new Error("SECRET");
      },
    ],
  ])(
    "a card whose record %s is taken back, because nothing would delete it",
    async (_name, act) => {
      append.mockImplementationOnce(act);
      expect(await propose()).toBe("discord_failed");
      expect(deleteMessage.mock.calls).toEqual([[CARD]]);
      await press("run").done;
      expect(callTool).not.toHaveBeenCalled();
      card = "";
    },
  );

  test("only what still waits is cancelled with its reply", async () => {
    await propose();
    await press("run").done;
    await approvals.cancel(TRIGGER, "regenerated");
    const { done, notices } = press("run");
    await done;
    for (const shown of [card, notices.join()]) expect(shown).toContain("実行しました");
    await propose();
    await approvals.cancel("another", "regenerated");
    expect(card).toContain("mcpw:run:");
    await approvals.cancel(TRIGGER, "regenerated");
    expect(card).toContain("取り消しました");
  });

  test("a shutdown marks what is running as unknown at once, and the result still replaces it", async () => {
    await propose();
    const called = Promise.withResolvers<void>();
    const answered = Promise.withResolvers<void>();
    callTool.mockImplementationOnce(async () => {
      called.resolve();
      await answered.promise;
      return { isError: false, text: "", omitted: 0 };
    });
    const { done } = press("run");
    await called.promise;
    approvals.close();
    await Bun.sleep(0);
    expect(card).toContain("実行されたか分かりません");
    answered.resolve();
    await done;
    expect(card).toContain("実行しました");
  });

  test("a shutdown while the press is being answered runs nothing, and its card comes after", async () => {
    await propose();
    const answering = Promise.withResolvers<void>();
    const { done } = press("run", {
      update: async (payload) => {
        await answering.promise;
        await draw(payload);
      },
    });
    await Bun.sleep(0);
    approvals.close();
    await Bun.sleep(0);
    // Discord could show the answer to the press after a change that was sent later.
    expect(headings).toEqual(["この操作を実行しますか？"]);
    answering.resolve();
    await done;
    expect(headings.at(-1)).toBe("実行していません");
    expect(card).toContain("再起動します");
    expect(service.check).not.toHaveBeenCalled();
  });

  test("a press ends only after the card shows the result", async () => {
    await propose();
    const editReply = async (payload: Payload): Promise<void> => {
      await Bun.sleep(1);
      await draw(payload);
    };
    const { done } = press("run", { editReply });
    await done;
    expect(card).toContain("実行しました");
  });

  test("a shutdown refuses new cards and new runs", async () => {
    await propose();
    approvals.close();
    const { done, notices } = press("run");
    await done;
    expect(notices.join()).toContain("再起動");
    expect(service.check).not.toHaveBeenCalled();
    expect(await propose()).toBe("cancelled");
  });

  test("shows hidden characters, and lets no name or argument leave its place", async () => {
    const tool = { ...TOOL, name: "po`st\u202e" };
    await propose({ text: "a\u200bb ```\n<@9>" }, { grant: { ...GRANT, tool } });
    expect(card).toContain("`po\\\\u0060st\\\\u202e`");
    expect(card).toContain("a\\\\u200bb \\\\u0060\\\\u0060\\\\u0060\\\\n<@9>");
    expect(card.match(/```/g)).toHaveLength(2);
  });

  test.each([
    ["ASCII", "a", 3_000, 3_700],
    ["Japanese", "あ", 2_700, 3_000],
    ["hidden characters", "\u200b", 500, 640],
  ])("sends no card that could not show all of the arguments (%s)", async (_name, c, ok, over) => {
    expect(await propose({ text: c.repeat(ok) })).toBe("awaiting_approval");
    sentPayload = undefined;
    expect(await propose({ text: c.repeat(over) })).toBe("arguments_too_long");
    expect(await propose({ text: c.repeat(100_000) })).toBe("arguments_too_long");
    expect(sentPayload).toBeUndefined();
  });

  test("measures deeply nested arguments without blocking the process", async () => {
    const depth = 1_500;
    const args = { a: JSON.parse("[".repeat(depth) + "]".repeat(depth)) };
    const startedAt = performance.now();
    expect(await propose(args)).toBe("arguments_too_long");
    expect(performance.now() - startedAt).toBeLessThan(150);
  });

  test.each(["`", "あ", "\u200b"])("a long result of %j still fits in the reply", (character) => {
    const { components } = buildMcpOutcome(
      { kind: "succeeded" },
      { isError: false, text: character.repeat(10_000), omitted: 1 },
    ) as unknown as Payload;
    const { chars, bytes } = measureTextBudget(textOf({ components }));
    expect(chars).toBeLessThanOrEqual(MAX_TOTAL_CHARS_PER_MESSAGE);
    expect(bytes).toBeLessThanOrEqual(MAX_TOTAL_BYTES_PER_MESSAGE);
  });

  test("the arguments are open until the person has decided, and a result only when it failed", () => {
    const card: McpCard = { id: "0", grant: GRANT, args: ARGS, expiresAt: 0 };
    const folded = (state: McpCardState): unknown[] => foldedIn(buildMcpApprovalCard(card, state));
    expect(folded({ kind: "waiting" })).toEqual([["引数", true]]);
    const ended = (kind: "succeeded" | "failed", text: string): unknown[] =>
      foldedIn(
        buildMcpApprovalCard(card, { kind }, { isError: kind === "failed", text, omitted: 0 }),
      );
    expect(ended("succeeded", "id: 1")).toEqual([
      ["引数", false],
      ["結果", false],
    ]);
    expect(ended("failed", "bad title")).toEqual([
      ["引数", false],
      ["結果", true],
    ]);
    expect(ended("succeeded", "")).toEqual([["引数", false]]);
    for (const kind of ["running", "succeeded", "failed", "unknown"] as const)
      expect(folded({ kind })).toEqual([["引数", false]]);
    const outcome = (kind: "succeeded" | "failed", text: string): unknown[] =>
      (
        buildMcpOutcome({ kind }, { isError: kind === "failed", text, omitted: 0 })
          .components as unknown as Payload["components"]
      ).flatMap(foldedIn);
    expect(outcome("succeeded", "id: 1")).toEqual([["結果", false]]);
    expect(outcome("failed", "bad title")).toEqual([["結果", true]]);
    expect(outcome("succeeded", "")).toEqual([]);
  });

  test("the largest card that is sent still fits when it says how it ended", () => {
    const cardOf = (chars: number): McpCard => ({
      id: "0",
      grant: GRANT,
      args: { text: "あ".repeat(chars) },
      expiresAt: 0,
    });
    let chars = 2_700;
    while (fitsInCard(cardOf(chars + 1))) chars += 1;
    for (const state of [{ kind: "waiting" }, { kind: "unknown" }] as const) {
      const text = textsIn(buildMcpApprovalCard(cardOf(chars), state).toJSON()).join("");
      expect(measureTextBudget(text).bytes).toBeLessThanOrEqual(MAX_TOTAL_BYTES_PER_MESSAGE);
      expect(measureTextBudget(text).bytes).toBeGreaterThan(MAX_TOTAL_BYTES_PER_MESSAGE - 100);
    }
  });

  test.each(["a", "あ", "`", "\n"])(
    "a result of %j shares the card with its arguments",
    (character) => {
      const shown = (args: number, result: number, of = "x"): [args: string, result: string] => {
        const card: McpCard = {
          id: "0",
          grant: GRANT,
          args: { text: of.repeat(args) },
          expiresAt: 0,
        };
        expect(fitsInCard(card)).toBe(true);
        const built = buildMcpApprovalCard(
          card,
          { kind: "failed" },
          { isError: true, text: character.repeat(result), omitted: 1 },
        );
        const texts = textsIn(built.toJSON());
        const { chars, bytes } = measureTextBudget(texts.join(""));
        expect(chars).toBeLessThanOrEqual(MAX_TOTAL_CHARS_PER_MESSAGE);
        expect(bytes).toBeLessThanOrEqual(MAX_TOTAL_BYTES_PER_MESSAGE);
        expect(texts).toHaveLength(3);
        return [texts[1] ?? "", texts[2] ?? ""];
      };
      // Both are whole when there is room for both.
      const [short, all] = shown(1_000, 200);
      expect(short).toContain("x".repeat(1_000));
      expect(all).not.toContain("…");
      expect(all.split(character).length - 1).toBeGreaterThanOrEqual(200);
      // A long result leaves the arguments whole.
      const [whole, long] = shown(1_000, 20_000);
      expect(whole).toContain("x".repeat(1_000));
      expect(long).toContain("…");
      // Arguments that fill the card leave the result its share.
      const [filled, share] = shown(3_600, 20_000);
      expect(filled).toContain("…");
      expect(share.length).toBeGreaterThan(900);
      expect(shown(2_700, 20_000, "あ")[1].length).toBeGreaterThan(900);
      // They stay whole beside a result that fits.
      expect(shown(3_600, 1)[0]).toContain("x".repeat(3_600));
    },
  );

  describe("going on with the reply", () => {
    const said = {
      request: REQUEST,
      answer: "カードを確認してください。",
      earlier: [],
    };
    const outcomesOf = (call = 0): (string | undefined)[][] | undefined =>
      goOn.mock.calls[call]?.[1].steps.map(({ calls }) => calls.map(({ outcome }) => outcome));

    test.each([["the reply ends"], ["the card is pressed"]])(
      "waits for both, when %s last",
      async (last) => {
        await propose();
        if (last === "the reply ends") {
          await press("run").done;
          expect(goOn).not.toHaveBeenCalled();
          approvals.replyEnded(TRIGGER, said);
        } else {
          approvals.replyEnded(TRIGGER, said);
          expect(goOn).not.toHaveBeenCalled();
          await press("run").done;
        }
        expect(goOn.mock.calls).toEqual([
          [
            trigger,
            {
              request: REQUEST,
              steps: [
                {
                  answer: said.answer,
                  calls: [
                    {
                      tool: "notes/post",
                      args: ARGS,
                      outcome: "実行しました",
                      result: { isError: false, text: "SECRET-RESULT", omitted: 0 },
                    },
                  ],
                },
              ],
            },
          ],
        ]);
        expect(track).toHaveBeenLastCalledWith(expect.any(Promise));
        // A press on a card that is over starts nothing.
        await press("run").done;
        expect(goOn).toHaveBeenCalledTimes(1);
      },
    );

    test("happens once for all the cards of an answer, and tells which were declined", async () => {
      const pressLater: (() => Promise<void>)[] = [];
      for (const action of ["run", "stop"] as const) {
        await propose();
        const payload = sentPayload;
        pressLater.push(() => {
          sentPayload = payload;
          return press(action).done;
        });
      }
      approvals.replyEnded(TRIGGER, said);
      await pressLater[0]?.();
      expect(goOn).not.toHaveBeenCalled();
      await pressLater[1]?.();
      expect(goOn).toHaveBeenCalledTimes(1);
      expect(outcomesOf()).toEqual([
        ["実行しました", "取り消しました。「やめる」が押されました。"],
      ]);
    });

    test("waits for a call that still runs beside a declined one", async () => {
      const calling = Promise.withResolvers<McpCallResult>();
      callTool.mockImplementationOnce(() => calling.promise);
      await propose();
      const running = press("run").done;
      await propose();
      approvals.replyEnded(TRIGGER, said);
      await press("stop").done;
      expect(goOn).not.toHaveBeenCalled();
      calling.resolve({ isError: false, text: "", omitted: 0 });
      await running;
      expect(goOn).toHaveBeenCalledTimes(1);
    });

    test("leaves out a card that the model was told of as cancelled", async () => {
      const stopping = new AbortController();
      await propose();
      const payload = sentPayload;
      whileSending = () => stopping.abort();
      expect(await propose(ARGS, { signal: stopping.signal })).toBe("cancelled");
      sentPayload = payload;
      approvals.replyEnded(TRIGGER, said);
      await press("run").done;
      expect(outcomesOf()).toEqual([["実行しました"]]);
    });

    test("still happens when one card expires before another is pressed", async () => {
      approvals = new McpApprovals(
        service,
        { append, list: () => [] },
        () => false,
        track,
        goOn,
        300,
      );
      await propose();
      await Bun.sleep(200);
      await propose();
      approvals.replyEnded(TRIGGER, said);
      await Bun.sleep(150);
      await press("run").done;
      expect(outcomesOf()).toEqual([[expect.stringContaining("取り消しました"), "実行しました"]]);
    });

    test("puts what the reply said before in front", async () => {
      await propose();
      const earlier = [{ answer: "先の返答", calls: [] }];
      approvals.replyEnded(TRIGGER, {
        request: REQUEST,
        answer: "",
        earlier,
      });
      await press("run").done;
      expect(goOn.mock.calls[0]?.[1].steps.map(({ answer }) => answer)).toEqual(["先の返答", ""]);
    });

    test("tells an error that the server returned", async () => {
      callTool.mockImplementationOnce(async () => ({ isError: true, text: "no", omitted: 0 }));
      await propose();
      approvals.replyEnded(TRIGGER, said);
      await press("run").done;
      expect(outcomesOf()).toEqual([["失敗しました。MCP サーバがエラーを返しました。"]]);
    });

    test.each([
      ["was declined", async () => press("stop").done],
      [
        "has an unknown end",
        async () => {
          callTool.mockImplementationOnce(async () => {
            throw new McpClientError("timeout");
          });
          await press("run").done;
        },
      ],
      [
        "did not run",
        async () => {
          service.check.mockImplementationOnce(async () => "user_not_allowed");
          await press("run").done;
        },
      ],
    ])("does not happen when the only card %s", async (_name, decide) => {
      await propose();
      approvals.replyEnded(TRIGGER, said);
      await decide();
      expect(goOn).not.toHaveBeenCalled();
    });

    test("does not happen when the last card expires", async () => {
      approvals = new McpApprovals(
        service,
        { append, list: () => [] },
        () => false,
        track,
        goOn,
        40,
      );
      await propose();
      await press("run").done;
      await propose();
      approvals.replyEnded(TRIGGER, said);
      await Bun.sleep(80);
      expect(card).toContain("期限が切れました");
      await press("run").done;
      expect(goOn).not.toHaveBeenCalled();
    });

    test.each([
      ["failed", () => approvals.replyEnded(TRIGGER)],
      ["was made anew", () => approvals.cancel(TRIGGER, "regenerated")],
    ])("does not happen when the reply %s while the call ran", async (_name, end) => {
      await propose();
      callTool.mockImplementationOnce(async () => {
        await end();
        return { isError: false, text: "", omitted: 0 };
      });
      await press("run").done;
      approvals.replyEnded(TRIGGER, said);
      expect(goOn).not.toHaveBeenCalled();
    });

    test.each([
      [
        "the message was deleted",
        () => {
          deleted = true;
        },
      ],
      ["the bot shuts down", () => approvals.close()],
    ])("does not happen once %s", async (_name, stop) => {
      await propose();
      await press("run").done;
      stop();
      approvals.replyEnded(TRIGGER, said);
      expect(goOn).not.toHaveBeenCalled();
    });

    test("a failure of it is logged", async () => {
      const error = spyOn(logger, "error").mockImplementation(() => {});
      try {
        goOn.mockImplementationOnce(async () => {
          throw new Error("SECRET");
        });
        await propose();
        approvals.replyEnded(TRIGGER, said);
        await press("run").done;
        await track.mock.calls.at(-1)?.[0];
        expect(error.mock.calls).toEqual([
          [expect.any(String), { messageId: TRIGGER, error: "Error" }],
        ]);
      } finally {
        error.mockRestore();
      }
    });
  });
});

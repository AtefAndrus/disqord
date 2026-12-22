import { describe, expect, mock, spyOn, test } from "bun:test";
import { ChannelType, type ContainerBuilder, MessageFlags, PermissionFlagsBits } from "discord.js";
import { commandDefinitions } from "../../../../src/bot/commands";
import {
  type CommandHandlers,
  createInteractionCreateHandler,
} from "../../../../src/bot/events/interactionCreate";
import { createReportReplyHandler } from "../../../../src/bot/events/reportReplyCommand";
import type { ReplyRecord } from "../../../../src/db/repositories/replyRecord";
import type { IChatService } from "../../../../src/services/chatService";
import type { ICronService } from "../../../../src/services/cronService";
import type { IModelService } from "../../../../src/services/modelService";
import type { ReplyPagesState } from "../../../../src/services/replyReportService";
import { logger } from "../../../../src/utils/logger";
import { createMockSettingsService } from "../../../helpers/mockFactories";

const RECORD: ReplyRecord = {
  triggerMsgId: "trigger",
  channelId: "channel",
  guildId: "guild",
  status: "completed",
  pageCount: 2,
  finalizedAt: 2,
  settledAt: 2,
  createdAt: 1,
};

function setup(record: Partial<ReplyRecord> = {}) {
  const state: {
    pages: ReplyPagesState;
    denied: bigint | null;
    channel: object;
    /** Each runs once, while the interaction is being acknowledged or the pages fetched. */
    whileDeferring?: () => unknown;
    whileFetching?: () => unknown;
  } = {
    pages: "present",
    denied: null,
    channel: {
      type: ChannelType.GuildText,
      isThread: () => false,
      // Only the freshly fetched member reflects a permission taken away.
      permissionsFor: (subject: unknown) => ({
        has: (permission: bigint) => subject !== CURRENT_MEMBER || permission !== state.denied,
      }),
    },
  };
  const run = async (step: "whileDeferring" | "whileFetching"): Promise<void> => {
    const hook = state[step];
    state[step] = undefined;
    await hook?.();
  };
  const guild = {
    members: {
      fetch: async ({ user, force }: { user: string; force: boolean }) =>
        user === "bot" ? { id: "bot" } : force ? CURRENT_MEMBER : MEMBER,
    },
    channels: { fetch: async () => state.channel },
  };
  const found = { ...RECORD, ...record };
  const records = {
    findByPage: mock((id: string) => (id === "page" ? found : null)),
    findByTrigger: mock((id: string) => (id === "trigger" ? found : null)),
  };
  const reports = {
    confirmPages: mock(async (_record: ReplyRecord, whilePresent?: () => Promise<unknown>) => {
      await run("whileFetching");
      if (state.pages === "present") await whilePresent?.();
      return state.pages;
    }),
    report: mock(() => {}),
    cancel: mock(() => true),
  };
  const handler = createInteractionCreateHandler(
    {} as CommandHandlers,
    createMockSettingsService(),
    {} as IModelService,
    { isClosing: false } as unknown as IChatService,
    "perplexity",
    {} as ICronService,
    undefined,
    undefined,
    undefined,
    undefined,
    createReportReplyHandler(records, reports),
  );
  const send = async (
    kind: "command" | "select" | "button",
    fields: Record<string, unknown>,
  ): Promise<Answer> => {
    const deferReply = mock(async (_options: { flags: number }) => {});
    const deferUpdate = mock(() => run("whileDeferring"));
    const editReply = mock(async (_payload: { components: ContainerBuilder[] }) => {});
    await handler(
      interaction(kind, {
        channel: state.channel,
        guild,
        client: { user: { id: "bot" } },
        deferReply,
        deferUpdate,
        editReply,
        ...fields,
      }) as never,
    );
    expect(editReply).toHaveBeenCalledTimes(1);
    expect(deferUpdate).toHaveBeenCalledTimes(kind === "command" ? 0 : 1);
    return {
      json: JSON.stringify(editReply.mock.calls[0]?.[0].components[0]?.toJSON()),
      flags: deferReply.mock.calls[0]?.[0].flags,
    };
  };
  const open = (targetId = "page"): Promise<Answer> =>
    send("command", { commandName: "返答を報告", targetMessage: { id: targetId } });
  const press = (
    kind: "select" | "button",
    customId: string,
    values: string[] = [],
    userId = "reporter",
  ): Promise<Answer> => send(kind, { customId, values, user: { id: userId } });
  return { state, reports, open, press };
}

interface Answer {
  json: string;
  /** Set only when the answer is a new message rather than an edit of the panel. */
  flags: number | undefined;
}

/** The member as the interaction and the cache hold it. */
const MEMBER = { id: "reporter" };
/** The same member as Discord returns it now. */
const CURRENT_MEMBER = { id: "reporter" };

function interaction(
  kind: "command" | "select" | "button",
  fields: Record<string, unknown>,
): Record<string, unknown> {
  return {
    guildId: "guild",
    channelId: "channel",
    user: { id: "reporter" },
    member: MEMBER,
    isAutocomplete: () => false,
    isButton: () => kind === "button",
    isStringSelectMenu: () => kind === "select",
    isChannelSelectMenu: () => false,
    isRoleSelectMenu: () => false,
    isModalSubmit: () => false,
    isMessageContextMenuCommand: () => kind === "command",
    isChatInputCommand: () => false,
    ...fields,
  };
}

describe("返答を報告", () => {
  test("is registered for messages in servers, for every member", () => {
    const command = commandDefinitions.find(({ name }) => name === "返答を報告")?.toJSON();
    expect(command).toMatchObject({ type: 3, contexts: [0], integration_types: [0] });
    expect(command?.default_member_permissions ?? null).toBeNull();
  });

  test("shows the disclosure privately and records nothing until a reason is chosen", async () => {
    const { reports, open, press } = setup();
    const { json, flags } = await open();
    expect(flags).toBe(MessageFlags.Ephemeral);
    for (const text of [
      "運営者",
      "それぞれ 10 件",
      "保存しません",
      "報告の記録（返答の ID、あなたのユーザー ID、理由、時刻）は、90 日を過ぎると運営者も読めなくなり、その後、1 日 1 回の処理で削除します",
      "ログには報告の番号と理由が残り、どちらにも上の日数の期限はありません",
    ])
      expect(json).toContain(text);
    expect(json).toContain('"custom_id":"report:reason:trigger"');
    expect(reports.report).not.toHaveBeenCalled();

    const done = await press("select", "report:reason:trigger", ["wrong_facts"]);
    expect(reports.report.mock.calls as unknown[]).toEqual([
      ["trigger", "reporter", "wrong_facts"],
    ]);
    expect(done.json).toContain("事実の誤り");
    expect(done.json).toContain('"custom_id":"report:cancel:trigger"');
  });

  test("the cancel button withdraws only the presser's own report", async () => {
    const { reports, press } = setup();
    expect((await press("button", "report:cancel:trigger")).json).toContain("取り消し");
    expect(reports.cancel.mock.calls as unknown[]).toEqual([["trigger", "reporter"]]);
  });

  test.each([
    ["a message that is not a recorded page", {}, "other-message"],
    ["a record of another server", { guildId: "elsewhere" }, "page"],
    ["a record of another channel", { channelId: "elsewhere" }, "page"],
  ])("refuses %s", async (_name, record, target) => {
    const { open } = setup(record);
    const { json } = await open(target);
    expect(json).toContain("この発言は報告できません");
    expect(json).not.toContain("report:reason:");
  });

  test("checks the record again when the reason arrives", async () => {
    for (const [record, customId, value] of [
      [{ guildId: "elsewhere" }, "report:reason:trigger", "slow"],
      [{ channelId: "elsewhere" }, "report:reason:trigger", "slow"],
      [{}, "report:reason:unknown", "slow"],
      [{}, "report:reason:trigger", "made-up"],
    ] as const) {
      const { reports, press } = setup(record);
      await press("select", customId, [value]);
      expect(reports.report).not.toHaveBeenCalled();
    }
  });

  test.each([
    ["the reply was deleted", { pages: "deleted" }, "削除されている"],
    ["a page was never recorded", { pages: "incomplete" }, "この発言は報告できません"],
    ["Discord did not answer", { pages: "unconfirmed" }, "確認できませんでした"],
    ["the member lost the channel", { denied: PermissionFlagsBits.ViewChannel }, "権限が必要"],
    ["the member lost history", { denied: PermissionFlagsBits.ReadMessageHistory }, "権限が必要"],
  ] as const)(
    "refuses both the menu and a reason chosen in an open panel when %s",
    async (_name, change, text) => {
      const { state, reports, open, press } = setup();
      expect((await open()).json).toContain("report:reason:");
      Object.assign(state, change);
      const chosen = await press("select", "report:reason:trigger", ["slow"]);
      expect(chosen.json).toContain(text);
      expect(reports.report).not.toHaveBeenCalled();
      const reopened = await open();
      expect(reopened.json).toContain(text);
      expect(reopened.json).not.toContain("report:reason:");
    },
  );

  test("refuses a reason when membership of a private thread cannot be checked", async () => {
    const { state, reports, press } = setup();
    state.channel = {
      type: ChannelType.PrivateThread,
      isThread: () => true,
      parentId: "parent",
      permissionsFor: () => ({
        has: (permission: bigint) => permission !== PermissionFlagsBits.ManageThreads,
      }),
      members: { fetch: async () => Promise.reject(new Error("503")) },
    };
    const { json } = await press("select", "report:reason:trigger", ["slow"]);
    expect(json).toContain("権限を確認できませんでした");
    expect(reports.report).not.toHaveBeenCalled();
  });

  test("refuses a reason when the member loses access while the pages are fetched", async () => {
    const { state, reports, press } = setup();
    state.whileFetching = () => {
      state.denied = PermissionFlagsBits.ReadMessageHistory;
    };
    const { json } = await press("select", "report:reason:trigger", ["slow"]);
    expect(json).toContain("権限が必要");
    expect(reports.report).not.toHaveBeenCalled();
  });

  test.each(["whileDeferring", "whileFetching"] as const)(
    "a withdrawal from another panel stops the reporter's own pending reason only (%s)",
    async (step) => {
      const { state, reports, press } = setup();
      const choose = (cancelled: string, userId: string): Promise<Answer> => {
        state[step] = () => press("button", `report:cancel:${cancelled}`, [], userId);
        return press("select", "report:reason:trigger", ["slow"]);
      };
      expect((await choose("trigger", "reporter")).json).toContain("取り消したので");
      expect(reports.cancel).toHaveBeenCalledTimes(1);
      expect(reports.report).not.toHaveBeenCalled();

      await choose("trigger", "someone-else");
      await choose("another-reply", "reporter");
      await press("select", "report:reason:trigger", ["slow"]);
      expect(reports.report).toHaveBeenCalledTimes(3);
    },
  );

  test("asks to wait while the reply is still being generated", async () => {
    const { open } = setup({ status: "pending", finalizedAt: null });
    expect((await open()).json).toContain("まだ生成中です");
  });

  test("tells the reporter when the report could not be saved", async () => {
    const { reports, press } = setup();
    reports.report.mockImplementation(() => {
      throw new Error("database is locked");
    });
    const errors = spyOn(logger, "error").mockImplementation(() => {});
    try {
      const { json } = await press("select", "report:reason:trigger", ["slow"]);
      expect(json).toContain("報告を処理できませんでした");
      expect(errors).toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });
});

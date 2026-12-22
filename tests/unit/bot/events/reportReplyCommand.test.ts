import { describe, expect, mock, spyOn, test } from "bun:test";
import { type ContainerBuilder, MessageFlags } from "discord.js";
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
import { logger } from "../../../../src/utils/logger";
import { createMockSettingsService } from "../../../helpers/mockFactories";

const RECORD: ReplyRecord = {
  triggerMsgId: "trigger",
  channelId: "channel",
  guildId: "guild",
  status: "completed",
  pageCount: 2,
  finalizedAt: 2,
  createdAt: 1,
};

function setup(record: Partial<ReplyRecord> = {}) {
  const found = { ...RECORD, ...record };
  const records = {
    findByPage: mock((id: string) => (id === "page" ? found : null)),
    findByTrigger: mock((id: string) => (id === "trigger" ? found : null)),
  };
  const reports = { report: mock(() => {}), cancel: mock(() => true) };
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
  const open = async (targetId = "page"): Promise<ReturnType<typeof mock>> => {
    const reply = mock(async () => {});
    await handler(
      interaction("command", {
        commandName: "返答を報告",
        targetMessage: { id: targetId },
        reply,
      }) as never,
    );
    return reply;
  };
  const press = async (
    kind: "select" | "button",
    customId: string,
    values: string[] = [],
  ): Promise<ReturnType<typeof mock>> => {
    const update = mock(async () => {});
    await handler(interaction(kind, { customId, values, update }) as never);
    return update;
  };
  return { reports, open, press };
}

function interaction(
  kind: "command" | "select" | "button",
  fields: Record<string, unknown>,
): Record<string, unknown> {
  return {
    guildId: "guild",
    channelId: "channel",
    user: { id: "reporter" },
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

function shown(callable: ReturnType<typeof mock>): { json: string; flags: number } {
  expect(callable).toHaveBeenCalledTimes(1);
  const payload = callable.mock.calls[0]?.[0] as { components: ContainerBuilder[]; flags: number };
  return { json: JSON.stringify(payload.components[0]?.toJSON()), flags: payload.flags };
}

describe("返答を報告", () => {
  test("is registered for messages in servers, for every member", () => {
    const command = commandDefinitions.find(({ name }) => name === "返答を報告")?.toJSON();
    expect(command).toMatchObject({ type: 3, contexts: [0], integration_types: [0] });
    expect(command?.default_member_permissions ?? null).toBeNull();
  });

  test("shows the disclosure privately and records nothing until a reason is chosen", async () => {
    const { reports, open, press } = setup();
    const { json, flags } = shown(await open());
    expect(flags & MessageFlags.Ephemeral).toBe(MessageFlags.Ephemeral);
    for (const text of ["運営者", "それぞれ 10 件", "保存しません", "ユーザー ID", "90 日"])
      expect(json).toContain(text);
    expect(json).toContain('"custom_id":"report:reason:trigger"');
    expect(reports.report).not.toHaveBeenCalled();

    const done = shown(await press("select", "report:reason:trigger", ["wrong_facts"]));
    expect(reports.report.mock.calls as unknown[]).toEqual([
      ["trigger", "reporter", "wrong_facts"],
    ]);
    expect(done.json).toContain("事実の誤り");
    expect(done.json).toContain('"custom_id":"report:cancel:trigger"');
  });

  test("the cancel button withdraws only the presser's own report", async () => {
    const { reports, press } = setup();
    expect(shown(await press("button", "report:cancel:trigger")).json).toContain("取り消し");
    expect(reports.cancel.mock.calls as unknown[]).toEqual([["trigger", "reporter"]]);
  });

  test.each([
    ["a message that is not a recorded page", {}, "other-message"],
    ["a record of another server", { guildId: "elsewhere" }, "page"],
    ["a record of another channel", { channelId: "elsewhere" }, "page"],
  ])("refuses %s", async (_name, record, target) => {
    const { open } = setup(record);
    const { json } = shown(await open(target));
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
      shown(await press("select", customId, [value]));
      expect(reports.report).not.toHaveBeenCalled();
    }
  });

  test("asks to wait while the reply is still being generated", async () => {
    const { open } = setup({ status: "pending", finalizedAt: null });
    expect(shown(await open()).json).toContain("まだ生成中です");
  });

  test("tells the reporter when the report could not be saved", async () => {
    const { reports, press } = setup();
    reports.report.mockImplementation(() => {
      throw new Error("database is locked");
    });
    const errors = spyOn(logger, "error").mockImplementation(() => {});
    try {
      const { json } = shown(await press("select", "report:reason:trigger", ["slow"]));
      expect(json).toContain("報告を処理できませんでした");
      expect(errors).toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });
});

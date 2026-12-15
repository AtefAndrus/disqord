import { Database } from "bun:sqlite";
import { expect, type Mock, mock, spyOn, test } from "bun:test";
import {
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  InteractionContextType,
  MessageFlags,
  PermissionFlagsBits,
} from "discord.js";
import { commandDefinitions } from "../../../../src/bot/commands";
import {
  placeConversationBoundary,
  REMOVE_BOUNDARY_PREFIX,
  removeConversationBoundary,
} from "../../../../src/bot/commands/newtopic";
import { ConversationBoundaryRepository } from "../../../../src/db/repositories/conversationBoundary";
import { applyMigrations } from "../../../../src/db/schema";
import { logger } from "../../../../src/utils/logger";
import { createMockGuildSettings, createMockSettingsService } from "../../../helpers/mockFactories";

function fixture(
  db: Database,
  { history = true, permission = PermissionFlagsBits.SendMessages, thread = false } = {},
): {
  boundaries: ConversationBoundaryRepository;
  settings: ReturnType<typeof createMockSettingsService>;
  message: { id: string; edit: Mock<() => Promise<void>>; delete: Mock<() => Promise<void>> };
  send: Mock<(content: string) => Promise<unknown>>;
  deferReply: Mock<(options: { flags: MessageFlags }) => Promise<void>>;
  editReply: Mock<(text: string) => Promise<void>>;
  has: Mock<(bit: bigint) => boolean>;
  interaction: object & { guildId: string; channelId: string; user: { id: string } };
} {
  applyMigrations(db);
  const boundaries = new ConversationBoundaryRepository(db);
  const settings = createMockSettingsService();
  settings.getGuildSettings = mock(async () =>
    createMockGuildSettings({ historyEnabled: history }),
  );
  const message = { id: "100", edit: mock(async () => {}), delete: mock(async () => {}) };
  const send = mock(async (_content: string): Promise<unknown> => message);
  const deferReply = mock(async (_options: { flags: MessageFlags }) => {});
  const editReply = mock(async (_text: string) => {});
  const has = mock((bit: bigint) => bit === permission);
  const interaction = {
    guildId: "guild",
    channelId: "channel",
    channel: { id: "channel", isSendable: () => true, isThread: () => thread, send },
    memberPermissions: { has },
    user: { id: "actor" },
    deferReply,
    editReply,
  };
  return { boundaries, settings, message, send, deferReply, editReply, has, interaction };
}

test("registers a guild-only command and creates the boundary before editing the public message", async () => {
  using db = new Database(":memory:");
  const { boundaries, settings, send, interaction, message, editReply, deferReply } = fixture(db);
  message.edit.mockImplementation(async () => {
    expect(boundaries.findByMessage("100")?.createdBy).toBe("actor");
  });

  await placeConversationBoundary(
    interaction as unknown as ChatInputCommandInteraction,
    settings,
    boundaries,
  );

  const command = commandDefinitions.find(({ name }) => name === "newtopic")?.toJSON();
  expect(command?.contexts).toEqual([InteractionContextType.Guild]);
  expect(deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
  expect(send).toHaveBeenCalledWith("会話の区切りを設定中です。");
  expect(message.edit).toHaveBeenCalledWith(
    expect.objectContaining({ components: [expect.anything()] }),
  );
  expect(editReply).toHaveBeenCalledWith("このチャンネルの会話に区切りを置きました。");
});

test.each([
  [
    "channel send permission",
    { thread: false, permission: PermissionFlagsBits.SendMessagesInThreads, history: true },
  ],
  [
    "thread send permission",
    { thread: true, permission: PermissionFlagsBits.SendMessages, history: true },
  ],
  [
    "history setting",
    { thread: false, permission: PermissionFlagsBits.SendMessages, history: false },
  ],
])("does not post without %s", async (_label, options) => {
  using db = new Database(":memory:");
  const { boundaries, settings, interaction, send, has, editReply } = fixture(db, options);
  await placeConversationBoundary(
    interaction as unknown as ChatInputCommandInteraction,
    settings,
    boundaries,
  );

  expect(has).toHaveBeenCalledWith(
    options.thread ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages,
  );
  expect(send).not.toHaveBeenCalled();
  expect(boundaries.findByMessage("100")).toBeNull();
  expect(editReply).toHaveBeenCalledWith(
    options.history
      ? "会話に区切りを置くには、このチャンネルで発言できる必要があります。"
      : "このサーバーでは会話履歴が無効です。区切りを使うには会話履歴を有効にしてください。",
  );
});

test.each(["deleted", "marked as failed"])(
  "leaves the setup message %s when the database insert fails",
  async (outcome) => {
    using db = new Database(":memory:");
    const { boundaries, settings, interaction, message, send, editReply } = fixture(db);
    const insert = spyOn(boundaries, "create").mockImplementation(() => {
      throw new Error("insert failed");
    });
    const loggedError = spyOn(logger, "error").mockImplementation(() => {});
    const loggedWarning = spyOn(logger, "warn").mockImplementation(() => {});
    if (outcome === "marked as failed")
      message.delete.mockRejectedValueOnce(new Error("delete failed"));
    try {
      await placeConversationBoundary(
        interaction as unknown as ChatInputCommandInteraction,
        settings,
        boundaries,
      );
      expect(insert).toHaveBeenCalledWith(expect.objectContaining({ messageId: message.id }));
    } finally {
      insert.mockRestore();
      loggedWarning.mockRestore();
      loggedError.mockRestore();
    }

    expect(send).toHaveBeenCalledWith("会話の区切りを設定中です。");
    expect(boundaries.findByMessage(message.id)).toBeNull();
    expect(message.delete).toHaveBeenCalledTimes(1);
    if (outcome === "deleted") {
      expect(message.edit).not.toHaveBeenCalled();
    } else {
      expect(message.edit).toHaveBeenCalledWith({
        content: "会話に区切りを置けませんでした。",
        components: [],
      });
    }
    expect(editReply).toHaveBeenCalledWith("会話に区切りを置けませんでした。");
  },
);

test("rolls back the database and reports an error when editing the posted boundary fails", async () => {
  using db = new Database(":memory:");
  const { boundaries, settings, interaction, message, editReply } = fixture(db);
  message.edit.mockRejectedValueOnce(new Error("edit failed"));
  const logged = spyOn(logger, "error").mockImplementation(() => {});
  try {
    await placeConversationBoundary(
      interaction as unknown as ChatInputCommandInteraction,
      settings,
      boundaries,
    );
  } finally {
    logged.mockRestore();
  }
  expect(boundaries.findByMessage("100")).toBeNull();
  expect(message.delete).toHaveBeenCalledTimes(1);
  expect(editReply).toHaveBeenCalledWith("会話に区切りを置けませんでした。");
});

test("reports that the boundary is still active if editing and rolling back both fail", async () => {
  using db = new Database(":memory:");
  const { boundaries, settings, interaction, message, editReply } = fixture(db);
  message.edit.mockRejectedValueOnce(new Error("edit failed"));
  const remove = spyOn(boundaries, "deleteByMessage").mockImplementation(() => {
    throw new Error("database delete failed");
  });
  const logged = spyOn(logger, "error").mockImplementation(() => {});
  try {
    await placeConversationBoundary(
      interaction as unknown as ChatInputCommandInteraction,
      settings,
      boundaries,
    );
    expect(remove).toHaveBeenCalledWith(message.id);
  } finally {
    remove.mockRestore();
    logged.mockRestore();
  }

  expect(boundaries.findByMessage(message.id)).toMatchObject({ createdBy: interaction.user.id });
  expect(message.delete).not.toHaveBeenCalled();
  expect(editReply).toHaveBeenCalledWith(
    "区切りは有効ですが、表示を更新できませんでした。解除するには、メッセージを管理できる人が区切りの投稿を削除してください。",
  );
});

test.each([
  ["owner", { owner: "actor", permission: PermissionFlagsBits.SendMessages, removes: true }],
  ["moderator", { owner: "other", permission: PermissionFlagsBits.ManageMessages, removes: true }],
  [
    "other member",
    { owner: "other", permission: PermissionFlagsBits.SendMessages, removes: false },
  ],
])(
  "checks the right to remove the boundary for %s",
  async (_label, { owner, permission, removes }) => {
    using db = new Database(":memory:");
    const { boundaries, interaction, message, editReply } = fixture(db, { permission });
    boundaries.create({
      messageId: message.id,
      guildId: interaction.guildId,
      channelId: interaction.channelId,
      createdBy: owner,
      createdAt: 1,
    });
    message.delete.mockImplementation(async () => {
      expect(boundaries.findByMessage(message.id)).not.toBeNull();
    });
    await removeConversationBoundary(
      {
        ...interaction,
        message,
        customId: `${REMOVE_BOUNDARY_PREFIX}${message.id}`,
      } as unknown as ButtonInteraction,
      boundaries,
    );

    expect(message.delete).toHaveBeenCalledTimes(removes ? 1 : 0);
    expect(boundaries.findByMessage(message.id) === null).toBe(removes);
    expect(editReply).toHaveBeenCalledWith(
      removes
        ? "会話の区切りを解除しました。"
        : "区切りを置いた本人か、メッセージの管理権限を持つ人が解除できます。",
    );
  },
);

test.each([404, 403])(
  "removes the DB row only for a missing Discord message (HTTP %i)",
  async (status) => {
    using db = new Database(":memory:");
    const { boundaries, interaction, message, editReply } = fixture(db);
    boundaries.create({
      messageId: message.id,
      guildId: interaction.guildId,
      channelId: interaction.channelId,
      createdBy: interaction.user.id,
      createdAt: 1,
    });
    message.delete.mockRejectedValueOnce(Object.assign(new Error("delete failed"), { status }));
    const logged = spyOn(logger, "error").mockImplementation(() => {});
    try {
      await removeConversationBoundary(
        {
          ...interaction,
          message,
          customId: `${REMOVE_BOUNDARY_PREFIX}${message.id}`,
        } as unknown as ButtonInteraction,
        boundaries,
      );
    } finally {
      logged.mockRestore();
    }
    expect(boundaries.findByMessage(message.id) === null).toBe(status === 404);
    expect(editReply).toHaveBeenCalledWith(
      status === 404 ? "会話の区切りを解除しました。" : "会話の区切りを解除できませんでした。",
    );
  },
);

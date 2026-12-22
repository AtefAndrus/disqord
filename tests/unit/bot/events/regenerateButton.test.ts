import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import {
  type APIMessageTopLevelComponent,
  type ButtonInteraction,
  ChannelType,
  Collection,
  ComponentType,
  DiscordAPIError,
  type Message,
  MessageType,
  PermissionFlagsBits,
  PermissionsBitField,
  RESTJSONErrorCodes,
} from "discord.js";
import { createMessageCreateHandler } from "../../../../src/bot/events/messageCreate";
import {
  createRegenerateHandler,
  withoutRegenerateButton,
} from "../../../../src/bot/events/regenerateButton";
import { ReplyRecordRepository } from "../../../../src/db/repositories/replyRecord";
import { applyMigrations } from "../../../../src/db/schema";
import { AppError } from "../../../../src/errors";
import type { IToolLoopUpdater } from "../../../../src/llm/toolLoop";
import type {
  ChatRequestContext,
  ChatUserInput,
  GeneratedReply,
  IChatService,
} from "../../../../src/services/chatService";
import type { IModelService } from "../../../../src/services/modelService";
import type { IReplyGateService } from "../../../../src/services/replyGateService";
import { ReplyRecordService } from "../../../../src/services/replyRecordService";
import type { GuildSettings } from "../../../../src/types";
import {
  createMockApiKeyService,
  createMockGuildSettings,
  createMockSettingsService,
} from "../../../helpers/mockFactories";

const CHANNEL = "10";
const ASKER = "20";
const OTHER = "21";
const BOT = "30";

function unknown(code: RESTJSONErrorCodes): DiscordAPIError {
  return new DiscordAPIError({ code, message: "Unknown" }, code, 404, "GET", "https://test", {
    body: undefined,
    files: undefined,
  });
}

type Generate = (
  updater: IToolLoopUpdater,
  input: ChatUserInput,
  ctx: ChatRequestContext,
) => Promise<GeneratedReply>;

const answer =
  (text: string): Generate =>
  async (updater) => {
    updater.beginTurn();
    await updater.stageContent(text);
    updater.commitTurn("final");
    return {
      status: "final",
      text,
      finishReason: "stop",
      history: [],
      generations: [{ id: `gen-${text.slice(0, 10)}`, serverTools: false, keySource: "default" }],
    };
  };

describe("regenerate button", () => {
  let database: Database;
  let repository: ReplyRecordRepository;
  let records: ReplyRecordService;
  let messages: Map<string, Message>;
  let nextId: number;
  let settings: GuildSettings;
  let generate: Generate;
  let members: Set<string>;
  let send: ReturnType<typeof mock>;
  const apiKeys = createMockApiKeyService();
  const judgeReply = mock(async () => "silent" as const);
  let chatService: IChatService;
  let onMessage: ReturnType<typeof createMessageCreateHandler>;
  let onPress: (interaction: ButtonInteraction) => Promise<void>;

  /** A channel that keeps what Discord would show, so that a test can read the pages back. */
  const channel = {
    id: CHANNEL,
    type: ChannelType.GuildText,
    isThread: () => false,
    isTextBased: () => true,
    messages: {
      fetch: mock(async ({ message }: { message: string }) => {
        const found = messages.get(message);
        if (!found) throw unknown(RESTJSONErrorCodes.UnknownMessage);
        return found;
      }),
    },
    get send() {
      return send;
    },
  };
  const guild = {
    id: "1",
    members: {
      me: null,
      fetch: mock(async ({ user }: { user: string }) => {
        if (!members.has(user)) throw unknown(RESTJSONErrorCodes.UnknownMember);
        return { id: user };
      }),
    },
    channels: { fetch: mock(async () => channel) },
  };

  interface Page extends Message {
    json: APIMessageTopLevelComponent[];
  }

  function addPage(payload: { components: { toJSON(): APIMessageTopLevelComponent }[] }): Page {
    const id = String(nextId++);
    const page = {
      id,
      json: payload.components.map((c) => c.toJSON()),
      get components() {
        return page.json.map((component: APIMessageTopLevelComponent) => ({
          toJSON: () => component,
        }));
      },
      edit: mock(async (edited: { components: unknown[] }) => {
        page.json = edited.components.map((c) =>
          typeof c === "object" && c !== null && "toJSON" in c
            ? (c as { toJSON(): APIMessageTopLevelComponent }).toJSON()
            : (c as APIMessageTopLevelComponent),
        );
      }),
      delete: mock(async () => {
        messages.delete(id);
      }),
    } as unknown as Page;
    messages.set(id, page);
    return page;
  }

  function ask(content = "<@30> 質問", mentioned = true): Message {
    const id = String(nextId++);
    const message = {
      id,
      content,
      type: MessageType.Default,
      channel,
      channelId: CHANNEL,
      createdTimestamp: Date.now(),
      mentions: { has: mock(() => mentioned) },
      author: { id: ASKER, username: "asker", bot: false },
      member: null,
      client: { user: { id: BOT, username: "bot" } },
      guild,
      attachments: new Collection(),
      reply: mock(async () => {}),
    } as unknown as Message;
    messages.set(id, message);
    return message;
  }

  function press(
    triggerId: string,
    { user = ASKER, permissions = 0n }: { user?: string; permissions?: bigint } = {},
  ): { interaction: ButtonInteraction; notices: string[] } {
    const notices: string[] = [];
    const lastPage = records.listPages(triggerId).at(-1)?.pageMsgId ?? "";
    const interaction = {
      customId: `regenerate_response_${triggerId}`,
      user: { id: user },
      memberPermissions: new PermissionsBitField(permissions),
      channelId: CHANNEL,
      channel,
      guild,
      message: messages.get(lastPage),
      deferred: true,
      deferUpdate: mock(async () => {}),
      followUp: mock(async (payload: unknown) => {
        notices.push(JSON.stringify(payload));
      }),
    } as unknown as ButtonInteraction;
    return { interaction, notices };
  }

  const shown = (): string[] =>
    [...messages.values()].flatMap((m) => ("json" in m ? [JSON.stringify(m.json)] : []));
  const withButton = (): number => shown().filter((p) => p.includes("regenerate_response_")).length;

  async function reply(text = "最初の回答", trigger = ask()): Promise<Message> {
    generate = answer(text);
    await onMessage(trigger);
    // The previous reply's button goes without holding up the new reply.
    await Bun.sleep(0);
    return trigger;
  }

  beforeEach(() => {
    database = new Database(":memory:");
    applyMigrations(database);
    repository = new ReplyRecordRepository(database);
    records = new ReplyRecordService(repository);
    messages = new Map();
    nextId = 1000;
    members = new Set([ASKER, OTHER]);
    settings = createMockGuildSettings({ showLlmDetails: false });
    send = mock(async (payload: Parameters<typeof addPage>[0]) => addPage(payload));
    judgeReply.mockClear();
    (apiKeys.resolveForMention as ReturnType<typeof mock>).mockClear();
    chatService = {
      isClosing: false,
      cancelAll: () => {},
      cancelRequest: () => true,
      generateChatResponse: mock((_guild, input, _id, updater, ctx) =>
        generate(updater, input, ctx),
      ),
    } satisfies IChatService;
    onMessage = createMessageCreateHandler(
      chatService,
      { ...createMockSettingsService(), getGuildSettings: mock(async () => settings) },
      { getModelName: mock(async () => "Model") } as unknown as IModelService,
      apiKeys,
      {
        replyRecordService: records,
        replyGate: {
          judge: judgeReply,
          wasSilenced: () => false,
          wasAnswered: () => false,
        } as unknown as IReplyGateService,
      },
    );
    onPress = createRegenerateHandler(records, chatService, onMessage);
  });

  afterEach(() => database.close());

  test("a new reply takes the button from the one before it", async () => {
    await reply("一つ目");
    expect(withButton()).toBe(1);
    await reply("二つ目");
    const pages = shown();
    expect(pages[0]).toContain("一つ目");
    expect(pages[0]).not.toContain("regenerate_response_");
    expect(pages[1]).toContain("regenerate_response_");
  });

  test("a failed removal neither delays nor fails the new reply", async () => {
    await reply("一つ目");
    channel.messages.fetch.mockImplementationOnce(() => new Promise(() => {}));
    await reply("二つ目");
    expect(shown()[1]).toContain("二つ目");
  });

  test("rewrites the pages of the reply in place, with the asker's key, and keeps its finalized time", async () => {
    const trigger = await reply("a".repeat(5_000));
    const before = records.listPages(trigger.id).map(({ pageMsgId }) => pageMsgId);
    expect(before).toHaveLength(2);
    database.run("UPDATE reply_records SET finalized_at = 5");
    send.mockClear();
    let during: string[] = [];
    let userId: string | undefined;
    generate = async (updater, input, ctx) => {
      during = shown();
      userId = ctx.userId;
      expect(records.findByTrigger(trigger.id)?.status).toBe("pending");
      return answer("新しい回答")(updater, input, ctx);
    };

    const { interaction, notices } = press(trigger.id, {
      user: OTHER,
      permissions: PermissionFlagsBits.ManageMessages,
    });
    await onPress(interaction);

    expect(during.join()).not.toContain("aaaa");
    expect(during.filter((p) => p.includes(`stop_response_${trigger.id}`))).toHaveLength(1);
    expect(during.join()).not.toContain("regenerate_response_");
    expect(send).not.toHaveBeenCalled();
    expect(notices).toEqual([]);
    expect(records.listPages(trigger.id).map(({ pageMsgId }) => pageMsgId)).toEqual([
      before[0] as string,
    ]);
    expect(shown()).toHaveLength(1);
    expect(shown()[0]).toContain("新しい回答");
    expect(withButton()).toBe(1);
    expect(records.findByTrigger(trigger.id)).toMatchObject({
      status: "completed",
      pageCount: 1,
      finalizedAt: 5,
    });
    expect(records.listGenerations(trigger.id).map(({ id }) => id)).toEqual(["gen-新しい回答"]);
    expect(userId).toBe(ASKER);
    expect(apiKeys.resolveForMention).toHaveBeenLastCalledWith(ASKER, "1");
  });

  test("adds and records a page when the new answer is longer", async () => {
    const trigger = await reply("短い");
    generate = answer("b".repeat(5_000));
    await onPress(press(trigger.id).interaction);
    expect(records.listPages(trigger.id)).toHaveLength(2);
    expect(records.findByTrigger(trigger.id)?.pageCount).toBe(2);
    expect(shown()[0]).not.toContain("regenerate_response_");
    expect(shown()[1]).toContain("regenerate_response_");
  });

  test("two presses at once start one generation", async () => {
    const trigger = await reply();
    (chatService.generateChatResponse as ReturnType<typeof mock>).mockClear();
    const [first, second] = [press(trigger.id), press(trigger.id)];
    await Promise.all([onPress(first.interaction), onPress(second.interaction)]);
    expect(chatService.generateChatResponse).toHaveBeenCalledTimes(1);
    expect([...first.notices, ...second.notices]).toHaveLength(1);
  });

  test("refuses anyone but the asker and members with Manage Messages", async () => {
    const trigger = await reply();
    const { interaction, notices } = press(trigger.id, {
      user: OTHER,
      permissions: PermissionFlagsBits.SendMessages,
    });
    await onPress(interaction);
    expect(notices.join()).toContain("質問した本人");
    expect(withButton()).toBe(1);
    expect(records.findByTrigger(trigger.id)?.status).toBe("completed");
  });

  test("refuses a reply that is no longer the latest and removes its leftover button", async () => {
    const trigger = await reply("一つ目");
    channel.messages.fetch.mockImplementationOnce(async () => {
      throw new Error("network");
    });
    await reply("二つ目");
    expect(withButton()).toBe(2);

    const { interaction, notices } = press(trigger.id);
    await onPress(interaction);
    expect(notices.join()).toContain("最後の返答だけ");
    expect(withButton()).toBe(1);
    expect(shown()[0]).toContain("一つ目");
  });

  test("refuses when a newer reply starts while the press is being prepared", async () => {
    const trigger = await reply("一つ目");
    guild.members.fetch.mockImplementationOnce(async ({ user }) => {
      repository.createPending({ triggerMsgId: "5000", channelId: CHANNEL, guildId: "1" });
      repository.appendPage("5000", "5001");
      return { id: user };
    });
    const { interaction, notices } = press(trigger.id);
    await onPress(interaction);
    expect(notices.join()).toContain("最後の返答だけ");
    expect(shown()[0]).toContain("一つ目");
    expect(records.findByTrigger(trigger.id)?.status).toBe("completed");
  });

  test.each(["trigger", "page"] as const)("refuses when the %s was deleted", async (deleted) => {
    const trigger = await reply("a".repeat(5_000));
    const [firstPage] = records.listPages(trigger.id);
    messages.delete(deleted === "trigger" ? trigger.id : (firstPage?.pageMsgId ?? ""));
    const { interaction, notices } = press(trigger.id);
    await onPress(interaction);
    expect(notices.join()).toContain("削除されている");
    expect(withButton()).toBe(0);
    expect(records.findByTrigger(trigger.id)?.status).toBe("completed");
  });

  test("refuses when the asker has left the server", async () => {
    const trigger = await reply();
    members.delete(ASKER);
    const { interaction, notices } = press(trigger.id, {
      user: OTHER,
      permissions: PermissionFlagsBits.ManageMessages,
    });
    await onPress(interaction);
    expect(notices.join()).toContain("サーバーにいない");
  });

  test("tells only the presser when the channel is no longer allowed, and leaves the answer", async () => {
    const trigger = await reply();
    settings = { ...settings, allowedChannels: ["99"] };
    const { interaction, notices } = press(trigger.id);
    await onPress(interaction);
    expect(notices.join()).toContain("このチャンネルで返答しません");
    expect(trigger.reply).not.toHaveBeenCalled();
    expect(shown()[0]).toContain("最初の回答");
    expect(withButton()).toBe(1);
  });

  test("answers an auto reply again without asking the reply gate", async () => {
    settings = {
      ...settings,
      autoReplyChannels: [CHANNEL],
      replyGateEnabled: true,
      discordToolsEnabled: true,
    };
    judgeReply.mockResolvedValueOnce("reply" as never);
    const trigger = await reply("最初の回答", ask("質問", false));
    expect(judgeReply).toHaveBeenCalledTimes(1);
    let input: ChatUserInput | undefined;
    generate = async (updater, given, ctx) => {
      input = given;
      return answer("新しい回答")(updater, given, ctx);
    };
    await onPress(press(trigger.id).interaction);
    expect(shown()[0]).toContain("新しい回答");
    expect(input?.autoReply).toBe(true);
    expect(judgeReply).toHaveBeenCalledTimes(1);
  });

  test("a failed regeneration keeps a page that says so, with the button, and tells the presser why", async () => {
    const trigger = await reply("a".repeat(5_000));
    generate = async () => ({
      status: "error",
      error: new AppError("boom", "モデルが応答しません。"),
      history: [],
      generations: [],
    });
    const { interaction, notices } = press(trigger.id);
    await onPress(interaction);
    expect(shown()).toHaveLength(1);
    expect(shown()[0]).toContain("回答を作り直せませんでした");
    expect(withButton()).toBe(1);
    expect(notices.join()).toContain("モデルが応答しません。");
    expect(trigger.reply).not.toHaveBeenCalled();
    expect(records.findByTrigger(trigger.id)?.status).toBe("failed");

    generate = answer("やり直した回答");
    await onPress(press(trigger.id).interaction);
    expect(shown()[0]).toContain("やり直した回答");
  });

  test("a stopped reply keeps the button", async () => {
    generate = async (updater) => {
      updater.beginTurn();
      await updater.stageContent("途中");
      return { status: "cancelled", history: [], generations: [] };
    };
    await onMessage(ask());
    expect(shown()[0]).toContain("Stopped");
    expect(withButton()).toBe(1);
  });

  test("a reply overtaken while it was generated gets no button", async () => {
    const trigger = ask();
    generate = async (updater, input, ctx) => {
      repository.createPending({ triggerMsgId: "5000", channelId: CHANNEL, guildId: "1" });
      repository.appendPage("5000", "5001");
      return answer("遅れた回答")(updater, input, ctx);
    };
    await onMessage(trigger);
    expect(shown()[0]).toContain("遅れた回答");
    expect(withButton()).toBe(0);
  });

  test("refuses while the bot is shutting down", async () => {
    const trigger = await reply();
    const { interaction, notices } = press(trigger.id);
    await createRegenerateHandler(records, { isClosing: true }, onMessage)(interaction);
    expect(notices.join()).toContain("再起動中");
    expect(shown()[0]).toContain("最初の回答");
  });
});

describe("withoutRegenerateButton", () => {
  const button = (custom_id: string): object => ({
    type: ComponentType.ActionRow,
    components: [{ type: ComponentType.Button, style: 2, custom_id }],
  });
  const container = (...components: object[]): APIMessageTopLevelComponent[] =>
    [{ type: ComponentType.Container, accent_color: 1, components }] as never;

  test("drops only the regenerate row and points uploads back at the message's own files", () => {
    const cdn = "https://cdn.discordapp.com/attachments/1/2";
    const stripped = withoutRegenerateButton(
      container(
        { type: ComponentType.TextDisplay, id: 7, content: "本文" },
        {
          type: ComponentType.MediaGallery,
          items: [{ media: { url: `${cdn}/img_1_1.png?ex=1`, width: 5 }, description: "絵" }],
        },
        { type: ComponentType.File, file: { url: `${cdn}/reasoning.md?ex=1` }, name: "x", size: 1 },
        button("another"),
        button("regenerate_response_1"),
      ),
    );
    expect(stripped as unknown).toEqual(
      container(
        { type: ComponentType.TextDisplay, id: 7, content: "本文" },
        {
          type: ComponentType.MediaGallery,
          items: [{ media: { url: "attachment://img_1_1.png" }, description: "絵" }],
        },
        {
          type: ComponentType.File,
          file: { url: "attachment://reasoning.md" },
          name: "x",
          size: 1,
        },
        button("another"),
      ),
    );
  });

  test("returns nothing to write for a page without the button", () => {
    expect(withoutRegenerateButton(container(button("another")))).toBeUndefined();
  });
});

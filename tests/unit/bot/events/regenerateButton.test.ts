import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  type APIMessageTopLevelComponent,
  type ButtonInteraction,
  ChannelType,
  Collection,
  ComponentType,
  DiscordAPIError,
  type Message,
  MessageFlags,
  MessageType,
  PermissionFlagsBits,
  PermissionsBitField,
  RESTJSONErrorCodes,
} from "discord.js";
import {
  createMessageCreateHandler,
  type ReplyRegeneration,
  toRawDiscordMessage,
} from "../../../../src/bot/events/messageCreate";
import {
  clearRegenerateButton,
  createRegenerateHandler,
  withoutRegenerateButton,
} from "../../../../src/bot/events/regenerateButton";
import type { McpProposal, McpReplySaid } from "../../../../src/bot/mcpApprovals";
import { ReplyDeletion } from "../../../../src/bot/replyDeletion";
import { ReplyRecordRepository } from "../../../../src/db/repositories/replyRecord";
import { ReplyResultRepository } from "../../../../src/db/repositories/replyResult";
import { applyMigrations } from "../../../../src/db/schema";
import { AppError } from "../../../../src/errors";
import type { IToolLoopUpdater } from "../../../../src/llm/toolLoop";
import type {
  ChatRequestContext,
  ChatUserInput,
  GeneratedReply,
  IChatService,
} from "../../../../src/services/chatService";
import type { McpService } from "../../../../src/services/mcpService";
import type { McpReplyStep, McpRequest } from "../../../../src/services/mcpToolSession";
import type { IModelService } from "../../../../src/services/modelService";
import type { IReplyGateService } from "../../../../src/services/replyGateService";
import { ReplyRecordService } from "../../../../src/services/replyRecordService";
import type { GuildSettings, WebSearchTrace } from "../../../../src/types";
import { logger } from "../../../../src/utils/logger";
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
  let askerPermissions: bigint;
  let botPermissions: bigint;
  let settings: GuildSettings;
  let generate: Generate;
  let members: Set<string>;
  let send: ReturnType<typeof mock>;
  let replyResults: ReplyResultRepository;
  let deletion: ReplyDeletion;
  let cancelRequest: ReturnType<typeof mock>;
  const apiKeys = createMockApiKeyService();
  const propose = mock(async (_proposal: McpProposal) => "awaiting_approval" as const);
  const cancel = mock(async (_triggerId: string, _reason: string) => {});
  const replyEnded = mock((_triggerId: string, _said?: McpReplySaid) => {});
  const grantsFor = mock(async (_guildId: string, _userId: string) => []);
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
    isDMBased: () => false,
    permissionsFor: ({ id }: { id: string }) =>
      new PermissionsBitField(
        id === ASKER ? askerPermissions : id === BOT ? botPermissions : PermissionsBitField.All,
      ),
    messages: {
      fetch: mock(async ({ message }: { message: string }) => {
        const found = messages.get(message);
        if (!found) throw unknown(RESTJSONErrorCodes.UnknownMessage);
        return found;
      }),
      delete: mock(async (id: string) => {
        if (!messages.delete(id)) throw unknown(RESTJSONErrorCodes.UnknownMessage);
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
      fetchMe: async () => ({ id: BOT, isCommunicationDisabled: () => false }),
      fetch: mock(async ({ user }: { user: string }) => {
        if (!members.has(user)) throw unknown(RESTJSONErrorCodes.UnknownMember);
        return { id: user, isCommunicationDisabled: () => false };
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
        if (!messages.has(id)) throw unknown(RESTJSONErrorCodes.UnknownMessage);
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
      followUp: mock(async (payload: { flags: number }) => {
        // Whatever the button has to say is for the person who pressed it only.
        expect(payload.flags & MessageFlags.Ephemeral).toBe(MessageFlags.Ephemeral);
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
    replyResults = new ReplyResultRepository(database);
    messages = new Map();
    nextId = 1000;
    askerPermissions = PermissionFlagsBits.ViewChannel | PermissionFlagsBits.SendMessages;
    botPermissions = PermissionsBitField.All;
    members = new Set([ASKER, OTHER]);
    settings = createMockGuildSettings({ showLlmDetails: false });
    send = mock(async (payload: Parameters<typeof addPage>[0]) => addPage(payload));
    judgeReply.mockClear();
    (apiKeys.resolveForMention as ReturnType<typeof mock>).mockClear();
    chatService = {
      isClosing: false,
      closingSignal: new AbortController().signal,
      cancelAll: () => {},
      cancelRequest: () => true,
      generateChatResponse: mock((_guild, input, _id, updater, ctx) =>
        generate(updater, input, ctx),
      ),
    } satisfies IChatService;
    cancelRequest = mock(() => {});
    deletion = new ReplyDeletion(
      records,
      replyResults,
      cancelRequest,
      async () => channel as never,
    );
    onMessage = createMessageCreateHandler(
      chatService,
      { ...createMockSettingsService(), getGuildSettings: mock(async () => settings) },
      {
        getModelName: mock(async () => "Model"),
        isMultimodalCapable: async () => true,
      } as unknown as IModelService,
      apiKeys,
      {
        replyRecordService: records,
        replyGate: {
          judge: judgeReply,
          wasSilenced: () => false,
          wasAnswered: () => false,
        } as unknown as IReplyGateService,
        replyResults,
        replyDeletion: deletion,
        mcp: {
          service: { grantsFor } as unknown as McpService,
          approvals: { propose, cancel, replyEnded },
          records: repository,
        },
      },
    );
    const respond = (message: Message, regeneration: ReplyRegeneration): Promise<void> =>
      onMessage(message, undefined, regeneration);
    onPress = createRegenerateHandler(records, chatService, respond);
  });

  afterEach(() => database.close());

  test("the old answer's shell results go, its MCP cards stay but wait no more, and all stay when the press is refused", async () => {
    const trigger = await reply();
    const result = addPage({ components: [] });
    replyResults.append(trigger.id, result.id, "shell");
    const card = addPage({ components: [] });
    replyResults.append(trigger.id, card.id, "mcp_card");
    cancel.mockClear();
    await onPress(press(trigger.id, { user: OTHER }).interaction);
    expect(messages.has(result.id)).toBe(true);
    expect(cancel).not.toHaveBeenCalled();
    generate = answer("二度目の回答");
    await onPress(press(trigger.id).interaction);
    expect(messages.has(result.id)).toBe(false);
    // It says what was written, so that nobody asks for it twice.
    expect(messages.has(card.id)).toBe(true);
    expect(cancel.mock.calls).toEqual([[trigger.id, "regenerated"]]);
    expect(shown().join()).toContain("二度目の回答");
  });

  describe("the record cannot be read", () => {
    const failing = (): never => {
      throw new Error("database is locked");
    };
    let error: ReturnType<typeof spyOn>;
    beforeEach(() => {
      error = spyOn(logger, "error").mockImplementation(() => {});
    });
    afterEach(() => error.mockRestore());

    test.each(["findByTrigger", "findLatestReply", "listPages"] as const)(
      "once by %s on a press, the button stays and the next press works",
      async (read) => {
        const trigger = await reply();
        (chatService.generateChatResponse as ReturnType<typeof mock>).mockClear();
        const { interaction, notices } = press(trigger.id);
        const spy = spyOn(repository, read).mockImplementationOnce(failing);
        await onPress(interaction);
        spy.mockRestore();

        expect(withButton()).toBe(1);
        expect(chatService.generateChatResponse).not.toHaveBeenCalled();
        expect(interaction.deferUpdate).toHaveBeenCalledTimes(1);
        expect(notices).toHaveLength(1);
        expect(notices[0]).toContain("操作中にエラーが発生しました。");

        generate = answer("二度目の回答");
        await onPress(press(trigger.id).interaction);
        expect(shown().join()).toContain("二度目の回答");
      },
    );

    test("while a reply is drawn, its last page still gets the button", async () => {
      const spy = spyOn(repository, "findLatestReply").mockImplementation(failing);
      await reply();
      spy.mockRestore();

      expect(withButton()).toBe(1);
    });
  });

  describe("the message a reply answered is deleted", () => {
    const remove = (trigger: Message, bulk = false): Promise<void> => {
      messages.delete(trigger.id);
      return deletion.rawPacket(
        bulk
          ? { t: "MESSAGE_DELETE_BULK", d: { ids: ["1", trigger.id], channel_id: CHANNEL } }
          : { t: "MESSAGE_DELETE", d: { id: trigger.id, channel_id: CHANNEL } },
      );
    };

    test.each([false, true])(
      "every page, shell result, and MCP card goes with it (bulk: %p)",
      async (bulk) => {
        const kept = await reply("ほかの返答");
        const trigger = await reply("a".repeat(5_000));
        replyResults.append(trigger.id, addPage({ components: [] }).id, "shell");
        replyResults.append(trigger.id, addPage({ components: [] }).id, "mcp_card");
        expect(shown()).toHaveLength(5);
        await remove(trigger, bulk);
        expect(shown()).toHaveLength(1);
        expect(shown()[0]).toContain("ほかの返答");
        expect(messages.has(kept.id)).toBe(true);
        // The report of a reply is found by the row of its deleted page.
        expect(records.listPages(trigger.id)).toHaveLength(2);
        expect(records.findByTrigger(trigger.id)?.status).toBe("completed");
      },
    );

    test("a missing page is skipped and persistent deletion failures are logged", async () => {
      const warn = spyOn(logger, "warn").mockImplementation(() => {});
      try {
        const trigger = await reply("a".repeat(5_000));
        const [first, second] = records.listPages(trigger.id).map(({ pageMsgId }) => pageMsgId);
        messages.delete(first ?? "");
        await remove(trigger);
        expect(messages.has(second ?? "")).toBe(false);
        const failure = [
          "Failed to delete a message of a reply",
          expect.objectContaining({ error: "Error" }),
        ] as const;
        expect(warn).not.toHaveBeenCalledWith(failure[0], expect.anything());
        for (let attempt = 0; attempt < 3; attempt++) {
          channel.messages.delete.mockImplementationOnce(async () => {
            throw new Error("network");
          });
        }
        await remove(await reply());
        expect(warn).toHaveBeenCalledWith(...failure);
      } finally {
        warn.mockRestore();
      }
    });

    test("the next reply does not warn about the button of the deleted one", async () => {
      const warn = spyOn(logger, "warn").mockImplementation(() => {});
      try {
        await remove(await reply());
        await reply("次の返答");
        expect(warn).not.toHaveBeenCalledWith(
          "Failed to read a reply to remove its regenerate button",
          expect.anything(),
        );
      } finally {
        warn.mockRestore();
      }
    });

    const stopped = async (): Promise<GeneratedReply> => ({
      status: "cancelled",
      history: [],
      generations: [],
    });

    test.each([
      ["the first answer", false],
      ["a regeneration", true],
    ])("during %s, the request is cancelled and no page is left", async (_name, again) => {
      const trigger = again ? await reply() : ask();
      generate = async (updater, input, ctx) => {
        await remove(trigger);
        // A page on its way when the deletion arrived.
        await answer("b".repeat(5_000))(updater, input, ctx);
        return stopped();
      };
      const pressed = again ? press(trigger.id) : undefined;
      await (pressed ? onPress(pressed.interaction) : onMessage(trigger));
      expect(cancelRequest).toHaveBeenCalledWith(trigger.id);
      expect(shown()).toEqual([]);
      expect(records.findByTrigger(trigger.id)?.status).toBe("stopped");
      expect(trigger.reply).not.toHaveBeenCalled();
      expect(pressed?.notices ?? []).toEqual([]);
    });

    test("an answer that finished meanwhile leaves neither a page nor an error notice", async () => {
      const error = spyOn(logger, "error").mockImplementation(() => {});
      try {
        const trigger = ask();
        generate = async (updater, input, ctx) => {
          const result = await answer("b".repeat(5_000))(updater, input, ctx);
          await remove(trigger);
          return result;
        };
        await onMessage(trigger);
        expect(shown()).toEqual([]);
        expect(trigger.reply).not.toHaveBeenCalled();
      } finally {
        error.mockRestore();
      }
    });

    test("before the first page, nothing is posted or generated", async () => {
      const trigger = ask();
      await remove(trigger);
      await onMessage(trigger);
      expect(send).not.toHaveBeenCalled();
      expect(trigger.reply).not.toHaveBeenCalled();
      expect(chatService.generateChatResponse).not.toHaveBeenCalled();
      expect(records.findByTrigger(trigger.id)).toBeNull();
    });

    test("a message that would only be refused gets no notice", async () => {
      const kept = ask("<@30>");
      await onMessage(kept);
      expect(kept.reply).toHaveBeenCalledTimes(1);
      const trigger = ask("<@30>");
      await remove(trigger);
      await onMessage(trigger);
      expect(trigger.reply).not.toHaveBeenCalled();
    });

    test("while a regeneration clears the old answer, the reply ends as stopped", async () => {
      const error = spyOn(logger, "error").mockImplementation(() => {});
      try {
        const trigger = await reply();
        (chatService.generateChatResponse as ReturnType<typeof mock>).mockClear();
        const { interaction, notices } = press(trigger.id);
        const page = messages.get(records.listPages(trigger.id)[0]?.pageMsgId ?? "") as Page;
        (page.edit as unknown as ReturnType<typeof mock>).mockImplementationOnce(async () => {
          await remove(trigger);
          throw unknown(RESTJSONErrorCodes.UnknownMessage);
        });
        await onPress(interaction);
        expect(chatService.generateChatResponse).not.toHaveBeenCalled();
        expect(records.findByTrigger(trigger.id)?.status).toBe("stopped");
        expect(shown()).toEqual([]);
        expect(notices).toEqual([]);
      } finally {
        error.mockRestore();
      }
    });

    test("before the reply gate, the paid judgment is not asked", async () => {
      settings = createMockGuildSettings({ replyGateEnabled: true, autoReplyChannels: [CHANNEL] });
      const judged = ask("質問", false);
      await onMessage(judged);
      expect(judgeReply).toHaveBeenCalledTimes(1);
      const trigger = ask("質問", false);
      await remove(trigger);
      await onMessage(trigger);
      expect(judgeReply).toHaveBeenCalledTimes(1);
    });

    test("in the last wait before the first page, nothing is posted", async () => {
      const trigger = ask();
      const fetch = async (): Promise<Collection<string, never>> => {
        await remove(trigger);
        return new Collection();
      };
      Object.assign(trigger, { guild: { ...guild, emojis: { cache: new Collection(), fetch } } });
      await onMessage(trigger);
      expect(cancelRequest).toHaveBeenCalledWith(trigger.id);
      expect(send).not.toHaveBeenCalled();
      expect(trigger.reply).not.toHaveBeenCalled();
      expect(records.findByTrigger(trigger.id)).toBeNull();
    });

    test("while the first page is sent, nothing is generated and the page goes", async () => {
      const trigger = ask();
      send.mockImplementationOnce(async (payload: Parameters<typeof addPage>[0]) => {
        await remove(trigger);
        return addPage(payload);
      });
      await onMessage(trigger);
      expect(chatService.generateChatResponse).not.toHaveBeenCalled();
      expect(shown()).toEqual([]);
      expect(records.findByTrigger(trigger.id)?.status).toBe("stopped");
    });

    test("after a press was checked, nothing is generated and the presser is told", async () => {
      const trigger = await reply();
      (chatService.generateChatResponse as ReturnType<typeof mock>).mockClear();
      guild.members.fetch.mockImplementationOnce(async ({ user }) => {
        await remove(trigger);
        return { id: user, isCommunicationDisabled: () => false };
      });
      const { interaction, notices } = press(trigger.id);
      await onPress(interaction);
      expect(chatService.generateChatResponse).not.toHaveBeenCalled();
      expect(notices.join()).toContain("元の発言が削除されたため");
      expect(records.findByTrigger(trigger.id)?.status).toBe("completed");
    });
  });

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

  test("a press that is overtaken by a finished regeneration does not generate again", async () => {
    const trigger = await reply("一ページ");
    (chatService.generateChatResponse as ReturnType<typeof mock>).mockClear();
    const gate = Promise.withResolvers<void>();
    guild.members.fetch.mockImplementationOnce(async ({ user }) => {
      await gate.promise;
      return { id: user, isCommunicationDisabled: () => false };
    });
    const slow = press(trigger.id);
    const slowRun = onPress(slow.interaction);
    await Bun.sleep(0);
    expect(guild.members.fetch).toHaveBeenCalled();
    generate = answer("c".repeat(5_000));
    await onPress(press(trigger.id).interaction);
    gate.resolve();
    await slowRun;

    expect(chatService.generateChatResponse).toHaveBeenCalledTimes(1);
    expect(slow.notices.join()).toContain("ほかの操作で作り直されました");
    expect(shown().every((page) => page.includes("cccc"))).toBe(true);
    expect(records.findByTrigger(trigger.id)?.pageCount).toBe(2);
    expect(withButton()).toBe(1);
  });

  test("removing the button never writes back content that a regeneration has replaced", async () => {
    const trigger = await reply("一つ目");
    const record = records.findByTrigger(trigger.id);
    const page = messages.get(records.listPages(trigger.id)[0]?.pageMsgId ?? "") as Page;
    const old = page.json;
    const edit = mock(async () => {});
    for (const ends of [true, false]) {
      channel.messages.fetch.mockImplementationOnce(async () => {
        const settledAt = records.findByTrigger(trigger.id)?.settledAt ?? null;
        expect(repository.reopenLatest(trigger.id, settledAt)).toBe(true);
        if (ends) repository.finalize(trigger.id, "completed", 1);
        return { id: page.id, components: old.map((c) => ({ toJSON: () => c })), edit } as never;
      });
      if (record) await clearRegenerateButton(channel as never, records, record);
    }
    expect(edit).not.toHaveBeenCalled();
  });

  test("refusing a stale press leaves a reply that is being generated alone", async () => {
    const trigger = await reply("一つ目");
    const { interaction, notices } = press(trigger.id);
    const edit = interaction.message.edit as unknown as ReturnType<typeof mock>;
    repository.reopenLatest(trigger.id, records.findByTrigger(trigger.id)?.settledAt ?? null);
    repository.createPending({ triggerMsgId: "5000", channelId: CHANNEL, guildId: "1" });
    repository.appendPage("5000", "5001");
    edit.mockClear();
    await onPress(interaction);
    expect(notices.join()).toContain("最後の返答だけ");
    expect(edit).not.toHaveBeenCalled();
  });

  test("a button on a page that is not the reply's last recorded one is refused and removed", async () => {
    const trigger = await reply("記録にある本文");
    (chatService.generateChatResponse as ReturnType<typeof mock>).mockClear();
    const { interaction, notices } = press(trigger.id);
    const recorded = interaction.message as unknown as Page;
    const stray = addPage({ components: recorded.json.map((c) => ({ toJSON: () => c })) });
    interaction.message = stray as unknown as typeof interaction.message;
    await onPress(interaction);
    expect(notices.join()).toContain("最後の返答だけ");
    expect(chatService.generateChatResponse).not.toHaveBeenCalled();
    expect(JSON.stringify(stray.json)).not.toContain("regenerate_response_");
    expect(JSON.stringify(recorded.json)).toContain("regenerate_response_");
  });

  test("a moderator cannot spend for an asker who can no longer post in the channel", async () => {
    const trigger = await reply();
    (chatService.generateChatResponse as ReturnType<typeof mock>).mockClear();
    askerPermissions = PermissionFlagsBits.ViewChannel;
    const { interaction, notices } = press(trigger.id, {
      user: OTHER,
      permissions: PermissionFlagsBits.ManageMessages,
    });
    await onPress(interaction);
    expect(notices.join()).toContain("今このチャンネルに投稿できない");
    expect(chatService.generateChatResponse).not.toHaveBeenCalled();
    expect(shown()[0]).toContain("最初の回答");
  });

  test("nothing is generated where the bot can no longer post, though it can edit its pages", async () => {
    const trigger = await reply();
    (chatService.generateChatResponse as ReturnType<typeof mock>).mockClear();
    botPermissions = PermissionFlagsBits.ViewChannel;
    const { interaction, notices } = press(trigger.id);
    await onPress(interaction);
    expect(notices.join()).toContain("Bot が今このチャンネルに投稿できない");
    expect(chatService.generateChatResponse).not.toHaveBeenCalled();
    expect(shown()[0]).toContain("最初の回答");
  });

  test("generation starts while another page is still being cleared, whose edit stays first", async () => {
    const trigger = await reply("a".repeat(5_000));
    const second = messages.get(records.listPages(trigger.id)[1]?.pageMsgId ?? "") as Page;
    const edit = second.edit as unknown as ReturnType<typeof mock>;
    const write = edit.getMockImplementation() as (payload: unknown) => Promise<void>;
    const gate = Promise.withResolvers<void>();
    edit.mockImplementationOnce(async (payload: unknown) => {
      await gate.promise;
      await write(payload);
    });
    const started = Promise.withResolvers<void>();
    generate = async (updater, input, ctx) => {
      started.resolve();
      return answer("d".repeat(5_000))(updater, input, ctx);
    };
    const run = onPress(press(trigger.id).interaction);
    await started.promise;
    await Bun.sleep(0);
    gate.resolve();
    await run;
    expect(shown()[1]).toContain("dddd");
    expect(withButton()).toBe(1);
  });

  test("keeps the other pages when the first one is gone and nothing can be shown on it", async () => {
    const trigger = await reply("a".repeat(5_000));
    const [first, second] = records.listPages(trigger.id).map(({ pageMsgId }) => pageMsgId);
    const edit = messages.get(first ?? "")?.edit as unknown as ReturnType<typeof mock>;
    edit.mockImplementation(async () => {
      throw unknown(RESTJSONErrorCodes.UnknownMessage);
    });
    const { interaction, notices } = press(trigger.id);
    await onPress(interaction);
    expect(messages.has(second ?? "")).toBe(true);
    expect(records.findByTrigger(trigger.id)).toMatchObject({ status: "failed", pageCount: 0 });
    expect(notices).toHaveLength(1);
  });

  test.each(["when the answer ends", "while streaming"])(
    "a reply with a page that could not be recorded %s gets no button",
    async (when) => {
      const append = spyOn(repository, "appendPage");
      const original = append.getMockImplementation() ?? ReplyRecordRepository.prototype.appendPage;
      append.mockImplementation((triggerId, pageId) => {
        if (records.listPages(triggerId).length > 0) throw new Error("disk full");
        return original.call(repository, triggerId, pageId);
      });
      const text = "a".repeat(5_000);
      generate = async (updater, input, ctx) => {
        if (when === "while streaming") {
          updater.beginTurn();
          await updater.stageContent(text);
          await updater.commitTurn("tool_calls");
          expect(shown()).toHaveLength(2);
          return answer("終わり")(updater, input, ctx);
        }
        return answer(text)(updater, input, ctx);
      };
      await onMessage(ask());
      expect(shown()).toHaveLength(2);
      expect(withButton()).toBe(0);
    },
  );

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
      return { id: user, isCommunicationDisabled: () => false };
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

  describe("MCP tools", () => {
    let given: ChatUserInput | undefined;
    // A function, because an assignment narrows the type for the rest of a test.
    const received = (): ChatUserInput | undefined => given;
    const capture: Generate = async (updater, input, ctx) => {
      given = input;
      return answer("回答")(updater, input, ctx);
    };
    beforeEach(() => {
      given = undefined;
      generate = capture;
      grantsFor.mockClear();
    });

    test("go to a mention with the grants of its author, and to its author's regeneration", async () => {
      const trigger = ask();
      await onMessage(trigger);
      await received()?.mcp?.load();
      expect(grantsFor).toHaveBeenLastCalledWith("1", ASKER);
      given = undefined;
      await onPress(press(trigger.id).interaction);
      expect(received()?.mcp).toBeDefined();
    });

    test("do not go to a regeneration by someone else, who would read with the author's grants", async () => {
      const trigger = ask();
      await onMessage(trigger);
      given = undefined;
      const permissions = PermissionFlagsBits.ManageMessages;
      await onPress(press(trigger.id, { user: OTHER, permissions }).interaction);
      expect(received()).toBeDefined();
      expect(received()?.mcp).toBeUndefined();
    });

    test("do not go to an automatic reply or to a mention of a role", async () => {
      settings = createMockGuildSettings({ autoReplyChannels: [CHANNEL] });
      await onMessage(ask("質問", false));
      expect(received()).toBeDefined();
      expect(received()?.mcp).toBeUndefined();
      given = undefined;
      const byRole = ask("<@&40> 質問");
      byRole.mentions.has = mock(
        (_id: unknown, options?: { ignoreRoles?: boolean }) => !options?.ignoreRoles,
      ) as never;
      await onMessage(byRole);
      expect(received()).toBeDefined();
      expect(received()?.mcp).toBeUndefined();
    });

    const usedTools = [{ name: "docs/search", args: { q: "会議" }, result: "1 件" }];
    const NOTE = "使った MCP ツール: `docs/search`";
    const partly =
      (text: string, result: Partial<GeneratedReply>): Generate =>
      async (updater) => {
        updater.beginTurn();
        if (text) await updater.stageContent(text);
        return {
          history: [],
          generations: [],
          mcp: { usedTools, dropped: false },
          ...result,
        } as GeneratedReply;
      };
    const failed = { status: "error", error: new AppError("boom", "失敗") } as const;

    test("are shown with the answer, though the details are off", async () => {
      generate = async (...args) => ({
        ...(await answer("回答")(...args)),
        mcp: { usedTools, dropped: false },
      });
      await onMessage(ask());
      expect(shown()[0]).toContain('"label":"docs/search"');
      expect(shown()[0]).toContain("1 件");
    });

    test("are named on a stopped and on a failed reply", async () => {
      generate = partly("途中", { status: "cancelled" });
      const stopped = ask();
      cancel.mockClear();
      await onMessage(stopped);
      expect(cancel.mock.calls).toEqual([[stopped.id, "stopped"]]);
      generate = partly("途中", failed);
      await onMessage(ask());
      // A failed reply can have asked for a write that is still wanted.
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(shown()).toHaveLength(2);
      for (const page of shown()) expect(page).toContain(NOTE);
    });

    // A late answer keeps quiet about its failure otherwise.
    test.each([
      [false, usedTools, 1],
      [true, usedTools, 1],
      [true, [], 0],
    ])(
      "are named in the error of a failed reply (late: %p, tools: %j)",
      async (late, tools, sent) => {
        generate = partly("", { ...failed, mcp: { usedTools: tools, dropped: false } });
        const trigger = ask();
        trigger.reply = mock(async (payload: Parameters<typeof addPage>[0]) =>
          addPage(payload),
        ) as never;
        await onMessage(trigger, late ? (input) => repository.claimRecovered(input) : undefined);
        // A late answer also sends its first page as a reply.
        const errors = (trigger.reply as ReturnType<typeof mock>).mock.calls
          .map((args) => JSON.stringify(args))
          .filter((payload) => payload.includes("エラーID"));
        expect(errors).toHaveLength(sent);
        for (const error of errors) expect(error).toContain(NOTE);
      },
    );

    test("that could not be used are mentioned", async () => {
      generate = async (...args) => ({
        ...(await answer("回答")(...args)),
        mcp: { usedTools: [], dropped: true },
      });
      await onMessage(ask());
      expect(shown()[0]).toContain("MCP のツールを使えなかった");
    });

    test("keep the search queries out of the log", async () => {
      const info = spyOn(logger, "info").mockImplementation(() => {});
      const webSearch = {
        calls: [{ status: "completed", queries: ["SECRET"] }],
        results: [],
      } as unknown as WebSearchTrace;
      try {
        generate = async (...args) => ({ ...(await answer("回答")(...args)), webSearch });
        await onMessage(ask());
        expect(JSON.stringify(info.mock.calls)).toContain("SECRET");
        info.mockClear();
        generate = async (...args) => ({
          ...(await answer("回答")(...args)),
          webSearch,
          mcp: { usedTools: [], dropped: false },
        });
        await onMessage(ask());
        expect(info).toHaveBeenCalledWith("Web search", expect.objectContaining({ searches: 1 }));
        expect(JSON.stringify(info.mock.calls)).not.toContain("SECRET");
      } finally {
        info.mockRestore();
      }
    });
  });

  describe("going on after an MCP card", () => {
    const steps: McpReplyStep[] = [{ answer: "最初の回答", calls: [] }];
    const asked = (trigger: Message, text: string): McpRequest => ({
      text,
      message: toRawDiscordMessage(trigger),
      attachments: [],
      otherIds: [],
    });
    const goOn = async (trigger: Message): Promise<void> => {
      await onMessage(trigger, undefined, undefined, undefined, undefined, {
        request: asked(trigger, "元の頼み"),
        steps,
      });
      // The button of the earlier last page goes without holding up the reply.
      await Bun.sleep(0);
    };
    const pagesOf = (trigger: Message): string[] =>
      records.listPages(trigger.id).map(({ pageMsgId }) => pageMsgId);
    beforeEach(() => {
      replyEnded.mockClear();
      cancel.mockClear();
    });

    test("adds pages to the reply, and moves the button to the new last one", async () => {
      const trigger = await reply();
      expect(replyEnded.mock.calls).toEqual([
        [trigger.id, { request: asked(trigger, "質問"), answer: "最初の回答", earlier: [] }],
      ]);
      const before = records.findByTrigger(trigger.id);
      let given: ChatUserInput | undefined;
      let status: string | undefined;
      generate = async (updater, input, ctx) => {
        given = input;
        // The window of another message can still read the reply meanwhile.
        status = records.findByTrigger(trigger.id)?.status;
        const result = await answer("続きの回答")(updater, input, ctx);
        expect(shown()).toHaveLength(1);
        return result;
      };
      // The cards belong to what was asked before the edit.
      trigger.content = "<@30> 別の頼み";
      await goOn(trigger);
      expect(given?.text).toBe("元の頼み");
      expect(given?.mcpSteps).toBe(steps);
      expect(given?.mcp).toBeDefined();
      expect(status).toBe("completed");
      expect(shown()).toHaveLength(2);
      expect(shown()[0]).toContain("最初の回答");
      expect(shown()[0]).not.toContain("regenerate_response_");
      expect(shown()[1]).toContain("続きの回答");
      expect(shown()[1]).toContain("regenerate_response_");
      expect(shown()[0]).toContain("**Model:**");
      expect(shown()[1]).not.toContain("**Model:**");
      const after = records.findByTrigger(trigger.id);
      expect(pagesOf(trigger)).toHaveLength(2);
      expect(after).toMatchObject({
        status: "completed",
        pageCount: 2,
        finalizedAt: before?.finalizedAt,
      });
      expect(records.listGenerations(trigger.id).map(({ id }) => id)).toEqual([
        "gen-最初の回答",
        "gen-続きの回答",
      ]);
      expect(replyEnded).toHaveBeenLastCalledWith(trigger.id, {
        request: asked(trigger, "元の頼み"),
        answer: "続きの回答",
        earlier: steps,
      });
      expect(cancel).not.toHaveBeenCalledWith(trigger.id, "stopped");

      // Both go when the answer is made anew.
      generate = answer("作り直した回答");
      await onPress(press(trigger.id).interaction);
      expect(shown()).toHaveLength(1);
      expect(shown()[0]).toContain("作り直した回答");
    });

    test.each(["[SILENT]", "", "済んだ。[SILENT]"])(
      "shows nothing for %j, and can still go on after further cards",
      async (text) => {
        const trigger = await reply();
        const before = records.findByTrigger(trigger.id);
        generate = async (...args) => ({
          ...(await answer(text)(...args)),
          shellRuns: { runs: [], omitted: 1, files: [], aborted: false } as never,
        });
        await goOn(trigger);
        expect(shown()).toHaveLength(1);
        expect(withButton()).toBe(1);
        expect(records.findByTrigger(trigger.id)).toEqual(before);
        expect(records.listGenerations(trigger.id)).toHaveLength(2);
        expect(replyEnded).toHaveBeenLastCalledWith(trigger.id, {
          request: asked(trigger, "元の頼み"),
          answer: "",
          earlier: steps,
        });
      },
    );

    describe("with the history off", () => {
      const withImage = (id: string): Message =>
        Object.assign(ask(), {
          attachments: new Collection([
            [
              id,
              {
                id,
                name: `${id}.png`,
                contentType: "image/png",
                size: 1,
                url: `https://cdn.discordapp.com/attachments/1/${id}/${id}.png`,
              },
            ],
          ]),
        }) as Message;
      let inputs: ChatUserInput[];
      let first: Message;
      let trigger: Message;
      /** Answers two messages together, and goes on with what the cards are told. */
      const answerTogether = async (): Promise<() => Promise<void>> => {
        generate = async (updater, input, ctx) => {
          inputs.push(input);
          return answer("最初の回答")(updater, input, ctx);
        };
        await onMessage(trigger, undefined, undefined, [
          { message: first, text: "前の発言", plain: false },
        ]);
        const request = replyEnded.mock.lastCall?.[1]?.request ?? asked(trigger, "");
        return () =>
          onMessage(trigger, undefined, undefined, undefined, undefined, { request, steps });
      };
      beforeEach(() => {
        settings = createMockGuildSettings({ historyEnabled: false });
        inputs = [];
        first = withImage("501");
        trigger = withImage("502");
      });

      test("is given what the messages answered together held before an edit", async () => {
        const png = Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
          "base64",
        );
        const fetched = spyOn(globalThis, "fetch").mockImplementation(
          (async () => new Response(png, { headers: { "content-type": "image/png" } })) as never,
        );
        trigger.content = "<@30> 頼み <:old:111111111111111112>";
        const goOnWith = await answerTogether();
        trigger.attachments = new Collection();
        trigger.content = "<@30> 別の頼み <:new:111111111111111111>";
        await goOnWith();
        fetched.mockRestore();
        expect(inputs).toHaveLength(2);
        expect(inputs[0]?.text).toContain("前の発言");
        expect(JSON.stringify(inputs[0]?.parts)).toMatch(/501\.png.*502\.png/);
        expect(JSON.stringify(inputs[0]?.parts)).toContain("[絵文字 :old: の画像]");
        expect(inputs[1]?.text).toBe(inputs[0]?.text ?? "");
        expect(inputs[1]?.parts).toEqual(inputs[0]?.parts ?? []);
      });

      test("does not start once one of them is deleted", async () => {
        const goOnWith = await answerTogether();
        spyOn(deletion, "isDeleted").mockImplementation((id) => id === first.id);
        await goOnWith();
        expect(inputs).toHaveLength(1);
      });

      test("asks no model when one of them is deleted right before the request", async () => {
        const goOnWith = await answerTogether();
        let refused: boolean | undefined;
        generate = async (_updater, input) => {
          spyOn(deletion, "isDeleted").mockImplementation((id) => id === first.id);
          refused = input.cancelBeforeFirstRequest?.();
          return { status: "cancelled", stoppedByUser: false } as never;
        };
        await goOnWith();
        expect(refused).toBe(true);
        expect(shown()).toHaveLength(1);
      });
    });

    const shellRuns = {
      containerId: "container",
      items: [
        {
          type: "openrouter:shell",
          status: "completed",
          container_id: "container",
          action: { commands: ["ls"] },
          output: [{ stdout: "a", stderr: "", outcome: { type: "exit", exit_code: 0 } }],
        },
      ],
    } as never;

    test("waits until what the shell did is posted", async () => {
      let posted = 0;
      replyEnded.mockImplementationOnce(() => {
        posted = shown().length;
      });
      generate = async (...args) => ({
        ...(await answer("回答")(...args)),
        shellRuns,
      });
      await onMessage(ask());
      expect(posted).toBe(2);
    });

    test("says nothing of an answer that was made anew while its shell results were posted", async () => {
      const trigger = ask();
      generate = async (...args) => ({
        ...(await answer("最初の回答")(...args)),
        shellRuns,
      });
      send.mockImplementation(async (payload) => {
        if (records.findByTrigger(trigger.id)?.status === "completed") {
          send.mockImplementation(async (next) => addPage(next as never));
          generate = answer("作り直した回答");
          await onPress(press(trigger.id).interaction);
        }
        return addPage(payload as never);
      });
      await onMessage(trigger);
      expect(replyEnded.mock.calls.map(([, said]) => said?.answer)).toEqual(["作り直した回答"]);
      expect(shown()[0]).toContain("作り直した回答");
    });

    test("shows a call that ran without a confirmation, though there is nothing to say", async () => {
      const trigger = await reply();
      generate = async (...args) => ({
        ...(await answer("[SILENT]")(...args)),
        mcp: { usedTools: [{ name: "docs/search", args: {}, result: "1 件" }], dropped: false },
      });
      await goOn(trigger);
      expect(shown()[1]).toContain("docs/search");
      expect(shown()[1]).not.toContain("SILENT");
    });

    test("leaves no page behind when the reply was made anew meanwhile", async () => {
      const trigger = await reply();
      const cancelled = spyOn(chatService, "cancelRequest");
      send.mockClear();
      replyEnded.mockClear();
      generate = async (...args) => {
        generate = answer("作り直した回答");
        await onPress(press(trigger.id).interaction);
        return answer("続きの回答")(...args);
      };
      await goOn(trigger);
      // The cards are those of the new answer by now.
      expect(replyEnded.mock.calls).toEqual([
        [
          trigger.id,
          {
            request: asked(trigger, "質問"),
            answer: "作り直した回答",
            earlier: [],
          },
        ],
      ]);
      expect(cancelled).toHaveBeenCalledWith(trigger.id);
      expect(send).not.toHaveBeenCalled();
      expect(shown()).toHaveLength(1);
      expect(shown()[0]).toContain("作り直した回答");
      expect(pagesOf(trigger)).toHaveLength(1);
    });

    test.each([
      ["says nothing", answer("[SILENT]")],
      ["is stopped", async () => ({ status: "cancelled", history: [], generations: [] })],
      [
        "fails",
        async () => ({ status: "error", error: new Error(), history: [], generations: [] }),
      ],
    ] as [string, Generate][])(
      "leaves the cards of the new answer alone when it %s",
      async (_name, end) => {
        const error = spyOn(logger, "error").mockImplementation(() => {});
        const trigger = await reply();
        generate = async (...args) => {
          generate = answer("作り直した回答");
          await onPress(press(trigger.id).interaction);
          cancel.mockClear();
          replyEnded.mockClear();
          return end(...args);
        };
        await goOn(trigger);
        error.mockRestore();
        expect(trigger.reply).not.toHaveBeenCalled();
        expect(cancel).not.toHaveBeenCalled();
        expect(replyEnded).not.toHaveBeenCalled();
      },
    );

    test("does not start while the reply is made anew, or once the mention is gone", async () => {
      const trigger = await reply();
      const generated = chatService.generateChatResponse as ReturnType<typeof mock>;
      generated.mockClear();
      repository.reopenLatest(trigger.id, records.findByTrigger(trigger.id)?.settledAt ?? null);
      await goOn(trigger);
      expect(generated).not.toHaveBeenCalled();
      const other = await reply();
      generated.mockClear();
      other.mentions.has = mock(() => false) as never;
      await goOn(other);
      await goOn(ask());
      expect(generated).not.toHaveBeenCalled();
    });

    test("a page below a newer reply gets no button", async () => {
      const trigger = await reply();
      await reply("別の回答");
      generate = answer("続きの回答");
      await goOn(trigger);
      expect(shown().map((page) => page.includes("regenerate_response_"))).toEqual([
        false,
        true,
        false,
      ]);
      expect(pagesOf(trigger)).toHaveLength(2);
    });

    test("a failure is told, and leaves neither a page nor a part of the text", async () => {
      const error = spyOn(logger, "error").mockImplementation(() => {});
      try {
        const trigger = await reply();
        generate = async (updater) => {
          updater.beginTurn();
          await updater.stageContent("途中");
          return {
            status: "error",
            error: new AppError("boom", "モデルが応答しません。"),
            history: [],
            generations: [],
          };
        };
        await goOn(trigger);
        expect(JSON.stringify((trigger.reply as ReturnType<typeof mock>).mock.calls)).toContain(
          "モデルが応答しません。",
        );
        // Its second page cannot be sent.
        generate = answer("あ".repeat(5_000));
        send.mockImplementationOnce(async (payload) => addPage(payload as never));
        send.mockImplementationOnce(async () => {
          throw new Error("send failed");
        });
        await goOn(trigger);
        expect(shown()).toHaveLength(1);
        expect(shown()[0]).toContain("最初の回答");
        expect(records.findByTrigger(trigger.id)?.status).toBe("completed");
        expect(replyEnded).toHaveBeenLastCalledWith(trigger.id);
      } finally {
        error.mockRestore();
      }
    });

    test("takes back a page that was sent while the reply was made anew", async () => {
      const trigger = await reply();
      generate = answer("続きの回答");
      send.mockImplementationOnce(async (payload) => {
        generate = answer("作り直した回答");
        await onPress(press(trigger.id).interaction);
        return addPage(payload as never);
      });
      replyEnded.mockClear();
      await goOn(trigger);
      expect(shown()).toHaveLength(1);
      expect(shown()[0]).toContain("作り直した回答");
      expect(pagesOf(trigger)).toHaveLength(1);
      expect(replyEnded).toHaveBeenCalledTimes(1);
    });

    test("runs nothing when the reply is made anew before the model is asked", async () => {
      const trigger = await reply();
      generate = answer("作り直した回答");
      const generated = chatService.generateChatResponse as ReturnType<typeof mock>;
      generated.mockClear();
      let regenerated = false;
      const sendTyping = mock(async () => {
        if (regenerated) return;
        regenerated = true;
        const { settledAt } = records.findByTrigger(trigger.id) ?? { settledAt: null };
        repository.reopenLatest(trigger.id, settledAt);
        repository.finalize(trigger.id, "completed", 1, Date.now());
      });
      Object.assign(channel, { sendTyping });
      await goOn(trigger);
      Reflect.deleteProperty(channel, "sendTyping");
      expect(sendTyping).toHaveBeenCalled();
      expect(generated).not.toHaveBeenCalled();
    });

    test("does not tell what an earlier turn announced when the last one is silent", async () => {
      const trigger = await reply();
      const used = [{ name: "docs/search", args: {}, result: "1 件" }];
      const silentAfter =
        (usedTools: typeof used): Generate =>
        async (updater, ...rest) => {
          updater.beginTurn();
          await updater.stageContent("調べます。");
          await updater.commitTurn("tool_calls");
          expect(shown()).toHaveLength(1);
          return {
            ...(await answer("[SILENT]")(updater, ...rest)),
            mcp: { usedTools, dropped: false },
          };
        };
      generate = silentAfter([]);
      await goOn(trigger);
      expect(shown()).toHaveLength(1);
      generate = silentAfter(used);
      await goOn(trigger);
      expect(shown()[1]).toContain("docs/search");
      expect(shown()[1]).toContain("（伝えることはありません）");
      expect(shown()[1]).not.toContain("調べます");
    });

    test("the pages go when they cannot be recorded, and the asker hears of it", async () => {
      const error = spyOn(logger, "error").mockImplementation(() => {});
      try {
        const trigger = await reply();
        generate = answer("続きの回答");
        spyOn(repository, "appendToCompleted").mockImplementationOnce(() => {
          throw new Error("database is locked");
        });
        await goOn(trigger);
        expect(shown()).toHaveLength(1);
        expect(withButton()).toBe(1);
        expect(trigger.reply).toHaveBeenCalledTimes(1);
      } finally {
        error.mockRestore();
      }
    });

    test("one that is stopped shows nothing and withdraws its cards", async () => {
      const trigger = await reply();
      generate = async (updater) => {
        updater.beginTurn();
        await updater.stageContent("途中");
        return { status: "cancelled", history: [], generations: [] };
      };
      await goOn(trigger);
      expect(shown()).toHaveLength(1);
      expect(cancel).toHaveBeenLastCalledWith(trigger.id, "stopped");
    });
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
    await createRegenerateHandler(records, { isClosing: true }, async () => {})(interaction);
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
        {
          type: ComponentType.Collapsible,
          id: 8,
          items: [
            {
              label: "推論",
              components: [
                { type: ComponentType.TextDisplay, content: "考え" },
                { type: ComponentType.File, file: { url: `${cdn}/reasoning.md?ex=1` }, name: "r" },
              ],
            },
          ],
        },
        { type: ComponentType.File, file: { url: `${cdn}/out.csv?ex=1` }, name: "x", size: 1 },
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
          type: ComponentType.Collapsible,
          id: 8,
          items: [
            {
              label: "推論",
              components: [
                { type: ComponentType.TextDisplay, content: "考え" },
                { type: ComponentType.File, file: { url: "attachment://reasoning.md" }, name: "r" },
              ],
            },
          ],
        },
        { type: ComponentType.File, file: { url: "attachment://out.csv" }, name: "x", size: 1 },
        button("another"),
      ),
    );
  });

  test("returns nothing to write for a page without the button", () => {
    expect(withoutRegenerateButton(container(button("another")))).toBeUndefined();
  });
});

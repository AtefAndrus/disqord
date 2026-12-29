import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  type Attachment,
  ChannelType,
  Collection,
  MessageType,
  PermissionFlagsBits,
} from "discord.js";
import {
  createMessageCreateHandler,
  toRawDiscordMessage,
} from "../../../../src/bot/events/messageCreate";
import { type ITranscriptionClient, OpenRouterClient } from "../../../../src/llm/openrouter";
import type { ChatUserInput, IChatService } from "../../../../src/services/chatService";
import type { IReplyRecordService } from "../../../../src/services/replyRecordService";
import type { GuildSettings } from "../../../../src/types";
import {
  createMockApiKeyService,
  createMockGuildSettings,
  createMockLLMClient,
  createMockMediaModels,
  createMockSettingsService,
} from "../../../helpers/mockFactories";

const originalFetch = globalThis.fetch;
const HEARD = "[音声メッセージ 13 秒の文字起こし]\n明日の予定は";
const VOICE = {
  id: "voice",
  name: "voice-message.ogg",
  url: "https://cdn.discordapp.com/attachments/1/voice-message.ogg",
  contentType: "audio/ogg",
  size: 3,
  duration: 12.4,
  waveform: "AAAA",
};

interface Options {
  settings?: Partial<GuildSettings>;
  content?: string;
  attachments?: (typeof VOICE)[];
  /** Posts without a mention in an auto-reply channel, where this is the gate's answer. */
  gate?: "reply" | "silent";
  /** The same channel without the gate. */
  autoReply?: boolean;
  transcribe?: ITranscriptionClient["transcribe"];
  pending?: boolean;
  /** Shutdown starts while the first recording is being transcribed. */
  closesDuringTranscription?: boolean;
  /** The message is deleted during that time. */
  deletedDuringTranscription?: boolean;
  /** Uses the real client, so that `fetch` receives what it sends. */
  realClient?: boolean;
  channelType?: ChannelType;
  /** What the bot may do in the channel; everything when omitted. */
  permissions?: bigint[];
  closing?: AbortController;
  /** The message arrived while the bot was down and is answered after the start. */
  recovered?: boolean;
}

async function run(options: Options = {}) {
  const order: string[] = [];
  let deleted = false;
  const closing = options.closing ?? new AbortController();
  const transcribe = mock<ITranscriptionClient["transcribe"]>(async (...args) => {
    order.push("transcribe");
    if (options.closesDuringTranscription) closing.abort();
    if (options.deletedDuringTranscription) deleted = true;
    return options.transcribe?.(...args) ?? { text: "明日の予定は", seconds: 12, cost: 0.001 };
  });
  const generate = mock<IChatService["generateChatResponse"]>(
    async (_guild, input, _id, updater) => {
      await updater.stageContent("answer");
      return {
        status: "final",
        text: "answer",
        history: [],
        generations: [],
        finishReason: "stop",
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2, cost: 0.002 },
        audioSeconds: input.transcription?.usage?.seconds,
      };
    },
  );
  const judge = mock(async (_input: { state: Record<string, unknown> }) => {
    order.push("judge");
    return options.gate ?? "reply";
  });
  const deletePendingWithoutPages = mock(async () => true);
  const finalize = mock(async () => true);
  const records = {
    createPending: mock(async () => {
      order.push("pending");
      return options.pending ?? true;
    }),
    deletePendingWithoutPages,
    findByTrigger: () => ({}),
    findLatestReply: () => null,
    strict: { findByTrigger: () => null, findLatestReply: () => null, listPages: () => [] },
    appendPage: mock(async () => ({ recorded: true, finalized: false })),
    removePage: mock(async () => true),
    finalize,
    saveGenerations: mock(async () => true),
  } as unknown as IReplyRecordService;
  const settings = createMockGuildSettings({
    guildId: "guild",
    historyEnabled: false,
    transcriptionEnabled: true,
    ...((options.gate || options.autoReply) && { autoReplyChannels: ["channel"] }),
    ...(options.gate && { replyGateEnabled: true }),
    ...options.settings,
  });
  const shown: string[] = [];
  const page = {
    id: "page",
    edit: mock(async (payload: object) => {
      shown.push(JSON.stringify(payload));
      return page;
    }),
    delete: mock(async () => {}),
  };
  const reply = mock(async (_payload: object) => {});
  const unmentioned = options.gate !== undefined || options.autoReply === true;
  const channel = {
    id: "channel",
    type: options.channelType ?? ChannelType.GuildText,
    isThread: () => options.channelType === ChannelType.PublicThread,
    parentId: "channel",
    permissionsFor: (subject: { id: string }) => ({
      has: (permission: bigint) =>
        subject.id === "123456789" && (options.permissions?.includes(permission) ?? true),
    }),
    send: mock(async () => page),
    sendTyping: mock(async () => {}),
  };
  const message = {
    id: "message",
    type: MessageType.Default,
    author: { bot: false, id: "author" },
    guild: { id: "guild", members: { me: { displayName: "DisQord" } } },
    client: { user: { id: "123456789", username: "DisQord" } },
    mentions: { has: () => !unmentioned },
    content: options.content ?? (unmentioned ? "" : "<@123456789>"),
    attachments: new Collection(
      (options.attachments ?? [VOICE]).map((item) => [item.id, item as unknown as Attachment]),
    ),
    channelId: "channel",
    channel,
    reply,
  };
  await createMessageCreateHandler(
    {
      generateChatResponse: generate,
      cancelRequest: () => false,
      cancelAll: () => {},
      get isClosing() {
        return closing.signal.aborted;
      },
      closingSignal: closing.signal,
    },
    { ...createMockSettingsService(), getGuildSettings: mock(async () => settings) },
    {
      getModelName: async () => "Fixture",
      isMultimodalCapable: async () => true,
      isFreeModel: async () => true,
      isFreeModelWithFreshData: async () => true,
      getModelDetails: async () => null,
    } as never,
    createMockApiKeyService(
      options.realClient
        ? new OpenRouterClient("test-key")
        : Object.assign(createMockLLMClient(), { transcribe }),
    ),
    {
      replyRecordService: records,
      mediaModels: createMockMediaModels(),
      replyGate: { judge, wasSilenced: () => false, wasAnswered: () => false },
      replyDeletion: { isDeleted: () => deleted } as never,
    },
  )(message as never, options.recovered ? () => true : undefined);
  return {
    order,
    transcribe,
    judge,
    deletePendingWithoutPages,
    finalize,
    input: generate.mock.calls[0]?.[1] as ChatUserInput | undefined,
    replied: JSON.stringify(reply.mock.calls),
    shown: shown.join("\n"),
  };
}

beforeEach(() => {
  globalThis.fetch = mock(
    async () =>
      new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "audio/ogg" } }),
  ) as unknown as typeof fetch;
  for (const level of ["debug", "info", "warn", "error"] as const)
    spyOn(console, level).mockImplementation(() => {});
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  mock.restore();
});

describe("audio in a message to the bot", () => {
  test("a voice message without text is answered from its transcript, and the footer counts it", async () => {
    const result = await run();
    expect(result.input?.text).toBe(HEARD);
    expect(result.input?.transcription?.usage).toEqual({ seconds: 12, cost: 0.001 });
    expect(result.shown).toContain("Audio: 12s");
    expect(result.order).toEqual(["pending", "transcribe"]);
  });

  test("the guild's choice of model is used", async () => {
    const { transcribe } = await run({ settings: { transcriptionModel: "demo/stt" } });
    expect(transcribe.mock.calls[0]?.[0].model).toBe("demo/stt");
  });

  test("the transcript follows what was typed", async () => {
    const { input } = await run({ content: "<@123456789> 要約して" });
    expect(input?.text).toBe(`要約して\n${HEARD}`);
  });

  test("a message already being answered is not transcribed again", async () => {
    const { transcribe, input } = await run({ pending: false });
    expect(transcribe).not.toHaveBeenCalled();
    expect(input).toBeUndefined();
  });

  test.each<[string, Partial<GuildSettings>, string]>([
    ["the setting is off", { transcriptionEnabled: false }, "「音声の文字起こし」を有効にすると"],
    ["the guild is free-only", { freeModelsOnly: true }, "無料モデル限定のサーバーでは"],
    [
      "the setting is off in a free-only guild, where turning it on would not help",
      { freeModelsOnly: true, transcriptionEnabled: false },
      "無料モデル限定のサーバーでは",
    ],
  ])("nothing is sent when %s", async (_name, settings, notice) => {
    const { transcribe, input, replied } = await run({ settings });
    expect(transcribe).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(input).toBeUndefined();
    expect(replied).toContain(notice);
  });

  const { ViewChannel, SendMessages, SendMessagesInThreads } = PermissionFlagsBits;
  const { GuildText, PublicThread } = ChannelType;
  test.each<[string, ChannelType, bigint[], number]>([
    ["a channel it can post in", GuildText, [ViewChannel, SendMessages], 1],
    ["a channel it cannot post in", GuildText, [ViewChannel, SendMessagesInThreads], 0],
    ["a channel it cannot see", GuildText, [SendMessages], 0],
    ["a thread it can post in", PublicThread, [ViewChannel, SendMessagesInThreads], 1],
    ["a thread it cannot post in", PublicThread, [ViewChannel, SendMessages], 0],
  ])(
    "in %s, the bot transcribes only what it can answer",
    async (_name, channelType, permissions, times) => {
      for (const gate of [undefined, "reply"] as const) {
        const result = await run({ gate, channelType, permissions });
        expect(result.transcribe).toHaveBeenCalledTimes(times);
        expect(result.order.length > 0).toBe(times > 0);
        expect(result.input !== undefined).toBe(times > 0);
      }
      const ungated = await run({
        autoReply: true,
        channelType,
        permissions,
      });
      expect(ungated.transcribe).toHaveBeenCalledTimes(times);
    },
  );

  test("a missed message in a channel the bot can no longer post in ends as failed", async () => {
    const result = await run({ recovered: true, permissions: [ViewChannel] });
    expect(result.transcribe).not.toHaveBeenCalled();
    expect(result.finalize).toHaveBeenCalledWith("message", "failed", 0);
  });

  test("another attachment that cannot be handled stops the reply before anything is billed", async () => {
    const zip = { ...VOICE, id: "zip", name: "a.zip", contentType: "application/zip" };
    const { transcribe, replied } = await run({ attachments: [VOICE, zip] });
    expect(transcribe).not.toHaveBeenCalled();
    expect(replied).toContain("a.zip");
  });

  test("a failed transcription is explained, and the reply record is dropped", async () => {
    const result = await run({
      transcribe: async () => {
        throw new Error("lost");
      },
    });
    expect(result.input).toBeUndefined();
    expect(result.replied).toContain("voice-message.ogg");
    expect(result.deletePendingWithoutPages).toHaveBeenCalledWith("message");
  });

  test("a missed message whose transcription failed keeps its record and is told nothing", async () => {
    const result = await run({
      recovered: true,
      transcribe: async () => {
        throw new Error("lost");
      },
    });
    expect(result.transcribe).toHaveBeenCalledTimes(1);
    expect(result.finalize).toHaveBeenCalledWith("message", "failed", 0);
    expect(result.deletePendingWithoutPages).not.toHaveBeenCalled();
    expect(result.replied).toBe("[]");
  });
});

test.each([undefined, "reply"] as const)(
  "a shutdown during the first recording sends no other, asks nothing, and posts nothing (gate: %s)",
  async (gate) => {
    const result = await run({
      gate,
      attachments: [VOICE, { ...VOICE, id: "second" }],
      closesDuringTranscription: true,
    });
    expect(result.transcribe).toHaveBeenCalledTimes(1);
    expect(result.judge).not.toHaveBeenCalled();
    expect(result.input).toBeUndefined();
    expect(result.replied).toBe("[]");
  },
);

test.each([
  ["transcribed", undefined],
  [
    "that cannot be transcribed",
    async () => {
      throw new Error("no speech");
    },
  ],
] as const)(
  "a message deleted during a recording %s asks nothing and posts nothing",
  async (_name, transcribe) => {
    const result = await run({ gate: "reply", deletedDuringTranscription: true, transcribe });
    expect(result.transcribe).toHaveBeenCalledTimes(1);
    expect(result.judge).not.toHaveBeenCalled();
    expect(result.input).toBeUndefined();
    expect(result.replied).toBe("[]");
    expect(result.deletePendingWithoutPages).toHaveBeenCalledTimes(1);
  },
);

test("a shutdown aborts the upload in progress", async () => {
  const closing = new AbortController();
  let upload: AbortSignal | null | undefined;
  globalThis.fetch = mock(async (url: string | URL, init?: RequestInit) => {
    if (!String(url).endsWith("/audio/transcriptions"))
      return new Response(new Uint8Array([1]), { headers: { "content-type": "audio/ogg" } });
    upload = init?.signal;
    closing.abort();
    if (!upload?.aborted) return Response.json({ text: "heard" });
    throw upload.reason;
  }) as unknown as typeof fetch;
  const result = await run({ realClient: true, closing });
  expect(upload?.aborted).toBe(true);
  expect(result.input).toBeUndefined();
  expect(result.replied).toBe("[]");
});

describe("audio in an auto-reply channel", () => {
  test("the gate judges the transcript, and an answer does not transcribe it again", async () => {
    const result = await run({ gate: "reply" });
    expect(result.order).toEqual(["pending", "transcribe", "judge"]);
    expect(JSON.stringify(result.judge.mock.calls[0]?.[0].state)).toContain("明日の予定は");
    expect(result.input?.text).toBe(HEARD);
    expect(result.transcribe).toHaveBeenCalledTimes(1);
  });

  test("PDFs over the combined limit stop the transcription, as they stop the reply", async () => {
    const pdf = (id: string) => ({
      ...VOICE,
      id,
      name: `${id}.pdf`,
      contentType: "application/pdf",
      size: 15 * 1024 * 1024,
    });
    const { transcribe, judge } = await run({
      gate: "silent",
      attachments: [VOICE, pdf("a"), pdf("b"), pdf("c")],
    });
    expect(transcribe).not.toHaveBeenCalled();
    expect(judge).toHaveBeenCalledTimes(1);
  });

  test("silence stays silent, also when the transcription failed", async () => {
    const failing = async (): Promise<never> => {
      throw new Error("lost");
    };
    for (const transcribe of [undefined, failing]) {
      const result = await run({ gate: "silent", transcribe });
      expect(result.input).toBeUndefined();
      expect(result.replied).toBe("[]");
    }
    const answered = await run({ gate: "reply", transcribe: failing });
    expect(answered.input).toBeUndefined();
    expect(answered.replied).toContain("voice-message.ogg");
  });

  test("with the setting off, the gate judges the attachment as an unnamed file", async () => {
    const { judge, transcribe } = await run({
      gate: "silent",
      settings: { transcriptionEnabled: false },
    });
    expect(transcribe).not.toHaveBeenCalled();
    expect(JSON.stringify(judge.mock.calls[0]?.[0].state)).toContain("[ファイル");
  });
});

test("the raw message keeps what marks a voice message", () => {
  const raw = toRawDiscordMessage({
    id: "1",
    channelId: "channel",
    channel: { id: "channel" },
    content: "",
    createdAt: new Date(0),
    author: { id: "author", username: "author", bot: false },
    attachments: new Collection([["voice", VOICE as unknown as Attachment]]),
    embeds: [],
    components: [],
    mentions: { users: new Collection() },
    stickers: new Collection(),
    reactions: { cache: new Collection() },
  } as never);
  expect(raw.attachments?.[0]).toMatchObject({ duration_secs: 12.4, waveform: "AAAA" });
});

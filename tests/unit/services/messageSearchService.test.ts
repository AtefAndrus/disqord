import { describe, expect, mock, test } from "bun:test";
import { ChannelType, Collection, type Message, PermissionFlagsBits } from "discord.js";
import type { IReplyRecordRepository } from "../../../src/db/repositories/replyRecord";
import type { MessageSearchArgs } from "../../../src/llm/tools/registry";
import { ConversationWindowService } from "../../../src/services/conversationWindow";
import type {
  DiscordMessageFetchResult,
  DiscordMessageListResult,
  DiscordMessageSearchResult,
  DiscordRestBudget,
  DiscordRestQuery,
  IDiscordMessageReader,
  IGuildMessageSearcher,
  SearchedThread,
} from "../../../src/services/discordMessageReader";
import { MessageSearchService } from "../../../src/services/messageSearchService";
import { REASONING_COMPONENT_ID } from "../../../src/utils/chatContainerBuilder";
import type { RawDiscordMessage } from "../../../src/utils/discordMessageNormalizer";
import { onFakeClock } from "../../helpers/fakeClock";

const NOW = Date.parse("2026-12-20T00:00:00Z");
const DISCORD_EPOCH = 1_420_070_400_000;
const signal = new AbortController().signal;
/** The message ID Discord would give at `minutesAgo` before NOW. */
const idAt = (minutesAgo: number, sequence = 0): string =>
  String((BigInt(NOW - minutesAgo * 60_000 - DISCORD_EPOCH) << 22n) + BigInt(sequence));
const CURRENT_ID = idAt(0);

const hit = (
  channelId: string,
  minutesAgo: number,
  overrides: Partial<RawDiscordMessage> = {},
): RawDiscordMessage => ({
  id: idAt(minutesAgo),
  channel_id: channelId,
  timestamp: new Date(NOW - minutesAgo * 60_000).toISOString(),
  author: { id: "42", username: "alice", global_name: "Alice" },
  content: `text in ${channelId} at ${minutesAgo}`,
  ...overrides,
});

type Reader = "everyone" | "user" | "bot";
interface ChannelFixture {
  id: string;
  name: string;
  type?: ChannelType;
  /** Who can both view the channel and read its history. */
  readers?: Reader[];
  /** Who can connect; only voice channels need it. */
  connect?: Reader[];
  /** Bits missing for everyone although the reader is listed. */
  missing?: bigint;
  /** Denials of a role or member overwrite, which no reader above holds. */
  denied?: bigint;
  archived?: boolean;
  nsfw?: boolean;
  parentId?: string;
}
const ALL: Reader[] = ["everyone", "user", "bot"];
const THREAD_TYPES = [
  ChannelType.PublicThread,
  ChannelType.PrivateThread,
  ChannelType.AnnouncementThread,
];

interface ServerFixture {
  /** The first one is where the bot was called, unless `calledIn` names another. */
  channels: ChannelFixture[];
  calledIn?: string;
  cachedThreads?: ChannelFixture[];
  threadMember?: boolean;
  allowedChannels?: string[] | null;
  history?: RawDiscordMessage[];
  records?: Partial<IReplyRecordRepository>;
  deadlineMs?: number;
  /** Runs while a search request is under way, to change the server mid-search. */
  onSearch?: (request: number) => void | Promise<void>;
}

function buildServer(server: ServerFixture) {
  const user = { id: "user", username: "asker" };
  const bot = { id: "bot" };
  const readerOf = (subject: unknown): Reader =>
    subject === "guild" ? "everyone" : (subject as { id: string }).id === "bot" ? "bot" : "user";
  const toChannel = (fixture: ChannelFixture) => {
    const type = fixture.type ?? ChannelType.GuildText;
    return {
      id: fixture.id,
      name: fixture.name,
      type,
      ...(fixture.nsfw !== undefined && { nsfw: fixture.nsfw }),
      parentId: fixture.parentId ?? null,
      guild: { id: "guild" },
      archived: fixture.archived ?? false,
      permissionOverwrites: {
        cache: new Collection([
          ["role", { deny: { has: (bit: bigint) => ((fixture.denied ?? 0n) & bit) !== 0n } }],
        ]),
      },
      isThread: () => THREAD_TYPES.includes(type),
      isVoiceBased: () => [ChannelType.GuildVoice, ChannelType.GuildStageVoice].includes(type),
      permissionsFor: (subject: unknown) => ({
        has: (bit: bigint): boolean => {
          const reader = readerOf(subject);
          if (bit === PermissionFlagsBits.ManageThreads) return false;
          if (bit === fixture.missing) return false;
          if (bit === PermissionFlagsBits.Connect) {
            return (fixture.connect ?? ALL).includes(reader);
          }
          return (fixture.readers ?? ALL).includes(reader);
        },
      }),
      members: {
        fetch: mock(async () => {
          if (server.threadMember === false) throw { status: 404 };
          return {};
        }),
      },
    };
  };
  const all = new Collection(
    [...server.channels, ...(server.cachedThreads ?? [])].map((fixture) => [
      fixture.id,
      toChannel(fixture),
    ]),
  );
  const channelId = server.calledIn ?? server.channels[0]?.id ?? "";
  const guild = {
    id: "guild",
    members: { fetch: mock(async ({ user: id }: { user: string }) => (id === "bot" ? bot : user)) },
    channels: {
      cache: all,
      fetch: mock(async (id?: string) =>
        id === undefined ? all.filter((channel) => !channel.isThread()) : (all.get(id) ?? null),
      ),
    },
  };
  const trigger = {
    id: CURRENT_ID,
    channelId,
    channel: all.get(channelId),
    author: user,
    client: { user: bot },
    guild,
  } as unknown as Message<true>;
  const remote = new Map<string, RawDiscordMessage>();
  const reader = {
    list: mock(
      async (
        _channel: string,
        _query: unknown,
        budget: DiscordRestBudget,
      ): Promise<DiscordMessageListResult> => {
        budget.consume();
        return { status: "ok", messages: server.history ?? [] };
      },
    ),
    fetch: mock(
      async (
        channel: string,
        id: string,
        budget: DiscordRestBudget,
      ): Promise<DiscordMessageFetchResult> => {
        if (!budget.consume()) return { status: "failed", error: new Error("budget") };
        const message = remote.get(id);
        return message?.channel_id === channel
          ? { status: "found", message }
          : { status: "not-found" };
      },
    ),
  } satisfies IDiscordMessageReader;
  const records = {
    findByTrigger: () => null,
    findByPage: () => null,
    listPages: () => [],
    listGenerations: () => [],
    ...server.records,
  } as unknown as IReplyRecordRepository;
  return { trigger, guild, reader, records, remote, channelId };
}

type SearchReply =
  | DiscordMessageSearchResult
  /** Everything that matches; the fixture serves it by `offset` and `max_id` as Discord does. */
  | { messages: RawDiscordMessage[]; threads?: SearchedThread[] };

async function setup(server: ServerFixture, replies: SearchReply[] = [{ messages: [] }]) {
  const built = buildServer(server);
  const queue = [...replies];
  let matches: SearchReply | undefined;
  const searcher = {
    search: mock(
      async (
        _guildId: string,
        query: DiscordRestQuery,
        budget: DiscordRestBudget,
      ): Promise<DiscordMessageSearchResult> => {
        if (!budget.consume()) return { status: "failed" };
        await server.onSearch?.(searcher.search.mock.calls.length);
        const offset = Number(query.offset);
        if (offset === 0 || !matches || "status" in matches) {
          matches = queue.length > 1 ? queue.shift() : queue[0];
        }
        if (!matches) throw new Error("no reply prepared");
        if ("status" in matches) return matches;
        return {
          status: "ok",
          messages: matches.messages
            .filter(({ id }) => BigInt(id) < BigInt(String(query.max_id)))
            .sort((left, right) => (BigInt(left.id) < BigInt(right.id) ? 1 : -1))
            .slice(offset, offset + 25),
          threads: matches.threads ?? [],
        };
      },
    ),
  } satisfies IGuildMessageSearcher;
  const context = await new ConversationWindowService(
    built.reader,
    built.records,
    () => NOW,
    undefined,
    undefined,
    server.deadlineMs,
  ).build({
    current: {
      ...hit(built.channelId, 0),
      id: CURRENT_ID,
      author: { id: "user", username: "asker" },
      guild_id: "guild",
    },
    guildId: "guild",
    userId: "user",
    botUserId: "bot",
    botUser: { id: "bot" },
    channel: {},
    historyEnabled: true,
    authorize: async () => true,
    reauthorize: async () => "allowed",
  });
  if (!context) throw new Error("no context");
  const service = new MessageSearchService(built.trigger, context, searcher, async () => ({
    allowedChannels: server.allowedChannels ?? null,
    autoReplyChannels: [],
  }));
  return {
    ...built,
    context,
    searcher,
    raw: (args: Partial<MessageSearchArgs> = {}, budgetTokens?: number): Promise<string> =>
      service.search({ content: "text", count: 10, ...args }, signal, budgetTokens),
    async search(args: Partial<MessageSearchArgs> = {}, budgetTokens?: number) {
      return JSON.parse(await this.raw(args, budgetTokens)) as {
        error?: string;
        messages: { ref: string; channel: string; text?: string; author?: string }[];
        has_more: boolean | "unknown";
        stop_reason: string | null;
      };
    },
    /** The first request of the given search. */
    query: (search = 0): DiscordRestQuery => {
      const query = searcher.search.mock.calls
        .map((call) => call[1])
        .filter(({ offset }) => offset === 0)[search];
      if (!query) throw new Error(`no search ${search}`);
      return query;
    },
  };
}

type Fixture = Awaited<ReturnType<typeof setup>>;
const here: ChannelFixture = { id: "here", name: "here" };
const publicThread = (overrides: Partial<SearchedThread> = {}): SearchedThread => ({
  id: "thread",
  type: ChannelType.PublicThread,
  name: "topic",
  parent_id: "general",
  ...overrides,
});

describe("which channels a search covers", () => {
  const excluded: [string, ChannelFixture][] = [
    ["hidden from @everyone", { id: "x", name: "x", readers: ["user", "bot"] }],
    ["hidden from the requester", { id: "x", name: "x", readers: ["everyone", "bot"] }],
    ["hidden from the bot", { id: "x", name: "x", readers: ["everyone", "user"] }],
    [
      "without message history",
      { id: "x", name: "x", missing: PermissionFlagsBits.ReadMessageHistory },
    ],
    ["not viewable", { id: "x", name: "x", missing: PermissionFlagsBits.ViewChannel }],
    [
      "a voice channel @everyone cannot join",
      { id: "x", name: "x", type: ChannelType.GuildVoice, connect: ["user", "bot"] },
    ],
    ["age-restricted", { id: "x", name: "x", nsfw: true }],
    [
      "that an overwrite hides from some",
      { id: "x", name: "x", denied: PermissionFlagsBits.ViewChannel },
    ],
    [
      "whose history an overwrite hides from some",
      { id: "x", name: "x", denied: PermissionFlagsBits.ReadMessageHistory },
    ],
    [
      "a voice channel an overwrite keeps some from joining",
      { id: "x", name: "x", type: ChannelType.GuildVoice, denied: PermissionFlagsBits.Connect },
    ],
    ["a category", { id: "x", name: "x", type: ChannelType.GuildCategory }],
  ];

  test.each(excluded)("a channel %s is neither asked for nor shown", async (_label, channel) => {
    const f = await setup({ channels: [here, channel] }, [
      { messages: [hit("x", 5), hit("here", 6)] },
    ]);
    const result = await f.search();
    expect(f.query().channel_id).toEqual(["here"]);
    expect(f.query().include_nsfw).toBe(false);
    expect(result.messages.map((message) => message.text)).toEqual(["text in here at 6"]);
  });

  test("public channels and the called channel are covered, and each result names its channel", async () => {
    const f = await setup(
      {
        channels: [
          { ...here, readers: ["user", "bot"] },
          { id: "general", name: "general" },
          { id: "voice", name: "lounge", type: ChannelType.GuildVoice },
          { id: "forum", name: "help", type: ChannelType.GuildForum },
        ],
      },
      [{ messages: [hit("general", 5), hit("here", 6), hit("voice", 7)] }],
    );
    const result = await f.search();
    expect(f.query().channel_id).toEqual(["here", "general", "voice", "forum"]);
    expect(result.messages.map((message) => message.channel)).toEqual([
      "general",
      "here",
      "lounge",
    ]);
    expect(result).toMatchObject({ has_more: "unknown", stop_reason: null });
  });

  test("allowed_channels limits the search, through a parent for threads", async () => {
    const f = await setup(
      {
        channels: [here, { id: "general", name: "general" }, { id: "other", name: "other" }],
        allowedChannels: ["here", "general"],
      },
      [
        {
          messages: [hit("other", 4), hit("thread", 5), hit("elsewhere", 6)],
          threads: [publicThread(), publicThread({ id: "elsewhere", parent_id: "other" })],
        },
      ],
    );
    const result = await f.search();
    expect(f.query().channel_id).toEqual(["here", "general"]);
    expect(result.messages.map((message) => message.channel)).toEqual(["topic"]);
  });

  test("a thread allowed by itself is covered while its parent is not", async () => {
    const f = await setup(
      {
        channels: [here, { id: "general", name: "general" }],
        allowedChannels: ["here", "thread"],
      },
      [{ messages: [hit("thread", 5), hit("general", 6)], threads: [publicThread()] }],
    );
    expect((await f.search()).messages.map((message) => message.channel)).toEqual(["topic"]);
  });

  test("age-restricted channels are covered only from an age-restricted channel", async () => {
    const f = await setup(
      {
        channels: [
          { ...here, nsfw: true },
          { id: "x", name: "x", nsfw: true },
        ],
      },
      [{ messages: [hit("x", 5)] }],
    );
    const result = await f.search();
    expect(f.query()).toMatchObject({ channel_id: ["here", "x"], include_nsfw: true });
    expect(result.messages).toHaveLength(1);
  });

  test("an archived thread still in the cache is not selectable by name", async () => {
    const f = await setup({
      channels: [here, { id: "general", name: "general" }],
      cachedThreads: [
        {
          id: "t",
          name: "old",
          type: ChannelType.PublicThread,
          parentId: "general",
          archived: true,
        },
      ],
    });
    expect(await f.search({ channel: "old" })).toEqual({ error: "channel_not_found" } as never);
    await f.search();
    expect(f.query().channel_id).toEqual(["here", "general"]);
  });

  test("active public threads are asked for by ID after the channels", async () => {
    const f = await setup({
      channels: [
        here,
        { id: "general", name: "general" },
        { id: "secret", name: "secret", readers: ["user", "bot"] },
      ],
      cachedThreads: [
        { id: "t1", name: "open", type: ChannelType.PublicThread, parentId: "general" },
        { id: "t2", name: "closed", type: ChannelType.PrivateThread, parentId: "general" },
        { id: "t3", name: "inside", type: ChannelType.PublicThread, parentId: "secret" },
      ],
    });
    await f.search();
    expect(f.query().channel_id).toEqual(["here", "general", "t1"]);
  });

  test.each([
    ["private", [publicThread({ type: ChannelType.PrivateThread })]],
    ["of a hidden parent", [publicThread({ parent_id: "secret" })]],
    ["of an unknown parent", [publicThread({ parent_id: undefined })]],
    ["Discord did not describe", []],
  ])("a hit in a thread %s is dropped", async (_label, threads) => {
    const f = await setup(
      {
        channels: [
          here,
          { id: "general", name: "general" },
          { id: "secret", name: "secret", readers: ["user", "bot"] },
        ],
      },
      [{ messages: [hit("thread", 5)], threads }],
    );
    expect(await f.raw()).toBe('{"messages":[],"has_more":"unknown","stop_reason":null}');
  });

  test("called in a hidden channel, its public threads are covered as the channel is", async () => {
    const f = await setup({
      channels: [{ ...here, readers: ["user", "bot"] }],
      cachedThreads: [
        { id: "t1", name: "open", type: ChannelType.PublicThread, parentId: "here" },
        { id: "t2", name: "closed", type: ChannelType.PrivateThread, parentId: "here" },
      ],
    });
    await f.search();
    expect(f.query().channel_id).toEqual(["here", "t1"]);
  });

  test("called in a private thread, that thread is covered but its hidden parent is not", async () => {
    const f = await setup(
      {
        channels: [{ id: "secret", name: "secret", readers: ["user", "bot"] }],
        cachedThreads: [
          { id: "t", name: "talk", type: ChannelType.PrivateThread, parentId: "secret" },
          { id: "t2", name: "talk2", type: ChannelType.PrivateThread, parentId: "secret" },
        ],
        calledIn: "t",
      },
      [
        {
          messages: [hit("secret", 4), hit("t", 5), hit("t2", 6)],
          threads: [
            publicThread({ id: "t", type: ChannelType.PrivateThread, parent_id: "secret" }),
            publicThread({ id: "t2", type: ChannelType.PrivateThread, parent_id: "secret" }),
          ],
        },
      ],
    );
    const result = await f.search();
    expect(f.query().channel_id).toEqual(["t"]);
    expect(result.messages.map((message) => message.channel)).toEqual(["talk"]);
  });

  test("a requester removed from the called private thread gets nothing", async () => {
    const f = await setup({
      channels: [{ id: "general", name: "general" }],
      cachedThreads: [
        { id: "t", name: "talk", type: ChannelType.PrivateThread, parentId: "general" },
      ],
      calledIn: "t",
      threadMember: false,
    });
    expect(await f.search()).toEqual({ error: "no_permission" } as never);
    expect(f.searcher.search).not.toHaveBeenCalled();
  });

  test("permissions are read again for each search", async () => {
    const f = await setup({ channels: [here] });
    await f.search();
    const requests = f.searcher.search.mock.calls.length;
    f.guild.members.fetch.mockRejectedValue(Object.assign(new Error("gone"), { code: 10007 }));
    expect(await f.search()).toEqual({ error: "no_permission" } as never);
    expect(f.searcher.search).toHaveBeenCalledTimes(requests);
  });
});

describe("hits outside the scope leave no trace in the result", () => {
  const server: ServerFixture = {
    channels: [here, { id: "secret", name: "secret", readers: ["user", "bot"] }],
  };
  const secret = (from: number, count: number): RawDiscordMessage[] =>
    Array.from({ length: count }, (_, i) => hit("secret", from + i));

  test.each([
    ["newer", [...secret(1, 30), hit("here", 40), hit("here", 41)]],
    ["between", [hit("here", 1), ...secret(2, 55), hit("here", 60)]],
    ["older", [hit("here", 1), hit("here", 2), ...secret(3, 70)]],
    ["past the page cap", [hit("here", 1), ...secret(2, 100)]],
    ["the only ones", secret(1, 10)],
  ])("%s", async (_label, messages) => {
    const visible = messages.filter((message) => message.channel_id === "here");
    const [mixed, clean] = [
      await setup(server, [{ messages }]),
      await setup(server, [{ messages: visible }]),
    ];
    // The second round adds the refs, which must not count hidden hits either.
    for (const count of [1, 2, 10]) {
      expect(await mixed.raw({ count })).toBe(await clean.raw({ count }));
    }
  });

  test.each([1, 2, 3])("with %p requests left in the response's budget", async (left) => {
    const visible = [hit("here", 1), hit("here", 2)];
    const results = [];
    for (const messages of [visible, [...visible, ...secret(3, 70)]]) {
      const f = await setup(server, [{ messages }]);
      const budget = f.context.toolRestBudget;
      while (budget && budget.used < budget.limit - left) budget.consume();
      results.push(await f.raw());
    }
    expect(results[1]).toBe(results[0] ?? "");
    expect(JSON.parse(results[0] ?? "").messages).toHaveLength(2);
  });
});

describe("access lost while a search runs", () => {
  const threadServer = (): ServerFixture => ({
    channels: [{ id: "general", name: "general" }],
    cachedThreads: [
      { id: "t", name: "talk", type: ChannelType.PrivateThread, parentId: "general" },
    ],
    calledIn: "t",
  });

  test("a requester removed from the called thread during the index wait gets nothing", async () => {
    const server = threadServer();
    server.onSearch = () => {
      server.threadMember = false;
    };
    const f = await setup(server, [
      { status: "not-ready", retryAfterSeconds: 0.01 },
      { messages: [hit("t", 5)] },
    ]);
    expect(await f.search()).toEqual({ error: "no_permission" } as never);
  });

  test.each([1, 2])("a channel hidden during request %p loses its hits", async (request) => {
    const general: ChannelFixture = { id: "general", name: "general" };
    const f = await setup(
      {
        channels: [here, general],
        onSearch: (count) => {
          if (count === request) general.readers = ["user", "bot"];
        },
      },
      [{ messages: [hit("general", 5), hit("here", 6)] }],
    );
    expect((await f.search()).messages.map((message) => message.channel)).toEqual(["here"]);
  });

  test("a channel hidden while a reply is checked loses its hits", async () => {
    const { server, replyPage, remote } = botReplyServer();
    const f = await setup(server, [{ messages: [replyPage] }]);
    f.reader.fetch.mockImplementation(async (_channel, id) => {
      const general = server.channels[1];
      if (general) general.readers = ["user", "bot"];
      const message = remote.get(id);
      return message ? { status: "found", message } : { status: "not-found" };
    });
    expect((await f.search()).messages).toEqual([]);
    expect(f.reader.fetch).toHaveBeenCalled();
  });

  test("allowed_channels is read again, within a search and between searches", async () => {
    const server: ServerFixture = {
      channels: [here, { id: "general", name: "general" }],
      onSearch: () => {
        server.allowedChannels = ["here"];
      },
    };
    const f = await setup(server, [{ messages: [hit("general", 5)] }]);
    expect((await f.search()).messages).toEqual([]);
    await f.search();
    expect(f.query(0).channel_id).toEqual(["here", "general"]);
    expect(f.query(1).channel_id).toEqual(["here"]);
    server.allowedChannels = ["general"];
    expect(await f.search()).toEqual({ error: "no_permission" } as never);
  });

  test.each([
    [
      "the channels are",
      (f: Fixture, wait: () => Promise<void>) => {
        const list = f.guild.channels.fetch.getMockImplementation();
        if (!list) throw new Error("no channel list");
        f.guild.channels.fetch.mockImplementation(async (id) => {
          await wait();
          return list(id);
        });
      },
    ],
    [
      "the thread membership is",
      (f: Fixture, wait: () => Promise<void>) => {
        f.guild.channels.cache.get("t")?.members.fetch.mockImplementation(async () => {
          await wait();
          return {};
        });
      },
    ],
  ])(
    "allowed_channels changed while %s read for the last time drops the hit",
    async (_label, delay) => {
      const server = threadServer();
      const f = await setup(server, [{ messages: [hit("general", 5)] }]);
      expect((await f.search()).messages).toHaveLength(1);
      const pages = f.searcher.search.mock.calls.length;
      delay(f, async () => {
        // The second search asks for the same pages; the check after the last one is the final check.
        const last = f.searcher.search.mock.calls.length === pages * 2;
        await Bun.sleep(1);
        if (last) server.allowedChannels = ["t"];
      });
      expect(await f.search()).toEqual({ messages: [], has_more: "unknown", stop_reason: null });
      expect(server.allowedChannels).toEqual(["t"]);
    },
  );

  test.each(["user", "bot"] as const)(
    "a called voice channel needs Connect for the %s",
    async (lost) => {
      const f = await setup({
        channels: [
          {
            ...here,
            type: ChannelType.GuildVoice,
            connect: ALL.filter((reader) => reader !== lost),
          },
        ],
      });
      expect(await f.search()).toEqual({ error: "no_permission" } as never);
      expect(f.searcher.search).not.toHaveBeenCalled();
    },
  );
});

function botReplyServer(pagesAt: number[] = [8]) {
  const triggerId = idAt(9);
  const pageIds = pagesAt.map((minutesAgo) => idAt(minutesAgo));
  const record = {
    triggerMsgId: triggerId,
    channelId: "general",
    guildId: "guild",
    status: "completed" as const,
    pageCount: pageIds.length,
    finalizedAt: NOW - 30_000,
    settledAt: NOW - 30_000,
    createdAt: NOW - 30_000,
  };
  const pages = pagesAt.map((minutesAgo, seq) =>
    hit("general", minutesAgo, {
      author: { id: "bot", username: "bot", bot: true },
      content: "",
      components: [
        {
          type: 17,
          components: [
            ...(seq === 0
              ? [{ type: 10, id: REASONING_COMPONENT_ID, content: "private reasoning" }]
              : []),
            { type: 10, content: `the answer ${seq}` },
            { type: 14, divider: false },
            { type: 10, content: "usage footer" },
          ],
        },
      ],
    }),
  );
  const [replyPage] = pages;
  if (!replyPage) throw new Error("no page");
  const server: ServerFixture = {
    channels: [here, { id: "general", name: "general" }],
    records: {
      findByPage: (id) => (pageIds.includes(id) ? record : null),
      findByTrigger: (id) => (id === triggerId ? record : null),
      listPages: () =>
        pageIds.map((pageMsgId, seq) => ({ pageMsgId, triggerMsgId: triggerId, seq })),
    },
  };
  const trigger = hit("general", 9);
  const remote = new Map([trigger, ...pages].map((message) => [message.id, message]));
  return { server, trigger, triggerId, pages, replyPage, remote };
}

describe("the bot's own replies", () => {
  const withRemote = async (
    fixture: ReturnType<typeof botReplyServer>,
    hits: RawDiscordMessage[],
  ) => {
    const f = await setup(fixture.server, [{ messages: hits }]);
    for (const [id, message] of fixture.remote) f.remote.set(id, message);
    return f;
  };

  test("are confirmed in their channel and shown without reasoning or footer", async () => {
    const reply = botReplyServer();
    const f = await withRemote(reply, [reply.replyPage]);
    const text = await f.raw();
    expect(text).toContain("the answer");
    expect(text).not.toContain("private reasoning");
    expect(text).not.toContain("usage footer");
    // The indexed page itself is fetched, not only the question it answered.
    expect(f.reader.fetch.mock.calls.map(([channel, id]) => [channel, id])).toEqual([
      ["general", reply.triggerId],
      ["general", reply.replyPage.id],
    ]);
  });

  test.each(["question", "page"])(
    "are hidden once the %s is deleted, also while both stay indexed",
    async (deleted) => {
      const reply = botReplyServer();
      reply.remote.delete(deleted === "question" ? reply.triggerId : reply.replyPage.id);
      const f = await withRemote(reply, [reply.replyPage, reply.trigger]);
      const result = await f.search();
      // Only a search that worked shows that the reply was left out.
      expect(result).toMatchObject({ has_more: "unknown", stop_reason: null });
      expect(result.error).toBeUndefined();
      expect(JSON.stringify(result)).not.toContain("the answer");
      expect(f.searcher.search.mock.calls.map(([, query]) => query.offset)).toEqual([0, 25]);
    },
  );

  test("a match on a later page keeps its place, so paging skips nothing", async () => {
    const reply = botReplyServer([8, 4]);
    const [first, second] = reply.pages;
    if (!first || !second) throw new Error("missing pages");
    const human = hit("here", 6);
    const f = await withRemote(reply, [second, human, first]);
    const texts: (string | undefined)[] = [];
    let before: string | undefined;
    for (let search = 0; search < 3; search++) {
      const { messages } = await f.search({ count: 1, ...(before && { before }) });
      texts.push(messages[0]?.text);
      before = messages[0]?.ref;
    }
    expect(texts[0]).toContain("the answer 1");
    expect(texts[1]).toBe("text in here at 6");
    // The first page matches as well, and the reply it belongs to was already shown.
    expect(texts[2]).toBeUndefined();
    expect([1, 2].map((search) => f.query(search).max_id)).toEqual([second.id, human.id]);
  });
});

test("a hidden channel's name gets the answer of a name that does not exist", async () => {
  const f = await setup({
    channels: [here, { id: "1234", name: "secret", readers: ["user", "bot"] }],
  });
  const answers = [
    await f.raw({ channel: "secret" }),
    await f.raw({ channel: "<#1234>" }),
    await f.raw({ channel: "no-such-channel" }),
  ];
  expect(new Set(answers)).toEqual(new Set(['{"error":"channel_not_found"}']));
  expect(f.searcher.search).not.toHaveBeenCalled();
});

test.each([
  ["general", ["g1", "g2", "t"]],
  ["#general", ["g1", "g2", "t"]],
  ["<#1>", ["1"]],
  ["topic", ["t"]],
  ["current", ["here"]],
])("channel %s selects %j", async (channel, expected) => {
  const f = await setup({
    channels: [
      here,
      { id: "g1", name: "general" },
      { id: "g2", name: "general" },
      { id: "1", name: "numbered" },
    ],
    cachedThreads: [{ id: "t", name: "topic", type: ChannelType.PublicThread, parentId: "g1" }],
  });
  await f.search({ channel });
  expect(f.query().channel_id).toEqual(expected);
});

describe("filters", () => {
  test("the arguments become the query, and only messages before the question are asked for", async () => {
    const f = await setup({ channels: [here] });
    await f.search({ content: "plan", has: ["image", "link"] });
    expect(f.query()).toEqual({
      limit: 25,
      offset: 0,
      max_id: CURRENT_ID,
      content: "plan",
      has: ["image", "link"],
      channel_id: ["here"],
      include_nsfw: false,
    });
  });

  test("from is inclusive and until exclusive", async () => {
    const f = await setup({ channels: [here] });
    await f.search({ from: "2026-12-19T23:00:00Z", until: "2026-12-20T08:30:00+09:00" });
    expect(f.query()).toMatchObject({
      min_id: String(BigInt(idAt(60)) - 1n),
      max_id: idAt(30),
    });
  });

  test("dates outside Discord's lifetime do not break the query", async () => {
    const f = await setup({ channels: [here] });
    await f.search({ from: "2001-01-01T00:00:00Z", until: "2090-01-01T00:00:00Z" });
    expect(f.query().min_id).toBeUndefined();
    expect(f.query().max_id).toBe(CURRENT_ID);
  });

  test("author accepts the forms the model has seen, and before a ref it was given", async () => {
    const f = await setup({ channels: [here], history: [hit("here", 5)] }, [
      { messages: [hit("here", 9)] },
    ]);
    const shown = (await f.search()).messages[0]?.ref;
    if (!shown) throw new Error("no ref");
    await f.search({ author: "Alice (@alice)", before: shown });
    await f.search({ author: "@asker" });
    await f.search({ author: "assistant" });
    expect(f.query(1)).toMatchObject({ author_id: ["42"], max_id: idAt(9) });
    expect(f.query(2).author_id).toEqual(["user"]);
    expect(f.query(3).author_id).toEqual(["bot"]);
  });

  test("a ref to a message newer than the question does not reach past the question", async () => {
    const f = await setup({ channels: [here] });
    const newer = hit("here", -5);
    const pins = await f.context.readPins?.(
      async () => ({
        items: [{ message: newer, pinnedAt: new Date(NOW).toISOString() }],
        hasMore: false,
      }),
      signal,
    );
    const ref = JSON.parse(pins ?? "").pins[0].ref;
    expect(f.context.toolContext.resolveMessageRef(ref)).toBe(newer.id);
    await f.search({ before: ref });
    expect(f.query().max_id).toBe(CURRENT_ID);
  });

  test("an unknown author or ref is refused without a request", async () => {
    const f = await setup({ channels: [here] });
    expect(await f.search({ author: "bob" })).toEqual({ error: "author_not_shown" } as never);
    expect(await f.search({ before: "m999" })).toEqual({
      error: "message_ref_not_shown",
    } as never);
    expect(f.searcher.search).not.toHaveBeenCalled();
  });
});

describe("limits", () => {
  test("a fifth search in one response is refused, also when they run at once", async () => {
    const f = await setup({ channels: [here] });
    const results = await Promise.all(Array.from({ length: 5 }, () => f.search()));
    expect(results.map((result) => result.error)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      "limit_reached",
    ]);
    expect(f.searcher.search).toHaveBeenCalledTimes(4); // An empty first page ends each search.
  });

  test("an index that becomes ready is searched after one wait", async () => {
    const f = await setup({ channels: [here] }, [
      { status: "not-ready", retryAfterSeconds: 0.01 },
      { messages: [hit("here", 5)] },
    ]);
    expect((await f.search()).messages).toHaveLength(1);
    expect(f.searcher.search.mock.calls.map(([, query]) => query.offset)).toEqual([0, 0, 25]);
  });

  test.each([
    ["a second 202", 0.01, 2],
    ["a wait longer than the search may take", 60, 1],
  ])("%s ends the search", async (_label, retryAfterSeconds, requests) => {
    const f = await setup({ channels: [here] }, [{ status: "not-ready", retryAfterSeconds }]);
    expect(await f.search()).toEqual({ error: "index_not_ready" } as never);
    expect(f.searcher.search).toHaveBeenCalledTimes(requests);
  });

  const answerInTurn = (f: Fixture, answers: DiscordMessageSearchResult[]): void => {
    for (const answer of answers) {
      f.searcher.search.mockImplementationOnce(async (_guildId, _query, budget) => {
        budget.consume();
        return answer;
      });
    }
  };
  const page = (...messages: RawDiscordMessage[]): DiscordMessageSearchResult => ({
    status: "ok",
    messages,
    threads: [],
  });
  const notReady: DiscordMessageSearchResult = { status: "not-ready", retryAfterSeconds: 0.01 };
  const offsets = (f: Fixture): unknown[] =>
    f.searcher.search.mock.calls.map(([, query]) => query.offset);

  test("an index that is not ready for a later page is asked once more", async () => {
    const f = await setup({ channels: [here] });
    answerInTurn(f, [page(hit("here", 5)), notReady, page(hit("here", 6)), page()]);
    const result = await f.search();
    expect(result.messages.map((message) => message.text)).toEqual([
      "text in here at 5",
      "text in here at 6",
    ]);
    expect(offsets(f)).toEqual([0, 25, 25, 50]);
  });

  test("one search waits for the index once, whichever pages were not ready", async () => {
    const f = await setup({ channels: [here] });
    answerInTurn(f, [notReady, page(hit("here", 5)), notReady]);
    const result = await f.search();
    expect(result.messages).toHaveLength(1);
    expect(result).toMatchObject({ has_more: "unknown", stop_reason: null });
    expect(offsets(f)).toEqual([0, 0, 25]);
  });

  test("a later page is not asked again without a request left", async () => {
    const f = await setup({ channels: [here] });
    const budget = f.context.toolRestBudget;
    while (budget && budget.used < budget.limit - 2) budget.consume();
    answerInTurn(f, [page(hit("here", 5)), notReady]);
    expect((await f.search()).messages).toHaveLength(1);
    expect(offsets(f)).toEqual([0, 25]);
  });

  test("a first permission check that leaves no time to search is reported as the deadline", async () => {
    // The check ends between the page deadline (300 ms) and the overall one.
    const f = await setup({ channels: [here], deadlineMs: 400 }, [{ messages: [hit("here", 5)] }]);
    f.guild.members.fetch.mockImplementationOnce(async () => {
      await Bun.sleep(340);
      return { id: "user" };
    });
    expect(await onFakeClock(() => f.search())).toEqual({
      messages: [],
      has_more: true,
      stop_reason: "fetch_deadline",
    });
    expect(f.searcher.search).not.toHaveBeenCalled();
  });

  test("a wait past the deadline stops there and asks nothing more", async () => {
    const f = await setup({ channels: [here], deadlineMs: 30 }, [
      { status: "not-ready", retryAfterSeconds: 0.06 },
    ]);
    await onFakeClock(async () => {
      expect(await f.search()).toEqual({
        messages: [],
        has_more: true,
        stop_reason: "fetch_deadline",
      });
      await Bun.sleep(80);
    });
    expect(f.searcher.search).toHaveBeenCalledTimes(1);
  });

  const never = new Promise<never>(() => {});
  test.each([
    ["the members", (f: Fixture) => f.guild.members.fetch.mockReturnValue(never)],
    ["the channels", (f: Fixture) => f.guild.channels.fetch.mockReturnValue(never)],
    ["the search", (f: Fixture) => f.searcher.search.mockReturnValue(never)],
  ])("a pending read of %s is not waited for past the deadline", async (_label, stall) => {
    const f = await setup({ channels: [here], deadlineMs: 30 }, [{ messages: [hit("here", 5)] }]);
    stall(f);
    await onFakeClock(async () => {
      const started = Date.now();
      expect(await f.search()).toEqual({
        messages: [],
        has_more: true,
        stop_reason: "fetch_deadline",
      });
      expect(Date.now() - started).toBeLessThanOrEqual(30);
    });
  });

  test("a pending reply check is not waited for, and starts no further request afterwards", async () => {
    const { server, replyPage } = botReplyServer();
    const f = await setup({ ...server, deadlineMs: 30 }, [{ messages: [replyPage] }]);
    let settle: (result: DiscordMessageFetchResult) => void = () => {};
    f.reader.fetch.mockReturnValue(
      new Promise((resolve) => {
        settle = resolve;
      }),
    );
    expect((await onFakeClock(() => f.search())).stop_reason).toBe("fetch_deadline");
    settle({ status: "found", message: hit("general", 9) });
    await Bun.sleep(5);
    expect(f.reader.fetch).toHaveBeenCalledTimes(1);
  });

  test("scope loading that settles after the deadline starts no further request", async () => {
    const f = await setup({
      channels: [{ id: "general", name: "general" }],
      cachedThreads: [
        { id: "t", name: "talk", type: ChannelType.PublicThread, parentId: "general" },
      ],
      calledIn: "t",
      deadlineMs: 30,
    });
    let settle: () => void = () => {};
    f.guild.members.fetch.mockReturnValue(
      new Promise((resolve) => {
        settle = () => resolve({ id: "user" });
      }),
    );
    await onFakeClock(() => f.search());
    settle();
    await Bun.sleep(5);
    expect(f.guild.channels.fetch.mock.calls).toEqual([[]]);
    expect(f.searcher.search).not.toHaveBeenCalled();
  });

  test("hits already found are returned when a later page takes too long", async () => {
    const f = await setup(
      {
        channels: [here],
        deadlineMs: 80,
        onSearch: (request) => (request > 1 ? Bun.sleep(200) : undefined),
      },
      [{ messages: [hit("here", 5)] }],
    );
    const result = await onFakeClock(() => f.search());
    expect(result.messages).toHaveLength(1);
    expect(result).toMatchObject({ has_more: "unknown", stop_reason: null });
  });

  test("pages without a usable hit are read past, up to three", async () => {
    const webhook = (minutesAgo: number): RawDiscordMessage =>
      hit("here", minutesAgo, { webhook_id: "hook" });
    const f = await setup({ channels: [here] }, [
      { messages: [...Array.from({ length: 80 }, (_, i) => webhook(i + 1)), hit("here", 90)] },
    ]);
    const result = await f.search();
    expect(f.searcher.search.mock.calls.map(([, query]) => query.offset)).toEqual([0, 25, 50]);
    // The hit past the third page exists, so the result must not read as the end.
    expect(result).toEqual({ messages: [], has_more: "unknown", stop_reason: null });
  });

  test("more eligible hits than asked for are reported, and before continues from the last", async () => {
    const hits = [5, 6, 7].map((minutesAgo) => hit("here", minutesAgo));
    const f = await setup({ channels: [here] }, [{ messages: hits }]);
    const first = await f.search({ count: 2 });
    expect(first.messages.map((message) => message.text)).toEqual([
      "text in here at 5",
      "text in here at 6",
    ]);
    expect(first.has_more).toBe(true);
    await f.search({ before: first.messages[1]?.ref });
    expect(f.query(1).max_id).toBe(idAt(6));
  });

  test("a small budget cuts the result instead of overflowing it", async () => {
    const f = await setup({ channels: [here] }, [
      { messages: [hit("here", 5, { content: "長い発言".repeat(2000) }), hit("here", 6)] },
    ]);
    const result = await f.search({}, 300);
    expect(result.messages).toHaveLength(1);
    expect(result).toMatchObject({ has_more: true, stop_reason: "result_budget_exhausted" });
  });

  test("a used up request budget is reported as such", async () => {
    const f = await setup({ channels: [here] });
    const budget = f.context.toolRestBudget;
    while (budget?.consume());
    expect(await f.search()).toEqual({ error: "rest_budget_exhausted" } as never);
  });

  test.each([
    ["forbidden", "no_permission"],
    ["failed", "search_failed"],
  ] as const)("a %s search answers %s", async (status, error) => {
    const f = await setup({ channels: [here] }, [{ status }]);
    expect(await f.search()).toEqual({ error } as never);
  });
});

describe("what a hit shows", () => {
  test("other bots, webhooks and system messages are left out", async () => {
    const f = await setup({ channels: [here] }, [
      {
        messages: [
          hit("here", 5, { author: { id: "b", username: "b", bot: true } }),
          hit("here", 6, { webhook_id: "hook" }),
          hit("here", 7, { type: 7 }),
          hit("here", 8),
        ],
      },
    ]);
    expect((await f.search()).messages.map((message) => message.text)).toEqual([
      "text in here at 8",
    ]);
  });

  test("a message already shown comes back as its ref only", async () => {
    const f = await setup({ channels: [here] }, [{ messages: [hit("here", 5)] }]);
    const [first] = (await f.search()).messages;
    expect((await f.search()).messages).toEqual([{ ref: first?.ref ?? "", channel: "here" }]);
  });

  test.each([
    ["some", [72, 73], ["text in here at 75", "text in here at 74"]],
    ["all", [72, 73, 74, 75], []],
  ])(
    "read_earlier_messages goes on past %s of its messages that a search showed",
    async (_label, found, rest) => {
      const history = [70, 71, 72, 73, 74, 75].map((minutesAgo) => hit("here", minutesAgo));
      const f = await setup({ channels: [here], history }, [
        { messages: found.map((minutesAgo) => hit("here", minutesAgo)) },
      ]);
      const readEarlier = async () => {
        const result = await f.context.toolContext.readEarlierMessages(2, signal, 10_000);
        return JSON.parse(typeof result === "string" ? result : JSON.stringify(result)) as {
          messages: { text: string }[];
          has_more: boolean;
        };
      };
      expect(await readEarlier()).toMatchObject({
        messages: [{ text: "text in here at 71" }, { text: "text in here at 70" }],
        has_more: true,
      });
      expect((await f.search()).messages).toHaveLength(found.length);
      const next = await readEarlier();
      expect(next.messages.map((message) => message.text)).toEqual(rest);
      expect(next.has_more).toBe(false);
    },
  );

  test("a link to a hit points at the hit's own channel", async () => {
    const f = await setup({ channels: [here, { id: "general", name: "general" }] }, [
      { messages: [hit("general", 5)] },
    ]);
    const ref = (await f.search()).messages[0]?.ref ?? "";
    expect(f.context.toolContext.describeMessageRef(ref)).toMatchObject({
      channelId: "general",
      messageId: idAt(5),
    });
  });

  test("an attachment in another channel is refused without marking the message deleted", async () => {
    const attachment = {
      id: "a",
      filename: "a.png",
      size: 10,
      content_type: "image/png",
      url: "https://cdn.discordapp.com/a.png",
    };
    const f = await setup({ channels: [here, { id: "general", name: "general" }] }, [
      { messages: [hit("general", 5, { attachments: [attachment] } as never)] },
    ]);
    const ref = (await f.search()).messages[0]?.ref ?? "";
    expect(await f.context.toolContext.viewAttachment(ref, 1, "model", signal)).toBe(
      '{"error":"attachment_in_other_channel"}',
    );
    expect(f.reader.fetch).not.toHaveBeenCalled();
    expect((await f.search()).messages).toHaveLength(1);
  });
});

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import {
  ChannelType,
  type Client,
  Collection,
  Events,
  MessageType,
  PermissionFlagsBits,
  PermissionsBitField,
  SnowflakeUtil,
} from "discord.js";
import { BotStateRepository } from "../../../src/db/repositories/botState";
import {
  type CreateReplyRecordInput,
  ReplyRecordRepository,
} from "../../../src/db/repositories/replyRecord";
import { applyMigrations } from "../../../src/db/schema";
import {
  ANSWER_LIMIT_MS,
  AUTO_REPLY_PERIOD_MS,
  HEARTBEAT_ACK_LIMIT_MS,
  MAX_RECOVERED_PER_GUILD,
  MENTION_PERIOD_MS,
  MissedMessageRecovery,
  RECEIPT_MARGIN_MS,
  STARTUP_DELAY_MS,
} from "../../../src/services/missedMessageRecovery";
import type { GuildSettings } from "../../../src/types";
import { createStopButton } from "../../../src/utils/buttonBuilder";
import { createMockGuildSettings } from "../../helpers/mockFactories";

const BOT = "100";
const BOT_ROLE = "200";
const NOW = Date.UTC(2026, 11, 22, 3, 0, 0);
const MINUTE = 60_000;

interface FakeMessage {
  id: string;
  channelId: string;
  author: { id: string; bot: boolean };
  webhookId: string | null;
  type: MessageType;
  mentions: string[];
  reactions: { cache: Collection<string, { me: boolean }> };
  reference: { messageId: string } | null;
  components: unknown[];
}

function idAt(timestamp: number): string {
  return SnowflakeUtil.generate({
    timestamp,
    increment: 0n,
    processId: 0n,
    workerId: 0n,
  }).toString();
}

function mention(at: number, author: string, overrides: Partial<FakeMessage> = {}): FakeMessage {
  return {
    id: idAt(at),
    channelId: "general",
    author: { id: author, bot: false },
    webhookId: null,
    type: MessageType.Default,
    mentions: [BOT],
    reactions: { cache: new Collection() },
    reference: null,
    components: [],
    ...overrides,
  };
}

/** Messages of the general channel that nobody has to answer, one a second back from `latest`. */
const chatter = (count: number, latest: number): FakeMessage[] =>
  Array.from({ length: count }, (_, index) =>
    mention(latest - index * 1000, "chatter", { mentions: [] }),
  );

const oldestFirst = (left: FakeMessage, right: FakeMessage): number =>
  Number(BigInt(left.id) - BigInt(right.id));

/** As discord.js does: true for the bot, for a role it holds, and for @everyone unless that is ignored. */
const hasIn =
  ({ mentions }: FakeMessage) =>
  (id: string, { ignoreEveryone = false }: { ignoreEveryone?: boolean } = {}): boolean =>
    mentions.includes(id) ||
    (id === BOT && mentions.includes(BOT_ROLE)) ||
    (!ignoreEveryone && mentions.includes("everyone"));

class FakeDiscord {
  readonly guilds = new Map<string, { messages: FakeMessage[]; threads: Map<string, string> }>();
  /** Channels whose history was read for missed messages, one entry per page. */
  readonly historyReads: string[] = [];
  /** Channels read once more from a chosen message on, to see whether it was answered. */
  readonly checks: string[] = [];
  readonly memberReads: string[] = [];
  /** Channels whose reads fail, by the page from which they do. */
  readonly brokenFrom = new Map<string, number>();
  /** `lastMessageId` where it is not the newest message of the channel. */
  readonly lastMessageIds = new Map<string, string | null>();
  readonly unavailable = new Set<string>();
  readonly shardOf = new Map<string, number>();
  readonly voiceChannels = new Set<string>();
  /** Private threads by ID, with the users who are in them. */
  readonly privateThreads = new Map<string, string[]>();
  /** Users with ManageThreads, who read private threads without being in them. */
  readonly moderators = new Set<string>();
  /** Permissions taken away, by `<channel>:<user>`. Those of a thread are its parent's. */
  readonly denied = new Map<string, bigint>();
  /** The same, for changes that reached Discord only: the cache gets them when the channel is fetched. */
  readonly unseen = new Map<string, bigint>();
  /** The same, for a role the user lost: the cache gets it when the member is fetched. */
  readonly unseenRoleLoss = new Map<string, bigint>();
  readonly lockedThreads = new Set<string>();
  /** Channels fetched from Discord rather than taken from the cache. */
  readonly channelReads: string[] = [];
  threadMemberReads = 0;
  onHistoryRead: () => void = () => {};
  onCheck: () => void = () => {};
  onMemberRead: () => void = () => {};

  add(guildId: string, messages: FakeMessage[], threads: Record<string, string> = {}): void {
    this.guilds.set(guildId, { messages, threads: new Map(Object.entries(threads)) });
  }

  private channel(guildId: string, id: string): unknown {
    const guild = this.guilds.get(guildId);
    const inChannel = (): FakeMessage[] =>
      (guild?.messages ?? []).filter((item) => item.channelId === id).sort(oldestFirst);
    const parentId = guild?.threads.get(id);
    return {
      id,
      parentId: parentId ?? null,
      isThread: () => parentId !== undefined,
      isTextBased: () => true,
      isDMBased: () => false,
      isVoiceBased: () => this.voiceChannels.has(id),
      type: this.privateThreads.has(id) ? ChannelType.PrivateThread : ChannelType.GuildText,
      permissionsFor: (member: { id: string }) =>
        new PermissionsBitField([
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.ReadMessageHistory,
          PermissionFlagsBits.Connect,
          parentId ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages,
          ...(this.moderators.has(member.id) ? [PermissionFlagsBits.ManageThreads] : []),
        ]).remove(this.denied.get(`${parentId ?? id}:${member.id}`) ?? 0n),
      locked: this.lockedThreads.has(id),
      joined: this.privateThreads.get(id)?.includes(BOT) === true,
      members: {
        fetch: async ({ member }: { member: string }) => {
          this.threadMemberReads++;
          if (!this.privateThreads.get(id)?.includes(member))
            throw Object.assign(new Error("Unknown Member"), { status: 404 });
        },
      },
      lastMessageId: this.lastMessageIds.has(id)
        ? this.lastMessageIds.get(id)
        : (inChannel().at(-1)?.id ?? null),
      messages: {
        fetch: async (query: { after?: string; before?: string; limit?: number }) => {
          const { after, before, limit = 50 } = query;
          let page: FakeMessage[];
          if (before !== undefined) {
            this.historyReads.push(id);
            this.onHistoryRead();
            const pageNumber = this.historyReads.filter((channelId) => channelId === id).length;
            if (pageNumber >= (this.brokenFrom.get(id) ?? Number.POSITIVE_INFINITY))
              throw new Error("history failed");
            page = inChannel()
              .filter((item) => BigInt(item.id) < BigInt(before))
              .slice(-limit);
          } else {
            this.checks.push(id);
            this.onCheck();
            page =
              after === undefined
                ? inChannel().slice(-limit)
                : inChannel()
                    .filter((item) => BigInt(item.id) > BigInt(after))
                    .slice(0, limit);
          }
          return new Collection(
            page.reverse().map((item) => [item.id, { ...item, mentions: { has: hasIn(item) } }]),
          );
        },
      },
    };
  }

  private guild(id: string): unknown {
    const { messages, threads } = this.guilds.get(id) ?? { messages: [], threads: new Map() };
    const channelIds = new Set([...messages.map((item) => item.channelId), ...threads.keys()]);
    return {
      id,
      shardId: this.shardOf.get(id) ?? 0,
      available: !this.unavailable.has(id),
      members: {
        me: { id: BOT },
        fetch: async ({ user, force = false }: { user: string; force?: boolean }) => {
          this.memberReads.push(user);
          if (force)
            for (const [key, permission] of this.unseenRoleLoss)
              if (key.endsWith(`:${user}`)) this.denied.set(key, permission);
          this.onMemberRead();
          return { id: user };
        },
      },
      channels: {
        cache: new Map(
          [...channelIds].map((channelId) => [channelId, this.channel(id, channelId)]),
        ),
      },
    };
  }

  client(): Client {
    return Object.assign(new EventEmitter(), {
      user: { id: BOT },
      ws: { shards: new Collection([[0, { id: 0, lastPingTimestamp: NOW }]]) },
      guilds: { cache: new Map([...this.guilds.keys()].map((id) => [id, this.guild(id)])) },
      channels: {
        fetch: async (channelId: string, { force = false }: { force?: boolean } = {}) => {
          if (force) {
            this.channelReads.push(channelId);
            for (const [key, permission] of this.unseen)
              if (key.startsWith(`${channelId}:`)) this.denied.set(key, permission);
          }
          for (const [id, guild] of this.guilds)
            if (guild.messages.some((item) => item.channelId === channelId))
              return this.channel(id, channelId);
          return null;
        },
      },
    }) as unknown as Client;
  }
}

type Claim = (input: CreateReplyRecordInput) => boolean;
type Handler = (id: string, claim: Claim) => Promise<void> | void;

describe("MissedMessageRecovery", () => {
  let database: Database;
  let records: ReplyRecordRepository;
  let botState: BotStateRepository;
  let discord: FakeDiscord;
  let settings: Partial<GuildSettings>;
  let settingsError: string | undefined;
  let connected: boolean;
  let clock: number;
  let closing: boolean;
  let sleeps: number[];
  let warnings: string[];
  let spies: Array<{ mockRestore: () => void }>;

  beforeEach(() => {
    database = new Database(":memory:");
    applyMigrations(database);
    records = new ReplyRecordRepository(database);
    botState = new BotStateRepository(database);
    discord = new FakeDiscord();
    settings = {};
    settingsError = undefined;
    connected = true;
    clock = NOW;
    closing = false;
    sleeps = [];
    warnings = [];
    const keep = (line: string): void => {
      warnings.push(line);
    };
    spies = [
      spyOn(console, "info").mockImplementation(() => {}),
      spyOn(console, "warn").mockImplementation(keep),
      spyOn(console, "error").mockImplementation(keep),
    ];
  });

  afterEach(() => {
    for (const spy of spies) spy.mockRestore();
    database.close();
  });

  const claimed = (id: string, claim: Claim): boolean =>
    claim({ triggerMsgId: id, channelId: "general", guildId: "g1" });

  /** Claims the record and completes it, as the message handler does for an answer. */
  const answer =
    (answered: string[]): Handler =>
    (id, claim) => {
      if (!claimed(id, claim)) return;
      answered.push(id);
      records.finalize(id, "completed", 1);
    };

  function start(handler: Handler): { client: Client; recovery: MissedMessageRecovery } {
    const client = discord.client();
    const recovery = new MissedMessageRecovery(
      client,
      {
        getGuildSettings: async (guildId) => {
          if (guildId === settingsError) throw new Error("locked");
          return createMockGuildSettings({ guildId, ...settings });
        },
      },
      records,
      botState,
      () => connected,
      async (item, claim) => handler(item.id, claim),
      () => closing,
      undefined,
      () => clock,
      async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    );
    return { client, recovery };
  }

  async function settle(): Promise<void> {
    for (let turn = 0; turn < 20; turn++) await Bun.sleep(0);
  }

  async function ready(client: Client, shardId = 0): Promise<void> {
    client.emit(Events.Raw, { t: "READY" }, shardId);
    client.emit(Events.ShardReady, shardId, undefined);
    await settle();
  }

  async function run(): Promise<string[]> {
    const answered: string[] = [];
    await ready(start(answer(answered)).client);
    return answered;
  }

  describe("when it runs", () => {
    test("waits after the first READY and not after a new session", async () => {
      const first = mention(NOW - MINUTE, "alice");
      const messages = [first];
      discord.add("g1", messages);
      const answered: string[] = [];
      const { client } = start(answer(answered));
      await ready(client);
      expect(sleeps).toEqual([STARTUP_DELAY_MS]);
      expect(answered).toEqual([first.id]);

      const second = mention(clock + MINUTE, "bob");
      messages.push(second);
      clock += 2 * MINUTE;
      await ready(client);
      expect(sleeps).toHaveLength(1);
      expect(answered).toEqual([first.id, second.id]);
    });

    test("ignores RESUMED and a shardReady that no READY preceded", async () => {
      discord.add("g1", [mention(NOW - MINUTE, "alice")]);
      const { client } = start(() => {});
      client.emit(Events.Raw, { t: "RESUMED" }, 0);
      client.emit(Events.ShardReady, 0, new Set(["g1"]));
      await settle();
      expect(discord.historyReads).toEqual([]);
    });

    test("a late shardReady of the session does not handle a refused message again", async () => {
      const refused = mention(NOW - MINUTE, "alice");
      discord.add("g1", [refused]);
      const handled: string[] = [];
      const { client } = start((id) => {
        handled.push(id);
      });
      await ready(client);
      client.emit(Events.ShardReady, 0, undefined);
      await settle();
      expect(handled).toEqual([refused.id]);
    });

    test("reads only the guilds of the shard, and skips unavailable ones", async () => {
      discord.add("g1", [mention(NOW - MINUTE, "alice")]);
      discord.add("g2", [mention(NOW - MINUTE, "alice", { channelId: "g2-general" })]);
      discord.unavailable.add("g1");
      const { client } = start(() => {});
      await ready(client, 1);
      expect(discord.historyReads).toEqual([]);
      await ready(client);
      expect(discord.historyReads).toEqual(["g2-general"]);
    });
  });

  describe("which messages it answers", () => {
    test("takes mentions of the bot or its roles from the last hour up to READY, oldest first", async () => {
      const early = mention(NOW - 59 * MINUTE, "alice");
      const byRole = mention(NOW - 5 * MINUTE, "bob", { mentions: [BOT_ROLE] });
      const both = mention(NOW - 4 * MINUTE, "carol", { mentions: [BOT, BOT_ROLE] });
      discord.add("g1", [
        both,
        byRole,
        early,
        mention(NOW - 61 * MINUTE, "dave"),
        mention(NOW + 1000, "erin"),
        mention(NOW - 2 * MINUTE, "frank", { mentions: ["someone"] }),
        mention(NOW - MINUTE, "grace", { mentions: ["everyone"] }),
      ]);
      expect(await run()).toEqual([early.id, byRole.id, both.id]);
      expect(MENTION_PERIOD_MS).toBe(60 * MINUTE);
    });

    test("a message sent after READY does not push out the missed one", async () => {
      settings = { autoReplyChannels: ["auto"] };
      botState.writeLastReceivedAt(NOW - 5 * MINUTE);
      const missed = mention(NOW - MINUTE, "alice", { channelId: "auto" });
      discord.add("g1", [missed, mention(NOW + 1000, "alice", { channelId: "auto" })]);
      expect(await run()).toEqual([missed.id]);
    });

    test("ignores bots, webhooks, and system messages", async () => {
      discord.add("g1", [
        mention(NOW - 3 * MINUTE, "other-bot", { author: { id: "other-bot", bot: true } }),
        mention(NOW - 2 * MINUTE, "hook", { webhookId: "1" }),
        mention(NOW - MINUTE, "pinner", { type: MessageType.ChannelPinnedMessage }),
      ]);
      expect(await run()).toEqual([]);
    });

    test("answers a mention written as a reply to another message", async () => {
      const reply = mention(NOW - MINUTE, "alice", {
        type: MessageType.Reply,
        reference: { messageId: idAt(NOW - 2 * MINUTE) },
      });
      discord.add("g1", [reply]);
      expect(await run()).toEqual([reply.id]);
    });

    test("answers only the last message of an author, also when it is on another page", async () => {
      const last = mention(NOW - MINUTE, "alice");
      discord.add("g1", [
        mention(NOW - 10 * MINUTE, "alice"),
        ...chatter(150, NOW - 2 * MINUTE),
        last,
      ]);
      expect(await run()).toEqual([last.id]);
      expect(discord.historyReads).toEqual(["general", "general"]);
    });

    test("an author who wrote again is answered in the order of the last message", async () => {
      const between = mention(NOW - 3 * MINUTE, "bob");
      const last = mention(NOW - 2 * MINUTE, "alice");
      discord.add("g1", [mention(NOW - 4 * MINUTE, "alice"), between, last]);
      expect(await run()).toEqual([between.id, last.id]);
    });

    test("answers only the last message of an author in a channel", async () => {
      const last = mention(NOW - MINUTE, "alice");
      const elsewhere = mention(NOW - 3 * MINUTE, "alice", { channelId: "random" });
      discord.add("g1", [mention(NOW - 2 * MINUTE, "alice"), last, elsewhere]);
      expect(await run()).toEqual([elsewhere.id, last.id]);
    });

    test("answers nothing of an author whose last message was answered", async () => {
      const last = mention(NOW - MINUTE, "alice");
      discord.add("g1", [mention(NOW - 2 * MINUTE, "alice"), last]);
      records.createPending({ triggerMsgId: last.id, channelId: "general", guildId: "g1" });
      records.finalize(last.id, "completed", 1);
      expect(await run()).toEqual([]);
    });

    test("skips a message that Discord shows as answered without a record", async () => {
      const reacted = mention(NOW - 5 * MINUTE, "alice", {
        reactions: { cache: new Collection([["👍", { me: true }]]) },
      });
      const refused = mention(NOW - 4 * MINUTE, "bob");
      const unfinished = mention(NOW - 3 * MINUTE, "carol");
      const othersReacted = mention(NOW - 2 * MINUTE, "dave", {
        reactions: { cache: new Collection([["👍", { me: false }]]) },
      });
      const author = { id: BOT, bot: true };
      const stopButton = createStopButton(unfinished.id).toJSON();
      discord.add("g1", [
        reacted,
        refused,
        unfinished,
        othersReacted,
        mention(NOW - 90_000, BOT, { author, reference: { messageId: refused.id } }),
        // Sent by the previous process after this one's READY, so the period must not bound it.
        mention(NOW + 2000, BOT, {
          author,
          components: [{ toJSON: () => ({ components: [{ accessory: stopButton }] }) }],
        }),
      ]);
      expect(await run()).toEqual([othersReacted.id]);
    });

    test("finds the answer of the previous process behind sixty other messages", async () => {
      const answered = mention(NOW - 5 * MINUTE, "alice");
      discord.add("g1", [
        answered,
        ...chatter(60, NOW - 2 * MINUTE),
        mention(NOW - MINUTE, BOT, {
          author: { id: BOT, bot: true },
          mentions: [],
          reference: { messageId: answered.id },
        }),
      ]);
      expect(await run()).toEqual([]);
      expect(discord.checks).toEqual(["general"]);
    });

    test("a reply by someone else does not count as the answer", async () => {
      const missed = mention(NOW - 2 * MINUTE, "alice");
      discord.add("g1", [
        missed,
        mention(NOW - MINUTE, "bob", {
          type: MessageType.Reply,
          mentions: [],
          reference: { messageId: missed.id },
        }),
      ]);
      expect(await run()).toEqual([missed.id]);
    });

    test("answers at most the limit in a guild and logs the rest", async () => {
      const messages = Array.from({ length: MAX_RECOVERED_PER_GUILD + 2 }, (_, index) =>
        mention(NOW - (10 - index) * MINUTE, `user-${index}`),
      );
      const other = mention(NOW - MINUTE, "alice", { channelId: "g2-general" });
      discord.add("g1", messages);
      discord.add("g2", [other]);
      expect(MAX_RECOVERED_PER_GUILD).toBe(5);
      expect(await run()).toEqual([...messages.slice(0, 5), other].map(({ id }) => id));
      expect(warnings.join("\n")).toContain('"count":2');
    });

    test("messages answered before do not use up the limit", async () => {
      const messages = Array.from({ length: MAX_RECOVERED_PER_GUILD + 1 }, (_, index) =>
        mention(NOW - (10 - index) * MINUTE, `user-${index}`),
      );
      discord.add("g1", messages);
      for (const { id } of messages.slice(0, MAX_RECOVERED_PER_GUILD)) {
        records.createPending({ triggerMsgId: id, channelId: "general", guildId: "g1" });
        records.finalize(id, "completed", 1);
      }
      expect(await run()).toEqual(messages.slice(MAX_RECOVERED_PER_GUILD).map(({ id }) => id));
    });

    test("messages the handler refuses do not use up the limit", async () => {
      const messages = Array.from({ length: MAX_RECOVERED_PER_GUILD + 1 }, (_, index) =>
        mention(NOW - (10 - index) * MINUTE, `user-${index}`),
      );
      discord.add("g1", messages);
      const answered: string[] = [];
      const { client } = start((id, claim) =>
        id === messages[0]?.id ? undefined : answer(answered)(id, claim),
      );
      await ready(client);
      expect(answered).toEqual(messages.slice(1).map(({ id }) => id));
    });
  });

  describe("which history it reads", () => {
    const channelIds = (count: number): string[] =>
      Array.from({ length: count }, (_, index) => `channel-${index}`);

    test("only the channels and threads posted in within the hour, the latest first", async () => {
      settings = { allowedChannels: ["general", "random", "quiet", "empty", "deleted"] };
      discord.add(
        "g1",
        [
          mention(NOW - 3 * MINUTE, "alice"),
          mention(NOW - 2 * MINUTE, "bob", { channelId: "thread" }),
          mention(NOW - 4 * MINUTE, "carol", { channelId: "random" }),
          mention(NOW - 61 * MINUTE, "dave", { channelId: "quiet" }),
          mention(NOW - MINUTE, "erin", { channelId: "empty" }),
          mention(NOW - 5 * MINUTE, "frank", { channelId: "deleted" }),
          mention(NOW - MINUTE, "grace", { channelId: "not-allowed" }),
        ],
        { thread: "general" },
      );
      discord.lastMessageIds.set("empty", null);
      // The newest post of this channel is gone, and `lastMessageId` still names it.
      discord.lastMessageIds.set("deleted", idAt(NOW - 30_000));
      expect(await run()).toHaveLength(4);
      expect(discord.historyReads).toEqual(["deleted", "thread", "general", "random"]);
    });

    test("goes back page by page to the start of the hour, and no further", async () => {
      const early = mention(NOW - 59 * MINUTE, "alice");
      discord.add("g1", [early, ...chatter(150, NOW - MINUTE), ...chatter(300, NOW - 61 * MINUTE)]);
      expect(await run()).toEqual([early.id]);
      expect(discord.historyReads).toEqual(["general", "general"]);
      expect(warnings).toEqual([]);
    });

    test("a busy channel stops at its own limit, with the last message of each author known", async () => {
      const answeredLast = mention(NOW - MINUTE, "alice");
      const recent = mention(NOW - 2 * MINUTE, "bob");
      const elsewhere = mention(NOW - 50 * MINUTE, "carol", { channelId: "random" });
      discord.add("g1", [
        answeredLast,
        recent,
        ...chatter(900, NOW - 3 * MINUTE),
        mention(NOW - 40 * MINUTE, "alice"),
        mention(NOW - 39 * MINUTE, "dave"),
        elsewhere,
      ]);
      records.createPending({ triggerMsgId: answeredLast.id, channelId: "general", guildId: "g1" });
      records.finalize(answeredLast.id, "completed", 1);
      expect(await run()).toEqual([elsewhere.id, recent.id]);
      expect(discord.historyReads.filter((id) => id === "general")).toHaveLength(8);
      expect(warnings.join("\n")).toContain("page limit of a channel");
    });

    test.each([
      [25, []],
      [26, ['"unfinishedChannels":1']],
    ])("a guild with %i active channels", async (count, logged) => {
      const mentions = channelIds(count).map((channelId, index) =>
        mention(NOW - (index + 1) * 1000, `user-${index}`, {
          channelId,
          mentions: index === 0 || index >= 24 ? [BOT] : [],
        }),
      );
      discord.add("g1", mentions);
      expect(await run()).toEqual([mentions[24]?.id, mentions[0]?.id] as string[]);
      expect(discord.historyReads).toEqual(channelIds(25));
      expect(warnings).toHaveLength(logged.length);
      for (const text of logged) expect(warnings[0]).toContain(text);
    });

    test("a guild that uses up its pages still gets five answers in private threads", async () => {
      const threads = channelIds(26);
      const missed = threads.map((channelId, index) =>
        mention(NOW - (index + 1) * 1000, `user-${index}`, { channelId }),
      );
      threads.forEach((id, index) => {
        discord.privateThreads.set(id, [BOT, `user-${index}`]);
      });
      discord.add("g1", missed, Object.fromEntries(threads.map((id) => [id, "parent"])));
      expect(await run()).toEqual(
        missed
          .slice(20, 25)
          .reverse()
          .map(({ id }) => id),
      );
      const { historyReads, checks, memberReads, channelReads, threadMemberReads } = discord;
      expect(
        [historyReads, checks, memberReads, channelReads].flat().length + threadMemberReads,
      ).toBe(50);
    });

    test("messages that end without a record stop at the requests of the guild", async () => {
      settings = { autoReplyChannels: ["auto"] };
      botState.writeLastReceivedAt(NOW - 5 * MINUTE);
      const other = mention(NOW - MINUTE, "alice", { channelId: "g2-general" });
      discord.add(
        "g1",
        Array.from({ length: 100 }, (_, index) =>
          mention(NOW - (index + 1) * 1000, `user-${index}`, { channelId: "auto", mentions: [] }),
        ),
      );
      discord.add("g2", [other]);
      const handled: string[] = [];
      const { client } = start((id) => {
        handled.push(id);
      });
      await ready(client);
      // Two pages to find them, then three requests each: history, author, and channel.
      expect(handled).toHaveLength(16 + 1);
      expect(handled.at(-1)).toBe(other.id);
      expect(discord.checks.filter((id) => id === "auto")).toHaveLength(16);
      expect(discord.memberReads).toHaveLength(16 + 1);
      expect(warnings.join("\n")).toContain('"count":84,"limit":"requests"');
    });

    test("a channel that fails keeps the pages it gave, and the others are still read", async () => {
      const read = mention(NOW - MINUTE, "alice");
      const elsewhere = mention(NOW - 50 * MINUTE, "bob", { channelId: "random" });
      discord.add("g1", [read, ...chatter(150, NOW - 2 * MINUTE), elsewhere]);
      discord.brokenFrom.set("general", 2);
      expect(await run()).toEqual([elsewhere.id, read.id]);
      expect(warnings.join("\n")).toContain("Failed to read a channel");
    });
  });

  describe("who can read the channel", () => {
    const { ViewChannel, ReadMessageHistory, Connect } = PermissionFlagsBits;

    test.each([
      ["ViewChannel", ViewChannel],
      ["ReadMessageHistory", ReadMessageHistory],
      ["Connect of a voice channel", Connect],
    ])("a message is not answered once its author lost %s", async (_name, permission) => {
      const other = mention(NOW - MINUTE, "bob");
      discord.voiceChannels.add("general");
      discord.denied.set("general:alice", permission);
      discord.add("g1", [mention(NOW - 2 * MINUTE, "alice"), other]);
      expect(await run()).toEqual([other.id]);
    });

    test("in a private thread, only the messages of its members are answered", async () => {
      const inside = mention(NOW - MINUTE, "bob", { channelId: "thread" });
      discord.privateThreads.set("thread", ["bob", BOT]);
      discord.add("g1", [mention(NOW - 2 * MINUTE, "alice", { channelId: "thread" }), inside], {
        thread: "general",
      });
      expect(await run()).toEqual([inside.id]);
    });

    test.each([
      ["ViewChannel", ViewChannel],
      ["ReadMessageHistory", ReadMessageHistory],
      ["Connect of a voice channel", Connect],
    ])("no history is requested where the bot lacks %s", async (_name, permission) => {
      settings = { autoReplyChannels: ["auto"] };
      botState.writeLastReceivedAt(NOW - 3 * MINUTE);
      for (const channelId of ["auto", "general"]) {
        discord.voiceChannels.add(channelId);
        discord.denied.set(`${channelId}:${BOT}`, permission);
      }
      discord.add("g1", [
        mention(NOW - 2 * MINUTE, "alice", { channelId: "auto", mentions: [] }),
        mention(NOW - MINUTE, "alice"),
      ]);
      expect(await run()).toEqual([]);
      expect(discord.historyReads).toEqual([]);
    });

    test.each([
      ["is not in", [], false],
      ["moderates", [], true],
      ["is in", [BOT], false],
    ])("a private thread that the bot %s", async (_name, botInThread, moderator) => {
      settings = { autoReplyChannels: ["auto"] };
      botState.writeLastReceivedAt(NOW - 3 * MINUTE);
      const mentioned = mention(NOW - 2 * MINUTE, "alice", { channelId: "asked" });
      const posted = mention(NOW - MINUTE, "alice", { channelId: "posted", mentions: [] });
      for (const thread of ["asked", "posted"])
        discord.privateThreads.set(thread, ["alice", ...botInThread]);
      if (moderator) discord.moderators.add(BOT);
      discord.add("g1", [mentioned, posted], { asked: "general", posted: "auto" });
      const readable = moderator || botInThread.length > 0;
      expect(await run()).toEqual(readable ? [mentioned.id, posted.id] : []);
      expect(discord.historyReads.length > 0).toBe(readable);
    });

    const { SendMessages, SendMessagesInThreads, ManageThreads } = PermissionFlagsBits;

    test.each([
      ["a channel", "general", undefined, SendMessages],
      ["a thread", "thread", "general", SendMessagesInThreads],
    ])("%s the bot cannot post in is not read", async (_name, channelId, parent, permission) => {
      discord.denied.set(`general:${BOT}`, permission);
      discord.add(
        "g1",
        [mention(NOW - MINUTE, "alice", { channelId })],
        parent ? { [channelId]: parent } : {},
      );
      expect(await run()).toEqual([]);
      expect(discord.historyReads).toEqual([]);
    });

    test("a thread does not need the permission to post in its parent", async () => {
      const missed = mention(NOW - MINUTE, "alice", { channelId: "thread" });
      discord.denied.set(`general:${BOT}`, SendMessages);
      discord.add("g1", [missed], { thread: "general" });
      expect(await run()).toEqual([missed.id]);
    });

    test.each([
      ["without", false],
      ["with", true],
    ])("a locked thread %s ManageThreads", async (_name, moderator) => {
      const missed = mention(NOW - MINUTE, "alice", { channelId: "thread" });
      discord.lockedThreads.add("thread");
      if (moderator) discord.moderators.add(BOT);
      else discord.denied.set(`general:${BOT}`, ManageThreads);
      discord.add("g1", [missed], { thread: "general" });
      expect(await run()).toEqual(moderator ? [missed.id] : []);
    });

    test.each([
      ["the author can no longer read", "general", "alice", ViewChannel],
      ["the bot can no longer post in", "general", BOT, SendMessages],
      ["the author can no longer read as a thread", "thread", "alice", ViewChannel],
    ])("a channel that %s, unknown to the cache", async (_name, channelId, user, permission) => {
      const other = mention(NOW - MINUTE, "bob", { channelId: "random" });
      discord.add("g1", [mention(NOW - 2 * MINUTE, "alice", { channelId }), other], {
        thread: "general",
      });
      discord.unseen.set(`general:${user}`, permission);
      expect(await run()).toEqual([other.id]);
      expect(discord.historyReads).toContain(channelId);
    });

    test("a message is not answered once its author lost the role to read it, unknown to the cache", async () => {
      const other = mention(NOW - MINUTE, "bob");
      discord.add("g1", [mention(NOW - 2 * MINUTE, "alice"), other]);
      discord.unseenRoleLoss.set("general:alice", ViewChannel);
      expect(await run()).toEqual([other.id]);
    });

    test("a text channel does not need Connect", async () => {
      const missed = mention(NOW - MINUTE, "alice");
      discord.denied.set("general:alice", Connect);
      discord.denied.set(`general:${BOT}`, Connect);
      discord.add("g1", [missed]);
      expect(await run()).toEqual([missed.id]);
    });
  });

  describe("shards waiting for each other", () => {
    async function twoShards(replyMs: number): Promise<{ ids: string[]; answered: string[] }> {
      settings = { autoReplyChannels: ["auto"] };
      botState.writeLastReceivedAt(NOW - 9 * MINUTE);
      const first = mention(NOW - MINUTE, "alice");
      const old = mention(NOW - 59 * MINUTE, "bob", { channelId: "g2-general" });
      const auto = mention(NOW - 9 * MINUTE, "carol", { channelId: "auto", mentions: [] });
      discord.add("g1", [first]);
      discord.add("g2", [old, auto]);
      discord.shardOf.set("g2", 1);
      const answered: string[] = [];
      const reply = Promise.withResolvers<void>();
      const { client } = start(async (id, claim) => {
        if (id === first.id) await reply.promise;
        await answer(answered)(id, claim);
      });
      for (const shardId of [0, 1]) client.emit(Events.Raw, { t: "READY" }, shardId);
      client.emit(Events.ShardReady, 0, undefined);
      await settle();
      client.emit(Events.ShardReady, 1, undefined);
      await settle();
      expect(discord.historyReads).toEqual(["general"]);
      clock += replyMs;
      reply.resolve();
      await settle();
      return { ids: [first.id, old.id, auto.id], answered };
    }

    test("a slow reply on one does not shorten the period of the next", async () => {
      const { ids, answered } = await twoShards(30 * MINUTE);
      expect(answered).toEqual(ids);
    });

    test("nothing more is read or answered an hour after READY", async () => {
      const { ids, answered } = await twoShards(ANSWER_LIMIT_MS);
      expect(answered).toEqual(ids.slice(0, 1));
      expect(discord.historyReads).toEqual(["general"]);
      expect(warnings.join("\n")).toContain("ran out of time");
    });

    test("the time limit also ends a guild that has messages left", async () => {
      const first = mention(NOW - 2 * MINUTE, "alice");
      discord.add("g1", [first, mention(NOW - MINUTE, "bob")]);
      const answered: string[] = [];
      const { client } = start((id, claim) => {
        clock += ANSWER_LIMIT_MS;
        return answer(answered)(id, claim);
      });
      await ready(client);
      expect(answered).toEqual([first.id]);
      expect(warnings.join("\n")).toContain('"limit":"time"');
    });
  });

  describe("auto-reply channels", () => {
    const post = (at: number, author: string, channelId = "auto"): FakeMessage =>
      mention(at, author, { channelId, mentions: [] });

    beforeEach(() => {
      settings = { autoReplyChannels: ["auto"] };
    });

    test("are read with their threads from the last receipt less the margin", async () => {
      botState.writeLastReceivedAt(NOW - 3 * MINUTE);
      const start = NOW - 5 * MINUTE;
      const inside = post(start + 1000, "alice");
      const inThread = post(NOW - MINUTE, "bob", "thread");
      discord.add(
        "g1",
        [post(start - 1000, "carol"), inside, inThread, post(NOW - 2 * MINUTE, "dave", "general")],
        { thread: "auto" },
      );
      expect(await run()).toEqual([inside.id, inThread.id]);
    });

    test("are never read further back than ten minutes", async () => {
      botState.writeLastReceivedAt(NOW - 60 * MINUTE);
      const recent = post(NOW - 9 * MINUTE, "alice");
      discord.add("g1", [recent, post(NOW - 11 * MINUTE, "bob")]);
      expect(AUTO_REPLY_PERIOD_MS).toBe(10 * MINUTE);
      expect(await run()).toEqual([recent.id]);
    });

    test("count only mentions when no earlier process stored a receipt time", async () => {
      const mentioned = mention(NOW - 2 * MINUTE, "bob", { channelId: "auto" });
      discord.add("g1", [post(NOW - MINUTE, "alice"), mentioned]);
      expect(await run()).toEqual([mentioned.id]);
    });

    test("are read once for mentions of the hour and posts of the last minutes", async () => {
      botState.writeLastReceivedAt(NOW - 30 * MINUTE);
      const mentioned = mention(NOW - 50 * MINUTE, "alice", { channelId: "auto" });
      const recent = post(NOW - 5 * MINUTE, "carol");
      discord.add("g1", [mentioned, post(NOW - 40 * MINUTE, "bob"), recent]);
      expect(await run()).toEqual([mentioned.id, recent.id]);
      expect(discord.historyReads).toEqual(["auto"]);
    });

    test("are not read outside the allowed channels", async () => {
      settings = { autoReplyChannels: ["auto"], allowedChannels: ["general"] };
      botState.writeLastReceivedAt(NOW - 3 * MINUTE);
      discord.add("g1", [mention(NOW - MINUTE, "alice", { channelId: "auto" })]);
      expect(await run()).toEqual([]);
      expect(discord.historyReads).toEqual([]);
    });

    test("a write between READY and the guilds' arrival does not move the start", async () => {
      botState.writeLastReceivedAt(NOW - 5 * MINUTE);
      const missed = post(NOW - 4 * MINUTE, "alice");
      discord.add("g1", [missed]);
      const answered: string[] = [];
      const { client, recovery } = start(answer(answered));
      client.emit(Events.Raw, { t: "READY" }, 0);
      recovery.recordReceipt();
      expect(botState.readLastReceivedAt()).toBe(NOW);
      client.emit(Events.ShardReady, 0, undefined);
      await settle();
      expect(answered).toEqual([missed.id]);
    });
  });

  describe("the receipt time", () => {
    test("is written only while the connection and its heartbeat are alive", () => {
      const { recovery } = start(() => {});
      connected = false;
      recovery.recordReceipt();
      expect(botState.readLastReceivedAt()).toBeNull();
      connected = true;
      recovery.recordReceipt();
      expect(botState.readLastReceivedAt()).toBe(NOW);
      clock = NOW + HEARTBEAT_ACK_LIMIT_MS + 1;
      recovery.recordReceipt();
      expect(botState.readLastReceivedAt()).toBe(NOW);
      expect(RECEIPT_MARGIN_MS).toBeGreaterThan(HEARTBEAT_ACK_LIMIT_MS);
    });

    test("is not written while the heartbeat of one of the shards is dead", () => {
      const { client, recovery } = start(() => {});
      const silent = { id: 1, lastPingTimestamp: NOW - HEARTBEAT_ACK_LIMIT_MS - 1 };
      (client.ws.shards as unknown as Map<number, unknown>).set(1, silent);
      recovery.recordReceipt();
      expect(botState.readLastReceivedAt()).toBeNull();
    });

    test("a failed write does not throw", () => {
      const { recovery } = start(() => {});
      const write = spyOn(botState, "writeLastReceivedAt").mockImplementation(() => {
        throw new Error("disk full");
      });
      expect(() => recovery.recordReceipt()).not.toThrow();
      write.mockRestore();
    });
  });

  describe("running away", () => {
    /** Each start fails what the one before left pending, bills the claimed message, and dies. */
    async function restartFiveTimes(): Promise<string[]> {
      const billed: string[] = [];
      for (let restart = 0; restart < 5; restart++) {
        records.markPendingFailed();
        const { client } = start((id, claim) => {
          if (claimed(id, claim)) billed.push(id);
        });
        await ready(client);
      }
      return billed;
    }

    test("a message that kills the process is billed once, however often it restarts", async () => {
      const poison = mention(NOW - MINUTE, "alice");
      discord.add("g1", [poison]);
      expect(await restartFiveTimes()).toEqual([poison.id]);
    });

    test("a message the normal path died on is taken once more, and only once", async () => {
      const died = mention(NOW - MINUTE, "alice");
      discord.add("g1", [died]);
      records.createPending({ triggerMsgId: died.id, channelId: "general", guildId: "g1" });
      expect(await restartFiveTimes()).toEqual([died.id]);
    });

    test("a failure stops neither the next message nor the next guild", async () => {
      const bad = mention(NOW - 3 * MINUTE, "alice");
      const good = mention(NOW - 2 * MINUTE, "bob");
      const other = mention(NOW - MINUTE, "carol", { channelId: "g4-general" });
      discord.add("g1", [bad, good]);
      discord.add("g2", [mention(NOW - MINUTE, "dave", { channelId: "g2-general" })]);
      discord.add("g3", [mention(NOW - MINUTE, "erin", { channelId: "g3-general" })]);
      discord.add("g4", [other]);
      discord.brokenFrom.set("g2-general", 1);
      settingsError = "g3";
      const answered: string[] = [];
      const { client } = start((id, claim) => {
        if (id === bad.id) throw new Error("boom");
        return answer(answered)(id, claim);
      });
      await ready(client);
      expect(answered).toEqual([good.id, other.id]);
    });

    test("shutdown during the wait starts nothing", async () => {
      discord.add("g1", [mention(NOW - MINUTE, "alice")]);
      closing = true;
      expect(await run()).toEqual([]);
      expect(discord.historyReads).toEqual([]);
    });

    test("shutdown during an answer starts neither the next message nor the next guild", async () => {
      const first = mention(NOW - 3 * MINUTE, "alice");
      discord.add("g1", [first, mention(NOW - 2 * MINUTE, "bob")]);
      discord.add("g2", [mention(NOW - MINUTE, "carol", { channelId: "g2-general" })]);
      const answered: string[] = [];
      const { client } = start((id, claim) => {
        closing = true;
        return answer(answered)(id, claim);
      });
      await ready(client);
      expect(answered).toEqual([first.id]);
      expect(discord.historyReads).toEqual(["general"]);
      expect(discord.checks).toEqual(["general"]);
    });

    test("shutdown while the history is read starts neither its next page nor another channel", async () => {
      discord.add("g1", [
        ...chatter(150, NOW - MINUTE),
        mention(NOW - 2 * MINUTE, "alice", { channelId: "random" }),
      ]);
      discord.onHistoryRead = () => {
        closing = true;
      };
      expect(await run()).toEqual([]);
      expect(discord.historyReads).toEqual(["general"]);
      expect(discord.checks).toEqual([]);
    });

    test("shutdown while a message is being checked leaves it for the next start", async () => {
      const missed = mention(NOW - MINUTE, "alice");
      discord.add("g1", [missed]);
      const answered: string[] = [];
      const { client } = start(answer(answered));
      discord.onCheck = () => {
        closing = true;
      };
      await ready(client);
      expect(answered).toEqual([]);
      expect(discord.memberReads).toEqual([]);
      expect(records.isRecoverable(missed.id)).toBe(true);
    });

    test.each(["check", "member"])(
      "a message whose %s ends after the time limit is not answered",
      async (late) => {
        const missed = mention(NOW - MINUTE, "alice");
        discord.add("g1", [missed]);
        const expire = (): void => {
          clock += ANSWER_LIMIT_MS;
        };
        if (late === "check") discord.onCheck = expire;
        else discord.onMemberRead = expire;
        expect(await run()).toEqual([]);
        expect(discord.memberReads).toEqual(late === "check" ? [] : ["alice"]);
        expect(records.isRecoverable(missed.id)).toBe(true);
        expect(warnings.join("\n")).toContain("ran out of time");
      },
    );

    test("shutdown while the author is being read leaves the message for the next start", async () => {
      const missed = mention(NOW - MINUTE, "alice");
      discord.add("g1", [missed]);
      discord.onMemberRead = () => {
        closing = true;
      };
      expect(await run()).toEqual([]);
      expect(records.isRecoverable(missed.id)).toBe(true);
    });
  });
});

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import {
  type APIMessageTopLevelComponent,
  type ButtonInteraction,
  ChannelType,
  Collection,
  DiscordAPIError,
  type Message,
  MessageType,
  PermissionsBitField,
  RESTJSONErrorCodes,
} from "discord.js";
import fc from "fast-check";
import { createMessageCreateHandler } from "../../../../src/bot/events/messageCreate";
import { createRegenerateHandler } from "../../../../src/bot/events/regenerateButton";
import { ReplyDeletion } from "../../../../src/bot/replyDeletion";
import { ReplyRecordRepository } from "../../../../src/db/repositories/replyRecord";
import { ReplyResultRepository } from "../../../../src/db/repositories/replyResult";
import { applyMigrations } from "../../../../src/db/schema";
import type { GeneratedReply, IChatService } from "../../../../src/services/chatService";
import type { IModelService } from "../../../../src/services/modelService";
import { ReplyRecordService } from "../../../../src/services/replyRecordService";
import { REGENERATE_BUTTON_PREFIX, stopButtonCustomId } from "../../../../src/utils/buttonBuilder";
import {
  createMockApiKeyService,
  createMockGuildSettings,
  createMockSettingsService,
} from "../../../helpers/mockFactories";

// Runs the real message handler, regenerate handler, reply records, and reply deletion against a
// fake Discord channel. fast-check's scheduler decides when each request to Discord takes effect and
// answers, when each generation ends, and when a person acts, so a new reply, a stop, a press of the
// regenerate button, and a deletion meet the writes of a reply at every point between two awaits.

const CHANNEL = "10";
const ASKER = "20";
const BOT = "30";

/** What a person does. A target counts from the newest message, and a press without a button does nothing. */
type Action =
  | { kind: "ask" }
  | { kind: "press" | "stop" | "delete"; target: number }
  /** Lets some of what is under way go on before the actions after it. */
  | { kind: "pause" };
interface Generation {
  fails: boolean;
  /** The answer takes two pages. */
  long: boolean;
}
interface Plan {
  /** The actions of a round interleave with each other. The next round begins when all has settled. */
  rounds: Action[][];
  /** Used in turn, one per generation. */
  generations: Generation[];
}

const plans: fc.Arbitrary<Plan> = fc.record({
  rounds: fc.array(
    fc.array(
      fc.oneof(
        { weight: 2, arbitrary: fc.constant<Action>({ kind: "ask" }) },
        { weight: 3, arbitrary: fc.constant<Action>({ kind: "pause" }) },
        {
          weight: 5,
          arbitrary: fc.record({
            kind: fc.constantFrom(
              "press" as const,
              "press" as const,
              "stop" as const,
              "delete" as const,
            ),
            target: fc.constantFrom(0, 0, 1),
          }),
        },
      ),
      { minLength: 1, maxLength: 6 },
    ),
    { minLength: 1, maxLength: 3 },
  ),
  generations: fc.array(
    fc.record({ fails: fc.constantFrom(false, false, true), long: fc.boolean() }),
    { minLength: 1, maxLength: 4 },
  ),
});

const unknownMessage = (): DiscordAPIError =>
  new DiscordAPIError(
    { code: RESTJSONErrorCodes.UnknownMessage, message: "Unknown" },
    RESTJSONErrorCodes.UnknownMessage,
    404,
    "GET",
    "https://test",
    { body: undefined, files: undefined },
  );

const migrated = ((): Uint8Array => {
  const database = new Database(":memory:");
  applyMigrations(database);
  return database.serialize();
})();

interface Payload {
  components: (APIMessageTopLevelComponent | { toJSON(): APIMessageTopLevelComponent })[];
}

async function run(s: fc.Scheduler, { rounds, generations }: Plan): Promise<void> {
  const database = Database.deserialize(migrated);
  const repository = new ReplyRecordRepository(database);
  const records = new ReplyRecordService(repository);
  const results = new ReplyResultRepository(database);
  /** What Discord shows of the bot's pages. */
  const pages = new Map<string, string>();
  const triggers = new Map<string, Message>();
  const deleted = new Set<string>();
  let nextId = 1000;
  const routes = new Map<string, Promise<void>>();

  /** A request takes effect in Discord at one point in time and is answered at a later one. */
  const request = async <T>(label: string, effect: () => T): Promise<T> => {
    // discord.js sends the requests of one route in a channel one after another.
    const [route] = label.split(" ");
    const earlier = routes.get(route);
    const { promise, resolve: next } = Promise.withResolvers<void>();
    routes.set(route, promise);
    await earlier;
    await s.schedule(Promise.resolve(), `${label} arrives`);
    let outcome: () => T;
    try {
      const value = effect();
      outcome = () => value;
    } catch (error) {
      outcome = () => {
        throw error;
      };
    }
    await s.schedule(Promise.resolve(), `${label} is answered`);
    next();
    return outcome();
  };
  const show = (id: string, { components }: Payload): void => {
    pages.set(id, JSON.stringify(components.map((one) => ("toJSON" in one ? one.toJSON() : one))));
  };
  const snapshot = (id: string): Message =>
    ({
      ...page(id),
      components: (JSON.parse(pages.get(id) ?? "[]") as APIMessageTopLevelComponent[]).map(
        (component) => ({ toJSON: () => component }),
      ),
    }) as unknown as Message;
  const remove = (id: string): void => {
    if (!pages.delete(id)) throw unknownMessage();
  };
  const page = (id: string): Message =>
    ({
      id,
      edit: (payload: Payload) =>
        request(`edit ${id}`, () => {
          if (!pages.has(id)) throw unknownMessage();
          show(id, payload);
        }),
      delete: () => request(`delete ${id}`, () => remove(id)),
    }) as unknown as Message;
  const channel = {
    id: CHANNEL,
    type: ChannelType.GuildText,
    isThread: () => false,
    isTextBased: () => true,
    isDMBased: () => false,
    permissionsFor: () => new PermissionsBitField(PermissionsBitField.All),
    messages: {
      fetch: ({ message }: { message: string }) =>
        request(`fetch ${message}`, () => {
          const trigger = triggers.get(message);
          if (trigger && !deleted.has(message)) return trigger;
          if (!pages.has(message)) throw unknownMessage();
          return snapshot(message);
        }),
      delete: (id: string) => request(`delete ${id}`, () => remove(id)),
    },
    send: (payload: Payload) =>
      request("send", () => {
        const id = String(nextId++);
        show(id, payload);
        return page(id);
      }),
  };
  const member = (id: string) => ({ id, isCommunicationDisabled: () => false });
  const guild = {
    id: "1",
    members: {
      me: member(BOT),
      fetch: ({ user }: { user: string }) => request(`member ${user}`, () => member(user)),
    },
    channels: { fetch: async () => channel },
  };

  const active = new Map<string, AbortController>();
  const generating = new Set<string>();
  /** The handler reports what a generation throws as an error of its own, so these are checked at the end. */
  const faults: string[] = [];
  let begun = 0;
  const chatService = {
    isClosing: false,
    closingSignal: new AbortController().signal,
    cancelAll: () => {},
    cancelRequest: (id: string) => {
      active.get(id)?.abort();
      return active.delete(id);
    },
    generateChatResponse: async (_guild, _input, id, updater): Promise<GeneratedReply> => {
      if (generating.has(id)) faults.push(`two generations of ${id} at a time`);
      generating.add(id);
      const { fails, long } = generations[begun++ % generations.length];
      const controller = new AbortController();
      active.set(id, controller);
      const stopped = new Promise<void>((resolve) => {
        controller.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      const text = `answer ${begun} ${long ? "long text ".repeat(500) : ""}`;
      // As runToolLoop() does: a page is drawn at the end of a turn with tools, and a stop leaves a
      // drawing that is under way behind.
      updater.beginTurn();
      await updater.stageContent(text);
      await Promise.race([updater.commitTurn("tool_calls"), stopped]);
      if (!controller.signal.aborted) {
        updater.beginTurn();
        await Promise.race([s.schedule(Promise.resolve(), `generation of ${id} ends`), stopped]);
      }
      active.delete(id);
      generating.delete(id);
      const rest = { history: [], generations: [] };
      if (controller.signal.aborted) return { status: "cancelled", ...rest };
      if (deleted.has(id)) faults.push(`the generation of ${id} went on after its deletion`);
      if (fails) return { status: "error", error: new Error("failed"), ...rest };
      updater.commitTurn("final");
      return { status: "final", text, finishReason: "stop", ...rest };
    },
  } satisfies IChatService;
  const deletion = new ReplyDeletion(
    records,
    results,
    (id) => chatService.cancelRequest(id),
    async () => channel as never,
  );
  const settings = createMockGuildSettings({ showLlmDetails: false });
  const onMessage = createMessageCreateHandler(
    chatService,
    { ...createMockSettingsService(), getGuildSettings: async () => settings },
    { getModelName: async () => "Model" } as unknown as IModelService,
    createMockApiKeyService(),
    { replyRecordService: records, replyResults: results, replyDeletion: deletion },
  );
  const onPress = createRegenerateHandler(records, chatService, (message, regeneration) =>
    onMessage(message, undefined, regeneration),
  );

  const act = (action: Action): Promise<unknown> => {
    if (action.kind === "pause") return Promise.resolve();
    if (action.kind === "ask") {
      const id = String(nextId++);
      const message = {
        id,
        content: `<@${BOT}> question`,
        type: MessageType.Default,
        channel,
        channelId: CHANNEL,
        createdTimestamp: Date.now(),
        mentions: { has: () => true, users: new Collection() },
        author: { id: ASKER, username: "asker", bot: false },
        member: null,
        client: { user: { id: BOT, username: "bot" } },
        guild,
        attachments: new Collection(),
        reply: async () => {},
      } as unknown as Message;
      triggers.set(id, message);
      return onMessage(message);
    }
    const id = [...triggers.keys()].at(-1 - action.target);
    if (id === undefined || deleted.has(id)) return Promise.resolve();
    if (action.kind === "stop") return Promise.resolve(chatService.cancelRequest(id));
    if (action.kind === "delete") {
      deleted.add(id);
      return deletion.rawPacket({ t: "MESSAGE_DELETE", d: { id, channel_id: CHANNEL } });
    }
    const [pageId] =
      [...pages].find(([, json]) => json.includes(`${REGENERATE_BUTTON_PREFIX}${id}`)) ?? [];
    if (!pageId) return Promise.resolve();
    // The reply that the person sees when they press.
    const settledAt = records.findByTrigger(id)?.settledAt;
    pressed.push(`${id} ${settledAt}`);
    return onPress({
      customId: `${REGENERATE_BUTTON_PREFIX}${id}`,
      user: { id: ASKER },
      memberPermissions: new PermissionsBitField(),
      channelId: CHANNEL,
      channel,
      guild,
      message: snapshot(pageId),
      deferred: true,
      deferUpdate: () => request("defer the press", () => {}),
      followUp: () => request("notice", () => {}),
    } as unknown as ButtonInteraction);
  };

  const pressed: string[] = [];
  const work: Promise<unknown>[] = [];
  for (const round of rounds) {
    let before: Promise<void> = Promise.resolve();
    for (const action of round) {
      // In order, so that the actions after a pause meet a reply that is further along.
      before = before.then(async () => {
        await s.schedule(Promise.resolve(), action.kind);
        if (action.kind === "pause")
          for (let step = 0; step < 4; step++) await s.schedule(Promise.resolve(), "pause");
        work.push(act(action));
      });
    }
    await s.waitIdle();
    await Promise.all([before, ...work]);
    check();
  }
  database.close();
  function check(): void {
    expect(faults).toEqual([]);
    const shown = [...pages];
    const latest = repository.findLatestReply(CHANNEL);
    // Nothing says that the bot is still working once it is not.
    for (const id of triggers.keys()) {
      expect(records.findByTrigger(id)?.status).not.toBe("pending");
      expect(shown.filter(([, json]) => json.includes(stopButtonCustomId(id)))).toEqual([]);
    }
    // The channel's latest reply can be answered again, from its last page, and no other can.
    const withButton = shown.filter(([, json]) => json.includes(REGENERATE_BUTTON_PREFIX));
    const lastPage = latest && records.listPages(latest.triggerMsgId).at(-1)?.pageMsgId;
    expect(withButton.map(([id]) => id)).toEqual(
      lastPage && !deleted.has(latest.triggerMsgId) ? [lastPage] : [],
    );
    // A reply goes with the message it answered, and every page that is left belongs to a record.
    for (const [id] of shown) {
      const owner = records.findByPage(id)?.triggerMsgId;
      expect(owner).toBeDefined();
      expect(deleted.has(owner ?? "")).toBe(false);
    }
    // One answer is replaced by one generation at most, however often its button is pressed.
    expect(begun).toBeLessThanOrEqual(triggers.size + new Set(pressed).size);
  }
}

beforeEach(() => {
  for (const level of ["log", "info", "warn", "error"] as const)
    spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => {
  mock.restore();
});

test("however replies, presses, stops, and deletions interleave, the channel ends in a state that says what is true", async () => {
  await fc.assert(
    fc.asyncProperty(fc.scheduler(), plans, async (s, plan) => {
      await run(s, { ...plan, rounds: [[{ kind: "ask" }], ...plan.rounds] });
    }),
    { numRuns: 300 },
  );
}, 30_000);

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
import { cancelOnDeletion, ReplyDeletion } from "../../../../src/bot/replyDeletion";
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
  /** The channel, a thread, is deleted, which leaves the messages held without a channel. */
  | { kind: "close" }
  /** Lets some of what is under way go on before the actions after it. */
  | { kind: "pause" };
interface Generation {
  ends: "answered" | "failed" | "failed without text";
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
        { weight: 4, arbitrary: fc.constant<Action>({ kind: "ask" }) },
        { weight: 6, arbitrary: fc.constant<Action>({ kind: "pause" }) },
        { weight: 1, arbitrary: fc.constant<Action>({ kind: "close" }) },
        {
          weight: 10,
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
    fc.record({
      ends: fc.constantFrom("answered", "answered", "failed", "failed without text"),
      long: fc.boolean(),
    }),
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
  /** The page that each reply showed first. A reply without text takes it away again when it fails. */
  const firstPages = new Map<string, string>();
  const withdrawn = new Map<string, string>();
  /** The replies whose first generation failed without text. */
  const textless = new Set<string>();
  let closed = false;
  let nextId = 1000;
  const routes = new Map<string, Promise<void>>();

  /** A request takes effect in Discord at one point in time and is answered at a later one. */
  const request = async <T>(label: string, effect: () => T): Promise<T> => {
    // One after another within a route, as discord.js does once it knows the route's bucket. Before
    // that it can swap two requests, and the design of the regenerate button accepts what follows.
    const [route] = label.split(" ");
    const earlier = routes.get(route);
    const { promise, resolve: next } = Promise.withResolvers<void>();
    routes.set(route, promise);
    await earlier;
    await s.schedule(Promise.resolve(), `${label} arrives`);
    let outcome: () => T;
    try {
      if (closed) throw unknownMessage();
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
    // A deletion can meet the withdrawal, and the record then keeps the page or loses it.
    for (const [triggerId, first] of firstPages)
      if (first === id && (!deleted.has(triggerId) || textless.has(triggerId))) {
        firstPages.delete(triggerId);
        withdrawn.set(triggerId, id);
      }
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
        for (const triggerId of triggers.keys())
          if (pages.get(id)?.includes(stopButtonCustomId(triggerId)) && !firstPages.has(triggerId))
            firstPages.set(triggerId, id);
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
  /** How the last generation of each reply ended. */
  const outcomes = new Map<string, "completed" | "failed" | "stopped">();
  const chatService = {
    isClosing: false,
    closingSignal: new AbortController().signal,
    cancelAll: () => {},
    cancelRequest: (id: string, reason?: "deleted") => {
      expect(reason).toBe(deleted.has(id) ? "deleted" : undefined);
      active.get(id)?.abort();
      return active.delete(id);
    },
    generateChatResponse: async (_guild, _input, id, updater): Promise<GeneratedReply> => {
      if (generating.has(id)) faults.push(`two generations of ${id} at a time`);
      generating.add(id);
      const { ends, long } = generations[begun++ % generations.length];
      const controller = new AbortController();
      active.set(id, controller);
      const stopped = new Promise<void>((resolve) => {
        controller.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      const text = `answer ${begun} ${long ? "long text ".repeat(500) : ""}`;
      // As runToolLoop() does: a page is drawn at the end of a turn with tools, and a stop or
      // a timeout leaves a drawing that is under way behind.
      updater.beginTurn();
      if (ends !== "failed without text") {
        await updater.stageContent(text);
        const drawn = updater.commitTurn("tool_calls");
        await Promise.race([drawn, stopped, s.schedule(Promise.resolve(), "drawing times out")]);
      }
      if (!controller.signal.aborted) {
        updater.beginTurn();
        await Promise.race([s.schedule(Promise.resolve(), `generation of ${id} ends`), stopped]);
      }
      active.delete(id);
      generating.delete(id);
      const rest = { history: [], generations: [] };
      if (!outcomes.has(id) && ends === "failed without text" && !controller.signal.aborted)
        textless.add(id);
      outcomes.set(
        id,
        controller.signal.aborted ? "stopped" : ends === "answered" ? "completed" : "failed",
      );
      if (controller.signal.aborted) return { status: "cancelled", ...rest };
      if (deleted.has(id)) faults.push(`the generation of ${id} went on after its deletion`);
      if (ends !== "answered") return { status: "error", error: new Error("failed"), ...rest };
      updater.commitTurn("final");
      return { status: "final", text, finishReason: "stop", ...rest };
    },
  } satisfies IChatService;
  const cancelledApprovals = new Map<string, string>();
  const deletion = new ReplyDeletion(
    records,
    results,
    cancelOnDeletion(chatService, {
      cancel: async (id, reason) => {
        cancelledApprovals.set(id, reason);
      },
    }),
    async () => channel as never,
  );
  const settings = createMockGuildSettings({ showLlmDetails: false });
  const onMessage = createMessageCreateHandler(
    chatService,
    { ...createMockSettingsService(), getGuildSettings: async () => settings },
    {
      // Lets a later message be answered first.
      getModelName: () => s.schedule(Promise.resolve("Model"), "model name"),
    } as unknown as IModelService,
    createMockApiKeyService(),
    { replyRecordService: records, replyResults: results, replyDeletion: deletion },
  );
  const onPress = createRegenerateHandler(records, chatService, (message, regeneration) =>
    onMessage(message, undefined, regeneration),
  );

  const act = (action: Action): Promise<unknown> => {
    if (action.kind === "close") closed = true;
    if (action.kind === "close" || action.kind === "pause" || closed) return Promise.resolve();
    if (action.kind === "ask") {
      const id = String(nextId++);
      const message = {
        id,
        content: `<@${BOT}> question`,
        type: MessageType.Default,
        get channel() {
          return closed ? null : channel;
        },
        channelId: CHANNEL,
        createdTimestamp: Date.now(),
        mentions: { has: () => true, users: new Collection() },
        author: { id: ASKER, username: "asker", bot: false },
        member: null,
        client: { user: { id: BOT, username: "bot" } },
        guild,
        attachments: new Collection(),
        reply: () => request("notice", () => {}),
      } as unknown as Message;
      triggers.set(id, message);
      return onMessage(message).catch((error: unknown) => {
        // Without a channel, a message that has no reply yet can fail in any way.
        if (!closed || records.findByTrigger(id)) throw error;
      });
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
    for (const id of triggers.keys()) expect(records.findByTrigger(id)?.status).not.toBe("pending");
    if (closed) return;
    const shown = [...pages];
    for (const id of triggers.keys()) {
      // Nothing says that the bot is still working once it is not.
      expect(shown.filter(([, json]) => json.includes(stopButtonCustomId(id)))).toEqual([]);
      if (deleted.has(id)) continue;
      // Every message has its reply, with all of its pages, unless the only attempt had no text.
      expect(records.findByTrigger(id)?.status).toBe(outcomes.get(id));
      const own = records.listPages(id).map(({ pageMsgId }) => pageMsgId);
      expect(own.filter((pageId) => !pages.has(pageId))).toEqual([]);
      expect(own.length > 0).toBe(!withdrawn.has(id));
      if (withdrawn.has(id)) expect(textless.has(id)).toBe(true);
    }
    // The channel's latest reply can be answered again, from its last page, and no other can.
    const [latest, first] = [...firstPages].reduce<[string?, string?]>(
      (one, other) => (Number(one[1] ?? 0) > Number(other[1]) ? one : other),
      [],
    );
    const lastPage =
      latest && !deleted.has(latest) ? records.listPages(latest).at(-1)?.pageMsgId : undefined;
    const withButton = shown.filter(([, json]) => json.includes(REGENERATE_BUTTON_PREFIX));
    // A reply that was withdrawn has already taken the button of the one before it, which the
    // design of the regenerate button accepts.
    const taken = [...withdrawn.values()].some((id) => Number(id) > Number(first));
    if (!taken || withButton.length > 0)
      expect(withButton.map(([id]) => id)).toEqual(lastPage ? [lastPage] : []);
    // A reply goes with the message it answered, and every page that is left belongs to a record.
    for (const [id] of shown) {
      const owner = records.findByPage(id)?.triggerMsgId;
      expect(owner).toBeDefined();
      expect(deleted.has(owner ?? "")).toBe(false);
    }
    expect(cancelledApprovals).toEqual(new Map([...deleted].map((id) => [id, "deleted"])));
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

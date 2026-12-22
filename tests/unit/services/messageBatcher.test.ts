import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import type { Message } from "discord.js";
import {
  BATCH_TYPING_LIMIT_MS,
  BATCH_WAIT_MS,
  MessageBatcher,
  type MessageFragment,
} from "../../../src/services/messageBatcher";
import {
  HEARTBEAT_ACK_LIMIT_MS,
  RECEIPT_MARGIN_MS,
} from "../../../src/services/missedMessageRecovery";

const HOUR_MS = 60 * 60 * 1000;

function fragment(id: string, author = "user", channel = "channel"): MessageFragment {
  return {
    message: { id, channelId: channel, author: { id: author } } as unknown as Message,
    text: `text ${id}`,
    plain: true,
  };
}

describe("MessageBatcher", () => {
  let now: number;
  let batcher: MessageBatcher;
  /** What each message's wait ended with: the IDs of the earlier fragments, or null. */
  let ended: Record<string, string[] | null>;

  beforeEach(() => {
    jest.useFakeTimers();
    now = 0;
    ended = {};
    batcher = new MessageBatcher(() => now);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  async function advance(ms: number): Promise<void> {
    now += ms;
    jest.advanceTimersByTime(ms);
    await Promise.resolve();
  }

  function add(item: MessageFragment, endsBatch?: boolean): void {
    void batcher.add(item, endsBatch).then((earlier) => {
      ended[item.message.id] = earlier?.map(({ message }) => message.id) ?? null;
    });
  }

  test("ends two seconds after the last message, which alone gets the earlier ones", async () => {
    add(fragment("1"));
    await advance(BATCH_WAIT_MS - 1);
    add(fragment("2"));
    await advance(BATCH_WAIT_MS - 1);
    expect(ended).toEqual({ "1": null });
    await advance(1);
    expect(ended).toEqual({ "1": null, "2": ["1"] });
  });

  test("keeps other people and other channels apart", async () => {
    add(fragment("1"));
    add(fragment("2", "other"));
    add(fragment("3", "user", "thread"));
    await advance(BATCH_WAIT_MS);
    expect(ended).toEqual({ "1": [], "2": [], "3": [] });
  });

  test("one typing signal holds the batch until the limit", async () => {
    add(fragment("1"));
    await advance(1_000);
    batcher.typing("channel", "user");
    await advance(BATCH_TYPING_LIMIT_MS - 1_001);
    expect(ended).toEqual({});
    await advance(1);
    expect(ended).toEqual({ "1": [] });
  });

  test("typing signals that keep arriving do not pass the limit", async () => {
    add(fragment("1"));
    for (let elapsed = 0; elapsed < BATCH_TYPING_LIMIT_MS; elapsed += 1_000) {
      expect(ended).toEqual({});
      batcher.typing("channel", "user");
      await advance(1_000);
    }
    expect(ended).toEqual({ "1": [] });
  });

  test("a message after the typing signal starts the short wait again", async () => {
    add(fragment("1"));
    batcher.typing("channel", "user");
    await advance(10_000);
    add(fragment("2"));
    await advance(BATCH_WAIT_MS);
    expect(ended).toEqual({ "1": null, "2": ["1"] });
  });

  test("typing by someone else, elsewhere, or with nothing waiting changes nothing", async () => {
    batcher.typing("channel", "user");
    add(fragment("1"));
    batcher.typing("channel", "other");
    batcher.typing("thread", "user");
    await advance(BATCH_WAIT_MS);
    expect(ended).toEqual({ "1": [] });
  });

  test("a message that ends the batch does not wait, and the next one starts a new batch", async () => {
    add(fragment("1"));
    add(fragment("2"), true);
    await advance(0);
    expect(ended).toEqual({ "1": null, "2": ["1"] });
    add(fragment("3"));
    await advance(BATCH_WAIT_MS);
    expect(ended["3"]).toEqual([]);
  });

  test("a taken batch never settles", async () => {
    add(fragment("1"));
    add(fragment("2"));
    const taken = batcher.take("channel", "user");
    expect(taken.map(({ message }) => message.id)).toEqual(["1", "2"]);
    expect(batcher.take("channel", "user")).toEqual([]);
    await advance(BATCH_TYPING_LIMIT_MS);
    expect(ended).toEqual({ "1": null, "2": null });
  });

  test("remembers every message of a batch for an hour, waiting or settled", async () => {
    add(fragment("1"));
    expect(batcher.has("1")).toBe(true);
    add(fragment("2"));
    await advance(HOUR_MS - 1);
    expect([batcher.has("1"), batcher.has("2"), batcher.has("3")]).toEqual([true, true, false]);
    await advance(1);
    expect([batcher.has("1"), batcher.has("2")]).toEqual([false, false]);
  });

  test("closing drops what waits and takes nothing more", async () => {
    add(fragment("1"));
    batcher.close();
    add(fragment("2"));
    await advance(BATCH_TYPING_LIMIT_MS);
    expect(ended).toEqual({ "1": null, "2": null });
  });

  test("the longest wait fits in what the receipt margin leaves after a silently dead connection", () => {
    expect(BATCH_TYPING_LIMIT_MS).toBeLessThan(RECEIPT_MARGIN_MS - HEARTBEAT_ACK_LIMIT_MS);
  });
});

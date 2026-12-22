import type { Message } from "discord.js";

/** From the author's last message, when nothing shows that they are typing another. */
export const BATCH_WAIT_MS = 2_000;
/** From the author's last message too, so that typing signals which keep arriving cannot hold a reply back for longer. */
export const BATCH_TYPING_LIMIT_MS = 15_000;
/** As long as the reply gate remembers what it judged, and for the same reason: the event can arrive again. */
const REMEMBER_MS = 60 * 60 * 1000;

export interface MessageFragment {
  message: Message;
  /** The message as the reply path reads it, with its poll and stickers as text. */
  text: string;
  /** No attachment, sticker, or poll, which a reaction alone would not answer. */
  plain: boolean;
}

interface Batch {
  fragments: MessageFragment[];
  lastAt: number;
  timer: ReturnType<typeof setTimeout>;
  /** Ends the wait of the last message: the earlier fragments, or null when it is not answered by itself. */
  resolve: (earlier: MessageFragment[] | null) => void;
}

/** Holds one person's consecutive messages in a channel until they stop, so that they get one reply. */
export class MessageBatcher {
  private readonly batches = new Map<string, Batch>();
  private readonly seen = new Map<string, number>();
  private closed = false;

  constructor(private readonly now: () => number = Date.now) {}

  /**
   * Resolves with the earlier fragments once this message turns out to be the last one, and with
   * null when a later message takes over or the batcher closes.
   */
  add(fragment: MessageFragment, endsBatch = false): Promise<MessageFragment[] | null> {
    if (this.closed) return Promise.resolve(null);
    const { message } = fragment;
    this.prune();
    this.seen.set(message.id, this.now() + REMEMBER_MS);
    const key = this.key(message.channelId, message.author.id);
    const earlier = this.take(message.channelId, message.author.id);
    if (endsBatch) return Promise.resolve(earlier);
    return new Promise((resolve) => {
      this.batches.set(key, {
        fragments: [...earlier, fragment],
        lastAt: this.now(),
        timer: setTimeout(() => this.settle(key), BATCH_WAIT_MS),
        resolve,
      });
    });
  }

  /** Removes the waiting batch for a message that answers it. */
  take(channelId: string, authorId: string): MessageFragment[] {
    const key = this.key(channelId, authorId);
    const batch = this.batches.get(key);
    if (!batch) return [];
    this.end(key, batch, null);
    return batch.fragments;
  }

  /**
   * Waits up to the limit at the first signal. Extending a little per signal would need the interval
   * at which a client repeats it, which Discord does not document.
   */
  typing(channelId: string, userId: string): void {
    const key = this.key(channelId, userId);
    const batch = this.batches.get(key);
    if (!batch) return;
    clearTimeout(batch.timer);
    batch.timer = setTimeout(
      () => this.settle(key),
      Math.max(0, batch.lastAt + BATCH_TYPING_LIMIT_MS - this.now()),
    );
  }

  /** Whether this message is waiting, or was taken into a batch within the past hour. */
  has(messageId: string): boolean {
    this.prune();
    return this.seen.has(messageId);
  }

  /** Drops what is waiting. The next start reads those messages again (`missedMessageRecovery.ts`). */
  close(): void {
    this.closed = true;
    for (const [key, batch] of this.batches) this.end(key, batch, null);
  }

  private settle(key: string): void {
    const batch = this.batches.get(key);
    if (batch) this.end(key, batch, batch.fragments.slice(0, -1));
  }

  private end(key: string, batch: Batch, earlier: MessageFragment[] | null): void {
    clearTimeout(batch.timer);
    this.batches.delete(key);
    batch.resolve(earlier);
  }

  private key(channelId: string, authorId: string): string {
    return `${channelId}:${authorId}`;
  }

  private prune(): void {
    const now = this.now();
    for (const [id, expiry] of this.seen) {
      if (expiry <= now) this.seen.delete(id);
    }
  }
}

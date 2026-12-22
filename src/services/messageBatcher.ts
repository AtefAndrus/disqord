import type { Message } from "discord.js";

/**
 * From the author's last message, when nothing shows that they are typing another. Someone who types
 * on at once is seen doing so only 1.8 to 2.5 seconds after that message (measured 2026-12-23).
 */
export const BATCH_WAIT_MS = 4_000;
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
  resolve: (batch: MessageFragment[] | null) => void;
}

/** Holds one person's consecutive messages in a channel until they stop, so that they get one reply. */
export class MessageBatcher {
  private readonly batches = new Map<string, Batch>();
  private readonly seen = new Map<string, number>();
  private closed = false;

  constructor(private readonly now: () => number = Date.now) {}

  /**
   * Resolves with the whole batch once no message follows this one, and with null when a later
   * message takes over, everything in the batch is deleted, or the batcher closes. The batch ends
   * with this message unless it was deleted during the wait.
   */
  add(fragment: MessageFragment, endsBatch = false): Promise<MessageFragment[] | null> {
    if (this.closed) return Promise.resolve(null);
    const { message } = fragment;
    this.prune();
    // Setting a key again keeps its old place, and `prune` relies on the order of expiry.
    this.seen.delete(message.id);
    this.seen.set(message.id, this.now() + REMEMBER_MS);
    const key = this.key(message.channelId, message.author.id);
    const fragments = [...this.take(message.channelId, message.author.id), fragment];
    if (endsBatch) return Promise.resolve(fragments);
    return new Promise((resolve) => {
      this.batches.set(key, {
        fragments,
        lastAt: this.now(),
        timer: setTimeout(() => this.settle(key), BATCH_WAIT_MS),
        resolve,
      });
    });
  }

  /**
   * Removes the waiting batch for a message that answers it, or returns undefined when that message
   * did so before: its event can arrive again while the first one still waits for an embed, and what
   * is waiting by then is newer.
   */
  takeFor({ id, channelId, author }: Message): MessageFragment[] | undefined {
    // Kept apart from the messages of a batch, which `has` answers for.
    const taker = `by:${id}`;
    if (this.has(taker)) return undefined;
    this.seen.set(taker, this.now() + REMEMBER_MS);
    return this.take(channelId, author.id);
  }

  private take(channelId: string, authorId: string): MessageFragment[] {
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

  /** Takes deleted messages out of what waits, so that a model never gets them. */
  delete(messageIds: readonly string[]): void {
    for (const [key, batch] of this.batches) {
      batch.fragments = batch.fragments.filter(({ message }) => !messageIds.includes(message.id));
      if (batch.fragments.length === 0) this.end(key, batch, null);
    }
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
    if (batch) this.end(key, batch, batch.fragments);
  }

  private end(key: string, batch: Batch, result: MessageFragment[] | null): void {
    clearTimeout(batch.timer);
    this.batches.delete(key);
    batch.resolve(result);
  }

  private key(channelId: string, authorId: string): string {
    return `${channelId}:${authorId}`;
  }

  private prune(): void {
    const now = this.now();
    for (const [id, expiry] of this.seen) {
      if (expiry > now) break;
      this.seen.delete(id);
    }
  }
}

import type { Channel, Message } from "discord.js";
import type { IReplyResultRepository } from "../db/repositories/replyResult";
import type { IChatService } from "../services/chatService";
import type { IReplyRecordService } from "../services/replyRecordService";
import type { IMcpApprovals } from "./mcpApprovals";
import { deleteOwnMessages, deleteShellResults, type OwnMessages } from "./shellResultPublisher";

/** Longer than the transcription, the judgments, and the window that come before an answer can take. */
const DELETED_REMEMBER_MS = 60 * 60 * 1000;

export interface IReplyDeletion {
  /** The message was deleted while this process was running. */
  isDeleted(triggerId: string): boolean;
  /** Deletes the pages in the record, `pages` as well, the shell results, and the MCP cards. It never rejects. */
  deleteReply(
    triggerId: string,
    findMessages: () => OwnMessages | Promise<OwnMessages>,
    pages?: readonly Pick<Message, "id">[],
  ): Promise<void>;
}

/**
 * Deletes a reply together with the message it answered.
 *
 * The record and its page rows stay: the report of a reply goes when the packet about a deleted
 * page finds that page's row, and the conversation window leaves a reply out by the same rows.
 */
export class ReplyDeletion implements IReplyDeletion {
  private readonly deleted = new Set<string>();

  constructor(
    private readonly records: Pick<IReplyRecordService, "listPages">,
    private readonly results: IReplyResultRepository,
    private readonly cancelRequest: (triggerId: string) => unknown,
    private readonly findChannel: (id: string) => Promise<Channel | null>,
  ) {}

  isDeleted(triggerId: string): boolean {
    return this.deleted.has(triggerId);
  }

  async deleteReply(
    triggerId: string,
    findMessages: () => OwnMessages | Promise<OwnMessages>,
    pages: readonly Pick<Message, "id">[] = [],
  ): Promise<void> {
    await Promise.all([
      deleteShellResults(triggerId, this.results, findMessages),
      deleteOwnMessages(
        triggerId,
        () => [
          ...new Set([
            ...this.records.listPages(triggerId).map(({ pageMsgId }) => pageMsgId),
            ...pages.map(({ id }) => id),
            ...this.results.list(triggerId, "mcp_card"),
          ]),
        ],
        findMessages,
      ),
    ]);
  }

  /**
   * Takes the deletion from the raw packet, because discord.js emits `messageDelete` only for a
   * channel in its cache, which lacks threads archived before the bot started.
   */
  async rawPacket(packet: { t?: string | null; d?: unknown }): Promise<void> {
    if (packet.t !== "MESSAGE_DELETE" && packet.t !== "MESSAGE_DELETE_BULK") return;
    const { id, ids, channel_id } = packet.d as { id?: string; ids?: string[]; channel_id: string };
    // All at once: each call first stops what is still being made, which must not wait for the others.
    await Promise.all(
      (ids ?? (id ? [id] : [])).map((triggerId) => {
        this.deleted.add(triggerId);
        setTimeout(() => this.deleted.delete(triggerId), DELETED_REMEMBER_MS).unref();
        this.cancelRequest(triggerId);
        return this.deleteReply(triggerId, async () => {
          const channel = await this.findChannel(channel_id);
          if (!channel?.isTextBased()) throw new Error("no channel to delete from");
          return channel.messages;
        });
      }),
    );
  }
}

export function cancelOnDeletion(
  chat: Pick<IChatService, "cancelRequest">,
  approvals?: Pick<IMcpApprovals, "cancel">,
): (id: string) => void {
  return (id) => {
    chat.cancelRequest(id, "deleted");
    void approvals?.cancel(id, "deleted");
  };
}

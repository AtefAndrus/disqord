import {
  type APIComponentInContainer,
  type APIFileComponent,
  type APIMediaGalleryItem,
  type APIMessageTopLevelComponent,
  type APIUnfurledMediaItem,
  type ButtonInteraction,
  ComponentType,
  DiscordAPIError,
  type GuildMember,
  type Message,
  MessageFlags,
  PermissionFlagsBits,
  RESTJSONErrorCodes,
} from "discord.js";
import type { ReplyRecord } from "../../db/repositories/replyRecord";
import type { IChatService } from "../../services/chatService";
import { checkPostAccess } from "../../services/messageAuthorization";
import type { IReplyRecordService } from "../../services/replyRecordService";
import { REGENERATE_BUTTON_PREFIX } from "../../utils/buttonBuilder";
import { buildErrorContainer, toNoticePayload } from "../../utils/chatContainerBuilder";
import { isDiscordMediaUrl } from "../../utils/discordMessageNormalizer";
import { errorName } from "../../utils/errorName";
import { logger } from "../../utils/logger";
import { EXPLAIN_RESTARTING_MESSAGE } from "../commands/explain";
import type { ReplyRegeneration } from "./messageCreate";

export const REGENERATE_REFUSED_TITLE = "回答を作り直せません";
const NOT_LATEST_MESSAGE = "作り直せるのは、このチャンネルの最後の返答だけです。";
const PENDING_MESSAGE = "この返答は生成中です。";
const REPLACED_MESSAGE = "この返答は、ほかの操作で作り直されました。";
const DELETED_MESSAGE = "元の発言か返答の一部が削除されているため、作り直せません。";

function isUnknown(error: unknown, code: RESTJSONErrorCodes): boolean {
  return error instanceof DiscordAPIError && error.code === code;
}

/**
 * Discord returns an upload as a signed CDN URL. A File component accepts only `attachment://`,
 * and a gallery given the signed URL back would depend on its expiry.
 */
function asAttachment({ url }: APIUnfurledMediaItem): APIUnfurledMediaItem {
  const parsed = URL.parse(url);
  if (!isDiscordMediaUrl(parsed, false)) return { url };
  return { url: `attachment://${decodeURIComponent(parsed?.pathname.split("/").at(-1) ?? "")}` };
}

function withAttachmentFile(file: APIFileComponent): APIFileComponent {
  return { ...file, file: asAttachment(file.file) };
}

/** The message's components without the regenerate button; undefined when it has none. */
export function withoutRegenerateButton(
  components: readonly APIMessageTopLevelComponent[],
): APIMessageTopLevelComponent[] | undefined {
  let found = false;
  const stripped = components.map((component): APIMessageTopLevelComponent => {
    if (component.type !== ComponentType.Container) return component;
    return {
      ...component,
      components: component.components.flatMap((child): APIComponentInContainer[] => {
        switch (child.type) {
          case ComponentType.ActionRow: {
            const own = child.components.some(
              (button) =>
                "custom_id" in button && button.custom_id.startsWith(REGENERATE_BUTTON_PREFIX),
            );
            found ||= own;
            return own ? [] : [child];
          }
          case ComponentType.MediaGallery:
            return [
              {
                ...child,
                items: child.items.map(
                  (item): APIMediaGalleryItem => ({ ...item, media: asAttachment(item.media) }),
                ),
              },
            ];
          case ComponentType.File:
            return [withAttachmentFile(child)];
          case ComponentType.Collapsible:
            return [
              {
                ...child,
                items: child.items.map((item) => ({
                  ...item,
                  components: item.components.map((inner) =>
                    inner.type === ComponentType.File ? withAttachmentFile(inner) : inner,
                  ),
                })),
              },
            ];
          default:
            return [child];
        }
      }),
    };
  });
  return found ? stripped : undefined;
}

/**
 * Rewrites `page` with the content it holds, so it has to be fresh from Discord. Best effort: a
 * button left behind is refused, and removed again, when someone presses it.
 */
export async function removeRegenerateButton(page: Message): Promise<void> {
  try {
    const components = withoutRegenerateButton(
      page.components.map((component) => component.toJSON()),
    );
    if (!components) return;
    // `attachments` is left out, which keeps the files the components refer to.
    await page.edit({
      components,
      flags: MessageFlags.IsComponentsV2,
      allowedMentions: { parse: [] },
    });
  } catch (error) {
    logger.warn("Failed to remove a regenerate button", {
      error: errorName(error),
      messageId: page.id,
    });
  }
}

type ReplyLookup = Pick<IReplyRecordService, "findByTrigger" | "listPages">;

export async function clearPage(
  channel: Message["channel"],
  records: ReplyLookup,
  triggerId: string,
  pageId: string,
): Promise<void> {
  const before = records.findByTrigger(triggerId);
  // A pending reply shows the stop button, and draws its own last page when it ends.
  if (before?.status === "pending") return;
  try {
    const page = await channel.messages.fetch({ message: pageId, force: true, cache: false });
    // A regeneration that started or ended meanwhile has made what was read outdated.
    const after = records.findByTrigger(triggerId);
    if (after?.status === "pending" || after?.settledAt !== before?.settledAt) return;
    await removeRegenerateButton(page);
  } catch (error) {
    // A reply goes together with the message it answered.
    if (isUnknown(error, RESTJSONErrorCodes.UnknownMessage)) return;
    logger.warn("Failed to read a reply to remove its regenerate button", {
      error: errorName(error),
      messageId: pageId,
    });
  }
}

/** Removes the button of `reply` once a newer reply has started. */
export async function clearRegenerateButton(
  channel: Message["channel"],
  records: ReplyLookup,
  reply: ReplyRecord,
): Promise<void> {
  const lastPage = records.listPages(reply.triggerMsgId).at(-1);
  if (lastPage) await clearPage(channel, records, reply.triggerMsgId, lastPage.pageMsgId);
}

export function createRegenerateHandler(
  records: IReplyRecordService,
  chatService: Pick<IChatService, "isClosing">,
  respond: (message: Message, regeneration: ReplyRegeneration) => Promise<void>,
): (interaction: ButtonInteraction) => Promise<void> {
  const reads = records.strict;
  const regenerate = async (
    interaction: ButtonInteraction,
    triggerId: string,
    pressed: ReplyRecord | null,
  ): Promise<void> => {
    const notify: ReplyRegeneration["notify"] = (container) =>
      interaction.followUp(toNoticePayload(container, true));
    const refuse = async (reason: string): Promise<void> => {
      await notify(buildErrorContainer(reason, REGENERATE_REFUSED_TITLE));
    };
    if (chatService.isClosing) return refuse(EXPLAIN_RESTARTING_MESSAGE);
    const { guild } = interaction;
    const channel = interaction.channel ?? (await guild?.channels.fetch(interaction.channelId));
    if (!guild || !channel?.isTextBased() || channel.isDMBased())
      return refuse("このチャンネルを読めません。");

    const refuseForGood = async (reason: string): Promise<void> => {
      await Promise.all([
        refuse(reason),
        clearPage(channel, reads, triggerId, interaction.message.id),
      ]);
    };
    /** Undefined when the reply can be answered again. */
    const refusal = (): (() => Promise<void>) | undefined => {
      if (reads.findLatestReply(interaction.channelId)?.triggerMsgId !== triggerId)
        return () => refuseForGood(NOT_LATEST_MESSAGE);
      const record = reads.findByTrigger(triggerId);
      if (record?.status === "pending") return () => refuse(PENDING_MESSAGE);
      if (record?.settledAt !== pressed?.settledAt) return () => refuse(REPLACED_MESSAGE);
      // A page that is not in the record is not rewritten, so it would keep the old answer.
      if (reads.listPages(triggerId).at(-1)?.pageMsgId !== interaction.message.id)
        return () => refuseForGood(NOT_LATEST_MESSAGE);
      return undefined;
    };
    const refused = refusal();
    if (refused) return refused();

    let message: Message;
    const pages: Message[] = [];
    try {
      const fetch = (id: string): Promise<Message> =>
        channel.messages.fetch({ message: id, force: true, cache: false });
      message = await fetch(triggerId);
      if (
        interaction.user.id !== message.author.id &&
        !interaction.memberPermissions?.has(PermissionFlagsBits.ManageMessages)
      )
        return refuse("作り直せるのは、質問した本人と「メッセージの管理」権限を持つ人だけです。");
      for (const page of reads.listPages(triggerId)) pages.push(await fetch(page.pageMsgId));
    } catch (error) {
      if (!isUnknown(error, RESTJSONErrorCodes.UnknownMessage)) throw error;
      // Another press may be shortening the reply right now.
      return (refusal() ?? (() => refuseForGood(DELETED_MESSAGE)))();
    }
    let member: GuildMember;
    try {
      // A message read over REST carries no member, and the permission checks read `message.member`
      // from the cache this fills.
      member = await guild.members.fetch({ user: message.author.id, force: true });
    } catch (error) {
      if (!isUnknown(error, RESTJSONErrorCodes.UnknownMember)) throw error;
      return refuse("質問した人がサーバーにいないため、作り直せません。");
    }
    const access = await checkPostAccess(channel, member);
    if (access === "denied")
      return refuse("質問した人が今このチャンネルに投稿できないため、作り直せません。");
    if (access !== "allowed")
      return refuse("質問した人がこのチャンネルに投稿できるかを確認できませんでした。");

    // Editing its own pages needs no permission to post, so nothing would stop the paid generation.
    const me = guild.members.me ?? (await guild.members.fetchMe());
    if ((await checkPostAccess(channel, me)) !== "allowed")
      return refuse("Bot が今このチャンネルに投稿できないため、作り直せません。");

    const byAuthor = interaction.user.id === message.author.id;
    await respond(message, {
      pages,
      byAuthor,
      notify,
      begin: async () => {
        if (await records.reopenLatest(triggerId, pressed?.settledAt ?? null)) {
          logger.info("Regenerating a reply", {
            guildId: guild.id,
            messageId: triggerId,
            byAuthor,
          });
          return true;
        }
        await (refusal() ?? (() => refuse(PENDING_MESSAGE)))();
        return false;
      },
    });
  };

  return async (interaction): Promise<void> => {
    const triggerId = interaction.customId.slice(REGENERATE_BUTTON_PREFIX.length);
    try {
      let pressed: ReplyRecord | null;
      try {
        // Before anything is awaited: this is the answer the person saw when they pressed.
        pressed = reads.findByTrigger(triggerId);
      } finally {
        await interaction.deferUpdate();
      }
      await regenerate(interaction, triggerId, pressed);
    } catch (error) {
      logger.error("Failed to regenerate a reply", {
        error: errorName(error),
        customId: interaction.customId,
      });
      if (!interaction.deferred) return;
      try {
        await interaction.followUp(
          toNoticePayload(buildErrorContainer("操作中にエラーが発生しました。"), true),
        );
      } catch (replyError) {
        logger.warn("Failed to report a regeneration failure", {
          error: errorName(replyError),
        });
      }
    }
  };
}

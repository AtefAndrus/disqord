import type { ChannelId, GuildSettings } from "../types";

export function isAutoReplyChannel(
  autoReplyChannels: readonly ChannelId[],
  channelId: ChannelId,
  parentChannelId?: ChannelId | null,
): boolean {
  return (
    autoReplyChannels.includes(channelId) ||
    (!!parentChannelId && autoReplyChannels.includes(parentChannelId))
  );
}

export function getChannelResponseMode(
  {
    allowedChannels,
    autoReplyChannels,
  }: Pick<GuildSettings, "allowedChannels" | "autoReplyChannels">,
  channelId: ChannelId,
  parentChannelId?: ChannelId | null,
): "blocked" | "mention-only" | "automatic" {
  if (allowedChannels !== null && !isAutoReplyChannel(allowedChannels, channelId, parentChannelId))
    return "blocked";
  return isAutoReplyChannel(autoReplyChannels, channelId, parentChannelId)
    ? "automatic"
    : "mention-only";
}

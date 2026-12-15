import type { ChannelId } from "../types";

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

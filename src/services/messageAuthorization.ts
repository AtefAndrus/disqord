import {
  ChannelType,
  type GuildBasedChannel,
  type GuildMember,
  type GuildTextBasedChannel,
  type Message,
  PermissionFlagsBits,
  RESTJSONErrorCodes,
} from "discord.js";
import { DiscordRestBudget } from "./discordMessageReader";

export interface PermissionLike {
  has(permission: bigint): boolean;
}

export interface ThreadMemberLike {
  fetch?: (options: { member: string; force: true }) => Promise<unknown>;
}

export interface AuthorizationChannelLike {
  type?: ChannelType | number;
  permissionsFor?: (subject: unknown) => PermissionLike | null;
  members?: ThreadMemberLike;
  /** Set on threads. */
  locked?: boolean | null;
}

export interface AuthorizationMessageLike {
  channel: AuthorizationChannelLike;
  author: { id: string };
  member?: unknown | null;
  client: { user?: { id: string } | null };
}

/** What Discord requires to read a channel's messages; voice channels need Connect as well. */
export function readPermissions(channelType: ChannelType | number | undefined): bigint[] {
  return [
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.ReadMessageHistory,
    ...(channelType === ChannelType.GuildVoice || channelType === ChannelType.GuildStageVoice
      ? [PermissionFlagsBits.Connect]
      : []),
  ];
}

export function hasReadPermissions(channel: AuthorizationChannelLike, subject: unknown): boolean {
  const permissions = channel.permissionsFor?.(subject);
  return readPermissions(channel.type).every((bit) => permissions?.has(bit) === true);
}

/** Whether `subject` can post messages in the channel. */
export function hasPostPermissions(channel: AuthorizationChannelLike, subject: unknown): boolean {
  const permissions = channel.permissionsFor?.(subject);
  const inThread =
    channel.type === ChannelType.PublicThread ||
    channel.type === ChannelType.PrivateThread ||
    channel.type === ChannelType.AnnouncementThread;
  return (
    permissions?.has(PermissionFlagsBits.ViewChannel) === true &&
    permissions.has(
      inThread ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages,
    ) &&
    (!channel.locked || permissions.has(PermissionFlagsBits.ManageThreads))
  );
}

export type ConversationAccess = "allowed" | "denied" | "rest_budget_exhausted" | "failed";

function statusOf(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const status = (error as { status?: unknown }).status;
  return typeof status === "number" ? status : undefined;
}

async function privateThreadAccess(
  channel: AuthorizationChannelLike,
  userId: string,
  userPermissions: PermissionLike | null,
  budget: DiscordRestBudget,
  signal?: AbortSignal,
): Promise<ConversationAccess> {
  if (userPermissions?.has(PermissionFlagsBits.ManageThreads)) return "allowed";
  if (!channel.members?.fetch) return "denied";
  if (signal?.aborted) return "failed";
  if (!budget.consume()) return "rest_budget_exhausted";
  try {
    await channel.members.fetch({ member: userId, force: true });
    return "allowed";
  } catch (error) {
    // Discord answers 404 (Unknown Member) for a user who is not in the thread.
    return statusOf(error) === 404 ? "denied" : "failed";
  }
}

/**
 * Confirms both the bot and the invoking user can read the channel history,
 * and tells a refusal apart from a check that could not be made. A private
 * thread needs a REST call, which takes `budget` and cannot be cancelled.
 */
export async function checkConversationAccess(
  message: AuthorizationMessageLike,
  botUser: unknown,
  budget: DiscordRestBudget,
  signal?: AbortSignal,
): Promise<ConversationAccess> {
  if (signal?.aborted) return "failed";
  const userSubject = message.member ?? message.author;
  if (!hasReadPermissions(message.channel, botUser)) return "denied";
  if (!hasReadPermissions(message.channel, userSubject)) return "denied";

  if (message.channel.type !== ChannelType.PrivateThread) return "allowed";
  const userPermissions = message.channel.permissionsFor?.(userSubject) ?? null;
  return privateThreadAccess(message.channel, message.author.id, userPermissions, budget, signal);
}

export async function reauthorizeConversationAccess(
  trigger: Pick<Message<true>, "guild" | "author" | "channelId" | "client">,
  budget: DiscordRestBudget,
  signal: AbortSignal,
): Promise<ConversationAccess> {
  try {
    if (signal.aborted) return "failed";
    if (!budget.consume()) return "rest_budget_exhausted";
    let user: GuildMember;
    try {
      user = await trigger.guild.members.fetch({
        user: trigger.author.id,
        force: true,
        cache: false,
      });
    } catch (error) {
      // A requester who left the server is a denial, not a transient failure worth retrying.
      return (error as { code?: unknown })?.code === RESTJSONErrorCodes.UnknownMember
        ? "denied"
        : "failed";
    }
    if (signal.aborted) return "failed";
    if (!budget.consume()) return "rest_budget_exhausted";
    const channel = await trigger.guild.channels.fetch(trigger.channelId, { force: true });
    if (!channel) return "failed";
    // Thread permissions use the parent, so refresh it without restricting its type.
    if (channel.isThread()) {
      if (!channel.parentId) return "failed";
      if (signal.aborted) return "failed";
      if (!budget.consume()) return "rest_budget_exhausted";
      if (!(await trigger.guild.channels.fetch(channel.parentId, { force: true }))) return "failed";
    }
    if (signal.aborted) return "failed";
    if (!budget.consume()) return "rest_budget_exhausted";
    const bot = await trigger.guild.members.fetch({ user: trigger.client.user.id, force: true });
    return checkConversationAccess(
      {
        channel: channel as unknown as AuthorizationChannelLike,
        author: trigger.author,
        member: user,
        client: { user: trigger.client.user },
      },
      bot,
      budget,
      signal,
    );
  } catch {
    return "failed";
  }
}

/** Confirms both the bot and the invoking user can read the channel history. */
export async function canReadConversation(
  message: AuthorizationMessageLike,
  botUser: unknown,
  budget: DiscordRestBudget,
): Promise<boolean> {
  return (await checkConversationAccess(message, botUser, budget)) === "allowed";
}

export async function canViewChannel(
  channel: GuildBasedChannel,
  member: GuildMember,
): Promise<boolean> {
  const permissions = channel.permissionsFor(member);
  if (!permissions?.has(PermissionFlagsBits.ViewChannel)) return false;
  if (channel.type !== ChannelType.PrivateThread) return true;
  return (
    (await privateThreadAccess(
      channel as unknown as AuthorizationChannelLike,
      member.id,
      permissions,
      new DiscordRestBudget(1),
    )) === "allowed"
  );
}

/** Whether `member` could post a message in the channel now. */
export async function checkPostAccess(
  channel: GuildTextBasedChannel,
  member: GuildMember,
): Promise<ConversationAccess> {
  const permissions = channel.permissionsFor(member);
  const isThread = channel.isThread();
  if (
    !permissions.has(PermissionFlagsBits.ViewChannel) ||
    !permissions.has(
      isThread ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages,
    ) ||
    // `permissionsFor` accounts for neither unaccepted server rules nor a timeout.
    member.pending ||
    member.isCommunicationDisabled() ||
    (isThread && channel.locked && !permissions.has(PermissionFlagsBits.ManageThreads))
  )
    return "denied";
  if (channel.type !== ChannelType.PrivateThread) return "allowed";
  return privateThreadAccess(
    channel as unknown as AuthorizationChannelLike,
    member.id,
    permissions,
    new DiscordRestBudget(1),
  );
}

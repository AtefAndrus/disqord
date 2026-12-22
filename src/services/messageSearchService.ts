import {
  ChannelType,
  type GuildBasedChannel,
  type GuildMember,
  type Message,
  type NonThreadGuildBasedChannel,
  PermissionFlagsBits,
  RESTJSONErrorCodes,
  SnowflakeUtil,
} from "discord.js";
import type { MessageSearchArgs, MessageSearchContext } from "../llm/tools/registry";
import type { GuildSettings } from "../types";
import { getChannelResponseMode } from "../utils/autoReplyChannel";
import type { ConversationWindowContext, ISearchHitsPage } from "./conversationWindow";
import { untilAborted } from "./conversationWindow";
import type {
  DiscordRestBudget,
  DiscordRestQuery,
  IGuildMessageSearcher,
  SearchedThread,
} from "./discordMessageReader";
import { type AuthorizationChannelLike, checkConversationAccess } from "./messageAuthorization";

export const MAX_SEARCHES_PER_RESPONSE = 4;
const API_PAGE_SIZE = 25;
/** Hits that cannot be shown (other bots, webhooks) can fill a page, so a search reads past them this far. */
const MAX_API_PAGES = 3;
/** Discord's limit for `channel_id`. */
const MAX_CHANNEL_FILTER = 500;
/** A longer wait would leave the search no time to run before its deadline. */
const MAX_INDEX_WAIT_MS = 10_000;
/** `retry_after: 0` asks for "a short delay". */
const DEFAULT_INDEX_WAIT_MS = 1_000;

const SEARCHABLE_CHANNEL_TYPES: readonly ChannelType[] = [
  ChannelType.GuildText,
  ChannelType.GuildAnnouncement,
  ChannelType.GuildForum,
  ChannelType.GuildMedia,
  ChannelType.GuildVoice,
  ChannelType.GuildStageVoice,
];

interface ISearchableChannel {
  id: string;
  name: string;
  parentId?: string;
}

interface ISearchScope {
  channels: ISearchableChannel[];
  includeNsfw: boolean;
  /** The searchable channel or thread with this ID, or undefined when its content must stay hidden. */
  find(channelId: string, threads: readonly SearchedThread[]): ISearchableChannel | undefined;
}

function errorResult(error: string): string {
  return JSON.stringify({ error });
}

function snowflakeAt(iso: string): bigint {
  const sinceEpoch = BigInt(Date.parse(iso)) - SnowflakeUtil.epoch;
  return (sinceEpoch > 0n ? sinceEpoch : 0n) << 22n;
}

function selectChannels(scope: ISearchScope, currentId: string, wanted?: string): string[] {
  const mentioned = /^<#(\d+)>$/u.exec(wanted ?? "")?.[1];
  const id = wanted === "current" ? currentId : mentioned;
  const name = wanted?.replace(/^#/u, "");
  const matches = (channel: ISearchableChannel): boolean =>
    id === undefined ? channel.name === name : channel.id === id;
  const parents = new Set(scope.channels.filter(matches).map((channel) => channel.id));
  return scope.channels
    .filter(
      (channel) =>
        wanted === undefined ||
        parents.has(channel.id) ||
        (channel.parentId !== undefined && parents.has(channel.parentId)),
    )
    .map((channel) => channel.id);
}

/**
 * One response's `search_messages` calls. What may be read is the channel the
 * bot was called in and the channels everyone in the server can read; the reply
 * goes to that channel, so anything else would show it to people who cannot
 * read the source.
 */
export class MessageSearchService implements MessageSearchContext {
  private searches = 0;

  constructor(
    private readonly trigger: Message<true>,
    private readonly conversation: ConversationWindowContext,
    private readonly searcher: IGuildMessageSearcher,
    private readonly settings: Pick<GuildSettings, "allowedChannels" | "autoReplyChannels">,
  ) {}

  async search(
    args: MessageSearchArgs,
    signal: AbortSignal,
    budgetTokens?: number,
  ): Promise<string> {
    if (this.searches >= MAX_SEARCHES_PER_RESPONSE) return errorResult("limit_reached");
    this.searches += 1;
    const { readSearchHits, resolveAuthorId, toolContext, toolRestBudget } = this.conversation;
    if (!readSearchHits || !resolveAuthorId || !toolRestBudget) {
      return errorResult("history_unavailable");
    }
    const authorId = args.author === undefined ? undefined : resolveAuthorId(args.author);
    if (args.author !== undefined && !authorId) return errorResult("author_not_shown");
    const beforeId =
      args.before === undefined ? this.trigger.id : toolContext.resolveMessageRef(args.before);
    if (!beforeId) return errorResult("message_ref_not_shown");
    const beforeSnowflake = BigInt(beforeId);
    const untilSnowflake = args.until === undefined ? beforeSnowflake : snowflakeAt(args.until);
    const from = args.from === undefined ? 0n : snowflakeAt(args.from);
    const query: DiscordRestQuery = {
      limit: API_PAGE_SIZE,
      max_id: String(untilSnowflake < beforeSnowflake ? untilSnowflake : beforeSnowflake),
      // `min_id` is exclusive, while `from` includes its own millisecond.
      ...(from > 0n && { min_id: String(from - 1n) }),
      ...(args.content !== undefined && { content: args.content }),
      ...(authorId && { author_id: [authorId] }),
      ...(args.has && { has: args.has }),
    };

    let scope: ISearchScope | undefined;
    let channelIds: string[] = [];
    let pages = 0;
    let retried = false;
    const nextPage = async (fetchSignal: AbortSignal): Promise<ISearchHitsPage> => {
      if (!scope) {
        const loaded = await this.loadScope(toolRestBudget, fetchSignal);
        if (typeof loaded === "string") return { error: loaded };
        scope = loaded;
        channelIds = selectChannels(scope, this.trigger.channelId, args.channel).slice(
          0,
          MAX_CHANNEL_FILTER,
        );
        // Also the answer for a channel that exists but is hidden: naming it must not confirm it.
        if (channelIds.length === 0) return { error: "channel_not_found" };
      }
      const offset = pages * API_PAGE_SIZE;
      const run = (): ReturnType<IGuildMessageSearcher["search"]> =>
        this.searcher.search(
          this.trigger.guild.id,
          { ...query, channel_id: channelIds, offset, include_nsfw: scope?.includeNsfw === true },
          toolRestBudget,
          fetchSignal,
        );
      let page = await run();
      if (page.status === "not-ready" && !retried) {
        const waitMs = page.retryAfterSeconds * 1000 || DEFAULT_INDEX_WAIT_MS;
        if (waitMs <= MAX_INDEX_WAIT_MS) {
          retried = true;
          await untilAborted(Bun.sleep(waitMs), fetchSignal);
          page = await run();
        }
      }
      if (page.status === "not-ready") return { error: "index_not_ready" };
      if (page.status !== "ok") {
        if (page.status === "forbidden") return { error: "no_permission" };
        return { error: toolRestBudget.refused ? "rest_budget_exhausted" : "search_failed" };
      }
      pages += 1;
      const { messages, threads, total } = page;
      const readable = scope;
      return {
        // Discord does not document whether a parent's ID in `channel_id` also matches its
        // private threads, so the filter alone does not decide what is shown.
        messages: messages.filter((message) => readable.find(message.channel_id, threads)),
        channelName: (channelId) => readable.find(channelId, threads)?.name ?? "",
        last: pages >= MAX_API_PAGES || pages * API_PAGE_SIZE >= total,
      };
    };
    return readSearchHits(nextPage, args.count, signal, budgetTokens);
  }

  private async loadScope(
    budget: DiscordRestBudget,
    signal: AbortSignal,
  ): Promise<ISearchScope | string> {
    const { guild, channelId, author, client } = this.trigger;
    try {
      if (!budget.consume()) return "rest_budget_exhausted";
      const user = await guild.members.fetch({ user: author.id, force: true, cache: false });
      if (!budget.consume()) return "rest_budget_exhausted";
      const bot = await guild.members.fetch({ user: client.user.id, force: true });
      if (!budget.consume()) return "rest_budget_exhausted";
      const channels = await guild.channels.fetch();
      let current: GuildBasedChannel | null | undefined = channels.get(channelId);
      if (!current) {
        // The channel list holds no threads.
        if (!budget.consume()) return "rest_budget_exhausted";
        current = await guild.channels.fetch(channelId, { force: true });
      }
      if (!current) return "search_failed";
      const access = await checkConversationAccess(
        {
          channel: current as unknown as AuthorizationChannelLike,
          author,
          member: user,
          client,
        },
        bot,
        budget,
        signal,
      );
      if (access === "denied") return "no_permission";
      if (access !== "allowed") {
        return access === "rest_budget_exhausted" ? access : "search_failed";
      }

      const parentId = current.isThread() ? current.parentId : null;
      const ageRestricted = parentId ? channels.get(parentId) : current;
      const includeNsfw = !!ageRestricted && "nsfw" in ageRestricted && ageRestricted.nsfw;
      const open = new Map<string, string>();
      for (const channel of channels.values()) {
        if (channel && this.isOpen(channel, user, bot, includeNsfw)) {
          open.set(channel.id, channel.name);
        }
      }
      const channelIn = (id: string): ISearchableChannel | undefined => {
        const name = open.get(id);
        return name !== undefined && this.isAllowed(id) ? { id, name } : undefined;
      };
      const threadIn = (
        thread: Pick<SearchedThread, "id" | "type" | "name">,
        parent: string | null | undefined,
      ): ISearchableChannel | undefined =>
        parent &&
        open.has(parent) &&
        (thread.type === ChannelType.PublicThread ||
          thread.type === ChannelType.AnnouncementThread) &&
        this.isAllowed(thread.id, parent)
          ? { id: thread.id, name: thread.name, parentId: parent }
          : undefined;
      const called: ISearchableChannel = {
        id: channelId,
        name: current.name,
        ...(parentId && { parentId }),
      };
      return {
        includeNsfw,
        channels: [
          called,
          ...[...open.keys()].flatMap((id) => (id === channelId ? [] : (channelIn(id) ?? []))),
          ...[...guild.channels.cache.values()].flatMap((channel) =>
            channel.isThread() && channel.id !== channelId
              ? (threadIn(channel, channel.parentId) ?? [])
              : [],
          ),
        ],
        find: (id, threads) => {
          if (id === channelId) return called;
          const thread = threads.find((candidate) => candidate.id === id);
          return channelIn(id) ?? (thread && threadIn(thread, thread.parent_id));
        },
      };
    } catch (error) {
      return (error as { code?: unknown })?.code === RESTJSONErrorCodes.UnknownMember
        ? "no_permission"
        : "search_failed";
    }
  }

  private isAllowed(id: string, parentId?: string): boolean {
    return getChannelResponseMode(this.settings, id, parentId) !== "blocked";
  }

  /** Whether the channel's own messages and public threads can be read by everyone who sees the reply. */
  private isOpen(
    channel: NonThreadGuildBasedChannel,
    user: GuildMember,
    bot: GuildMember,
    includeNsfw: boolean,
  ): boolean {
    if (!SEARCHABLE_CHANNEL_TYPES.includes(channel.type)) return false;
    if (!includeNsfw && "nsfw" in channel && channel.nsfw) return false;
    const needed = [
      PermissionFlagsBits.ViewChannel,
      PermissionFlagsBits.ReadMessageHistory,
      ...(channel.isVoiceBased() ? [PermissionFlagsBits.Connect] : []),
    ];
    const readers = [
      user,
      bot,
      ...(channel.id === this.trigger.channelId ? [] : [channel.guild.id]),
    ];
    return readers.every((reader) => {
      const permissions = channel.permissionsFor(reader);
      return needed.every((permission) => permissions?.has(permission) === true);
    });
  }
}

import {
  ChannelType,
  type GuildBasedChannel,
  type GuildMember,
  type Message,
  type NonThreadGuildBasedChannel,
  RESTJSONErrorCodes,
  SnowflakeUtil,
} from "discord.js";
import type { MessageSearchArgs, MessageSearchContext } from "../llm/tools/registry";
import type { GuildSettings } from "../types";
import { getChannelResponseMode } from "../utils/autoReplyChannel";
import type { RawDiscordMessage } from "../utils/discordMessageNormalizer";
import {
  type ConversationWindowContext,
  type ISearchHitsSource,
  untilAborted,
} from "./conversationWindow";
import {
  DiscordRestBudget,
  type DiscordRestQuery,
  type IGuildMessageSearcher,
  type SearchedThread,
} from "./discordMessageReader";
import {
  type AuthorizationChannelLike,
  checkConversationAccess,
  hasReadPermissions,
  readPermissions,
} from "./messageAuthorization";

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
  /** The name of a searchable channel or thread, or undefined when its content must stay hidden. */
  nameOf(channelId: string): string | undefined;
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
  /** Where each shown result was matched, per filters, because `before` continues from there. */
  private readonly hitIds = new Map<string, string>();

  constructor(
    private readonly trigger: Message<true>,
    private readonly conversation: ConversationWindowContext,
    private readonly searcher: IGuildMessageSearcher,
    private readonly loadSettings: () => Promise<
      Pick<GuildSettings, "allowedChannels" | "autoReplyChannels">
    >,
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
    const { before, count, ...filters } = args;
    const authorId = args.author === undefined ? undefined : resolveAuthorId(args.author);
    if (args.author !== undefined && !authorId) return errorResult("author_not_shown");
    const hitKey = (ref: string): string => JSON.stringify([ref, Object.entries(filters).sort()]);
    const beforeId =
      before === undefined
        ? this.trigger.id
        : (this.hitIds.get(hitKey(before)) ?? toolContext.resolveMessageRef(before));
    if (!beforeId) return errorResult("message_ref_not_shown");
    // A ref can name a message newer than the question, for example one read from the pins.
    const ends = [BigInt(this.trigger.id), BigInt(beforeId)];
    if (args.until !== undefined) ends.push(snowflakeAt(args.until));
    const from = args.from === undefined ? 0n : snowflakeAt(args.from);
    const query: DiscordRestQuery = {
      limit: API_PAGE_SIZE,
      max_id: String(ends.sort((left, right) => (left < right ? -1 : 1))[0]),
      // `min_id` is exclusive, while `from` includes its own millisecond.
      ...(from > 0n && { min_id: String(from - 1n) }),
      ...(args.content !== undefined && { content: args.content }),
      ...(authorId && { author_id: [authorId] }),
      ...(args.has && { has: args.has }),
    };

    const threads = new Map<string, SearchedThread>();
    let scope: ISearchScope | undefined;
    let channelFilter: DiscordRestQuery | undefined;
    let pages = 0;
    let waitedForIndex = false;
    const waitForIndex = async (seconds: number, pageSignal: AbortSignal): Promise<boolean> => {
      const waitMs = seconds * 1000 || DEFAULT_INDEX_WAIT_MS;
      const hasBudget = toolRestBudget.used < toolRestBudget.limit;
      if (waitedForIndex || !hasBudget || waitMs > MAX_INDEX_WAIT_MS) return false;
      waitedForIndex = true;
      await untilAborted(Bun.sleep(waitMs), pageSignal);
      return !pageSignal.aborted;
    };
    const source: ISearchHitsSource = {
      confirmScope: async (scopeSignal) => {
        const loaded = await this.loadScope(threads, scopeSignal);
        if (typeof loaded === "string") return { error: loaded };
        scope = loaded;
        return { channelName: loaded.nameOf };
      },
      nextPage: async (pageSignal) => {
        if (!scope) return { error: "search_failed" };
        if (!channelFilter) {
          const ids = selectChannels(scope, this.trigger.channelId, args.channel);
          // Also the answer for a channel that exists but is hidden: naming it must not confirm it.
          if (ids.length === 0) return { error: "channel_not_found" };
          channelFilter = {
            channel_id: ids.slice(0, MAX_CHANNEL_FILTER),
            include_nsfw: scope.includeNsfw,
          };
        }
        const page = await this.searchPage(
          { ...query, ...channelFilter, offset: pages * API_PAGE_SIZE },
          toolRestBudget,
          pageSignal,
          waitForIndex,
        );
        if ("error" in page) return page;
        pages += 1;
        for (const thread of page.threads) threads.set(thread.id, thread);
        const { nameOf } = scope;
        return {
          // Discord does not document whether a parent's ID in `channel_id` also matches its
          // private threads, so the filter alone does not decide what is shown.
          messages: page.messages.filter((message) => nameOf(message.channel_id) !== undefined),
          // Neither `total_results` nor a short page ends the paging: Discord calls both unreliable.
          last: pages >= MAX_API_PAGES || page.messages.length === 0,
        };
      },
      onShown: (ref, hitId) => this.hitIds.set(hitKey(ref), hitId),
    };
    return readSearchHits(source, count, signal, budgetTokens);
  }

  private async searchPage(
    query: DiscordRestQuery,
    budget: DiscordRestBudget,
    signal: AbortSignal,
    waitForIndex: (seconds: number, signal: AbortSignal) => Promise<boolean>,
  ): Promise<{ messages: RawDiscordMessage[]; threads: SearchedThread[] } | { error: string }> {
    const run = (): ReturnType<IGuildMessageSearcher["search"]> =>
      this.searcher.search(this.trigger.guild.id, query, budget, signal);
    let page = await run();
    if (page.status === "not-ready" && (await waitForIndex(page.retryAfterSeconds, signal))) {
      page = await run();
    }
    if (page.status === "ok") return page;
    if (page.status === "not-ready") return { error: "index_not_ready" };
    if (page.status === "forbidden") return { error: "no_permission" };
    return { error: budget.refused ? "rest_budget_exhausted" : "search_failed" };
  }

  /**
   * Reads everything the scope depends on again. Its requests are not charged
   * to the response's tool budget: the search and page limits already bound
   * them, and a spent budget must not leave found messages unconfirmed.
   */
  private async loadScope(
    threads: ReadonlyMap<string, SearchedThread>,
    signal: AbortSignal,
  ): Promise<ISearchScope | string> {
    const { guild, channelId, author, client } = this.trigger;
    if (signal.aborted) return "search_failed";
    try {
      const loaded = await untilAborted(
        Promise.all([
          guild.members.fetch({ user: author.id, force: true, cache: false }),
          guild.members.fetch({ user: client.user.id, force: true }),
          guild.channels.fetch(),
        ]),
        signal,
      );
      if (!loaded) return "search_failed";
      const [user, bot, channels] = loaded;
      const called: GuildBasedChannel | null | undefined =
        channels.get(channelId) ??
        // The channel list holds no threads.
        (await untilAborted(guild.channels.fetch(channelId, { force: true }), signal));
      if (!called || signal.aborted) return "search_failed";
      const parentId = called.isThread() ? (called.parentId ?? undefined) : undefined;
      const access = await checkConversationAccess(
        {
          channel: called as unknown as AuthorizationChannelLike,
          author,
          member: user,
          client,
        },
        bot,
        new DiscordRestBudget(1),
        signal,
      );
      if (access !== "allowed") return access === "denied" ? "no_permission" : "search_failed";

      // Read after every wait for Discord, so that a change made during one is not missed.
      const settings = await this.loadSettings();
      const isAllowed = (id: string, parent?: string): boolean =>
        getChannelResponseMode(settings, id, parent) !== "blocked";
      if (!isAllowed(channelId, parentId)) return "no_permission";

      const ageRestricted = parentId ? channels.get(parentId) : called;
      const includeNsfw = !!ageRestricted && "nsfw" in ageRestricted && ageRestricted.nsfw;
      const open = new Map<string, string>();
      for (const channel of channels.values()) {
        if (channel && this.isOpen(channel, user, bot, includeNsfw)) {
          open.set(channel.id, channel.name);
        }
      }
      const isSearchableThread = ({ id, type }: SearchedThread, parent?: string | null): boolean =>
        !!parent &&
        open.has(parent) &&
        (type === ChannelType.PublicThread || type === ChannelType.AnnouncementThread) &&
        isAllowed(id, parent);
      return {
        includeNsfw,
        channels: [
          { id: channelId, name: called.name, ...(parentId && { parentId }) },
          ...[...open].flatMap(([id, name]) =>
            id !== channelId && isAllowed(id) ? [{ id, name }] : [],
          ),
          ...[...guild.channels.cache.values()].flatMap((channel) =>
            channel.isThread() &&
            channel.id !== channelId &&
            channel.parentId &&
            // The cache drops archived threads at a restart; leaving them out keeps the scope the same.
            !channel.archived &&
            isSearchableThread(channel, channel.parentId)
              ? [{ id: channel.id, name: channel.name, parentId: channel.parentId }]
              : [],
          ),
        ],
        nameOf: (id) => {
          if (id === channelId) return called.name;
          const name = open.get(id);
          if (name !== undefined) return isAllowed(id) ? name : undefined;
          const thread = threads.get(id);
          return thread && isSearchableThread(thread, thread.parent_id) ? thread.name : undefined;
        },
      };
    } catch (error) {
      return (error as { code?: unknown })?.code === RESTJSONErrorCodes.UnknownMember
        ? "no_permission"
        : "search_failed";
    }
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
    const readable = (subject: unknown): boolean =>
      hasReadPermissions(channel as unknown as AuthorizationChannelLike, subject);
    if (!readable(user) || !readable(bot)) return false;
    if (channel.id === this.trigger.channelId) return true;
    // An overwrite can shut out a role or a member although @everyone can read, and who sees the
    // reply is not known, so a single denial closes the channel.
    return (
      readable(channel.guild.id) &&
      channel.permissionOverwrites.cache.every((overwrite) =>
        readPermissions(channel.type).every((permission) => !overwrite.deny.has(permission)),
      )
    );
  }
}

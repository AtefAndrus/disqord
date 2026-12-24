import { describe, expect, mock, test } from "bun:test";
import {
  ChannelType,
  type GuildMember,
  type GuildTextBasedChannel,
  PermissionFlagsBits,
  PermissionsBitField,
} from "discord.js";
import { DiscordRestBudget } from "../../../src/services/discordMessageReader";
import {
  type AuthorizationMessageLike,
  canReadConversation,
  checkConversationAccess,
  checkPostAccess,
  hasPostPermissions,
  reauthorizeConversationAccess,
} from "../../../src/services/messageAuthorization";

function permission(values: bigint[]): { has: (value: bigint) => boolean } {
  return { has: (value) => values.includes(value) };
}

function message(channel: AuthorizationMessageLike["channel"]): AuthorizationMessageLike {
  return {
    channel,
    author: { id: "user" },
    member: { id: "user" },
    client: { user: { id: "bot" } },
  };
}

/** An error as `DiscordAPIError` carries it, with the HTTP status and Discord's own code. */
function restError(status: number, code: number): Error {
  return Object.assign(new Error("REST"), { status, code });
}

const read = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory];

test("a locked thread takes a post only from a holder of ManageThreads", () => {
  const post = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessagesInThreads];
  const canPost = (locked: boolean, values: bigint[]) =>
    hasPostPermissions(
      { type: ChannelType.PublicThread, locked, permissionsFor: () => permission(values) },
      "bot",
    );
  expect(canPost(false, post)).toBe(true);
  expect(canPost(true, post)).toBe(false);
  expect(canPost(true, [...post, PermissionFlagsBits.ManageThreads])).toBe(true);
});

test.each([
  ["a channel", ChannelType.GuildText, PermissionFlagsBits.SendMessages],
  ["a public thread", ChannelType.PublicThread, PermissionFlagsBits.SendMessagesInThreads],
  ["a private thread", ChannelType.PrivateThread, PermissionFlagsBits.SendMessagesInThreads],
  [
    "an announcement thread",
    ChannelType.AnnouncementThread,
    PermissionFlagsBits.SendMessagesInThreads,
  ],
])("a post in %s needs its own send permission and a view of the channel", (_name, type, send) => {
  const { ViewChannel, SendMessages, SendMessagesInThreads } = PermissionFlagsBits;
  const canPost = (values: bigint[]): boolean =>
    hasPostPermissions({ type, permissionsFor: () => permission(values) }, "bot");
  expect(canPost([ViewChannel, send])).toBe(true);
  expect(canPost([send])).toBe(false);
  expect(canPost([ViewChannel])).toBe(false);
  const other = send === SendMessages ? SendMessagesInThreads : SendMessages;
  expect(canPost([ViewChannel, other])).toBe(false);
  expect(hasPostPermissions({ type, permissionsFor: () => null }, "bot")).toBe(false);
});

describe("checkConversationAccess", () => {
  test("the bot and the user each need every read permission", async () => {
    const access = (bot: bigint[], user: bigint[]): Promise<string> =>
      checkConversationAccess(
        message({
          type: ChannelType.GuildText,
          permissionsFor: (subject) => permission(subject === "bot" ? bot : user),
        }),
        "bot",
        new DiscordRestBudget(0),
      );
    expect(await access(read, read)).toBe("allowed");
    for (const some of [read.slice(0, 1), read.slice(1)]) {
      expect(await access(some, read)).toBe("denied");
      expect(await access(read, some)).toBe("denied");
    }
  });

  test("a private thread whose membership is not found is denied, and a failed question is not a denial", async () => {
    const access = (error: unknown): Promise<string> =>
      checkConversationAccess(
        message({
          type: ChannelType.PrivateThread,
          permissionsFor: () => permission(read),
          members: {
            fetch: async () => {
              throw error;
            },
          },
        }),
        "bot",
        new DiscordRestBudget(1),
      );
    expect(await access(restError(404, 10007))).toBe("denied");
    expect(await access(restError(503, 0))).toBe("failed");
    expect(await access(new Error("network"))).toBe("failed");
  });
});

describe("reauthorizeConversationAccess", () => {
  interface Setup {
    type?: ChannelType;
    parentId?: string | null;
    /** What Discord answers with an error, and channels of a type that discord.js cannot build. */
    errors?: Record<string, Error>;
    unknownType?: string;
    user?: bigint[];
    bot?: bigint[];
    /** Cancels the check while this request is answered. */
    cancelDuring?: string;
  }
  const inThread = { type: ChannelType.PublicThread, parentId: "parent" };

  /** The guild as Discord answers it now; `requests` lists what was asked, in order. */
  function guild({
    type = ChannelType.GuildText,
    parentId = null,
    errors = {},
    unknownType,
    user = read,
    bot = read,
    cancelDuring,
  }: Setup): {
    trigger: Parameters<typeof reauthorizeConversationAccess>[0];
    requests: string[];
    signal: AbortSignal;
  } {
    const requests: string[] = [];
    const controller = new AbortController();
    const ask = (id: string, force = false): void => {
      requests.push(`${id}${force ? "" : " from the cache"}`);
      if (id === cancelDuring) controller.abort();
      if (errors[id]) throw errors[id];
    };
    const trigger = {
      author: { id: "user" },
      channelId: "channel",
      client: { user: { id: "bot" } },
      guild: {
        members: {
          fetch: async (options: { user: string; force?: boolean }) => {
            ask(options.user, options.force);
            return { fetched: options.user };
          },
        },
        channels: {
          fetch: async (id: string, options?: { force?: boolean }) => {
            ask(id, options?.force);
            if (id === unknownType) return null;
            return {
              type,
              parentId,
              isThread: () => type !== ChannelType.GuildText,
              // The member that the trigger or a cache holds can have permissions of the past.
              permissionsFor: ({ fetched }: { fetched?: string }) =>
                permission(fetched === "bot" ? bot : fetched === "user" ? user : []),
            };
          },
        },
      },
    } as unknown as Parameters<typeof reauthorizeConversationAccess>[0];
    return { trigger, requests, signal: controller.signal };
  }
  const check = async (
    setup: Setup,
    budget = 10,
    cancelled?: AbortSignal,
  ): Promise<{ access: string; requests: string[] }> => {
    const { trigger, requests, signal } = guild(setup);
    const access = await reauthorizeConversationAccess(
      trigger,
      new DiscordRestBudget(budget),
      cancelled ?? signal,
    );
    return { access, requests };
  };

  test("asks Discord again for the user, the channel, a thread's parent, and the bot", async () => {
    expect(await check({}, 3)).toEqual({
      access: "allowed",
      requests: ["user", "channel", "bot"],
    });
    expect(await check(inThread, 4)).toEqual({
      access: "allowed",
      requests: ["user", "channel", "parent", "bot"],
    });
  });

  test("a lost permission of the user or of the bot is a denial", async () => {
    expect((await check({ user: [] })).access).toBe("denied");
    expect((await check({ bot: [] })).access).toBe("denied");
  });

  test("a user who left is denied, and a failed question is not", async () => {
    expect((await check({ errors: { user: restError(404, 10007) } })).access).toBe("denied");
    expect((await check({ errors: { user: restError(404, 10004) } })).access).toBe("failed");
    expect((await check({ errors: { user: restError(503, 0) } })).access).toBe("failed");
    expect((await check({ errors: { bot: restError(503, 0) } })).access).toBe("failed");
  });

  test("a channel or a parent that cannot be read leaves the check undone", async () => {
    for (const id of ["channel", "parent"]) {
      const gone = { [id]: restError(404, 10003) };
      expect((await check({ ...inThread, errors: gone })).access).toBe("failed");
      expect((await check({ ...inThread, unknownType: id })).access).toBe("failed");
    }
    expect((await check({ ...inThread, parentId: null })).access).toBe("failed");
  });

  test("no request goes beyond the budget", async () => {
    for (let budget = 0; budget < 4; budget++) {
      const { access, requests } = await check(inThread, budget);
      expect(access).toBe("rest_budget_exhausted");
      expect(requests).toHaveLength(budget);
    }
  });

  test("asks nothing more once the request is cancelled", async () => {
    expect(await check({}, 10, AbortSignal.abort())).toEqual({ access: "failed", requests: [] });
    const all = ["user", "channel", "parent", "bot"];
    for (const [index, cancelDuring] of all.entries())
      expect(await check({ ...inThread, cancelDuring })).toEqual({
        access: "failed",
        requests: all.slice(0, index + 1),
      });
  });
});

describe("canReadConversation", () => {
  test.each([ChannelType.GuildVoice, ChannelType.GuildStageVoice])(
    "voice channel type %p needs Connect too",
    async (type) => {
      const allowed = async (bits: bigint[]): Promise<boolean> =>
        canReadConversation(
          message({ type, permissionsFor: () => permission(bits) }),
          {},
          new DiscordRestBudget(),
        );
      expect(await allowed(read)).toBe(false);
      expect(await allowed([...read, PermissionFlagsBits.Connect])).toBe(true);
    },
  );

  test("requires a private-thread participant", async () => {
    const channel = {
      type: ChannelType.PrivateThread,
      permissionsFor: mock(() => permission(read)),
      members: {
        cache: { has: () => false },
        fetch: mock(async () => {
          throw new Error("not a member");
        }),
      },
    };

    expect(await canReadConversation(message(channel), {}, new DiscordRestBudget())).toBe(false);
  });

  test("accepts a private-thread participant or ManageThreads holder", async () => {
    const participantChannel = {
      type: ChannelType.PrivateThread,
      permissionsFor: mock(() => permission(read)),
      members: {
        cache: { has: () => false },
        fetch: mock(async (options: { member: string; force: true }) => {
          expect(options).toEqual({ member: "user", force: true });
          return {};
        }),
      },
    };
    expect(
      await canReadConversation(message(participantChannel), {}, new DiscordRestBudget()),
    ).toBe(true);

    const manageThreads = {
      type: ChannelType.PrivateThread,
      permissionsFor: mock((subject: unknown) =>
        subject === undefined
          ? permission(read)
          : permission([...read, PermissionFlagsBits.ManageThreads]),
      ),
      members: {
        cache: { has: () => false },
        fetch: mock(async () => {
          throw new Error("not called for ManageThreads");
        }),
      },
    };
    expect(await canReadConversation(message(manageThreads), {}, new DiscordRestBudget())).toBe(
      true,
    );
  });

  test("does not trust a stale private-thread cache when a forced fetch rejects", async () => {
    const channel = {
      type: ChannelType.PrivateThread,
      permissionsFor: mock(() => permission(read)),
      members: {
        cache: { has: () => true },
        fetch: mock(async () => {
          throw new Error("no longer a member");
        }),
      },
    };

    expect(await canReadConversation(message(channel), {}, new DiscordRestBudget())).toBe(false);
  });

  test("does not fetch private-thread membership after the REST budget is exhausted", async () => {
    const fetch = mock(async () => ({}));
    const channel = {
      type: ChannelType.PrivateThread,
      permissionsFor: mock(() => permission(read)),
      members: { fetch },
    };

    expect(await canReadConversation(message(channel), {}, new DiscordRestBudget(0))).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("checkPostAccess", () => {
  const { ViewChannel, SendMessages, SendMessagesInThreads, ManageThreads } = PermissionFlagsBits;

  function access(
    permissions: bigint,
    {
      type = ChannelType.GuildText,
      locked = false,
      timedOut = false,
      pending = false,
      threadMember = async (): Promise<unknown> => ({}),
    } = {},
  ): Promise<string> {
    return checkPostAccess(
      {
        type,
        locked,
        isThread: () => type !== ChannelType.GuildText,
        permissionsFor: () => new PermissionsBitField(permissions),
        members: { fetch: threadMember },
      } as unknown as GuildTextBasedChannel,
      { id: "1", pending, isCommunicationDisabled: () => timedOut } as unknown as GuildMember,
    );
  }

  const thread = { type: ChannelType.PublicThread };
  const privateThread = { type: ChannelType.PrivateThread };
  const inThread = ViewChannel | SendMessagesInThreads;

  test("posting needs the channel's own send permission, accepted rules, and no timeout", async () => {
    expect(await access(ViewChannel | SendMessages)).toBe("allowed");
    expect(await access(SendMessages)).toBe("denied");
    expect(await access(ViewChannel | SendMessagesInThreads)).toBe("denied");
    expect(await access(ViewChannel | SendMessages, { timedOut: true })).toBe("denied");
    expect(await access(ViewChannel | SendMessages, { pending: true })).toBe("denied");
  });

  test("a thread uses the thread permission, and a locked one needs Manage Threads", async () => {
    expect(await access(inThread, thread)).toBe("allowed");
    expect(await access(ViewChannel | SendMessages, thread)).toBe("denied");
    expect(await access(inThread, { ...thread, locked: true })).toBe("denied");
    expect(await access(inThread | ManageThreads, { ...thread, locked: true })).toBe("allowed");
  });

  test("a private thread needs membership, and an unanswered check is not a denial", async () => {
    const failing = (status: number) => async (): Promise<never> => {
      throw Object.assign(new Error("REST"), { status });
    };
    expect(await access(inThread, privateThread)).toBe("allowed");
    expect(await access(inThread, { ...privateThread, threadMember: failing(404) })).toBe("denied");
    expect(await access(inThread, { ...privateThread, threadMember: failing(500) })).toBe("failed");
  });
});

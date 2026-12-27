import { describe, expect, mock, spyOn, test } from "bun:test";
import { createReplyRecordCleanupHandlers } from "../../../../src/bot/events/replyRecordCleanup";
import { logger } from "../../../../src/utils/logger";

function service(): {
  deleteByGuild: ReturnType<typeof mock>;
  deleteByChannel: ReturnType<typeof mock>;
  deleteGuildsNotIn: ReturnType<typeof mock>;
} {
  return {
    deleteByGuild: mock(async () => 1),
    deleteByChannel: mock(async () => 1),
    deleteGuildsNotIn: mock(async () => 0),
  };
}

describe("reply record cleanup handlers", () => {
  test("deletes departed guild keys even if reply cleanup fails and never deletes user keys for a channel", async () => {
    const records = service();
    const apiKeys = {
      removeGuild: mock((_id: string) => {}),
      removeGuildsNotIn: mock((_ids: readonly string[]) => {}),
    };
    const handlers = createReplyRecordCleanupHandlers(records, undefined, apiKeys);
    records.deleteByGuild.mockRejectedValueOnce(new Error("fixture"));
    await expect(handlers.guildDelete({ id: "left" })).rejects.toThrow("fixture");
    expect(apiKeys.removeGuild).toHaveBeenCalledWith("left");
    await handlers.channelDelete({ id: "channel" });
    await handlers.reconcileGuilds(["kept"]);
    expect(apiKeys.removeGuild).toHaveBeenCalledTimes(1);
    expect(apiKeys.removeGuildsNotIn).toHaveBeenCalledWith(["kept"]);
  });
  test("deletes the MCP servers of departed guilds even if another cleanup fails", async () => {
    const records = service();
    const mcp = {
      deleteByGuild: mock((_id: string) => 2),
      deleteGuildsNotIn: mock((_ids: readonly string[]) => 0),
    };
    const handlers = createReplyRecordCleanupHandlers(
      records,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      mcp,
    );
    records.deleteByGuild.mockRejectedValueOnce(new Error("fixture"));
    await expect(handlers.guildDelete({ id: "left" })).rejects.toThrow("fixture");
    await handlers.channelDelete({ id: "channel" });
    await handlers.reconcileGuilds(["kept"]);
    expect(mcp.deleteByGuild.mock.calls).toEqual([["left"]]);
    expect(mcp.deleteGuildsNotIn.mock.calls).toEqual([[["kept"]]]);

    mcp.deleteByGuild.mockImplementationOnce(() => {
      throw new Error("locked");
    });
    await expect(handlers.guildDelete({ id: "left" })).rejects.toThrow("locked");
  });
  test("deletes cron jobs and proposals for removed guilds, channels and threads", async () => {
    const cron = {
      deleteByGuild: mock((_id: string) => 1),
      deleteByChannel: mock((_id: string) => 1),
      deleteGuildsNotIn: mock((_ids: readonly string[]) => 1),
    };
    const handlers = createReplyRecordCleanupHandlers(service(), cron);
    await handlers.guildDelete({ id: "guild" });
    await handlers.channelDelete({ id: "channel" });
    await handlers.threadDelete({ id: "thread" });
    await handlers.reconcileGuilds(["kept"]);
    expect(cron.deleteByGuild.mock.calls).toEqual([["guild"]]);
    expect(cron.deleteByChannel.mock.calls).toEqual([["channel"], ["thread"]]);
    expect(cron.deleteGuildsNotIn.mock.calls).toEqual([[["kept"]]]);
  });
  test("deletes the records of the guild left, the channel deleted, and the thread deleted", async () => {
    const deleter = service();
    const handlers = createReplyRecordCleanupHandlers(deleter);

    await handlers.guildDelete({ id: "guild-1" });
    await handlers.channelDelete({ id: "channel-1" });
    await handlers.threadDelete({ id: "thread-1" });

    expect(deleter.deleteByGuild.mock.calls).toEqual([["guild-1"]]);
    expect(deleter.deleteByChannel.mock.calls).toEqual([["channel-1"], ["thread-1"]]);
    expect(deleter.deleteGuildsNotIn).not.toHaveBeenCalled();
  });

  test("reconciles against every guild the client is in at startup", async () => {
    const deleter = service();
    const cron = {
      deleteByGuild: mock((_id: string) => 0),
      deleteByChannel: mock((_id: string) => 0),
      deleteGuildsNotIn: mock((_ids: readonly string[]) => 0),
    };
    const handlers = createReplyRecordCleanupHandlers(deleter, cron);

    await handlers.reconcileGuilds(
      new Map([
        ["a", {}],
        ["b", {}],
      ]).keys(),
    );

    expect(deleter.deleteGuildsNotIn.mock.calls).toEqual([[["a", "b"]]]);
    expect(cron.deleteGuildsNotIn.mock.calls).toEqual([[["a", "b"]]]);
  });
  test("both cleanup paths run even if either deletion fails", async () => {
    const deleter = service();
    const cron = {
      deleteByGuild: mock((_id: string) => 1),
      deleteByChannel: mock((_id: string) => 1),
      deleteGuildsNotIn: mock((_ids: readonly string[]) => 1),
    };
    const handlers = createReplyRecordCleanupHandlers(deleter, cron);
    deleter.deleteByGuild.mockImplementation(async () => {
      throw new Error("reply failure");
    });
    await expect(handlers.guildDelete({ id: "guild" })).rejects.toThrow("reply failure");
    expect(cron.deleteByGuild).toHaveBeenCalledWith("guild");
    cron.deleteByChannel.mockImplementation(() => {
      throw new Error("cron failure");
    });
    await expect(handlers.channelDelete({ id: "channel" })).rejects.toThrow("cron failure");
    expect(deleter.deleteByChannel).toHaveBeenCalledWith("channel");
  });
  test("logs the cron failure when both deletions fail", async () => {
    const deleter = service();
    deleter.deleteByGuild.mockImplementation(async () => {
      throw new Error("reply failure");
    });
    const cronError = new Error("cron failure");
    const cron = {
      deleteByGuild: mock((_id: string): number => {
        throw cronError;
      }),
      deleteByChannel: mock((_id: string) => 1),
      deleteGuildsNotIn: mock((_ids: readonly string[]) => 1),
    };
    const logged = spyOn(logger, "error").mockImplementation(() => {});
    try {
      const handlers = createReplyRecordCleanupHandlers(deleter, cron);
      await expect(handlers.guildDelete({ id: "guild" })).rejects.toThrow("reply failure");
      expect(logged).toHaveBeenCalledWith("Cron cleanup failed", {
        scope: "guild",
        id: "guild",
        error: cronError,
      });
    } finally {
      logged.mockRestore();
    }
  });

  test("passes only the deleted message IDs to the reports and to what waits, single and bulk", async () => {
    const reports = { deleteByPages: mock((_ids: readonly string[]) => 1) };
    const waiting = { delete: mock((_ids: readonly string[]) => {}) };
    const handlers = createReplyRecordCleanupHandlers(
      service(),
      undefined,
      undefined,
      reports,
      undefined,
      waiting,
    );

    await handlers.rawPacket({ t: "MESSAGE_DELETE", d: { id: "one", channel_id: "channel" } }, 0);
    await handlers.rawPacket({ t: "MESSAGE_DELETE_BULK", d: { ids: ["two", "three"] } }, 0);
    await handlers.rawPacket({ t: "MESSAGE_UPDATE", d: { id: "edited" } }, 0);
    await handlers.rawPacket({ t: null, d: null }, 0);

    expect(reports.deleteByPages.mock.calls).toEqual([[["one"]], [["two", "three"]]]);
    expect(waiting.delete.mock.calls).toEqual([[["one"]], [["two", "three"]]]);
  });

  test("deletes the records of a thread from the packet, which names uncached threads too", async () => {
    const deleter = service();
    const handlers = createReplyRecordCleanupHandlers(deleter);
    await handlers.rawPacket({ t: "THREAD_DELETE", d: { id: "archived", guild_id: "guild" } }, 0);
    expect(deleter.deleteByChannel.mock.calls).toEqual([["archived"]]);
  });

  test("a new session deletes the records of its shard's guilds missing from READY", async () => {
    const deleter = service();
    const cached: Record<number, string[]> = {
      0: ["kept", "left", "also-left"],
      1: ["other-shard"],
    };
    const handlers = createReplyRecordCleanupHandlers(
      deleter,
      undefined,
      undefined,
      undefined,
      (shardId) => cached[shardId] ?? [],
    );
    const guilds = [
      { id: "kept", unavailable: true },
      { id: "joined-meanwhile", unavailable: true },
    ];
    await handlers.rawPacket({ t: "READY", d: { guilds } }, 0);
    expect(deleter.deleteByGuild.mock.calls).toEqual([["left"], ["also-left"]]);
    expect(deleter.deleteGuildsNotIn).not.toHaveBeenCalled();
  });
});

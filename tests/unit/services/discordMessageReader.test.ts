import { expect, mock, test } from "bun:test";
import {
  DiscordMessageReader,
  DiscordRestBudget,
  toSearchParams,
} from "../../../src/services/discordMessageReader";

test("forwards an abort signal to Discord REST list and fetch calls", async () => {
  const rest = {
    get: mock(async () => []),
  };
  const reader = new DiscordMessageReader(rest);
  const signal = new AbortController().signal;

  await reader.list("channel", { before: "100", limit: 100 }, new DiscordRestBudget(), signal);
  await reader.fetch("channel", "100", new DiscordRestBudget(), signal);

  expect(rest.get).toHaveBeenNthCalledWith(
    1,
    expect.any(String),
    expect.objectContaining({ signal }),
  );
  expect(rest.get).toHaveBeenNthCalledWith(
    2,
    expect.any(String),
    expect.objectContaining({ signal }),
  );
});

test("an array in a query is sent as repeated keys", () => {
  expect(
    toSearchParams({ channel_id: ["1", "2"], limit: 25, include_nsfw: false }).toString(),
  ).toBe("channel_id=1&channel_id=2&limit=25&include_nsfw=false");
});

test("search flattens Discord's nested messages and keeps the threads and the total", async () => {
  const message = {
    id: "1",
    channel_id: "t",
    author: { id: "u", username: "u" },
    content: "x",
    timestamp: "2026-12-20T00:00:00Z",
  };
  const get = mock(async () => ({
    doing_deep_historical_index: false,
    total_results: 7,
    messages: [[message]],
    threads: [{ id: "t", type: 11, name: "topic", parent_id: "c" }],
  }));
  const signal = new AbortController().signal;
  const query = { content: "x", channel_id: ["c"] };
  const budget = new DiscordRestBudget();
  expect(await new DiscordMessageReader({ get }).search("guild", query, budget, signal)).toEqual({
    status: "ok",
    messages: [message] as never,
    threads: [{ id: "t", type: 11, name: "topic", parent_id: "c" }],
    total: 7,
  });
  expect(get).toHaveBeenCalledWith("/guilds/guild/messages/search", { query, signal });
  expect(budget.used).toBe(1);
});

test.each([
  [{ code: 110000, message: "Index not yet available", retry_after: 3 }, "not-ready"],
  [{ messages: [] }, "failed"],
  [null, "failed"],
])("search answers %j with %s", async (body, status) => {
  const reader = new DiscordMessageReader({ get: async () => body });
  expect(await reader.search("guild", {}, new DiscordRestBudget())).toMatchObject({
    status,
    ...(status === "not-ready" && { retryAfterSeconds: 3 }),
  });
});

test.each([
  [403, "forbidden"],
  [500, "failed"],
])("search turns HTTP %p into %s", async (httpStatus, status) => {
  const reader = new DiscordMessageReader({
    get: async () => {
      throw { status: httpStatus };
    },
  });
  expect(await reader.search("guild", {}, new DiscordRestBudget())).toEqual({ status } as never);
});

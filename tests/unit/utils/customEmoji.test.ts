import { expect, mock, test } from "bun:test";
import type { Guild } from "discord.js";
import { createGuildEmojiCache, readEmojiShortcode } from "../../../src/utils/customEmoji";
import { linkMessageRefsWithPositions } from "../../../src/utils/messageRefLinks";

test("uses standalone guild shortcodes while preserving code, Discord markup, and URL destinations", () => {
  const emojis = [
    { id: "101", name: "ok", animated: false },
    { id: "102", name: "dance", animated: true },
  ];
  const protectedText = [
    "`:ok:` and `` `:ok:` ``",
    "```js\n:ok:\n```",
    "~~~\n:ok:\n~~~",
    "<:ok:201> <a:dance:202> <@301> <t:123:R> </ok:401>",
    "https://example.org/:ok: <https://example.org/:ok:>",
    "a:ok: :ok:_ :ok:9 :missing: \\:ok:",
  ].join("\n");
  const input = `${protectedText}\n:ok:、:dance: [:ok:](https://example.org/:ok:) :ok`;
  const result = linkMessageRefsWithPositions(
    input,
    () => undefined,
    (text, cursor) => readEmojiShortcode(text, cursor, emojis),
  );
  expect(result.text).toBe(
    `${protectedText}\n<:ok:101>、<a:dance:102> [<:ok:101>](https://example.org/:ok:) :ok`,
  );
  expect(result.replacements.map(({ start, end }) => input.slice(start, end))).toEqual([
    ":ok:",
    ":dance:",
    ":ok:",
  ]);
});

test("shares a REST snapshot for five minutes and limits the list after applying availability and bot roles", async () => {
  const fetch = mock(async () => [
    { id: "1", name: "off", available: false, _roles: [] },
    { id: "2", name: "restricted", available: true, _roles: ["other"] },
    { id: "3", name: "allowed", available: true, _roles: ["bot-role"] },
    { id: "4", name: "allowed", available: true, _roles: [] },
    ...Array.from({ length: 51 }, (_, index) => ({
      id: `${index + 5}`,
      name: `emoji${index}`,
      _roles: [],
    })),
  ]);
  const guild = {
    emojis: { fetch, cache: new Map([["0", { name: "gateway" }]]) },
    members: { me: { roles: { cache: new Set(["bot-role"]) } } },
  } as unknown as Guild;
  let now = 100;
  const load = createGuildEmojiCache(() => now);
  const first = load(guild);
  expect(load(guild)).toBe(first);
  const list = await first;
  expect(list).toHaveLength(50);
  expect(list[0]).toEqual({ id: "3", name: "allowed", animated: false });
  expect(list.at(-1)?.name).toBe("emoji48");
  now += 299_999;
  expect(await load(guild)).toBe(list);
  expect(fetch).toHaveBeenCalledTimes(1);
  now++;
  expect(await load(guild)).not.toBe(list);
  expect(fetch).toHaveBeenCalledTimes(2);
});

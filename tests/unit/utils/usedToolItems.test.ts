import { expect, test } from "bun:test";
import {
  buildUsedToolItems,
  usedToolsBudget,
  usedToolsReserve,
} from "../../../src/utils/usedToolItems";

test("an oversized first result can use the space left by a short call", () => {
  const calls = [
    { name: "a/read", args: {}, result: "x".repeat(1000) },
    { name: "b/read", args: {}, result: "ok" },
  ];
  const room = usedToolsReserve(calls);
  const items = buildUsedToolItems(calls, room);
  expect(items[0]?.text).toContain("x".repeat(850));
  expect(usedToolsBudget(items).chars).toBeLessThanOrEqual(room.chars);
  expect(usedToolsBudget(items).bytes).toBeLessThanOrEqual(room.bytes);
});

test("short calls leave room for a longer result in either order", () => {
  const long = { name: "a/read", args: {}, result: "あ".repeat(700) };
  const short = { name: "b/read", args: {}, result: "ok" };
  for (const calls of [
    [long, short],
    [short, long],
  ]) {
    const items = buildUsedToolItems(calls, usedToolsReserve(calls));
    expect(items.map((item) => item.label)).toEqual(calls.map((call) => call.name));
    expect(items.find((item) => item.label === long.name)?.text).toContain(long.result);
  }
});

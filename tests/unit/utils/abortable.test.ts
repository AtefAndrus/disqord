import { describe, expect, test } from "bun:test";
import { abortable } from "../../../src/utils/abortable";

describe("abortable", () => {
  test("settles as the work does while nothing aborts", async () => {
    const { signal } = new AbortController();
    expect(await abortable(Promise.resolve(1), signal)).toBe(1);
    expect(await abortable(Promise.resolve(2), undefined)).toBe(2);
    await expect(abortable(Promise.reject(new Error("work")), signal)).rejects.toThrow("work");
  });

  test("rejects at the abort, and takes a later rejection of the work", async () => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown): void => void unhandled.push(reason);
    process.on("unhandledRejection", listener);
    try {
      for (const abortFirst of [true, false]) {
        const controller = new AbortController();
        const work = Promise.withResolvers<never>();
        if (abortFirst) controller.abort(new Error("stopped"));
        const pending = abortable(work.promise, controller.signal);
        controller.abort(new Error("stopped"));
        await expect(pending).rejects.toThrow("stopped");
        work.reject(new Error("late"));
        await Bun.sleep(5);
      }
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", listener);
    }
  });
});

import { jest } from "bun:test";

/**
 * Runs `run` on Bun's fake timers and moves the clock to the next timer only once the code has
 * nothing left to do but wait, so that a loaded machine cannot change which of two timers comes
 * first. `setTimeout`, `Bun.sleep`, `AbortSignal.timeout`, `Date`, and `performance.now` follow
 * this clock. The code may wait only for timers and promises: real I/O counts as waiting forever.
 */
export async function onFakeClock<T>(run: () => Promise<T>): Promise<T> {
  jest.useFakeTimers();
  try {
    let settled = false;
    const result = run();
    const settle = (): void => {
      settled = true;
    };
    result.then(settle, settle);
    while (true) {
      // Bun leaves setImmediate real, and it runs after every microtask.
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (settled) return await result;
      if (jest.getTimerCount() === 0) throw new Error("Nothing is left that could end the wait");
      jest.advanceTimersToNextTimer();
    }
  } finally {
    jest.useRealTimers();
  }
}

import { afterAll, beforeAll } from "vitest";

const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;

function define<K extends "requestAnimationFrame" | "cancelAnimationFrame">(
  key: K,
  value: Window[K],
): void {
  Object.defineProperty(window, key, { configurable: true, writable: true, value });
}

/**
 * Runs the suite's animation frames on the real clock. jsdom schedules frames
 * with `setTimeout`, so a suite that fakes only `setTimeout` would otherwise
 * freeze every frame it waits for.
 */
export function useRealAnimationFrames(): void {
  const originalRequest = window.requestAnimationFrame;
  const originalCancel = window.cancelAnimationFrame;
  const pending = new Map<number, ReturnType<typeof setTimeout>>();
  let lastHandle = 0;

  beforeAll(() => {
    define("requestAnimationFrame", (callback) => {
      const handle = ++lastHandle;
      pending.set(
        handle,
        realSetTimeout(() => {
          pending.delete(handle);
          callback(performance.now());
        }, 1000 / 60),
      );
      return handle;
    });
    define("cancelAnimationFrame", (handle) => {
      realClearTimeout(pending.get(handle));
      pending.delete(handle);
    });
  });

  afterAll(() => {
    for (const timer of pending.values()) realClearTimeout(timer);
    // A test may have left its own read-only stub behind, so redefine both.
    define("requestAnimationFrame", originalRequest);
    define("cancelAnimationFrame", originalCancel);
  });
}

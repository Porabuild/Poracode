import { act } from "@testing-library/react";
import { vi } from "vitest";

export interface FakeFrameClock {
  flushFrame: (now: number) => void;
  hasPending: () => boolean;
  frameCount: () => number;
  timerCount: () => number;
  rafCallCount: () => number;
}

/**
 * Installs synchronized virtual `requestAnimationFrame` and `setTimeout` stubs
 * for streaming tests that drive frame cadence deterministically.
 */
export function installFakeFrameClock(): FakeFrameClock {
  let nextFrameId = 1;
  let nextTimerId = 1;
  let virtualNow = 0;
  let rafCalls = 0;
  const frames = new Map<number, FrameRequestCallback>();
  const timers = new Map<number, { dueAt: number; callback: () => void }>();

  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    const id = nextFrameId;
    nextFrameId += 1;
    rafCalls += 1;
    frames.set(id, callback);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    frames.delete(id);
  });
  vi.stubGlobal("setTimeout", (callback: () => void, delayMs = 0) => {
    const id = nextTimerId;
    nextTimerId += 1;
    timers.set(id, { dueAt: virtualNow + Math.max(0, delayMs), callback });
    return id;
  });
  vi.stubGlobal("clearTimeout", (id: number) => {
    timers.delete(id);
  });

  return {
    flushFrame(now: number) {
      virtualNow = now;
      const dueTimers: Array<() => void> = [];
      for (const [id, entry] of timers) {
        if (entry.dueAt <= now) {
          timers.delete(id);
          dueTimers.push(entry.callback);
        }
      }
      if (dueTimers.length > 0) {
        act(() => {
          for (const callback of dueTimers) callback();
        });
      }
      const pending = [...frames.values()];
      frames.clear();
      act(() => {
        for (const callback of pending) callback(now);
      });
    },
    hasPending: () => frames.size > 0 || timers.size > 0,
    frameCount: () => frames.size,
    timerCount: () => timers.size,
    rafCallCount: () => rafCalls,
  };
}

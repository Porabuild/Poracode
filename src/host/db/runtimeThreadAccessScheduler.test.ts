import { afterEach, describe, expect, it, vi } from "vitest";
import { RuntimeThreadAccessScheduler } from "./runtimeThreadAccessScheduler";

afterEach(() => {
  vi.useRealTimers();
});

describe("runtime thread access availability", () => {
  it("reports released slots while queued mutations still acquire their own gate", async () => {
    const available = vi.fn<(threadId: string) => void>();
    const scheduler = new RuntimeThreadAccessScheduler({ onThreadAccessAvailable: available });
    const fence = scheduler.beginFence("a", 0, 1);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const mutation = scheduler.runMutation("a", "truncate", () => held);
    scheduler.settleFence(fence);
    expect(available).toHaveBeenCalledExactlyOnceWith("a");
    await Promise.resolve();
    release();
    await mutation;
    expect(available.mock.calls).toEqual([["a"], ["a"]]);
    scheduler.dispose();
  });

  it("wakes after an owner releases even when a bounded mutation waiter expired", async () => {
    vi.useFakeTimers();
    const available = vi.fn<(threadId: string) => void>();
    const scheduler = new RuntimeThreadAccessScheduler({
      onThreadAccessAvailable: available,
      mutationDeadlineMs: 10,
      fenceMaxHoldMs: 100,
    });
    const fence = scheduler.beginFence("a", 0, 1);
    const refusal = scheduler
      .runMutation("a", "truncate", () => {})
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(11);
    expect(await refusal).toMatchObject({ name: "RuntimePersistenceBusyError" });
    expect(available).toHaveBeenCalledExactlyOnceWith("a");
    scheduler.settleFence(fence);
    expect(available.mock.calls).toEqual([["a"], ["a"]]);
    scheduler.dispose();
  });

  it("does not wake retired listeners during scheduler disposal", () => {
    const available = vi.fn<(threadId: string) => void>();
    const scheduler = new RuntimeThreadAccessScheduler({ onThreadAccessAvailable: available });
    scheduler.beginFence("a", 0, 1);
    scheduler.dispose();
    expect(available).not.toHaveBeenCalled();
    expect(scheduler.waiterCount()).toBe(0);
  });
});

describe("RuntimeThreadAccessScheduler", () => {
  describe("tryRunMutationSync", () => {
    it("refuses while a fence holds the thread, then runs once after it settles", async () => {
      const scheduler = new RuntimeThreadAccessScheduler();
      try {
        const fence = scheduler.beginFence("a", 0, 1);
        const turn = await scheduler.waitFenceTurn(fence);
        expect(turn).toEqual({ kind: "granted" });

        const operation = vi.fn<() => string>(() => "truncated");
        expect(scheduler.tryRunMutationSync("a", "truncate", operation)).toEqual({
          granted: false,
        });
        expect(operation).not.toHaveBeenCalled();

        scheduler.settleFence(fence);
        expect(scheduler.tryRunMutationSync("a", "truncate", operation)).toEqual({
          granted: true,
          value: "truncated",
        });
        expect(operation).toHaveBeenCalledTimes(1);
      } finally {
        scheduler.dispose();
      }
    });
  });
});

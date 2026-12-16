import { afterEach, describe, expect, it, vi } from "vitest";
import type { RuntimeEvent } from "@/shared/contracts";
import { estimateRuntimeEventBytes } from "@/shared/runtimeEventSize";
import { RuntimePersistenceController, classifyStorageError } from "./runtimePersistenceController";
import {
  RuntimePersistenceDegradedError,
  RuntimePersistenceDrainIncompleteError,
} from "./runtimePersistenceTypes";
import {
  RuntimeWriteQueue,
  type RuntimeAsyncWriteFlush,
  type RuntimeWriteBatch,
  type RuntimeWriteFlush,
} from "./runtimeWriteQueue";

function delta(text: string, itemId = "a"): RuntimeEvent {
  return {
    type: "content.delta",
    threadId: "t1",
    itemId,
    stream: "command_output",
    delta: text,
  } as RuntimeEvent;
}

function sqliteError(code: string): Error {
  return Object.assign(new Error(code), { code });
}

afterEach(() => {
  vi.useRealTimers();
});

describe("classifyStorageError", () => {
  it("maps SQLite failure codes to the retryable/storage/fatal classes", () => {
    expect(classifyStorageError(sqliteError("SQLITE_BUSY"))).toBe("retryable");
    expect(classifyStorageError(sqliteError("SQLITE_LOCKED"))).toBe("retryable");
    expect(classifyStorageError(sqliteError("SQLITE_FULL"))).toBe("storage");
    expect(classifyStorageError(sqliteError("SQLITE_IOERR_WRITE"))).toBe("storage");
    expect(classifyStorageError(sqliteError("SQLITE_READONLY"))).toBe("storage");
    expect(classifyStorageError(sqliteError("SQLITE_CANTOPEN"))).toBe("storage");
    expect(classifyStorageError(sqliteError("SQLITE_CORRUPT"))).toBe("fatal");
    expect(classifyStorageError(sqliteError("SQLITE_NOTADB"))).toBe("fatal");
    // Unknown non-SQLite errors degrade (visible, retried, survivable): a
    // classification mapping bug must never permanently wedge admission.
    expect(classifyStorageError(new Error("unknown"))).toBe("storage");
  });
});

describe("RuntimePersistenceController state machine", () => {
  it("yields a large-delta backlog between bounded commits without losing admissions", async () => {
    const maxCommitBytes = 256 * 1024;
    const eventBytes = 32 * 1024;
    const coalescedThreadId = "large-7";
    const streamChunks = Array.from({ length: 12 }, (_, order) =>
      `${order}:`.padEnd(64 * 1024, "x"),
    );
    const writes: number[] = [];
    const expected = new Map<string, RuntimeEvent[]>();
    const written = new Map<string, RuntimeEvent[]>();
    const observation = Promise.withResolvers<ReturnType<RuntimePersistenceController["sample"]>>();
    let probe: ReturnType<typeof setImmediate> | undefined;
    const recordCommit = (batches: readonly RuntimeWriteBatch[]) => {
      let bytes = 0;
      for (const { threadId, events } of batches) {
        const rows = written.get(threadId) ?? [];
        for (const event of events) {
          rows.push({ ...event });
          bytes += estimateRuntimeEventBytes(event);
        }
        written.set(threadId, rows);
      }
      writes.push(bytes);
      if (writes.length === 1) {
        // Start after storage has received its first commit, and sample after
        // the queue acknowledges it and the scheduler gives Node a turn.
        probe = setImmediate(() => observation.resolve(controller.sample()));
      }
    };
    const controller = new RuntimePersistenceController({
      write: (threadId, events) => recordCommit([{ threadId, events }]),
      atomicBatchWriter: (batches) => {
        recordCommit(batches);
        return { kind: "committed" };
      },
      // Exercise byte-bounded commits on real Node turns without a wall-clock
      // stall consuming the planning budget before the first write.
      now: () => 1_000,
      flushIntervalMs: 60_000,
    });
    try {
      for (let index = 0; index < 8; index += 1) {
        const threadId = `large-${index}`;
        const events =
          threadId === coalescedThreadId
            ? streamChunks.map((text) => ({ ...delta(text), threadId }))
            : Array.from({ length: 12 }, (_, order) => {
                const itemId = `${threadId}-${order}`;
                const event = { ...delta(itemId, itemId), threadId };
                // Fill a whole number of events per budget, including envelope bytes.
                return {
                  ...event,
                  delta: itemId + "x".repeat(eventBytes - estimateRuntimeEventBytes(event)),
                };
              });
        if (threadId !== coalescedThreadId) {
          expected.set(
            threadId,
            events.map((event) => ({ ...event })),
          );
        }
        expect(controller.admit(threadId, events)).toMatchObject({
          kind: "accepted",
          acceptedEvents: 12,
        });
      }
      const sample = await observation.promise;
      expect(sample.committedThroughPersistSeq).toBeGreaterThan(0);
      expect(
        sample.pendingEvents,
        "scheduler yielded with accepted events still queued",
      ).toBeGreaterThan(0);
      expect(Math.max(...writes)).toBeLessThanOrEqual(maxCommitBytes);
      expect(controller.shutdown()).toEqual({ kind: "drained", committedThroughPersistSeq: 96 });
      expect(controller.sample()).toMatchObject({
        admittedEvents: 96,
        refusedEvents: 0,
        pendingEvents: 0,
        committedThroughPersistSeq: 96,
      });
      // Repeated deltas on one item may be coalesced by the real queue.
      const streamText = (written.get(coalescedThreadId) ?? [])
        .map((event) => {
          if (event.type !== "content.delta") throw new Error("Expected a written content delta");
          expect(event).toEqual({ ...delta(event.delta), threadId: coalescedThreadId });
          return event.delta;
        })
        .join("");
      expect(streamText).toBe(streamChunks.join(""));
      written.delete(coalescedThreadId);
      expect(written).toEqual(expected);
    } finally {
      if (probe !== undefined) clearImmediate(probe);
      controller.stopTimers();
    }
  });

  it("enters degraded after the retryable failure threshold and emits pause", () => {
    let nowMs = 1_000;
    const signals: string[] = [];
    const controller = new RuntimePersistenceController({
      write: () => {
        throw sqliteError("SQLITE_BUSY");
      },
      now: () => nowMs,
      flushIntervalMs: 60_000,
      onSignal: (signal) =>
        signals.push(`${signal.kind}:${"reason" in signal ? signal.reason : ""}`),
    });

    controller.admit("t1", [delta("x")]);
    controller.barrier("t1");
    expect(controller.getState()).toBe("healthy");
    controller.barrier("t1");
    expect(controller.getState()).toBe("healthy");
    controller.barrier("t1");
    expect(controller.getState()).toBe("degraded");
    expect(signals.at(-1)).toBe("pause:storage");
  });

  it("enters degraded immediately on a storage-class error and recovers after the stable window", () => {
    let nowMs = 1_000;
    let fail = true;
    const signals: string[] = [];
    const controller = new RuntimePersistenceController({
      write: () => {
        if (fail) throw sqliteError("SQLITE_FULL");
      },
      now: () => nowMs,
      flushIntervalMs: 60_000,
      recoverAfterMs: 2_000,
      onSignal: (signal) => signals.push(signal.kind),
    });

    controller.admit("t1", [delta("x")]);
    const degraded = controller.barrier("t1");
    expect(degraded.kind).toBe("degraded");
    expect(controller.getState()).toBe("degraded");
    expect(signals).toContain("pause");

    fail = false;
    nowMs += 1_000;
    expect(controller.barrier("t1").kind).toBe("committed");
    expect(controller.getState()).toBe("degraded");
    nowMs += 2_000;
    expect(controller.barrier("t1").kind).toBe("committed");
    expect(controller.getState()).toBe("healthy");
    expect(signals.at(-1)).toBe("resume");
  });

  it("enters refusing on a fatal class and never auto-recovers", () => {
    const signals: string[] = [];
    const controller = new RuntimePersistenceController({
      write: () => {
        throw sqliteError("SQLITE_CORRUPT");
      },
      flushIntervalMs: 60_000,
      onSignal: (signal) => signals.push(signal.kind),
    });
    controller.admit("t1", [delta("x")]);
    expect(controller.barrier("t1").kind).toBe("degraded");
    expect(controller.getState()).toBe("refusing");
    expect(signals).toContain("stop");

    const refused = controller.admit("t2", [delta("y")]);
    expect(refused).toMatchObject({ kind: "refused", reason: "degraded" });
  });

  it("refuses admission at the hard cap and raises stop without dropping accepted events", () => {
    const signals: string[] = [];
    const controller = new RuntimePersistenceController({
      write: () => undefined,
      bounds: {
        maxPendingEventsGlobal: 2,
        maxPendingBytesGlobal: 1_000_000,
        maxPendingEventsPerThread: 2,
        maxPendingBytesPerThread: 1_000_000,
      },
      capacityRelief: false,
      flushIntervalMs: 60_000,
      onSignal: (signal) => signals.push(signal.kind),
    });

    expect(controller.admit("t1", [delta("1"), delta("2")]).kind).toBe("accepted");
    const refused = controller.admit("t2", [delta("3")]);
    expect(refused.kind).toBe("refused");
    expect(controller.getState()).toBe("refusing");
    expect(signals.at(-1)).toBe("stop");
    // Accepted events stay resident for the retry/drain path.
    expect(controller.pendingStats().events).toBe(2);
  });

  it("keeps control writes serviceable while canonical admission is refused", () => {
    const controller = new RuntimePersistenceController({
      write: () => undefined,
      bounds: {
        maxPendingEventsGlobal: 1,
        maxPendingBytesGlobal: 1_000_000,
        maxPendingEventsPerThread: 1,
        maxPendingBytesPerThread: 1_000_000,
      },
      capacityRelief: false,
      flushIntervalMs: 60_000,
    });
    controller.admit("t1", [delta("1")]);
    expect(controller.admit("t2", [delta("2")]).kind).toBe("refused");
    expect(controller.getState()).toBe("refusing");

    // Stop/interrupt-style control writes do not queue canonical events, so
    // they stay serviceable under a saturated or degraded persistence path.
    let controlRan = false;
    const result = controller.runControlWrite(() => {
      controlRan = true;
    });
    expect(result.ok).toBe(true);
    expect(controlRan).toBe(true);
  });

  it("raises pause at the soft watermark and resume once below the low watermark", () => {
    const signals: Array<{ kind: string; reason?: string }> = [];
    const controller = new RuntimePersistenceController({
      write: () => undefined,
      bounds: {
        maxPendingEventsGlobal: 10,
        maxPendingBytesGlobal: 1_000_000,
        maxPendingEventsPerThread: 10,
        maxPendingBytesPerThread: 1_000_000,
      },
      flushIntervalMs: 60_000,
      onSignal: (signal) => signals.push(signal),
    });
    controller.admit("t1", [
      delta("1"),
      delta("2"),
      delta("3"),
      delta("4"),
      delta("5"),
      delta("6"),
    ]);
    expect(signals.at(-1)).toMatchObject({ kind: "pause", reason: "watermark" });
    expect(controller.barrier("t1").kind).toBe("committed");
    expect(signals.at(-1)).toMatchObject({ kind: "resume", reason: "watermark-cleared" });
  });

  it("escalates age past half the cap to pause and past the cap to stop", () => {
    vi.useFakeTimers();
    let nowMs = 1_000;
    const signals: Array<{ kind: string; reason?: string }> = [];
    const controller = new RuntimePersistenceController({
      write: () => undefined,
      bounds: { maxPendingAgeMs: 1_000 },
      capacityRelief: false,
      flushIntervalMs: 60_000,
      now: () => nowMs,
      onSignal: (signal) => signals.push(signal),
    });
    controller.admit("t1", [delta("x")]);
    nowMs += 600;
    // A no-op control write triggers the same classification path as a tick.
    controller.runControlWrite(() => undefined);
    expect(signals.at(-1)).toMatchObject({ kind: "pause", reason: "age" });

    nowMs += 1_000;
    const refused = controller.admit("t2", [delta("y")]);
    expect(refused.kind).toBe("refused");
    expect(controller.getState()).toBe("refusing");
    expect(signals.at(-1)).toMatchObject({ kind: "stop", reason: "age" });
  });

  it("resumes scheduled persistence after the first planning budget elapses", async () => {
    vi.useFakeTimers();
    let clockOffsetMs = 0;
    const now = () => Date.now() + clockOffsetMs;
    const flushBudgeted = RuntimeWriteQueue.prototype.flushBudgeted;
    const firstFlush = vi
      .spyOn(RuntimeWriteQueue.prototype, "flushBudgeted")
      .mockImplementationOnce(function (this: RuntimeWriteQueue, options) {
        let clockReads = 0;
        return flushBudgeted.call(this, {
          ...options,
          now: () => {
            // Advance the virtual clock's accounting past 2 ms between the
            // first planner's start and its first deadline check.
            if (++clockReads === 2) clockOffsetMs += 3;
            return now();
          },
        });
      });
    const write = vi.fn<RuntimeWriteFlush>();
    const controller = new RuntimePersistenceController({ now, write });
    const events = Array.from({ length: 3 }, (_, index) =>
      delta(String(index).padEnd(96 * 1024, "x"), String(index)),
    );
    try {
      expect(controller.admit("t1", events)).toMatchObject({ kind: "accepted", acceptedEvents: 3 });
      // Allow the default 250 ms retry and one virtual tick per continuation.
      // A scheduler that commits on the first pass may finish sooner.
      await vi.advanceTimersByTimeAsync(253);
      expect(clockOffsetMs).toBe(3);
      expect(
        controller.sample(),
        "scheduled work completed without another producer",
      ).toMatchObject({
        admittedEvents: 3,
        refusedEvents: 0,
        pendingEvents: 0,
        committedThroughPersistSeq: 3,
      });
      expect(
        write.mock.calls.flatMap(([threadId, batch]) =>
          batch.map((event) => ({ threadId, event })),
        ),
      ).toEqual(events.map((event) => ({ threadId: "t1", event })));
    } finally {
      controller.stopTimers();
      firstFlush.mockRestore();
    }
  });
});

describe("RuntimePersistenceController native rebases", () => {
  it.each([true, false])(
    "preserves arrivals and later fences across a native receipt (applied=%s)",
    async (applied) => {
      const write = vi.fn<RuntimeWriteFlush>();
      const queue = new RuntimeWriteQueue(write);
      const before = delta("before");
      const after = delta("after");
      queue.enqueue("t1", [before]);
      const finish = queue.beginRebase("t1");
      queue.enqueue("t1", [after]);
      const pin = queue.pinThread("t1");
      queue.enqueue("t1", [delta("later")]);
      expect(queue.flushThread("t1").kind).toBe("empty");
      expect(write).not.toHaveBeenCalled();
      expect(finish(applied)).toBe(applied ? 1 : 0);
      expect(queue.pinnedThrough("t1")).toBe(pin);
      expect(queue.pendingEvents()).toBe(applied ? 2 : 3);
      queue.flushThread("t1");
      expect(write.mock.calls[0]?.[1]).toEqual([delta(applied ? "after" : "beforeafter")]);
      queue.releasePin("t1");
      queue.flushThread("t1");
      expect(write.mock.calls[1]?.[1]).toEqual([delta("later")]);
      expect(queue.pendingBytes()).toBe(0);
    },
  );
  it("invalidates only leases issued before a successful rebase", () => {
    const queue = new RuntimeWriteQueue(() => undefined);
    const bytes = estimateRuntimeEventBytes(delta("abc"));
    const reserve = () => {
      const lease = queue.reserveAdmission("t1", {
        eventCount: 1,
        eventBytes: bytes,
        maxEventBytes: bytes,
      });
      if (lease.kind !== "granted") throw new Error("unexpected refusal");
      return lease.reservation.id;
    };
    const early = reserve();
    const finish = queue.beginRebase("t1");
    const late = reserve();
    finish(true);
    expect(queue.prepareReservedAdmission("t1", early, [delta("abc")])).toBeFalsy();
    expect(queue.prepareReservedAdmission("t1", late, [delta("abc")])?.()).toMatchObject({
      kind: "accepted",
    });
  });
  it("keeps new gap evidence when a second refusal arrives during native reset", async () => {
    const controller = new RuntimePersistenceController({
      write: () => undefined,
      bounds: { maxPendingEventsPerThread: 1 },
      capacityRelief: false,
      flushIntervalMs: 60_000,
    });
    const posted = Promise.withResolvers<void>();
    const receipt = Promise.withResolvers<void>();
    try {
      controller.admit("t1", [delta("kept")]);
      expect(controller.admit("t1", [delta("gap")]).kind).toBe("refused");
      const reset = controller.runNativeRebase("t1", "reset", () => {
        posted.resolve();
        return receipt.promise;
      });
      await posted.promise;
      expect(controller.admit("t1", [delta("new gap")]).kind).toBe("refused");
      receipt.resolve();
      await reset;
      expect(controller.getContamination("t1")).not.toBeNull();
      expect(controller.hasPending("t1")).toBe(false);
    } finally {
      controller.stopTimers();
    }
  });
  it("keeps contaminated events after rollback and clears them only after a receipt", async () => {
    const changed = vi.fn<(id: string) => void>();
    const controller = new RuntimePersistenceController({
      write: () => undefined,
      onAuthoritativeHistoryChanged: changed,
      bounds: { maxPendingEventsPerThread: 1 },
      capacityRelief: false,
      flushIntervalMs: 60_000,
    });
    try {
      controller.admit("t1", [delta("kept"), delta("refused")]);
      await expect(
        controller.runNativeRebase("t1", "reset", async () => {
          throw new Error("rolled back");
        }),
      ).rejects.toThrow("rolled back");
      expect(controller.getContamination("t1")).not.toBeNull();
      expect(controller.hasPending("t1")).toBe(true);
      expect(changed).not.toHaveBeenCalled();
      await controller.runNativeRebase("t1", "reset", async () => undefined);
      expect(controller.getContamination("t1")).toBeNull();
      expect(controller.hasPending("t1")).toBe(false);
      expect(changed).toHaveBeenCalledExactlyOnceWith("t1");
    } finally {
      controller.stopTimers();
    }
  });
});

describe("RuntimePersistenceController mutation contract", () => {
  it("notifies history observers only after an authoritative mutation applies", async () => {
    const changed = vi.fn<(threadId: string) => void>();
    const controller = new RuntimePersistenceController({
      write: () => undefined,
      onAuthoritativeHistoryChanged: changed,
      flushIntervalMs: 60_000,
    });
    for (const kind of ["reset", "replace", "truncate", "delete"] as const) {
      await controller.runThreadMutation("t1", kind, () => undefined);
    }
    expect(changed.mock.calls).toEqual(Array.from({ length: 4 }, () => ["t1"]));
    await expect(
      controller.runThreadMutation("t1", "reset", () => {
        throw new Error("Failed mutation");
      }),
    ).rejects.toThrow("Failed mutation");
    await expect(
      controller.runThreadMutation("t1", "reset", (async () => undefined) as unknown as () => void),
    ).rejects.toThrow(
      new Error(
        "Runtime thread mutation callbacks must be synchronous; an async callback would supersede events admitted during its await.",
      ),
    );
    expect(changed).toHaveBeenCalledTimes(4);
    controller.discard("t1");
    expect(changed).toHaveBeenCalledTimes(5);
  });

  it("refuses an async mutation result instead of superseding admitted events", async () => {
    const controller = new RuntimePersistenceController({
      write: () => undefined,
      bounds: { maxPendingEventsPerThread: 1 },
      capacityRelief: false,
      flushIntervalMs: 60_000,
    });
    controller.admit("t1", [delta("kept")]);
    expect(controller.admit("t1", [delta("refused")])).toMatchObject({
      kind: "refused",
      scope: "thread",
    });
    expect(controller.getContamination("t1")).not.toBeNull();

    let callbackRan = false;
    await expect(
      controller.runThreadMutation("t1", "reset", () => {
        callbackRan = true;
        return Promise.resolve() as unknown as void;
      }),
    ).rejects.toThrow(
      new Error(
        "Runtime thread mutation callbacks must be synchronous; an async result would supersede events admitted during its await.",
      ),
    );
    expect(callbackRan).toBe(true);
    // Refused before `supersedePendingPrefix`: the admitted prefix and the
    // contamination are untouched, and no accepted event was superseded.
    expect(controller.getContamination("t1")).not.toBeNull();
    expect(controller.hasPending("t1")).toBe(true);
    expect(controller.sample().supersededAcceptedEvents).toBe(0);

    // An `async` callback is refused before it runs at all. The cast bypasses
    // the compile-time `SynchronousMutationCallback` forbid on purpose: the
    // runtime check must hold for untyped/JavaScript callers too.
    let asyncCallbackRan = false;
    await expect(
      controller.runThreadMutation("t1", "reset", (async () => {
        asyncCallbackRan = true;
      }) as unknown as () => void),
    ).rejects.toThrow(
      new Error(
        "Runtime thread mutation callbacks must be synchronous; an async callback would supersede events admitted during its await.",
      ),
    );
    expect(asyncCallbackRan).toBe(false);
    expect(controller.getContamination("t1")).not.toBeNull();
    expect(controller.hasPending("t1")).toBe(true);
    expect(controller.sample().supersededAcceptedEvents).toBe(0);
  });

  it("rejects an async mutation callback at the type level", () => {
    const localController = new RuntimePersistenceController({
      write: () => undefined,
      flushIntervalMs: 60_000,
    });
    const asyncCallback = async () => undefined;
    // The callback parameter collapses a promise result to `never`, so an
    // async callback is a compile error (the `@ts-expect-error` is consumed).
    // @ts-expect-error -- async mutation callbacks are forbidden by the type
    const rejected: Parameters<typeof localController.runThreadMutation<Promise<void>>>[2] =
      asyncCallback;
    expect(rejected).toBe(asyncCallback);
  });
});

describe("RuntimePersistenceController control-op exhaustion", () => {
  it("communicates an exhausted control retry through health state and a loud diagnostic", async () => {
    vi.useFakeTimers();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const controller = new RuntimePersistenceController({
        write: () => undefined,
        flushIntervalMs: 10,
        recoverAfterMs: 60_000,
      });
      expect(
        controller.enqueueControlOperation({
          describe: "thread-state t1",
          run: () => {
            throw sqliteError("SQLITE_FULL");
          },
        }),
      ).toBe("accepted");
      await vi.advanceTimersByTimeAsync(2_000);
      // The bounded retry is exhausted: the operation is dropped, the visible
      // health state carries the storage failure, and the drop is logged.
      expect(controller.pendingControlOperations()).toBe(0);
      expect(controller.getState()).toBe("degraded");
      expect(controller.getLastErrorClass()).toBe("storage");
      expect(controller.sample().controlOperationsPending).toBe(0);
      expect(
        errorSpy.mock.calls.some(([message]) =>
          String(message).includes("runtime control write dropped"),
        ),
      ).toBe(true);
    } finally {
      errorSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe("RuntimePersistenceController barriers and shutdown", () => {
  it("barrierOrThrow surfaces a typed degraded error with pending counts", () => {
    const controller = new RuntimePersistenceController({
      write: () => {
        throw sqliteError("SQLITE_READONLY");
      },
      flushIntervalMs: 60_000,
    });
    controller.admit("t1", [delta("x")]);
    let thrown: unknown;
    try {
      controller.barrierOrThrow("t1");
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(RuntimePersistenceDegradedError);
    const degraded = thrown as RuntimePersistenceDegradedError;
    expect(degraded.pendingEvents).toBe(1);
    expect(degraded.errorClass).toBe("storage");
  });

  it("drains within the deadline and reports incomplete with counts", () => {
    let fail = false;
    const controller = new RuntimePersistenceController({
      write: () => {
        if (fail) throw sqliteError("SQLITE_FULL");
      },
      flushIntervalMs: 60_000,
    });
    controller.admit("t1", [delta("x")]);
    expect(controller.shutdown(100)).toEqual({
      kind: "drained",
      committedThroughPersistSeq: expect.any(Number),
    });

    fail = true;
    controller.resetForNewConnection();
    controller.admit("t2", [delta("y")]);
    const report = controller.shutdown(100);
    expect(report).toMatchObject({ kind: "incomplete", pendingEvents: 1, errorClass: "storage" });
    expect(() => controller.drainBeforeClose(100)).toThrow(RuntimePersistenceDrainIncompleteError);
  });

  it("exposes a truthful sample with counters and pending state", () => {
    const controller = new RuntimePersistenceController({
      write: () => undefined,
      flushIntervalMs: 60_000,
    });
    controller.admit("t1", [delta("x")]);
    controller.barrier("t1");
    controller.admit("t2", [delta("y")]);
    const sample = controller.sample();
    expect(sample.state).toBe("healthy");
    expect(sample.pendingThreads).toBe(1);
    expect(sample.pendingEvents).toBe(1);
    expect(sample.admittedEvents).toBe(2);
    expect(sample.flushSuccesses).toBe(1);
    expect(sample.producerSignal).toBe("none");
    expect(sample.shutdown).toBe("not-attempted");
    expect(sample.flushDurationMs.count).toBeGreaterThan(0);
  });
});

describe("RuntimePersistenceController delete ordering", () => {
  function contaminatedController(): RuntimePersistenceController {
    const controller = new RuntimePersistenceController({
      write: () => undefined,
      bounds: { maxPendingEventsPerThread: 1 },
      capacityRelief: false,
      flushIntervalMs: 60_000,
    });
    expect(controller.admit("t1", [delta("kept")]).kind).toBe("accepted");
    expect(controller.admit("t1", [delta("refused")]).kind).toBe("refused");
    expect(controller.getContamination("t1")?.reason).toBe("thread-events");
    expect(controller.hasPending("t1")).toBe(true);
    return controller;
  }

  it("retains accepted events and contamination when delete throws before applying", async () => {
    const controller = contaminatedController();
    const before = controller.sample().supersededAcceptedEvents;

    await expect(
      controller.runThreadMutation("t1", "delete", () => {
        throw sqliteError("SQLITE_READONLY");
      }),
    ).rejects.toThrow("SQLITE_READONLY");

    // The SQL delete never applied: the accepted prefix is still resident and
    // the contamination marker still refuses reads. Discarding before the
    // operation would have published a truncated history with no marker.
    expect(controller.hasPending("t1")).toBe(true);
    expect(controller.getContamination("t1")?.reason).toBe("thread-events");
    expect(controller.sample().supersededAcceptedEvents).toBe(before);
  });

  it("retains accepted events and contamination when delete returns a thenable", async () => {
    const controller = contaminatedController();
    const before = controller.sample().supersededAcceptedEvents;

    await expect(
      controller.runThreadMutation(
        "t1",
        "delete",
        () => Promise.resolve("late") as unknown as void,
      ),
    ).rejects.toThrow(
      new Error(
        "Runtime thread mutation callbacks must be synchronous; an async result would supersede events admitted during its await.",
      ),
    );

    expect(controller.hasPending("t1")).toBe(true);
    expect(controller.getContamination("t1")?.reason).toBe("thread-events");
    expect(controller.sample().supersededAcceptedEvents).toBe(before);
  });

  it("discards the accepted prefix and clears contamination only after a successful delete", async () => {
    const controller = contaminatedController();
    const before = controller.sample().supersededAcceptedEvents;

    await expect(controller.runThreadMutation("t1", "delete", () => "deleted")).resolves.toBe(
      "deleted",
    );

    expect(controller.hasPending("t1")).toBe(false);
    expect(controller.getContamination("t1")).toBeNull();
    // The accepted-but-uncommitted prefix is explicitly accounted for.
    expect(controller.sample().supersededAcceptedEvents).toBe(before + 1);
    expect(controller.barrier("t1").kind).toBe("committed");
  });
});

describe("RuntimePersistenceController synchronous mutation fast path", () => {
  it("refuses an async callback before it runs and preserves prefix + contamination", () => {
    const controller = new RuntimePersistenceController({
      write: () => undefined,
      bounds: { maxPendingEventsPerThread: 1 },
      capacityRelief: false,
      flushIntervalMs: 60_000,
    });
    expect(controller.admit("t1", [delta("kept")]).kind).toBe("accepted");
    expect(controller.admit("t1", [delta("refused")]).kind).toBe("refused");
    const before = controller.sample().supersededAcceptedEvents;

    let ran = false;
    const asyncCallback = (async () => {
      ran = true;
      return "late-rebase";
    }) as unknown as () => string;

    // A cast simulates an untyped/JavaScript caller: the runtime check must
    // hold at the synchronous boundary too.
    expect(() => controller.tryRunThreadMutation("t1", "replace", asyncCallback)).toThrow(
      new Error(
        "Runtime thread mutation callbacks must be synchronous; an async callback would supersede events admitted during its await.",
      ),
    );
    expect(ran).toBe(false);
    expect(controller.hasPending("t1")).toBe(true);
    expect(controller.getContamination("t1")?.reason).toBe("thread-events");
    expect(controller.sample().supersededAcceptedEvents).toBe(before);
  });

  it("refuses a thenable result before the supersede and preserves admitted events", () => {
    const controller = new RuntimePersistenceController({
      write: () => undefined,
      bounds: { maxPendingEventsPerThread: 1 },
      capacityRelief: false,
      flushIntervalMs: 60_000,
    });
    expect(controller.admit("t1", [delta("kept")]).kind).toBe("accepted");
    expect(controller.admit("t1", [delta("refused")]).kind).toBe("refused");
    const before = controller.sample().supersededAcceptedEvents;

    let ran = false;
    const thenable = () => {
      ran = true;
      return Promise.resolve("late") as unknown as void;
    };

    expect(() => controller.tryRunThreadMutation("t1", "reset", thenable)).toThrow(
      new Error(
        "Runtime thread mutation callbacks must be synchronous; an async result would supersede events admitted during its await.",
      ),
    );
    expect(ran).toBe(true);
    expect(controller.hasPending("t1")).toBe(true);
    expect(controller.getContamination("t1")?.reason).toBe("thread-events");
    expect(controller.sample().supersededAcceptedEvents).toBe(before);
  });

  it("refuses a thenable truncate result after committing the accepted prefix", () => {
    const controller = new RuntimePersistenceController({
      write: () => undefined,
      flushIntervalMs: 60_000,
    });
    expect(controller.admit("t1", [delta("kept")]).kind).toBe("accepted");

    const thenable = () => Promise.resolve("late") as unknown as void;
    expect(() => controller.tryRunThreadMutation("t1", "truncate", thenable)).toThrow(
      new Error(
        "Runtime thread mutation callbacks must be synchronous; an async result would supersede events admitted during its await.",
      ),
    );
    // Truncate commits the accepted prefix instead of discarding it, so the
    // refusal never loses an accepted event.
    expect(controller.hasPending("t1")).toBe(false);
    expect(controller.getContamination("t1")).toBeNull();
    expect(controller.barrier("t1").kind).toBe("committed");
  });
});

describe("RuntimePersistenceController worker ordering", () => {
  function assistantDelta(text: string): RuntimeEvent {
    return {
      type: "content.delta",
      threadId: "t1",
      itemId: "i1",
      stream: "assistant_text",
      delta: text,
    };
  }

  it("joins a native rebase and drains only later events on shutdown", async () => {
    const posted = Promise.withResolvers<void>();
    const ack = Promise.withResolvers<void>();
    const write = vi.fn<RuntimeWriteFlush>();
    const writeAsync = vi.fn<RuntimeAsyncWriteFlush>(async () => {});
    const controller = new RuntimePersistenceController({
      write,
      flushIntervalMs: 60_000,
      resolveAsyncWriters: () => ({
        writeAsync,
        atomicBatchWriterAsync: async () => ({ kind: "committed" }),
      }),
    });
    controller.admit("t1", [assistantDelta("before")]);
    const run = controller.runNativeRebase("t1", "delete", () => {
      posted.resolve();
      return ack.promise;
    });
    await posted.promise;
    controller.admit("t1", [assistantDelta("after")]);
    const closing = controller.shutdownNative();
    await Promise.resolve();
    expect(writeAsync).not.toHaveBeenCalled();
    ack.resolve();
    await run;
    await expect(closing).resolves.toMatchObject({ kind: "drained" });
    expect(writeAsync.mock.calls).toEqual([["t1", [assistantDelta("after")]]]);
    expect(write).not.toHaveBeenCalled();
  });

  it("joins a posted prefix before draining the final native tail exactly once", async () => {
    const first = Promise.withResolvers<void>();
    const write = vi.fn<RuntimeWriteFlush>();
    const writeAsync = vi.fn<RuntimeAsyncWriteFlush>(async () => {});
    writeAsync.mockImplementationOnce(() => first.promise);
    const controller = new RuntimePersistenceController({
      write,
      flushIntervalMs: 60_000,
      resolveAsyncWriters: () => ({
        writeAsync,
        atomicBatchWriterAsync: async () => ({ kind: "committed" }),
      }),
    });
    controller.admit("t1", [assistantDelta("first")]);
    const prefix = controller.commitThreadPrefixAsync("t1");
    await new Promise<void>((resolve) => setImmediate(resolve));
    controller.admit("t1", [assistantDelta("tail")]);
    const closing = controller.shutdownNative();
    expect(controller.isAdmissionClosed()).toBe(true);
    expect(writeAsync).toHaveBeenCalledTimes(1);
    first.resolve();
    await prefix;
    await expect(closing).resolves.toMatchObject({ kind: "drained" });
    expect(writeAsync.mock.calls).toEqual([
      ["t1", [assistantDelta("first")]],
      ["t1", [assistantDelta("tail")]],
    ]);
    expect(controller.shutdown().kind).toBe("drained");
    expect(write).not.toHaveBeenCalled();
  });

  it("retains a failed native drain for retry and respects the batch deadline", async () => {
    const write = vi.fn<RuntimeWriteFlush>();
    const writeAsync = vi.fn<RuntimeAsyncWriteFlush>(async () => {});
    writeAsync.mockRejectedValueOnce(sqliteError("SQLITE_FULL"));
    const controller = new RuntimePersistenceController({
      write,
      flushIntervalMs: 60_000,
      resolveAsyncWriters: () => ({
        writeAsync,
        atomicBatchWriterAsync: async () => ({ kind: "committed" }),
      }),
    });
    controller.admit("t1", [assistantDelta("tail")]);
    await expect(controller.shutdownNative(0)).resolves.toMatchObject({
      kind: "incomplete",
      pendingEvents: 1,
    });
    expect(writeAsync).not.toHaveBeenCalled();
    await expect(controller.shutdownNative()).resolves.toMatchObject({
      kind: "incomplete",
      pendingEvents: 1,
      errorClass: "storage",
    });
    await expect(controller.shutdownNative()).resolves.toMatchObject({ kind: "drained" });
    expect(writeAsync).toHaveBeenCalledTimes(2);
    expect(write).not.toHaveBeenCalled();
  });

  it("serializes prefix and read-fence waiters resuming behind the same worker chunk", async () => {
    const first = Promise.withResolvers<void>();
    const tail = Promise.withResolvers<void>();
    const firstEvent = assistantDelta("FIRST");
    const tailEvent = assistantDelta("TAIL");
    const write = vi.fn<RuntimeWriteFlush>();
    const writeAsync = vi.fn<RuntimeAsyncWriteFlush>(() => tail.promise);
    writeAsync.mockImplementationOnce(() => first.promise);
    const controller = new RuntimePersistenceController({
      write,
      flushIntervalMs: 60_000,
      resolveAsyncWriters: () => ({
        atomicBatchWriterAsync: async () => ({ kind: "committed" }),
        writeAsync,
      }),
    });
    const firstAdmission = controller.admit("t1", [firstEvent]);
    const initial = controller.commitThreadPrefixAsync("t1");
    const tailAdmission = controller.admit("t1", [tailEvent]);
    const prefix = controller.commitThreadPrefixAsync("t1");
    const fence = controller.beginFence("t1");
    const reading = controller.flushFence(fence);
    const operations = [initial, prefix, reading] as const;
    const initialSettled = vi.fn<(receipt: unknown) => void>();
    const laterSettled = vi.fn<() => void>();
    const observations = [
      initial.then(initialSettled, initialSettled),
      prefix.then(laterSettled, laterSettled),
      reading.then(laterSettled, laterSettled),
    ];
    try {
      if (firstAdmission.kind !== "accepted" || tailAdmission.kind !== "accepted") {
        throw new Error("Expected FIRST and TAIL to be admitted");
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(writeAsync.mock.calls).toEqual([["t1", [firstEvent]]]);
      expect(initialSettled).not.toHaveBeenCalled();
      expect(laterSettled).not.toHaveBeenCalled();

      first.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      const expectedWrites = [
        ["t1", [firstEvent]],
        ["t1", [tailEvent]],
      ];
      expect(writeAsync.mock.calls).toEqual(expectedWrites);
      expect(laterSettled).not.toHaveBeenCalled();
      expect([[], [[firstAdmission.persistSeq]]]).toContainEqual(initialSettled.mock.calls);

      tail.resolve();
      const [initialSeq, prefixSeq, fenceResult] = await Promise.all(operations);
      expect([firstAdmission.persistSeq, tailAdmission.persistSeq]).toContain(initialSeq);
      expect(prefixSeq).toBe(tailAdmission.persistSeq);
      expect(fenceResult).toMatchObject({
        kind: "committed",
        persistSeq: tailAdmission.persistSeq,
      });
      expect(writeAsync.mock.calls).toEqual(expectedWrites);
      expect(write).not.toHaveBeenCalled();
      expect(controller.pendingStats().events).toBe(0);
    } finally {
      first.resolve();
      tail.resolve();
      controller.releaseFence(fence);
      await Promise.all(observations);
      controller.stopTimers();
    }
  });

  it("revalidates truncate contamination after joining a worker write", async () => {
    const gate = Promise.withResolvers<void>();
    const event = assistantDelta("posted");
    const truncate = vi.fn<() => void>();
    const historyChanged = vi.fn<(threadId: string) => void>();
    const write = vi.fn<RuntimeWriteFlush>();
    const writeAsync = vi.fn<RuntimeAsyncWriteFlush>(() => gate.promise);
    const controller = new RuntimePersistenceController({
      write,
      flushIntervalMs: 60_000,
      bounds: { maxSingleEventBytes: 512 },
      onAuthoritativeHistoryChanged: historyChanged,
      resolveAsyncWriters: () => ({
        atomicBatchWriterAsync: async () => ({ kind: "committed" }),
        writeAsync,
      }),
    });
    controller.admit("t1", [event]);
    const truncating = controller.runThreadMutation("t1", "truncate", truncate);
    const settled = vi.fn<() => void>();
    const observed = truncating.then(settled, settled);
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(writeAsync.mock.calls).toEqual([["t1", [event]]]);
      expect(controller.getContamination("t1")).toBeNull();
      expect(controller.pendingStats().events).toBe(1);
      expect(settled).not.toHaveBeenCalled();
      expect(truncate).not.toHaveBeenCalled();

      expect(controller.admit("t1", [assistantDelta("x".repeat(1024))])).toMatchObject({
        kind: "refused",
        reason: "oversize",
      });
      gate.resolve();
      await expect(truncating).rejects.toMatchObject({
        name: "RuntimePersistenceContaminatedError",
        reason: "oversize",
      });
      expect(truncate).not.toHaveBeenCalled();
      expect(historyChanged).not.toHaveBeenCalled();
      expect(writeAsync.mock.calls).toEqual([["t1", [event]]]);
      expect(write).not.toHaveBeenCalled();
      expect(controller.sample()).toMatchObject({
        committedThroughPersistSeq: 1,
        pendingEvents: 0,
        supersededAcceptedEvents: 0,
      });
      expect(controller.getContamination("t1")).toMatchObject({ reason: "oversize" });
    } finally {
      gate.resolve();
      await observed;
      controller.stopTimers();
    }
  });
});

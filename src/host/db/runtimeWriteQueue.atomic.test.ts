import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { RuntimeEvent } from "@/shared/contracts";
import { estimateRuntimeEventBytes } from "@/shared/runtimeEventSize";
import {
  RuntimeWriteQueue,
  type RuntimeAsyncAtomicBatchWriter,
  type RuntimeAsyncWriteFlush,
  type RuntimeAtomicBatchWriter,
  type RuntimeQueueStats,
  type RuntimeWriteFlush,
} from "./runtimeWriteQueue";

const MIB = 1024 * 1024;
const budget = { maxThreads: 4, maxBytes: 4 * MIB, maxMs: 5 };
// The oversize-slot cases below are sized against a 4 MiB per-thread bound.
const bounds = { maxPendingBytesPerThread: 4 * MIB };
function delta(threadId: string, text: string, itemId = "item"): RuntimeEvent {
  return { type: "content.delta", threadId, itemId, stream: "assistant_text", delta: text };
}

describe("atomic runtime queue prefixes", () => {
  describe.each([
    { scope: "thread", limit: { maxPendingEventsPerThread: 3 } },
    { scope: "global", limit: { maxPendingEventsGlobal: 3 } },
  ])("in-flight event occupancy with a $scope limit", ({ scope, limit }) => {
    const cost = { eventCount: 2, eventBytes: 2, maxEventBytes: 1 };

    async function holdWriter() {
      const write = vi.fn<RuntimeWriteFlush>();
      const queue = new RuntimeWriteQueue(write, limit, () => 0);
      const events = [delta("t1", "1", "i1"), delta("t1", "2", "i1"), delta("t1", "3", "i1")];
      expect(queue.enqueue("t1", events)).toMatchObject({ kind: "accepted", acceptedEvents: 3 });

      const entered = Promise.withResolvers<void>();
      const reply = Promise.withResolvers<void>();
      const writeAsync = vi.fn<RuntimeAsyncWriteFlush>(() => {
        entered.resolve();
        return reply.promise;
      });
      const atomicBatchWriterAsync = vi.fn<RuntimeAsyncAtomicBatchWriter>(async () => ({
        kind: "committed",
      }));
      const flush = queue.flushBudgetedAsync(
        { ...budget, now: () => 0 },
        { writeAsync, atomicBatchWriterAsync },
      );
      onTestFinished(async () => {
        reply.resolve();
        await flush;
      });

      await Promise.race([entered.promise, flush]);
      expect(writeAsync).toHaveBeenCalledExactlyOnceWith("t1", [delta("t1", "123", "i1")]);
      expect(atomicBatchWriterAsync).not.toHaveBeenCalled();
      const reason = scope === "thread" ? "thread-events" : "global-events";
      expect(queue.reserveAdmission("t1", cost)).toEqual({ kind: "blocked", reason });
      expect(queue.enqueue("t1", [delta("t1", "4"), delta("t1", "5")])).toMatchObject({
        kind: "refused",
        acceptedEvents: 0,
        refusedEvents: 2,
        reason,
      });
      expect(queue.stats()).toMatchObject({ admittedEvents: 3, refusedEvents: 2 });
      expect(queue.pendingEvents("t1")).toBe(3);

      const other = queue.reserveAdmission("t2", cost);
      expect(other).toMatchObject(
        scope === "thread" ? { kind: "granted" } : { kind: "blocked", reason: "global-events" },
      );
      if (other.kind === "granted") queue.releaseAdmissionReservation(other.reservation.id);
      expect(queue.enqueue("t2", [delta("t2", "4"), delta("t2", "5")])).toMatchObject(
        scope === "thread"
          ? { kind: "accepted", acceptedEvents: 2, refusedEvents: 0 }
          : { kind: "refused", acceptedEvents: 0, refusedEvents: 2, reason: "global-events" },
      );

      return { write, queue, flush, reply };
    }

    function expectCapacityReleased(queue: RuntimeWriteQueue) {
      expect(queue.pendingEvents("t1")).toBe(0);
      const available = queue.reserveAdmission("t1", cost);
      expect(available.kind).toBe("granted");
      if (available.kind === "granted") queue.releaseAdmissionReservation(available.reservation.id);
    }

    it("releases capacity after queue writer acknowledgement", async () => {
      const { write, queue, flush, reply } = await holdWriter();
      reply.resolve();
      expect(await flush).toMatchObject({ failure: null, committedEvents: 3 });
      expect(write).not.toHaveBeenCalled();
      expectCapacityReleased(queue);
    });

    it("retains events for retry after queue writer rejection", async () => {
      const { write, queue, flush, reply } = await holdWriter();
      const error = Object.assign(new Error("busy"), { code: "SQLITE_BUSY" });
      reply.reject(error);
      expect(await flush).toMatchObject({ failure: { threadId: "t1", error }, committedEvents: 0 });
      expect(queue.pendingEvents("t1")).toBe(3);
      expect(queue.flushThreadThrough("t1", Number.MAX_SAFE_INTEGER)).toMatchObject({
        kind: "committed",
        committedEvents: 3,
      });
      expect(write).toHaveBeenCalledExactlyOnceWith("t1", [delta("t1", "123", "i1")], undefined);
      expectCapacityReleased(queue);
    });
  });

  it("keeps counters and original coalescible prefixes until a successful outer commit", () => {
    const write = vi.fn<RuntimeWriteFlush>();
    let fail = true;
    let queue: RuntimeWriteQueue;
    const beforeCommit = vi.fn<(stats: RuntimeQueueStats) => void>();
    const batch: RuntimeAtomicBatchWriter = (batches) => {
      beforeCommit(queue.stats());
      expect(batches.map((b) => b.threadId)).toEqual(["a", "b"]);
      expect(batches[0]!.events).toEqual([delta("a", "onetwo")]);
      if (fail) throw new Error("no commit or certified rollback");
      return { kind: "committed" };
    };
    queue = new RuntimeWriteQueue(write, {}, () => 0, batch);
    queue.enqueue("a", [delta("a", "one"), delta("a", "two")]);
    const last = queue.enqueue("b", [delta("b", "three")]);
    const pending = queue.stats();
    expect(queue.flushBudgeted(budget).failure).not.toBeNull();
    expect(queue.stats()).toEqual(pending);
    expect(write).not.toHaveBeenCalled();
    fail = false;
    expect(queue.flushBudgeted(budget)).toMatchObject({ flushedThreads: 2, committedEvents: 3 });
    expect(beforeCommit.mock.calls.map(([stats]) => stats)).toEqual([pending, pending]);
    expect(queue.stats()).toMatchObject({
      pendingEvents: 0,
      committedThroughPersistSeq: last.persistSeq,
    });
    expect(queue.stats().coalescedInputBytes).toBe(pending.pendingEstimatedBytes);
    expect(queue.stats().coalescedOutputBytes).toBeLessThan(pending.pendingEstimatedBytes);
  });

  it("pins exact prefixes and keeps the suffix's original age across partial commits", () => {
    let clock = 0;
    const writes: string[] = [];
    const queue = new RuntimeWriteQueue(
      (id) => {
        writes.push(id);
      },
      {},
      () => clock,
      (batches) => {
        writes.push(...batches.map((batch) => batch.threadId));
        return { kind: "committed" };
      },
    );
    queue.enqueue("a", [delta("a", "old")]);
    const pin = queue.pinThread("a");
    clock = 10;
    queue.enqueue("b", [delta("b", "middle")]);
    clock = 20;
    queue.enqueue("a", [delta("a", "new")]);
    clock = 30;
    expect(queue.flushBudgeted({ ...budget, now: () => clock }).committedEvents).toBe(2);
    expect(writes).toEqual(["a", "b"]);
    expect(queue.committedThrough("a")).toBe(pin);
    expect(queue.oldestPendingAgeMs()).toBe(10);
    expect(queue.flushThreadThrough("a", Number.MAX_SAFE_INTEGER).kind).toBe("empty");
    queue.releasePin("a");
    expect(queue.flushThread("a").committedEvents).toBe(1);
  });

  it("bounds group threads and per-thread event counts even under larger shutdown budgets", () => {
    const groups: string[][] = [];
    const queue = new RuntimeWriteQueue(
      () => undefined,
      bounds,
      () => 0,
      (batches) => {
        groups.push(batches.map((b) => b.threadId));
        expect(batches.every((b) => b.events.length <= 500)).toBe(true);
        return { kind: "committed" };
      },
    );
    for (let i = 0; i < 6; i++) {
      const id = `thread-${i}`;
      queue.enqueue(
        id,
        Array.from({ length: 501 }, (_, j) => delta(id, "x", `item-${j}`)),
      );
    }
    const first = queue.flushBudgeted({ maxThreads: 16, maxBytes: 16 * MIB, maxMs: 50 });
    expect(first).toMatchObject({ flushedThreads: 4, committedEvents: 2000 });
    expect(groups).toEqual([["thread-0", "thread-1", "thread-2", "thread-3"]]);
    expect(queue.pendingEvents()).toBe(1006);
  });

  it("charges original input bytes and stops at the remaining ordinary group allowance", () => {
    const single = delta("a", "x".repeat(700_000));
    const size = estimateRuntimeEventBytes(single);
    const write = vi.fn<RuntimeWriteFlush>();
    const batch = vi.fn<RuntimeAtomicBatchWriter>(() => ({ kind: "committed" }));
    const queue = new RuntimeWriteQueue(write, {}, () => 0, batch);
    queue.enqueue("a", [single]);
    queue.enqueue("b", [delta("b", "y".repeat(700_000))]);
    expect(queue.flushBudgeted({ ...budget, maxBytes: MIB })).toMatchObject({
      flushedThreads: 1,
      committedBytes: size,
      remainingThreads: 1,
    });
    expect(batch).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledTimes(1);
    expect(queue.pendingEvents("b")).toBe(1);
  });

  it("keeps one indivisible oversize event per group when callers request larger chunks", () => {
    const queue = new RuntimeWriteQueue(
      () => undefined,
      bounds,
      () => 0,
      () => ({ kind: "committed" }),
    );
    for (const id of ["a", "b", "c", "d"]) {
      queue.enqueue(id, [delta(id, "x".repeat(700_000)), delta(id, "y".repeat(700_000))]);
    }
    const result = queue.flushBudgeted({
      ...budget,
      maxBytes: 16 * MIB,
      // This case verifies byte/event caps; wall-clock contention may validly
      // exhaust the separate 5 ms scheduling budget before four prefixes.
      now: () => 0,
      chunk: { maxEvents: 1000, maxBytes: 8 * MIB },
    });
    expect(result).toMatchObject({ flushedThreads: 1, committedEvents: 1 });
    expect(result.committedBytes).toBeLessThan(MIB);
    expect(queue.pendingEvents()).toBe(7);
  });

  it("keeps a reserved oversize slot and its age unchanged on rollback", () => {
    let flushClock = 0;
    const queue = new RuntimeWriteQueue(
      () => undefined,
      bounds,
      () => 10,
      () => {
        flushClock += 5;
        return { kind: "rolled-back", error: new Error("commit failed") };
      },
    );
    queue.enqueue("large", [delta("large", "x".repeat(5 * MIB))]);
    queue.enqueue("normal", [delta("normal", "small")]);
    const before = queue.stats();
    expect(before.oversizeEvents).toBe(1);
    expect(queue.flushBudgeted({ ...budget, now: () => flushClock }).committedEvents).toBe(0);
    expect(queue.stats()).toEqual(before);
    expect(queue.forceFlushThreadIds()).toEqual(["large"]);
    expect(queue.flushBudgeted({ ...budget, now: () => flushClock }).committedEvents).toBe(1);
    expect(queue.stats().oversizeEvents).toBe(0);
    // The original sequential byte budget stops after the indivisible event.
    expect(queue.pendingThreadIds()).toEqual(["normal"]);
  });

  it("bounds total ordinary bytes and admits only one separately charged oversized singleton", () => {
    const groups: number[][] = [];
    const queue = new RuntimeWriteQueue(
      () => undefined,
      bounds,
      () => 0,
      (batches) => {
        groups.push(
          batches.map((b) => b.events.reduce((sum, e) => sum + estimateRuntimeEventBytes(e), 0)),
        );
        return { kind: "committed" };
      },
    );
    queue.enqueue("old", [delta("old", "small")]);
    const large = queue.enqueue("large", [delta("large", "x".repeat(5 * MIB))]);
    queue.enqueue("second-large", [delta("second-large", "x".repeat(5 * MIB))]);
    queue.enqueue("newest", [delta("newest", "small")]);
    const before = queue.stats();
    expect(before.oversizeEvents).toBe(2);
    const first = queue.flushBudgeted(budget);
    expect(first).toMatchObject({ flushedThreads: 2, remainingThreads: 2 });
    expect(groups[0]!.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(
      4 * MIB + large.acceptedBytes,
    );
    expect(queue.stats()).toMatchObject({
      oversizeEvents: 1,
      oversizeBytes: before.oversizeBytes - large.acceptedBytes,
    });
    expect(queue.pendingThreadIds()).toEqual(["second-large", "newest"]);
  });

  it.each(["maxThreads", "maxBytes", "maxMs"] as const)(
    "does no work with a zero %s budget",
    (key) => {
      const batch = vi.fn<RuntimeAtomicBatchWriter>(() => ({ kind: "committed" }));
      const single = vi.fn<RuntimeWriteFlush>();
      const queue = new RuntimeWriteQueue(single, {}, () => 0, batch);
      for (const id of ["a", "b"]) queue.enqueue(id, [delta(id, "x")]);
      expect(queue.flushBudgeted({ ...budget, [key]: 0 }).committedEvents).toBe(0);
      expect(single).not.toHaveBeenCalled();
      expect(batch).not.toHaveBeenCalled();
    },
  );

  it("checks time admission between prefixes but acknowledges the whole committed transaction", () => {
    let calls = 0;
    const groups: string[][] = [];
    const queue = new RuntimeWriteQueue(
      () => undefined,
      bounds,
      () => 0,
      (batches) => {
        groups.push(batches.map((b) => b.threadId));
        calls = 20; // SQL can run past the admission deadline; it cannot be interrupted.
        return { kind: "committed" };
      },
    );
    for (const id of ["a", "b", "c"]) queue.enqueue(id, [delta(id, "x")]);
    expect(queue.flushBudgeted({ ...budget, maxMs: 3, now: () => calls++ })).toMatchObject({
      committedEvents: 2,
      remainingThreads: 1,
      elapsedMs: 20,
    });
    expect(groups).toEqual([["a", "b"]]);
  });

  it("isolates a failed thread in order only after rollback, retaining later work", () => {
    const error = Object.assign(new Error("full"), { code: "SQLITE_FULL" });
    let rolledBack = false;
    const writes: string[] = [];
    const queue = new RuntimeWriteQueue(
      (id) => {
        expect(rolledBack).toBe(true);
        writes.push(id);
        if (id === "b") throw error;
      },
      {},
      () => 0,
      () => {
        rolledBack = true;
        return { kind: "rolled-back", error };
      },
    );
    for (const id of ["a", "b", "c"]) queue.enqueue(id, [delta(id, "x")]);
    expect(queue.flushBudgeted(budget)).toMatchObject({
      flushedThreads: 1,
      failure: { threadId: "b", error },
      remainingThreads: 2,
    });
    expect(writes).toEqual(["a", "b"]);
    expect(queue.committedThrough("b")).toBe(0);
    expect(queue.pendingThreadIds()).toEqual(["b", "c"]);
    expect(queue.flushBudgeted(budget)).toMatchObject({
      flushedThreads: 0,
      failure: { threadId: "b", error },
      remainingThreads: 2,
    });
    expect(writes).toEqual(["a", "b", "b"]);
  });

  it("makes sequential progress next tick when a failed group consumed the time allowance", () => {
    let clock = 0;
    const error = new Error("late poison");
    const batch = vi.fn<RuntimeAtomicBatchWriter>(() => {
      clock += 5;
      return { kind: "rolled-back", error };
    });
    const queue = new RuntimeWriteQueue(
      (id) => {
        if (id === "b") throw error;
      },
      {},
      () => 0,
      batch,
    );
    for (const id of ["a", "b", "c"]) queue.enqueue(id, [delta(id, "x")]);
    const options = { ...budget, now: () => clock };
    expect(queue.flushBudgeted(options).committedEvents).toBe(0);
    expect(queue.flushBudgeted(options)).toMatchObject({
      committedEvents: 1,
      failure: { threadId: "b" },
    });
    expect(batch).toHaveBeenCalledTimes(1);
    expect(queue.pendingThreadIds()).toEqual(["b", "c"]);
  });

  it("keeps a t2 fence behind both ordered fallbacks after an async batch rollback", async () => {
    const write = vi.fn<RuntimeWriteFlush>();
    const queue = new RuntimeWriteQueue(write, {}, () => 0);
    const a = delta("t1", "A", "i1");
    const b = delta("t2", "B", "i2");
    const first = queue.enqueue("t1", [a]);
    const second = queue.enqueue("t2", [b]);
    const rollback = new Error("simulated batch rollback");
    const atomicBatchWriterAsync = vi.fn<RuntimeAsyncAtomicBatchWriter>(async () => ({
      kind: "rolled-back",
      error: rollback,
    }));
    const t1Entered = Promise.withResolvers<void>();
    const t1Reply = Promise.withResolvers<void>();
    const t2Entered = Promise.withResolvers<void>();
    const t2Reply = Promise.withResolvers<void>();
    const writes: Array<{ threadId: string; events: readonly RuntimeEvent[] }> = [];
    const fenceWrite = vi.fn<RuntimeAsyncWriteFlush>(async (threadId, events) => {
      writes.push({ threadId, events });
    });
    const writeAsync = vi.fn<RuntimeAsyncWriteFlush>(async (threadId, events) => {
      if (threadId === "t1") {
        t1Entered.resolve();
        await t1Reply.promise;
      } else if (threadId === "t2") {
        t2Entered.resolve();
        await t2Reply.promise;
      }
      writes.push({ threadId, events });
    });
    const flush = queue.flushBudgetedAsync(
      { ...budget, now: () => 0 },
      { atomicBatchWriterAsync, writeAsync },
    );
    const batchSettled = vi.fn<() => void>();
    const inProgress: Promise<unknown>[] = [flush.then(batchSettled, batchSettled)];
    onTestFinished(async () => {
      t1Reply.resolve();
      t2Reply.resolve();
      await Promise.allSettled(inProgress);
    });

    await Promise.race([t1Entered.promise, flush]);
    expect(atomicBatchWriterAsync).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ threadId: "t1", events: [a], lastSeq: first.persistSeq }),
      expect.objectContaining({ threadId: "t2", events: [b], lastSeq: second.persistSeq }),
    ]);
    expect(writeAsync).toHaveBeenCalledExactlyOnceWith("t1", [a]);
    const fence = queue.flushThreadThroughAsync("t2", second.persistSeq, fenceWrite);
    const fenceSettled = vi.fn<() => void>();
    inProgress.push(fence.then(fenceSettled, fenceSettled));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(fenceSettled).not.toHaveBeenCalled();

    t1Reply.resolve();
    await Promise.race([t2Entered.promise, flush]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(fenceSettled, "t2 fallback is awaiting its writer reply").not.toHaveBeenCalled();
    expect(batchSettled).not.toHaveBeenCalled();
    expect(fenceWrite).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(writeAsync.mock.calls).toEqual([
      ["t1", [a]],
      ["t2", [b]],
    ]);
    expect(writes).toEqual([{ threadId: "t1", events: [a] }]);
    expect(queue.committedThrough("t1")).toBe(first.persistSeq);
    expect(queue.committedThrough("t2")).toBe(0);
    expect(queue.pendingEvents("t2")).toBe(1);

    t2Reply.resolve();
    const [batchResult, fenceResult] = await Promise.all([flush, fence]);

    expect(writes).toEqual([
      { threadId: "t1", events: [a] },
      { threadId: "t2", events: [b] },
    ]);
    expect(fenceWrite).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(batchResult).toMatchObject({
      failure: { threadId: "t1", error: rollback },
      flushedThreads: 2,
      committedEvents: 2,
      committedBytes: first.acceptedBytes + second.acceptedBytes,
      remainingThreads: 0,
    });
    expect(fenceResult).toEqual({
      kind: "empty",
      persistSeq: second.persistSeq,
      committedEvents: 0,
      committedBytes: 0,
      remainingWithinThrough: false,
    });
    expect(queue.committedThrough("t1")).toBe(first.persistSeq);
    expect(queue.committedThrough("t2")).toBe(second.persistSeq);
    expect(queue.pendingEvents()).toBe(0);
  });

  it("preserves an admission lease across SQLITE_BUSY and a competing enqueue", async () => {
    const write = vi.fn<RuntimeWriteFlush>();
    const queue = new RuntimeWriteQueue(write, { maxPendingEventsPerThread: 3 }, () => 0);
    const first = delta("t1", "x", "i1");
    const reserved = [delta("t1", "y", "i1"), delta("t1", "z", "i1")];
    const initial = queue.enqueue("t1", [first]);
    const bytes = estimateRuntimeEventBytes(first);
    const grant = queue.reserveAdmission("t1", {
      eventCount: 2,
      eventBytes: 2 * bytes,
      maxEventBytes: bytes,
    });
    expect(grant.kind).toBe("granted");
    if (grant.kind !== "granted") throw new Error("Expected an admission lease");

    const entered = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<void>();
    const writeAsync = vi.fn<RuntimeAsyncWriteFlush>(() => {
      entered.resolve();
      return reply.promise;
    });
    const atomicBatchWriterAsync = vi.fn<RuntimeAsyncAtomicBatchWriter>(async () => ({
      kind: "committed",
    }));
    const flush = queue.flushBudgetedAsync(
      { ...budget, now: () => 0 },
      { writeAsync, atomicBatchWriterAsync },
    );
    onTestFinished(async () => {
      reply.resolve();
      await Promise.allSettled([flush]);
      queue.releaseAdmissionReservation(grant.reservation.id);
    });

    await Promise.race([entered.promise, flush]);
    expect(writeAsync).toHaveBeenCalledExactlyOnceWith("t1", [first]);
    expect(atomicBatchWriterAsync).not.toHaveBeenCalled();
    expect(queue.hasAsyncWriteInFlight("t1")).toBe(true);
    expect(queue.enqueue("t1", [delta("t1", "!", "i1")])).toMatchObject({
      kind: "refused",
      reason: "thread-events",
      acceptedEvents: 0,
      refusedEvents: 1,
    });

    const busy = Object.assign(new Error("busy"), { code: "SQLITE_BUSY" });
    reply.reject(busy);
    expect(await flush).toMatchObject({
      failure: { threadId: "t1", error: busy },
      committedEvents: 0,
    });
    const transferred = queue.enqueueReserved("t1", grant.reservation.id, reserved);
    expect(transferred).toMatchObject({
      kind: "accepted",
      acceptedEvents: 2,
      refusedEvents: 0,
    });
    expect(queue.pendingEvents("t1")).toBe(3);
    expect(queue.committedThrough("t1")).toBe(0);
    if (transferred.kind === "invalid-reservation") throw new Error("Expected the original lease");
    expect(transferred.persistSeq).toBe(initial.persistSeq + 2);
    expect(queue.enqueueReserved("t1", grant.reservation.id, reserved)).toEqual({
      kind: "invalid-reservation",
    });
    const retry = vi.fn<RuntimeAsyncWriteFlush>(async () => {});
    expect(await queue.flushThreadThroughAsync("t1", transferred.persistSeq, retry)).toEqual({
      kind: "committed",
      persistSeq: transferred.persistSeq,
      committedEvents: 3,
      committedBytes: 3 * bytes,
      remainingWithinThrough: false,
    });
    expect(retry).toHaveBeenCalledExactlyOnceWith("t1", [delta("t1", "xyz", "i1")]);
    expect(write).not.toHaveBeenCalled();
    expect(queue.pendingEvents("t1")).toBe(0);
  });
});

import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { estimateRuntimeEventBytes } from "@/shared/runtimeEventSize";
import type { RuntimeEvent } from "@/shared/contracts";
import { RuntimePersistenceController } from "./runtimePersistenceController";
import { RuntimeWriteQueue } from "./runtimeWriteQueue";
import { RuntimeWriteQueueSpill } from "./runtimeWriteQueueSpill";

function delta(text: string): RuntimeEvent {
  return {
    type: "content.delta",
    threadId: "t",
    itemId: "i",
    stream: "command_output",
    delta: text,
  };
}

describe("private runtime stream spill", () => {
  it("drains a parked head when later indivisible payloads fill its thread", async () => {
    const gate = Promise.withResolvers<void>();
    const written: RuntimeEvent[] = [];
    const queue = new RuntimeWriteQueue((_id, events) => written.push(...events), {
      maxPendingBytesPerThread: 1600,
    });
    const parked = delta("a".repeat(1000));
    const later = {
      type: "item.started",
      threadId: "t",
      itemId: "user",
      itemType: "user_message",
      payload: { text: "b".repeat(1000) },
    } as RuntimeEvent;
    queue.enqueue("t", [delta("held")]);
    const flight = queue.flushThreadThroughAsync("t", 1, () => gate.promise);
    expect(queue.enqueue("t", [parked]).refusedEvents).toBe(0);
    expect(queue.spillQueuedText("t")).toBe(true);
    expect(queue.enqueue("t", [later]).refusedEvents).toBe(0);
    gate.resolve();
    await flight;
    expect(queue.flushThreadThrough("t", 2).kind).toBe("committed");
    expect(queue.flushThread("t").kind).toBe("committed");
    expect(written).toEqual([parked, later]);
    queue.clear();
  });

  it.each(["sync", "async", "scheduled-sync", "scheduled-async"] as const)(
    "uses the single-event slot for a blocked head through %s",
    async (mode) => {
      const gate = Promise.withResolvers<void>();
      const parked = delta("a".repeat(1000));
      const later = {
        type: "item.started",
        threadId: "t",
        itemId: "user",
        itemType: "user_message",
        payload: { text: "b".repeat(1000) },
      } as RuntimeEvent;
      const writes: RuntimeEvent[] = [];
      let observedSlot = 0;
      const queue = new RuntimeWriteQueue(
        (_id, events) => {
          observedSlot = queue["workingSlot"]?.bytes ?? 0;
          writes.push(...events);
        },
        { maxPendingBytesPerThread: 1600 },
      );
      queue.enqueue("t", [delta("held")]);
      const flight = queue.flushThreadThroughAsync("t", 1, () => gate.promise);
      queue.enqueue("t", [parked]);
      expect(queue.spillQueuedText("t")).toBe(true);
      expect(queue.enqueue("t", [later]).refusedEvents).toBe(0);
      gate.resolve();
      await flight;
      const resident = queue.pendingBytes("t");
      const budget = { maxThreads: 2, maxBytes: 100_000, maxMs: 1000 };
      const worker = vi.fn<() => Promise<void>>(async () => {});
      let committedEvents: number;
      if (mode === "sync") committedEvents = queue.flushThreadThrough("t", 2).committedEvents;
      else if (mode === "async")
        committedEvents = (await queue.flushThreadThroughAsync("t", 2, worker)).committedEvents;
      else if (mode === "scheduled-sync")
        committedEvents = queue.flushBudgeted(budget).committedEvents;
      else
        committedEvents = (
          await queue.flushBudgetedAsync(budget, {
            writeAsync: worker,
            atomicBatchWriterAsync: async () => ({ kind: "committed" }),
          })
        ).committedEvents;
      expect(committedEvents).toBe(1);
      expect(worker).not.toHaveBeenCalled();
      expect(observedSlot).toBe(estimateRuntimeEventBytes(parked));
      expect(observedSlot).toBeLessThanOrEqual(queue.getBounds().maxSingleEventBytes);
      expect(resident).toBeLessThanOrEqual(1600);
      expect(queue["workingSlot"]).toBeNull();
      expect(writes).toEqual([parked]);
      expect(queue.flushThread("t").kind).toBe("committed");
      expect(writes).toEqual([parked, later]);
      queue.clear();
    },
  );

  it("waits for other worker writes and respects pins and scheduler limits", async () => {
    const gate = Promise.withResolvers<void>();
    const parked = delta("a".repeat(1000));
    const later = {
      type: "item.started",
      threadId: "t",
      itemId: "user",
      itemType: "user_message",
      payload: { text: "b".repeat(1000) },
    } as RuntimeEvent;
    const writer = vi.fn<() => void>();
    const queue = new RuntimeWriteQueue(writer, { maxPendingBytesPerThread: 1600 });
    queue.enqueue("held", [delta("held")]);
    const flight = queue.flushThreadThroughAsync("held", 1, () => gate.promise);
    queue.enqueue("t", [parked]);
    queue.spillQueuedText("t");
    queue.enqueue("t", [later]);
    expect(queue.flushThreadThrough("t", 2).kind).toBe("failed");
    expect(writer).not.toHaveBeenCalled();
    gate.resolve();
    await flight;
    queue.setPin("t", 1);
    expect(queue.flushThreadThrough("t", 2).kind).toBe("empty");
    expect(
      queue.flushBudgeted({ maxThreads: 1, maxBytes: 100_000, maxMs: 1000 }).committedEvents,
    ).toBe(0);
    queue.releasePin("t");
    expect(
      queue.flushBudgeted({ maxThreads: 0, maxBytes: 100_000, maxMs: 1000 }).committedEvents,
    ).toBe(0);
    expect(queue.flushBudgeted({ maxThreads: 1, maxBytes: 0, maxMs: 1000 }).committedEvents).toBe(
      0,
    );
    expect(
      queue.flushBudgeted({ maxThreads: 1, maxBytes: 100_000, maxMs: 0 }).committedEvents,
    ).toBe(0);
    expect(queue.flushThreadThrough("t", 2).kind).toBe("committed");
    expect(writer).toHaveBeenCalledOnce();
    queue.clear();
  });

  it("keeps the working slot exclusive during reentrant writes and leaves admission bounded", async () => {
    const gate = Promise.withResolvers<void>();
    const parked = delta("a".repeat(1000));
    const later = {
      type: "item.started",
      threadId: "t",
      itemId: "user",
      itemType: "user_message",
      payload: { text: "b".repeat(1000) },
    } as RuntimeEvent;
    const writes: string[] = [];
    let queue!: RuntimeWriteQueue;
    queue = new RuntimeWriteQueue(
      (id) => {
        writes.push(id);
        if (id !== "a") return;
        const charged = queue["workingSlot"];
        expect(charged?.bytes).toBe(estimateRuntimeEventBytes(parked));
        expect(queue.flushThreadThrough("a", 10).kind).toBe("failed");
        expect(queue.flushThreadThrough("b", 10).kind).toBe("failed");
        expect(queue.enqueue("a", [delta("z".repeat(1000))]).kind).toBe("refused");
        expect(queue.pendingBytes("a")).toBeLessThanOrEqual(1600);
        expect(queue["workingSlot"]).toBe(charged);
      },
      { maxPendingBytesPerThread: 1600 },
    );
    queue.enqueue("held", [delta("held")]);
    const flight = queue.flushThreadThroughAsync("held", 1, () => gate.promise);
    for (const id of ["a", "b"]) {
      queue.enqueue(id, [parked]);
      expect(queue.spillQueuedText(id)).toBe(true);
      expect(queue.enqueue(id, [later]).refusedEvents).toBe(0);
    }
    gate.resolve();
    await flight;
    expect(queue.flushThreadThrough("a", 2).kind).toBe("committed");
    expect(queue.flushThreadThrough("b", 4).kind).toBe("committed");
    expect(writes).toEqual(["a", "b"]);
    queue.clear();
  });

  it.each(["discard", "reset"] as const)(
    "keeps slot charged during reentrant %s",
    async (action) => {
      const gate = Promise.withResolvers<void>();
      const parked = delta("a".repeat(1000));
      const later = {
        type: "item.started",
        threadId: "t",
        itemId: "user",
        itemType: "user_message",
        payload: { text: "b".repeat(1000) },
      } as RuntimeEvent;
      let queue!: RuntimeWriteQueue;
      queue = new RuntimeWriteQueue(
        () => {
          const slot = queue["workingSlot"];
          if (action === "discard") queue.discard("t");
          else queue.clear();
          expect(queue["workingSlot"]).toBe(slot);
          expect(slot?.bytes).toBe(estimateRuntimeEventBytes(parked));
          queue.enqueue("t", [delta("new")]);
          expect(queue.flushThreadThrough("t", Number.MAX_SAFE_INTEGER).kind).toBe("failed");
        },
        { maxPendingBytesPerThread: 1600 },
      );
      queue.enqueue("t", [delta("held")]);
      const flight = queue.flushThreadThroughAsync("t", 1, () => gate.promise);
      queue.enqueue("t", [parked]);
      queue.spillQueuedText("t");
      queue.enqueue("t", [later]);
      gate.resolve();
      await flight;
      expect(queue.flushThreadThrough("t", 2).kind).toBe("committed");
      expect(queue["workingSlot"]).toBeNull();
      expect(queue.pendingEvents("t")).toBe(1);
      expect(queue.committedThrough("t")).toBe(0);
      queue.clear();
    },
  );

  it("retains a failed slot write for retry after a failed worker write", async () => {
    const gate = Promise.withResolvers<void>();
    const parked = delta("a".repeat(1000));
    const later = {
      type: "item.started",
      threadId: "t",
      itemId: "user",
      itemType: "user_message",
      payload: { text: "b".repeat(1000) },
    } as RuntimeEvent;
    const writes: RuntimeEvent[] = [];
    let fail = true;
    const queue = new RuntimeWriteQueue(
      (_id, events) => {
        if (fail) {
          fail = false;
          throw new Error("sync retry");
        }
        writes.push(...events);
      },
      { maxPendingBytesPerThread: 1600 },
    );
    queue.enqueue("t", [delta("held")]);
    const flight = queue.flushThreadThroughAsync("t", 1, () => gate.promise);
    queue.enqueue("t", [parked]);
    queue.spillQueuedText("t");
    queue.enqueue("t", [later]);
    gate.reject(new Error("worker failed"));
    expect((await flight).kind).toBe("failed");
    expect((await queue.flushThreadThroughAsync("t", 1, async () => {})).kind).toBe("committed");
    expect((await queue.flushThreadThroughAsync("t", 2, async () => {})).kind).toBe("failed");
    expect(queue["workingSlot"]).toBeNull();
    expect(queue["spill"]?.records).toBe(1);
    expect(queue.pendingEvents("t")).toBe(2);
    expect((await queue.flushThreadThroughAsync("t", 2, async () => {})).kind).toBe("committed");
    expect(writes).toEqual([parked]);
    queue.clear();
  });

  it("spills another thread to make global room for a parked prefix", async () => {
    const gate = Promise.withResolvers<void>();
    const parked = delta("a".repeat(900));
    const other = delta("b".repeat(900));
    const held = delta("held");
    const cap = [held, parked, other].reduce((n, event) => n + estimateRuntimeEventBytes(event), 0);
    const writes: RuntimeEvent[] = [];
    const queue = new RuntimeWriteQueue((_id, events) => writes.push(...events), {
      maxPendingBytesGlobal: cap - 400,
    });
    queue.enqueue("held", [held]);
    const flight = queue.flushThreadThroughAsync("held", 1, () => gate.promise);
    queue.enqueue("a", [parked]);
    expect(queue.spillQueuedText("a")).toBe(true);
    expect(queue.enqueue("b", [other]).refusedEvents).toBe(0);
    gate.resolve();
    await flight;
    expect(queue.flushThreadThrough("a", Number.MAX_SAFE_INTEGER).kind).toBe("committed");
    expect(writes).toEqual([parked]);
    expect(queue.flushThread("b").kind).toBe("committed");
    expect(writes).toEqual([parked, other]);
    queue.clear();
  });

  it("protects planned prefixes from reentrant spill and counts a repark only once", async () => {
    const gate = Promise.withResolvers<void>();
    const a = delta("a".repeat(1000));
    const b = delta("b".repeat(1000));
    let queue!: RuntimeWriteQueue;
    let attempt = false;
    const reparks: boolean[] = [];
    const batches: RuntimeEvent[] = [];
    queue = new RuntimeWriteQueue(
      () => {},
      {},
      undefined,
      (plans) => {
        batches.push(...plans.flatMap((plan) => plan.events));
        return { kind: "committed" };
      },
      (change) => {
        if (attempt && change.kind === "hydrated") reparks.push(queue.spillQueuedText("a"));
      },
    );
    queue.enqueue("held", [delta("held")]);
    const flight = queue.flushThreadThroughAsync("held", 1, () => gate.promise);
    queue.enqueue("a", [a]);
    queue.enqueue("b", [b]);
    expect(queue.spillQueuedText("a")).toBe(true);
    expect(queue.spillQueuedText("b")).toBe(true);
    attempt = true;
    const result = queue.flushBudgeted({ maxThreads: 2, maxBytes: 100_000, maxMs: 1000 });
    expect(result.committedEvents).toBe(2);
    expect(reparks).toEqual([false, false]);
    expect(batches).toEqual([a, b]);
    expect(queue.pendingEvents("a")).toBe(0);
    expect(queue["spill"]).toBeNull();
    gate.resolve();
    await flight;
    queue.clear();
  });

  it("does not count the same row twice when hydrated text is parked again", async () => {
    const gate = Promise.withResolvers<void>();
    const queue = new RuntimeWriteQueue(() => {
      throw new Error("retry");
    });
    queue.enqueue("held", [delta("held")]);
    const flight = queue.flushThreadThroughAsync("held", 1, () => gate.promise);
    queue.enqueue("a", [delta("a".repeat(1000))]);
    expect(queue.spillQueuedText("a")).toBe(true);
    expect(queue.flushThreadThrough("a", Number.MAX_SAFE_INTEGER).kind).toBe("failed");
    expect(queue.spillQueuedText("a")).toBe(true);
    expect(queue["pending"].get("a")?.spilledCount).toBe(1);
    gate.resolve();
    await flight;
    queue.clear();
  });
  it("accepts over 16 MiB and a user message while the worker is held, then restores exact ordered UTF-16", async () => {
    const gate = Promise.withResolvers<void>();
    const written: RuntimeEvent[] = [];
    const signals: string[] = [];
    let first = true;
    const controller = new RuntimePersistenceController({
      write: (_id, events) => written.push(...events),
      flushIntervalMs: 60_000,
      onSignal: (signal) => signals.push(signal.kind),
      resolveAsyncWriters: () => ({
        atomicBatchWriterAsync: async () => ({ kind: "committed" }),
        writeAsync: async (_id, events) => {
          if (first) {
            first = false;
            await gate.promise;
          }
          written.push(...events);
        },
      }),
    });
    const expected = createHash("sha256");
    const add = (text: string) => {
      expected.update(Buffer.from(text, "utf16le"));
      expect(controller.admit("t", [delta(text)])).toMatchObject({
        kind: "accepted",
        refusedEvents: 0,
      });
    };
    try {
      add("first\ud800");
      const flushing = controller.commitThreadPrefixAsync("t");
      for (let i = 0; i < 280; i++)
        add(
          `${String(i).padStart(6, "0")}:${String.fromCharCode(65 + (i % 26)).repeat(64 * 1024)}\udc00`,
        );
      const message: RuntimeEvent = {
        type: "item.started",
        threadId: "t",
        itemId: "user",
        itemType: "user_message",
        payload: { text: "follow-up" },
      } as RuntimeEvent;
      expect(controller.admit("t", [message])).toMatchObject({
        kind: "accepted",
        refusedEvents: 0,
      });
      expect(controller.getContamination("t")).toBeNull();
      expect(signals).not.toContain("stop");
      expect(controller.pendingStats().bytes).toBeLessThan(16 * 1024 * 1024);
      gate.resolve();
      await flushing;
      expect(await controller.commitThreadPrefixAsync("t")).toBeGreaterThan(0);
      const actual = createHash("sha256");
      for (const event of written)
        if (event.type === "content.delta") actual.update(Buffer.from(event.delta, "utf16le"));
      expect(actual.digest("hex")).toBe(expected.digest("hex"));
      expect(written.at(-1)).toEqual(message);
      expect(controller.pendingStats().events).toBe(0);
      expect(controller.drainBeforeClose().kind).toBe("drained");
    } finally {
      gate.resolve();
      controller.stopTimers();
    }
  });

  it("keeps spilled data through failed writes and respects a pinned prefix", async () => {
    const gate = Promise.withResolvers<void>();
    const writes: RuntimeEvent[] = [];
    const queue = new RuntimeWriteQueue((_id, events) => writes.push(...events));
    queue.enqueue("t", [delta("first")]);
    const flight = queue.flushThreadThroughAsync("t", Number.MAX_SAFE_INTEGER, () => gate.promise);
    queue.enqueue("t", [delta("before\ud800")]);
    const pin = queue.pinThread("t");
    queue.enqueue("t", [delta("after\udc00")]);
    expect(queue.spillQueuedText("t")).toBe(true);
    gate.reject(new Error("rollback"));
    expect((await flight).kind).toBe("failed");
    expect(queue.flushThreadThrough("t", pin).kind).toBe("committed");
    expect(writes).toEqual([delta("firstbefore\ud800")]);
    queue.releasePin("t");
    queue.flushThread("t");
    expect(writes.at(-1)).toEqual(delta("after\udc00"));
    queue.clear();
  });

  it("keeps the prefix when spill materialization fails and retries without loss", async () => {
    const gate = Promise.withResolvers<void>();
    const writes: RuntimeEvent[] = [];
    const queue = new RuntimeWriteQueue((_id, events) => writes.push(...events));
    queue.enqueue("t", [delta("held")]);
    const flight = queue.flushThreadThroughAsync("t", Number.MAX_SAFE_INTEGER, () => gate.promise);
    queue.enqueue("t", [delta("spilled\ud800")]);
    expect(queue.spillQueuedText("t")).toBe(true);
    gate.reject(new Error("rollback"));
    await flight;
    const failure = vi.spyOn(RuntimeWriteQueueSpill.prototype, "get").mockImplementation(() => {
      throw new Error("read failure");
    });
    expect(queue.flushThread("t")).toMatchObject({ kind: "failed" });
    expect(queue.pendingEvents("t")).toBe(2);
    expect(writes).toEqual([]);
    failure.mockRestore();
    expect(queue.flushThread("t").kind).toBe("committed");
    expect(writes).toEqual([delta("heldspilled\ud800")]);
    queue.clear();
  });

  it("defers hydration until a same-thread grant is delivered, then drains in order", async () => {
    const first = Promise.withResolvers<void>();
    const queue = new RuntimeWriteQueue(() => {}, { maxPendingBytesPerThread: 1500 });
    const event = delta("x".repeat(950));
    queue.enqueue("t", [delta("first")]);
    const old = queue.flushThreadThroughAsync("t", 1, () => first.promise);
    queue.enqueue("t", [event]);
    expect(queue.spillQueuedText("t")).toBe(true);
    first.resolve();
    await old;
    const size = estimateRuntimeEventBytes(event);
    const grant = queue.reserveAdmission("t", {
      eventCount: 1,
      eventBytes: size,
      maxEventBytes: size,
    });
    if (grant.kind !== "granted") throw new Error("expected reservation");
    const writer = vi.fn<() => Promise<void>>(async () => {});
    expect(await queue.flushThreadThroughAsync("t", 2, writer)).toMatchObject({ kind: "failed" });
    expect(writer).not.toHaveBeenCalled();
    expect(queue.enqueueReserved("t", grant.reservation.id, [event])).toMatchObject({
      kind: "accepted",
    });
    const written: RuntimeEvent[] = [];
    const write = async (_id: string, events: readonly RuntimeEvent[]) => {
      written.push(...events);
    };
    expect((await queue.flushThreadThroughAsync("t", 2, write)).kind).toBe("committed");
    expect((await queue.flushThreadThroughAsync("t", 3, write)).kind).toBe("committed");
    expect(written).toEqual([event, event]);
    queue.clear();
  });

  it("parks only the byte deficit and closes the store when its last row leaves", async () => {
    const gate = Promise.withResolvers<void>();
    const queue = new RuntimeWriteQueue(() => {});
    queue.enqueue("t", [delta("held")]);
    const flight = queue.flushThreadThroughAsync("t", 1, () => gate.promise);
    queue.enqueue("t", [delta("a".repeat(1000)), delta("b".repeat(1000))]);
    expect(queue.spillQueuedText("t", 100)).toBe(true);
    const store = queue["spill"]!;
    const db = store["db"];
    expect(store.records).toBe(1);
    expect(store.bytes).toBe(2000);
    gate.resolve();
    await flight;
    expect(queue.flushThread("t").kind).toBe("committed");
    expect(store.records).toBe(0);
    expect(store.bytes).toBe(0);
    expect(db.open).toBe(false);
    expect(queue["spill"]).toBeNull();
  });

  it("retries admission after a partial scratch failure and keeps healthy unrelated relief", async () => {
    const gate = Promise.withResolvers<void>();
    const first = delta("a".repeat(900));
    const second = delta("b".repeat(900));
    const incoming = delta("c".repeat(1200));
    const held = delta("held");
    const cap =
      [held, first, second].reduce((sum, event) => sum + estimateRuntimeEventBytes(event), 0) + 1;
    const sync =
      vi.fn<
        (_threadId: string, _events: readonly RuntimeEvent[], _busyTimeoutMs?: number) => void
      >();
    const controller = new RuntimePersistenceController({
      write: sync,
      bounds: { maxPendingBytesGlobal: cap, maxPendingEventsPerThread: 2 },
      flushIntervalMs: 60_000,
      resolveAsyncWriters: () => ({
        writeAsync: () => gate.promise,
        atomicBatchWriterAsync: async () => ({ kind: "committed" }),
      }),
    });
    const original = RuntimeWriteQueueSpill.prototype.put;
    let calls = 0;
    const spy = vi.spyOn(RuntimeWriteQueueSpill.prototype, "put").mockImplementation(function (
      this: RuntimeWriteQueueSpill,
      seq,
      text,
    ) {
      if (++calls >= 2) throw new Error("scratch full");
      return original.call(this, seq, text);
    });
    try {
      controller.admit("held", [held]);
      const flight = controller.commitThreadPrefixAsync("held");
      controller.admit("t", [first, second]);
      expect(controller.admit("new", [incoming])).toMatchObject({
        kind: "accepted",
        refusedEvents: 0,
      });
      expect(sync).toHaveBeenCalled();
      expect(controller.getContamination("new")).toBeNull();
      gate.resolve();
      await flight;
    } finally {
      spy.mockRestore();
      gate.resolve();
      controller.stopTimers();
    }
  });

  it("reclaims parked occupancy on discard and reset", async () => {
    const gate = Promise.withResolvers<void>();
    const queue = new RuntimeWriteQueue(() => {});
    queue.enqueue("t", [delta("held")]);
    const flight = queue.flushThreadThroughAsync("t", 1, () => gate.promise);
    queue.enqueue("t", [delta("parked")]);
    queue.spillQueuedText("t");
    const store = queue["spill"]!;
    const db = store["db"];
    expect(store.records).toBe(1);
    queue.discard("t");
    expect(store.records).toBe(0);
    expect(store.bytes).toBe(0);
    expect(db.open).toBe(false);
    gate.resolve();
    await flight;
    queue.clear();
  });

  it("relieves unrelated count pressure with the ordinary busy timeout", async () => {
    const gate = Promise.withResolvers<void>();
    const sync =
      vi.fn<
        (_threadId: string, _events: readonly RuntimeEvent[], _busyTimeoutMs?: number) => void
      >();
    const controller = new RuntimePersistenceController({
      write: sync,
      bounds: { maxPendingEventsPerThread: 1 },
      flushIntervalMs: 60_000,
      resolveAsyncWriters: () => ({
        writeAsync: () => gate.promise,
        atomicBatchWriterAsync: async () => ({ kind: "committed" }),
      }),
    });
    try {
      controller.admit("held", [delta("held")]);
      const flight = controller.commitThreadPrefixAsync("held");
      controller.admit("other", [delta("first")]);
      expect(controller.admit("other", [delta("second")])).toMatchObject({
        kind: "accepted",
        refusedEvents: 0,
      });
      expect(sync).toHaveBeenCalledWith("other", expect.any(Array), 100);
      gate.resolve();
      await flight;
    } finally {
      gate.resolve();
      controller.stopTimers();
    }
  });

  it("does not acknowledge new work when an old worker plan settles after reset", async () => {
    const gate = Promise.withResolvers<void>();
    const queue = new RuntimeWriteQueue(() => {});
    queue.enqueue("t", [delta("old")]);
    const flight = queue.flushThreadThroughAsync("t", 1, () => gate.promise);
    queue.clear();
    queue.enqueue("t", [delta("new")]);
    gate.resolve();
    await flight;
    expect(queue.pendingEvents("t")).toBe(1);
    expect(queue.committedThrough("t")).toBe(0);
    queue.clear();
  });

  it.each(["discard", "reset"] as const)(
    "skips a stale parked retry entry after %s",
    async (action) => {
      const held = Promise.withResolvers<void>();
      const queue = new RuntimeWriteQueue(() => {});
      queue.enqueue("held", [delta("held")]);
      const flight = queue.flushThreadThroughAsync("held", 1, () => held.promise);
      queue.enqueue("a", [delta("first")]);
      queue.enqueue("b", [delta("parked")]);
      expect(queue.spillQueuedText("b")).toBe(true);
      held.resolve();
      await flight;
      const budget = { maxThreads: 4, maxBytes: 100_000, maxMs: 1000 };
      await queue.flushBudgetedAsync(budget, {
        atomicBatchWriterAsync: async () => ({ kind: "rolled-back", error: new Error("rollback") }),
        writeAsync: async () => {
          throw new Error("retry");
        },
      });
      const gate = Promise.withResolvers<void>();
      const calls: string[] = [];
      const retry = queue.flushBudgetedAsync(budget, {
        atomicBatchWriterAsync: async () => ({ kind: "committed" }),
        writeAsync: async (id) => {
          calls.push(id);
          await gate.promise;
        },
      });
      expect(calls).toEqual(["a"]);
      if (action === "discard") queue.discard("b");
      else queue.clear();
      queue.enqueue("b", [delta("new")]);
      gate.resolve();
      expect((await retry).failure).toBeNull();
      expect(calls).toEqual(["a"]);
      expect(queue.pendingEvents("b")).toBe(1);
      queue.clear();
    },
  );

  it("defers hydration behind an unrelated grant and charges discarded worker text", async () => {
    const first = Promise.withResolvers<void>();
    const queue = new RuntimeWriteQueue(() => {}, { maxPendingBytesGlobal: 1600 });
    queue.enqueue("a", [delta("held")]);
    const old = queue.flushThreadThroughAsync("a", 1, () => first.promise);
    const parked = delta("x".repeat(1100));
    queue.enqueue("a", [parked]);
    expect(queue.spillQueuedText("a")).toBe(true);
    first.resolve();
    await old;
    const incoming = delta("y".repeat(1100));
    const size = estimateRuntimeEventBytes(incoming);
    const grant = queue.reserveAdmission("b", {
      eventCount: 1,
      eventBytes: size,
      maxEventBytes: size,
    });
    if (grant.kind !== "granted") throw new Error("expected reservation");
    const writer = vi.fn<() => Promise<void>>(async () => {});
    expect(await queue.flushThreadThroughAsync("a", 2, writer)).toMatchObject({ kind: "failed" });
    expect(writer).not.toHaveBeenCalled();
    expect(queue.enqueueReserved("b", grant.reservation.id, [incoming])).toMatchObject({
      kind: "accepted",
    });
    expect((await queue.flushThreadThroughAsync("b", 3, async () => {})).kind).toBe("committed");
    const gate = Promise.withResolvers<void>();
    const flight = queue.flushThreadThroughAsync("a", 2, () => gate.promise);
    expect(
      queue.pendingBytes() + queue.capacitySnapshot().global.reservedBytes,
    ).toBeLessThanOrEqual(1600);
    const before = queue.pendingBytes();
    queue.discard("a");
    expect(queue.pendingBytes()).toBe(before);
    expect(queue.pendingBytes("a")).toBe(estimateRuntimeEventBytes(parked));
    gate.resolve();
    await flight;
    await Promise.resolve();
    expect(queue.pendingBytes("a")).toBe(0);
    queue.clear();
  });

  it.each(["sync", "async"] as const)(
    "isolates a broken scratch row in %s budgeted flushes",
    async (mode) => {
      const gate = Promise.withResolvers<void>();
      const calls: string[] = [];
      const queue = new RuntimeWriteQueue((id) => {
        calls.push(id);
      });
      queue.enqueue("held", [delta("held")]);
      const held = queue.flushThreadThroughAsync("held", 1, () => gate.promise);
      const parked = queue.enqueue("a", [delta("parked")]);
      queue.enqueue("b", [delta("healthy")]);
      queue.spillQueuedText("a");
      gate.resolve();
      await held;
      queue["spill"]!["db"].prepare("DELETE FROM stream_text WHERE seq = ?").run(parked.persistSeq);
      const budget = { maxThreads: 4, maxBytes: 100_000, maxMs: 1000 };
      const result =
        mode === "sync"
          ? queue.flushBudgeted(budget)
          : await queue.flushBudgetedAsync(budget, {
              writeAsync: async (id) => {
                calls.push(id);
              },
              atomicBatchWriterAsync: async (plans) => {
                calls.push(...plans.map((plan) => plan.threadId));
                return { kind: "committed" };
              },
            });
      expect(result.failure?.threadId).toBe("a");
      expect(result.committedEvents).toBe(1);
      expect(calls).toEqual(["b"]);
      expect(queue.pendingEvents("a")).toBe(1);
      expect(queue.pendingEvents("b")).toBe(0);
      queue.clear();
    },
  );

  it("releases individual retry planning protection before a later parked-head fallback", async () => {
    const queue = new RuntimeWriteQueue(() => {}, { maxPendingBytesPerThread: 1600 });
    const budget = { maxThreads: 4, maxBytes: 100_000, maxMs: 1000 };
    queue.enqueue("a", [delta("first")]);
    queue.enqueue("b", [delta("second")]);
    await queue.flushBudgetedAsync(budget, {
      writeAsync: async () => {
        throw new Error("retry");
      },
      atomicBatchWriterAsync: async () => ({ kind: "rolled-back", error: new Error("rollback") }),
    });
    const calls: string[] = [];
    await queue.flushBudgetedAsync(budget, {
      writeAsync: async (id) => {
        calls.push(id);
      },
      atomicBatchWriterAsync: async () => ({ kind: "committed" }),
    });
    expect(calls).toEqual(["a", "b"]);
    expect(queue["planningPrefixes"].size).toBe(0);
    const gate = Promise.withResolvers<void>();
    const held = queue.enqueue("held", [delta("held")]);
    const flight = queue.flushThreadThroughAsync("held", held.persistSeq, () => gate.promise);
    const parked = queue.enqueue("c", [delta("a".repeat(1000))]);
    expect(queue.spillQueuedText("c")).toBe(true);
    queue.enqueue("c", [
      {
        type: "item.started",
        threadId: "c",
        itemId: "user",
        itemType: "user_message",
        payload: { text: "b".repeat(1000) },
      },
    ]);
    gate.resolve();
    await flight;
    expect(queue.flushThreadThrough("c", parked.persistSeq).kind).toBe("committed");
    expect(queue.flushThread("c").kind).toBe("committed");
    queue.clear();
  });

  it.each(["sync", "async"] as const)(
    "keeps healthy parked-head fallback available after a scratch failure in %s",
    async (mode) => {
      const writes: string[] = [];
      const queue = new RuntimeWriteQueue((id) => writes.push(id), {
        maxPendingBytesPerThread: 1600,
      });
      const gate = Promise.withResolvers<void>();
      queue.enqueue("held", [delta("held")]);
      const flight = queue.flushThreadThroughAsync("held", 1, () => gate.promise);
      const broken = queue.enqueue("a", [delta("broken")]);
      queue.spillQueuedText("a");
      queue.enqueue("b", [delta("a".repeat(1000))]);
      queue.spillQueuedText("b");
      queue.enqueue("b", [
        {
          type: "item.started",
          threadId: "b",
          itemId: "user",
          itemType: "user_message",
          payload: { text: "b".repeat(1000) },
        },
      ]);
      gate.resolve();
      await flight;
      queue["spill"]!["db"].prepare("DELETE FROM stream_text WHERE seq = ?").run(broken.persistSeq);
      const budget = { maxThreads: 4, maxBytes: 100_000, maxMs: 1000 };
      const result =
        mode === "sync"
          ? queue.flushBudgeted(budget)
          : await queue.flushBudgetedAsync(budget, {
              writeAsync: async (id) => {
                writes.push(id);
              },
              atomicBatchWriterAsync: async () => ({ kind: "committed" }),
            });
      expect(result.failure?.threadId).toBe("a");
      expect(result.committedEvents).toBe(1);
      expect(writes).toEqual(["b"]);
      expect(queue.pendingEvents("a")).toBe(1);
      expect(queue.flushThread("b").kind).toBe("committed");
      expect(writes).toEqual(["b", "b"]);
      expect(queue.flushThread("a").kind).toBe("failed");
      queue.clear();
    },
  );

  it.each([false, true])(
    "keeps admission healthy after scratch failure, but preserves main database faults (main fault: %s)",
    async (mainFault) => {
      const signals: string[] = [];
      const writes: string[] = [];
      const failures: string[] = [];
      const controller = new RuntimePersistenceController({
        write: (id) => {
          writes.push(id);
        },
        flushIntervalMs: 60_000,
        onSignal: (signal) => signals.push(signal.kind),
        onFailure: (_error, _kind, id) => failures.push(id ?? "global"),
        resolveAsyncWriters: () => ({
          writeAsync: async (id) => {
            if (mainFault) throw Object.assign(new Error("corrupt"), { code: "SQLITE_CORRUPT" });
            writes.push(id);
          },
          atomicBatchWriterAsync: async () => ({ kind: "committed" }),
        }),
      });
      const queue = controller["queue"];
      const gate = Promise.withResolvers<void>();
      queue.enqueue("held", [delta("held")]);
      const flight = queue.flushThreadThroughAsync("held", 1, () => gate.promise);
      const broken = queue.enqueue("a", [delta("parked")]);
      queue.spillQueuedText("a");
      queue.enqueue("b", [delta("healthy")]);
      gate.resolve();
      await flight;
      queue["spill"]!["db"].prepare("DELETE FROM stream_text WHERE seq = ?").run(broken.persistSeq);
      controller["runFlushCycle"]();
      await new Promise<void>((resolve) => setImmediate(resolve));
      const size = estimateRuntimeEventBytes(delta("new"));
      const quote = controller.reserveAdmission("c", {
        eventCount: 1,
        eventBytes: size,
        maxEventBytes: size,
      });
      expect(queue.pendingEvents("a")).toBe(1);
      expect(signals).toEqual(mainFault ? ["stop"] : []);
      expect(quote.kind).toBe(mainFault ? "blocked" : "granted");
      expect(writes).toEqual(mainFault ? [] : ["b"]);
      expect(failures).toEqual(mainFault ? ["b"] : ["a"]);
      expect(controller.barrier("a").kind).toBe("degraded");
      expect(controller.getState()).toBe(mainFault ? "refusing" : "healthy");
      controller.stopTimers();
      queue.clear();
    },
  );

  it("ignores a stale storage failure without clearing a new in-flight cycle", async () => {
    const old = Promise.withResolvers<void>();
    const fresh = Promise.withResolvers<void>();
    const signals: string[] = [];
    let writes = 0;
    const controller = new RuntimePersistenceController({
      write: () => {},
      flushIntervalMs: 60_000,
      onSignal: (signal) => signals.push(signal.kind),
      resolveAsyncWriters: () => ({
        writeAsync: () => (++writes === 1 ? old.promise : fresh.promise),
        atomicBatchWriterAsync: async () => ({ kind: "committed" }),
      }),
    });
    try {
      controller.admit("a", [delta("old")]);
      controller["runFlushCycle"]();
      controller.resetForNewConnection();
      controller.admit("b", [delta("new")]);
      controller["runFlushCycle"]();
      old.reject(Object.assign(new Error("disk full"), { code: "SQLITE_FULL" }));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(controller.getState()).toBe("healthy");
      expect(signals).toEqual([]);
      expect(controller["asyncFlushInFlight"]).toBe(true);
      expect(controller.pendingStats().events).toBe(1);
      fresh.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(controller.pendingStats().events).toBe(0);
    } finally {
      fresh.resolve();
      controller.stopTimers();
    }
  });

  it("closes an empty scratch store when its first actual insert hits SQLITE_FULL", async () => {
    const gate = Promise.withResolvers<void>();
    const queue = new RuntimeWriteQueue(() => {});
    queue.enqueue("t", [delta("held")]);
    const flight = queue.flushThreadThroughAsync("t", 1, () => gate.promise);
    queue.enqueue("t", [delta("x".repeat(1_000_000))]);
    const original = RuntimeWriteQueueSpill.prototype.put;
    let store: RuntimeWriteQueueSpill | undefined;
    let code: string | undefined;
    const spy = vi.spyOn(RuntimeWriteQueueSpill.prototype, "put").mockImplementation(function (
      this: RuntimeWriteQueueSpill,
      seq,
      text,
    ) {
      store = this;
      const db = this["db"];
      db.pragma(`max_page_count = ${db.pragma("page_count", { simple: true })}`);
      try {
        return original.call(this, seq, text);
      } catch (error) {
        code = (error as { code: string }).code;
        throw error;
      }
    });
    try {
      expect(queue.spillQueuedText("t")).toBe(false);
      expect(code).toBe("SQLITE_FULL");
      expect(store?.["db"].open).toBe(false);
      expect(queue["spill"]).toBeNull();
      gate.resolve();
      await flight;
      expect(queue.flushThread("t").kind).toBe("committed");
    } finally {
      spy.mockRestore();
      gate.resolve();
      queue.clear();
    }
  });

  it("preserves existing parked rows when a later insert hits SQLITE_FULL", () => {
    const store = new RuntimeWriteQueueSpill();
    try {
      store.put(1, "saved".repeat(100));
      const db = store["db"];
      expect(db.pragma("journal_mode", { simple: true })).not.toBe("off");
      db.pragma(`max_page_count = ${db.pragma("page_count", { simple: true })}`);
      expect(() => store.put(2, "x".repeat(1_000_000))).toThrow(/full/i);
      expect(store.records).toBe(1);
      expect(store.get(1)).toBe("saved".repeat(100));
    } finally {
      store.close();
    }
  });

  it("signals spilled and released capacity without claiming a commit", async () => {
    const changes: string[] = [];
    const queue = new RuntimeWriteQueue(
      () => {},
      {},
      undefined,
      undefined,
      (change) => changes.push(change.kind),
    );
    const gate = Promise.withResolvers<void>();
    queue.enqueue("t", [delta("held")]);
    const flight = queue.flushThreadThroughAsync("t", 1, () => gate.promise);
    queue.enqueue("t", [delta("parked")]);
    queue.spillQueuedText("t");
    expect(changes).toContain("spilled");
    expect(changes).not.toContain("committed");
    queue.discard("t");
    gate.reject(new Error("rollback"));
    await flight;
    await Promise.resolve();
    expect(changes).toContain("plan-released");
    expect(changes).not.toContain("committed");
    queue.clear();
  });

  it("retains worker-owned bytes through a reset until its write settles", async () => {
    const gate = Promise.withResolvers<void>();
    const queue = new RuntimeWriteQueue(() => {});
    queue.enqueue("t", [delta("worker".repeat(10_000))]);
    const initialBytes = queue.pendingBytes("t");
    const flush = queue.flushThreadThroughAsync("t", Number.MAX_SAFE_INTEGER, () => gate.promise);
    queue.clear();
    expect(queue.pendingBytes("t")).toBe(initialBytes);
    gate.resolve();
    await flush;
    await Promise.resolve();
    expect(queue.pendingBytes("t")).toBe(0);
  });
});

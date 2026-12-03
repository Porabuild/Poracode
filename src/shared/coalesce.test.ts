import { describe, expect, it } from "vitest";
import { appendCoalescedRuntimeEvent, coalesceByKey, coalesceRuntimeEvents } from "./coalesce";
import type { RuntimeEvent } from "./contracts";

function delta(
  text: string,
  options: {
    itemId?: string;
    stream?: "assistant_text" | "reasoning_text";
    replace?: boolean;
  } = {},
): RuntimeEvent {
  const base = {
    type: "content.delta" as const,
    threadId: "t",
    itemId: options.itemId ?? "i",
    stream: options.stream ?? "assistant_text",
    delta: text,
  };
  const replace = options.replace;
  return replace === undefined ? base : { ...base, replace };
}

describe("coalesceByKey", () => {
  it("shares one in-flight promise per key", () => {
    const inFlight = new Map<string, Promise<number>>();
    const pending = Promise.withResolvers<number>();
    let calls = 0;
    const run = () => {
      calls += 1;
      return pending.promise;
    };

    const a = coalesceByKey(inFlight, "k", run);
    const b = coalesceByKey(inFlight, "k", run);
    expect(a).toBe(b);
    expect(calls).toBe(1);
    expect(inFlight.has("k")).toBe(true);
  });

  it("evicts the key once the promise settles", async () => {
    const inFlight = new Map<string, Promise<number>>();
    const pending = Promise.withResolvers<number>();
    const a = coalesceByKey(inFlight, "k", () => pending.promise);

    pending.resolve(7);
    expect(await a).toBe(7);
    expect(inFlight.has("k")).toBe(false);
  });

  it("runs fresh work after the key has settled", async () => {
    const inFlight = new Map<string, Promise<number>>();
    const first = Promise.withResolvers<number>();
    const second = Promise.withResolvers<number>();
    let calls = 0;
    const run = () => {
      calls += 1;
      return calls === 1 ? first.promise : second.promise;
    };

    const a = coalesceByKey(inFlight, "k", run);
    first.resolve(7);
    await a;

    const c = coalesceByKey(inFlight, "k", run);
    expect(calls).toBe(2);
    second.resolve(9);
    expect(await c).toBe(9);
  });

  it("keys work independently", async () => {
    const inFlight = new Map<string, Promise<string>>();
    const a = coalesceByKey(inFlight, "a", () => Promise.resolve("A"));
    const b = coalesceByKey(inFlight, "b", () => Promise.resolve("B"));
    expect(await a).toBe("A");
    expect(await b).toBe("B");
  });

  it("evicts the key after the promise rejects", async () => {
    const inFlight = new Map<string, Promise<number>>();
    const pending = Promise.withResolvers<number>();
    const error = new Error("rate limited");
    const a = coalesceByKey(inFlight, "k", () => pending.promise);

    pending.reject(error);
    await expect(a).rejects.toBe(error);
    expect(inFlight.has("k")).toBe(false);
  });

  it("a stale settle keeps a newer in-flight promise for the key", async () => {
    const inFlight = new Map<string, Promise<number>>();
    const pending = Promise.withResolvers<number>();
    const stale = coalesceByKey(inFlight, "k", () => pending.promise);
    const newer = Promise.withResolvers<number>().promise;
    inFlight.set("k", newer);

    pending.resolve(1);
    expect(await stale).toBe(1);
    expect(inFlight.get("k")).toBe(newer);
  });
});

describe("appendCoalescedRuntimeEvent", () => {
  it("an empty target takes the event unchanged", () => {
    const target: RuntimeEvent[] = [];
    appendCoalescedRuntimeEvent(target, delta("hello"));
    expect(target).toEqual([delta("hello")]);
  });

  it("a preceding non-delta event prevents a merge", () => {
    const preceding: RuntimeEvent = { type: "item.completed", threadId: "t", itemId: "i" };
    const target: RuntimeEvent[] = [preceding];
    appendCoalescedRuntimeEvent(target, delta("hello"));
    expect(target).toEqual([preceding, delta("hello")]);
  });

  it("an incoming non-delta event after a delta prevents a merge", () => {
    const preceding = delta("aaaa");
    const incoming: RuntimeEvent = { type: "item.completed", threadId: "t", itemId: "i" };
    const target: RuntimeEvent[] = [preceding];
    appendCoalescedRuntimeEvent(target, incoming);
    expect(target).toEqual([delta("aaaa"), incoming]);
  });

  it("a different item id prevents a merge", () => {
    const target: RuntimeEvent[] = [delta("aaaa")];
    appendCoalescedRuntimeEvent(target, delta("bb", { itemId: "other" }));
    expect(target).toEqual([delta("aaaa"), delta("bb", { itemId: "other" })]);
  });

  it("a different stream prevents a merge", () => {
    const target: RuntimeEvent[] = [delta("aaaa")];
    appendCoalescedRuntimeEvent(target, delta("bb", { stream: "reasoning_text" }));
    expect(target).toEqual([delta("aaaa"), delta("bb", { stream: "reasoning_text" })]);
  });

  it("a replace event wins even below a small bound", () => {
    const target: RuntimeEvent[] = [delta("aaaa")];
    appendCoalescedRuntimeEvent(target, delta("x", { replace: true }), 1);
    expect(target).toEqual([delta("x", { replace: true })]);
  });

  it("merges when the combined delta is below the bound", () => {
    const target: RuntimeEvent[] = [delta("aa")];
    appendCoalescedRuntimeEvent(target, delta("bb"), 5);
    expect(target).toEqual([delta("aabb")]);
  });

  it("merges when the combined delta equals the bound", () => {
    const target: RuntimeEvent[] = [delta("aa")];
    appendCoalescedRuntimeEvent(target, delta("bb"), 4);
    expect(target).toEqual([delta("aabb")]);
  });

  it("does not merge when the combined delta exceeds the bound", () => {
    const target: RuntimeEvent[] = [delta("aa")];
    appendCoalescedRuntimeEvent(target, delta("bb"), 3);
    expect(target).toEqual([delta("aa"), delta("bb")]);
  });
});

describe("coalesceRuntimeEvents", () => {
  it("retains snapshot replacement semantics while coalescing subsequent deltas", () => {
    expect(
      coalesceRuntimeEvents([delta("stale"), delta("correct", { replace: true }), delta(" tail")]),
    ).toEqual([delta("correct tail", { replace: true })]);
  });

  it("stops merging appends past the merged-length bound", () => {
    expect(
      coalesceRuntimeEvents([delta("aaaa", { replace: true }), delta("bbbb"), delta("cc")], 6),
    ).toEqual([delta("aaaa", { replace: true }), delta("bbbbcc")]);
  });

  it("keeps replace precedence over an in-progress append at the bound", () => {
    expect(coalesceRuntimeEvents([delta("aaaa"), delta("new", { replace: true })], 2)).toEqual([
      delta("new", { replace: true }),
    ]);
  });

  it("an empty sequence", () => {
    expect(coalesceRuntimeEvents([])).toEqual([]);
  });
});

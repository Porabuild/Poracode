import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeEvent } from "@/shared/contracts";
import type { SupervisorEvent } from "@/shared/ipc";
import { RuntimeEventRouter } from "./runtimeEventRouter";
import { SubAgentRegistry } from "./subAgentRegistry";

function makeRouter() {
  const emit = vi.fn<(event: SupervisorEvent) => void>();
  return { router: new RuntimeEventRouter(emit), emit };
}

function collectEmittedRuntimeEvents(
  emit: ReturnType<typeof vi.fn<(event: SupervisorEvent) => void>>,
): RuntimeEvent[] {
  const events: RuntimeEvent[] = [];
  for (const call of emit.mock.calls) {
    const payload = call[0];
    if (payload.type === "thread-runtime-event") {
      events.push(payload.event);
    } else if (payload.type === "thread-runtime-events") {
      events.push(...payload.events);
    } else if (payload.type === "thread-runtime-events-multi") {
      for (const batch of payload.batches) events.push(...batch.events);
    }
  }
  return events;
}

describe("RuntimeEventRouter", () => {
  it("observes request custody immediately with the producer's authoritative thread while delivery is paused", () => {
    const observed = vi.fn<(threadId: string, event: RuntimeEvent) => void>();
    const emit = vi.fn<(event: SupervisorEvent) => void>();
    const router = new RuntimeEventRouter(emit, { onRequestEvent: observed });
    router.setPaused(true);
    const opened = {
      type: "request.opened" as const,
      threadId: "payload-thread",
      requestId: "ask",
      requestType: "tool_call_approval" as const,
      payload: { summary: "Allow?" },
    };
    const resolved = {
      type: "request.resolved" as const,
      threadId: "payload-thread",
      requestId: "ask",
      outcome: "cancelled" as const,
    };
    router.append("producer-thread", opened);
    router.append("producer-thread", resolved);
    expect(observed.mock.calls).toEqual([
      ["producer-thread", opened],
      ["producer-thread", resolved],
    ]);
    expect(emit).not.toHaveBeenCalled();
    router.flushAllForShutdown();
  });
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("drains buffered child events before the parent completion and clears stale child routing", () => {
    const { router, emit } = makeRouter();
    const threadId = "t1";
    const parentId = "task-1";

    router.append(threadId, {
      type: "item.started",
      threadId,
      itemId: parentId,
      itemType: "tool_call",
      payload: { name: "Task", status: "running" },
    });
    router.append(threadId, {
      type: "item.started",
      threadId,
      itemId: "child-1",
      itemType: "assistant_message",
      parentItemId: parentId,
    });
    router.append(threadId, {
      type: "item.started",
      threadId,
      itemId: "child-2",
      itemType: "tool_call",
      parentItemId: parentId,
      payload: { name: "Read", status: "running" },
    });
    router.append(threadId, {
      type: "item.completed",
      threadId,
      itemId: parentId,
    });

    vi.runAllTimers();

    expect(collectEmittedRuntimeEvents(emit).map((event) => event.type)).toEqual([
      "item.started",
      "item.started",
      "item.started",
      "item.completed",
    ]);
    expect(router.subscribe(threadId, parentId)).toEqual([]);

    emit.mockClear();
    router.append(threadId, {
      type: "item.updated",
      threadId,
      itemId: "child-2",
      payload: { status: "success" },
    });
    vi.runAllTimers();

    expect(collectEmittedRuntimeEvents(emit)).toEqual([
      {
        type: "item.updated",
        threadId,
        itemId: "child-2",
        payload: { status: "success" },
      },
    ]);
  });

  it("emits an untracked parent completion without creating buffered history", () => {
    const { router, emit } = makeRouter();
    const threadId = "t1";
    const parentId = "task-1";

    router.append(threadId, {
      type: "item.started",
      threadId,
      itemId: parentId,
      itemType: "tool_call",
      payload: { name: "Task", status: "running" },
    });
    router.append(threadId, {
      type: "item.completed",
      threadId,
      itemId: parentId,
    });

    vi.runAllTimers();

    expect(
      collectEmittedRuntimeEvents(emit).map(
        (event) => `${event.type}:${"itemId" in event ? event.itemId : ""}`,
      ),
    ).toEqual([`item.started:${parentId}`, `item.completed:${parentId}`]);
    expect(router.subscribe(threadId, parentId)).toEqual([]);
  });

  it("replays buffered child history onto the runtime stream on subscribe", () => {
    const { router, emit } = makeRouter();
    const threadId = "t1";
    const parentId = "task-1";

    router.append(threadId, {
      type: "item.started",
      threadId,
      itemId: parentId,
      itemType: "tool_call",
      payload: { name: "Task", status: "running" },
    });
    router.append(threadId, {
      type: "item.started",
      threadId,
      itemId: "child-1",
      itemType: "assistant_message",
      parentItemId: parentId,
    });
    router.append(threadId, {
      type: "content.delta",
      threadId,
      itemId: "child-1",
      stream: "assistant_text",
      delta: "hi",
    });
    router.append(threadId, {
      type: "item.started",
      threadId,
      itemId: "child-2",
      itemType: "tool_call",
      parentItemId: parentId,
      payload: { name: "Read", status: "running" },
    });
    vi.runAllTimers();
    emit.mockClear();

    // Subscribe drains the buffer onto the normal stream and returns empty history.
    expect(router.subscribe(threadId, parentId)).toEqual([]);
    vi.runAllTimers();

    const replayed = collectEmittedRuntimeEvents(emit);
    expect(replayed).toEqual([
      {
        type: "item.started",
        threadId,
        itemId: "child-1",
        itemType: "assistant_message",
        parentItemId: parentId,
      },
      {
        type: "content.delta",
        threadId,
        itemId: "child-1",
        stream: "assistant_text",
        delta: "hi",
      },
      {
        type: "item.started",
        threadId,
        itemId: "child-2",
        itemType: "tool_call",
        parentItemId: parentId,
        payload: { name: "Read", status: "running" },
      },
    ]);

    // Subsequent child events stream live without re-buffering or duplicating
    // the replayed history.
    emit.mockClear();
    router.append(threadId, {
      type: "item.completed",
      threadId,
      itemId: "child-2",
    });
    vi.runAllTimers();
    expect(collectEmittedRuntimeEvents(emit)).toEqual([
      {
        type: "item.completed",
        threadId,
        itemId: "child-2",
      },
    ]);

    // Second subscribe returns empty and does not re-emit.
    emit.mockClear();
    expect(router.subscribe(threadId, parentId)).toEqual([]);
    vi.runAllTimers();
    expect(collectEmittedRuntimeEvents(emit)).toEqual([]);
  });

  it("emits a child event that lands after the child's own completion ahead of the buffered child history", () => {
    const { router, emit } = makeRouter();
    const threadId = "t1";
    const parentId = "task-1";

    router.append(threadId, {
      type: "item.started",
      threadId,
      itemId: parentId,
      itemType: "tool_call",
      payload: { name: "Task", status: "running" },
    });
    router.append(threadId, {
      type: "item.started",
      threadId,
      itemId: "child-1",
      itemType: "assistant_message",
      parentItemId: parentId,
    });
    router.append(threadId, {
      type: "item.completed",
      threadId,
      itemId: "child-1",
    });
    const trailing: RuntimeEvent = {
      type: "content.delta",
      threadId,
      itemId: "child-1",
      stream: "assistant_text",
      delta: "trailing",
    };
    router.append(threadId, trailing);
    vi.runAllTimers();
    router.append(threadId, {
      type: "item.completed",
      threadId,
      itemId: parentId,
    });
    vi.runAllTimers();

    // Bug pin: resolveParent evicts the child→parent entry on the child's own
    // completion, so `trailing` bypassed the parent buffer and reached the
    // canonical stream before the child's buffered started/completed pair.
    const emitted = collectEmittedRuntimeEvents(emit);
    expect(
      emitted.map((event) => `${event.type}:${"itemId" in event ? event.itemId : ""}`),
    ).toEqual([
      `item.started:${parentId}`,
      "content.delta:child-1",
      "item.started:child-1",
      "item.completed:child-1",
      `item.completed:${parentId}`,
    ]);
    expect(emitted).toContainEqual(trailing);
  });

  // Bug: the pin above shows a post-completion child event overtaking the
  // child's buffered history. Right behavior keeps arrival order — retain
  // child→parent routing until the parent's own completion/clear. Fix = make
  // this pass and delete the pin.
  // oxlint-disable-next-line vitest/no-disabled-tests -- red test for a reported bug; unskip when child→parent routing survives the child's own completion
  it.skip("keeps a child event that lands after the child's own completion behind the buffered child history", () => {
    const { router, emit } = makeRouter();
    const threadId = "t1";
    const parentId = "task-1";

    router.append(threadId, {
      type: "item.started",
      threadId,
      itemId: parentId,
      itemType: "tool_call",
      payload: { name: "Task", status: "running" },
    });
    router.append(threadId, {
      type: "item.started",
      threadId,
      itemId: "child-1",
      itemType: "assistant_message",
      parentItemId: parentId,
    });
    router.append(threadId, {
      type: "item.completed",
      threadId,
      itemId: "child-1",
    });
    router.append(threadId, {
      type: "content.delta",
      threadId,
      itemId: "child-1",
      stream: "assistant_text",
      delta: "trailing",
    });
    vi.runAllTimers();
    router.append(threadId, {
      type: "item.completed",
      threadId,
      itemId: parentId,
    });
    vi.runAllTimers();

    expect(
      collectEmittedRuntimeEvents(emit).map(
        (event) => `${event.type}:${"itemId" in event ? event.itemId : ""}`,
      ),
    ).toEqual([
      `item.started:${parentId}`,
      "item.started:child-1",
      "item.completed:child-1",
      "content.delta:child-1",
      `item.completed:${parentId}`,
    ]);
  });
});

describe("SubAgentRegistry", () => {
  it("tracks a child item until the child completes", () => {
    const registry = new SubAgentRegistry();
    const threadId = "t1";
    const parentId = "task-1";

    expect(
      registry.resolveParent(threadId, {
        type: "item.started",
        threadId,
        itemId: "child-1",
        itemType: "assistant_message",
        parentItemId: parentId,
      }),
    ).toBe(parentId);
    expect(
      registry.resolveParent(threadId, {
        type: "content.delta",
        threadId,
        itemId: "child-1",
        stream: "assistant_text",
        delta: "hello",
      }),
    ).toBe(parentId);
    expect(
      registry.resolveParent(threadId, {
        type: "item.completed",
        threadId,
        itemId: "child-1",
      }),
    ).toBe(parentId);
    expect(
      registry.resolveParent(threadId, {
        type: "item.updated",
        threadId,
        itemId: "child-1",
        payload: { status: "success" },
      }),
    ).toBeUndefined();
  });

  it("drains buffered events on subscribe and marks the parent subscribed", () => {
    const registry = new SubAgentRegistry();
    const threadId = "t1";
    const parentId = "task-1";
    const event: RuntimeEvent = {
      type: "item.started",
      threadId,
      itemId: "child-1",
      itemType: "assistant_message",
      parentItemId: parentId,
    };

    registry.bufferEvent(threadId, parentId, event);

    expect(registry.hasBuffer(threadId, parentId)).toBe(true);
    expect(registry.subscribe(threadId, parentId)).toEqual([event]);
    expect(registry.hasBuffer(threadId, parentId)).toBe(false);
    expect(registry.isSubscribed(threadId, parentId)).toBe(true);

    registry.unsubscribe(threadId, parentId);

    expect(registry.isSubscribed(threadId, parentId)).toBe(false);
  });

  it("compacts adjacent buffered deltas without changing stream order", () => {
    const registry = new SubAgentRegistry();
    const threadId = "t1";
    const parentId = "task-1";

    registry.bufferEvent(threadId, parentId, {
      type: "content.delta",
      threadId,
      itemId: "child-1",
      stream: "assistant_text",
      delta: "hel",
    });
    registry.bufferEvent(threadId, parentId, {
      type: "content.delta",
      threadId,
      itemId: "child-1",
      stream: "assistant_text",
      delta: "lo",
    });
    registry.bufferEvent(threadId, parentId, {
      type: "content.delta",
      threadId,
      itemId: "child-1",
      stream: "reasoning_text",
      delta: "why",
    });
    registry.bufferEvent(threadId, parentId, {
      type: "content.delta",
      threadId,
      itemId: "child-1",
      stream: "assistant_text",
      delta: "!",
    });

    expect(registry.subscribe(threadId, parentId)).toEqual([
      {
        type: "content.delta",
        threadId,
        itemId: "child-1",
        stream: "assistant_text",
        delta: "hello",
      },
      {
        type: "content.delta",
        threadId,
        itemId: "child-1",
        stream: "reasoning_text",
        delta: "why",
      },
      {
        type: "content.delta",
        threadId,
        itemId: "child-1",
        stream: "assistant_text",
        delta: "!",
      },
    ]);
  });
});

describe("scoped subagent viewer leases", () => {
  const threadId = "t1";
  const parentId = "task-1";
  const viewerA = "11111111-1111-4111-8111-111111111111";
  const viewerB = "22222222-2222-4222-8222-222222222222";

  function childEvent(itemId: string): RuntimeEvent {
    return {
      type: "item.started",
      threadId,
      itemId,
      itemType: "assistant_message",
      parentItemId: parentId,
    };
  }

  it("drains one buffered prefix, renews the same viewer, and releases only matching ids", () => {
    let now = 1_000;
    const registry = new SubAgentRegistry({ now: () => now });
    registry.bufferEvent(threadId, parentId, childEvent("child-1"));

    expect(registry.subscribeWithLease(threadId, parentId, viewerA)).toEqual({
      history: [childEvent("child-1")],
      leaseMs: 90_000,
    });
    now += 30_000;
    expect(registry.subscribeWithLease(threadId, parentId, viewerA)).toEqual({
      history: [],
      leaseMs: 90_000,
    });
    expect(registry.subscribeWithLease(threadId, parentId, viewerB)).toEqual({
      history: [],
      leaseMs: 90_000,
    });
    expect(registry.isSubscribed(threadId, parentId)).toBe(true);

    registry.unsubscribe(threadId, parentId, "unknown-viewer");
    expect(registry.isSubscribed(threadId, parentId)).toBe(true);
    // Legacy release cannot evict scoped viewers.
    registry.unsubscribe(threadId, parentId);
    expect(registry.isSubscribed(threadId, parentId)).toBe(true);
    registry.unsubscribe(threadId, parentId, viewerA);
    expect(registry.isSubscribed(threadId, parentId)).toBe(true);
    registry.unsubscribe(threadId, parentId, viewerB);
    expect(registry.isSubscribed(threadId, parentId)).toBe(false);
  });

  it("expires lazily and extends the lease on same-id renewal", () => {
    let now = 0;
    const registry = new SubAgentRegistry({ now: () => now });
    registry.subscribeWithLease(threadId, parentId, viewerA);
    now = 89_000;
    expect(registry.subscribeWithLease(threadId, parentId, viewerA).leaseMs).toBe(90_000);
    now = 178_000;
    expect(registry.isSubscribed(threadId, parentId)).toBe(true);
    now = 179_001;
    expect(registry.isSubscribed(threadId, parentId)).toBe(false);

    registry.bufferEvent(threadId, parentId, childEvent("child-2"));
    expect(registry.subscribeWithLease(threadId, parentId, viewerB)).toEqual({
      history: [childEvent("child-2")],
      leaseMs: 90_000,
    });
  });

  it("checks and prunes only the requested parent's expiry", () => {
    let now = 0;
    const registry = new SubAgentRegistry({ now: () => now });
    registry.subscribeWithLease("a", parentId, viewerA);
    now = 50_000;
    registry.subscribeWithLease("b", parentId, viewerB);
    now = 100_000;

    expect(registry.isSubscribed("a", parentId)).toBe(false);
    expect(registry.isSubscribed("b", parentId)).toBe(true);
    expect(registry.liveViewerLeaseCount()).toBe(1);
  });

  it("bounds live admissions globally and frees only expired entries", () => {
    let now = 0;
    const registry = new SubAgentRegistry({ now: () => now, maxLiveViewers: 2 });
    registry.subscribeWithLease("a", parentId, viewerA);
    registry.subscribeWithLease("b", parentId, viewerB);
    expect(() =>
      registry.subscribeWithLease("c", parentId, "33333333-3333-4333-8333-333333333333"),
    ).toThrow(/Too many active subagent viewers/);
    expect(registry.isSubscribed("a", parentId)).toBe(true);
    expect(registry.isSubscribed("b", parentId)).toBe(true);
    expect(registry.isSubscribed("c", parentId)).toBe(false);

    now = 90_001;
    expect(() =>
      registry.subscribeWithLease("c", parentId, "33333333-3333-4333-8333-333333333333"),
    ).not.toThrow();
    expect(registry.liveViewerLeaseCount()).toBe(1);
  });

  it("passes a granted lease through the router while legacy callers keep the exact shape", () => {
    const { router, emit } = makeRouter();
    expect(router.subscribeWithLease(threadId, parentId, viewerA)).toEqual({
      history: [],
      leaseMs: 90_000,
    });
    expect(router.subscribeWithLease(threadId, parentId)).toEqual({ history: [] });
    expect(router.subscribe(threadId, parentId)).toEqual([]);

    router.append(threadId, childEvent("child-live"));
    router.flush();
    expect(collectEmittedRuntimeEvents(emit)).toEqual([childEvent("child-live")]);
  });

  it("clears legacy and scoped subscriptions on parent completion or thread close", () => {
    const registry = new SubAgentRegistry();
    registry.subscribe(threadId, parentId);
    registry.subscribeWithLease(threadId, parentId, viewerA);
    expect(registry.isSubscribed(threadId, parentId)).toBe(true);
    registry.clear(threadId, parentId);
    expect(registry.isSubscribed(threadId, parentId)).toBe(false);

    registry.subscribe(threadId, parentId);
    registry.subscribeWithLease(threadId, parentId, viewerB);
    registry.clearAllForThread(threadId);
    expect(registry.isSubscribed(threadId, parentId)).toBe(false);
  });
});

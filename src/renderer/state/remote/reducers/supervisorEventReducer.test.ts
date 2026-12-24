import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeEvent, Thread } from "@/shared/contracts";
import { RemoteDesktopClient, type RemoteBoundedThreadHistoryResult } from "@/shared/remote/client";
import {
  forgetBoundedHistoryThreadByViewId,
  readBoundedHistoryTail,
  recordHistoryTail,
} from "@/renderer/state/remoteServers/catalog/boundedHistoryRegistry";
import { useAppStore } from "@/renderer/state/appStore";
import { forgetHistoryBaselines } from "@/renderer/state/historyBaselines";
import "@/renderer/state/hostThreadHistory";
import { thread as historyThread } from "@/renderer/state/remote/cappedHistory.testFixtures";
import { clearThreadHistoryNotice } from "@/renderer/state/remote/historyNoticeStore";
import { projectRemoteThread } from "@/renderer/state/remoteProjection";
import {
  __resetEventSocketRegistryForTest,
  remoteServerHostSession,
} from "@/renderer/state/remoteServers/eventSocketRegistry";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";

// Observe selector-cache invalidation while keeping every real export.
vi.mock("@/renderer/components/thread/ChatPane/chatPaneSelectors", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/renderer/components/thread/ChatPane/chatPaneSelectors")
    >();
  return {
    ...actual,
    clearRuntimeItemStoreSelectorCacheForThread: vi.fn<
      typeof actual.clearRuntimeItemStoreSelectorCacheForThread
    >(actual.clearRuntimeItemStoreSelectorCacheForThread),
  };
});

vi.mock("@/renderer/state/chatRuntimePersister", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/renderer/state/chatRuntimePersister")>();
  return {
    ...actual,
    rehydrateThreadRuntimeItemsAfterReset: vi.fn<() => Promise<boolean>>(async () => true),
  };
});

import { clearRuntimeItemStoreSelectorCacheForThread as clearSelectorCache } from "@/renderer/components/thread/ChatPane/chatPaneSelectors";
import {
  hasHydratedThreadRuntimeItems,
  invalidateThreadRuntimeHydration,
  rehydrateThreadRuntimeItemsAfterReset,
} from "@/renderer/state/chatRuntimePersister";
import { clearLiveObservedCrossagentItems } from "@/renderer/state/slices/staleSubAgents";
import { createHostHistoryRecovery } from "./hostHistoryRecovery";
import {
  createSupervisorEventReducer,
  type RuntimeEventRecoveryStrategy,
  type RuntimeQueueArbitration,
  type SupervisorEventReducer,
} from "./supervisorEventReducer";

const itemStarted = (itemId: string) => ({
  type: "item.started" as const,
  threadId: "thread-1",
  itemId,
  itemType: "assistant_message" as const,
});

const runtimeEvent = (threadId: string, itemId: string) => ({
  type: "thread-runtime-event" as const,
  threadId,
  event: { ...itemStarted(itemId), threadId },
});

/** A recovery strategy with no async work: overflow declines, reset resumes inline. */
const inlineRecovery: RuntimeEventRecoveryStrategy = {
  recoverFromQueueOverflow: () => undefined,
  recoverFromThreadReset: (_threadId, resume) => {
    resume();
  },
};

const localStrategy = (): RuntimeEventRecoveryStrategy =>
  createHostHistoryRecovery({
    getArbitration: () => ({
      hasUnsequenced: () => false,
      discardThroughSequence: () => undefined,
    }),
  }).strategy;

const itemIds = (threadId = "thread-1"): readonly string[] | undefined =>
  useAppStore.getState().runtimeItemIdsByThread[threadId];

const resetStore = (): void => {
  useAppStore.setState({
    runtimeItemIdsByThread: {},
    runtimeItemsByIdByThread: {},
    runtimeStructuralVersionByThread: {},
    runtimeHydrationStatus: {},
    runtimeRequestsByThread: {},
    pendingSteerByThreadId: {},
    threads: [],
  });
};

beforeEach(() => {
  vi.mocked(rehydrateThreadRuntimeItemsAfterReset).mockReset().mockResolvedValue(true);
});

describe("supervisorEventReducer — shared core semantics", () => {
  let reducer: SupervisorEventReducer;

  beforeEach(() => {
    clearLiveObservedCrossagentItems();
    reducer = createSupervisorEventReducer({
      recovery: inlineRecovery,
      queueLimits: { maxEvents: 2 },
    });
  });

  afterEach(() => {
    reducer.clear();
    resetStore();
    clearLiveObservedCrossagentItems();
    vi.clearAllMocks();
  });

  it("queues runtime deltas and applies them on flush", () => {
    reducer.dispatch(runtimeEvent("thread-1", "item-1"));
    expect(itemIds()).toBeUndefined();

    reducer.flushSync("thread-1");
    expect(itemIds()).toEqual(["item-1"]);
  });

  it("delivers long Markdown appends on the next frame, including a change from plain text", () => {
    vi.useFakeTimers();
    const view = useAppStore.getState().view;
    try {
      const threadId = "thread-1";
      const itemId = "reply";
      useAppStore.setState({ view: { kind: "thread", panes: [threadId] } });
      reducer.dispatch(runtimeEvent(threadId, itemId));
      let expected = "";
      for (const delta of ["a".repeat(8192), "\n\nNext paragraph", " continues", "."]) {
        reducer.dispatch({
          type: "thread-runtime-event",
          threadId,
          event: { type: "content.delta", threadId, itemId, stream: "assistant_text", delta },
        });
        expected += delta;
        vi.advanceTimersToNextFrame();
        const item = useAppStore.getState().runtimeItemsByIdByThread[threadId]?.[itemId];
        expect(item?.streams.assistant_text).toBe(expected);
      }
    } finally {
      reducer.clear();
      useAppStore.setState({ view });
      vi.useRealTimers();
    }
  });

  it("rechecks formatting after a longer replacement with matching boundaries", () => {
    vi.useFakeTimers();
    const view = useAppStore.getState().view;
    try {
      const threadId = "thread-1";
      const itemId = "reply";
      useAppStore.setState({ view: { kind: "thread", panes: [threadId] } });
      reducer.dispatch(runtimeEvent(threadId, itemId));
      const send = (delta: string, replace = false) =>
        reducer.dispatch({
          type: "thread-runtime-event",
          threadId,
          event: {
            type: "content.delta",
            threadId,
            itemId,
            stream: "assistant_text",
            delta,
            replace,
          },
        });
      const half = "a".repeat(4096);
      send(half + half);
      vi.advanceTimersToNextFrame();
      send("b");
      reducer.flushSync(threadId);
      const replacement = half + "\n\n" + half;
      send(replacement, true);
      vi.advanceTimersToNextFrame();
      send("c");
      vi.advanceTimersToNextFrame();
      const item = useAppStore.getState().runtimeItemsByIdByThread[threadId]?.[itemId];
      expect(item?.streams.assistant_text).toBe(replacement + "c");
    } finally {
      reducer.clear();
      useAppStore.setState({ view });
      vi.useRealTimers();
    }
  });

  it("pairs long reply appends without delaying first text, completion or sync reads", () => {
    vi.useFakeTimers();
    const view = useAppStore.getState().view;
    try {
      const threadId = "thread-1";
      const itemId = "reply";
      useAppStore.setState({ view: { kind: "thread", panes: [threadId] } });
      const append = (delta: string) =>
        reducer.dispatch({
          type: "thread-runtime-event",
          threadId,
          event: { type: "content.delta", threadId, itemId, stream: "assistant_text", delta },
        });
      const item = () => useAppStore.getState().runtimeItemsByIdByThread[threadId]?.[itemId];
      const start = "a".repeat(8192);
      reducer.dispatch(runtimeEvent(threadId, itemId));
      append(start);
      vi.advanceTimersToNextFrame();
      expect(item()?.streams.assistant_text).toBe(start);
      append("b");
      vi.advanceTimersByTime(35);
      expect(item()?.streams.assistant_text).toBe(start);
      append("c");
      vi.advanceTimersToNextFrame();
      expect(item()?.streams.assistant_text).toBe(start + "bc");
      append("d");
      vi.advanceTimersByTime(70);
      expect(item()?.streams.assistant_text).toBe(start + "bcd");
      append("e");
      reducer.flushSync(threadId);
      expect(item()?.streams.assistant_text).toBe(start + "bcde");
      append("f");
      reducer.dispatch({
        type: "thread-runtime-event",
        threadId,
        event: { type: "item.completed", threadId, itemId },
      });
      vi.advanceTimersToNextFrame();
      expect(item()?.state).toBe("completed");
      expect(item()?.streams.assistant_text).toBe(start + "bcdef");
    } finally {
      reducer.clear();
      useAppStore.setState({ view });
      vi.useRealTimers();
    }
  });

  // The parent process is gone on thread-state error, so native sub-agents
  // can never complete; Crossagent runs are supervisor-owned and keep working
  // through the parent error — their rows must survive to their settle tile.
  it("on thread-state error, settles native sub-agents but keeps live Crossagent rows", () => {
    useAppStore.getState().applyRuntimeEvent("thread-1", {
      type: "item.started",
      threadId: "thread-1",
      itemId: "native-sub",
      itemType: "tool_call",
      payload: { name: "Task", status: "running", isSubAgent: true },
    });
    useAppStore.getState().applyRuntimeEvent("thread-1", {
      type: "item.started",
      threadId: "thread-1",
      itemId: "cross-run",
      itemType: "tool_call",
      payload: {
        name: "spawn_agent",
        status: "running",
        isCrossagent: true,
        crossagentStatus: "running",
      },
    });
    // An error state does not retire the session that settles background
    // agent rows, so theirs keep tracking their runs.
    useAppStore.getState().applyRuntimeEvent("thread-1", {
      type: "item.started",
      threadId: "thread-1",
      itemId: "background-sub",
      itemType: "tool_call",
      payload: {
        name: "Agent",
        status: "running",
        isSubAgent: true,
        subAgentBackground: true,
      },
    });

    reducer.dispatch({
      type: "thread-state",
      threadId: "thread-1",
      status: "error",
      attention: "none",
      canResumeWithConfig: true,
    });

    const items = useAppStore.getState().runtimeItemsByIdByThread["thread-1"]!;
    expect(items["native-sub"]).toMatchObject({
      state: "completed",
      payload: { status: "error" },
    });
    expect(items["background-sub"]).toMatchObject({
      state: "started",
      payload: { status: "running", subAgentBackground: true },
    });
    expect(items["cross-run"]).toMatchObject({
      payload: { status: "running", crossagentStatus: "running" },
    });
  });

  it("on thread-state inactive, settles a background agent row its session held", () => {
    useAppStore.getState().applyRuntimeEvent("thread-1", {
      type: "item.started",
      threadId: "thread-1",
      itemId: "background-sub",
      itemType: "tool_call",
      payload: {
        name: "Agent",
        status: "running",
        isSubAgent: true,
        subAgentBackground: true,
      },
    });

    reducer.dispatch({
      type: "thread-state",
      threadId: "thread-1",
      status: "inactive",
      attention: "none",
      canResumeWithConfig: true,
    });

    expect(
      useAppStore.getState().runtimeItemsByIdByThread["thread-1"]?.["background-sub"],
    ).toMatchObject({
      state: "completed",
      payload: {
        status: "error",
        result: { error: "Interrupted: agent session ended before completion." },
      },
    });
  });

  it("on thread-exited, settles a background agent row its session still tracked", () => {
    useAppStore.getState().applyRuntimeEvent("thread-1", {
      type: "item.started",
      threadId: "thread-1",
      itemId: "background-sub",
      itemType: "tool_call",
      payload: {
        name: "Agent",
        status: "running",
        isSubAgent: true,
        subAgentBackground: true,
      },
    });

    reducer.dispatch({ type: "thread-exited", threadId: "thread-1", exitCode: 0 });

    expect(
      useAppStore.getState().runtimeItemsByIdByThread["thread-1"]?.["background-sub"],
    ).toMatchObject({ state: "completed", payload: { status: "error" } });
  });

  it("drains a thread's pending deltas before a non-runtime event touches its row", () => {
    const queued = runtimeEvent("thread-1", "background-sub");
    reducer.dispatch({
      ...queued,
      event: {
        ...queued.event,
        itemType: "tool_call",
        payload: { name: "Agent", status: "running", isSubAgent: true, subAgentBackground: true },
      },
    });
    reducer.dispatch(runtimeEvent("thread-2", "unrelated"));
    expect(itemIds()).toBeUndefined();

    reducer.dispatch({
      type: "thread-state",
      threadId: "thread-1",
      status: "inactive",
      attention: "none",
      canResumeWithConfig: true,
    });

    expect(itemIds()).toEqual(["background-sub"]);
    expect(
      useAppStore.getState().runtimeItemsByIdByThread["thread-1"]?.["background-sub"],
    ).toMatchObject({ state: "completed", payload: { status: "error" } });
    expect(itemIds("thread-2")).toBeUndefined();
  });

  it("delivers an ordered recovery replay without re-entering the bounded queue", () => {
    // Three events exceed the live queue limit. Both deltas must reach the
    // newly started row immediately, in the order received.
    const delta = (text: string): RuntimeEvent => ({
      type: "content.delta",
      threadId: "thread-1",
      itemId: "item-1",
      stream: "assistant_text",
      delta: text,
    });
    reducer.enqueueRuntimeBatches(
      [
        {
          threadId: "thread-1",
          events: [itemStarted("item-1"), delta("first"), delta(" second")],
        },
      ],
      {
        deliverRuntimeEventsImmediately: true,
      },
    );
    expect(itemIds()).toEqual(["item-1"]);
    expect(
      useAppStore.getState().runtimeItemsByIdByThread["thread-1"]?.["item-1"]?.streams
        .assistant_text,
    ).toBe("first second");
  });
});

describe("supervisorEventReducer — reset/resume ordering", () => {
  afterEach(() => {
    resetStore();
    vi.clearAllMocks();
  });

  it("with an overflow recovery in flight, a reset does not resume the queue until the re-read lands", async () => {
    let resolveRecovery: ((recovered: boolean) => void) | null = null;
    let recoveries = 0;
    const reducer = createSupervisorEventReducer({
      recovery: {
        recoverFromQueueOverflow: () => {
          recoveries += 1;
          return new Promise<boolean>((resolve) => {
            resolveRecovery = resolve;
          });
        },
        recoverFromThreadReset: () => undefined,
      },
      queueLimits: { maxEvents: 4 },
    });

    // Overflow blocks the thread behind the in-flight local re-read.
    for (let index = 0; index < 5; index += 1) {
      reducer.dispatch(runtimeEvent("thread-1", `item-${index}`));
    }
    const clearsAfterOverflow = vi.mocked(clearSelectorCache).mock.calls.length;

    // A reset while the recovery owns the thread: the projection is wiped
    // again, but no second recovery starts and the queue stays blocked.
    reducer.dispatch({ type: "thread-reset", threadId: "thread-1" });
    expect(vi.mocked(clearSelectorCache).mock.calls.length).toBe(clearsAfterOverflow + 1);
    expect(recoveries).toBe(1);

    // Deltas observed during recovery queue behind it and must NOT apply.
    reducer.dispatch(runtimeEvent("thread-1", "item-1"));
    reducer.flushSync("thread-1");
    expect(itemIds()).toBeUndefined();

    // The re-read landing is what releases the queue.
    resolveRecovery!(true);
    await vi.waitFor(() => expect(itemIds()).toEqual(["item-1"]));
    reducer.clear();
  });

  it("local-snapshot flavor: a failed re-read surfaces the retryable hydration failure once retries run out", async () => {
    vi.mocked(rehydrateThreadRuntimeItemsAfterReset).mockResolvedValue(false);
    const reducer = createSupervisorEventReducer({
      recovery: localStrategy(),
      recoveryRetryDelaysMs: [],
    });

    reducer.dispatch({ type: "thread-reset", threadId: "thread-1" });
    await vi.waitFor(() =>
      expect(useAppStore.getState().runtimeHydrationStatus["thread-1"]).toBe("failed"),
    );
    reducer.clear();
  });

  it("http-snapshot flavor: a reset resumes the queue immediately (no snapshot to await)", () => {
    const reducer = createSupervisorEventReducer({ recovery: inlineRecovery });

    reducer.dispatch({ type: "thread-reset", threadId: "thread-1" });
    // The next delta flows without waiting for any recovery promise.
    reducer.dispatch(runtimeEvent("thread-1", "item-1"));
    reducer.flushSync("thread-1");

    expect(itemIds()).toEqual(["item-1"]);
    reducer.clear();
  });

  it("selector-cache invalidation closes the remote divergence: thread-reset drops the ChatPane caches for BOTH flavors", () => {
    const remoteReducer = createSupervisorEventReducer({ recovery: inlineRecovery });
    const callsBefore = vi.mocked(clearSelectorCache).mock.calls.length;

    remoteReducer.dispatch({ type: "thread-reset", threadId: "thread-1" });

    expect(vi.mocked(clearSelectorCache)).toHaveBeenNthCalledWith(callsBefore + 1, "thread-1");
    remoteReducer.clear();
  });
});

describe("supervisorEventReducer — queue overflow recovery", () => {
  afterEach(() => {
    resetStore();
    vi.clearAllMocks();
  });

  const overflowReducer = (
    recovery: RuntimeEventRecoveryStrategy,
    recoveryRetryDelaysMs: readonly number[] = [],
  ): SupervisorEventReducer =>
    createSupervisorEventReducer({
      recovery,
      queueLimits: { maxEvents: 4 },
      recoveryRetryDelaysMs,
    });

  const overflow = (reducer: SupervisorEventReducer, prefix: string): void => {
    for (let index = 0; index < 5; index += 1) {
      reducer.dispatch(runtimeEvent("thread-1", `${prefix}-${index}`));
    }
  };

  const assistantRow = (id: string, text: string) => ({
    id,
    type: "assistant_message" as const,
    state: "updated" as const,
    streams: { assistant_text: text },
  });

  it("clears the projection with a default strategy and holds live items until recovery", async () => {
    const pending = Promise.withResolvers<boolean>();
    const recover = vi.fn<RuntimeEventRecoveryStrategy["recoverFromQueueOverflow"]>(
      () => pending.promise,
    );
    const reducer = overflowReducer({
      recoverFromQueueOverflow: recover,
      recoverFromThreadReset: () => undefined,
    });
    try {
      useAppStore
        .getState()
        .hydrateThreadRuntimeItems("thread-1", [assistantRow("preexisting", "Visible reply")]);
      expect(itemIds()).toEqual(["preexisting"]);

      overflow(reducer, "item");
      expect(clearSelectorCache).toHaveBeenCalledWith("thread-1");
      expect(recover).toHaveBeenCalledOnce();
      expect(itemIds()).toBeUndefined();

      reducer.dispatch(runtimeEvent("thread-1", "item-live"));
      reducer.flushSync("thread-1");
      expect(itemIds()).toBeUndefined();

      pending.resolve(true);
      await vi.waitFor(() => expect(itemIds()).toEqual(["item-live"]));
    } finally {
      reducer.clear();
      pending.resolve(false);
    }
  });

  it("second overflow while recovery is in flight invalidates it without wiping the installed snapshot", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const settlers: Array<(recovered: boolean) => void> = [];
    const reducer = overflowReducer(
      {
        recoverFromQueueOverflow: () =>
          new Promise<boolean>((resolve) => {
            settlers.push(resolve);
          }),
        recoverFromThreadReset: () => undefined,
      },
      [500],
    );
    try {
      overflow(reducer, "item");
      const clearsAfterFirstOverflow = vi.mocked(clearSelectorCache).mock.calls.length;

      // The bounded post-baseline tail overflows too: the recovery is invalid,
      // but it retries instead of surfacing a load failure.
      overflow(reducer, "tail");
      expect(useAppStore.getState().runtimeHydrationStatus["thread-1"]).toBeUndefined();
      // The in-flight branch must not re-clear the projection (desktop semantics).
      expect(vi.mocked(clearSelectorCache).mock.calls.length).toBe(clearsAfterFirstOverflow);

      // Settling the stale recovery must not resume an invalidated thread.
      settlers[0]!(true);
      await vi.advanceTimersByTimeAsync(0);
      reducer.dispatch(runtimeEvent("thread-1", "item-live"));
      reducer.flushSync("thread-1");
      expect(itemIds()).toBeUndefined();

      // The retry re-reads authoritative history and releases the queue.
      await vi.advanceTimersByTimeAsync(500);
      expect(settlers).toHaveLength(2);
      settlers[1]!(true);
      await vi.advanceTimersByTimeAsync(0);
      reducer.flushSync("thread-1");
      expect(itemIds()).toEqual(["item-live"]);
      expect(useAppStore.getState().runtimeHydrationStatus["thread-1"]).toBeUndefined();
    } finally {
      reducer.clear();
      vi.useRealTimers();
    }
  });

  it("retries a failed recovery automatically and surfaces a failure only after the last attempt", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const recoverFromQueueOverflow = vi.fn<
      RuntimeEventRecoveryStrategy["recoverFromQueueOverflow"]
    >(async () => false);
    const reducer = overflowReducer(
      { recoverFromQueueOverflow, recoverFromThreadReset: () => undefined },
      [500, 2_000],
    );
    try {
      overflow(reducer, "item");
      await vi.advanceTimersByTimeAsync(0);
      expect(useAppStore.getState().runtimeHydrationStatus["thread-1"]).toBeUndefined();

      await vi.advanceTimersByTimeAsync(500);
      expect(recoverFromQueueOverflow).toHaveBeenCalledTimes(2);
      expect(useAppStore.getState().runtimeHydrationStatus["thread-1"]).toBe("pending");

      await vi.advanceTimersByTimeAsync(2_000);
      expect(recoverFromQueueOverflow).toHaveBeenCalledTimes(3);
      expect(useAppStore.getState().runtimeHydrationStatus["thread-1"]).toBe("failed");

      // A manual retry hides the failure while it runs, with a fresh budget.
      let settleRetry: ((recovered: boolean) => void) | null = null;
      recoverFromQueueOverflow.mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            settleRetry = resolve;
          }),
      );
      reducer.recoverRuntimeHistory("thread-1");
      expect(useAppStore.getState().runtimeHydrationStatus["thread-1"]).toBe("pending");
      settleRetry!(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(useAppStore.getState().runtimeHydrationStatus["thread-1"]).toBeUndefined();
      expect(recoverFromQueueOverflow).toHaveBeenCalledTimes(4);
    } finally {
      reducer.clear();
      vi.useRealTimers();
    }
  });

  it("a recovery that settles after clear() schedules no retry", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let failRecovery: ((recovered: boolean) => void) | null = null;
    const recoverFromQueueOverflow = vi.fn<
      RuntimeEventRecoveryStrategy["recoverFromQueueOverflow"]
    >(
      () =>
        new Promise<boolean>((resolve) => {
          failRecovery = resolve;
        }),
    );
    const reducer = overflowReducer(
      { recoverFromQueueOverflow, recoverFromThreadReset: () => undefined },
      [500],
    );
    try {
      overflow(reducer, "item");
      reducer.clear();
      failRecovery!(false);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(recoverFromQueueOverflow).toHaveBeenCalledOnce();
      expect(useAppStore.getState().runtimeHydrationStatus["thread-1"]).toBeUndefined();
    } finally {
      reducer.clear();
      vi.useRealTimers();
    }
  });

  it("an authoritative baseline installed elsewhere resumes the queue and drops a stale failure", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const recoverFromQueueOverflow = vi.fn<
      RuntimeEventRecoveryStrategy["recoverFromQueueOverflow"]
    >(async () => false);
    const reducer = overflowReducer(
      { recoverFromQueueOverflow, recoverFromThreadReset: () => undefined },
      [500],
    );
    try {
      overflow(reducer, "item");
      await vi.advanceTimersByTimeAsync(0);
      reducer.dispatch(runtimeEvent("thread-1", "item-live"));

      // A reconnect resync re-baselines the thread before the retry fires.
      reducer.noteAuthoritativeBaselines(["thread-1"]);
      reducer.flushSync("thread-1");
      expect(itemIds()).toEqual(["item-live"]);
      await vi.advanceTimersByTimeAsync(500);
      expect(recoverFromQueueOverflow).toHaveBeenCalledTimes(1);

      useAppStore.getState().setRuntimeHydrationStatus("thread-1", "failed");
      reducer.noteAuthoritativeBaselines(["thread-1"]);
      expect(useAppStore.getState().runtimeHydrationStatus["thread-1"]).toBeUndefined();

      // A recovery in flight keeps ownership of its blocked queue.
      recoverFromQueueOverflow.mockImplementationOnce(() => new Promise<boolean>(() => {}));
      reducer.recoverRuntimeHistory("thread-1");
      reducer.noteAuthoritativeBaselines(["thread-1"]);
      reducer.dispatch(runtimeEvent("thread-1", "item-held"));
      reducer.flushSync("thread-1");
      expect(itemIds()).toEqual(["item-live"]);
    } finally {
      reducer.clear();
      vi.useRealTimers();
    }
  });

  it("http-snapshot flavor: the caller's snapshot re-fetch resumes the queue; rejection fails hydration", async () => {
    let recoveries = 0;
    const resolvers: Array<(value: boolean) => void> = [];
    const onRuntimeQueueOverflow = vi.fn<RuntimeEventRecoveryStrategy["recoverFromQueueOverflow"]>(
      () => {
        recoveries += 1;
        return new Promise<boolean>((resolve) => {
          resolvers.push(resolve);
        });
      },
    );
    const reducer = overflowReducer({
      recoverFromQueueOverflow: (threadIds, resume) => onRuntimeQueueOverflow(threadIds, resume),
      recoverFromThreadReset: (_threadId, resume) => {
        resume();
      },
    });

    overflow(reducer, "item");
    expect(onRuntimeQueueOverflow).toHaveBeenCalledTimes(1);
    expect(onRuntimeQueueOverflow.mock.calls[0]?.[0]).toEqual(["thread-1"]);

    reducer.dispatch(runtimeEvent("thread-1", "item-live"));
    reducer.flushSync("thread-1");
    expect(itemIds()).toBeUndefined();

    resolvers[0]!(true);
    await vi.waitFor(() => expect(itemIds()).toEqual(["item-live"]));

    // A rejected re-fetch surfaces the retryable failure instead of blocking.
    overflow(reducer, "more");
    expect(recoveries).toBe(2);
    resolvers[1]!(false);
    await vi.waitFor(() =>
      expect(useAppStore.getState().runtimeHydrationStatus["thread-1"]).toBe("failed"),
    );
    reducer.clear();
  });

  it("a declined overflow recovery resumes immediately and releases the in-flight marker", () => {
    const onRuntimeQueueOverflow = vi.fn<RuntimeEventRecoveryStrategy["recoverFromQueueOverflow"]>(
      () => undefined,
    );
    const reducer = overflowReducer({
      recoverFromQueueOverflow: onRuntimeQueueOverflow,
      recoverFromThreadReset: (_threadId, resume) => {
        resume();
      },
    });

    overflow(reducer, "item");
    expect(onRuntimeQueueOverflow).toHaveBeenCalledTimes(1);

    // No recovery is in flight afterwards, so the next reset resumes inline.
    reducer.dispatch({ type: "thread-reset", threadId: "thread-1" });
    reducer.dispatch(runtimeEvent("thread-1", "after-reset"));
    reducer.flushSync("thread-1");
    expect(itemIds()).toEqual(["after-reset"]);
    reducer.clear();
  });

  it("replaces the retained projection with host history before replaying the overflow tail", async () => {
    const connection = "overflow-history-host";
    const thread = projectRemoteThread(connection, historyThread);
    const threadId = thread.id;
    const siblingId = "overflow-sibling";
    const snapshot: RemoteBoundedThreadHistoryResult = {
      negotiation: "bounded",
      page: {
        reads: "bounded-v1",
        thread: historyThread,
        snapshotSeq: 5,
        runtimeResumeCursor: "hr1.overflow-history",
        runtimeItems: [
          assistantRow("persisted", "Saved first reply"),
          assistantRow("reply", "Full saved reply"),
        ],
        runtimeNextCursor: null,
        completedTurns: [],
        completedTurnsNextCursor: null,
        contextUsage: null,
        updatedAt: historyThread.updatedAt,
      },
    };
    const { rehydrateThreadRuntimeItemsAfterReset: realRehydrate } = await vi.importActual<
      typeof import("@/renderer/state/chatRuntimePersister")
    >("@/renderer/state/chatRuntimePersister");
    const pending = Promise.withResolvers<RemoteBoundedThreadHistoryResult>();
    const client = new RemoteDesktopClient("https://overflow-history.test", "fixture");
    const read = vi.spyOn(client, "boundedThreadHistory").mockReturnValue(pending.promise);
    const withClient = vi
      .spyOn(useRemoteServersStore.getState(), "withClient")
      .mockImplementation((connectionId, invoke) => {
        expect(connectionId).toBe(connection);
        return invoke(client);
      });
    const rehydrate = vi
      .mocked(rehydrateThreadRuntimeItemsAfterReset)
      .mockImplementationOnce(realRehydrate);
    let reducer: SupervisorEventReducer;
    const recovery = createHostHistoryRecovery({ getArbitration: () => reducer.arbitration });
    reducer = createSupervisorEventReducer({
      recovery: recovery.strategy,
      onSequencedEvent: recovery.noteSequencedSupervisorEvent,
      queueLimits: { maxEvents: 4 },
      recoveryRetryDelaysMs: [],
    });
    const rowsById = (id: string) => useAppStore.getState().runtimeItemsByIdByThread[id];
    useAppStore.setState({ threads: [thread] });
    useAppStore
      .getState()
      .hydrateThreadRuntimeItems(threadId, [
        assistantRow("stale-only", "Obsolete reply"),
        assistantRow("reply", "Partial reply"),
      ]);
    useAppStore
      .getState()
      .hydrateThreadRuntimeItems(siblingId, [assistantRow("reply", "Sibling reply")]);
    const siblingRows = rowsById(siblingId);
    const delivery = { sequenceSpace: "loopback" } as const;
    const approval = {
      requestId: "approval-during-read",
      requestType: "command_execution_approval" as const,
      payload: { summary: "Review the generated report" },
    };
    const openRequests = () =>
      (useAppStore.getState().runtimeRequestsByThread[threadId] ?? []).map(
        ({ requestId, requestType, payload }) => ({ requestId, requestType, payload }),
      );
    try {
      for (let sequence = 1; sequence <= 5; sequence += 1) {
        reducer.dispatch(runtimeEvent(threadId, `overflow-${sequence}`), sequence, delivery);
      }
      await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
      expect(itemIds(threadId)).toEqual(["stale-only", "reply"]);
      expect(rowsById(threadId)?.reply?.streams.assistant_text).toBe("Partial reply");

      reducer.dispatch(
        {
          type: "thread-runtime-event",
          threadId,
          event: { type: "request.opened", threadId, ...structuredClone(approval) },
        },
        6,
        delivery,
      );
      expect(openRequests()).toEqual([approval]);

      for (const [sequence, delta] of [
        [7, " then A"],
        [8, " then B"],
      ] as const) {
        reducer.dispatch(
          {
            type: "thread-runtime-event",
            threadId,
            event: {
              type: "content.delta",
              threadId,
              itemId: "reply",
              stream: "assistant_text",
              delta,
            },
          },
          sequence,
          delivery,
        );
      }
      reducer.flushSync(threadId);
      expect(itemIds(threadId)).toEqual(["stale-only", "reply"]);
      expect(rowsById(threadId)?.reply?.streams.assistant_text).toBe("Partial reply");
      expect(rowsById(siblingId)).toBe(siblingRows);

      pending.resolve(snapshot);
      expect(await rehydrate.mock.results[0]?.value).toBe(true);
      expect(itemIds(threadId)).toEqual(["persisted", "reply"]);
      expect(rowsById(threadId)?.["stale-only"]).toBeUndefined();
      expect(rowsById(threadId)?.persisted?.streams.assistant_text).toBe("Saved first reply");
      expect(rowsById(threadId)?.reply?.streams.assistant_text).toBe("Full saved reply");
      expect(hasHydratedThreadRuntimeItems(threadId)).toBe(true);
      expect(openRequests()).toEqual([approval]);

      await vi.waitFor(() => {
        reducer.flushSync(threadId);
        expect(rowsById(threadId)?.reply?.streams.assistant_text).toBe(
          "Full saved reply then A then B",
        );
      });
      expect(itemIds(threadId)).toEqual(["persisted", "reply"]);
      expect(itemIds(siblingId)).toEqual(["reply"]);
      expect(rowsById(siblingId)).toBe(siblingRows);
      expect(rowsById(siblingId)?.reply?.streams.assistant_text).toBe("Sibling reply");
      expect(rehydrate).toHaveBeenCalledExactlyOnceWith(threadId, {
        beforeInstall: expect.any(Function),
      });
      expect(read.mock.calls.map(([id]) => id)).toEqual([historyThread.id]);
    } finally {
      reducer.clear();
      recovery.clearSequenceTracking();
      invalidateThreadRuntimeHydration(threadId);
      pending.resolve(snapshot);
      await rehydrate.mock.results[0]?.value;
      forgetBoundedHistoryThreadByViewId(threadId);
      clearThreadHistoryNotice(threadId);
      forgetHistoryBaselines(remoteServerHostSession(connection));
      __resetEventSocketRegistryForTest();
      withClient.mockRestore();
      read.mockRestore();
    }
  });
});

describe("supervisorEventReducer — invalidateInFlightRecoveries", () => {
  it("re-runs every in-flight recovery when the transport generation changes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const settlers: Array<(recovered: boolean) => void> = [];
    const reducer = createSupervisorEventReducer({
      recovery: {
        recoverFromQueueOverflow: () =>
          new Promise<boolean>((resolve) => {
            settlers.push(resolve);
          }),
        recoverFromThreadReset: () => undefined,
      },
      queueLimits: { maxEvents: 4 },
      recoveryRetryDelaysMs: [500],
    });
    try {
      for (let index = 0; index < 5; index += 1) {
        reducer.dispatch(runtimeEvent("thread-1", `item-${index}`));
      }
      reducer.invalidateInFlightRecoveries();
      expect(useAppStore.getState().runtimeHydrationStatus["thread-1"]).toBeUndefined();

      // The stale read cannot resume the queue; a fresh read replaces it.
      settlers[0]!(true);
      await vi.advanceTimersByTimeAsync(500);
      expect(settlers).toHaveLength(2);
      settlers[1]!(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(useAppStore.getState().runtimeHydrationStatus["thread-1"]).toBeUndefined();
    } finally {
      reducer.clear();
      vi.useRealTimers();
      resetStore();
    }
  });
});

describe("supervisorEventReducer — A3 budgeted scheduled drain", () => {
  afterEach(() => {
    resetStore();
    vi.clearAllMocks();
  });

  it("counts post-apply cost in the scheduling budget and rotates a waiting thread next", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let clock = 0;
    const performanceSpy = vi.spyOn(performance, "now").mockImplementation(() => clock);
    const applied: string[][] = [];
    useAppStore.setState({ view: { kind: "home" } });
    const reducer = createSupervisorEventReducer({
      recovery: inlineRecovery,
      afterApply: (batches) => {
        applied.push(batches.map((batch) => batch.threadId));
        clock += 6;
      },
    });
    const uninstall = reducer.installScheduling();
    try {
      reducer.enqueueRuntimeBatches([
        {
          threadId: "thread-1",
          events: Array.from({ length: 1_200 }, (_, i) => itemStarted(`item-${i}`)),
        },
        { threadId: "thread-2", events: [{ ...itemStarted("steer"), threadId: "thread-2" }] },
      ]);
      vi.advanceTimersByTime(250);
      expect(applied).toEqual([["thread-1"]]);
      expect(itemIds()).toHaveLength(512);
      expect(itemIds("thread-2")).toBeUndefined();
      vi.advanceTimersByTime(1);
      expect(applied[1]?.[0]).toBe("thread-2");
      expect(itemIds("thread-2")).toEqual(["steer"]);
      vi.runAllTimers();
      expect(itemIds()).toEqual(Array.from({ length: 1_200 }, (_, i) => `item-${i}`));
    } finally {
      uninstall();
      reducer.clear();
      performanceSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("splits a large scheduled flush across tasks, preserving order and converging", async () => {
    let applies = 0;
    const reducer = createSupervisorEventReducer({
      recovery: inlineRecovery,
      wrapApply: (run) => {
        applies += 1;
        run();
      },
    });
    const uninstall = reducer.installScheduling();
    const events = Array.from({ length: 1_200 }, (_, index) => itemStarted(`item-${index}`));

    reducer.enqueueRuntimeBatches([{ threadId: "thread-1", events }]);
    await vi.waitFor(() => expect(itemIds()?.length).toBe(1_200), { timeout: 5_000 });

    expect(itemIds()).toEqual(events.map((event) => event.itemId));
    // More than one apply means the drain yielded between ordered units
    // instead of running the whole burst in one task.
    expect(applies).toBeGreaterThan(1);
    uninstall();
    reducer.clear();
  });

  it("keeps a non-runtime control event responsive while a large background drain continues", async () => {
    const reducer = createSupervisorEventReducer({ recovery: inlineRecovery });
    const uninstall = reducer.installScheduling();
    const events = Array.from({ length: 1_200 }, (_, index) => itemStarted(`item-${index}`));

    reducer.enqueueRuntimeBatches([{ threadId: "thread-1", events }]);
    // The scheduled flush is budgeted; control for another thread must not
    // wait behind the remaining runtime slices.
    reducer.dispatch({
      type: "thread-pending-steer",
      threadId: "thread-2",
      pending: { id: "steer-1", prompt: "keep control responsive", stagedAt: Date.now() },
    });
    expect(useAppStore.getState().pendingSteerByThreadId["thread-2"]).toMatchObject({
      id: "steer-1",
    });
    // The large drain has not run to completion in the same task.
    expect(itemIds()).toBeUndefined();

    await vi.waitFor(() => expect(itemIds()?.length).toBe(1_200), { timeout: 5_000 });
    uninstall();
    reducer.clear();
  });

  it("converges to the same state as one synchronous drain, truncation ordering included", async () => {
    const events: RuntimeEvent[] = [];
    for (let index = 0; index < 700; index += 1) events.push(itemStarted(`item-${index}`));
    events.push({
      type: "runtime.truncated",
      threadId: "thread-1",
      itemId: "item-600",
      removedCompletedTurnAnchors: [],
    });
    for (let index = 700; index < 740; index += 1) events.push(itemStarted(`item-${index}`));

    const synchronous = createSupervisorEventReducer({ recovery: inlineRecovery });
    synchronous.enqueueRuntimeBatches([{ threadId: "thread-1", events }]);
    synchronous.flushSync("thread-1");
    // item-0..item-600 survive the truncation; item-601..item-699 are cut;
    // the trailing item-700..item-739 apply after the checkpoint.
    const expected = [
      ...Array.from({ length: 601 }, (_, index) => `item-${index}`),
      ...Array.from({ length: 40 }, (_, index) => `item-${700 + index}`),
    ];
    expect(itemIds()).toEqual(expected);
    synchronous.clear();
    resetStore();

    let applies = 0;
    const budgeted = createSupervisorEventReducer({
      recovery: inlineRecovery,
      wrapApply: (run) => {
        applies += 1;
        run();
      },
    });
    const uninstall = budgeted.installScheduling();
    budgeted.enqueueRuntimeBatches([{ threadId: "thread-1", events }]);
    await vi.waitFor(() => expect(itemIds()).toEqual(expected), { timeout: 5_000 });
    expect(applies).toBeGreaterThan(1);
    uninstall();
    budgeted.clear();
  });
});

describe("localSnapshotRecovery — sequence arbitration", () => {
  afterEach(() => {
    resetStore();
    vi.clearAllMocks();
  });

  it.each(["opened", "resolved"] as const)(
    "keeps live requests authoritative when a request is %s during a history-gap read",
    async (action) => {
      let reducer: SupervisorEventReducer;
      let finishRead!: () => void;
      const read = new Promise<void>((resolve) => {
        finishRead = resolve;
      });
      vi.mocked(rehydrateThreadRuntimeItemsAfterReset)
        .mockImplementationOnce(async () => {
          await read;
          return true;
        })
        .mockResolvedValue(true);
      const recovery = createHostHistoryRecovery({ getArbitration: () => reducer.arbitration });
      reducer = createSupervisorEventReducer({
        recovery: recovery.strategy,
        onSequencedEvent: recovery.noteSequencedSupervisorEvent,
      });
      const opened: RuntimeEvent = {
        type: "request.opened",
        threadId: "thread-1",
        requestId: "approval",
        requestType: "command_execution_approval",
        payload: { summary: "Read-only command" },
      };
      try {
        reducer.dispatch({ type: "thread-runtime-event", threadId: "thread-1", event: opened }, 1);
        // A background approval is actionable before the transcript queue flushes.
        expect(useAppStore.getState().runtimeRequestsByThread["thread-1"]).toHaveLength(1);
        reducer.recoverRuntimeHistory("thread-1");
        expect(useAppStore.getState().runtimeRequestsByThread["thread-1"]).toHaveLength(1);
        reducer.dispatch(
          {
            type: "thread-runtime-event",
            threadId: "thread-1",
            event:
              action === "opened"
                ? { ...opened, requestId: "second" }
                : {
                    type: "request.resolved",
                    threadId: "thread-1",
                    requestId: "approval",
                    outcome: "declined",
                  },
          },
          2,
        );
        const expected = action === "opened" ? ["approval", "second"] : [];
        expect(
          useAppStore.getState().runtimeRequestsByThread["thread-1"]?.map((r) => r.requestId),
        ).toEqual(expected);
        finishRead();
        await vi.waitFor(() =>
          expect(rehydrateThreadRuntimeItemsAfterReset).toHaveBeenCalledTimes(2),
        );
        await Promise.resolve();
        reducer.flushSync("thread-1");
        expect(
          useAppStore.getState().runtimeRequestsByThread["thread-1"]?.map((r) => r.requestId),
        ).toEqual(expected);
      } finally {
        finishRead();
        reducer.clear();
      }
    },
  );

  it("retains a live approval from an oversized mixed transcript envelope", async () => {
    let reducer: SupervisorEventReducer;
    const recovery = createHostHistoryRecovery({ getArbitration: () => reducer.arbitration });
    reducer = createSupervisorEventReducer({
      recovery: recovery.strategy,
      onSequencedEvent: recovery.noteSequencedSupervisorEvent,
      queueLimits: { maxEvents: 1 },
    });
    vi.mocked(rehydrateThreadRuntimeItemsAfterReset).mockResolvedValue(true);
    try {
      reducer.dispatch(
        {
          type: "thread-runtime-events",
          threadId: "thread-1",
          events: [
            itemStarted("one"),
            itemStarted("two"),
            {
              type: "request.opened",
              threadId: "thread-1",
              requestId: "approval",
              requestType: "command_execution_approval",
              payload: { summary: "Read-only command" },
            },
          ],
        },
        1,
      );
      const approval = [
        {
          requestId: "approval",
          requestType: "command_execution_approval",
          payload: { summary: "Read-only command" },
        },
      ];
      expect(useAppStore.getState().runtimeRequestsByThread["thread-1"]).toMatchObject(approval);
      await vi.waitFor(() =>
        expect(rehydrateThreadRuntimeItemsAfterReset).toHaveBeenCalledTimes(1),
      );
      expect(useAppStore.getState().runtimeRequestsByThread["thread-1"]).toMatchObject(approval);
    } finally {
      reducer.clear();
    }
  });

  it("holds newly subscribed deltas behind a history-gap read and resumes without clearing steer", async () => {
    let reducer: SupervisorEventReducer;
    let finishRead: (() => void) | undefined;
    const read = new Promise<void>((resolve) => {
      finishRead = resolve;
    });
    vi.mocked(rehydrateThreadRuntimeItemsAfterReset)
      .mockImplementationOnce(async () => {
        await read;
        return true;
      })
      .mockResolvedValue(true);
    const recovery = createHostHistoryRecovery({ getArbitration: () => reducer.arbitration });
    reducer = createSupervisorEventReducer({
      recovery: recovery.strategy,
      onSequencedEvent: recovery.noteSequencedSupervisorEvent,
    });
    const pendingSteer = {
      id: "pending-steer",
      prompt: "Keep this queued steer",
      stagedAt: 1,
    };
    useAppStore.getState().setPendingSteer("thread-1", { ...pendingSteer });
    try {
      reducer.recoverRuntimeHistory("thread-1");
      reducer.recoverRuntimeHistory("thread-1");
      reducer.dispatch(runtimeEvent("thread-1", "covered"), 2, { sequenceSpace: "loopback" });
      reducer.flushSync("thread-1");
      expect(itemIds() ?? []).not.toContain("covered");
      expect(rehydrateThreadRuntimeItemsAfterReset).toHaveBeenCalledTimes(1);
      finishRead?.();
      await vi.waitFor(() =>
        expect(rehydrateThreadRuntimeItemsAfterReset).toHaveBeenCalledTimes(2),
      );
      await Promise.resolve();
      reducer.dispatch(runtimeEvent("thread-1", "after-baseline"), 3, {
        sequenceSpace: "loopback",
      });
      reducer.flushSync("thread-1");
      expect(itemIds()).toEqual(["after-baseline"]);
      expect(useAppStore.getState().pendingSteerByThreadId["thread-1"]).toEqual(pendingSteer);
    } finally {
      finishRead?.();
      reducer.clear();
    }
  });

  it("repeats the local read when sequenced events were observed during it", async () => {
    vi.mocked(rehydrateThreadRuntimeItemsAfterReset)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true);
    const recovery = createHostHistoryRecovery({
      getArbitration: () => ({
        hasUnsequenced: () => false,
        discardThroughSequence: () => undefined,
      }),
    });

    const settled = recovery.strategy.recoverFromQueueOverflow(["thread-1"], () => undefined);
    // A sequenced event lands mid-read: the first read missed its rows.
    recovery.noteSequencedSupervisorEvent(runtimeEvent("thread-1", "late"), 7);
    const recovered = await settled;

    expect(recovered).toBe(true);
    expect(rehydrateThreadRuntimeItemsAfterReset).toHaveBeenCalledTimes(2);
  });

  it("discards covered loopback deltas after a reset rereads their persisted rows", async () => {
    let reducer: SupervisorEventReducer;
    const recovery = createHostHistoryRecovery({ getArbitration: () => reducer.arbitration });
    reducer = createSupervisorEventReducer({
      recovery: recovery.strategy,
      onSequencedEvent: recovery.noteSequencedSupervisorEvent,
    });
    vi.mocked(rehydrateThreadRuntimeItemsAfterReset)
      .mockImplementationOnce(async () => {
        reducer.dispatch(runtimeEvent("thread-1", "covered"), 2, { sequenceSpace: "loopback" });
        return true;
      })
      .mockResolvedValue(true);
    reducer.dispatch({ type: "thread-reset", threadId: "thread-1" });
    await vi.waitFor(() => expect(rehydrateThreadRuntimeItemsAfterReset).toHaveBeenCalledTimes(2));
    reducer.flushSync("thread-1");
    expect(itemIds() ?? []).not.toContain("covered");
    reducer.clear();
  });

  it("does not compare loopback cursors against a higher IPC cursor", async () => {
    const discardThroughSequence = vi.fn<RuntimeQueueArbitration["discardThroughSequence"]>();
    const recovery = createHostHistoryRecovery({
      getArbitration: () => ({ hasUnsequenced: () => false, discardThroughSequence }),
    });
    recovery.noteSequencedSupervisorEvent(runtimeEvent("thread-1", "ipc"), 900, "ipc");
    const settled = recovery.strategy.recoverFromThreadReset("thread-1", () => {});
    recovery.noteSequencedSupervisorEvent(runtimeEvent("thread-1", "loopback"), 2, "loopback");
    expect(await settled).toBe(true);
    expect(rehydrateThreadRuntimeItemsAfterReset).toHaveBeenCalledTimes(2);
    expect(discardThroughSequence).toHaveBeenCalledWith("thread-1", 900, "ipc");
    expect(discardThroughSequence).toHaveBeenCalledWith("thread-1", 2, "loopback");
  });

  it("does not discard queued deltas while unsequenced events are pending", async () => {
    const discardThroughSequence = vi.fn<RuntimeQueueArbitration["discardThroughSequence"]>();
    const recovery = createHostHistoryRecovery({
      getArbitration: () => ({
        hasUnsequenced: (threadId) => threadId === "thread-1",
        discardThroughSequence,
      }),
    });

    const recovered = await recovery.strategy.recoverFromThreadReset("thread-1", () => undefined);

    expect(recovered).toBe(false);
    expect(discardThroughSequence).not.toHaveBeenCalled();
  });

  it("discards queued deltas through the applied snapshot sequence", async () => {
    vi.mocked(rehydrateThreadRuntimeItemsAfterReset).mockResolvedValue(true);
    const discardThroughSequence = vi.fn<RuntimeQueueArbitration["discardThroughSequence"]>();
    const recovery = createHostHistoryRecovery({
      getArbitration: () => ({ hasUnsequenced: () => false, discardThroughSequence }),
    });
    recovery.noteSequencedSupervisorEvent(runtimeEvent("thread-1", "item-1"), 5);

    const recovered = await recovery.strategy.recoverFromQueueOverflow(
      ["thread-1"],
      () => undefined,
    );

    expect(recovered).toBe(true);
    expect(discardThroughSequence).toHaveBeenCalledWith("thread-1", 5, "ipc");
  });
});

/**
 * A host truncation is handled the same for every host's events: a replay the
 * installed baseline already includes is dropped, a loaded checkpoint trims in
 * place, and an unloaded one re-baselines the thread from its host.
 */
describe("host truncations", () => {
  const truncated = (itemId: string) => ({
    type: "thread-runtime-event" as const,
    threadId: "thread-1",
    event: {
      type: "runtime.truncated" as const,
      threadId: "thread-1",
      itemId,
      removedCompletedTurnAnchors: [],
    },
  });

  function truncationReducer(isHistoryIncorporated: (threadId: string, seq: number) => boolean) {
    const recoverFromQueueOverflow = vi.fn<
      RuntimeEventRecoveryStrategy["recoverFromQueueOverflow"]
    >(() => undefined);
    const reducer = createSupervisorEventReducer({
      recovery: { ...inlineRecovery, recoverFromQueueOverflow },
      isHistoryIncorporated,
    });
    for (const itemId of ["kept", "deleted"]) {
      reducer.dispatch(runtimeEvent("thread-1", itemId), 1, { sequenceSpace: "loopback" });
      reducer.flushSync("thread-1");
    }
    return { reducer, recoverFromQueueOverflow };
  }

  beforeEach(resetStore);

  it("drops a replayed truncation the installed baseline already includes", () => {
    const { reducer, recoverFromQueueOverflow } = truncationReducer((_threadId, seq) => seq <= 5);
    reducer.dispatch(truncated("kept"), 5, { sequenceSpace: "loopback" });
    reducer.flushSync("thread-1");
    expect(itemIds()).toEqual(["kept", "deleted"]);
    expect(recoverFromQueueOverflow).not.toHaveBeenCalled();
    reducer.clear();
  });

  it("trims a loaded checkpoint in place without a host read", () => {
    const { reducer, recoverFromQueueOverflow } = truncationReducer(() => false);
    reducer.dispatch(truncated("kept"), 6, { sequenceSpace: "loopback" });
    reducer.flushSync("thread-1");
    expect(itemIds()).toEqual(["kept"]);
    expect(recoverFromQueueOverflow).not.toHaveBeenCalled();
    reducer.clear();
  });

  it("drops the thread's recorded history continuation", () => {
    const { reducer } = truncationReducer(() => false);
    recordHistoryTail(
      "thread-1",
      "thread-1",
      {
        snapshotSeq: 1,
        thread: { id: "thread-1" } as Thread,
        runtimeItems: [],
        completedTurns: [],
        completedTurnsNextCursor: "ct1.10",
        contextUsage: null,
        reads: "bounded-v1",
        updatedAt: "now",
      },
      { authority: "host", isCurrent: () => true, withClient: () => undefined },
    );
    reducer.dispatch(truncated("kept"), 6, { sequenceSpace: "loopback" });
    // The truncation renumbers completed turns: the old continuation proof is gone.
    expect(readBoundedHistoryTail("thread-1")).toBeUndefined();
    reducer.clear();
  });

  it("re-baselines the thread from its host when the checkpoint is not loaded", () => {
    const { reducer, recoverFromQueueOverflow } = truncationReducer(() => false);
    reducer.dispatch(truncated("paged-out"), 6, { sequenceSpace: "loopback" });
    expect(recoverFromQueueOverflow).toHaveBeenCalledExactlyOnceWith(
      ["thread-1"],
      expect.any(Function),
    );
    reducer.clear();
  });
});

describe("discardQueued", () => {
  beforeEach(resetStore);

  it("drops a thread's held deltas from a restarted host without applying them", () => {
    const reducer = createSupervisorEventReducer({ recovery: inlineRecovery });
    // A recovery holds the thread's frames behind its baseline.
    reducer.recoverRuntimeHistory("thread-1");
    reducer.dispatch(runtimeEvent("thread-1", "old-instance"), 4990, { sequenceSpace: "loopback" });

    reducer.discardQueued("thread-1");
    reducer.noteAuthoritativeBaselines(["thread-1"]);
    reducer.flushSync("thread-1");

    expect(itemIds()).toBeUndefined();
    reducer.clear();
  });
});

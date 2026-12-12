import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeEvent, Thread } from "@/shared/contracts";
import type { PersistedRuntimeItem } from "@/shared/ipc";
import { RemoteDesktopClient, type RemoteFetch } from "@/shared/remote/client";
import { CATALOG_READS_CAPABILITY } from "@/shared/remote/catalogReadContract";
import { useAppStore } from "@/renderer/state/appStore";
import {
  hasPendingThreadRuntimeHydration,
  invalidateThreadRuntimeHydration,
  loadOlderThreadRuntimeItems,
  releaseThreadRuntimeItems,
  retainThreadRuntimeItems,
  seedOlderThreadRuntimeItemsCursor,
} from "@/renderer/state/chatRuntimePersister";
import { forgetHistoryBaselines } from "@/renderer/state/historyBaselines";
import { clearThreadHistoryNotice } from "@/renderer/state/remote/historyNoticeStore";
import { projectRemoteThread, remoteThreadId } from "@/renderer/state/remoteProjection";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import {
  __resetEventSocketRegistryForTest,
  recordRemoteThreadAppliedSeq,
  remoteServerHostSession,
} from "@/renderer/state/remoteServers/eventSocketRegistry";
import { runtimeWindowPageCursor } from "@/renderer/state/runtimeHistoryPaging";
import {
  clearPendingRuntimeEvents,
  clearSupervisorSequenceTracking,
  dispatchRemoteSupervisorEvent,
} from "../sync";
import {
  createSupervisorEventReducer,
  type SupervisorEventReducerConfig,
} from "./supervisorEventReducer";

const original = useAppStore.getState();
const { bridge } = vi.hoisted(() => ({
  bridge: {
    dbGetThreadRuntimeItemsPage:
      vi.fn<
        (input: {
          threadId: string;
          beforePosition?: number;
          limit: number;
          targetTimelineEntryCount?: number;
        }) => Promise<{ items: PersistedRuntimeItem[]; nextCursor: number | null }>
      >(),
  },
}));
vi.mock("@/renderer/bridge", () => ({ readBridge: () => bridge }));
const ITEM_UNITS = 256 * 1024;
const TAIL_UNITS = 6 * 1024 * 1024;
// Larger than the tail's remaining headroom after the completed rows, so a
// protected live row cannot be absorbed into the bounded suffix.
const LIVE_OVERFLOW_UNITS = 300_000;
let nextThread = 0;
const retained = new Set<string>();

type Delivery = "foreground" | "background" | "immediate";

function setupThread(delivery: Delivery): string {
  const threadId = remoteThreadId("retention-host", `thread-${++nextThread}`);
  const thread: Thread = {
    id: threadId,
    remoteServerId: "retention-host",
    projectId: "project",
    title: "Retention fixture",
    agentKind: "test-agent",
    config: { model: "default" },
    presentationMode: "gui",
    status: "idle",
    attention: "none",
    canResumeWithConfig: true,
    archived: false,
    done: false,
    starred: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  useAppStore.setState({
    threads: [thread],
    view: delivery === "foreground" ? { kind: "thread", panes: [threadId] } : { kind: "home" },
  });
  retainThreadRuntimeItems(threadId);
  retained.add(threadId);
  seedOlderThreadRuntimeItemsCursor(threadId, 100);
  return threadId;
}

function deliver(threadId: string, events: RuntimeEvent[], delivery: Delivery): void {
  dispatchRemoteSupervisorEvent(
    { type: "thread-runtime-events", threadId, events },
    delivery === "immediate" ? { deliverRuntimeEventsImmediately: true } : undefined,
  );
  if (delivery === "foreground") vi.advanceTimersToNextFrame();
  else if (delivery === "background") vi.advanceTimersByTime(251);
}

function completed(threadId: string, itemId: string, units = ITEM_UNITS): RuntimeEvent[] {
  return [
    {
      type: "item.started",
      threadId,
      itemId,
      itemType: "assistant_message",
      payload: {
        role: "assistant",
        content: [{ kind: "text", text: `${itemId}: ${"x".repeat(units)}` }],
      },
    },
    { type: "item.completed", threadId, itemId },
  ];
}

function grow(threadId: string, delivery: Delivery, count = 32): void {
  // Each frame fits the real 2 MiB per-thread queue budget. Time advances
  // independently of the timer drain so retention's five-second gate opens.
  for (let index = 0; index < count; index += 1) {
    vi.setSystemTime(Date.now() + 5_001);
    deliver(threadId, completed(threadId, `done-${index}`), delivery);
  }
}

function retainedUnits(threadId: string): number {
  const state = useAppStore.getState();
  return (state.runtimeItemIdsByThread[threadId] ?? []).reduce((total, id) => {
    const item = state.runtimeItemsByIdByThread[threadId]![id]!;
    return (
      total +
      96 +
      (JSON.stringify(item.payload)?.length ?? 0) +
      Object.values(item.streams).reduce((sum, text) => sum + text.length, 0)
    );
  }, 0);
}

beforeEach(() => {
  bridge.dbGetThreadRuntimeItemsPage.mockReset();
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  useAppStore.setState({
    runtimeItemIdsByThread: {},
    runtimeItemsByIdByThread: {},
    runtimeStructuralVersionByThread: {},
    runtimeCompletedTurnsByThread: {},
    runtimeRequestsByThread: {},
    runtimeOpenTurnByThread: {},
  });
});

afterEach(() => {
  clearPendingRuntimeEvents();
  clearSupervisorSequenceTracking();
  for (const threadId of retained) {
    invalidateThreadRuntimeHydration(threadId);
    useAppStore.getState().clearThreadRuntimeEvents(threadId);
    releaseThreadRuntimeItems(threadId);
  }
  retained.clear();
  useAppStore.setState(original, true);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe.each<Delivery>(["foreground", "background", "immediate"])(
  "shared remote retention: %s delivery",
  (delivery) => {
    it("bounds completed history through the real remote dispatcher and keeps the newest row", () => {
      const threadId = setupThread(delivery);
      grow(threadId, delivery);
      expect(retainedUnits(threadId)).toBeLessThanOrEqual(TAIL_UNITS);
      const { runtimeItemIdsByThread, runtimeItemsByIdByThread } = useAppStore.getState();
      const ids = runtimeItemIdsByThread[threadId]!;
      expect(ids.length).toBeGreaterThan(1);
      expect(ids.length).toBeLessThan(32);
      // Retention can change where the tail starts. It must keep that suffix
      // in source order and preserve the visible message for each surviving row.
      expect(ids).toEqual(
        Array.from({ length: ids.length }, (_, index) => `done-${32 - ids.length + index}`),
      );
      for (const id of ids) {
        expect(runtimeItemsByIdByThread[threadId]?.[id]).toMatchObject({
          type: "assistant_message",
          state: "completed",
          payload: {
            role: "assistant",
            content: [{ kind: "text", text: `${id}: ${"x".repeat(ITEM_UNITS)}` }],
          },
        });
      }
    });

    it("preserves old live rows, goals and open requests beyond a full newer tail", () => {
      const threadId = setupThread(delivery);
      deliver(
        threadId,
        [
          ...completed(threadId, "older-prefix"),
          { type: "item.started", threadId, itemId: "old-live", itemType: "assistant_message" },
          { type: "item.started", threadId, itemId: "old-goal", itemType: "goal" },
          { type: "item.completed", threadId, itemId: "old-goal" },
          {
            type: "request.opened",
            threadId,
            requestId: "approval",
            requestType: "tool_call_approval",
            payload: { summary: "Pending approval" },
          },
        ],
        delivery,
      );
      grow(threadId, delivery);
      const state = useAppStore.getState();
      expect(state.runtimeItemIdsByThread[threadId]).toContain("old-live");
      expect(state.runtimeItemIdsByThread[threadId]).toContain("old-goal");
      expect(state.runtimeRequestsByThread[threadId]).toMatchObject([{ requestId: "approval" }]);
      // The live row and its goal control survive, but the completed rows
      // between them and the 6 MiB tail are interior history and drop. Only
      // the bounded, contiguous tail suffix remains.
      const retainedIds = state.runtimeItemIdsByThread[threadId]!;
      expect(retainedIds.slice(0, 2)).toEqual(["old-live", "old-goal"]);
      expect(retainedIds).not.toContain("done-0");
      const retainedTail = retainedIds.slice(2);
      expect(retainedTail.length).toBeGreaterThan(1);
      expect(retainedTail.length).toBeLessThan(32);
      expect(retainedTail).toEqual(
        Array.from(
          { length: retainedTail.length },
          (_, index) => `done-${32 - retainedTail.length + index}`,
        ),
      );

      deliver(
        threadId,
        [
          {
            type: "content.delta",
            threadId,
            itemId: "old-live",
            stream: "assistant_text",
            delta: "still delivered",
          },
          {
            type: "item.updated",
            threadId,
            itemId: "old-goal",
            payload: { description: "updated goal" },
          },
          { type: "request.resolved", threadId, requestId: "approval", outcome: "accepted" },
        ],
        delivery,
      );
      expect(
        useAppStore.getState().runtimeItemsByIdByThread[threadId]?.["old-live"]?.streams
          .assistant_text,
      ).toBe("still delivered");
      expect(
        useAppStore.getState().runtimeItemsByIdByThread[threadId]?.["old-goal"]?.payload,
      ).toEqual({ description: "updated goal" });
      expect(useAppStore.getState().runtimeRequestsByThread[threadId]).toEqual([]);
    });

    it("caps real completed-turn boundaries after the next successful runtime drain", () => {
      const threadId = setupThread(delivery);
      for (let index = 0; index < 520; index += 1) {
        dispatchRemoteSupervisorEvent({
          type: "thread-state",
          threadId,
          status: "working",
          attention: "working",
          canResumeWithConfig: true,
        });
        deliver(threadId, completed(threadId, `turn-${index}`, 10), delivery);
        vi.setSystemTime(Date.now() + 1_001);
        dispatchRemoteSupervisorEvent({
          type: "thread-state",
          threadId,
          status: "idle",
          attention: "none",
          canResumeWithConfig: true,
        });
      }
      vi.setSystemTime(Date.now() + 5_001);
      deliver(
        threadId,
        [{ type: "turn.completed", threadId, turnId: "last", state: "completed" }],
        delivery,
      );
      const turns = useAppStore.getState().runtimeCompletedTurnsByThread[threadId]!;
      expect(turns).toHaveLength(500);
      expect(turns[0]?.anchorItemId).toBe("turn-20");
      expect(turns.at(-1)?.anchorItemId).toBe("turn-519");
    });

    it("rebases a trimmed prefix only on explicit paging, with canonical order and position holes", async () => {
      const threadId = setupThread(delivery);
      grow(threadId, delivery);
      const beforePaging = useAppStore.getState().runtimeItemsByIdByThread[threadId]!;
      const liveNewest = beforePaging["done-31"];
      const durable = Array.from({ length: 33 }, (_, index) => ({
        // Deliberate holes: item counts/event sequences are not DB cursors.
        position: 10 + index * 7,
        item: {
          id: index === 0 ? "durable-only" : `done-${index - 1}`,
          type: "assistant_message",
          state: "completed" as const,
          streams: { assistant_text: `persisted-${index}` },
        },
      }));
      bridge.dbGetThreadRuntimeItemsPage.mockImplementation(async (input) => {
        const eligible = durable.filter((row) => row.position < input.beforePosition!);
        const rows = eligible.slice(-4);
        return {
          items: rows.map((row) => row.item),
          nextCursor: eligible.length > rows.length ? rows[0]!.position : null,
        };
      });
      expect(bridge.dbGetThreadRuntimeItemsPage).not.toHaveBeenCalled();
      // A previously exhausted cursor must still recover evicted newer rows.
      // Preserve the retention marker while recording the existing boundary.
      seedOlderThreadRuntimeItemsCursor(threadId, null, { preserveExistingCursor: true });
      expect(await loadOlderThreadRuntimeItems(threadId)).toBe(true);
      expect(bridge.dbGetThreadRuntimeItemsPage.mock.calls[0]?.[0].beforePosition).toBe(
        Number.MAX_SAFE_INTEGER,
      );
      expect(bridge.dbGetThreadRuntimeItemsPage.mock.calls.length).toBeGreaterThan(1);
      // The rewalk discarded duplicate-only pages without replacing live data.
      expect(useAppStore.getState().runtimeItemsByIdByThread[threadId]?.["done-31"]).toBe(
        liveNewest,
      );
      let pages = 0;
      while (await loadOlderThreadRuntimeItems(threadId)) {
        expect(++pages).toBeLessThan(20);
      }
      expect(useAppStore.getState().runtimeItemIdsByThread[threadId]).toEqual(
        durable.map((row) => row.item.id),
      );
      const calls = bridge.dbGetThreadRuntimeItemsPage.mock.calls;
      for (let index = 1; index < calls.length; index += 1) {
        expect(calls[index]![0].beforePosition!).toBeLessThan(calls[index - 1]![0].beforePosition!);
      }
      expect(durable).toHaveLength(33);
    });
  },
);

it("retains local usage hooks and sequenced synchronous drain ordering", () => {
  const threadId = setupThread("background");
  const afterApply = vi.fn<NonNullable<SupervisorEventReducerConfig["afterApply"]>>();
  const noteSequence = vi.fn<NonNullable<SupervisorEventReducerConfig["onSequencedEvent"]>>();
  const reducer = createSupervisorEventReducer({
    recovery: {
      recoverFromQueueOverflow: () => undefined,
      recoverFromThreadReset: (_id, resume) => resume(),
    },
    afterApply,
    onSequencedEvent: noteSequence,
  });
  try {
    for (let index = 0; index < 32; index += 1) {
      vi.setSystemTime(Date.now() + 5_001);
      reducer.dispatch(
        { type: "thread-runtime-events", threadId, events: completed(threadId, `sync-${index}`) },
        index + 1,
      );
      reducer.flushSync(threadId);
    }
    expect(retainedUnits(threadId)).toBeLessThanOrEqual(TAIL_UNITS);
    expect(afterApply).toHaveBeenCalledTimes(32);
    expect(noteSequence).toHaveBeenLastCalledWith(expect.anything(), 32, "ipc");
    expect(reducer.arbitration.hasUnsequenced(threadId)).toBe(false);
  } finally {
    reducer.clear();
  }
});

it("installs a bounded reset snapshot, drains newer live history and rejects the pre-reset page", async () => {
  const threadId = setupThread("foreground");
  grow(threadId, "immediate");
  const connection = "retention-host";
  const hostId = threadId.slice(remoteThreadId(connection, "").length);
  const { remoteServerId: _remoteServerId, ...resident } = useAppStore.getState().threads[0]!;
  const thread = { ...resident, id: hostId };
  useAppStore.setState({ threads: [projectRemoteThread(connection, thread)] });

  const oldPage =
    Promise.withResolvers<Awaited<ReturnType<typeof bridge.dbGetThreadRuntimeItemsPage>>>();
  bridge.dbGetThreadRuntimeItemsPage.mockImplementationOnce(() => oldPage.promise);
  const snapshot = Promise.withResolvers<Response>();
  const persisted = (id: string, text: string) => ({
    id,
    type: "assistant_message",
    state: "completed" as const,
    payload: { role: "assistant", content: [{ kind: "text", text }] },
    streams: {},
  });
  const installed = [
    persisted("snapshot-first", "First restored message"),
    persisted("snapshot-last", "Last restored message"),
  ];
  const older = persisted("older-new-session", "Older restored message");
  const fetch = vi.fn<RemoteFetch>((input) => {
    const url = new URL(String(input));
    if (url.pathname === `/api/threads/${hostId}/history`) return snapshot.promise;
    if (url.pathname === `/api/threads/${hostId}/history/items`) {
      return Promise.resolve(
        Response.json({ reads: CATALOG_READS_CAPABILITY, items: [older], nextCursor: null }),
      );
    }
    throw new Error(`Unexpected history read ${url.pathname}`);
  });
  const client = new RemoteDesktopClient("https://retention.test", "fixture", fetch);
  const remoteState = useRemoteServersStore.getState();
  vi.spyOn(useRemoteServersStore, "getState").mockReturnValue({
    ...remoteState,
    withClient: (key, read) => {
      expect(key).toBe(connection);
      return read(client);
    },
  });
  const rows = () => {
    const state = useAppStore.getState();
    return state.runtimeItemIdsByThread[threadId]?.map(
      (id) => state.runtimeItemsByIdByThread[threadId]?.[id],
    );
  };
  const oldRows = [...useAppStore.getState().runtimeItemIdsByThread[threadId]!];
  expect(oldRows.at(-1)).toBe("done-31");
  const pending = loadOlderThreadRuntimeItems(threadId);
  const resetSeq = 40;
  const snapshotSeq = 41;
  const liveSeq = 42;
  const stalePage = {
    items: [
      persisted("stale", "Pre-reset history"),
      persisted("snapshot-first", "Pre-reset version of the restored message"),
      persisted(oldRows[0]!, "Old rebase anchor"),
    ],
    nextCursor: 9,
  };
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(bridge.dbGetThreadRuntimeItemsPage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ threadId, beforePosition: Number.MAX_SAFE_INTEGER }),
    );
    recordRemoteThreadAppliedSeq(connection, hostId, resetSeq);
    dispatchRemoteSupervisorEvent({ type: "thread-reset", threadId });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().runtimeItemIdsByThread[threadId]).toEqual(oldRows);

    recordRemoteThreadAppliedSeq(connection, hostId, liveSeq);
    dispatchRemoteSupervisorEvent(
      { type: "thread-runtime-events", threadId, events: completed(threadId, "new-session", 10) },
      { runtimeSequence: liveSeq },
    );
    expect(useAppStore.getState().runtimeItemIdsByThread[threadId]).toEqual(oldRows);

    // The host proves coverage through 41, leaving the queued frame at 42 to drain.
    snapshot.resolve(
      Response.json({
        reads: CATALOG_READS_CAPABILITY,
        thread,
        snapshotSeq,
        runtimeResumeCursor: "fixture-reset-prefix",
        runtimeItems: installed,
        runtimeNextCursor: 17,
        completedTurns: [],
        completedTurnsNextCursor: null,
        contextUsage: null,
        updatedAt: thread.updatedAt,
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(hasPendingThreadRuntimeHydration(threadId)).toBe(false);
    expect(rows()).toEqual(installed);
    expect(runtimeWindowPageCursor(threadId)).toBe(17);

    vi.advanceTimersToNextFrame();
    const live = persisted("new-session", "new-session: xxxxxxxxxx");
    const expected = [...installed, { ...live, observedLive: true }];
    expect(rows()).toEqual(expected);

    oldPage.resolve(stalePage);
    expect(await pending).toBe(false);
    expect(rows()).toEqual(expected);
    expect(runtimeWindowPageCursor(threadId)).toBe(17);

    expect(await loadOlderThreadRuntimeItems(threadId)).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
    const request = new URL(String(fetch.mock.calls[1]![0]));
    expect(request.pathname).toBe(`/api/threads/${hostId}/history/items`);
    expect(request.searchParams.get("beforePosition")).toBe("17");
    expect(rows()).toEqual([older, ...expected]);
    expect(runtimeWindowPageCursor(threadId)).toBeNull();
  } finally {
    invalidateThreadRuntimeHydration(threadId);
    oldPage.resolve(stalePage);
    snapshot.resolve(Response.json({}, { status: 404 }));
    await pending;
    clearThreadHistoryNotice(threadId);
    forgetHistoryBaselines(remoteServerHostSession(connection));
    __resetEventSocketRegistryForTest();
  }
});

it.each(["rejected", "non-advancing"])(
  "keeps a %s rebase retryable without altering history",
  async (failure) => {
    const threadId = setupThread("immediate");
    grow(threadId, "immediate");
    const before = useAppStore.getState().runtimeItemIdsByThread[threadId];
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    if (failure === "rejected")
      bridge.dbGetThreadRuntimeItemsPage.mockRejectedValueOnce(new Error("page unavailable"));
    else
      bridge.dbGetThreadRuntimeItemsPage.mockResolvedValueOnce({
        items: [],
        nextCursor: Number.MAX_SAFE_INTEGER,
      });
    expect(await loadOlderThreadRuntimeItems(threadId)).toBe(false);
    expect(useAppStore.getState().runtimeItemIdsByThread[threadId]).toBe(before);

    bridge.dbGetThreadRuntimeItemsPage.mockResolvedValueOnce({
      items: [
        { id: "recovered-prefix", type: "assistant_message", state: "completed", streams: {} },
        { id: before![0]!, type: "assistant_message", state: "completed", streams: {} },
      ],
      nextCursor: 3,
    });
    expect(await loadOlderThreadRuntimeItems(threadId)).toBe(true);
    expect(bridge.dbGetThreadRuntimeItemsPage).toHaveBeenLastCalledWith(
      expect.objectContaining({ beforePosition: Number.MAX_SAFE_INTEGER }),
    );
    expect(useAppStore.getState().runtimeItemIdsByThread[threadId]).toEqual([
      "recovered-prefix",
      ...before!,
    ]);
  },
);

it("preserves the reader while a rebase read overlaps new streaming history", async () => {
  const threadId = setupThread("immediate");
  grow(threadId, "immediate");
  const boundary = useAppStore.getState().runtimeItemIdsByThread[threadId]![0]!;
  let resolvePage!: (page: { items: PersistedRuntimeItem[]; nextCursor: number | null }) => void;
  bridge.dbGetThreadRuntimeItemsPage.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolvePage = resolve;
      }),
  );
  const pending = loadOlderThreadRuntimeItems(threadId);
  for (let index = 0; index < 10; index += 1) {
    vi.setSystemTime(Date.now() + 5_001);
    deliver(threadId, completed(threadId, `during-page-${index}`), "immediate");
  }
  expect(useAppStore.getState().runtimeItemIdsByThread[threadId]![0]).toBe(boundary);
  resolvePage({
    items: [
      { id: "reading-page", type: "assistant_message", state: "completed", streams: {} },
      { id: boundary, type: "assistant_message", state: "completed", streams: {} },
    ],
    nextCursor: 3,
  });
  expect(await pending).toBe(true);
  vi.setSystemTime(Date.now() + 5_001);
  deliver(threadId, completed(threadId, "after-page"), "immediate");
  const ids = useAppStore.getState().runtimeItemIdsByThread[threadId]!;
  expect(ids[0]).toBe("reading-page");
  expect(ids).toContain(boundary);
  expect(ids.at(-1)).toBe("after-page");
});

it("immediately reclaims live-pinned history within the 5s window when a turn completes or the process exits", () => {
  // 1. `turn.completed` releases an unsettled live item without waiting 5s.
  const turnClosedThreadId = setupThread("immediate");
  deliver(
    turnClosedThreadId,
    [
      { type: "turn.started", threadId: turnClosedThreadId, turnId: "turn-1" },
      {
        type: "item.started",
        threadId: turnClosedThreadId,
        itemId: "interrupted-live",
        itemType: "assistant_message",
        payload: {
          role: "assistant",
          content: [{ kind: "text", text: `live: ${"y".repeat(LIVE_OVERFLOW_UNITS)}` }],
        },
      },
    ],
    "immediate",
  );
  grow(turnClosedThreadId, "immediate");
  const liveTurnIds = useAppStore.getState().runtimeItemIdsByThread[turnClosedThreadId]!;
  expect(liveTurnIds).toContain("interrupted-live");
  // R3 keeps live rows past the bounded tail but drops completed interior
  // rows, so an open live item no longer pins the whole completed suffix.
  expect(liveTurnIds).not.toContain("done-0");
  const liveTurnUnits = retainedUnits(turnClosedThreadId);
  expect(liveTurnUnits).toBeGreaterThan(TAIL_UNITS);

  // Advance only 50ms (< 5_000ms gate) and close the turn without `item.completed`.
  vi.setSystemTime(Date.now() + 50);
  deliver(
    turnClosedThreadId,
    [
      {
        type: "turn.completed",
        threadId: turnClosedThreadId,
        turnId: "turn-1",
        state: "interrupted",
      },
    ],
    "immediate",
  );
  expect(useAppStore.getState().runtimeItemIdsByThread[turnClosedThreadId]).not.toContain(
    "interrupted-live",
  );
  expect(retainedUnits(turnClosedThreadId)).toBeLessThan(liveTurnUnits);
  expect(retainedUnits(turnClosedThreadId)).toBeLessThanOrEqual(TAIL_UNITS);

  // 2. `thread-exited` reconciles orphaned native sub-agents and reclaims history immediately.
  const exitedThreadId = setupThread("immediate");
  deliver(
    exitedThreadId,
    [
      {
        type: "item.started",
        threadId: exitedThreadId,
        itemId: "orphaned-subagent",
        itemType: "tool_call",
        payload: {
          name: "Task",
          status: "running",
          isSubAgent: true,
          args: { prompt: "z".repeat(LIVE_OVERFLOW_UNITS) },
        },
      },
    ],
    "immediate",
  );
  grow(exitedThreadId, "immediate");
  const liveExitIds = useAppStore.getState().runtimeItemIdsByThread[exitedThreadId]!;
  expect(liveExitIds).toContain("orphaned-subagent");
  // Same R3 contract: the live row survives past the bounded tail while its
  // completed interior history drops, and the process exit reclaims it at once.
  expect(liveExitIds).not.toContain("done-0");
  const liveExitUnits = retainedUnits(exitedThreadId);
  expect(liveExitUnits).toBeGreaterThan(TAIL_UNITS);

  vi.setSystemTime(Date.now() + 50);
  dispatchRemoteSupervisorEvent({
    type: "thread-exited",
    threadId: exitedThreadId,
    exitCode: 1,
  });
  expect(useAppStore.getState().runtimeItemIdsByThread[exitedThreadId]).not.toContain(
    "orphaned-subagent",
  );
  expect(retainedUnits(exitedThreadId)).toBeLessThan(liveExitUnits);
  expect(retainedUnits(exitedThreadId)).toBeLessThanOrEqual(TAIL_UNITS);
});

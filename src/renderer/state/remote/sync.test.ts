import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionConfigOptions } from "@/shared/contracts/sessionConfigOptions";
import type { SessionRef, Thread, ThreadFollowUpQueueState } from "@/shared/contracts";
import type { RemoteThreadSnapshot } from "@/shared/remote";
import type { RemoteForgeActivityEvent } from "@/shared/remote/protocol/forgeActivity";
import type { UserNotification } from "@/shared/threadNotification";

const notificationMocks = vi.hoisted(() => ({
  showUserNotification: vi.fn<(notification: UserNotification) => void>(),
}));
vi.mock("@/renderer/notifications", () => ({
  showUserNotification: notificationMocks.showUserNotification,
}));
import { useAppStore } from "@/renderer/state/appStore";
import type {
  OpenRuntimeRequest,
  RuntimeChatItem,
} from "@/renderer/state/slices/runtimeEventSlice";
import {
  captureThreadFollowUpQueueSnapshot,
  useThreadFollowUpQueueStore,
} from "@/renderer/state/threadFollowUpQueueStore";
import {
  resetThreadBackgroundTasksDockStore,
  useThreadBackgroundTasksDockStore,
} from "@/renderer/state/threadBackgroundTasksDockStore";
import { projectRemoteThreadSnapshot } from "../remoteProjection";
import { recordPendingThreadConfig } from "../pendingThreadConfig";
import {
  applyThreadSnapshot,
  clearPendingRuntimeEvents,
  dispatchRemoteSupervisorEvent,
} from "./sync";

const thread: Thread = {
  id: "thread-1",
  projectId: "project-1",
  title: "Thread",
  agentKind: "claude",
  config: { model: "default" },
  status: "working",
  attention: "none",
  canResumeWithConfig: false,
  archived: false,
  done: false,
  starred: false,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

function snapshot(
  backgroundTasks?: RemoteThreadSnapshot["backgroundTasks"],
  overrides: {
    snapshotSeq?: number;
    remoteServerId?: string;
    status?: Thread["status"];
    attention?: Thread["attention"];
    presentationMode?: Thread["presentationMode"];
    runtimeItems?: RemoteThreadSnapshot["runtimeItems"];
    contextUsage?: RemoteThreadSnapshot["contextUsage"];
  } = {},
): RemoteThreadSnapshot {
  return {
    snapshotSeq: overrides.snapshotSeq ?? 1,
    thread: {
      ...thread,
      ...(overrides.remoteServerId ? { remoteServerId: overrides.remoteServerId } : {}),
      ...(overrides.status ? { status: overrides.status } : {}),
      ...(overrides.attention ? { attention: overrides.attention } : {}),
      ...(overrides.presentationMode ? { presentationMode: overrides.presentationMode } : {}),
    },
    runtimeItems: overrides.runtimeItems ?? [],
    completedTurns: [],
    contextUsage: overrides.contextUsage ?? null,
    ...(backgroundTasks ? { backgroundTasks } : {}),
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

describe("remote thread background-task snapshots", () => {
  afterEach(() => {
    useAppStore.setState({ runtimeBackgroundTasksByThread: {} });
    resetThreadBackgroundTasksDockStore();
  });

  it("replaces live tasks, records removed tasks as finished, and drops the key for a legacy empty snapshot", () => {
    useAppStore.setState({
      threads: [thread],
      runtimeBackgroundTasksByThread: {
        "thread-1": [{ taskId: "stale", kind: "other", description: "stale", startedAt: 10 }],
      },
    });

    applyThreadSnapshot(
      snapshot([{ taskId: "task-1", kind: "command", description: "pnpm test", startedAt: 20 }]),
    );
    expect(useAppStore.getState().runtimeBackgroundTasksByThread["thread-1"]).toEqual([
      { taskId: "task-1", kind: "command", description: "pnpm test", startedAt: 20 },
    ]);
    expect(
      useThreadBackgroundTasksDockStore
        .getState()
        .finishedByThread["thread-1"]?.map((entry) => entry.taskId),
    ).toEqual(["stale"]);

    applyThreadSnapshot(snapshot());
    expect("thread-1" in useAppStore.getState().runtimeBackgroundTasksByThread).toBe(false);
    expect(
      useThreadBackgroundTasksDockStore
        .getState()
        .finishedByThread["thread-1"]?.map((entry) => entry.taskId),
    ).toEqual(["task-1", "stale"]);
  });

  it("refuses a snapshot older than an already-applied live level", () => {
    useAppStore.setState({
      threads: [{ ...thread, remoteServerId: "desktop-1" }],
      runtimeBackgroundTasksByThread: {
        [thread.id]: [{ taskId: "live", kind: "command", description: "drained level" }],
      },
    });

    // The history request was in flight when the drain event (seq 10) applied;
    // the snapshot (built at seq 5) still carries the pre-drain level.
    applyThreadSnapshot(
      snapshot([{ taskId: "stale", kind: "command", description: "in-flight level" }], {
        snapshotSeq: 5,
        remoteServerId: "desktop-1",
      }),
      { fromServer: true, lastSeenEventSeq: 10 },
    );
    expect(useAppStore.getState().runtimeBackgroundTasksByThread[thread.id]).toEqual([
      { taskId: "live", kind: "command", description: "drained level" },
    ]);

    // A snapshot at or past the applied seq is authoritative again.
    applyThreadSnapshot(snapshot([], { snapshotSeq: 10, remoteServerId: "desktop-1" }), {
      fromServer: true,
      lastSeenEventSeq: 10,
    });
    expect(thread.id in useAppStore.getState().runtimeBackgroundTasksByThread).toBe(false);
  });
});

describe("remote recovery replay delivery", () => {
  afterEach(() => {
    clearPendingRuntimeEvents();
    useAppStore.getState().clearThreadRuntimeEvents("thread-1");
  });

  it("can apply an ordered authoritative replay without re-entering the bounded queue", () => {
    dispatchRemoteSupervisorEvent(
      {
        type: "thread-runtime-event",
        threadId: "thread-1",
        event: {
          type: "item.started",
          threadId: "thread-1",
          itemId: "item-1",
          itemType: "assistant_message",
        },
      },
      { deliverRuntimeEventsImmediately: true },
    );
    expect(useAppStore.getState().runtimeItemIdsByThread["thread-1"]).toEqual(["item-1"]);
  });
});

describe("remote thread stale-snapshot arbitration", () => {
  const remoteThread: Thread = {
    ...thread,
    remoteServerId: "desktop-1",
    presentationMode: "gui",
  };
  const openRequest: OpenRuntimeRequest = {
    requestId: "req-1",
    threadId: thread.id,
    requestType: "tool_call_approval",
    payload: { summary: "Allow rm -rf build?" },
    receivedAt: "2026-01-01T00:00:00.000Z",
  };

  afterEach(() => {
    useAppStore.getState().clearThreadRuntimeEvents(thread.id);
    useAppStore.setState({
      runtimeRequestsByThread: {},
      runtimeOpenTurnByThread: {},
      runtimeBackgroundTasksByThread: {},
    });
  });

  it("refuses a stale history snapshot that would clear a live request and regress the thread", () => {
    useAppStore.setState({
      threads: [{ ...remoteThread, status: "needs_approval" }],
      runtimeRequestsByThread: { [thread.id]: [openRequest] },
      runtimeOpenTurnByThread: { [thread.id]: true },
    });

    // The history GET was in flight when `request.opened` (seq 10) applied and
    // the row flipped to needs_approval; the snapshot (built at seq 5) still
    // shows the pre-request working state.
    applyThreadSnapshot(
      snapshot(undefined, {
        snapshotSeq: 5,
        remoteServerId: "desktop-1",
        status: "working",
        presentationMode: "gui",
      }),
      { fromServer: true, lastSeenEventSeq: 10 },
    );

    expect(useAppStore.getState().runtimeRequestsByThread[thread.id]).toEqual([openRequest]);
    expect(useAppStore.getState().threads[0]?.status).toBe("needs_approval");
    expect(useAppStore.getState().runtimeOpenTurnByThread[thread.id]).toBe(true);
  });

  it("still clears a resolved request and closes the turn once a snapshot is current", () => {
    useAppStore.setState({
      threads: [{ ...remoteThread, status: "needs_approval" }],
      runtimeRequestsByThread: { [thread.id]: [openRequest] },
      runtimeOpenTurnByThread: { [thread.id]: true },
    });

    applyThreadSnapshot(
      snapshot(undefined, {
        snapshotSeq: 10,
        remoteServerId: "desktop-1",
        status: "idle",
        presentationMode: "gui",
      }),
      { fromServer: true, lastSeenEventSeq: 10 },
    );

    expect(useAppStore.getState().runtimeRequestsByThread[thread.id]).toEqual([]);
    expect(useAppStore.getState().threads[0]?.status).toBe("idle");
    expect(useAppStore.getState().runtimeOpenTurnByThread[thread.id]).toBe(false);
  });

  it.each([
    { status: "needs_approval", attention: "none" },
    { status: "working", attention: "needs_reply" },
    { status: "idle", attention: "needs_reply" },
    { status: "finished", attention: "needs_reply" },
    { status: "working", attention: "needs_approval" },
  ] as const)(
    "re-seeds an open request from a fresh $status/$attention snapshot",
    ({ status, attention }) => {
      useAppStore.setState({
        threads: [{ ...remoteThread, status: "working" }],
      });

      applyThreadSnapshot(
        snapshot(undefined, {
          snapshotSeq: 10,
          remoteServerId: "desktop-1",
          status,
          attention,
          runtimeItems: [
            {
              id: "pending_request:req-1",
              type: "pending_request",
              state: "started",
              payload: {
                requestId: "req-1",
                requestType: "tool_user_input",
                payload: { summary: "Which framework?" },
              },
              streams: {},
            },
          ],
        }),
        { fromServer: true, lastSeenEventSeq: 10 },
      );

      expect(useAppStore.getState().runtimeRequestsByThread[thread.id]).toEqual([
        expect.objectContaining({ requestId: "req-1", threadId: thread.id }),
      ]);
    },
  );

  it("keeps a live question when a current snapshot still needs a reply while working", () => {
    useAppStore.setState({
      threads: [remoteThread],
      runtimeRequestsByThread: { [thread.id]: [openRequest] },
    });

    applyThreadSnapshot(
      snapshot(undefined, {
        snapshotSeq: 10,
        remoteServerId: "desktop-1",
        status: "working",
        attention: "needs_reply",
        presentationMode: "gui",
      }),
      { fromServer: true, lastSeenEventSeq: 10 },
    );

    expect(useAppStore.getState().runtimeRequestsByThread[thread.id]).toEqual([openRequest]);
  });

  it.each(["error", "inactive", "launching"] as const)(
    "clears stale questions when a fresh %s snapshot retains reply attention",
    (status) => {
      useAppStore.setState({
        threads: [remoteThread],
        runtimeRequestsByThread: { [thread.id]: [openRequest] },
      });
      const incoming = snapshot(undefined, {
        snapshotSeq: 10,
        remoteServerId: "desktop-1",
        status,
        attention: "needs_reply",
        presentationMode: "gui",
        runtimeItems: [
          {
            id: "pending_request:req-1",
            type: "pending_request",
            state: "started",
            payload: {
              requestId: openRequest.requestId,
              requestType: openRequest.requestType,
              payload: openRequest.payload,
            },
            streams: {},
          },
        ],
      });

      applyThreadSnapshot(incoming, { fromServer: true, lastSeenEventSeq: 10 });
      expect(useAppStore.getState().runtimeRequestsByThread[thread.id]).toEqual([]);

      applyThreadSnapshot(incoming, { fromServer: true, lastSeenEventSeq: 10 });
      expect(useAppStore.getState().runtimeRequestsByThread[thread.id]).toEqual([]);
    },
  );
});

describe("host history metadata identity", () => {
  it.each([undefined, "desktop-1"])(
    "keeps sidebar subscribers stable on unchanged history from %s",
    (remoteServerId) => {
      const base = snapshot(undefined, { ...(remoteServerId ? { remoteServerId } : {}) });
      const initial = {
        ...base,
        thread: { ...base.thread, ...(remoteServerId ? { remoteId: "host-thread-1" } : {}) },
      };
      useAppStore.setState({ threads: [initial.thread], pendingThreadConfigByThreadId: {} });
      const threads = useAppStore.getState().threads;
      let listChanges = 0;
      const unsubscribe = useAppStore.subscribe((state, previous) => {
        if (state.threads !== previous.threads) listChanges++;
      });
      try {
        for (let index = 0; index < 5; index++) {
          applyThreadSnapshot(structuredClone(initial), {
            fromServer: true,
            preserveRuntimeHistory: true,
          });
        }
        expect(useAppStore.getState().threads).toBe(threads);
        expect(listChanges).toBe(0);

        applyThreadSnapshot(
          { ...initial, thread: { ...initial.thread, title: "Updated on host" } },
          { fromServer: true, preserveRuntimeHistory: true },
        );
        expect(useAppStore.getState().threads[0]?.title).toBe("Updated on host");
        expect(listChanges).toBe(1);
      } finally {
        unsubscribe();
      }
    },
  );

  it("retires unsupported pending config even when the host row is unchanged", () => {
    const current: Thread = {
      ...thread,
      presentationMode: "gui",
      sessionConfigOptions: [
        {
          id: "model",
          type: "select",
          role: "model",
          currentValue: "default",
          values: [{ value: "default" }],
          groups: [],
        },
      ],
    };
    const pending = recordPendingThreadConfig(current, { ...current.config, effort: "high" });
    expect(pending).toBeDefined();
    useAppStore.setState({
      threads: [current],
      pendingThreadConfigByThreadId: { [current.id]: pending! },
    });
    const threads = useAppStore.getState().threads;

    applyThreadSnapshot(
      { ...snapshot(), thread: structuredClone(current) },
      { fromServer: true, preserveRuntimeHistory: true },
    );

    expect(useAppStore.getState().threads).toBe(threads);
    expect(useAppStore.getState().pendingThreadConfigByThreadId).toEqual({});
  });
});

describe("remote thread stale transcript snapshots", () => {
  const liveItem = (id: string, state: "started" | "completed"): RuntimeChatItem => ({
    id,
    type: "user_message",
    state,
    payload: {},
    streams: {},
  });
  const snapshotItem = (
    id: string,
    state: "started" | "completed",
  ): RemoteThreadSnapshot["runtimeItems"][number] => ({
    id,
    type: "user_message",
    state,
    payload: {},
    streams: {},
  });
  /** Live tail: settled prompt plus an in-flight turn item streamed after it. */
  const seedLiveTail = (): void => {
    useAppStore.setState((state) => ({
      threads: [...state.threads.filter((candidate) => candidate.id !== thread.id), thread],
      runtimeItemIdsByThread: { ...state.runtimeItemIdsByThread, [thread.id]: ["u1", "t1"] },
      runtimeItemsByIdByThread: {
        ...state.runtimeItemsByIdByThread,
        [thread.id]: { u1: liveItem("u1", "completed"), t1: liveItem("t1", "started") },
      },
      runtimeStructuralVersionByThread: {
        ...state.runtimeStructuralVersionByThread,
        [thread.id]: 1,
      },
      runtimeContextByThread: {
        ...state.runtimeContextByThread,
        [thread.id]: { usedTokens: 9000 },
      },
    }));
  };
  const itemIds = () => useAppStore.getState().runtimeItemIdsByThread[thread.id];

  afterEach(() => {
    useAppStore.setState({
      runtimeItemIdsByThread: {},
      runtimeItemsByIdByThread: {},
      runtimeStructuralVersionByThread: {},
      runtimeContextByThread: {},
    });
  });

  it("refuses a stale inactive snapshot from truncating the live transcript tail", () => {
    seedLiveTail();

    // Built at seq 5 (idle, before the turn): nonempty shorter history that
    // the fromServer guards would otherwise treat as an authoritative
    // truncate over the live needs_approval tail.
    applyThreadSnapshot(
      snapshot(undefined, {
        snapshotSeq: 5,
        remoteServerId: "desktop-1",
        status: "idle",
        runtimeItems: [snapshotItem("u1", "completed")],
      }),
      { fromServer: true, lastSeenEventSeq: 10 },
    );

    expect(itemIds()).toEqual(["u1", "t1"]);
    expect(useAppStore.getState().runtimeItemsByIdByThread[thread.id]?.t1?.state).toBe("started");
    expect(useAppStore.getState().runtimeStructuralVersionByThread[thread.id]).toBe(1);
  });

  it("still splices missing older history from a stale snapshot", () => {
    seedLiveTail();

    applyThreadSnapshot(
      snapshot(undefined, {
        snapshotSeq: 5,
        remoteServerId: "desktop-1",
        status: "idle",
        runtimeItems: [snapshotItem("u0", "completed"), snapshotItem("u1", "completed")],
      }),
      { fromServer: true, lastSeenEventSeq: 10 },
    );

    expect(itemIds()).toEqual(["u0", "u1", "t1"]);
    expect(useAppStore.getState().runtimeItemsByIdByThread[thread.id]?.t1?.state).toBe("started");
  });

  it("still applies a current authoritative truncate snapshot", () => {
    seedLiveTail();

    applyThreadSnapshot(
      snapshot(undefined, {
        snapshotSeq: 10,
        remoteServerId: "desktop-1",
        status: "idle",
        runtimeItems: [snapshotItem("u1", "completed")],
      }),
      { fromServer: true, lastSeenEventSeq: 10 },
    );

    expect(itemIds()).toEqual(["u1"]);
    expect(useAppStore.getState().runtimeItemsByIdByThread[thread.id]?.t1).toBeUndefined();
  });

  it("refuses a stale snapshot from regressing cached context usage", () => {
    seedLiveTail();

    applyThreadSnapshot(
      snapshot(undefined, {
        snapshotSeq: 5,
        remoteServerId: "desktop-1",
        status: "idle",
        contextUsage: { usedTokens: 100 },
      }),
      { fromServer: true, lastSeenEventSeq: 10 },
    );
    expect(useAppStore.getState().runtimeContextByThread[thread.id]).toEqual({
      usedTokens: 9000,
    });

    applyThreadSnapshot(
      snapshot(undefined, {
        snapshotSeq: 10,
        remoteServerId: "desktop-1",
        status: "idle",
        contextUsage: { usedTokens: 12000 },
      }),
      { fromServer: true, lastSeenEventSeq: 10 },
    );
    expect(useAppStore.getState().runtimeContextByThread[thread.id]).toEqual({
      usedTokens: 12000,
    });
  });
});

describe("remote follow-up queue snapshots", () => {
  const queue: ThreadFollowUpQueueState = {
    paused: true,
    items: [{ id: "queued", prompt: "Next task", stagedAt: 1 }],
  };

  afterEach(() => useThreadFollowUpQueueStore.getState().reset());

  it("hydrates on reconnect and accepts an authoritative clear", () => {
    applyThreadSnapshot({ ...snapshot(), followUpQueue: queue });
    expect(useThreadFollowUpQueueStore.getState().byThread[thread.id]?.queue).toEqual(queue);
    applyThreadSnapshot({ ...snapshot(), followUpQueue: null });
    expect(useThreadFollowUpQueueStore.getState().byThread[thread.id]?.queue).toBeNull();
  });

  it("does not undo a live cancellation with stale, cached, or legacy snapshots", () => {
    dispatchRemoteSupervisorEvent({
      type: "thread-follow-up-queue",
      threadId: thread.id,
      queue: null,
    });
    applyThreadSnapshot(
      { ...snapshot(), thread: { ...thread, remoteServerId: "desktop-1" }, followUpQueue: queue },
      { fromServer: true, lastSeenEventSeq: 2 },
    );
    applyThreadSnapshot({ ...snapshot(), followUpQueue: queue }, { fromServer: false });
    applyThreadSnapshot(snapshot());
    expect(useThreadFollowUpQueueStore.getState().byThread[thread.id]?.queue).toBeNull();
  });

  it("does not undo a same-thread cancellation when only the request guard is available", () => {
    const guard = captureThreadFollowUpQueueSnapshot(thread.id);
    dispatchRemoteSupervisorEvent({
      type: "thread-follow-up-queue",
      threadId: thread.id,
      queue: null,
    });

    applyThreadSnapshot(
      { ...snapshot(undefined, { snapshotSeq: 10 }), followUpQueue: queue },
      { fromServer: true, followUpQueueSnapshotGuard: guard },
    );

    expect(useThreadFollowUpQueueStore.getState().byThread[thread.id]?.queue).toBeNull();
  });

  it("ignores an unrelated host event when accepting an in-flight queue snapshot", () => {
    const guard = captureThreadFollowUpQueueSnapshot(thread.id);
    dispatchRemoteSupervisorEvent({
      type: "thread-follow-up-queue",
      threadId: "other-thread",
      queue: null,
    });

    applyThreadSnapshot(
      { ...snapshot(undefined, { snapshotSeq: 10 }), followUpQueue: queue },
      {
        fromServer: true,
        // The other thread's event advanced the host-global cursor. It must
        // not suppress this thread's still-current queue response.
        lastSeenEventSeq: 11,
        followUpQueueSnapshotGuard: guard,
      },
    );

    expect(useThreadFollowUpQueueStore.getState().byThread[thread.id]?.queue).toEqual(queue);
  });

  it("projects queue thread mentions with their owning desktop", () => {
    const projected = projectRemoteThreadSnapshot("desktop", {
      ...snapshot(),
      followUpQueue: {
        ...queue,
        items: [
          {
            ...queue.items[0]!,
            segments: [{ kind: "thread", threadId: "source", title: "Source" }],
          },
        ],
      },
    });
    expect(projected.followUpQueue?.items[0]?.segments).toEqual([
      { kind: "thread", threadId: "remote:desktop:thread:source", title: "Source" },
    ]);
    expect(projectRemoteThreadSnapshot("desktop", snapshot())).not.toHaveProperty("followUpQueue");
  });

  it("projects linked pull request projectIds onto the owning desktop", () => {
    const base = snapshot();
    const projected = projectRemoteThreadSnapshot("desktop", {
      ...base,
      thread: {
        ...base.thread,
        pullRequests: [
          {
            projectId: "proj-1",
            repository: "acme/app",
            number: 42,
            url: "https://github.com/acme/app/pull/42",
            source: "manual",
            state: "open",
            isDraft: false,
            linkedAt: "2026-12-22T00:00:00.000Z",
            updatedAt: "2026-12-22T00:00:00.000Z",
          },
        ],
      },
    });
    expect(projected.thread.pullRequests?.[0]?.projectId).toBe("remote:desktop:project:proj-1");
  });
});

describe("remote foreign-read eligibility snapshots", () => {
  afterEach(() => {
    useAppStore.setState({ threads: [], crossHostThreadReadsAvailableByThreadId: {} });
  });

  it("restores eligibility on attach and rejects stale or offline snapshots", () => {
    useAppStore.setState({ threads: [thread], crossHostThreadReadsAvailableByThreadId: {} });
    const eligible = {
      ...snapshot(undefined, { snapshotSeq: 5 }),
      crossHostThreadReadsAvailable: true,
    };
    applyThreadSnapshot(eligible, { fromServer: false });
    expect(
      useAppStore.getState().crossHostThreadReadsAvailableByThreadId[thread.id],
    ).toBeUndefined();
    applyThreadSnapshot(eligible, { fromServer: true });
    expect(useAppStore.getState().crossHostThreadReadsAvailableByThreadId[thread.id]).toBe(true);
    applyThreadSnapshot(
      { ...eligible, crossHostThreadReadsAvailable: false },
      { fromServer: true, lastSeenEventSeq: 6 },
    );
    expect(useAppStore.getState().crossHostThreadReadsAvailableByThreadId[thread.id]).toBe(true);
    applyThreadSnapshot({ ...eligible, snapshotSeq: 6, crossHostThreadReadsAvailable: false });
    expect(useAppStore.getState().crossHostThreadReadsAvailableByThreadId[thread.id]).toBe(false);
    applyThreadSnapshot(snapshot(undefined, { snapshotSeq: 7 }));
    expect(
      useAppStore.getState().crossHostThreadReadsAvailableByThreadId[thread.id],
    ).toBeUndefined();
  });
});

describe("remote thread snapshot inventory replacement", () => {
  const sessionRef: SessionRef = {
    providerSessionId: "session-a",
    discoveredAt: "2026-01-01T00:00:00.000Z",
    executionIdentity: "execution-scope-1",
  };
  const inventory: SessionConfigOptions = [
    {
      id: "mode",
      type: "select",
      role: "mode",
      currentValue: "fast",
      values: [{ value: "fast" }, { value: "careful" }],
      groups: [],
    },
  ];

  afterEach(() => {
    useAppStore.setState({ threads: [] });
  });

  /** Snapshot thread variants, from the host's inventory-aware pull surface. */
  function snapshotThread(overrides: Partial<Thread>): Thread {
    return { ...thread, sessionRef, ...overrides };
  }

  function seedResident(overrides: Partial<Thread> = {}): void {
    useAppStore.setState({
      threads: [{ ...thread, sessionRef, sessionConfigOptions: inventory, ...overrides }],
    });
  }

  function residentInventory(): Thread["sessionConfigOptions"] {
    return useAppStore.getState().threads[0]?.sessionConfigOptions;
  }

  it("keeps the live inventory when the snapshot's host has no inventory entry", () => {
    seedResident();
    // Enrichment only overlays an entry when the host's inventory store has
    // one; absence on the served row is "retain", not an authoritative clear.
    // The served row still identifies its session, so ownership resolves.
    applyThreadSnapshot({
      ...snapshot(undefined, { snapshotSeq: 3 }),
      thread: snapshotThread({}),
    });
    expect(residentInventory()).toEqual(inventory);
  });

  it("lets an explicit snapshot inventory win, including a retirement", () => {
    seedResident();
    const cleared = snapshot(undefined, { snapshotSeq: 3 });
    applyThreadSnapshot({ ...cleared, thread: snapshotThread({ sessionConfigOptions: null }) });
    expect(residentInventory()).toBeNull();

    const next: SessionConfigOptions = [
      {
        id: "mode",
        type: "select",
        role: "mode",
        currentValue: "careful",
        values: [{ value: "fast" }, { value: "careful" }],
        groups: [],
      },
    ];
    seedResident();
    applyThreadSnapshot({
      ...cleared,
      thread: snapshotThread({ sessionConfigOptions: next }),
    });
    expect(residentInventory()).toBe(next);
  });

  it("does not carry across a changed owner, session, or retirement", () => {
    seedResident();
    applyThreadSnapshot({
      ...snapshot(undefined, { snapshotSeq: 3 }),
      thread: snapshotThread({ agentKind: "other-agent" }),
    });
    expect(residentInventory()).toBeUndefined();

    seedResident();
    applyThreadSnapshot({
      ...snapshot(undefined, { snapshotSeq: 3 }),
      thread: snapshotThread({
        sessionRef: { ...sessionRef, providerSessionId: "session-b" },
      }),
    });
    expect(residentInventory()).toBeUndefined();

    seedResident();
    applyThreadSnapshot({
      ...snapshot(undefined, { snapshotSeq: 3 }),
      thread: snapshotThread({ status: "inactive" }),
    });
    expect(residentInventory()).toBeUndefined();
  });
});

describe("remote forge activity events", () => {
  it("forwards a parsed forge-activity event to the hook exactly once", () => {
    const onForgeActivity = vi.fn<(event: RemoteForgeActivityEvent) => void>();
    dispatchRemoteSupervisorEvent(
      { type: "remote-forge-activity", projectId: "p", threadId: "t", action: "create" },
      { onForgeActivity },
    );

    expect(onForgeActivity).toHaveBeenCalledExactlyOnceWith({
      type: "remote-forge-activity",
      projectId: "p",
      threadId: "t",
      action: "create",
    });
  });

  it("ignores a malformed forge-activity event", () => {
    const onForgeActivity = vi.fn<(event: RemoteForgeActivityEvent) => void>();
    dispatchRemoteSupervisorEvent(
      { type: "remote-forge-activity", threadId: "t", action: "create" },
      { onForgeActivity },
    );

    expect(onForgeActivity).not.toHaveBeenCalled();
  });
});

describe("remote user notification events", () => {
  afterEach(() => {
    notificationMocks.showUserNotification.mockReset();
  });

  it("forwards a parsed remote-user-notification event to showUserNotification", () => {
    dispatchRemoteSupervisorEvent({
      type: "remote-user-notification",
      threadId: "remote:desk-1:thread:t1",
      category: "done",
      projectName: "Repo",
      threadTitle: "Thread",
      status: "finished",
    });

    expect(notificationMocks.showUserNotification).toHaveBeenCalledExactlyOnceWith({
      threadId: "remote:desk-1:thread:t1",
      category: "done",
      projectName: "Repo",
      threadTitle: "Thread",
      status: "finished",
    });
  });

  it("ignores a malformed remote-user-notification event", () => {
    dispatchRemoteSupervisorEvent({
      type: "remote-user-notification",
      threadId: "",
      category: "done",
      projectName: "Repo",
      threadTitle: "Thread",
      status: "finished",
    });

    expect(notificationMocks.showUserNotification).not.toHaveBeenCalled();
  });
});

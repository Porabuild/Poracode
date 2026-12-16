import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ElectronHostBridge } from "@/shared/clientRuntime";
import { PORACODE_CLIENT_RUNTIME_VERSION } from "@/shared/clientRuntime";
import { IPC_PROCEDURE_MAP_VERSION } from "@/shared/ipc";
import type { BackgroundTask, BackgroundTaskOutput } from "@/shared/contracts";
import { installElectronClientRuntime, resetClientRuntimeForTest } from "@/renderer/clientRuntime";
import { __resetBrowserMetadataCacheRecordsForTest } from "./browserMetadataCache";
import {
  readRawBrowserMetadataRecordForTest,
  writeBrowserMetadataRecord,
} from "./browserMetadataCacheRecords";
import {
  MAX_FINISHED_TASKS_PER_THREAD,
  MAX_FINISHED_TASK_THREADS,
  backgroundTaskActionKey,
  cacheBackgroundTaskOutput,
  clearBackgroundTaskStopRequested,
  collectFinishedBackgroundTasksFromEvents,
  collectRemovedBackgroundTasks,
  consumeBackgroundTaskStopRequested,
  getCachedBackgroundTaskOutput,
  getCachedFinishedBackgroundTaskOutput,
  isSameLiveBackgroundTaskRun,
  markBackgroundTaskStopRequested,
  resetThreadBackgroundTasksDockStore,
  useThreadBackgroundTasksDockStore,
} from "./threadBackgroundTasksDockStore";

function makeTask(taskId: string, overrides: Partial<BackgroundTask> = {}): BackgroundTask {
  return {
    taskId,
    kind: "command",
    category: "command",
    description: `Task ${taskId}`,
    ...overrides,
  };
}

function makeElectronHost(
  state: Record<string, string | null> = {},
  onRead?: () => Promise<void>,
): ElectronHostBridge {
  return {
    clientRuntimeVersion: PORACODE_CLIENT_RUNTIME_VERSION,
    ipcProcedureMapVersion: IPC_PROCEDURE_MAP_VERSION,
    arch: "x64",
    platform: "win32",
    hostCapabilities: { localBackend: true },
    onBackendSupervisorReset: () => () => {},
    invokeProcedure: (async (invocation: { name: string; args: unknown[] }) => {
      if (invocation.name === "dbGetState") {
        if (onRead) await onRead();
        const [key] = invocation.args as [string];
        return state[key] ?? null;
      }
      if (invocation.name === "dbSetState") {
        const [key, value] = invocation.args as [string, string];
        if (value === "") delete state[key];
        else state[key] = value;
        return undefined;
      }
      throw new Error(`unexpected IPC procedure ${invocation.name}`);
    }) as ElectronHostBridge["invokeProcedure"],
  } as unknown as ElectronHostBridge;
}

describe("threadBackgroundTasksDockStore", () => {
  beforeEach(() => {
    resetClientRuntimeForTest();
    localStorage.clear();
    const defaultHost = makeElectronHost();
    window.poracodeHost = defaultHost;
    installElectronClientRuntime(defaultHost);
    resetThreadBackgroundTasksDockStore();
  });

  afterEach(() => {
    resetClientRuntimeForTest();
    Reflect.deleteProperty(window, "poracodeHost");
    resetThreadBackgroundTasksDockStore();
    vi.restoreAllMocks();
  });

  it("identifies whether two live background tasks belong to the same run", () => {
    const base = makeTask("build", {
      startedAt: 1000,
      stopAction: { id: "stop.v1", payload: { token: "t1", taskId: "build" } },
      outputAction: { id: "out.v1", payload: { token: "o1" } },
    });

    // Different payload key order or changed outputAction is still the same run.
    expect(
      isSameLiveBackgroundTaskRun(base, {
        ...base,
        stopAction: { id: "stop.v1", payload: { taskId: "build", token: "t1" } },
        outputAction: { id: "out.v1", payload: { token: "o2" } },
      }),
    ).toBe(true);

    // Different taskId, startedAt, or stopAction marks a new run.
    expect(isSameLiveBackgroundTaskRun(base, { ...base, taskId: "other" })).toBe(false);
    expect(isSameLiveBackgroundTaskRun(base, { ...base, startedAt: 2000 })).toBe(false);
    expect(
      isSameLiveBackgroundTaskRun(base, {
        ...base,
        stopAction: { id: "stop.v1", payload: { token: "t2", taskId: "build" } },
      }),
    ).toBe(false);

    // Missing startedAt or stopAction on one side does not falsely split the run.
    expect(
      isSameLiveBackgroundTaskRun(makeTask("build"), { ...base, description: "Updated" }),
    ).toBe(true);
  });

  it("collects finished tasks across batched background_tasks.changed and session.exited events", () => {
    const t1 = makeTask("t1", { startedAt: 100 });
    const t2 = makeTask("t2", { startedAt: 200 });
    const t3 = makeTask("t3", { startedAt: 300 });

    expect(
      collectFinishedBackgroundTasksFromEvents(
        [t1],
        [{ type: "turn.started", threadId: "thread-1", turnId: "turn-1" }],
      ),
    ).toEqual([]);

    // t1 finishes, t2 starts and finishes within one batch, t3 drains on session.exited.
    const finished = collectFinishedBackgroundTasksFromEvents(
      [t1],
      [
        { type: "background_tasks.changed", threadId: "thread-1", tasks: [t2] },
        { type: "background_tasks.changed", threadId: "thread-1", tasks: [t3] },
        { type: "session.exited", threadId: "thread-1" },
      ],
    );

    expect(finished).toEqual([
      { task: t1, endedBy: "completed" },
      { task: t2, endedBy: "completed" },
      { task: t3, endedBy: "exited" },
    ]);

    expect(collectRemovedBackgroundTasks([t1, t2], [t2])).toEqual([
      { task: t1, endedBy: "completed" },
    ]);
  });

  it("records finished tasks newest-first, distinguishes stopped runs, and handles repeated taskIds", () => {
    const first = makeTask("dev", { startedAt: 100, command: "npm run dev" });
    const second = makeTask("dev", { startedAt: 100, command: "npm run dev" });
    const exited = makeTask("watch", { startedAt: 200 });

    markBackgroundTaskStopRequested("thread-1", first);
    useThreadBackgroundTasksDockStore
      .getState()
      .recordFinished("thread-1", [{ task: first, endedBy: "completed" }], 500);
    useThreadBackgroundTasksDockStore
      .getState()
      .recordFinished("thread-1", [{ task: second, endedBy: "completed" }], 600);
    useThreadBackgroundTasksDockStore
      .getState()
      .recordFinished("thread-1", [{ task: exited, endedBy: "exited" }], 700);

    const list = useThreadBackgroundTasksDockStore.getState().finishedByThread["thread-1"]!;
    expect(list.map((entry) => [entry.taskId, entry.status, entry.finishedAt])).toEqual([
      ["watch", "stopped", 700],
      ["dev", "completed", 600],
      ["dev", "stopped", 500],
    ]);
    expect(new Set(list.map((entry) => entry.id)).size).toBe(3);
    expect(list[1]!.id).toBe("dev:100#2");
    expect(list[2]!.id).toBe("dev:100");
    // Stop mark was consumed on first finish.
    expect(consumeBackgroundTaskStopRequested("thread-1", first)).toBe(false);

    // Failed stop clears mark cleanly.
    markBackgroundTaskStopRequested("thread-1", exited);
    clearBackgroundTaskStopRequested("thread-1", exited);
    expect(consumeBackgroundTaskStopRequested("thread-1", exited)).toBe(false);
  });

  it("enforces per-thread, thread-count, and surrogate-safe string caps", () => {
    const store = useThreadBackgroundTasksDockStore.getState();
    const highSurrogatePrefix = `${"a".repeat(511)}\uD83D\uDE00`;
    const bigTask = makeTask("big", {
      description: highSurrogatePrefix,
      command: "x".repeat(1500),
      progress: `${"p".repeat(511)}\uD83D\uDE00`,
    });
    store.recordFinished("thread-cap", [{ task: bigTask, endedBy: "completed" }], 100);
    const saved = useThreadBackgroundTasksDockStore.getState().finishedByThread["thread-cap"]![0]!;
    expect(saved.description.length).toBe(511);
    expect(saved.command!.length).toBe(1024);
    expect(saved.progress!.length).toBe(511);

    for (let i = 0; i < MAX_FINISHED_TASKS_PER_THREAD + 5; i += 1) {
      store.recordFinished(
        "thread-many",
        [{ task: makeTask(`t-${i}`, { startedAt: i }), endedBy: "completed" }],
        1000 + i,
      );
    }
    const threadMany =
      useThreadBackgroundTasksDockStore.getState().finishedByThread["thread-many"]!;
    expect(threadMany).toHaveLength(MAX_FINISHED_TASKS_PER_THREAD);
    expect(threadMany[0]!.taskId).toBe(`t-${MAX_FINISHED_TASKS_PER_THREAD + 4}`);
    expect(threadMany.at(-1)!.taskId).toBe("t-5");

    for (let i = 0; i < MAX_FINISHED_TASK_THREADS + 4; i += 1) {
      store.recordFinished(`lru-${i}`, [{ task: makeTask("job"), endedBy: "completed" }], 2000 + i);
    }
    const allThreads = Object.keys(useThreadBackgroundTasksDockStore.getState().finishedByThread);
    expect(allThreads).toHaveLength(MAX_FINISHED_TASK_THREADS);
    expect(allThreads).not.toContain("thread-cap");
    expect(allThreads).not.toContain("thread-many");
    expect(allThreads).toContain(`lru-${MAX_FINISHED_TASK_THREADS + 3}`);
  });

  it("manages ephemeral output cache LRU and per-row/thread/dismissal cleanup", () => {
    const taskA = makeTask("a", { startedAt: 100 });
    const taskB = makeTask("b", { startedAt: 200 });
    const outA: BackgroundTaskOutput = { output: "out-a", totalBytes: 5, truncated: false };
    const outB: BackgroundTaskOutput = { output: "out-b", totalBytes: 5, truncated: false };
    cacheBackgroundTaskOutput("thread-1", taskA, outA);
    cacheBackgroundTaskOutput("thread-1", taskB, outB);
    expect(getCachedBackgroundTaskOutput("thread-1", taskA)).toEqual(outA);

    // LRU cap evicts oldest after 24 entries.
    for (let i = 0; i < 24; i += 1) {
      cacheBackgroundTaskOutput("thread-other", makeTask(`o-${i}`, { startedAt: i }), outB);
    }
    expect(getCachedBackgroundTaskOutput("thread-1", taskB)).toBeUndefined();

    cacheBackgroundTaskOutput("thread-1", taskA, outA);
    const store = useThreadBackgroundTasksDockStore.getState();
    store.recordFinished("thread-1", [{ task: taskA, endedBy: "completed" }], 500);
    const finishedA =
      useThreadBackgroundTasksDockStore.getState().finishedByThread["thread-1"]![0]!;

    // Dismissing while active hides both active and finished; show() restores both.
    store.dismiss("thread-1", [taskB], [finishedA]);
    expect(
      useThreadBackgroundTasksDockStore.getState().dismissedTasksKeyByThread["thread-1"],
    ).toBeDefined();
    expect(
      useThreadBackgroundTasksDockStore.getState().dismissedFinishedKeyByThread["thread-1"],
    ).toBeDefined();
    store.show("thread-1");
    expect(
      useThreadBackgroundTasksDockStore.getState().dismissedTasksKeyByThread["thread-1"],
    ).toBeUndefined();
    expect(
      useThreadBackgroundTasksDockStore.getState().dismissedFinishedKeyByThread["thread-1"],
    ).toBeUndefined();

    // removeFinished deletes the entry and its finished cache without touching an active run's live output.
    store.removeFinished("thread-1", finishedA.id);
    expect("thread-1" in useThreadBackgroundTasksDockStore.getState().finishedByThread).toBe(false);
    expect(getCachedFinishedBackgroundTaskOutput("thread-1", finishedA.id)).toBeUndefined();

    // Separate sequential runs without startedAt keep isolated finished outputs & live outputs.
    const repeat1 = makeTask("build");
    const repeat2 = makeTask("build");
    const repeatOut1: BackgroundTaskOutput = {
      output: "run 1 error\n",
      totalBytes: 12,
      truncated: false,
    };
    const repeatOut2: BackgroundTaskOutput = {
      output: "run 2 ok\n",
      totalBytes: 9,
      truncated: false,
    };
    cacheBackgroundTaskOutput("thread-seq", repeat1, repeatOut1);
    store.recordFinished("thread-seq", [{ task: repeat1, endedBy: "completed" }], 600);
    // Run 2 finishes without ever having its live output expanded.
    store.recordFinished("thread-seq", [{ task: repeat2, endedBy: "completed" }], 700);
    const seqList = useThreadBackgroundTasksDockStore.getState().finishedByThread["thread-seq"]!;
    expect(getCachedFinishedBackgroundTaskOutput("thread-seq", seqList[0]!.id)).toBeUndefined();
    expect(getCachedFinishedBackgroundTaskOutput("thread-seq", seqList[1]!.id)).toEqual(repeatOut1);

    // Removing finished Run 2 does not evict a newly started live Run 3 sharing the same taskId.
    const repeat3 = makeTask("build");
    cacheBackgroundTaskOutput("thread-seq", repeat3, repeatOut2);
    store.removeFinished("thread-seq", seqList[0]!.id);
    expect(getCachedBackgroundTaskOutput("thread-seq", repeat3)).toEqual(repeatOut2);

    // Output cached while startedAt was absent still attaches when recordFinished receives startedAt.
    cacheBackgroundTaskOutput("thread-seq", makeTask("late"), repeatOut1);
    store.recordFinished(
      "thread-seq",
      [{ task: makeTask("late", { startedAt: 1000 }), endedBy: "completed" }],
      800,
    );
    const lateFinished =
      useThreadBackgroundTasksDockStore.getState().finishedByThread["thread-seq"]![0]!;
    expect(getCachedFinishedBackgroundTaskOutput("thread-seq", lateFinished.id)).toEqual(
      repeatOut1,
    );

    // clearThread and clearThreadsWithPrefix drop finished tasks, dismissals, stop marks, and caches.
    cacheBackgroundTaskOutput("thread-2", taskA, outA);
    markBackgroundTaskStopRequested("thread-2", taskA);
    store.recordFinished("thread-2", [{ task: taskB, endedBy: "completed" }], 900);
    store.dismiss(
      "thread-2",
      [taskA],
      useThreadBackgroundTasksDockStore.getState().finishedByThread["thread-2"],
    );
    store.clearThread("thread-2");
    expect("thread-2" in useThreadBackgroundTasksDockStore.getState().finishedByThread).toBe(false);
    expect(
      "thread-2" in useThreadBackgroundTasksDockStore.getState().dismissedTasksKeyByThread,
    ).toBe(false);
    expect(
      "thread-2" in useThreadBackgroundTasksDockStore.getState().dismissedFinishedKeyByThread,
    ).toBe(false);
    expect(getCachedBackgroundTaskOutput("thread-2", taskA)).toBeUndefined();
    expect(consumeBackgroundTaskStopRequested("thread-2", taskA)).toBe(false);

    store.recordFinished("remote-a:t1", [{ task: taskA, endedBy: "completed" }], 910);
    store.recordFinished("local-t1", [{ task: taskA, endedBy: "completed" }], 920);
    store.clearThreadsWithPrefix("remote-a:");
    expect("remote-a:t1" in useThreadBackgroundTasksDockStore.getState().finishedByThread).toBe(
      false,
    );
    expect("local-t1" in useThreadBackgroundTasksDockStore.getState().finishedByThread).toBe(true);
  });

  it("rehydrates pre-upgrade v1 payloads, sanitizes malformed entries, and flushes merged async hydration safely on Electron", async () => {
    // 1. Pre-upgrade v1 payload containing only `{ collapsed: true }`.
    const legacyHost = makeElectronHost({
      "poracode-thread-background-tasks-dock-v1": JSON.stringify({
        state: { collapsed: true },
        version: 1,
      }),
    });
    window.poracodeHost = legacyHost;
    installElectronClientRuntime(legacyHost);
    await useThreadBackgroundTasksDockStore.persist.rehydrate();
    expect(useThreadBackgroundTasksDockStore.getState().collapsed).toBe(true);
    expect(useThreadBackgroundTasksDockStore.getState().finishedByThread).toEqual({});

    // 2. Sanitizes top-level malformed fields, duplicate ids, invalid statuses/timestamps,
    //    and preserves persisted threads across pre-hydration live writes & deletions.
    let resolveRead!: () => void;
    const gate = new Promise<void>((resolve) => {
      resolveRead = resolve;
    });
    const hostState: Record<string, string | null> = {
      "poracode-thread-background-tasks-dock-v1": JSON.stringify({
        state: {
          collapsed: false,
          finishedByThread: {
            "thread-1": [
              {
                id: "ok:1",
                taskId: "ok",
                kind: "command",
                category: "command",
                description: "Valid task",
                finishedAt: 100,
                status: "completed",
                stopAction: { id: "should.strip", payload: {} },
                outputAction: { id: "should.strip", payload: {} },
              },
              {
                id: "ok:1",
                taskId: "ok-dup",
                kind: "command",
                description: "Duplicate id should be skipped",
                finishedAt: 101,
                status: "completed",
              },
              {
                id: "",
                taskId: "bad",
                kind: "command",
                description: "bad",
                finishedAt: 1,
                status: "completed",
              },
              {
                id: "bad-kind",
                taskId: "bad",
                kind: "bogus",
                description: "bad",
                finishedAt: 1,
                status: "completed",
              },
              {
                id: "bad-status",
                taskId: "bad",
                kind: "command",
                description: "bad",
                finishedAt: 1,
                status: "running",
              },
              {
                id: "bad-time",
                taskId: "bad",
                kind: "command",
                description: "bad",
                finishedAt: -10,
                status: "completed",
              },
            ],
            "thread-old": [
              {
                id: "old:1",
                taskId: "old",
                kind: "other",
                description: "Preserved thread",
                finishedAt: 90,
                status: "stopped",
              },
            ],
            "thread-deleted": [
              {
                id: "del:1",
                taskId: "del",
                kind: "other",
                description: "Should not resurrect",
                finishedAt: 80,
                status: "completed",
              },
            ],
          },
        },
        version: 1,
      }),
    };
    const mixedHost = makeElectronHost(hostState, () => gate);
    resetThreadBackgroundTasksDockStore();
    window.poracodeHost = mixedHost;
    installElectronClientRuntime(mixedHost);
    const rehydrating = useThreadBackgroundTasksDockStore.persist.rehydrate();
    // Pre-hydration mutations: recordFinished, clearThread on existing + missing threads, and setCollapsed.
    const store = useThreadBackgroundTasksDockStore.getState();
    store.recordFinished(
      "thread-1",
      [{ task: makeTask("live-mid-hydrate", { startedAt: 50 }), endedBy: "completed" }],
      250,
    );
    store.clearThread("unrelated-empty");
    store.clearThread("thread-deleted");
    store.setCollapsed(true);
    resolveRead();
    await rehydrating;

    await vi.waitFor(() => {
      const persisted = JSON.parse(hostState["poracode-thread-background-tasks-dock-v1"]!) as {
        state: {
          collapsed: boolean;
          finishedByThread: Record<string, Array<{ taskId: string }>>;
        };
      };
      expect(persisted.state.collapsed).toBe(true);
      expect(persisted.state.finishedByThread["thread-1"]?.map((e) => e.taskId)).toEqual([
        "live-mid-hydrate",
        "ok",
      ]);
      expect(persisted.state.finishedByThread["thread-old"]?.map((e) => e.taskId)).toEqual(["old"]);
      expect(persisted.state.finishedByThread["thread-deleted"]).toBeUndefined();
    });

    // Rehydrating a second time keeps both persisted and live-merged entries intact.
    resetThreadBackgroundTasksDockStore();
    await useThreadBackgroundTasksDockStore.persist.rehydrate();
    const afterSecond = useThreadBackgroundTasksDockStore.getState();
    expect(afterSecond.collapsed).toBe(true);
    expect(afterSecond.finishedByThread["thread-1"]?.map((e) => e.taskId)).toEqual([
      "live-mid-hydrate",
      "ok",
    ]);
    expect(afterSecond.finishedByThread["thread-old"]?.map((e) => e.taskId)).toEqual(["old"]);
    expect("stopAction" in afterSecond.finishedByThread["thread-1"]![1]!).toBe(false);
    expect("outputAction" in afterSecond.finishedByThread["thread-1"]![1]!).toBe(false);

    // Top-level corrupted persisted payloads degrade cleanly without crashing.
    const corruptHost = makeElectronHost({
      "poracode-thread-background-tasks-dock-v1": JSON.stringify({
        state: { collapsed: "yes", finishedByThread: "corrupt" },
        version: 1,
      }),
    });
    resetThreadBackgroundTasksDockStore();
    window.poracodeHost = corruptHost;
    installElectronClientRuntime(corruptHost);
    await useThreadBackgroundTasksDockStore.persist.rehydrate();
    expect(useThreadBackgroundTasksDockStore.getState().collapsed).toBe(false);
    expect(useThreadBackgroundTasksDockStore.getState().finishedByThread).toEqual({});

    expect(backgroundTaskActionKey({ id: "a", payload: { b: "2", a: "1" } })).toBe(
      '["a",[["a","1"],["b","2"]]]',
    );
  });

  it("preserves persisted finished tasks across pre-hydration mutations in browser IndexedDB mode", async () => {
    resetClientRuntimeForTest();
    Reflect.deleteProperty(window, "poracodeHost");
    await __resetBrowserMetadataCacheRecordsForTest();
    const writeResult = await writeBrowserMetadataRecord({
      key: "poracode-thread-background-tasks-dock-v1",
      value: {
        state: {
          collapsed: false,
          finishedByThread: {
            "t-old": [
              {
                id: "old:1",
                taskId: "old",
                kind: "command",
                description: "Old persisted browser task",
                finishedAt: 100,
                status: "completed",
              },
            ],
          },
        },
        version: 1,
      },
      bytes: 256,
      expectedRevision: 0,
    });
    expect(writeResult.kind).toBe("committed");

    vi.resetModules();
    const freshMod = await import("./threadBackgroundTasksDockStore");
    // Synchronously mutate before initial async IndexedDB rehydration resolves.
    freshMod.useThreadBackgroundTasksDockStore
      .getState()
      .recordFinished(
        "t-live",
        [{ task: makeTask("live", { startedAt: 200 }), endedBy: "completed" }],
        300,
      );

    await vi.waitFor(async () => {
      const hydrated = freshMod.useThreadBackgroundTasksDockStore.persist.hasHydrated();
      const mem = freshMod.useThreadBackgroundTasksDockStore.getState().finishedByThread;
      const disk = await readRawBrowserMetadataRecordForTest(
        "poracode-thread-background-tasks-dock-v1",
      );
      const saved = (
        disk?.value as
          | { state: { finishedByThread: Record<string, Array<{ taskId: string }>> } }
          | undefined
      )?.state.finishedByThread;
      expect({
        hydrated,
        memOld: mem["t-old"]?.map((e) => e.taskId),
        memLive: mem["t-live"]?.map((e) => e.taskId),
        savedOld: saved?.["t-old"]?.map((e) => e.taskId),
        savedLive: saved?.["t-live"]?.map((e) => e.taskId),
      }).toEqual({
        hydrated: true,
        memOld: ["old"],
        memLive: ["live"],
        savedOld: ["old"],
        savedLive: ["live"],
      });
    });

    await __resetBrowserMetadataCacheRecordsForTest();
    vi.resetModules();
  });

  it("handles overlapping rehydrate(), persist.clearStorage(), and reset during in-flight hydration", async () => {
    // 1. Overlapping rehydrate() preserves earlier pre-hydration edits/tombstones and flushes merged state.
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    let readCount = 0;
    const hostState: Record<string, string | null> = {
      "poracode-thread-background-tasks-dock-v1": JSON.stringify({
        state: {
          collapsed: false,
          finishedByThread: {
            "t-keep": [
              {
                id: "keep:1",
                taskId: "keep",
                kind: "command",
                description: "Kept",
                finishedAt: 100,
                status: "completed",
              },
            ],
            "t-drop": [
              {
                id: "drop:1",
                taskId: "drop",
                kind: "command",
                description: "Dropped",
                finishedAt: 90,
                status: "completed",
              },
            ],
          },
        },
        version: 1,
      }),
    };
    const overlapHost = makeElectronHost(hostState, () => {
      readCount += 1;
      return readCount === 1 ? firstGate : secondGate;
    });
    window.poracodeHost = overlapHost;
    installElectronClientRuntime(overlapHost);

    const firstHydration = useThreadBackgroundTasksDockStore.persist.rehydrate();
    await vi.waitFor(() => expect(readCount).toBe(1));
    const store = useThreadBackgroundTasksDockStore.getState();
    store.recordFinished(
      "t-keep",
      [{ task: makeTask("live-1", { startedAt: 50 }), endedBy: "completed" }],
      200,
    );
    store.clearThread("t-drop");
    store.setCollapsed(true);

    // Overlapping second rehydrate starts while the first read is still pending.
    const secondHydration = useThreadBackgroundTasksDockStore.persist.rehydrate();
    await vi.waitFor(() => expect(readCount).toBe(2));
    releaseFirst();
    await firstHydration;
    releaseSecond();
    await secondHydration;

    await vi.waitFor(() => {
      const state = useThreadBackgroundTasksDockStore.getState();
      expect(state.collapsed).toBe(true);
      expect(state.finishedByThread["t-keep"]?.map((e) => e.taskId)).toEqual(["live-1", "keep"]);
      expect(state.finishedByThread["t-drop"]).toBeUndefined();
      const persisted = JSON.parse(hostState["poracode-thread-background-tasks-dock-v1"]!) as {
        state: {
          collapsed: boolean;
          finishedByThread: Record<string, Array<{ taskId: string }>>;
        };
      };
      expect(persisted.state.collapsed).toBe(true);
      expect(persisted.state.finishedByThread["t-keep"]?.map((e) => e.taskId)).toEqual([
        "live-1",
        "keep",
      ]);
      expect(persisted.state.finishedByThread["t-drop"]).toBeUndefined();
    });

    // 2. persist.clearStorage() during an in-flight rehydrate does not wedge hydrating = true.
    let releaseClearedRead!: () => void;
    let clearedReadStarted = false;
    const clearedGate = new Promise<void>((resolve) => {
      releaseClearedRead = resolve;
    });
    const clearedState: Record<string, string | null> = { ...hostState };
    const wrappedClearHost = makeElectronHost(clearedState, () => {
      clearedReadStarted = true;
      return clearedGate;
    });
    resetThreadBackgroundTasksDockStore();
    window.poracodeHost = wrappedClearHost;
    installElectronClientRuntime(wrappedClearHost);
    const wedgedCandidate = useThreadBackgroundTasksDockStore.persist.rehydrate();
    await vi.waitFor(() => expect(clearedReadStarted).toBe(true));
    useThreadBackgroundTasksDockStore.persist.clearStorage();
    releaseClearedRead();
    await wedgedCandidate;

    useThreadBackgroundTasksDockStore
      .getState()
      .recordFinished(
        "t-after-clear",
        [{ task: makeTask("post-clear"), endedBy: "completed" }],
        300,
      );
    await vi.waitFor(() => {
      const persisted = JSON.parse(clearedState["poracode-thread-background-tasks-dock-v1"]!) as {
        state: { finishedByThread: Record<string, Array<{ taskId: string }>> };
      };
      expect(persisted.state.finishedByThread["t-after-clear"]?.map((e) => e.taskId)).toEqual([
        "post-clear",
      ]);
    });

    // 3. resetThreadBackgroundTasksDockStore() blocks a late in-flight getItem from repopulating stale state.
    let releaseStaleRead!: () => void;
    let staleReadStarted = false;
    const staleGate = new Promise<void>((resolve) => {
      releaseStaleRead = resolve;
    });
    const staleHost = makeElectronHost(
      {
        "poracode-thread-background-tasks-dock-v1": JSON.stringify({
          state: {
            collapsed: true,
            finishedByThread: {
              "t-stale": [
                {
                  id: "stale:1",
                  taskId: "stale",
                  kind: "command",
                  description: "Stale",
                  finishedAt: 100,
                  status: "completed",
                },
              ],
            },
          },
          version: 1,
        }),
      },
      () => {
        staleReadStarted = true;
        return staleGate;
      },
    );
    resetThreadBackgroundTasksDockStore();
    window.poracodeHost = staleHost;
    installElectronClientRuntime(staleHost);
    const staleHydration = useThreadBackgroundTasksDockStore.persist.rehydrate();
    await vi.waitFor(() => expect(staleReadStarted).toBe(true));
    resetThreadBackgroundTasksDockStore();
    releaseStaleRead();
    await staleHydration;
    expect(useThreadBackgroundTasksDockStore.getState().collapsed).toBe(false);
    expect(useThreadBackgroundTasksDockStore.getState().finishedByThread).toEqual({});
  });
});

import {
  dropPendingThreadLaunch,
  notePendingThreadLaunch,
} from "@/renderer/state/threadLaunchIntents";
import "fake-indexeddb/auto";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project, SendThreadInputPayload, Thread } from "@/shared/contracts";
import type { RemoteThreadSnapshot } from "@/shared/remote";
import { RemoteClientError } from "@/shared/remote/clientErrors";

const mocks = vi.hoisted(() => ({
  startThread: vi.fn<() => Promise<{ threadId: string }>>(),
  sendThreadInput: vi.fn<(payload: SendThreadInputPayload) => Promise<void>>(),
  captureFileCheckpoint: vi.fn<() => Promise<void>>(),
  reconcile: vi.fn<(thread: Thread) => Promise<boolean>>(),
}));
vi.mock("@/renderer/bridge", () => ({
  readBridge: () => ({ startThread: mocks.startThread, sendThreadInput: mocks.sendThreadInput }),
}));
vi.mock("@/renderer/state/fileCheckpointActions", () => ({
  captureFileCheckpoint: mocks.captureFileCheckpoint,
}));
vi.mock("@/renderer/analytics/posthog", () => ({
  captureThreadPromptSubmitted: vi.fn<(...args: unknown[]) => void>(),
  captureThreadStarted: vi.fn<(...args: unknown[]) => void>(),
  threadProductProperties: () => ({}),
}));
vi.mock("./threadCommandOutcomeActions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./threadCommandOutcomeActions")>();
  return {
    ...actual,
    notifyThreadCommandOutcomeUncertain: vi.fn<() => void>(),
    reconcileThreadCommandOutcome: mocks.reconcile,
  };
});

import { useAppStore } from "@/renderer/state/appStore";
import { resetClientRuntimeForTest } from "@/renderer/clientRuntime";
import { applyRootCatalogThreadRows } from "@/renderer/state/managedRootCatalog/rootCatalogRows";
import { __resetManagedRootCatalogStoreForTest } from "@/renderer/state/managedRootCatalog/rootCatalogStore";
import { applyThreadSnapshot, dispatchRemoteSupervisorEvent } from "@/renderer/state/remote/sync";
import { projectRemoteProject, projectRemoteThread } from "@/renderer/state/remoteProjection";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { syncRemoteAppRows } from "@/renderer/state/remoteServers/appRows";
import {
  carryPendingThreadInput,
  confirmPendingThreadInput,
  hasPendingThreadInput,
  retainPendingThreadInput,
  retirePendingProviderSwitch,
} from "@/renderer/state/pendingThreadInput";
import { applyRemoteThreadStartCommand } from "./remoteStartCommandActions";
import { performInitialThreadLaunch } from "./threadLaunchActions";
import { beginOptimisticThreadInput } from "./optimisticThreadInput";
import { performThreadInputSubmit, submitThreadInput } from "./threadRuntimeActions";
import { useThreadIsWaitingForBackground } from "@/renderer/hooks/uiSelectors";

const project: Project = {
  id: "working-project",
  name: "Repo",
  location: { kind: "posix", path: "/repo" },
  createdAt: "2026-01-01T00:00:00.000Z",
};
const idle: Thread = {
  id: "working-thread",
  projectId: project.id,
  title: "Chat",
  agentKind: "test-agent",
  config: { model: "test-model" },
  status: "idle",
  attention: "none",
  presentationMode: "gui",
  canResumeWithConfig: true,
  archived: false,
  done: false,
  starred: false,
  createdAt: project.createdAt,
  updatedAt: project.createdAt,
};

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function snapshot(thread: Thread): RemoteThreadSnapshot {
  return {
    snapshotSeq: 1,
    thread,
    runtimeItems: [],
    completedTurns: [],
    contextUsage: null,
    updatedAt: thread.updatedAt,
  };
}

function currentThread() {
  return useAppStore.getState().threads[0]!;
}

function idleRuntimeSnapshot() {
  return {
    threadId: idle.id,
    agentKind: idle.agentKind,
    status: idle.status,
    attention: idle.attention,
    canResumeWithConfig: idle.canResumeWithConfig,
  };
}

describe("working state during prompt admission", () => {
  beforeEach(async () => {
    resetClientRuntimeForTest();
    if (!useAppStore.persist.hasHydrated()) {
      await new Promise<void>((resolve) => useAppStore.persist.onFinishHydration(() => resolve()));
    }
    useAppStore.setState({
      projects: [project],
      threads: [idle, { ...idle, id: "other-thread" }],
      view: { kind: "thread", panes: [idle.id] },
      pendingThreadConfigByThreadId: {},
      runtimeItemIdsByThread: {},
      runtimeItemsByIdByThread: {},
      runtimeCompletedTurnsByThread: {},
      runtimeOpenTurnByThread: {},
    });
    mocks.captureFileCheckpoint.mockResolvedValue(undefined);
    mocks.startThread.mockResolvedValue({ threadId: idle.id });
  });

  afterEach(() => {
    __resetManagedRootCatalogStoreForTest();
    confirmPendingThreadInput(idle.id);
    confirmPendingThreadInput(projectRemoteThread("desktop", idle).id);
    retirePendingProviderSwitch(idle.id);
    retirePendingProviderSwitch(projectRemoteThread("desktop", idle).id);
    resetClientRuntimeForTest();
    useAppStore.setState({ threads: [], projects: [], view: { kind: "home" } });
  });

  it.each(["idle", "working"] as const)(
    "reconciles accepted in-place input to live %s state",
    async (status) => {
      const working: Thread = { ...idle, status: "working", attention: "working" };
      useAppStore.setState({ threads: [working] });
      mocks.reconcile.mockImplementationOnce(async () => {
        useAppStore.getState().reconcileRuntimeSnapshots([
          {
            ...idleRuntimeSnapshot(),
            status,
            attention: status === "working" ? "working" : "none",
          },
        ]);
        return true;
      });
      await performThreadInputSubmit({
        thread: working,
        prompt: "Answer: A",
        transport: {
          sendThreadInput: async () => {
            // The old turn completes without a new working admission for the
            // native steer. Its idle frame cannot settle a still-pending send.
            useAppStore.getState().updateThreadRuntime(idle.id, {
              status: "idle",
              attention: "none",
              canResumeWithConfig: true,
            });
            expect(currentThread().status).toBe("working");
          },
        },
      });
      expect(mocks.reconcile).toHaveBeenCalledExactlyOnceWith(working);
      expect(currentThread().status).toBe(status);
    },
  );

  it("keeps a paired follow-up working between the send receipt and the live turn", async () => {
    const projected = projectRemoteThread("desktop", idle);
    useAppStore.setState({
      projects: [projectRemoteProject("desktop", project)],
      threads: [projected],
    });
    mocks.sendThreadInput.mockResolvedValueOnce(undefined);
    beginOptimisticThreadInput(projected, "Follow up");
    await submitThreadInput(projected.id, "Follow up");
    syncRemoteAppRows("desktop", [project], [{ ...idle, status: "inactive" }], { partial: true });

    expect(currentThread().status).toBe("working");
    expect(mocks.reconcile).not.toHaveBeenCalled();
    expect(mocks.sendThreadInput).toHaveBeenCalledOnce();
    dispatchRemoteSupervisorEvent({
      type: "thread-state",
      threadId: projected.id,
      status: "working",
      attention: "working",
      canResumeWithConfig: true,
    });
    expect(hasPendingThreadInput(projected.id)).toBe(false);
  });

  it("restores the pre-send state when a prepared follow-up is refused", async () => {
    mocks.sendThreadInput.mockRejectedValueOnce(new Error("prompt refused"));
    beginOptimisticThreadInput(idle, "Follow up");
    await expect(submitThreadInput(idle.id, "Follow up")).rejects.toThrow("prompt refused");
    expect(currentThread()).toMatchObject({ status: "idle", attention: "none" });
  });

  it("keeps a live turn started by another client when the prepared input is refused", async () => {
    mocks.sendThreadInput.mockImplementationOnce(async () => {
      dispatchRemoteSupervisorEvent({
        type: "thread-state",
        threadId: idle.id,
        status: "working",
        attention: "working",
        canResumeWithConfig: true,
      });
      throw new Error("prompt refused");
    });
    beginOptimisticThreadInput(idle, "Follow up");
    await expect(submitThreadInput(idle.id, "Follow up")).rejects.toThrow("prompt refused");
    expect(currentThread()).toMatchObject({ status: "working", attention: "working" });
  });

  it("restores idle only after both overlapping follow-ups are refused", async () => {
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const send = (response: Promise<void>) =>
      performThreadInputSubmit({
        thread: currentThread(),
        prompt: "Follow up",
        transport: { sendThreadInput: () => response },
      }).catch((error: unknown) => error);
    const firstSend = send(first.promise);
    const secondSend = send(second.promise);
    first.reject(new Error("first refused"));
    expect(await firstSend).toEqual(new Error("first refused"));
    expect(currentThread().status).toBe("working");
    second.reject(new Error("second refused"));
    expect(await secondSend).toEqual(new Error("second refused"));
    expect(currentThread().status).toBe("idle");
  });

  it.each(["catalog", "history", "reconcile"] as const)(
    "preserves a draft launch through a stale %s read before the launch action begins",
    (source) => {
      const startedAt = "2026-01-01T01:00:00.000Z";
      const preparing: Thread = {
        ...idle,
        status: "launching",
        canResumeWithConfig: false,
        activeTurnStartedAt: startedAt,
      };
      const inactive: Thread = { ...idle, status: "inactive", canResumeWithConfig: false };
      useAppStore.setState({ threads: [preparing] });
      notePendingThreadLaunch(idle.id, false);
      useAppStore.getState().openThread("other-thread");
      if (source === "catalog") applyRootCatalogThreadRows([inactive], new Set());
      else if (source === "history") applyThreadSnapshot(snapshot(inactive));
      else
        useAppStore
          .getState()
          .reconcileRuntimeSnapshots([
            { ...idleRuntimeSnapshot(), status: "inactive", canResumeWithConfig: false },
          ]);
      expect(currentThread().status).toBe("launching");
      expect(currentThread().activeTurnStartedAt).toBe(startedAt);
      dropPendingThreadLaunch(idle.id);
      applyThreadSnapshot(snapshot(inactive));
      expect(currentThread().status).toBe("inactive");
    },
  );

  it("accepts current host runtime while draft creation is still retained", () => {
    const preparing: Thread = { ...idle, status: "launching", canResumeWithConfig: false };
    const inactive: Thread = { ...idle, status: "inactive", canResumeWithConfig: false };
    useAppStore.setState({ threads: [preparing] });
    notePendingThreadLaunch(idle.id, false);
    applyThreadSnapshot({ ...snapshot(inactive), runtimeStateCurrent: true });
    expect(currentThread().status).toBe("inactive");
  });

  it.each(["capability", "reference"] as const)(
    "accepts an inactive runtime with a new resumable %s during draft launch",
    (proof) => {
      useAppStore.setState({
        threads: [{ ...idle, status: "launching", canResumeWithConfig: false }],
      });
      notePendingThreadLaunch(idle.id, false);
      useAppStore.getState().reconcileRuntimeSnapshots([
        {
          ...idleRuntimeSnapshot(),
          status: "inactive",
          canResumeWithConfig: proof === "capability",
          ...(proof === "reference"
            ? {
                sessionRef: {
                  providerSessionId: "new-session",
                  discoveredAt: idle.createdAt,
                },
              }
            : {}),
        },
      ]);
      expect(currentThread().status).toBe("inactive");
    },
  );

  it.each(["catalog", "history", "runtime", "reconcile", "missing-runtime"] as const)(
    "keeps a sent prompt working through a stale %s refresh after switching threads",
    async (source) => {
      const checkpoint = deferred();
      const sendThreadInput = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
      const staleHistory: RemoteThreadSnapshot = {
        ...snapshot(idle),
        runtimeItems: [
          { id: "prior-turn-item", type: "assistant_message", state: "completed", streams: {} },
        ],
      };
      const sending = performThreadInputSubmit({
        thread: idle,
        prompt: "hello",
        transport: { sendThreadInput },
        captureCheckpoint: () => checkpoint.promise,
      });
      const startedAt = currentThread().activeTurnStartedAt;
      const optimisticItemIds = [...(useAppStore.getState().runtimeItemIdsByThread[idle.id] ?? [])];
      expect(optimisticItemIds).toHaveLength(1);
      expect(currentThread().status).toBe("working");
      expect(startedAt).toBeDefined();
      useAppStore.getState().openThread("other-thread");
      if (source === "catalog") applyRootCatalogThreadRows([idle], new Set());
      else if (source === "history") applyThreadSnapshot(staleHistory);
      else if (source === "reconcile" || source === "missing-runtime")
        useAppStore
          .getState()
          .reconcileRuntimeSnapshots(
            source === "missing-runtime" ? [] : [idleRuntimeSnapshot()],
            new Set([idle.id]),
          );
      else
        useAppStore.getState().updateThreadRuntime(idle.id, {
          status: "idle",
          attention: "none",
          canResumeWithConfig: idle.canResumeWithConfig,
        });
      expect(currentThread()).toMatchObject({
        status: "working",
        attention: "working",
        activeTurnStartedAt: startedAt,
      });
      expect(useAppStore.getState().runtimeItemIdsByThread[idle.id]).toEqual(optimisticItemIds);
      expect(useAppStore.getState().runtimeCompletedTurnsByThread[idle.id] ?? []).toHaveLength(0);
      expect(sendThreadInput).not.toHaveBeenCalled();
      checkpoint.resolve();
      await sending;
      if (source === "catalog") applyRootCatalogThreadRows([idle], new Set());
      else if (source === "history") applyThreadSnapshot(staleHistory);
      else if (source === "reconcile" || source === "missing-runtime")
        useAppStore
          .getState()
          .reconcileRuntimeSnapshots(
            source === "missing-runtime" ? [] : [idleRuntimeSnapshot()],
            new Set([idle.id]),
          );
      else
        useAppStore.getState().updateThreadRuntime(idle.id, {
          status: "idle",
          attention: "none",
          canResumeWithConfig: idle.canResumeWithConfig,
        });
      expect(currentThread().status).toBe("working");
      expect(useAppStore.getState().runtimeItemIdsByThread[idle.id]).toEqual(optimisticItemIds);
    },
  );

  it("retains a pending optimistic prompt across a recovery clear and pre-admission snapshot install", async () => {
    const checkpoint = deferred();
    const sendThreadInput = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const sending = performThreadInputSubmit({
      thread: idle,
      prompt: "let's merge",
      transport: { sendThreadInput },
      captureCheckpoint: () => checkpoint.promise,
    });
    const optimisticId = useAppStore.getState().runtimeItemIdsByThread[idle.id]?.[0];
    expect(optimisticId).toBeDefined();

    // Simulate hostHistoryRecovery's beforeInstall clear followed by a larger
    // pre-admission snapshot from the remote host.
    useAppStore.getState().clearThreadRuntimeEvents(idle.id, {
      keepOpenRequests: true,
      keepPromptIndex: true,
    });
    applyThreadSnapshot({
      ...snapshot(idle),
      runtimeItems: [
        { id: "u1", type: "user_message", state: "completed", streams: {} },
        { id: "a1", type: "assistant_message", state: "completed", streams: {} },
      ],
    });

    expect(useAppStore.getState().runtimeItemIdsByThread[idle.id]).toEqual([
      "u1",
      "a1",
      optimisticId,
    ]);
    checkpoint.resolve();
    await sending;
  });

  it("keeps a new thread working while checkpoint capture and launch are pending", async () => {
    const checkpoint = deferred();
    const launch = deferred();
    const draft = { ...idle, status: "launching" as const, canResumeWithConfig: false };
    useAppStore.setState({ threads: [draft, { ...idle, id: "other-thread" }] });
    mocks.captureFileCheckpoint.mockReturnValue(checkpoint.promise);
    mocks.startThread.mockImplementation(async () => {
      await launch.promise;
      return { threadId: idle.id };
    });
    const launching = performInitialThreadLaunch({
      thread: draft,
      projectLocation: project.location,
      prompt: "hello",
      initialSize: { cols: 80, rows: 24 },
    });
    useAppStore.getState().openThread("other-thread");
    applyRootCatalogThreadRows(
      [{ ...idle, status: "inactive", canResumeWithConfig: false }],
      new Set(),
    );
    expect(currentThread().status).toBe("working");
    checkpoint.resolve();
    await vi.waitFor(() => expect(mocks.startThread).toHaveBeenCalledTimes(1));
    applyThreadSnapshot(snapshot(idle));
    expect(currentThread().status).toBe("working");
    launch.resolve();
    await launching;
    applyThreadSnapshot(snapshot(idle));
    expect(currentThread().status).toBe("working");
  });

  it("does not confirm input from a synthetic root launch working state", async () => {
    const launchResponse = deferred();
    mocks.startThread.mockImplementation(async () => {
      await launchResponse.promise;
      return { threadId: idle.id };
    });
    const launch = performInitialThreadLaunch({
      thread: idle,
      projectLocation: project.location,
      prompt: "First prompt",
      initialSize: { cols: 80, rows: 24 },
    });
    notePendingThreadLaunch(idle.id, false);
    useAppStore.getState().openThread("other-thread");
    applyRootCatalogThreadRows(
      [{ ...idle, status: "inactive", canResumeWithConfig: false }],
      new Set(),
    );
    expect(currentThread().status).toBe("working");
    dropPendingThreadLaunch(idle.id);
    launchResponse.resolve();
    await launch;
    applyThreadSnapshot(snapshot(idle));
    expect(currentThread().status).toBe("working");
    dispatchRemoteSupervisorEvent({
      type: "thread-state",
      threadId: idle.id,
      agentKind: idle.agentKind,
      status: "working",
      attention: "working",
      canResumeWithConfig: true,
    });
    applyThreadSnapshot(snapshot(idle));
    expect(currentThread().status).toBe("idle");
  });

  it("does not label a new prompt as background waiting before admission", async () => {
    useAppStore.setState({
      runtimeOpenTurnByThread: { [idle.id]: false },
      runtimeBackgroundTasksByThread: {
        [idle.id]: [{ taskId: "server", kind: "command", description: "Dev server" }],
      },
    });
    const response = deferred();
    const waiting = renderHook(() => useThreadIsWaitingForBackground(idle.id));
    let sending!: Promise<void>;
    act(() => {
      sending = performThreadInputSubmit({
        thread: idle,
        prompt: "next task",
        transport: { sendThreadInput: () => response.promise },
      });
    });
    expect(currentThread().status).toBe("working");
    expect(hasPendingThreadInput(idle.id)).toBe(true);
    expect(waiting.result.current).toBe(false);
    await act(async () => {
      response.resolve();
      await sending;
    });
  });

  it("restores background waiting after a definite submit failure", async () => {
    const awaitingThread: Thread = { ...idle, status: "working", attention: "working" };
    useAppStore.setState({
      threads: [awaitingThread],
      runtimeOpenTurnByThread: { [idle.id]: false },
      runtimeBackgroundTasksByThread: {
        [idle.id]: [{ taskId: "monitor", kind: "other", description: "Watch logs" }],
      },
    });
    let reject!: (error: Error) => void;
    const response = new Promise<void>((_resolve, fail) => {
      reject = fail;
    });
    const waiting = renderHook(() => useThreadIsWaitingForBackground(idle.id));
    expect(waiting.result.current).toBe(true);
    let sending!: Promise<unknown>;
    act(() => {
      sending = performThreadInputSubmit({
        thread: awaitingThread,
        prompt: "next task",
        transport: { sendThreadInput: () => response },
      }).catch((error: unknown) => error);
    });
    expect(waiting.result.current).toBe(false);
    await act(async () => {
      reject(new Error("rejected"));
      await sending;
    });
    expect(waiting.result.current).toBe(true);
  });

  it("offers the resume again when a resume send fails", async () => {
    const cutOff: Thread = { ...idle, interruptedTurn: "restart" };
    useAppStore.setState({ threads: [cutOff] });
    const sending = performThreadInputSubmit({
      thread: cutOff,
      prompt: "Continue from where you left off.",
      transport: {
        sendThreadInput: async () => {
          expect(currentThread().interruptedTurn).toBeUndefined();
          throw new Error("rejected");
        },
      },
    });
    await expect(sending).rejects.toThrow("rejected");
    expect(currentThread().interruptedTurn).toBe("restart");
  });

  it("keeps a resume retired when Stop settled the thread before the send failed", async () => {
    const cutOff: Thread = { ...idle, interruptedTurn: "restart" };
    useAppStore.setState({ threads: [cutOff] });
    const sending = performThreadInputSubmit({
      thread: cutOff,
      prompt: "Continue from where you left off.",
      transport: {
        sendThreadInput: async () => {
          // The user pressed Stop while the send was still pending.
          useAppStore.getState().updateThreadRuntime(idle.id, {
            status: "inactive",
            attention: "none",
            canResumeWithConfig: true,
            forceCloseActiveTurn: true,
            interruptedTurn: null,
          });
          throw new Error("rejected");
        },
      },
    });
    await expect(sending).rejects.toThrow("rejected");
    expect(currentThread().interruptedTurn).toBeUndefined();
  });

  it("keeps a resume retired when Stop cleared it while the send held the thread working", async () => {
    const cutOff: Thread = { ...idle, interruptedTurn: "restart" };
    useAppStore.setState({ threads: [cutOff] });
    const sending = performThreadInputSubmit({
      thread: cutOff,
      prompt: "Continue from where you left off.",
      transport: {
        sendThreadInput: async () => {
          // Stop retires the turn while the pending send still shows working.
          dispatchRemoteSupervisorEvent({
            type: "thread-state",
            threadId: idle.id,
            agentKind: idle.agentKind,
            status: "idle",
            attention: "none",
            canResumeWithConfig: true,
            interruptedTurn: null,
          });
          expect(currentThread().status).toBe("working");
          throw new Error("rejected");
        },
      },
    });
    await expect(sending).rejects.toThrow("rejected");
    expect(currentThread().interruptedTurn).toBeUndefined();
  });

  it("lets real completion settle the thread even before the submit response arrives", async () => {
    const response = deferred();
    const sending = performThreadInputSubmit({
      thread: idle,
      prompt: "hello",
      transport: { sendThreadInput: () => response.promise },
    });
    useAppStore.getState().openThread("other-thread");
    dispatchRemoteSupervisorEvent({
      type: "thread-state",
      threadId: idle.id,
      agentKind: idle.agentKind,
      status: "working",
      attention: "working",
      canResumeWithConfig: true,
    });
    applyThreadSnapshot(snapshot({ ...idle, status: "finished" }));
    expect(currentThread().status).toBe("finished");
    response.resolve();
    await sending;
    expect(currentThread().status).toBe("finished");
  });

  it.each(["checkpoint", "transport"] as const)(
    "rolls back a definite %s failure",
    async (failure) => {
      const response = deferred();
      const sending = performThreadInputSubmit({
        thread: idle,
        prompt: "hello",
        transport: {
          sendThreadInput: async () => {
            await response.promise;
            if (failure === "transport") throw new Error("refused");
          },
        },
        captureCheckpoint: async () => {
          if (failure === "checkpoint") {
            await response.promise;
            throw new Error("refused");
          }
        },
      });
      const rejection = sending.catch((error: unknown) => error);
      applyThreadSnapshot(snapshot(idle));
      expect(currentThread().status).toBe("working");
      response.resolve();
      expect(await rejection).toEqual(new Error("refused"));
      expect(currentThread().status).toBe("idle");
      expect(currentThread().activeTurnStartedAt).toBeUndefined();
    },
  );

  it("keeps remote projections stable after a response until working is confirmed", async () => {
    const remote = projectRemoteThread("desktop", idle);
    const remoteProject = projectRemoteProject("desktop", project);
    useAppStore.setState({ projects: [remoteProject], threads: [remote] });
    useRemoteServersStore.setState({
      excludedProjectIds: {},
      projectNameOverrides: {},
      projectWorkspaceIds: {},
    });
    const response = deferred();
    const sending = performThreadInputSubmit({
      thread: remote,
      prompt: "hello",
      transport: { sendThreadInput: () => response.promise },
    });
    syncRemoteAppRows("desktop", [project], [idle], { partial: true });
    expect(currentThread().status).toBe("working");
    const carried = currentThread();
    syncRemoteAppRows("desktop", [project], [idle], { partial: true });
    expect(currentThread()).toBe(carried);
    response.resolve();
    await sending;
    syncRemoteAppRows("desktop", [project], [idle], { partial: true });
    expect(currentThread().status).toBe("working");
    const afterResponse = currentThread();
    syncRemoteAppRows("desktop", [project], [idle], { partial: true });
    expect(currentThread()).toBe(afterResponse);
    applyThreadSnapshot(snapshot(remote));
    expect(currentThread().status).toBe("working");
    dispatchRemoteSupervisorEvent({
      type: "thread-state",
      threadId: remote.id,
      agentKind: remote.agentKind,
      status: "working",
      attention: "working",
      canResumeWithConfig: true,
    });
    syncRemoteAppRows("desktop", [project], [idle], { partial: true });
    expect(currentThread().status).toBe("idle");
  });

  it("accepts a working snapshot when the live admission event was missed", async () => {
    await performThreadInputSubmit({
      thread: idle,
      prompt: "hello",
      transport: { sendThreadInput: async () => {} },
    });
    applyThreadSnapshot(snapshot({ ...idle, status: "working", attention: "working" }));
    applyThreadSnapshot(snapshot(idle));
    expect(currentThread().status).toBe("idle");
  });

  it.each(["2020-01-01T00:00:01.000Z", "2036-01-01T00:00:01.000Z"])(
    "accepts a completed prompt snapshot with host time %s when live events were missed",
    async (endedAt) => {
      const sendThreadInput = vi
        .fn<(input: SendThreadInputPayload) => Promise<void>>()
        .mockResolvedValue(undefined);
      await performThreadInputSubmit({
        thread: idle,
        prompt: "hello",
        transport: { sendThreadInput },
      });
      const userMessageItemId = sendThreadInput.mock.calls[0]![0].userMessageItemId!;
      applyThreadSnapshot({
        ...snapshot({ ...idle, lastTurnEndedAt: endedAt }),
        runtimeItems: [
          { id: userMessageItemId, type: "user_message", state: "completed", streams: {} },
        ],
        completedTurns: [
          {
            startedAt: new Date(Date.parse(endedAt) - 1000).toISOString(),
            endedAt,
            anchorItemId: userMessageItemId,
          },
        ],
      });
      expect(currentThread().status).toBe("idle");
    },
  );

  it("keeps a new prompt working across an older completed turn replay", async () => {
    await performThreadInputSubmit({
      thread: idle,
      prompt: "hello",
      transport: { sendThreadInput: async () => {} },
    });
    useAppStore.getState().applyRuntimeEvents(idle.id, [
      { type: "turn.completed", threadId: idle.id, turnId: "old-turn", state: "completed" },
      { type: "session.exited", threadId: idle.id, reason: "old-session" },
    ]);
    applyThreadSnapshot({
      ...snapshot(idle),
      runtimeItems: [{ id: "old-message", type: "user_message", state: "completed", streams: {} }],
      completedTurns: [
        { startedAt: idle.createdAt, endedAt: idle.updatedAt, anchorItemId: "old-message" },
      ],
    });
    expect(currentThread().status).toBe("working");
  });

  it.each([false, true])(
    "recovers a short completed prompt from a current runtime snapshot (canonical event seen: %s)",
    async (canonicalSeen) => {
      const sendThreadInput = vi
        .fn<(input: SendThreadInputPayload) => Promise<void>>()
        .mockResolvedValue(undefined);
      await performThreadInputSubmit({
        thread: idle,
        prompt: "/status",
        transport: { sendThreadInput },
      });
      const itemId = sendThreadInput.mock.calls[0]![0].userMessageItemId!;
      const runtimeItems = [
        { id: itemId, type: "user_message", state: "completed" as const, streams: {} },
      ];
      // A legacy host may persist the prompt ahead of its status control write.
      applyThreadSnapshot({ ...snapshot(idle), runtimeItems });
      expect(currentThread().status).toBe("working");
      if (canonicalSeen) {
        dispatchRemoteSupervisorEvent({
          type: "thread-runtime-event",
          threadId: idle.id,
          event: { type: "item.started", threadId: idle.id, itemId, itemType: "user_message" },
        });
      }
      applyThreadSnapshot({
        ...snapshot({
          ...idle,
          lastTurnStartedAt: "2020-01-01T00:00:00.000Z",
          lastTurnEndedAt: "2020-01-01T00:00:00.100Z",
        }),
        runtimeStateCurrent: true,
        // Cursor-covered recovery may deliver the user row in a prior frame.
        runtimeItems: canonicalSeen ? [] : runtimeItems,
      });
      expect(currentThread().status).toBe("idle");
    },
  );

  it("ignores a previous provider's forced close while current input is pending", async () => {
    await performThreadInputSubmit({
      thread: idle,
      prompt: "hello",
      transport: { sendThreadInput: async () => {} },
    });
    dispatchRemoteSupervisorEvent({
      type: "thread-state",
      threadId: idle.id,
      agentKind: "previous-agent",
      status: "inactive",
      attention: "none",
      canResumeWithConfig: false,
      forceCloseActiveTurn: true,
    });
    applyThreadSnapshot(snapshot(idle));
    expect(currentThread().status).toBe("working");
  });

  it.each(["send", "launch"] as const)(
    "allows uncertain %s reconciliation to install the authoritative result",
    async (operation) => {
      const uncertain = new RemoteClientError("unknown outcome", 409, "command_outcome_uncertain");
      mocks.reconcile.mockImplementation(async (thread) => {
        applyThreadSnapshot(snapshot({ ...thread, status: "idle", attention: "none" }));
        return true;
      });
      let submitting: Promise<void>;
      if (operation === "send") {
        submitting = performThreadInputSubmit({
          thread: idle,
          prompt: "hello",
          transport: {
            sendThreadInput: async () => {
              throw uncertain;
            },
          },
        });
      } else {
        mocks.startThread.mockRejectedValue(uncertain);
        submitting = performInitialThreadLaunch({
          thread: idle,
          prompt: "hello",
          projectLocation: project.location,
          initialSize: { cols: 80, rows: 24 },
        });
      }
      await expect(submitting).rejects.toBe(uncertain);
      expect(mocks.reconcile).toHaveBeenCalledTimes(1);
      expect(currentThread().status).toBe("idle");
    },
  );

  it("fences cleanup from an older submission after live admission and a newer submit", () => {
    const releaseOld = retainPendingThreadInput(idle);
    dispatchRemoteSupervisorEvent({
      type: "thread-state",
      threadId: idle.id,
      status: "working",
      attention: "working",
      canResumeWithConfig: true,
    });
    const releaseNew = retainPendingThreadInput(idle);
    releaseOld();
    expect(carryPendingThreadInput(currentThread(), idle).status).toBe("working");
    releaseNew();
    expect(carryPendingThreadInput(currentThread(), idle).status).toBe("idle");
  });

  it("releases pending input when a thread is deleted", async () => {
    await performThreadInputSubmit({
      thread: idle,
      prompt: "hello",
      transport: { sendThreadInput: async () => {} },
    });
    const optimistic = currentThread();
    useAppStore.getState().deleteThread(idle.id);
    expect(carryPendingThreadInput(optimistic, idle)).toBe(idle);
  });

  it("retires previous-provider admission before a replacement input", async () => {
    await performThreadInputSubmit({
      thread: idle,
      prompt: "old",
      transport: { sendThreadInput: async () => {} },
    });
    useAppStore.getState().applyProviderSwitch(idle.id, {
      agentKind: "replacement",
      config: { model: "new" },
      presentationMode: "gui",
    });
    const replacement = currentThread();
    const sendThreadInput = vi
      .fn<(input: SendThreadInputPayload) => Promise<void>>()
      .mockResolvedValue(undefined);
    await performThreadInputSubmit({
      thread: replacement,
      prompt: "new",
      transport: { sendThreadInput },
    });
    applyThreadSnapshot({
      ...snapshot({ ...replacement, status: "idle", attention: "none" }),
      runtimeStateCurrent: true,
      runtimeItems: [
        {
          id: sendThreadInput.mock.calls[0]![0].userMessageItemId!,
          type: "user_message",
          state: "completed",
          streams: {},
        },
      ],
    });
    expect(currentThread().status).toBe("idle");
  });

  it("retains the optimistic updatedAt jump across a pre-admission catalog refresh", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-10T14:00:00.000Z"));
    const sendGate = deferred();
    const sending = performThreadInputSubmit({
      thread: idle,
      prompt: "jump to top",
      transport: { sendThreadInput: () => sendGate.promise },
    });
    expect(currentThread().updatedAt).toBe("2026-05-10T14:00:00.000Z");

    applyRootCatalogThreadRows([idle], new Set());
    expect(currentThread().updatedAt).toBe("2026-05-10T14:00:00.000Z");

    sendGate.resolve();
    await sending;
    vi.useRealTimers();
  });

  it("keeps an optimistic provider switch across pre-switch catalog, snapshot, desktop echo, and untagged events", async () => {
    const startGate = deferred();
    mocks.startThread.mockReturnValueOnce(startGate.promise.then(() => ({ threadId: idle.id })));

    useAppStore.getState().applyProviderSwitch(idle.id, {
      agentKind: "cursor:work",
      config: { model: "cursor-model" },
      presentationMode: "gui",
    });
    useAppStore.getState().applyRuntimeEvent(idle.id, {
      type: "item.started",
      threadId: idle.id,
      itemId: "handoff-1",
      itemType: "provider_handoff",
      payload: {
        fromAgentKind: idle.agentKind,
        toAgentKind: "cursor:work",
        at: "2026-05-10T14:00:00.000Z",
      },
    });
    useAppStore.getState().queueThreadLaunch(idle.id, "Continue", undefined, "msg-switch", {
      providerSwitch: { fromAgentKind: idle.agentKind, handoffItemId: "handoff-1" },
    });

    const preSwitchSnapshot: RemoteThreadSnapshot = {
      ...snapshot({ ...idle, status: "needs_approval", attention: "needs_approval" }),
      contextUsage: { usedTokens: 42_000, maxTokens: 100_000 },
      backgroundTasks: [
        {
          taskId: "bg-old",
          description: "old task",
          kind: "command",
          startedAt: 1_715_349_540_000,
        },
      ],
      runtimeItems: [
        {
          id: "old-item-1",
          type: "assistant_message",
          state: "completed",
          streams: { text: "old reply" },
        },
        {
          id: "old-req-1",
          type: "approval_request",
          state: "started",
          streams: {},
          payload: { requestId: "req-old", title: "Old approval" },
        },
      ],
    };

    // Pre-switch catalog and snapshot reads arriving before ThreadView consumes
    // the launch must keep the target provider, its config tracking, and not
    // resurrect abandoned-provider runtime state or erase the handoff divider.
    applyRootCatalogThreadRows([idle], new Set());
    applyThreadSnapshot(preSwitchSnapshot);
    expect(currentThread()).toMatchObject({
      agentKind: "cursor:work",
      config: { model: "cursor-model" },
      status: "launching",
    });
    expect(useAppStore.getState().lastRuntimeConfigByThreadId[idle.id]).toEqual({
      model: "cursor-model",
    });
    expect(useAppStore.getState().runtimeContextByThread[idle.id]).toBeUndefined();
    expect(useAppStore.getState().runtimeBackgroundTasksByThread[idle.id]).toBeUndefined();
    expect(useAppStore.getState().runtimeRequestsByThread[idle.id] ?? []).toHaveLength(0);
    expect(useAppStore.getState().runtimeItemIdsByThread[idle.id]).toContain("handoff-1");

    const switched = currentThread();
    useAppStore.getState().consumeThreadLaunch(idle.id);
    const launching = performInitialThreadLaunch({
      thread: switched,
      prompt: "Continue",
      userMessageItemId: "msg-switch",
      providerSwitch: { fromAgentKind: idle.agentKind, handoffItemId: "handoff-1" },
      projectLocation: project.location,
      initialSize: { cols: 80, rows: 24 },
    });

    // Desktop loopback's same-provider retarget echo and untagged idle state
    // events must not tear down the active pre-switch guard while startThread is in flight.
    applyRemoteThreadStartCommand({
      kind: "start",
      threadId: idle.id,
      projectId: project.id,
      agentKind: "cursor:work",
      config: { model: "cursor-model" },
      prompt: "Continue",
      initialSize: { cols: 80, rows: 24 },
      presentationMode: "gui",
      providerSwitch: { fromAgentKind: idle.agentKind, handoffItemId: "handoff-1" },
    });
    dispatchRemoteSupervisorEvent({
      type: "thread-state",
      threadId: idle.id,
      status: "idle",
      attention: "none",
      canResumeWithConfig: false,
    });

    applyRootCatalogThreadRows([idle], new Set());
    applyThreadSnapshot(preSwitchSnapshot);
    expect(currentThread()).toMatchObject({
      agentKind: "cursor:work",
      config: { model: "cursor-model" },
    });
    expect(useAppStore.getState().runtimeContextByThread[idle.id]).toBeUndefined();
    expect(useAppStore.getState().runtimeRequestsByThread[idle.id] ?? []).toHaveLength(0);

    // Once the host serves the target provider as working, pending input is confirmed
    // so a subsequent idle refresh settles cleanly to idle.
    const hostSwitched: Thread = {
      ...switched,
      status: "working",
      attention: "working",
    };
    applyRootCatalogThreadRows([hostSwitched], new Set());
    expect(currentThread()).toMatchObject({
      agentKind: "cursor:work",
      status: "working",
    });
    expect(hasPendingThreadInput(idle.id)).toBe(false);
    applyRootCatalogThreadRows([{ ...hostSwitched, status: "idle", attention: "none" }], new Set());
    expect(currentThread().status).toBe("idle");

    startGate.resolve();
    await launching;
  });

  it("allows another provider, archive, prompt-less settle, and later switch-back to take over", async () => {
    const startGate = deferred();
    mocks.startThread.mockReturnValueOnce(startGate.promise.then(() => ({ threadId: idle.id })));

    useAppStore.getState().applyProviderSwitch(idle.id, {
      agentKind: "cursor:work",
      config: { model: "cursor-model" },
      presentationMode: "gui",
    });
    const switched = currentThread();
    const launching = performInitialThreadLaunch({
      thread: switched,
      prompt: "",
      providerSwitch: { fromAgentKind: idle.agentKind, handoffItemId: "handoff-promptless" },
      projectLocation: project.location,
      initialSize: { cols: 80, rows: 24 },
    });

    // A third provider switched concurrently by another client wins immediately.
    const thirdProvider: Thread = {
      ...idle,
      agentKind: "claude",
      config: { model: "claude-model" },
      status: "working",
      attention: "working",
    };
    applyRootCatalogThreadRows([thirdProvider], new Set());
    expect(currentThread().agentKind).toBe("claude");

    // Re-apply target to test archived pre-switch row taking over too.
    useAppStore.getState().applyProviderSwitch(idle.id, {
      agentKind: "cursor:work",
      config: { model: "cursor-model" },
      presentationMode: "gui",
    });
    applyRootCatalogThreadRows([{ ...idle, archived: true }], new Set());
    expect(currentThread()).toMatchObject({ agentKind: idle.agentKind, archived: true });

    startGate.resolve();
    await launching;
    expect(hasPendingThreadInput(idle.id)).toBe(false);

    // After a switch resolves (even without an intermediate target catalog row),
    // a later multi-client switch back to the original provider is adopted cleanly.
    useAppStore.getState().applyProviderSwitch(idle.id, {
      agentKind: "cursor:work",
      config: { model: "cursor-model" },
      presentationMode: "gui",
    });
    mocks.startThread.mockResolvedValueOnce({ threadId: idle.id });
    await performInitialThreadLaunch({
      thread: currentThread(),
      prompt: "",
      providerSwitch: { fromAgentKind: idle.agentKind, handoffItemId: "handoff-back" },
      projectLocation: project.location,
      initialSize: { cols: 80, rows: 24 },
    });
    expect(hasPendingThreadInput(idle.id)).toBe(false);
    applyRootCatalogThreadRows([idle], new Set());
    expect(currentThread().agentKind).toBe(idle.agentKind);
  });

  it("releases the pre-switch catalog guard when a provider switch launch fails", async () => {
    mocks.startThread.mockRejectedValueOnce(new Error("switch rejected"));

    useAppStore.getState().applyProviderSwitch(idle.id, {
      agentKind: "cursor:work",
      config: { model: "cursor-model" },
      presentationMode: "gui",
    });
    const switched = currentThread();
    await expect(
      performInitialThreadLaunch({
        thread: switched,
        prompt: "Continue",
        providerSwitch: { fromAgentKind: idle.agentKind, handoffItemId: "handoff-2" },
        projectLocation: project.location,
        initialSize: { cols: 80, rows: 24 },
      }),
    ).rejects.toThrow("switch rejected");

    // After failure, a catalog refresh restores the host's authoritative provider.
    applyRootCatalogThreadRows([idle], new Set());
    expect(currentThread().agentKind).toBe(idle.agentKind);
  });

  it("releases the pre-switch guard before uncertain-outcome reconciliation", async () => {
    const uncertain = new RemoteClientError("unknown outcome", 409, "command_outcome_uncertain");
    mocks.startThread.mockRejectedValueOnce(uncertain);
    mocks.reconcile.mockImplementationOnce(async () => {
      applyRootCatalogThreadRows([idle], new Set());
      return true;
    });

    useAppStore.getState().applyProviderSwitch(idle.id, {
      agentKind: "cursor:work",
      config: { model: "cursor-model" },
      presentationMode: "gui",
    });
    await expect(
      performInitialThreadLaunch({
        thread: currentThread(),
        prompt: "Continue",
        providerSwitch: { fromAgentKind: idle.agentKind, handoffItemId: "handoff-uncertain" },
        projectLocation: project.location,
        initialSize: { cols: 80, rows: 24 },
      }),
    ).rejects.toBe(uncertain);

    expect(mocks.reconcile).toHaveBeenCalledTimes(1);
    expect(currentThread().agentKind).toBe(idle.agentKind);
  });
});

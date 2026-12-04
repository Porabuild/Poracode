import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Experiment, Project, Thread, ThreadRuntimeSnapshot } from "@/shared/contracts";
import { useAppStore } from "@/renderer/state/appStore";
import { useExperimentStore } from "@/renderer/state/experimentStore";
import { useAppHydration } from "./useAppHydration";
import { setAuxiliaryThreadIds } from "@/renderer/state/auxiliaryThreadWindows";

const mocks = vi.hoisted(() => ({
  bridge: {
    getThreadSnapshots: vi.fn<() => Promise<ThreadRuntimeSnapshot[]>>(),
    getSideChatThreadIds: vi.fn<() => Promise<string[]>>(),
    closeThread: vi.fn<(payload: { threadId: string }) => Promise<void>>(),
    onPrWatchMerged: vi.fn<() => () => void>(() => () => undefined),
    onPrWatchStatus: vi.fn<() => () => void>(() => () => undefined),
    gitListWorktrees: vi.fn<
      (payload: unknown) => Promise<{
        worktrees: Array<{ path: string; branch: string }>;
      }>
    >(),
    gitGetWorktreeOwner: vi.fn<
      (payload: unknown) => Promise<{
        ownerToken: string | null;
      }>
    >(),
  },
  commitManagedExperimentChange:
    vi.fn<
      (
        experimentId: string,
        plan: (record: Experiment) => { record: Experiment } | null,
      ) => Promise<Experiment | null>
    >(),
  hydrateManagedExperimentState: vi.fn<() => Promise<boolean>>(),
  hydrateThreadRuntimeItems: vi.fn<(threadId: string) => Promise<void>>(),
  compactClientRuntimeSurface: false,
  startDeferredFeaturePrewarm: vi.fn<(target: "desktop" | "compact") => () => void>(
    () => () => undefined,
  ),
}));

vi.mock("@/renderer/bridge", () => ({ readBridge: () => mocks.bridge }));
vi.mock("@/renderer/state/managedRootCatalog/rootExperimentAuthority", () => ({
  commitManagedExperimentChange: mocks.commitManagedExperimentChange,
  hydrateManagedExperimentState: mocks.hydrateManagedExperimentState,
}));
vi.mock("@/renderer/state/chatRuntimePersister", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/renderer/state/chatRuntimePersister")>();
  return {
    ...actual,
    hydrateThreadRuntimeItems: mocks.hydrateThreadRuntimeItems,
  };
});
vi.mock("@/renderer/clientRuntime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/clientRuntime")>()),
  isCompactClientRuntimeSurface: () => mocks.compactClientRuntimeSurface,
}));
vi.mock("@/renderer/deferredFeatures", () => ({
  startDeferredFeaturePrewarm: (target: "desktop" | "compact") => {
    mocks.startDeferredFeaturePrewarm(target);
    return () => undefined;
  },
}));

const project: Project = {
  id: "project-1",
  name: "Project",
  location: { kind: "posix", path: "/repo" },
  createdAt: "2026-07-13T00:00:00.000Z",
};

function thread(id: string): Thread {
  return {
    id,
    projectId: project.id,
    title: id,
    agentKind: "codex",
    config: { model: "gpt-5" },
    status: "working",
    attention: "working",
    canResumeWithConfig: false,
    archived: false,
    done: false,
    starred: false,
    presentationMode: "gui",
    createdAt: "2026-07-13T00:00:00.000Z",
    updatedAt: "2026-07-13T00:00:00.000Z",
  };
}

function snapshot(threadId: string): ThreadRuntimeSnapshot {
  return {
    threadId,
    status: "working",
    attention: "working",
    canResumeWithConfig: false,
  };
}

describe("useAppHydration experiments", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setAuxiliaryThreadIds([]);
    mocks.bridge.getSideChatThreadIds.mockResolvedValue([]);
    mocks.compactClientRuntimeSurface = false;
    vi.spyOn(useAppStore.persist, "hasHydrated").mockReturnValue(true);
    vi.spyOn(useAppStore.persist, "onHydrate").mockReturnValue(() => undefined);
    vi.spyOn(useAppStore.persist, "onFinishHydration").mockReturnValue(() => undefined);
    mocks.hydrateManagedExperimentState.mockResolvedValue(false);
    // Stand-in for the confirmed host projection: apply the planner against
    // the in-memory record and install the confirmed record.
    mocks.commitManagedExperimentChange.mockImplementation(async (experimentId, plan) => {
      const base = useExperimentStore.getState().experiments[experimentId];
      if (!base) return null;
      const planned = plan(base);
      if (!planned) return null;
      useExperimentStore.getState().upsertExperiment(planned.record);
      return planned.record;
    });
    useAppStore.setState((state) => ({
      ...state,
      projects: [project],
      threads: [thread("candidate-1"), thread("candidate-2"), thread("unrelated")],
      view: { kind: "home" },
    }));
    const experiment: Experiment = {
      id: "experiment-1",
      projectId: project.id,
      title: "Experiment",
      prompt: "Implement it",
      baseBranch: "main",
      baseCommit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      candidates: [
        {
          threadId: "candidate-1",
          agentKind: "codex",
          worktreePath: "/repo/one",
          worktreeBranch: "poracode/one",
          worktreeOwnerToken: "experiment-1:candidate-1",
          worktreeState: "owned",
        },
        {
          threadId: "candidate-2",
          agentKind: "codex",
          worktreePath: "/repo/two",
          worktreeBranch: "poracode/two",
          worktreeOwnerToken: "experiment-1:candidate-2",
          worktreeState: "owned",
        },
      ],
      status: "running",
      createdAt: "2026-07-13T00:00:00.000Z",
      updatedAt: "2026-07-13T00:00:00.000Z",
    };
    useExperimentStore.setState({ experiments: { [experiment.id]: experiment } });
    mocks.bridge.getThreadSnapshots
      .mockReset()
      .mockResolvedValue([snapshot("candidate-1"), snapshot("candidate-2"), snapshot("unrelated")]);
    mocks.bridge.closeThread.mockResolvedValue(undefined);
    mocks.bridge.gitListWorktrees.mockResolvedValue({
      worktrees: [
        { path: "/repo/one", branch: "poracode/one" },
        { path: "/repo/two", branch: "poracode/two" },
      ],
    });
    mocks.bridge.gitGetWorktreeOwner.mockImplementation(async (payload) => ({
      ownerToken:
        (payload as { branch: string }).branch === "poracode/one"
          ? "experiment-1:candidate-1"
          : "experiment-1:candidate-2",
    }));
    mocks.hydrateThreadRuntimeItems.mockResolvedValue(undefined);
  });

  it("flips storeHydrated to true when hydration finishes after mount", async () => {
    vi.mocked(useAppStore.persist.hasHydrated).mockReturnValue(false);
    const finishListeners: Array<() => void> = [];
    vi.mocked(useAppStore.persist.onFinishHydration).mockImplementation((listener) => {
      finishListeners.push(() => {
        (listener as unknown as () => void)();
      });
      return () => undefined;
    });

    const { result } = renderHook(() => useAppHydration());
    expect(result.current.storeHydrated).toBe(false);

    vi.mocked(useAppStore.persist.hasHydrated).mockReturnValue(true);
    act(() => {
      for (const listener of finishListeners) listener();
    });

    await waitFor(() => expect(result.current.storeHydrated).toBe(true));
  });

  it("retains every running candidate even when the board is not the active view", async () => {
    renderHook(() => useAppHydration());

    await waitFor(() => {
      expect(mocks.bridge.closeThread).toHaveBeenCalledWith({ threadId: "unrelated" });
    });
    expect(mocks.bridge.closeThread).not.toHaveBeenCalledWith({ threadId: "candidate-1" });
    expect(mocks.bridge.closeThread).not.toHaveBeenCalledWith({ threadId: "candidate-2" });
    expect(mocks.hydrateThreadRuntimeItems).toHaveBeenCalledWith("candidate-1");
    expect(mocks.hydrateThreadRuntimeItems).toHaveBeenCalledWith("candidate-2");
  });
  it("waits for native window ownership before closing unrelated snapshots on reload", async () => {
    let resolveIds!: (ids: string[]) => void;
    mocks.bridge.getSideChatThreadIds.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveIds = resolve;
      }),
    );
    renderHook(() => useAppHydration());
    await act(async () => {
      await Promise.resolve();
    });
    expect(mocks.bridge.closeThread).not.toHaveBeenCalled();
    await act(async () => {
      resolveIds(["unrelated"]);
    });
    await waitFor(() => expect(mocks.bridge.getThreadSnapshots).toHaveBeenCalled());
    expect(mocks.bridge.closeThread).not.toHaveBeenCalledWith({ threadId: "unrelated" });
  });

  it("shows persisted threads while live runtime snapshots reconcile in the background", async () => {
    let resolveSnapshots!: (snapshots: ThreadRuntimeSnapshot[]) => void;
    mocks.bridge.getThreadSnapshots.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSnapshots = resolve;
      }),
    );

    const { result } = renderHook(() => useAppHydration());

    await waitFor(() => expect(mocks.hydrateThreadRuntimeItems).toHaveBeenCalled());
    await waitFor(() => expect(result.current.initialLoading).toBe(false));
    expect(result.current.runtimeSnapshotsReady).toBe(false);

    resolveSnapshots([snapshot("candidate-1"), snapshot("candidate-2")]);
    await waitFor(() => {
      expect(result.current.runtimeSnapshotsReady).toBe(true);
      expect(useAppStore.getState().threads.find((item) => item.id === "candidate-1")?.status).toBe(
        "working",
      );
    });
  });

  it("prewarms only the compact feature set on a mobile browser surface", async () => {
    mocks.compactClientRuntimeSurface = true;

    renderHook(() => useAppHydration());

    await waitFor(() => {
      expect(mocks.startDeferredFeaturePrewarm).toHaveBeenCalledWith("compact");
    });
  });

  it("recovers candidate worktree paths from their durable branches without blocking the splash", async () => {
    useExperimentStore.setState((state) => ({
      experiments: Object.fromEntries(
        Object.entries(state.experiments).map(([id, experiment]) => [
          id,
          {
            ...experiment,
            candidates: experiment.candidates.map((candidate) => ({
              ...candidate,
              worktreeState: "pending" as const,
            })),
          },
        ]),
      ),
    }));
    const { result } = renderHook(() => useAppHydration());

    await waitFor(() => expect(result.current.initialLoading).toBe(false));
    await waitFor(() => {
      expect(
        useAppStore
          .getState()
          .threads.filter((item) => item.id.startsWith("candidate-"))
          .map((item) => item.worktreePath),
      ).toEqual(["/repo/one", "/repo/two"]);
    });
    expect(
      useExperimentStore
        .getState()
        .experiments["experiment-1"]?.candidates.map((candidate) => candidate.worktreeState),
    ).toEqual(["owned", "owned"]);
  });

  it("clears a stale candidate path when the branch owner does not match", async () => {
    useExperimentStore.setState((state) => ({
      experiments: {
        ...state.experiments,
        "experiment-1": {
          ...state.experiments["experiment-1"]!,
          candidates: state.experiments["experiment-1"]!.candidates.map((candidate, index) =>
            index === 0
              ? { ...candidate, worktreePath: "/repo/stale", worktreeState: "pending" }
              : candidate,
          ),
        },
      },
    }));
    mocks.bridge.gitListWorktrees.mockResolvedValue({
      worktrees: [
        { path: "/repo/reused", branch: "poracode/one" },
        { path: "/repo/two", branch: "poracode/two" },
      ],
    });
    mocks.bridge.gitGetWorktreeOwner.mockImplementation(async (payload) => ({
      ownerToken:
        (payload as { branch: string }).branch === "poracode/one"
          ? "another-experiment"
          : "experiment-1:candidate-2",
    }));

    const { result } = renderHook(() => useAppHydration());

    await waitFor(() => expect(result.current.initialLoading).toBe(false));
    await waitFor(() => {
      expect(
        useExperimentStore.getState().experiments["experiment-1"]?.candidates[0]?.worktreePath,
      ).toBeUndefined();
    });
    expect(
      useAppStore.getState().threads.find((item) => item.id === "candidate-1")?.worktreePath,
    ).toBeUndefined();
  });

  it("shows the UI even if worktree recovery or runtime hydration never resolves", async () => {
    mocks.bridge.gitListWorktrees.mockReturnValue(new Promise(() => undefined));
    mocks.hydrateThreadRuntimeItems.mockReturnValue(new Promise(() => undefined));

    const { result } = renderHook(() => useAppHydration());

    await waitFor(() => expect(result.current.initialLoading).toBe(false));
    expect(mocks.hydrateThreadRuntimeItems).toHaveBeenCalled();
    expect(mocks.bridge.gitListWorktrees).toHaveBeenCalled();
  });

  it("keeps experiment operations blocked while snapshot recovery is pending", async () => {
    mocks.bridge.getThreadSnapshots
      .mockRejectedValueOnce(new Error("snapshot unavailable"))
      .mockReturnValueOnce(new Promise(() => undefined));

    const { result } = renderHook(() => useAppHydration());

    await waitFor(() => expect(result.current.initialLoading).toBe(false));
    expect(
      useAppStore
        .getState()
        .threads.filter((item) => item.id.startsWith("candidate-"))
        .map((item) => item.status),
    ).toEqual(["launching", "launching"]);
    expect(useAppStore.getState().threads.find((item) => item.id === "unrelated")?.status).toBe(
      "inactive",
    );
  });
});

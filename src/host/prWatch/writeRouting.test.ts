import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PrWatch } from "@/shared/contracts";
import type { PrWatchStore } from "./PrWatchService";
import { createRoutedPrWatchStore } from "./writeRouting";

const writer = vi.hoisted(() => {
  const state = { ready: false };
  const executeOp = vi.fn<(op: string, params: Record<string, unknown>) => Promise<unknown>>(
    async () => null,
  );
  return { state, executeOp };
});
vi.mock("@/host/db/asyncWrites", () => ({
  getAsyncDatabaseWrites: () => (writer.state.ready ? writer : null),
}));
const storedSelection = () => null;

const watch: PrWatch = {
  projectId: "project-1",
  prNumber: 42,
  headBranch: "feature/pr-watch",
  watchEnabled: true,
  autoMerge: false,
  agentKind: "codex",
  config: { model: "gpt-5.6" },
  lastCommentCursor: null,
  lastReviewCommentCursor: null,
  lastReviewCursor: null,
  lastCheckKey: null,
  activeThreadId: null,
  lastError: null,
  blockedReason: null,
};

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function memoryStore() {
  const watches = new Map<string, PrWatch>();
  const key = (projectId: string, prNumber: number) => `${projectId}:${prNumber}`;
  const store: PrWatchStore = {
    list: () => [...watches.values()],
    get: (projectId, prNumber) => watches.get(key(projectId, prNumber)) ?? null,
    upsert: vi.fn<PrWatchStore["upsert"]>((entry) => {
      watches.set(key(entry.projectId, entry.prNumber), entry);
    }),
    delete: vi.fn<PrWatchStore["delete"]>((projectId, prNumber) => {
      watches.delete(key(projectId, prNumber));
    }),
    readExecutionSnapshot: () => null,
    admitExecution: () => {},
    patchRuntime: vi.fn<PrWatchStore["patchRuntime"]>(),
  };
  return store;
}

beforeEach(() => {
  writer.state.ready = false;
  writer.executeOp.mockClear();
});

describe("createRoutedPrWatchStore", () => {
  it("routes watch mutations through the writer with exact op params", async () => {
    writer.state.ready = true;
    const base = memoryStore();
    const store = createRoutedPrWatchStore(base, { storedSelection });

    store.upsert(watch);
    store.patchRuntime(watch.projectId, watch.prNumber, {
      lastCheckKey: "key-1",
      activeThreadId: null,
      lastError: "failed",
    });
    store.delete(watch.projectId, watch.prNumber);

    expect(writer.executeOp.mock.calls).toEqual([
      ["upsert_pr_watch_reviewed", { watch, expected: null }],
      [
        "patch_pr_watch_runtime",
        {
          projectId: watch.projectId,
          prNumber: watch.prNumber,
          patch: { lastCheckKey: "key-1", activeThreadId: null, lastError: "failed" },
        },
      ],
      ["delete_pr_watch", { projectId: watch.projectId, prNumber: watch.prNumber }],
    ]);
    expect(base.upsert).not.toHaveBeenCalled();
    expect(base.patchRuntime).not.toHaveBeenCalled();
    expect(base.delete).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(base.upsert).not.toHaveBeenCalled();
  });

  it("refuses offline writes and never switches owners", () => {
    const base = memoryStore();
    const store = createRoutedPrWatchStore(base, { storedSelection });
    expect(() => store.upsert(watch)).toThrow("Native host unavailable");
    writer.state.ready = true;
    expect(() => store.delete(watch.projectId, watch.prNumber)).toThrow("Native host unavailable");
    expect(base.upsert).not.toHaveBeenCalled();
    expect(base.delete).not.toHaveBeenCalled();
    expect(writer.executeOp).not.toHaveBeenCalled();
  });

  it("rejects a failed receipt without direct replay or an optimistic row", async () => {
    writer.state.ready = true;
    const base = memoryStore();
    const store = createRoutedPrWatchStore(base, { storedSelection });
    writer.executeOp.mockRejectedValueOnce(new Error("refused"));
    store.upsert(watch);
    await expect(store.pending?.(watch.projectId, watch.prNumber)).rejects.toThrow("refused");
    expect(base.upsert).not.toHaveBeenCalled();
    expect(store.list()).toEqual([]);
  });

  it("refuses to replace unsupported review scope before dispatch", () => {
    writer.state.ready = true;
    const store = createRoutedPrWatchStore(memoryStore(), {
      storedSelection: () => ({ config: null, reviewScope: "broken" }),
    });
    expect(() => store.upsert(watch)).toThrow(/source.scope/);
    expect(writer.executeOp).not.toHaveBeenCalled();
  });

  it("compares against the previous pending save while the native writer is busy", async () => {
    writer.state.ready = true;
    const store = createRoutedPrWatchStore(memoryStore(), { storedSelection });
    store.upsert(watch);
    const next = { ...watch, headBranch: "two" };
    store.upsert(next);
    expect(writer.executeOp).toHaveBeenLastCalledWith("upsert_pr_watch_reviewed", {
      watch: next,
      expected: { config: JSON.stringify(watch.config), reviewScope: null },
    });
    await store.pending?.(watch.projectId, watch.prNumber);
  });

  it("observes a routed upsert immediately and clears the overlay once the write settles", async () => {
    writer.state.ready = true;
    const base = memoryStore();
    const store = createRoutedPrWatchStore(base, { storedSelection });
    const pendingWrite = Promise.withResolvers<unknown>();
    writer.executeOp.mockImplementationOnce(() => pendingWrite.promise);

    store.upsert(watch);

    expect(store.get(watch.projectId, watch.prNumber)).toEqual(watch);
    expect(store.list()).toEqual([watch]);
    expect(base.get(watch.projectId, watch.prNumber)).toBeNull();

    pendingWrite.resolve(null);
    await vi.waitFor(() => expect(store.get(watch.projectId, watch.prNumber)).toBeNull());
    expect(store.list()).toEqual([]);
  });

  it("observes a routed runtime patch and delete immediately over the stored rows", async () => {
    writer.state.ready = true;
    const base = memoryStore();
    base.upsert(watch);
    const store = createRoutedPrWatchStore(base, { storedSelection });
    const patchWrite = Promise.withResolvers<unknown>();
    writer.executeOp.mockImplementationOnce(() => patchWrite.promise);

    store.patchRuntime(watch.projectId, watch.prNumber, {
      lastCheckKey: "pending-key",
      activeThreadId: "thread-9",
    });

    expect(store.get(watch.projectId, watch.prNumber)).toMatchObject({
      lastCheckKey: "pending-key",
      activeThreadId: "thread-9",
    });
    expect(store.list()).toEqual([
      { ...watch, lastCheckKey: "pending-key", activeThreadId: "thread-9" },
    ]);
    expect(base.get(watch.projectId, watch.prNumber)).toEqual(watch);

    patchWrite.resolve(null);
    await vi.waitFor(() => expect(store.get(watch.projectId, watch.prNumber)).toEqual(watch));

    const deleteWrite = Promise.withResolvers<unknown>();
    writer.executeOp.mockImplementationOnce(() => deleteWrite.promise);
    store.delete(watch.projectId, watch.prNumber);

    expect(store.get(watch.projectId, watch.prNumber)).toBeNull();
    expect(store.list()).toEqual([]);
    expect(base.get(watch.projectId, watch.prNumber)).toEqual(watch);

    deleteWrite.resolve(null);
    await vi.waitFor(() => expect(store.get(watch.projectId, watch.prNumber)).toEqual(watch));
  });

  it("keeps a newer pending write when an older routed write settles", async () => {
    writer.state.ready = true;
    const base = memoryStore();
    base.upsert(watch);
    const store = createRoutedPrWatchStore(base, { storedSelection });
    const firstWrite = Promise.withResolvers<unknown>();
    const secondWrite = Promise.withResolvers<unknown>();
    writer.executeOp
      .mockImplementationOnce(() => firstWrite.promise)
      .mockImplementationOnce(() => secondWrite.promise);

    store.upsert({ ...watch, headBranch: "feature/updated" });
    store.delete(watch.projectId, watch.prNumber);
    expect(store.get(watch.projectId, watch.prNumber)).toBeNull();

    firstWrite.resolve(null);
    await flush();
    // The newer delete still owns the overlay after the older upsert settles.
    expect(store.get(watch.projectId, watch.prNumber)).toBeNull();

    secondWrite.resolve(null);
    await vi.waitFor(() => expect(store.get(watch.projectId, watch.prNumber)).toEqual(watch));
  });

  it("keeps execution admission reads direct", () => {
    writer.state.ready = true;
    const base = memoryStore();
    const readExecutionSnapshot = vi.spyOn(base, "readExecutionSnapshot");
    const admitExecution = vi.spyOn(base, "admitExecution");
    const store = createRoutedPrWatchStore(base, { storedSelection });
    const captured = {
      projectId: watch.projectId,
      prNumber: watch.prNumber,
      headBranch: watch.headBranch,
      watchEnabled: watch.watchEnabled,
      autoMerge: watch.autoMerge,
      agentKind: "codex",
      config: { model: "gpt-5.6" },
    };

    store.readExecutionSnapshot(watch.projectId, watch.prNumber);
    store.admitExecution(captured);

    expect(readExecutionSnapshot).toHaveBeenCalledWith(watch.projectId, watch.prNumber);
    expect(admitExecution).toHaveBeenCalledWith(captured);
    expect(writer.executeOp).not.toHaveBeenCalled();
  });
});

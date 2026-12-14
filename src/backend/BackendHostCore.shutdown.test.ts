import { OfflineBackendHostCore } from "./BackendHostCore.testFixtures";
import { beforeEach, expect, it, vi } from "vitest";
import type { SupervisorEvent } from "@/shared/ipc";

const state = vi.hoisted(() => ({
  closed: false,
  close: vi.fn<() => void>(),
  dispose: vi.fn<() => Promise<void>>(),
  options: null as { onEvent(event: SupervisorEvent): void } | null,
}));
vi.mock("@/backend/executionCustody/ExecutionCustodyJournal.testFixtures", () => ({
  ExecutionCustodyJournal: { open: () => ({ close: () => undefined }) },
}));
// This fixture mocks the application DB. Admission is an explicit unit dependency;
// real SQLite/Core qualification lives in BackendHostCore.settingsAdmission.test.ts.
vi.mock("@/host/db/preparedDatabaseWriteAdmission", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/host/db/preparedDatabaseWriteAdmission")>()),
  capturePreparedDatabaseWriteAdmission: () => () => {},
}));

vi.mock("@/host/db/projectWrites.testFixtures", () => ({
  dbUpsertProject: vi.fn<() => void>(),
}));
vi.mock("@/host/db/projectsThreads.testFixtures", () => ({
  dbGetProjects: vi.fn<() => []>(() => []),
}));
vi.mock("./delegatedAgentBootSettle.testFixtures", () => ({
  settleOrphanedDelegatedAgentRuns: vi.fn<
    () => { threads: number; items: number; settledBatches: [] }
  >(() => ({ threads: 0, items: 0, settledBatches: [] })),
  settleDeferredDelegatedAgentRuns: vi.fn<
    () => Promise<{ settledBatches: []; deferredBatches: [] }>
  >(async () => ({ settledBatches: [], deferredBatches: [] })),
}));
vi.mock("@/host/db/connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/host/db/connection")>()),
  initDatabase: () => {
    state.closed = false;
  },
}));
vi.mock("@/host/db", () => ({
  closeDatabase: () => {
    state.closed = true;
    state.close();
  },
  attachRuntimePersistenceDurableGapFromCurrentConnection: vi.fn<() => void>(),
  armRuntimeThreadForLaunch: vi.fn<(threadId: string) => void>(),
  getRuntimeThreadGapDescriptor: vi.fn<() => null>(() => null),
  acknowledgeRuntimeThreadGap: vi.fn<() => Promise<never>>(),
  addRuntimePersistenceHealthListener: vi.fn<() => () => void>(() => () => undefined),
  getRuntimePersistenceShutdownReport: vi.fn<() => null>(() => null),
  setRuntimePersistenceInFlightWindowBytes: vi.fn<(bytes: number | null) => void>(),
  dbAppendThreadTerminalOutput: vi.fn<() => void>(),
  dbMarkThreadTerminalGeneration: vi.fn<() => void>(),
  dbClearThreadTerminalScrollback: vi.fn<() => void>(),
  dbGetProjects: vi.fn<() => { id: string }[]>(() => []),
  dbGetThread: vi.fn<() => null>(() => null),
}));
vi.mock("@/host/remote/server/runtimePersistence", () => ({
  persistSupervisorEvent: (event: SupervisorEvent) => {
    if (state.closed) throw new Error("write after database close");
    return { kind: "publish", event };
  },
}));
vi.mock("@/host/supervisor/SupervisorClient", () => ({
  SupervisorClient: class {
    dispose = state.dispose;
    constructor(options: typeof state.options) {
      state.options = options;
    }
  },
}));

beforeEach(() => {
  state.closed = false;
  state.options = null;
  state.close.mockReset();
  state.dispose.mockReset();
});

it("keeps the database open for final supervisor events until joined disposal finishes", async () => {
  let finish!: () => void;
  state.dispose.mockReturnValue(
    new Promise<void>((resolve) => {
      finish = resolve;
    }),
  );
  const onEvent = vi.fn<(event: SupervisorEvent) => void>();
  const host = new OfflineBackendHostCore({
    baseDir: "/fixture",
    dbPath: "/fixture/state.sqlite",
    supervisor: {
      appVersion: "test",
      isDev: false,
      supervisorPath: "/fixture/supervisor.cjs",
      wslHelpersDir: "/fixture/wsl",
      secretStorageKey: "fixture",
    },
    onEvent,
    onReset: vi.fn<() => void>(),
  });
  const disposing = host.dispose();
  expect(host.dispose()).toBe(disposing);
  expect(state.closed).toBe(false);
  expect(() => host.closeDatabase()).toThrow("before supervisor work has joined");
  const finalEvent: SupervisorEvent = { type: "git-changed", projectId: "fixture" };
  state.options?.onEvent(finalEvent);
  expect(onEvent).toHaveBeenCalledExactlyOnceWith(finalEvent);
  finish();
  await disposing;
  expect(state.close).toHaveBeenCalledOnce();
});

it("does not close the database when child termination cannot be confirmed", async () => {
  state.dispose.mockRejectedValue(new Error("supervisor still alive"));
  const host = new OfflineBackendHostCore({
    baseDir: "/fixture",
    dbPath: "/fixture/state.sqlite",
    supervisor: {
      appVersion: "test",
      isDev: false,
      supervisorPath: "/fixture/supervisor.cjs",
      wslHelpersDir: "/fixture/wsl",
      secretStorageKey: "fixture",
    },
    onEvent: vi.fn<(event: SupervisorEvent) => void>(),
    onReset: vi.fn<() => void>(),
  });
  await expect(host.dispose()).rejects.toThrow("supervisor still alive");
  expect(() => host.closeDatabase()).toThrow("before supervisor work has joined");
  expect(state.close).not.toHaveBeenCalled();
});

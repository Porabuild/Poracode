import { encodePortableCrossHostThreadReference } from "@/shared/contracts/appCrossHostThreadRead";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSharedSettingsFile, writeSharedSettingsFile } from "@/host/sharedSettingsFile";
import { RoutingOverridePersistence } from "@/supervisor/crossagentMcp/RoutingOverridePersistence";
import type { ConfirmCrossagentRoutingOverridePayload } from "@/shared/ipc/procedures/mcp";
import { defaultSharedSettings } from "@/shared/settings";
import { attachErrorDetails } from "@/shared/messages";
import { getMemoryModelCaller } from "@/host/memory/runtime";
import { defaultMemorySettings } from "@/shared/memory";
import type { SettingsMutationResult } from "@/shared/settingsTransactions";
import type { RemoteForgeActivityEvent } from "@/shared/remote/protocol/forgeActivity";
import { BackendDurableServices } from "./BackendDurableServices";
import {
  dbActivateCrossHostThreadReads,
  dbDiscardPendingCrossHostThreadReads,
  dbGrantCrossHostThreadReads,
  dbHasCrossHostThreadReadGrant,
  dbHasPendingCrossHostThreadReadGrant,
} from "@/host/db/crossHostThreadGrants";
import type { BackendDurableServicesOptions } from "./BackendDurableServices";
import {
  dbArchiveDoneThreads,
  dbDeleteThread,
  dbGetProject,
  dbGetScheduleRun,
  dbGetThread,
  dbIsThreadPurgeEligible,
  dbPatchScheduleRuntime,
  dbReconcileProjectWorktrees,
  dbSelectPurgeCandidateThreadIds,
  dbUpdateScheduleRun,
  dbUpsertThread,
} from "@/host/db";
import { SupervisorClient, SupervisorUnavailableError } from "@/host/supervisor/SupervisorClient";
import type { GitStateServiceOptions } from "@/host/gitState";
import type { GitStateServiceHooks } from "@/host/gitState/GitStateService";
import { gitProjectKey } from "@/shared/gitState";
import {
  agentStatusesResponseSchema,
  type PrWatch,
  type Project,
  type ScheduledTask,
  type ScheduledTaskRun,
  type Thread,
} from "@/shared/contracts";

const mocks = vi.hoisted(() => ({
  ingressInstances: [] as Array<{
    info: { url: string; token: string } | null;
    start: ReturnType<typeof vi.fn<() => Promise<{ url: string; token: string }>>>;
  }>,
  runScheduleTask: null as ((task: ScheduledTask) => Promise<string>) | null,
  scheduleServiceOptions: null as {
    runTask(task: ScheduledTask): Promise<string>;
    onRetryingRun?(runId: string): void;
    onRetryWaitFinished?(runId: string, continuing: boolean): void;
  } | null,
  threadsDeletedListeners: [] as Array<(threadIds: readonly string[]) => void>,
  liveThreadIds: [] as string[],
  retireWatchThread: null as ((watch: PrWatch, threadId: string) => Promise<boolean>) | null,
  gitStateOptions: null as (GitStateServiceOptions & GitStateServiceHooks) | null,
  refreshAfterTurn: null as unknown as ReturnType<
    typeof vi.fn<(target: { projectId: string; worktreePath?: string }) => Promise<void>>
  >,
}));
mocks.refreshAfterTurn = vi.fn<
  (target: { projectId: string; worktreePath?: string }) => Promise<void>
>(async () => {});

const scheduleWriter = vi.hoisted(() => {
  const state = { ready: false };
  const executeOp = vi.fn<(op: string, params: Record<string, unknown>) => Promise<unknown>>(
    async () => null,
  );
  return { state, executeOp };
});

vi.mock("@/host/db/asyncWrites", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/host/db/asyncWrites")>();
  return {
    ...actual,
    isAsyncDatabaseWritesReady: () => scheduleWriter.state.ready,
    tryExecuteAsyncDatabaseOp: async (op: string, params: Record<string, unknown>) =>
      scheduleWriter.state.ready
        ? { routed: true as const, result: await scheduleWriter.executeOp(op, params) }
        : { routed: false as const },
  };
});

afterEach(() => {
  scheduleWriter.state.ready = false;
});

// Real SupervisorClient restarts run against fake children (see the project
// watch re-apply tests); nothing else in this file forks.
const forkMock = vi.hoisted(() => vi.fn<(...args: unknown[]) => unknown>());
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  fork: forkMock,
}));
vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  setPriority: vi.fn<(pid: number, priority: number) => void>(),
}));
vi.mock("@/shared/processTree", () => ({ terminateChildProcessTree: vi.fn<() => void>() }));
vi.mock("@/host/db/crossHostThreadGrants", () => ({
  dbActivateCrossHostThreadReads:
    vi.fn<typeof import("@/host/db/crossHostThreadGrants").dbActivateCrossHostThreadReads>(),
  dbDiscardPendingCrossHostThreadReads:
    vi.fn<typeof import("@/host/db/crossHostThreadGrants").dbDiscardPendingCrossHostThreadReads>(),
  dbGrantCrossHostThreadReads:
    vi.fn<typeof import("@/host/db/crossHostThreadGrants").dbGrantCrossHostThreadReads>(),
  dbHasCrossHostThreadReadGrant:
    vi.fn<typeof import("@/host/db/crossHostThreadGrants").dbHasCrossHostThreadReadGrant>(),
  dbHasPendingCrossHostThreadReadGrant:
    vi.fn<typeof import("@/host/db/crossHostThreadGrants").dbHasPendingCrossHostThreadReadGrant>(),
  dbRevokeCrossHostThreadReads:
    vi.fn<typeof import("@/host/db/crossHostThreadGrants").dbRevokeCrossHostThreadReads>(),
}));

vi.mock("@/host/db", () => ({
  dbAdmitScheduleExecution: vi.fn<(task: ScheduledTask) => void>(),
  dbArchiveDoneThreads: vi.fn<() => string[]>(() => []),
  dbCompareAndSetProjectNotes: vi.fn<typeof import("@/host/db").dbCompareAndSetProjectNotes>(),
  dbDeleteThread: vi.fn<(threadId: string) => void>(),
  dbGetProject: vi.fn<(id: string) => Project | null>((id) =>
    id === "fixture-home"
      ? {
          id: "fixture-home",
          name: "Fixture",
          location: { kind: "posix", path: "/synthetic" },
          createdAt: "2026-01-01T00:00:00.000Z",
        }
      : null,
  ),
  dbGetProjectNotes: vi.fn<() => undefined>(),
  dbGetProjects: vi.fn<() => never[]>(() => []),
  dbGetState: vi.fn<() => string | null>(() => null),
  dbGetThread: vi.fn<() => Thread | null>(() => null),
  dbGetScheduleRun: vi.fn<() => ScheduledTaskRun | null>(() => null),
  dbGetThreadRuntimeItemCursor: vi.fn<() => Promise<number>>(async () => -1),
  dbGetThreadRuntimeItemsAfter: vi.fn<() => Promise<never[]>>(async () => []),
  dbPatchScheduleRuntime: vi.fn<() => void>(),
  dbGetThreads: vi.fn<() => never[]>(() => []),
  dbInsertScheduleRun: vi.fn<() => undefined>(),
  dbInterruptScheduleRuns: vi.fn<() => undefined>(),
  dbIsThreadPurgeEligible: vi.fn<() => boolean>(() => false),
  dbListThreadIds: vi.fn<() => string[]>(() => mocks.liveThreadIds),
  dbReconcileProjectWorktrees: vi.fn<() => string[]>(() => []),
  dbBeginWorktreeObservation: vi.fn<() => object>(() => ({})),
  dbSelectPurgeCandidateThreadIds: vi.fn<() => string[]>(() => []),
  dbSetThreadsDone: vi.fn<() => number>(() => 0),
  dbUpdateScheduleRun: vi.fn<() => undefined>(),
  dbUpsertThread: vi.fn<() => undefined>(),
  onThreadsDeleted: vi.fn<(listener: (threadIds: readonly string[]) => void) => () => void>(
    (listener) => {
      mocks.threadsDeletedListeners.push(listener);
      return () => {
        const index = mocks.threadsDeletedListeners.indexOf(listener);
        if (index >= 0) mocks.threadsDeletedListeners.splice(index, 1);
      };
    },
  ),
}));

vi.mock("@/host/app-controls", () => ({
  AppControlsMcpIngress: class {
    info: { url: string; token: string } | null = null;
    start = vi.fn<() => Promise<{ url: string; token: string }>>(() =>
      Promise.resolve({ url: "http://127.0.0.1:0/mcp", token: "token" }).then((info) => {
        // Mirrors the real ingress: the MCP endpoint only exists once the
        // start settles, so the supervisor env appears no earlier.
        this.info = info;
        return info;
      }),
    );
    constructor() {
      mocks.ingressInstances.push(this as never);
    }
    getInfo = () => this.info;
    observeSupervisorEvent = () => {};
    dispose = () => {};
  },
  buildSharedAppControlsIngressDeps: () => ({
    createThread: vi.fn<() => Promise<null>>(async () => null),
  }),
  createAppControlsSupervisorCaller: (call: unknown) => call,
}));

vi.mock("@/host/gitState", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/host/gitState")>();
  return {
    // The real lease registry and git-summary projection controller.
    ProjectWatchLeases: actual.ProjectWatchLeases,
    HostGitSummariesController: actual.HostGitSummariesController,
    createGitStateExecutor: () => ({}),
    GitStateService: class {
      constructor(options: GitStateServiceOptions & GitStateServiceHooks) {
        mocks.gitStateOptions = options;
      }
      start = () => {};
      dispose = () => {};
      observeSupervisorEvent = () => {};
      applyObservedPullRequest = () => {};
      refreshTarget = async () => {};
      refreshProjectPullRequests = async () => {};
      refreshAfterTurn = (target: { projectId: string; worktreePath?: string }) =>
        mocks.refreshAfterTurn(target);
      getSnapshot = () => ({
        revision: 0,
        projects: {},
        targets: {},
        pullRequests: {},
        pullRequestKeyByBranch: {},
      });
    },
  };
});

vi.mock("@/host/prWatch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/host/prWatch")>();
  return {
    PrMergeLifecycleService: actual.PrMergeLifecycleService,
    buildPrWatchExecutionDeps: () => ({}),
    createDevicePrWatchService: (options: {
      retireObsoleteLaunchThread(watch: PrWatch, threadId: string): Promise<boolean>;
    }) => {
      mocks.retireWatchThread = options.retireObsoleteLaunchThread;
      return {
        start: () => {},
        dispose: () => {},
        observeSupervisorEvent: () => {},
      };
    },
  };
});

vi.mock("@/host/schedules", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/host/schedules")>();
  return {
    ScheduleRunCoordinator: actual.ScheduleRunCoordinator,
    createDeviceScheduleService: (options: {
      runTask(task: ScheduledTask): Promise<string>;
      onRetryingRun?(runId: string): void;
      onRetryWaitFinished?(runId: string, continuing: boolean): void;
    }) => {
      mocks.runScheduleTask = options.runTask;
      mocks.scheduleServiceOptions = options;
      return { start: () => {}, dispose: () => {} };
    },
    ensureHomeProjectRow: () => ({
      id: "fixture-home",
      name: "Fixture",
      location: { kind: "posix", path: "/synthetic" },
      createdAt: "2026-01-01T00:00:00.000Z",
    }),
  };
});

const committedEdit: SettingsMutationResult = {
  status: "committed",
  authorityId: "fixture-authority",
  sequence: 0,
  changes: [],
  revisions: {},
};

function fileBackedEditSettingsField(
  settingsPath: string,
): BackendDurableServicesOptions["editSettingsField"] {
  return async (field, compute) => {
    const current = readSharedSettingsFile(settingsPath);
    const value = compute(current);
    writeSharedSettingsFile(settingsPath, { ...current, [field]: value } as never);
    return committedEdit;
  };
}

function createDurable(
  overrides: Partial<BackendDurableServicesOptions> = {},
): BackendDurableServices {
  return new BackendDurableServices({
    appVersion: "test",
    hostId: "device-1",
    supervisor: {
      call: vi.fn<(name: string, payload: unknown) => Promise<null>>(async () => null),
    },
    getSharedSettings: () => ({}),
    editPreferences: async () => committedEdit,
    assertCanPersistSecrets: () => undefined,
    editSettingsField: async () => committedEdit,
    sendThreadCommand: () => true,
    publishProjectsChanged: () => {},
    hasRendererWindow: true,
    openThreadInUi: () => true,
    notifyUser: vi.fn<() => Promise<{ delivered: true }>>(async () => ({ delivered: true })),
    checkForUpdate: vi.fn<() => Promise<{ supported: true }>>(async () => ({ supported: true })),
    onGitPatch: () => {},
    ...overrides,
  } as unknown as BackendDurableServicesOptions);
}

it.each([true, false])(
  "publishes corrected worktree links to clients with hasRendererWindow=%s",
  async (hasRendererWindow) => {
    const publishThreadsChanged = vi.fn<(ids: readonly string[]) => void>();
    const onGitPatch = vi.fn<BackendDurableServicesOptions["onGitPatch"]>();
    const durable = createDurable({ hasRendererWindow, publishThreadsChanged, onGitPatch });
    const ref = { hostId: "device-1", projectId: "fixture-home" };
    const worktrees = [
      { path: "/repo/renamed-wt", branch: "renamed-branch", commit: "abc123", isMain: false },
    ];
    const patch = {
      revision: 1,
      projects: {
        [gitProjectKey(ref)]: { ref, worktrees, refreshedAt: "2026-11-10T00:00:00.000Z" },
      },
    };
    vi.mocked(dbReconcileProjectWorktrees).mockReturnValueOnce(["thread-1", "archived-sibling"]);
    try {
      const observe = mocks.gitStateOptions?.beginWorktreeObservation?.(ref.projectId);
      expect(observe?.(worktrees)).toBe(true);
      mocks.gitStateOptions?.onPatch?.(patch);
      expect(dbReconcileProjectWorktrees).toHaveBeenCalledWith(
        ref.projectId,
        worktrees,
        expect.any(Object),
      );
      expect(publishThreadsChanged).toHaveBeenCalledExactlyOnceWith([
        "thread-1",
        "archived-sibling",
      ]);
      expect(onGitPatch).toHaveBeenCalledExactlyOnceWith(patch);

      publishThreadsChanged.mockClear();
      observe?.(worktrees);
      mocks.gitStateOptions?.onPatch?.({ ...patch, revision: 2 });
      expect(publishThreadsChanged).not.toHaveBeenCalled();
    } finally {
      await durable.dispose();
    }
  },
);

describe("headless routing durability", () => {
  it("persists a delivered prompt grant before confirming it to the supervisor", async () => {
    const confirm = vi.fn<(requestId: string, ok: boolean) => Promise<void>>(async () => {
      expect(dbGrantCrossHostThreadReads).toHaveBeenCalledWith(
        "receiver",
        [foreignThreadReference()],
        "item-1",
        "grant-1",
      );
    });
    const durable = createDurable({
      supervisor: {
        confirmCrossHostThreadGrants: confirm,
      } as unknown as BackendDurableServicesOptions["supervisor"],
    });
    try {
      expect(
        durable.observeSupervisorEvent({
          type: "cross-host-thread-grants-requested",
          requestId: "request-1",
          threadId: "receiver",
          sourceItemId: "item-1",
          grantId: "grant-1",
          references: [foreignThreadReference()],
        }),
      ).toBe(true);
      expect(confirm).toHaveBeenCalledExactlyOnceWith("request-1", true);
    } finally {
      await durable.dispose();
    }
  });

  it("discards pending attempts on owner reset and ignores their late activation", async () => {
    const confirm = vi.fn<(requestId: string, ok: boolean) => Promise<void>>(async () => {});
    vi.mocked(dbDiscardPendingCrossHostThreadReads).mockClear();
    const durable = createDurable({
      supervisor: {
        confirmCrossHostThreadGrants: confirm,
      } as unknown as BackendDurableServicesOptions["supervisor"],
    });
    try {
      expect(dbDiscardPendingCrossHostThreadReads).toHaveBeenCalledOnce();
      vi.mocked(dbActivateCrossHostThreadReads).mockClear();
      vi.mocked(dbDiscardPendingCrossHostThreadReads).mockClear();
      durable.observeSupervisorEvent({
        type: "cross-host-thread-grants-requested",
        requestId: "request",
        threadId: "receiver",
        sourceItemId: "item",
        grantId: "attempt",
        references: [foreignThreadReference()],
      });
      durable.handleSupervisorReset();
      expect(dbDiscardPendingCrossHostThreadReads).toHaveBeenCalledOnce();
      durable.observeSupervisorEvent({
        type: "cross-host-thread-grants-activated",
        threadId: "receiver",
        grantId: "attempt",
      });
      expect(dbActivateCrossHostThreadReads).not.toHaveBeenCalled();
    } finally {
      await durable.dispose();
    }
  });

  it("activates only a staged attempt and drops pending attempts when its session exits", async () => {
    const confirm = vi.fn<(requestId: string, ok: boolean) => Promise<void>>(async () => {});
    const durable = createDurable({
      supervisor: {
        confirmCrossHostThreadGrants: confirm,
      } as unknown as BackendDurableServicesOptions["supervisor"],
    });
    try {
      vi.mocked(dbActivateCrossHostThreadReads).mockClear();
      vi.mocked(dbDiscardPendingCrossHostThreadReads).mockClear();
      const request = {
        type: "cross-host-thread-grants-requested" as const,
        requestId: "request",
        threadId: "receiver",
        sourceItemId: "item",
        grantId: "attempt",
        references: [foreignThreadReference()],
      };
      durable.observeSupervisorEvent(request);
      durable.observeSupervisorEvent({
        type: "cross-host-thread-grants-activated",
        threadId: "receiver",
        grantId: "attempt",
      });
      expect(dbActivateCrossHostThreadReads).toHaveBeenCalledExactlyOnceWith("receiver", "attempt");
      durable.observeSupervisorEvent({ ...request, grantId: "pending" });
      expect(
        durable.observeSupervisorEvent({
          type: "cross-host-thread-grants-retired",
          threadId: "receiver",
        }),
      ).toBe(true);
      durable.observeSupervisorEvent({
        type: "cross-host-thread-grants-activated",
        threadId: "receiver",
        grantId: "pending",
      });
      expect(dbActivateCrossHostThreadReads).toHaveBeenCalledOnce();
      expect(dbDiscardPendingCrossHostThreadReads).toHaveBeenCalledWith("receiver");
    } finally {
      await durable.dispose();
    }
  });

  it("wakes a waiting read only after its staged grant becomes active", async () => {
    const confirm = vi.fn<(requestId: string, ok: boolean) => Promise<void>>(async () => {});
    const durable = createDurable({
      supervisor: {
        confirmCrossHostThreadGrants: confirm,
      } as unknown as BackendDurableServicesOptions["supervisor"],
    });
    const active = vi.mocked(dbHasCrossHostThreadReadGrant);
    const pending = vi.mocked(dbHasPendingCrossHostThreadReadGrant);
    try {
      active.mockReturnValue(false);
      pending.mockReturnValue(true);
      durable.observeSupervisorEvent({
        type: "cross-host-thread-grants-requested",
        requestId: "request",
        threadId: "receiver",
        sourceItemId: "item",
        grantId: "attempt",
        references: [foreignThreadReference()],
      });
      const read = (
        durable as unknown as {
          waitForCrossHostThreadReadGrant(caller: string, reference: string): Promise<boolean>;
        }
      ).waitForCrossHostThreadReadGrant("receiver", foreignThreadReference());
      active.mockReturnValue(true);
      durable.observeSupervisorEvent({
        type: "cross-host-thread-grants-activated",
        threadId: "receiver",
        grantId: "attempt",
      });
      await expect(read).resolves.toBe(true);
    } finally {
      active.mockReset();
      pending.mockReset();
      await durable.dispose();
    }
  });

  it("still confirms a persistence failure if diagnostic reporting itself throws", async () => {
    const error = new Error("Fixture persistence failed");
    const confirm = vi.fn<() => Promise<null>>(async () => null);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const durable = createDurable({
      getSharedSettings: () => defaultSharedSettings,
      editSettingsField: () => Promise.reject(error),
      supervisor: { call: confirm } as unknown as BackendDurableServicesOptions["supervisor"],
      reportError: () => {
        throw new Error("Fixture diagnostics failed");
      },
    });
    try {
      expect(() =>
        durable.observeSupervisorEvent({
          type: "crossagent-routing-override-changed",
          requestId: "fixture-failure",
          change: { action: "remove", tags: ["review"] },
        }),
      ).not.toThrow();
      // The edit commits on the authority queue, so the acknowledgement
      // follows its settlement asynchronously.
      await vi.waitFor(() =>
        expect(confirm).toHaveBeenCalledExactlyOnceWith("confirmCrossagentRoutingOverride", {
          requestId: "fixture-failure",
          ok: false,
          error: error.message,
        }),
      );
    } finally {
      try {
        await durable.dispose();
      } finally {
        warning.mockRestore();
      }
    }
  });

  it("acknowledges a failed write as failure instead of hanging or reporting success", async () => {
    const reportError = vi.fn<(error: unknown) => void>();
    let durable!: BackendDurableServices;
    const persistence = new RoutingOverridePersistence({
      emit: (event) => durable.observeSupervisorEvent(event),
      invalidateSettings: () => {},
      timeoutMs: 25,
    });
    const confirm = vi.fn<(name: string, payload: unknown) => Promise<null>>(
      async (_name, payload) => {
        persistence.confirm(payload as ConfirmCrossagentRoutingOverridePayload);
        return null;
      },
    );
    const error = new Error("Fixture disk is read-only");
    durable = createDurable({
      hasRendererWindow: false,
      supervisor: { call: confirm } as unknown as BackendDurableServicesOptions["supervisor"],
      getSharedSettings: () => defaultSharedSettings,
      editSettingsField: () => Promise.reject(error),
      reportError,
    });
    try {
      await expect(persistence.persist({ action: "remove", tags: ["review"] })).rejects.toThrow(
        error.message,
      );
      expect(confirm).toHaveBeenCalledExactlyOnceWith("confirmCrossagentRoutingOverride", {
        requestId: expect.any(String),
        ok: false,
        error: error.message,
      });
      expect(reportError).toHaveBeenCalledExactlyOnceWith(error);
    } finally {
      persistence.dispose();
      await durable.dispose();
    }
  });

  it("reports a rejected acknowledgement without leaking an unhandled rejection", async () => {
    const error = new Error("Fixture supervisor stopped");
    const reportError = vi.fn<(error: unknown) => void>();
    const durable = createDurable({
      getSharedSettings: () => defaultSharedSettings,
      supervisor: {
        call: vi.fn<() => Promise<never>>(async () => {
          throw error;
        }),
      } as unknown as BackendDurableServicesOptions["supervisor"],
      reportError,
    });
    try {
      expect(
        durable.observeSupervisorEvent({
          type: "crossagent-routing-override-changed",
          requestId: "fixture-request",
          change: { action: "remove", tags: ["review"] },
        }),
      ).toBe(true);
      await vi.waitFor(() => expect(reportError).toHaveBeenCalledExactlyOnceWith(error));
    } finally {
      await durable.dispose();
    }
  });

  it("persists and acknowledges set/remove without an Electron observer", async () => {
    const root = mkdtempSync(join(tmpdir(), "routing-owner-"));
    const settingsPath = join(root, "settings.json");
    let durable!: BackendDurableServices;
    const persistence = new RoutingOverridePersistence({
      emit: (event) => durable.observeSupervisorEvent(event),
      invalidateSettings: () => {},
      timeoutMs: 25,
    });
    const confirm = vi.fn<(name: string, payload: unknown) => Promise<null>>(
      async (name, payload) => {
        expect(name).toBe("confirmCrossagentRoutingOverride");
        // The acknowledgement must arrive after the real atomic file write.
        expect(readSharedSettingsFile(settingsPath).crossagentRoutingOverrides).toEqual(expected);
        persistence.confirm(payload as ConfirmCrossagentRoutingOverridePayload);
        return null;
      },
    );
    const override = {
      tags: ["review"],
      agentKind: "fixture-agent",
      modelId: "small",
      updatedAt: 1,
    };
    let expected = [override];
    durable = createDurable({
      hasRendererWindow: false,
      supervisor: { call: confirm } as unknown as BackendDurableServicesOptions["supervisor"],
      getSharedSettings: () => readSharedSettingsFile(settingsPath),
      editSettingsField: fileBackedEditSettingsField(settingsPath),
    });
    try {
      await expect(persistence.persist({ action: "set", override })).resolves.toBeUndefined();
      expect(readSharedSettingsFile(settingsPath).crossagentRoutingOverrides).toEqual([override]);
      expected = [];
      await expect(
        persistence.persist({ action: "remove", tags: ["review"] }),
      ).resolves.toBeUndefined();
      expect(confirm).toHaveBeenCalledTimes(2);
    } finally {
      persistence.dispose();
      await durable.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("BackendDurableServices host-local invalidation", () => {
  it("publishes the scheduled run's thread id and created home project through the narrow callbacks", async () => {
    const publishThreadsChanged = vi.fn<(threadIds: readonly string[]) => void>();
    const publishProjectsChanged = vi.fn<() => void>();
    const call = vi.fn<(name: string, payload: unknown) => Promise<unknown>>(async (name) =>
      name === "getAgentStatuses"
        ? agentStatusesResponseSchema.parse({ fromCache: true, windows: [], wsl: [] })
        : null,
    );
    const durable = createDurable({
      supervisor: { call } as unknown as BackendDurableServicesOptions["supervisor"],
      getSharedSettings: () => defaultSharedSettings,
      publishThreadsChanged,
      publishProjectsChanged,
    });
    const task: ScheduledTask = {
      id: "fixture-schedule",
      name: "Fixture",
      prompt: "Synthetic task",
      agentKind: "fixture-agent",
      config: { model: "fixture-model" },
      recurrence: { kind: "hourly", minute: 0 },
      enabled: true,
      nextRunAt: null,
      lastRunAt: null,
      lastCompletedAt: null,
      lastStatus: "never",
      lastResult: null,
      lastError: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    try {
      const completion = mocks.runScheduleTask!(task);
      void completion.catch(() => undefined);
      await vi.waitFor(() => expect(dbUpsertThread).toHaveBeenCalledOnce());
      const created = vi.mocked(dbUpsertThread).mock.calls[0]![0] as Thread;
      expect(publishThreadsChanged).toHaveBeenCalledExactlyOnceWith([created.id]);
      // The Home row did not exist, so its creation is published too.
      expect(publishProjectsChanged).toHaveBeenCalledTimes(1);

      durable.observeSupervisorEvent({
        type: "thread-state",
        threadId: created.id,
        status: "working",
        attention: "none",
        canResumeWithConfig: false,
      });
      durable.observeSupervisorEvent({
        type: "thread-state",
        threadId: created.id,
        status: "idle",
        attention: "none",
        canResumeWithConfig: false,
      });
      await expect(completion).resolves.toMatchObject({ status: "succeeded", summary: null });
    } finally {
      await durable.dispose();
    }
  });
});

describe("BackendDurableServices schedule ledger routing", () => {
  const task: ScheduledTask = {
    id: "fixture-schedule",
    name: "Fixture",
    prompt: "Synthetic task",
    agentKind: "fixture-agent",
    config: { model: "fixture-model" },
    recurrence: { kind: "hourly", minute: 0 },
    enabled: true,
    nextRunAt: null,
    lastRunAt: null,
    lastCompletedAt: null,
    lastStatus: "never",
    lastResult: null,
    lastError: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const run: ScheduledTaskRun = {
    id: "fixture-run",
    scheduleId: task.id,
    threadId: "fixture-thread",
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:01:00.000Z",
    status: "failed",
    summary: null,
    error: "fixture failure",
    result: {
      outcome: "findings",
      summary: "Fixture result",
      severity: "warning",
      unread: true,
      archivedAt: null,
      changedFiles: [],
      stopReason: null,
    },
  };

  it("routes run-status patches through the writer instead of Node SQLite", async () => {
    scheduleWriter.state.ready = true;
    const call = vi.fn<(name: string, payload: unknown) => Promise<unknown>>(async (name) =>
      name === "getAgentStatuses"
        ? agentStatusesResponseSchema.parse({ fromCache: true, windows: [], wsl: [] })
        : null,
    );
    const durable = createDurable({
      supervisor: { call } as unknown as BackendDurableServicesOptions["supervisor"],
      getSharedSettings: () => defaultSharedSettings,
    });
    try {
      const completion = mocks.runScheduleTask!(task);
      void completion.catch(() => undefined);
      await vi.waitFor(() => expect(dbUpsertThread).toHaveBeenCalledOnce());
      const threadId = (vi.mocked(dbUpsertThread).mock.calls[0]![0] as Thread).id;

      durable.observeSupervisorEvent({
        type: "thread-state",
        threadId,
        status: "needs_approval",
        attention: "none",
        canResumeWithConfig: false,
      });

      await vi.waitFor(() =>
        expect(scheduleWriter.executeOp).toHaveBeenCalledWith("patch_schedule_runtime", {
          id: task.id,
          patch: {
            lastStatus: "waiting-for-approval",
            lastError: expect.any(String),
            updatedAt: expect.any(String),
          },
        }),
      );
      expect(dbPatchScheduleRuntime).not.toHaveBeenCalled();

      durable.observeSupervisorEvent({
        type: "thread-state",
        threadId,
        status: "finished",
        attention: "none",
        canResumeWithConfig: false,
      });
      await expect(completion).resolves.toMatchObject({ status: "succeeded" });
    } finally {
      await durable.dispose();
    }
  });

  it("routes retry bookkeeping through the writer with a SQLite fallback", async () => {
    vi.mocked(dbGetScheduleRun)
      .mockReturnValueOnce(run)
      .mockReturnValueOnce(run)
      .mockReturnValueOnce(run);
    scheduleWriter.state.ready = true;
    const durable = createDurable();
    try {
      mocks.scheduleServiceOptions!.onRetryingRun!(run.id);
      expect(dbUpdateScheduleRun).not.toHaveBeenCalled();
      expect(scheduleWriter.executeOp).toHaveBeenCalledWith("update_schedule_run", {
        id: run.id,
        patch: {
          result: expect.objectContaining({
            unread: false,
            archivedAt: null,
            stopReason: "retry-pending",
          }),
        },
      });

      mocks.scheduleServiceOptions!.onRetryWaitFinished!(run.id, true);
      expect(scheduleWriter.executeOp).toHaveBeenCalledWith("update_schedule_run", {
        id: run.id,
        patch: {
          result: expect.objectContaining({
            unread: false,
            archivedAt: expect.any(String),
            stopReason: "retry-attempt",
          }),
        },
      });

      scheduleWriter.state.ready = false;
      mocks.scheduleServiceOptions!.onRetryingRun!(run.id);
      expect(dbUpdateScheduleRun).toHaveBeenCalledTimes(1);
    } finally {
      await durable.dispose();
    }
  });
});

describe("BackendDurableServices forge activity", () => {
  it("publishes completed forge commands to the composition's onForgeActivity", () => {
    vi.useFakeTimers();
    try {
      const onForgeActivity = vi.fn<(event: RemoteForgeActivityEvent) => void>();
      const durable = createDurable({ onForgeActivity });
      vi.mocked(dbGetThread).mockReturnValue({
        id: "fixture-thread",
        projectId: "fixture-project",
        worktreePath: "/fixture/wt",
        worktreeBranch: "fixture-branch",
      } as unknown as Thread);

      durable.observeSupervisorEvent({
        type: "thread-runtime-events",
        threadId: "fixture-thread",
        events: [
          {
            type: "item.started",
            threadId: "fixture-thread",
            itemId: "item-1",
            itemType: "command_execution",
            payload: { command: "git push", status: "running" },
          },
          {
            type: "item.completed",
            threadId: "fixture-thread",
            itemId: "item-1",
            payload: { exitCode: 0, status: "success" },
          },
        ],
      });

      expect(onForgeActivity).not.toHaveBeenCalled();
      vi.advanceTimersByTime(750);
      expect(onForgeActivity).toHaveBeenCalledExactlyOnceWith({
        type: "remote-forge-activity",
        projectId: "fixture-project",
        threadId: "fixture-thread",
        worktreePath: "/fixture/wt",
        branch: "fixture-branch",
        action: "push",
      });
    } finally {
      vi.useRealTimers();
      vi.mocked(dbGetThread).mockReturnValue(null);
    }
  });
});

describe("BackendDurableServices post-turn git refresh", () => {
  it("refreshes the host's git state once a thread's turn has ended and stayed quiet", async () => {
    vi.useFakeTimers();
    mocks.refreshAfterTurn.mockClear();
    try {
      const durable = createDurable();
      vi.mocked(dbGetThread).mockReturnValue({
        id: "fixture-thread",
        projectId: "fixture-project",
        worktreePath: "/fixture/wt",
      } as unknown as Thread);
      const state = (status: "working" | "idle") =>
        ({
          type: "thread-state",
          threadId: "fixture-thread",
          status,
          attention: "none",
          canResumeWithConfig: false,
        }) as const;

      durable.observeSupervisorEvent(state("working"));
      durable.observeSupervisorEvent(state("idle"));
      vi.advanceTimersByTime(4_999);
      expect(mocks.refreshAfterTurn).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);

      expect(mocks.refreshAfterTurn).toHaveBeenCalledExactlyOnceWith({
        projectId: "fixture-project",
        worktreePath: "/fixture/wt",
      });
      await durable.dispose();
    } finally {
      vi.useRealTimers();
      vi.mocked(dbGetThread).mockReturnValue(null);
    }
  });

  it("drops a pending post-turn refresh when the services are disposed", async () => {
    vi.useFakeTimers();
    mocks.refreshAfterTurn.mockClear();
    try {
      const durable = createDurable();
      vi.mocked(dbGetThread).mockReturnValue({
        id: "fixture-thread",
        projectId: "fixture-project",
      } as unknown as Thread);
      for (const status of ["working", "idle"] as const) {
        durable.observeSupervisorEvent({
          type: "thread-state",
          threadId: "fixture-thread",
          status,
          attention: "none",
          canResumeWithConfig: false,
        });
      }

      await durable.dispose();
      vi.advanceTimersByTime(10_000);

      expect(mocks.refreshAfterTurn).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      vi.mocked(dbGetThread).mockReturnValue(null);
    }
  });

  it("logs a background fetch failure without URLs, credentials, or tokens", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      createDurable();
      mocks.gitStateOptions?.onRemoteFetchError?.({
        projectId: "fixture-project",
        error: new Error(
          "unable to access https://example.com/repo.git?token=SECRET123 and https://user:pw@example.com/x",
        ),
      });

      expect(warn).toHaveBeenCalledTimes(1);
      const logged = warn.mock.calls[0]!.join(" ");
      expect(logged).toContain("fixture-project");
      expect(logged).toContain("unable to access <url> and <url>");
      expect(logged).not.toContain("SECRET123");
      expect(logged).not.toContain("user:pw");
    } finally {
      warn.mockRestore();
    }
  });

  it("logs only the summary of a background fetch failure that carries a details block", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      createDurable();
      mocks.gitStateOptions?.onRemoteFetchError?.({
        projectId: "fixture-project",
        error: attachErrorDetails(
          "Git fetch failed",
          "fatal: unable to access 'https://user:ghp_secret@github.com/o/r.git/'",
        ),
      });

      expect(warn).toHaveBeenCalledTimes(1);
      const logged = warn.mock.calls[0]!.join(" ");
      expect(logged).toContain("Git fetch failed");
      expect(logged).not.toContain("\0");
      expect(logged).not.toContain("fatal:");
      expect(logged).not.toContain("ghp_secret");
    } finally {
      warn.mockRestore();
    }
  });
});

describe("BackendDurableServices thread housekeeping", () => {
  it("runs exactly one host-policy sweep when background services start", async () => {
    vi.mocked(dbSelectPurgeCandidateThreadIds).mockReturnValue([]);
    const durable = createDurable({
      supervisor: {
        call: vi.fn<(name: string, payload: unknown) => Promise<null>>(async () => null),
        runThreadMutation: <T>(_threadId: string, operation: () => Promise<T>) => operation(),
      } as unknown as BackendDurableServicesOptions["supervisor"],
      getSharedSettings: () => defaultSharedSettings,
    });
    try {
      durable.startBackgroundServices();
      durable.startBackgroundServices();
      await vi.waitFor(() => expect(dbArchiveDoneThreads).toHaveBeenCalledTimes(1));
      expect(dbSelectPurgeCandidateThreadIds).toHaveBeenCalledTimes(1);
    } finally {
      await durable.dispose();
    }
  });

  it("purges through the confirmed close, custody delete, and bounded publication", async () => {
    vi.mocked(dbSelectPurgeCandidateThreadIds).mockReturnValue(["t-old"]);
    vi.mocked(dbIsThreadPurgeEligible).mockReturnValue(true);
    const call = vi.fn<(name: string, payload: unknown) => Promise<unknown>>(async (name) =>
      name === "closeThreadConfirmed" ? { confirmed: true } : null,
    );
    const runThreadMutation = vi.fn<
      (threadId: string, operation: () => Promise<unknown>) => Promise<unknown>
    >((_threadId, operation) => operation());
    const publishThreadsChanged = vi.fn<(threadIds: readonly string[]) => void>();
    const durable = createDurable({
      supervisor: {
        call,
        runThreadMutation,
      } as unknown as BackendDurableServicesOptions["supervisor"],
      getSharedSettings: () => defaultSharedSettings,
      publishThreadsChanged,
    });
    try {
      durable.startThreadHousekeeping();
      await vi.waitFor(() => expect(dbDeleteThread).toHaveBeenCalledWith("t-old"));
      expect(runThreadMutation).toHaveBeenCalledWith("t-old", expect.any(Function));
      expect(call).toHaveBeenCalledWith(
        "closeThreadConfirmed",
        { threadId: "t-old" },
        {
          startIfNeeded: false,
        },
      );
      expect(publishThreadsChanged).toHaveBeenCalledExactlyOnceWith(["t-old"]);
    } finally {
      await durable.dispose();
    }
  });

  it("purges with no supervisor running and never starts one (H2)", async () => {
    vi.mocked(dbSelectPurgeCandidateThreadIds).mockReturnValue(["t-cold"]);
    vi.mocked(dbIsThreadPurgeEligible).mockReturnValue(true);
    const call = vi.fn<() => Promise<never>>(async () => {
      throw new SupervisorUnavailableError();
    });
    const isSupervisorProvenAbsent = vi.fn<() => boolean>(() => true);
    const durable = createDurable({
      supervisor: {
        call,
        runThreadMutation: <T>(_threadId: string, operation: () => Promise<T>) => operation(),
        isSupervisorProvenAbsent,
      } as unknown as BackendDurableServicesOptions["supervisor"],
      getSharedSettings: () => defaultSharedSettings,
    });
    try {
      durable.startThreadHousekeeping();
      await vi.waitFor(() => expect(dbDeleteThread).toHaveBeenCalledWith("t-cold"));
      expect(call).toHaveBeenCalledWith(
        "closeThreadConfirmed",
        { threadId: "t-cold" },
        {
          startIfNeeded: false,
        },
      );
      expect(isSupervisorProvenAbsent).toHaveBeenCalled();
    } finally {
      await durable.dispose();
    }
  });

  it("skips purge when a disconnected child or transition cannot prove absence (H2)", async () => {
    vi.mocked(dbSelectPurgeCandidateThreadIds).mockReturnValue(["t-transition"]);
    vi.mocked(dbIsThreadPurgeEligible).mockReturnValue(true);
    const publishThreadsChanged = vi.fn<(threadIds: readonly string[]) => void>();
    const reportError = vi.fn<(error: unknown) => void>();
    const durable = createDurable({
      supervisor: {
        call: vi.fn<() => Promise<never>>(async () => {
          throw new SupervisorUnavailableError();
        }),
        runThreadMutation: <T>(_threadId: string, operation: () => Promise<T>) => operation(),
        isSupervisorProvenAbsent: () => false,
      } as unknown as BackendDurableServicesOptions["supervisor"],
      getSharedSettings: () => defaultSharedSettings,
      publishThreadsChanged,
      reportError,
    });
    try {
      durable.startThreadHousekeeping();
      await vi.waitFor(() => expect(reportError).toHaveBeenCalled());
      expect(dbDeleteThread).not.toHaveBeenCalled();
      expect(publishThreadsChanged).not.toHaveBeenCalled();
    } finally {
      await durable.dispose();
    }
  });

  it("cancels and joins a held retirement before disposal resolves, with no later DB touch (H4)", async () => {
    vi.mocked(dbSelectPurgeCandidateThreadIds).mockReturnValue(["t-held"]);
    vi.mocked(dbIsThreadPurgeEligible).mockReturnValue(true);
    const entered = Promise.withResolvers<void>();
    const held = Promise.withResolvers<{ confirmed: boolean }>();
    const call = vi.fn<(name: string, payload: unknown) => Promise<unknown>>(async () => {
      entered.resolve();
      return held.promise;
    });
    const publishThreadsChanged = vi.fn<(threadIds: readonly string[]) => void>();
    const eligibleCallsBeforeDispose = vi.mocked(dbIsThreadPurgeEligible).mock.calls.length;
    const durable = createDurable({
      supervisor: {
        call,
        runThreadMutation: <T>(_threadId: string, operation: () => Promise<T>) => operation(),
        isSupervisorProvenAbsent: () => false,
      } as unknown as BackendDurableServicesOptions["supervisor"],
      getSharedSettings: () => defaultSharedSettings,
      publishThreadsChanged,
    });
    durable.startThreadHousekeeping();
    await entered.promise;
    const deletesBefore = vi.mocked(dbDeleteThread).mock.calls.length;
    const readsWhileHeld = vi.mocked(dbIsThreadPurgeEligible).mock.calls.length;

    let disposed = false;
    const disposal = durable.dispose().then(() => {
      disposed = true;
    });
    await Promise.resolve();
    // The owner joins the held retirement instead of closing underneath it.
    expect(disposed).toBe(false);

    held.resolve({ confirmed: true });
    await disposal;
    expect(disposed).toBe(true);
    // Cancellation won after the await: no eligibility re-read, no delete, no publication.
    expect(vi.mocked(dbIsThreadPurgeEligible).mock.calls.length).toBe(readsWhileHeld);
    expect(vi.mocked(dbDeleteThread).mock.calls.length).toBe(deletesBefore);
    expect(publishThreadsChanged).not.toHaveBeenCalled();
    expect(vi.mocked(dbIsThreadPurgeEligible).mock.calls.length).toBeGreaterThan(
      eligibleCallsBeforeDispose,
    );
  });
});

describe("BackendDurableServices startIngress", () => {
  it("cancels a schedule waiting for capabilities and joins its continuation before disposal resolves", async () => {
    const lookup = Promise.withResolvers<ReturnType<typeof agentStatusesResponseSchema.parse>>();
    const entered = Promise.withResolvers<void>();
    const call = vi.fn<(name: string, payload: unknown) => Promise<unknown>>((name) => {
      if (name === "getAgentStatuses") {
        entered.resolve();
        return lookup.promise;
      }
      return Promise.resolve({});
    });
    const durable = createDurable({
      supervisor: { call } as unknown as BackendDurableServicesOptions["supervisor"],
      getSharedSettings: () => defaultSharedSettings,
    });
    const task: ScheduledTask = {
      id: "fixture-schedule",
      name: "Fixture",
      prompt: "Synthetic task",
      agentKind: "fixture-agent",
      config: { model: "fixture-model" },
      recurrence: { kind: "hourly", minute: 0 },
      enabled: true,
      nextRunAt: null,
      lastRunAt: null,
      lastCompletedAt: null,
      lastStatus: "never",
      lastResult: null,
      lastError: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const completion = mocks.runScheduleTask!(task);
    void completion.catch(() => undefined);
    await entered.promise;
    let disposed = false;
    const disposal = Promise.resolve(durable.dispose()).then(() => {
      disposed = true;
    });
    await Promise.resolve();
    expect.soft(disposed).toBe(false);
    lookup.resolve(agentStatusesResponseSchema.parse({ fromCache: true, windows: [], wsl: [] }));
    await disposal;
    // Also lets the pre-fix composition's abandoned coordinator continuation run.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect.soft(dbUpsertThread).not.toHaveBeenCalled();
    expect.soft(call.mock.calls.filter(([name]) => name === "startThread")).toHaveLength(0);
    // Settle the old implementation's synthetic run so a red does not leave
    // a pending fixture promise; the fixed coordinator has already interrupted it.
    const launched = call.mock.calls.find(([name]) => name === "startThread")?.[1] as
      | { threadId: string }
      | undefined;
    if (launched)
      durable.observeSupervisorEvent({
        type: "thread-state",
        threadId: launched.threadId,
        status: "finished",
        attention: "none",
        canResumeWithConfig: false,
      });
    await completion.catch(() => undefined);
  });

  it("shares one start attempt across concurrent callers", async () => {
    const durable = createDurable();
    const ingress = mocks.ingressInstances[mocks.ingressInstances.length - 1]!;
    let release!: (info: { url: string; token: string }) => void;
    ingress.start.mockImplementationOnce(
      () =>
        new Promise<{ url: string; token: string }>((resolve) => {
          release = resolve;
        }),
    );

    const first = durable.startIngress();
    const second = durable.startIngress();
    expect(ingress.start).toHaveBeenCalledTimes(1);

    release({ url: "http://127.0.0.1:0/mcp", token: "token" });
    await expect(Promise.all([first, second])).resolves.toEqual([undefined, undefined]);
    // A settled start is reused, never re-run.
    await durable.startIngress();
    expect(ingress.start).toHaveBeenCalledTimes(1);
  });

  it("retries ingress start after a failed attempt", async () => {
    const durable = createDurable();
    const ingress = mocks.ingressInstances[mocks.ingressInstances.length - 1]!;
    ingress.start
      .mockRejectedValueOnce(new Error("Port 0 is unavailable."))
      .mockResolvedValueOnce({ url: "http://127.0.0.1:0/mcp", token: "token" });

    await expect(durable.startIngress()).rejects.toThrow("Port 0 is unavailable.");
    // The failure must not latch the service off: the next caller retries.
    await expect(durable.startIngress()).resolves.toBeUndefined();
    expect(ingress.start).toHaveBeenCalledTimes(2);
  });

  it("gives concurrent callers the same failed attempt and retries afterwards", async () => {
    const durable = createDurable();
    const ingress = mocks.ingressInstances[mocks.ingressInstances.length - 1]!;
    ingress.start.mockRejectedValueOnce(new Error("Ingress start failed."));

    const outcomes = await Promise.allSettled([
      durable.startIngress(),
      durable.startIngress(),
      durable.startIngress(),
    ]);
    expect(outcomes.every((outcome) => outcome.status === "rejected")).toBe(true);
    expect(ingress.start).toHaveBeenCalledTimes(1);

    ingress.start.mockResolvedValueOnce({ url: "http://127.0.0.1:0/mcp", token: "token" });
    await expect(durable.startIngress()).resolves.toBeUndefined();
    expect(ingress.start).toHaveBeenCalledTimes(2);
  });

  it("exposes the app-controls supervisor env only once ingress is up", async () => {
    const durable = createDurable();
    const ingress = mocks.ingressInstances[mocks.ingressInstances.length - 1]!;
    let release!: (info: { url: string; token: string }) => void;
    ingress.start.mockImplementationOnce(
      () =>
        new Promise<{ url: string; token: string }>((resolve) => {
          release = (info) => {
            ingress.info = info;
            resolve(info);
          };
        }),
    );

    // While the start is in flight there is no MCP endpoint, so a supervisor
    // spawned now would have to start without the app-controls env — which is
    // exactly why supervisor start-up awaits this gate.
    expect(durable.getSupervisorExtraEnv()).toEqual({});

    const started = durable.startIngress();
    expect(durable.getSupervisorExtraEnv()).toEqual({});
    release({ url: "http://127.0.0.1:0/mcp", token: "token" });
    await started;

    expect(durable.getSupervisorExtraEnv()).toEqual({
      PORACODE_APP_CONTROLS_MCP_URL: "http://127.0.0.1:0/mcp",
      PORACODE_APP_CONTROLS_MCP_TOKEN: "token",
      PORACODE_DEVICE_WORKSPACE_AGENT_KEY: expect.any(String),
    });
  });
});

describe("BackendDurableServices watch retirement", () => {
  const watch: PrWatch = {
    projectId: "fixture-project",
    prNumber: 1,
    headBranch: "fixture-branch",
    watchEnabled: false,
    autoMerge: false,
    lastCommentCursor: null,
    lastReviewCommentCursor: null,
    lastReviewCursor: null,
    lastCheckKey: null,
    activeThreadId: null,
    lastError: null,
    blockedReason: null,
  };

  it.each([true, false])(
    "returns confirmed=%s without deleting the owned row",
    async (confirmed) => {
      const call = vi.fn<() => Promise<{ confirmed: boolean }>>(async () => ({ confirmed }));
      const durable = createDurable({
        supervisor: { call } as unknown as BackendDurableServicesOptions["supervisor"],
      });
      const deletedBefore = vi.mocked(dbDeleteThread).mock.calls.length;
      try {
        await expect(mocks.retireWatchThread?.(watch, "watch-thread")).resolves.toBe(confirmed);
        expect(call).toHaveBeenCalledExactlyOnceWith(
          "closeThreadConfirmed",
          { threadId: "watch-thread" },
          { startIfNeeded: false },
        );
        expect(vi.mocked(dbDeleteThread).mock.calls).toHaveLength(deletedBefore);
      } finally {
        await durable.dispose();
      }
    },
  );

  it.each([true, false])("accepts unavailable only with proven absence=%s", async (absent) => {
    const error = new SupervisorUnavailableError();
    const durable = createDurable({
      supervisor: {
        call: vi.fn<() => Promise<never>>(async () => {
          throw error;
        }),
        isSupervisorProvenAbsent: () => absent,
      } as unknown as BackendDurableServicesOptions["supervisor"],
    });
    try {
      const result = await mocks.retireWatchThread!(watch, "watch-thread").then(
        (confirmed) => ({ confirmed }),
        (reason: unknown) => ({ error: reason }),
      );
      expect(result).toEqual(absent ? { confirmed: true } : { error });
    } finally {
      await durable.dispose();
    }
  });

  it("joins a held watch close and retries an explicitly refused disposal", async () => {
    const durable = createDurable();
    const held = Promise.withResolvers<void>();
    const stop = vi
      .spyOn(durable.prWatchService, "dispose")
      .mockImplementationOnce(() => held.promise)
      .mockResolvedValue(undefined);
    const first = durable.dispose();
    expect(durable.dispose()).toBe(first);
    let settled = false;
    const failure = first.catch((error: unknown) => {
      settled = true;
      return error;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    held.reject(new Error("Unconfirmed owned thread"));
    expect(await failure).toBeInstanceOf(AggregateError);
    await durable.dispose();
    expect(stop).toHaveBeenCalledTimes(2);
  });
});

describe("BackendDurableServices attachment reclamation", () => {
  it("reclaims a deleted thread's attachment directory through the DB seam and unsubscribes on dispose", async () => {
    const root = mkdtempSync(join(tmpdir(), "reclaim-wiring-"));
    try {
      const attachmentsDir = join(root, "attachments");
      mkdirSync(join(attachmentsDir, "gone-12"), { recursive: true });
      writeFileSync(join(attachmentsDir, "gone-12", "a.png"), "a");
      mocks.liveThreadIds = [];
      const durable = createDurable({ attachmentsDir });
      expect(mocks.threadsDeletedListeners.length).toBeGreaterThan(0);
      const listener = mocks.threadsDeletedListeners.at(-1)!;
      listener(["gone-12"]);
      await vi.waitFor(() => expect(existsSync(join(attachmentsDir, "gone-12"))).toBe(false));
      // Dispose owns the subscription: a late seam notification is a no-op.
      await durable.dispose();
      const listenersBefore = mocks.threadsDeletedListeners.length;
      listener(["gone-12"]);
      expect(mocks.threadsDeletedListeners.length).toBe(listenersBefore);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("stays unsubscribed when no attachments root is wired", async () => {
    const durable = createDurable();
    try {
      expect(mocks.threadsDeletedListeners).toHaveLength(0);
    } finally {
      await durable.dispose();
    }
  });
});

describe("BackendDurableServices project watch leases", () => {
  const root = {
    projectId: "fixture-home",
    projectLocation: { kind: "posix", path: "/synthetic" },
  };
  const noStart = { startIfNeeded: false };
  type WatchCall = (name: string, payload: unknown, options?: unknown) => Promise<null>;
  const supervisorWith = (call: WatchCall) =>
    ({ call }) as unknown as BackendDurableServicesOptions["supervisor"];
  const nextImmediate = () => new Promise<void>((resolve) => setImmediate(resolve));

  it("restores leases on the next supervisor start without a lease change or forced start", async () => {
    const call = vi.fn<WatchCall>(async () => null);
    const durable = createDurable({ supervisor: supervisorWith(call) });
    try {
      await durable.projectWatchLeases.watchProject("managed-renderer", "fixture-home");
      await durable.projectWatchLeases.setWorktrees("managed-renderer", "fixture-home", ["/wt"]);
      call.mockClear();

      durable.handleSupervisorReset();
      durable.handleSupervisorStarted();
      // Deferred past the launch, so an explicit restart's transition settles first.
      expect(call).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(2));

      expect(call.mock.calls).toEqual([
        ["gitWatchProject", root, noStart],
        ["gitWatchWorktrees", { projectId: "fixture-home", worktreePaths: ["/wt"] }, noStart],
      ]);
    } finally {
      await durable.dispose();
    }
  });

  it("reports a failed re-apply through reportError", async () => {
    const unavailable = new SupervisorUnavailableError();
    const reportError = vi.fn<(error: unknown) => void>();
    const call = vi.fn<WatchCall>(async (_name, _payload, options) => {
      if (options) throw unavailable;
      return null;
    });
    const durable = createDurable({ supervisor: supervisorWith(call), reportError });
    try {
      await durable.projectWatchLeases.watchProject("managed-renderer", "fixture-home");
      durable.handleSupervisorReset();
      durable.handleSupervisorStarted();

      await vi.waitFor(() => expect(reportError).toHaveBeenCalledExactlyOnceWith(unavailable));
    } finally {
      await durable.dispose();
    }
  });

  it("never re-applies once disposal has begun", async () => {
    const call = vi.fn<WatchCall>(async () => null);
    const durable = createDurable({ supervisor: supervisorWith(call) });
    await durable.projectWatchLeases.watchProject("managed-renderer", "fixture-home");
    call.mockClear();
    durable.handleSupervisorReset();
    durable.handleSupervisorStarted();

    const disposing = durable.dispose();
    durable.handleSupervisorStarted();
    await disposing;
    await nextImmediate();
    await durable.projectWatchLeases.unwatchProject("managed-renderer", "fixture-home");

    expect(call).not.toHaveBeenCalled();
  });
});

describe("BackendDurableServices project watch re-apply on real supervisor restarts", () => {
  type Sent = { readonly child: number; readonly type: string; readonly payload: unknown };

  function forkFakeChildren(sent: Sent[]) {
    const children: Array<EventEmitter & { connected: boolean }> = [];
    forkMock.mockReset();
    forkMock.mockImplementation(() => {
      const index = children.length;
      const child = Object.assign(new EventEmitter(), {
        connected: true,
        stdout: null,
        stderr: null,
        kill: vi.fn<() => boolean>(() => true),
        send: vi.fn<(message: unknown, callback?: (error?: Error | null) => void) => boolean>(
          (message, callback) => {
            callback?.();
            const request = message as { id?: string; type?: string; payload?: unknown };
            if (request.id && request.type) {
              sent.push({ child: index, type: request.type, payload: request.payload });
              queueMicrotask(() =>
                child.emit("message", { replyTo: request.id, ok: true, data: null }),
              );
            }
            return true;
          },
        ),
      });
      children.push(child);
      return child;
    });
    return children;
  }

  it("restores root then union on each replacement child, never forking ahead of the backoff", async () => {
    const sent: Sent[] = [];
    const children = forkFakeChildren(sent);
    let durable: BackendDurableServices | undefined;
    const client = new SupervisorClient({
      appVersion: "test",
      isDev: true,
      supervisorPath: "/fake/supervisor.cjs",
      wslHelpersDir: "/fake/wsl",
      secretStorageKey: "key",
      baseDir: "/base",
      onEvent: () => {},
      onReset: () => durable?.handleSupervisorReset(),
      onStarted: () => durable?.handleSupervisorStarted(),
    });
    durable = createDurable({ supervisor: client });
    const restored = (child: number) => [
      {
        child,
        type: "gitWatchProject",
        payload: {
          projectId: "fixture-home",
          projectLocation: { kind: "posix", path: "/synthetic" },
        },
      },
      {
        child,
        type: "gitWatchWorktrees",
        payload: { projectId: "fixture-home", worktreePaths: ["/wt"] },
      },
    ];
    try {
      await durable.projectWatchLeases.watchProject("managed-renderer", "fixture-home");
      await durable.projectWatchLeases.setWorktrees("managed-renderer", "fixture-home", ["/wt"]);
      expect(forkMock).toHaveBeenCalledTimes(1);
      sent.length = 0;

      // An explicit restart: onStarted fires while the transition is settling.
      const restarting = client.restart();
      children[0]!.emit("close", 0);
      await restarting;
      await vi.waitFor(() => expect(sent).toEqual(restored(1)));

      // A crash: the client's own 1s backoff decides the respawn, not the re-apply.
      sent.length = 0;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        children[1]!.connected = false;
        children[1]!.emit("close", 1);
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(forkMock).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(999);
        expect(forkMock).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(1);
        expect(forkMock).toHaveBeenCalledTimes(3);
      } finally {
        vi.useRealTimers();
      }
      await vi.waitFor(() => expect(sent).toEqual(restored(2)));
    } finally {
      await durable.dispose();
      const disposing = client.dispose();
      children.at(-1)!.emit("close", 0);
      await disposing;
    }
    expect(forkMock).toHaveBeenCalledTimes(3);
  });

  it("picks the rated cheap/strong memory models, skips unauthenticated/disabled ones, and falls back", async () => {
    const calls: Array<{ name: string; payload: unknown }> = [];
    const supervisor = {
      call: vi.fn<(name: string, payload: unknown) => Promise<unknown>>(async (name, payload) => {
        calls.push({ name, payload });
        if (name === "getAgentStatuses") {
          return {
            windows: [
              {
                kind: "unauthed",
                label: "Unauthed",
                installed: true,
                authState: "missing",
                capabilities: {
                  supportsOneShot: true,
                  utilityRank: 1,
                  models: [{ id: "u-mini", label: "Mini" }],
                },
              },
              {
                kind: "disabled-agent",
                label: "Disabled",
                installed: true,
                authState: "authenticated",
                capabilities: {
                  supportsOneShot: true,
                  utilityRank: 2,
                  models: [{ id: "d-mini", label: "Mini" }],
                },
              },
              {
                kind: "top-authed",
                label: "Top",
                installed: true,
                authState: "authenticated",
                capabilities: {
                  supportsOneShot: true,
                  utilityRank: 10,
                  models: [
                    { id: "top-pro", label: "Pro" },
                    { id: "top-flash", label: "Flash" },
                  ],
                },
              },
              {
                kind: "backup-authed",
                label: "Backup",
                installed: true,
                authState: "authenticated",
                capabilities: {
                  supportsOneShot: true,
                  utilityRank: 20,
                  models: [{ id: "backup-haiku", label: "Haiku" }],
                },
              },
            ],
            wsl: [],
          };
        }
        if (name === "generateMemoryText") {
          const req = payload as { agentKind: string; selection?: { model?: string } };
          if (req.agentKind === "top-authed" && req.selection?.model === "top-flash") {
            throw new Error("rate limited");
          }
          return { text: '{"observations":[]}' };
        }
        return null;
      }),
    };
    const durable = createDurable({
      supervisor: supervisor as unknown as BackendDurableServicesOptions["supervisor"],
      getSharedSettings: () => ({
        ...defaultSharedSettings,
        disabledAgents: ["disabled-agent"],
        memory: defaultMemorySettings,
      }),
    });
    try {
      const caller = getMemoryModelCaller();
      expect(caller).toBeDefined();
      await caller!.complete({ projectId: "fixture-home", purpose: "capture", prompt: "hi" });
      const captureCalls = calls.filter((c) => c.name === "generateMemoryText");
      expect(captureCalls).toHaveLength(2);
      expect(captureCalls[0]!.payload).toMatchObject({
        agentKind: "top-authed",
        selection: { model: "top-flash" },
      });
      expect(captureCalls[1]!.payload).toMatchObject({
        agentKind: "backup-authed",
        selection: { model: "backup-haiku" },
      });

      calls.length = 0;
      await caller!.complete({ projectId: "fixture-home", purpose: "dream", prompt: "merge" });
      const dreamCalls = calls.filter((c) => c.name === "generateMemoryText");
      expect(dreamCalls).toHaveLength(1);
      expect(dreamCalls[0]!.payload).toMatchObject({
        agentKind: "top-authed",
        selection: { model: "top-pro" },
      });
    } finally {
      await durable.dispose();
    }
  });

  it("falls back to host one-shot agents when a WSL project has no eligible agent for memory", async () => {
    vi.mocked(dbGetProject).mockReturnValueOnce({
      id: "wsl-proj",
      name: "WSL Repo",
      location: {
        kind: "wsl",
        distro: "Ubuntu",
        linuxPath: "/home/dev/repo",
        uncPath: "\\\\wsl.localhost\\Ubuntu\\home\\dev\\repo",
      },
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    const calls: Array<{ name: string; payload: unknown }> = [];
    const supervisor = {
      call: vi.fn<(name: string, payload: unknown) => Promise<unknown>>(async (name, payload) => {
        calls.push({ name, payload });
        if (name === "getAgentStatuses") {
          return {
            windows: [
              {
                kind: "host-agent",
                label: "Host Agent",
                installed: true,
                authState: "authenticated",
                capabilities: {
                  supportsOneShot: true,
                  utilityRank: 10,
                  models: [{ id: "host-pro", label: "Pro" }],
                },
              },
            ],
            wsl: [],
          };
        }
        if (name === "generateMemoryText") {
          return { text: '{"observations":[]}' };
        }
        return null;
      }),
    };
    const durable = createDurable({
      supervisor: supervisor as unknown as BackendDurableServicesOptions["supervisor"],
      getSharedSettings: () => ({
        ...defaultSharedSettings,
        memory: {
          ...defaultMemorySettings,
          enabled: true,
          dreamProvider: "host-agent",
          dreamModel: "host-pro",
        },
      }),
    });
    try {
      const caller = getMemoryModelCaller();
      expect(caller).toBeDefined();
      await caller!.complete({ projectId: "wsl-proj", purpose: "dream", prompt: "merge" });
      const genCall = calls.find((c) => c.name === "generateMemoryText");
      expect(genCall?.payload).toMatchObject({
        agentKind: "host-agent",
        selection: { model: "host-pro" },
        projectLocation: { kind: expect.not.stringMatching(/^wsl$/) },
      });
    } finally {
      await durable.dispose();
    }
  });
});

function foreignThreadReference(): string {
  return encodePortableCrossHostThreadReference({
    sourceHostId: "mac",
    sourceThreadId: "source",
    grantId: "5704a46b-a965-44fe-983e-e00a0d2288b0",
  });
}

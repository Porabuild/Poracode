import { bindManagedHost } from "@/host/managedHost";
import { dbUpsertThread as launchThread } from "@/host/db/threadWrites";
import { dbRegisterProject } from "@/host/db/projectWrites";
import { inspectFixtureDatabase, withFixtureWriter } from "@/host/db/nativeWriter.testFixtures";
import { readDatabaseAsync } from "@/host/db/asyncReads";
import "@/host/remote/server/threadControls.testFixtures";
import { OfflineBackendHostCore } from "./BackendHostCore.testFixtures";
import { nativeSchedules } from "@/host/db/scheduleRuns";
import { createDeviceScheduleService, type ScheduleTaskRunner } from "@/host/schedules";
import { nativeProjectNotes } from "@/host/db/nativeProjectNotes";
import { callDatabaseRpc } from "@/host/db/databaseRpc";
import { ensureHomeProjectWithPublish } from "@/host/app-controls/ingressDeps";
import { HOME_PROJECT_ID } from "@/shared/homeScope";
import { getAsyncDatabaseWrites } from "@/host/db/asyncWrites";
import { tryResolveHostdBinary } from "@/host/hostd/HostdClient";
import { spawnSync } from "node:child_process";
/** Real SQLite + Core + prepared-root helper + settings persistence. Only the
 * supervisor is inert: these tests never launch an agent or use a user root. */
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeDatabase,
  getProfileDataGeneration,
  getSqlite,
  initDatabase,
  registerBeforeDatabaseClose,
} from "@/host/db/connection";
import { LATEST_SCHEMA_VERSION, computeDatabaseRegistryDigest } from "@/host/db/migrations";
import * as admission from "@/host/db/preparedDatabaseWriteAdmission";
import {
  applyRuntimeEvents,
  runtimePersistenceController,
  acknowledgeRuntimeThreadGap,
} from "@/host/db/runtimePersistenceRuntime";
import { dbReadThreadRuntimeItems } from "@/host/db/runtimeReferenceReads.testFixtures";
import { dbReplaceThreadRuntimeSnapshot } from "@/host/db/runtimeItems";
import {
  acknowledgeThreadForkInitialInstructions,
  dbForkThread,
  readThreadLaunch,
} from "@/host/db/threadForks";
import { persistSupervisorEvent } from "@/host/remote/server/runtimePersistence";
import { nativeBindingEnv, sqliteAvailable, testThread } from "@/host/db/runtimeItems.testFixtures";
import { dbGetThread } from "@/host/db/projectsThreads.testFixtures";
import { dbUpsertThread } from "@/host/db/threadWrites.testFixtures";
import { dbUpsertProject } from "@/host/db/projectWrites.testFixtures";
import type { SupervisorClientOptions } from "@/host/supervisor/SupervisorClient";
import type { SupervisorEvent } from "@/shared/ipc";
import { readSharedSettingsFile } from "@/host/sharedSettingsFile";
import { composeHeadlessSettingsAuthority } from "@/server/headlessSettingsAuthority";
import { BackendHostCore } from "./BackendHostCore";
import { runThreadHousekeeping } from "./ThreadHousekeepingService";
import { recoverLiveThreads } from "./inactivateLiveThreads";
import { createBackendSettingsAccess, type BackendSettingsAccess } from "./BackendSettingsService";
import { HostDataFence, HostDataFenceInUseError } from "./ownership/hostDataFence";
import { HostOwnerController } from "./ownership/HostOwnerController";
import { HostRootInUseError } from "./ownership/hostOwnerLease";
import { configureSettingsTestManagedHost } from "./settings/settingsAuthority.testFixtures";

const supervisorState = vi.hoisted(() => ({
  options: undefined as SupervisorClientOptions | undefined,
}));
const managedSettingsFixture = vi.hoisted(() => ({ enabled: false }));

vi.mock("@/host/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/host/db")>();
  const fixtures = await import("@/host/db/projectsThreads.testFixtures");
  return {
    ...actual,
    dbGetThread: fixtures.dbGetThread,
  };
});

vi.mock("@/host/db/asyncWrites", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/host/db/asyncWrites")>();
  const fixture = await import("./settings/settingsTestManagedHost");
  return {
    ...actual,
    getAsyncDatabaseWrites: () => {
      const owner = actual.getAsyncDatabaseWrites();
      if (!managedSettingsFixture.enabled) return owner;
      return fixture.getSettingsTestAsyncDatabaseWrites(owner as never) as ReturnType<
        typeof actual.getAsyncDatabaseWrites
      >;
    },
  };
});
vi.mock("@/host/managedHost", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/host/managedHost")>();
  const fixture = await import("./settings/settingsTestManagedHost");
  return {
    ...actual,
    bindManagedHost: (...args: Parameters<typeof actual.bindManagedHost>) =>
      managedSettingsFixture.enabled
        ? fixture.bindSettingsTestManagedHost(...args)
        : actual.bindManagedHost(...args),
  };
});

vi.mock("@/host/supervisor/SupervisorClient", () => ({
  SupervisorClient: class {
    private unsubscribe: (() => void) | undefined;
    constructor(options: SupervisorClientOptions) {
      supervisorState.options = options;
      this.unsubscribe = options.executionCustody?.onCommitted((scopes) =>
        options.onExecutionCustodyChanged?.(scopes),
      );
    }
    sendExecdOutputAck = vi.fn<() => void>();
    dispose = async () => {
      this.unsubscribe?.();
    };
  },
}));

if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
let refuseClose = false;
registerBeforeDatabaseClose(() => {
  if (refuseClose) throw new Error("fixture close refused");
});

describe.skipIf(!sqliteAvailable)("Core prepared database settings admission", () => {
  let root: string;
  let core: BackendHostCore | undefined;
  let settings: BackendSettingsAccess | undefined;
  const original = '{"themeMode":"dark","futureField":{"retain":true}}\n';
  const onChanged = vi.fn<() => void>();
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "prepared-core-settings-"));
    writeFileSync(join(root, "settings.json"), original);
    onChanged.mockClear();
    supervisorState.options = undefined;
  });
  afterEach(async () => {
    refuseClose = false;
    await settings?.dispose();
    managedSettingsFixture.enabled = false;
    await core?.disposeSupervisor();
    core?.closeDatabase();
    closeDatabase();
    settings = undefined;
    core = undefined;
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });
  function options(dataRoot = root) {
    return {
      baseDir: dataRoot,
      dbPath: join(dataRoot, "state.sqlite"),
      supervisor: {
        appVersion: "test",
        isDev: false,
        supervisorPath: join(root, "unused-supervisor.cjs"),
        wslHelpersDir: join(root, "unused-wsl"),
        secretStorageKey: "fixture",
      },
      onEvent: () => {},
      onReset: () => {},
    };
  }
  function open(schemaMode: "migrate" | "validate" = "migrate") {
    core = new OfflineBackendHostCore({
      ...options(),
      databaseSchemaMode: schemaMode,
      dataFencePath: join(root, "state.host-data.sqlite"),
    });
    const owner = core;
    const custody = owner.getDataCustody()!;
    settings = createBackendSettingsAccess({
      settingsPath: () => join(root, "settings.json"),
      lease: () => ({ paths: { dataRoot: root }, ...custody }),
      assertPreparedDatabaseForWrite: () => owner.assertPreparedDatabaseForWrite(root),
      onChanged,
    });
    configureSettingsTestManagedHost(root);
    managedSettingsFixture.enabled = true;
    return settings;
  }
  function setSchema(value: string | null) {
    if (value === null)
      getSqlite().prepare("DELETE FROM app_state WHERE key = 'schema_version'").run();
    else
      getSqlite()
        .prepare("INSERT OR REPLACE INTO app_state (key, value) VALUES ('schema_version', ?)")
        .run(value);
  }
  async function expectRefused(service: BackendSettingsAccess) {
    const before = await service.call("settingsTransactionSnapshot", {});
    await expect(service.editSettingsField("themeMode", () => "light")).rejects.toThrow(
      admission.PreparedDatabaseUnavailableError,
    );
    expect(await service.call("settingsTransactionSnapshot", {})).toEqual(before);
    expect(readFileSync(join(root, "settings.json"), "utf8")).toBe(original);
    expect(readdirSync(root).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect(onChanged).not.toHaveBeenCalled();
  }

  it.each([false, true])(
    "keeps a late terminal exit fenced until retirement (resolve before queued write: %s)",
    async (resolveBeforeWrite) => {
      const events: SupervisorEvent[] = [];
      core = new OfflineBackendHostCore({ ...options(), onEvent: (event) => events.push(event) });
      dbUpsertProject(
        {
          id: "project",
          name: "Fixture",
          location: { kind: "windows", path: "C:\\repo" },
          createdAt: "2026-01-01T00:00:00Z",
        },
        0,
      );
      dbUpsertThread(
        {
          id: "controlled",
          projectId: "project",
          title: "Controlled",
          agentKind: "fixture",
          config: { model: "test" },
          status: "working",
          attention: "working",
          presentationMode: "terminal",
          canResumeWithConfig: true,
          archived: false,
          done: false,
          starred: false,
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
        0,
      );
      const journal = supervisorState.options!.executionCustody!;
      const operationId = randomUUID();
      await journal.admitControlledLaunch({ operationId, launch: { threadId: "controlled" } });
      await journal.transition({ action: "markLaunchAmbiguous", operationId: operationId });
      expect(dbGetThread("controlled")?.status).toBe("error");
      expect(dbGetThread("controlled")?.interruptedTurn).toBe("restart");
      const sessionRef = { providerSessionId: "late-exit", discoveredAt: "2026-01-01T00:00:00Z" };
      for (const status of ["working", "idle", "finished"] as const) {
        supervisorState.options!.onEvent({
          type: "thread-state",
          threadId: "controlled",
          agentKind: "fixture",
          status,
          attention: "none",
          canResumeWithConfig: true,
        });
      }
      expect(events.slice(-3)).toEqual([
        expect.objectContaining({ type: "thread-state", status: "error" }),
        expect.objectContaining({ type: "thread-state", status: "error" }),
        expect.objectContaining({ type: "thread-state", status: "error" }),
      ]);
      supervisorState.options!.onEvent({
        type: "thread-state",
        threadId: "controlled",
        agentKind: "fixture",
        status: "working",
        attention: "working",
        interruptedTurn: null,
        turnStopRequested: true,
        canResumeWithConfig: false,
      });
      expect(events.at(-1)).not.toHaveProperty("turnStopRequested");
      expect(dbGetThread("controlled")?.interruptedTurn).toBe("restart");
      supervisorState.options!.onEvent({
        type: "thread-state",
        threadId: "controlled",
        agentKind: "fixture",
        status: "inactive",
        attention: "none",
        canResumeWithConfig: false,
      });
      supervisorState.options!.onEvent({
        type: "thread-state",
        threadId: "controlled",
        agentKind: "fixture",
        status: "working",
        attention: "working",
        interruptedTurn: null,
        canResumeWithConfig: false,
        sessionRef,
      });
      expect(events.at(-1)).not.toHaveProperty("interruptedTurn");
      supervisorState.options!.onEvent({
        type: "thread-exited",
        threadId: "controlled",
        exitCode: 0,
      });
      expect(events.slice(-2)).toEqual([
        expect.objectContaining({ type: "thread-exited", threadId: "controlled" }),
        expect.objectContaining({
          type: "thread-state",
          threadId: "controlled",
          status: "error",
          canResumeWithConfig: false,
          interruptedTurn: "restart",
        }),
      ]);
      expect(dbGetThread("controlled")?.status).toBe("error");
      const waitForSession = () =>
        vi.waitFor(() => expect(dbGetThread("controlled")?.sessionRef).toMatchObject(sessionRef));
      if (!resolveBeforeWrite) await waitForSession();
      expect(dbGetThread("controlled")?.sessionRef?.providerSessionId).toBe(
        resolveBeforeWrite ? undefined : sessionRef.providerSessionId,
      );
      expect(dbGetThread("controlled")?.interruptedTurn).toBe("restart");
      await journal.transition({ action: "dispatchRetirement", operationId: operationId });
      await journal.transition({
        action: "completeRetirement",
        operationId: operationId,
        proof: {
          executorConfirmed: true,
          kernelEmpty: true,
          resourcesJoined: true,
          launchEffectsFenced: true,
        },
      });
      expect(events.at(-1)).toMatchObject({
        type: "thread-state",
        threadId: "controlled",
        status: "inactive",
        canResumeWithConfig: false,
        errorMessage: "",
        interruptedTurn: "restart",
      });
      await waitForSession();
      expect(dbGetThread("controlled")).toMatchObject({
        status: "inactive",
        canResumeWithConfig: false,
        interruptedTurn: "restart",
        sessionRef,
      });
      expect(dbGetThread("controlled")?.errorMessage).toBeUndefined();
    },
  );

  it("captures the actual successful handle and commits under its real fence", async () => {
    const capture = vi.spyOn(admission, "capturePreparedDatabaseWriteAdmission");
    const service = open();
    expect(capture).toHaveBeenCalledExactlyOnceWith(getSqlite(), root, join(root, "state.sqlite"));
    await expect(service.editSettingsField("themeMode", () => "light")).resolves.toMatchObject({
      status: "committed",
      sequence: 1,
    });
    expect(readSharedSettingsFile(join(root, "settings.json")).themeMode).toBe("light");
    expect(onChanged).toHaveBeenCalledOnce();
  });

  it.each([
    String(LATEST_SCHEMA_VERSION - 1),
    "malformed",
    `${LATEST_SCHEMA_VERSION}.0`,
    null,
    String(LATEST_SCHEMA_VERSION + 1),
  ])(
    "rechecks schema %s on the live prepared connection before any settings effect",
    async (version) => {
      const service = open();
      await core!.assertPreparedDatabaseForWrite(root);
      setSchema(version);
      await expectRefused(service);
      setSchema(String(LATEST_SCHEMA_VERSION));
      await expect(service.editSettingsField("themeMode", () => "light")).resolves.toMatchObject({
        status: "committed",
        sequence: 1,
      });
    },
  );

  it("permits legacy reads after validate-only preparation but refuses a stale-schema commit", async () => {
    initDatabase(join(root, "state.sqlite"));
    setSchema(String(LATEST_SCHEMA_VERSION - 1));
    closeDatabase();
    const service = open("validate");
    expect((await service.call("getSharedSettings", {})).themeMode).toBe("dark");
    await expectRefused(service);
  });

  it("rejects a replacement current connection even while its original handle stays live", async () => {
    const service = open();
    const originalDatabase = getSqlite();
    try {
      initDatabase(join(root, "state.sqlite"), { schemaMode: "validate" });
      expect(originalDatabase.open).toBe(true);
      await expectRefused(service);
    } finally {
      await service.dispose();
      managedSettingsFixture.enabled = false;
      await core!.dispose();
      originalDatabase.close();
    }
  });

  it("rejects an externally closed connection before any settings effect", async () => {
    const service = open();
    closeDatabase();
    expect(() => core!.assertPreparedDatabaseForWrite(root)).toThrow(
      admission.PreparedDatabaseUnavailableError,
    );
    await expectRefused(service);
  });

  it("rejects a foreign settings root through the Core capability", () => {
    open();
    expect(() => core!.assertPreparedDatabaseForWrite(tmpdir())).toThrow(
      admission.PreparedDatabaseUnavailableError,
    );
  });

  it("asserts its active data fence on every Core admission", () => {
    const acquire = vi.spyOn(HostDataFence, "acquire");
    open();
    const fence = acquire.mock.results[0]!.value as HostDataFence;
    fence.release();
    expect(() => core!.assertPreparedDatabaseForWrite(root)).toThrow("no longer active");
  });

  it("retains proof and custody through refused close, invalidating only after actual close", async () => {
    const service = open();
    await service.call("settingsTransactionSnapshot", {});
    managedSettingsFixture.enabled = false;
    await core!.disposeSupervisor();
    refuseClose = true;
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() => core!.closeDatabase()).toThrow("fixture close refused");
    expect(() => HostDataFence.acquire(join(root, "state.host-data.sqlite"))).toThrow(
      HostDataFenceInUseError,
    );
    await expect(service.editSettingsField("themeMode", () => "light")).resolves.toMatchObject({
      status: "committed",
    });
    refuseClose = false;
    core!.closeDatabase();
    expect(() => core!.assertPreparedDatabaseForWrite(root)).toThrow(
      admission.PreparedDatabaseUnavailableError,
    );
    const successor = HostDataFence.acquire(join(root, "state.host-data.sqlite"));
    successor.release();
  });

  it("never captures proof when initDatabase throws after opening its handle", () => {
    const capture = vi.spyOn(admission, "capturePreparedDatabaseWriteAdmission");
    expect(
      () => new OfflineBackendHostCore({ ...options(), databaseSchemaMode: "validate" }),
    ).toThrow(/schema|table/i);
    expect(capture).not.toHaveBeenCalled();
    expect(() => getSqlite()).toThrow("Database not initialized");
  });

  it("recovers and shares the scheduler ledger with desktop while local writes are disabled", async () => {
    const owner = HostOwnerController.acquire(join(root, "schedules"), "headless");
    try {
      const { paths, lease } = await owner.initialize({ mode: "session-only" });
      core = await BackendHostCore.open({
        ...options(paths.baseDir),
        ownerGeneration: lease.generation,
        assertOwnerActive: () => lease.assertActive(),
      });
      expect(() => getSqlite()).toThrow("Managed profiles require native database operations");
      const ledger = nativeSchedules();
      const runTask = vi.fn<ScheduleTaskRunner>();
      const service = createDeviceScheduleService({ runTask });
      await service.prepare();
      try {
        const task = service.create({
          name: "Weekly",
          prompt: "Run",
          agentKind: "claude:home",
          config: { model: "claude-fable-5" },
          recurrence: { kind: "hourly", minute: 0 },
          enabled: false,
        });
        await service.pending(task.id);
        await expect(service.list()).resolves.toMatchObject([{ id: task.id, name: task.name }]);
        await service.admitExecution(task);
        await expect(
          service.admitExecution({ ...task, config: { ...task.config, fast: false } }),
        ).rejects.toMatchObject({ reason: "stale" });
        service.recordRunStatus(task.id, {
          lastStatus: "waiting-for-approval",
          updatedAt: task.updatedAt,
        });
        await service.pending(task.id);
        expect(service.get(task.id)?.lastStatus).toBe("waiting-for-approval");
        const reopened = createDeviceScheduleService({ runTask });
        try {
          await reopened.prepare();
          expect(reopened.get(task.id)).toEqual(service.get(task.id));
          await reopened.admitExecution(task);
        } finally {
          reopened.dispose();
        }
        service.recordRunStatus(task.id, { lastStatus: "never", updatedAt: task.updatedAt });
        await service.pending(task.id);
        const id = randomUUID();
        const stamp = new Date().toISOString();
        await ledger.insertRun({
          id,
          scheduleId: task.id,
          threadId: "fixture",
          status: "failed",
          startedAt: stamp,
          completedAt: stamp,
          summary: "Ｃａｆｅ́ ﬁle",
          error: "test",
          result: {
            outcome: "findings",
            severity: "info",
            summary: "summary",
            stopReason: "runtime-error",
            archivedAt: null,
            changedFiles: [],
            unread: true,
          },
        });
        await expect(
          service.snapshot({ filter: "all", search: "CAFÉ FILE", limit: 50 }),
        ).resolves.toMatchObject({ schedules: [{ id: task.id }], runs: [{ id }], unreadCount: 1 });
        const archived = await service.updateRunState({ id, archived: true });
        expect(archived?.result?.unread).toBe(false);
        await expect(
          callDatabaseRpc({ name: "getScheduleRuns", payload: { id: task.id } }),
        ).resolves.toEqual([archived]);
        await ledger.transitionRetry(id, "retry-pending");
        service.start();
        await expect(service.getRun(id)).resolves.toMatchObject({ status: "interrupted" });
        await expect(ledger.transitionRetry(id, "retry-attempt")).rejects.toThrow(
          "Retry requires a failed attempt",
        );
        service.delete(task.id);
        await service.pending(task.id);
        await expect(service.getRun(id)).resolves.toBeNull();
        await expect(service.admitExecution(task)).rejects.toMatchObject({ reason: "missing" });
        expect(runTask).not.toHaveBeenCalled();
      } finally {
        service.dispose();
      }
    } finally {
      await core?.dispose();
      core = undefined;
      await owner.close();
    }
  });

  it("shares native revisions across desktop and service edits without local writes", async () => {
    const owner = HostOwnerController.acquire(join(root, "notes"), "headless");
    try {
      const { paths, lease } = await owner.initialize({ mode: "session-only" });
      core = await BackendHostCore.open({
        ...options(paths.baseDir),
        ownerGeneration: lease.generation,
        assertOwnerActive: () => lease.assertActive(),
      });
      expect(() => getSqlite()).toThrow("Managed profiles require native database operations");
      const projectId = HOME_PROJECT_ID;
      const store = nativeProjectNotes();
      const payload = {
        projectId,
        baseRevision: null,
        replacement: { doc: "desktop", todos: [] },
      };
      const saved = await callDatabaseRpc({ name: "dbSetProjectNotes", payload });
      const current = await store.read(projectId);
      expect(current?.revision).toBeTruthy();
      expect(saved).toEqual({ status: "saved", notes: current });
      const updated = await store.compareAndSet({
        ...payload,
        baseRevision: current!.revision!,
        replacement: { doc: "remote", todos: [] },
      });
      expect(updated.status).toBe("saved");
      await expect(callDatabaseRpc({ name: "dbSetProjectNotes", payload })).resolves.toEqual({
        status: "conflict",
        notes: updated.notes,
      });
      await expect(
        store.setLegacy({ projectId, doc: "old", todos: [], updatedAt: "earlier" }),
      ).rejects.toMatchObject({ code: "project_notes_conflict" });
      await expect(
        callDatabaseRpc({ name: "dbGetProjectNotes", payload: { projectId } }),
      ).resolves.toEqual(updated.notes);
      await expect(store.read("gone")).rejects.toMatchObject({ code: "project_not_found" });
    } finally {
      await core?.dispose();
      core = undefined;
      await owner.close();
    }
  });

  it("archives and purges under the managed owner with local writes disabled", async () => {
    const owner = HostOwnerController.acquire(join(root, "housekeeping"), "headless");
    try {
      const { paths, lease } = await owner.initialize({ mode: "session-only" });
      core = await BackendHostCore.open({
        ...options(paths.baseDir),
        ownerGeneration: lease.generation,
        assertOwnerActive: () => lease.assertActive(),
      });
      expect(() => getSqlite()).toThrow("Managed profiles require native database operations");
      const base = { ...testThread(), status: "inactive" as const, projectId: HOME_PROJECT_ID };
      for (const [index, id] of ["archive", "keep", "purge", "blocked", "pending"].entries()) {
        await launchThread(
          {
            ...base,
            id,
            done: true,
            starred: id === "keep",
            archived: !["keep", "archive"].includes(id),
          },
          index,
        );
      }
      withFixtureWriter((db) =>
        db
          .prepare(
            "INSERT INTO checkpoint_revert_operations (operation_key,thread_id,checkpoint_item_id,num_turns,provider_phase,files_phase,truncate_phase,outcome,created_at,updated_at) VALUES ('key','blocked','item',1,'pending','pending','pending','running',1,1)",
          )
          .run(),
      );
      const requests = vi.spyOn(getAsyncDatabaseWrites()!, "executeOp");
      const publications: string[][] = [];
      const errors: unknown[] = [];
      const report = await runThreadHousekeeping({
        now: () => "2026-11-01T00:00:00.000Z",
        getAutoArchiveDoneAfterDays: () => 7,
        runThreadMutation: (_id, fn) => fn(),
        closeThreadConfirmed: async (id) => id !== "pending",
        reportError: (error) => errors.push(error),
        publishThreadsChanged: (ids) => publications.push([...ids]),
      });
      expect(report).toMatchObject({
        archivedThreadIds: ["archive"],
        purgedThreadIds: ["purge"],
        cancelled: false,
        skipped: [
          { threadId: "blocked", reason: "delete_blocked" },
          { threadId: "pending", reason: "retirement_unconfirmed" },
        ],
      });
      expect(errors).toMatchObject([{ code: "CHECKPOINT_REVERT_ACTIVE" }]);
      expect(publications).toEqual([["archive", "purge"]]);
      expect((await readDatabaseAsync("thread", ["archive"]))?.archived).toBe(true);
      expect((await readDatabaseAsync("thread", ["keep"]))?.archived).toBe(false);
      expect(await readDatabaseAsync("thread", ["purge"])).toBeNull();
      expect(await readDatabaseAsync("thread", ["blocked"])).not.toBeNull();
      expect(await readDatabaseAsync("thread", ["pending"])).not.toBeNull();
      expect(requests.mock.calls.map(([op]) => op)).toEqual(
        expect.arrayContaining([
          "inspect_thread_housekeeping",
          "archive_done_threads",
          "select_purge_candidate_thread_ids",
          "delete_thread_reviewed",
          "reclaim_database_space",
        ]),
      );
    } finally {
      await core?.dispose();
      core = undefined;
      await owner.close();
    }
  });

  it("refuses construction without an owned native session before opening SQLite", () => {
    expect(() => Reflect.construct(BackendHostCore, [options()])).toThrow("BackendHostCore.open");
    expect(readdirSync(root)).toEqual(["settings.json"]);
  });

  it("rejects a delayed supervisor reset receipt after replacing the managed profile", async () => {
    const first = HostOwnerController.acquire(join(root, "before"), "headless");
    const next = HostOwnerController.acquire(join(root, "after"), "headless");
    const captured = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const onReset = vi.fn<() => void>();
    let pending: Promise<void> | undefined;
    try {
      const initial = await first.initialize({ mode: "session-only" });
      core = await BackendHostCore.open({
        ...options(initial.paths.baseDir),
        ownerGeneration: initial.lease.generation,
        assertOwnerActive: () => initial.lease.assertActive(),
        onReset,
      });
      const previous = supervisorState.options!;
      const owner = getAsyncDatabaseWrites()!;
      const execute = owner.executeOp.bind(owner);
      vi.spyOn(owner, "executeOp").mockImplementation(async (op, params) => {
        const result = await execute(op, params);
        if (op === "capture_delegated_runs") {
          captured.resolve();
          await release.promise;
        }
        return result;
      });
      pending = Promise.resolve(previous.onReset());
      await captured.promise;
      await core.dispose();
      core = undefined;
      const replacement = await next.initialize({ mode: "session-only" });
      core = await BackendHostCore.open({
        ...options(replacement.paths.baseDir),
        ownerGeneration: replacement.lease.generation,
        assertOwnerActive: () => replacement.lease.assertActive(),
      });
      const writes = vi.spyOn(getAsyncDatabaseWrites()!, "executeOp");
      release.resolve();
      await expect(pending).rejects.toThrow("Native host storage owner changed");
      previous.onEvent({
        type: "thread-state",
        threadId: "stale",
        status: "working",
        attention: "none",
        canResumeWithConfig: true,
        initialInstructionsApplied: true,
      });
      previous.onEvent({ type: "thread-reset", threadId: "stale" });
      await runtimePersistenceController.drainControlOperations();
      expect(() => previous.onExecutionCustodyChanged?.(["stale"])).toThrow(
        "Native host storage owner changed",
      );
      expect(onReset).not.toHaveBeenCalled();
      expect(writes).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await pending?.catch(() => {});
      await core?.dispose();
      core = undefined;
      await next.close();
      await first.close();
    }
  });

  it("waits for a terminal append before recovering its UTF-16 cursor and raw byte offset", async () => {
    const host = HostOwnerController.acquire(join(root, "recovery"), "headless");
    const posted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    try {
      const { paths, lease } = await host.initialize({ mode: "session-only" });
      core = await BackendHostCore.open({
        ...options(paths.baseDir),
        ownerGeneration: lease.generation,
        assertOwnerActive: () => lease.assertActive(),
      });
      expect(() => getSqlite()).toThrow("Managed profiles require native database operations");
      const threadId = "recover";
      await launchThread(
        { ...testThread(), projectId: HOME_PROJECT_ID, id: threadId, presentationMode: "terminal" },
        0,
      );
      const owner = getAsyncDatabaseWrites()!;
      const execute = owner.executeOp.bind(owner);
      const calls = vi.spyOn(owner, "executeOp").mockImplementation(async (op, params) => {
        if (op === "append_thread_terminal_output_v2") {
          posted.resolve();
          await release.promise;
        }
        return execute(op, params);
      });
      const supervisor = supervisorState.options!;
      try {
        supervisor.onEvent({
          type: "thread-output",
          threadId,
          terminalInstanceId: "term",
          data: "X🌐",
          outputLength: 3,
          streamCommit: {
            executionGenerationId: "exec",
            streamGenerationId: "stream",
            scopeKey: threadId,
            rootId: "root",
            highWaterByte: 5,
          },
        });
        const snapshot = supervisor.recoverExecutorSession!(threadId, "exec");
        const watch = core.readTerminalBaseline(threadId);
        await posted.promise;
        expect(calls.mock.calls.some(([op]) => op === "read_terminal_recovery")).toBe(false);
        release.resolve();
        await expect(watch).resolves.toEqual({
          generation: null,
          data: "X🌐",
          fromCursor: 0,
          toCursor: 3,
          processState: "exited",
          terminalSize: null,
        });
        await expect(snapshot).resolves.toMatchObject({
          session: { threadId, scrollback: "X🌐", outputLength: 3 },
          ledger: { highWaterByte: 5, streamGenerationId: "stream", rootId: "root" },
        });
        expect(calls.mock.calls.filter(([op]) => op === "read_terminal_recovery")).toHaveLength(1);
      } finally {
        release.resolve();
      }
    } finally {
      await core?.dispose();
      core = undefined;
      await host.close();
    }
  });

  it("does not misreport a delayed successful usage receipt after closing the profile", async () => {
    const host = HostOwnerController.acquire(join(root, "usage"), "headless");
    const committed = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const errors = vi.spyOn(console, "error");
    try {
      const { paths, lease } = await host.initialize({ mode: "session-only" });
      core = await BackendHostCore.open({
        ...options(paths.baseDir),
        ownerGeneration: lease.generation,
        assertOwnerActive: () => lease.assertActive(),
      });
      expect(() => getSqlite()).toThrow("Managed profiles require native database operations");
      const owner = getAsyncDatabaseWrites()!;
      const execute = owner.executeOp.bind(owner);
      vi.spyOn(owner, "executeOp").mockImplementation(async (op, params) => {
        const result = await execute(op, params);
        if (op === "append_usage_events") {
          committed.resolve();
          await release.promise;
        }
        return result;
      });
      await supervisorState.options!.prepareStartThread!({
        projectLocation: { kind: "posix", path: root },
        config: testThread().config,
        agentKind: testThread().agentKind,
        prompt: "",
        presentationMode: "terminal",
        initialSize: { cols: 80, rows: 24 },
      });
      await core.disposeSupervisor();
      await committed.promise;
      expect(
        inspectFixtureDatabase((db) => db.prepare("SELECT kind FROM usage_events").all()),
      ).toEqual([{ kind: "thread_started" }]);
      await core.dispose();
      core = undefined;
      const generation = getProfileDataGeneration();
      release.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(getProfileDataGeneration()).toBe(generation);
      expect(errors).not.toHaveBeenCalledWith(
        "[backend] runtime usage persistence failed:",
        expect.anything(),
      );
    } finally {
      release.resolve();
      await core?.dispose();
      core = undefined;
      await host.close();
    }
  });

  it("commits an interrupted delegated run before publishing on reset with Node writes disabled", async () => {
    const owner = HostOwnerController.acquire(join(root, "reset"), "headless");
    try {
      const { paths, lease } = await owner.initialize({ mode: "session-only" });
      const observed: SupervisorEvent[] = [];
      core = await BackendHostCore.open({
        ...options(paths.baseDir),
        ownerGeneration: lease.generation,
        assertOwnerActive: () => lease.assertActive(),
        onEvent: (event) => observed.push(event),
      });
      expect(() => getSqlite()).toThrow("Managed profiles require native database operations");
      const threadId = "cold";
      await launchThread({ ...testThread(), projectId: HOME_PROJECT_ID, id: threadId }, 0);
      const supervisor = supervisorState.options!;
      const requests = vi.spyOn(getAsyncDatabaseWrites()!, "executeOp");
      try {
        supervisor.onEvent({
          type: "thread-runtime-event",
          threadId,
          event: {
            type: "item.started",
            threadId,
            itemId: "tool",
            itemType: "tool_call",
            payload: { name: "Delegate", isSubAgent: true, status: "running" },
          },
        });
        await supervisor.onReset();
        expect(requests.mock.calls.map(([op]) => op)).toEqual(
          expect.arrayContaining(["capture_delegated_runs", "settle_delegated_runs"]),
        );
        expect(() => getSqlite()).toThrow("Managed profiles require native database operations");
        expect((await readDatabaseAsync("runtimeItems", [threadId]))[0]).toMatchObject({
          id: "tool",
          state: "completed",
          payload: { status: "error" },
        });
        expect(observed.at(-1)).toMatchObject({
          type: "thread-runtime-events",
          threadId,
          events: [{ type: "item.completed", itemId: "tool" }],
        });
      } finally {
      }
    } finally {
      await core?.dispose();
      core = undefined;
      await owner.close();
    }
  });

  it("orders first delivery, refusal recovery and close with Node writes disabled", async () => {
    const owner = HostOwnerController.acquire(join(root, "evidence"), "headless");
    try {
      const { paths, lease } = await owner.initialize({ mode: "session-only" });
      const observed: SupervisorEvent[] = [];
      core = await BackendHostCore.open({
        ...options(paths.baseDir),
        ownerGeneration: lease.generation,
        assertOwnerActive: () => lease.assertActive(),
        onEvent: (event) => observed.push(event),
      });
      expect(() => getSqlite()).toThrow("Managed profiles require native database operations");
      const threadId = "cold";
      await launchThread({ ...testThread(), projectId: HOME_PROJECT_ID, id: threadId }, 0);
      const supervisor = supervisorState.options!;
      const writer = vi.spyOn(getAsyncDatabaseWrites()!, "executeOp");
      const state = () =>
        inspectFixtureDatabase((db) =>
          db
            .prepare(
              "SELECT epoch,armed,(SELECT count(*) FROM thread_runtime_epoch_touches) AS touches FROM runtime_persistence_epoch",
            )
            .get(),
        );
      expect(state()).toEqual({ epoch: 1, armed: 1, touches: 0 });
      try {
        const first: SupervisorEvent = {
          type: "thread-runtime-event",
          threadId,
          event: { type: "item.started", threadId, itemId: "a", itemType: "assistant_message" },
        };
        const second: SupervisorEvent = {
          type: "thread-runtime-event",
          threadId,
          event: {
            type: "content.delta",
            threadId,
            itemId: "a",
            stream: "assistant_text",
            delta: "ordered",
          },
        };
        supervisor.onEvent(first);
        supervisor.onEvent(second);
        expect(observed).toEqual([]);
        await supervisor.pendingRuntimeIngress!();
        expect(observed).toEqual([first, second]);
        expect(runtimePersistenceController.barrier(threadId)).toMatchObject({
          kind: "degraded",
          errorClass: "retryable",
        });
        expect(state()).toEqual({ epoch: 1, armed: 1, touches: 1 });
        await supervisor.prepareRuntimeLaunch!(threadId);
        expect(writer.mock.calls.filter(([op]) => op === "touch_runtime_threads")).toHaveLength(1);
        await runtimePersistenceController.commitThreadPrefixAsync(threadId);
        expect(
          (await readDatabaseAsync("runtimeItems", [threadId]))[0]?.streams.assistant_text,
        ).toBe("ordered");

        runtimePersistenceController.markDroppedRebase(threadId);
        supervisor.onEvent(second);
        await supervisor.pendingRuntimeIngress!();
        expect(observed).toHaveLength(2);
        const gap = runtimePersistenceController.getThreadRuntimeGapDescriptor(threadId)!;
        expect(gap).toMatchObject({ refusedEvents: 1, reason: "rebase-dropped" });
        await expect(acknowledgeRuntimeThreadGap(threadId, gap.token)).resolves.toMatchObject({
          outcome: "applied",
          notice: { refusedEvents: 1 },
        });
        expect(state()).toEqual({ epoch: 1, armed: 1, touches: 1 });
        // A posted refusal must settle before the current epoch retires.
        runtimePersistenceController.markDroppedRebase(threadId);
        await core.disposeSupervisor();
        expect(state()).toEqual({ epoch: 1, armed: 0, touches: 0 });
        expect(
          inspectFixtureDatabase((db) =>
            db.prepare("SELECT reason FROM thread_runtime_gaps WHERE thread_id=?").get(threadId),
          ),
        ).toEqual({ reason: "rebase-dropped" });
        expect(writer.mock.calls.at(-1)?.[0]).toBe("close_runtime_epoch");
      } finally {
      }
    } finally {
      await core?.dispose();
      core = undefined;
      await owner.close();
    }
  });

  it("retries a failed native refusal during clean close without an application write", async () => {
    const owner = HostOwnerController.acquire(join(root, "refusal"), "headless");
    try {
      const { paths, lease } = await owner.initialize({ mode: "session-only" });
      core = await BackendHostCore.open({
        ...options(paths.baseDir),
        ownerGeneration: lease.generation,
        assertOwnerActive: () => lease.assertActive(),
      });
      expect(() => getSqlite()).toThrow("Managed profiles require native database operations");
      const threadId = "retry";
      await launchThread({ ...testThread(), projectId: HOME_PROJECT_ID, id: threadId }, 0);
      withFixtureWriter((db) =>
        db.exec(
          "CREATE TRIGGER refuse_gap BEFORE INSERT ON thread_runtime_gaps BEGIN SELECT RAISE(ABORT,'gap denied'); END",
        ),
      );
      runtimePersistenceController.markDroppedRebase(threadId);
      await vi.waitFor(() =>
        expect(runtimePersistenceController.durableGapPendingThreadIds()).toContain(threadId),
      );
      withFixtureWriter((db) => db.exec("DROP TRIGGER refuse_gap"));
      try {
        await core.disposeSupervisor();
        expect(runtimePersistenceController.durableGapPendingThreadIds()).toEqual([]);
        expect(
          inspectFixtureDatabase((db) =>
            db.prepare("SELECT reason FROM thread_runtime_gaps WHERE thread_id=?").get(threadId),
          ),
        ).toEqual({ reason: "rebase-dropped" });
        expect(
          inspectFixtureDatabase((db) =>
            db.prepare("SELECT armed FROM runtime_persistence_epoch").get(),
          ),
        ).toEqual({ armed: 0 });
      } finally {
      }
    } finally {
      await core?.dispose();
      core = undefined;
      await owner.close();
    }
  });

  it("commits a snapshot, independent fork and deferred reset with the Node connection read-only", async () => {
    const owner = HostOwnerController.acquire(join(root, "snapshot-owner"), "headless");
    try {
      const { paths, lease } = await owner.initialize({ mode: "session-only" });
      core = await BackendHostCore.open({
        ...options(paths.baseDir),
        ownerGeneration: lease.generation,
        assertOwnerActive: () => lease.assertActive(),
      });
      const source = {
        ...testThread(),
        projectId: HOME_PROJECT_ID,
        status: "idle",
        attention: "none",
      } as const;
      await launchThread(source, 0);
      const published = vi.fn<(event: unknown) => void>();
      const committed = vi.fn<() => void>();
      const command = {
        kind: "fork",
        sourceThreadId: source.id,
        threadId: "copy",
        throughItemId: "a",
        title: "copy",
      } as const;
      try {
        const turns = [
          { startedAt: source.createdAt, endedAt: source.updatedAt, anchorItemId: "a" },
        ];
        await dbReplaceThreadRuntimeSnapshot(
          source.id,
          [
            {
              id: "u",
              type: "user_message",
              state: "completed",
              payload: { content: [{ kind: "text", text: "question" }] },
              streams: {},
            },
            {
              id: "a",
              type: "assistant_message",
              state: "completed",
              streams: { assistant_text: "independent" },
            },
          ],
          turns,
          null,
        );
        await dbForkThread(command, committed);
        expect(committed).toHaveBeenCalledOnce();
        expect(
          persistSupervisorEvent(
            { type: "thread-reset", threadId: source.id },
            { publishDeferredEvent: published },
          ),
        ).toMatchObject({ kind: "withhold" });
        expect(published).not.toHaveBeenCalled();
        await runtimePersistenceController.drainControlOperations();
        expect(published).toHaveBeenCalledExactlyOnceWith({
          type: "thread-reset",
          threadId: source.id,
        });
        expect(await readDatabaseAsync("runtimeItems", [source.id])).toEqual([]);
        expect(await readDatabaseAsync("completedTurns", [source.id])).toEqual([]);
        expect(await readDatabaseAsync("completedTurns", ["copy"])).toEqual(turns);
        expect((await readDatabaseAsync("runtimeItems", ["copy"])).at(-1)?.streams).toEqual({
          assistant_text: "independent",
        });
        expect((await readThreadLaunch("copy")).instructions).toContain("independent");
        await acknowledgeThreadForkInitialInstructions("copy");
        expect((await readThreadLaunch("copy")).instructions).toBeUndefined();
        expect(inspectFixtureDatabase((db) => db.pragma("foreign_key_check"))).toEqual([]);
      } finally {
      }
    } finally {
      await core?.dispose();
      core = undefined;
      await owner.close();
    }
  });

  it("boots with Home and publishes one creation across competing native callers", async () => {
    const owner = HostOwnerController.acquire(join(root, "home-owner"), "headless");
    try {
      const { paths, lease } = await owner.initialize({ mode: "session-only" });
      core = await BackendHostCore.open({
        ...options(paths.baseDir),
        ownerGeneration: lease.generation,
        assertOwnerActive: () => lease.assertActive(),
      });
      expect(() => getSqlite()).toThrow("Managed profiles require native database operations");
      const published = vi.fn<() => void>();
      expect(
        withFixtureWriter(
          (db) => db.prepare("DELETE FROM projects WHERE id = ?").run(HOME_PROJECT_ID).changes,
        ),
      ).toBe(1);
      try {
        const [first, second] = await Promise.all([
          ensureHomeProjectWithPublish(published),
          ensureHomeProjectWithPublish(published),
        ]);
        expect(first).toMatchObject({ id: HOME_PROJECT_ID, name: "Home", disabled: true });
        expect(second).toEqual(first);
        expect(published).toHaveBeenCalledOnce();
      } finally {
      }
    } finally {
      await core?.dispose();
      core = undefined;
      await owner.close();
    }
  });

  it("commits Stop through the native owner before immediate reset and reconciles only journal scopes on reopen", async () => {
    const namespace = join(root, "stop-owner");
    const observed = vi.fn<(event: SupervisorEvent) => void>();
    const acquire = async () => {
      const owner = HostOwnerController.acquire(namespace, "headless");
      try {
        const { paths, lease } = await owner.initialize({ mode: "session-only" });
        core = await BackendHostCore.open({
          ...options(paths.baseDir),
          markLiveThreadsInactiveOnOpen: true,
          ownerGeneration: lease.generation,
          assertOwnerActive: () => lease.assertActive(),
          onEvent: observed,
          onReset: async () => {
            const events = await recoverLiveThreads(await core!.recoveryBlockedThreadIds());
            for (const event of events.inactiveEvents) observed(event);
          },
        });
        return owner;
      } catch (error) {
        await owner.close();
        throw error;
      }
    };
    const owner = await acquire();
    try {
      const thread = testThread();
      await dbRegisterProject(
        {
          id: thread.projectId,
          name: "P",
          location: { kind: "posix", path: "/project" },
          createdAt: thread.createdAt,
        },
        0,
      );
      for (const [index, id] of ["stop", "active", "blocked"].entries())
        await launchThread({ ...thread, id }, index);
      const supervisor = supervisorState.options!;
      const writer = getAsyncDatabaseWrites()!;
      const native = vi.spyOn(writer, "executeOp");
      const stopped = {
        type: "thread-state",
        threadId: "stop",
        status: "working",
        attention: "working",
        canResumeWithConfig: true,
        turnStopRequested: true,
      } as const;
      // Only the hostd connection can commit while the application handle is read-only.
      expect(() => getSqlite()).toThrow("Managed profiles require native database operations");
      try {
        const custody = supervisor.executionCustody!;
        const operation = randomUUID();
        await custody.admitControlledLaunch({
          operationId: operation,
          launch: { threadId: "blocked" },
        });
        // Hold the projection queue so the ambiguous receipt is deterministically
        // superseded before publication, even across independent native commits.
        const release = Promise.withResolvers<void>();
        runtimePersistenceController.enqueueControlOperation({
          describe: "delay projection until retirement commits",
          run: () => release.promise,
        });
        try {
          await custody.transition({ action: "markLaunchAmbiguous", operationId: operation });
          await custody.transition({ action: "dispatchRetirement", operationId: operation });
          await custody.transition({
            action: "completeRetirement",
            operationId: operation,
            proof: {
              executorConfirmed: true,
              kernelEmpty: true,
              resourcesJoined: true,
              launchEffectsFenced: true,
            },
          });
        } finally {
          release.resolve();
        }
        await runtimePersistenceController.drainControlOperations();
        expect(await readDatabaseAsync("thread", ["blocked"])).toMatchObject({
          status: "inactive",
          interruptedTurn: "restart",
        });
        expect(observed).not.toHaveBeenCalledWith(
          expect.objectContaining({ threadId: "blocked", status: "error" }),
        );
        expect(observed).toHaveBeenCalledWith(
          expect.objectContaining({ threadId: "blocked", status: "inactive", errorMessage: "" }),
        );
        supervisor.onEvent({ ...stopped, interruptedTurn: null });
        supervisor.onEvent(stopped);
        await supervisor.confirmThreadStop!("stop");
        expect(
          inspectFixtureDatabase((db) =>
            db.prepare("SELECT interrupted_turn AS marker FROM threads WHERE id = 'stop'").get(),
          ),
        ).toEqual({ marker: "stopped" });
        expect(native).toHaveBeenCalledWith(
          "persist_thread_state",
          expect.objectContaining({ threadId: "stop", turnStopRequested: true }),
        );
        supervisor.onEvent({ ...stopped, interruptedTurn: null });
        await supervisor.onReset();
        expect(native).toHaveBeenCalledWith("mark_live_threads_inactive", expect.anything());
        expect((await readDatabaseAsync("thread", ["stop"]))?.status).toBe("inactive");
        expect((await readDatabaseAsync("thread", ["stop"]))?.interruptedTurn).toBeUndefined();
        expect((await readDatabaseAsync("thread", ["active"]))?.interruptedTurn).toBe("restart");
        expect(observed).toHaveBeenCalledWith(
          expect.objectContaining({ threadId: "stop", status: "inactive", interruptedTurn: null }),
        );
      } finally {
      }
      const journal = supervisor.executionCustody!;
      const operationId = randomUUID();
      await journal.admitControlledLaunch({ operationId, launch: { threadId: "blocked" } });
      await journal.transition({ action: "markOwnerLost", operationId: operationId });
      expect(await journal.recoveryBlockedThreadIds()).toEqual(["blocked"]);
      await runtimePersistenceController.drainControlOperations();
      expect((await readDatabaseAsync("thread", ["blocked"]))?.status).toBe("error");
      withFixtureWriter((db) =>
        db.exec(
          "UPDATE threads SET status='working', interrupted_turn=NULL WHERE id IN ('blocked','active')",
        ),
      );
    } finally {
      await core!.dispose();
      core = undefined;
      await owner.close();
    }
    const next = await acquire();
    try {
      expect(await readDatabaseAsync("thread", ["blocked"])).toMatchObject({
        status: "error",
        errorMessage: expect.stringContaining("custody is unresolved"),
      });
      expect(await readDatabaseAsync("thread", ["active"])).toMatchObject({
        status: "inactive",
        interruptedTurn: "restart",
      });
      expect((await readDatabaseAsync("thread", ["stop"]))?.interruptedTurn).toBeUndefined();
    } finally {
      await core!.dispose();
      core = undefined;
      await next.close();
    }
  });

  it("upgrades the previous schema in hostd, refuses a second owner and survives a desktop-to-server restart", async () => {
    const namespace = join(root, "native-profile");
    const binary = tryResolveHostdBinary();
    if (!binary) throw new Error("Prepare hostd before running the managed host suite.");
    let previous: ReturnType<typeof bindManagedHost> | undefined;
    for (const kind of ["desktop", "headless"] as const) {
      const owner = HostOwnerController.acquire(namespace, kind);
      try {
        const { paths, lease } = await owner.initialize({ mode: "session-only" });
        const profile = options(paths.baseDir);
        const probe = (generation: string, digest = computeDatabaseRegistryDigest()) =>
          spawnSync(
            binary,
            [
              "--managed-stdio-v2",
              paths.baseDir,
              generation,
              String(LATEST_SCHEMA_VERSION),
              digest,
            ],
            { input: "", encoding: "utf8", timeout: 5000 },
          );
        expect(probe("wrong-generation").stderr).toContain("matching namespace lease");
        expect(probe(lease.generation, "wrong-digest").stderr).toContain("registry mismatch");
        expect(readdirSync(paths.baseDir).includes("state.sqlite")).toBe(kind === "headless");
        if (kind === "desktop") {
          initDatabase(profile.dbPath);
          getSqlite().exec("DROP TABLE thread_terminal_stream_ledger");
          setSchema(String(LATEST_SCHEMA_VERSION - 1));
          getSqlite()
            .prepare("INSERT INTO app_state (key,value) VALUES ('fixture-old', 'preserved')")
            .run();
          closeDatabase();
        }
        core = await BackendHostCore.open({
          ...profile,
          ownerGeneration: lease.generation,
          assertOwnerActive: () => lease.assertActive(),
          ...(kind === "desktop" ? { dataFencePath: lease.paths.dataFencePath } : {}),
        });
        expect(() => getSqlite()).toThrow("Managed profiles require native database operations");
        const writer = getAsyncDatabaseWrites();
        expect(writer?.isReady).toBe(true);
        expect(() => bindManagedHost(namespace)).toThrow("does not own");
        const assertPreviousOwnerRefused = async (prev: typeof previous) => {
          if (!prev) return;
          await expect(prev("host.custody", {})).rejects.toThrow("no longer active");
        };
        const assertDesktopFenceHeld = (fencePath: string, hostCore: BackendHostCore) => {
          expect(() => HostDataFence.acquire(fencePath)).toThrow(HostDataFenceInUseError);
          hostCore.getDataCustody()!.assertActive();
        };
        await assertPreviousOwnerRefused(previous);
        const invoke = bindManagedHost(paths.baseDir);
        previous = invoke;
        const anyWriterGeneration = expect.any(String) as string;
        await expect(invoke("host.custody", {})).resolves.toMatchObject({
          ownerGeneration: lease.generation,
          writerGeneration:
            kind === "desktop" ? core.getDataCustody()!.generation : anyWriterGeneration,
          fencingEpoch: expect.any(Number),
        });
        await expect(invoke("host.invalid", {})).rejects.toMatchObject({ code: "host-refused" });
        expect(() => HostDataFence.acquire(lease.paths.dataFencePath)).toThrow(
          "held by the backend",
        );
        expect(probe(lease.generation).stderr).toContain("held by another owner");
        const read = (key: string) =>
          inspectFixtureDatabase((db) =>
            db.prepare("SELECT value FROM app_state WHERE key = ?").get(key),
          );
        expect(read("schema_version")).toEqual({ value: String(LATEST_SCHEMA_VERSION) });
        expect(
          inspectFixtureDatabase((db) =>
            db.prepare("SELECT count(*) AS entries FROM thread_terminal_stream_ledger").get(),
          ),
        ).toEqual({ entries: 0 });
        expect(read("fixture-old")).toEqual({ value: "preserved" });
        if (kind === "desktop")
          await writer!.executeOp("set_state", { key: "fixture-new", value: "native" });
        expect(read("fixture-new")).toEqual({ value: "native" });
        const thread = testThread();
        if (kind === "desktop") {
          await dbRegisterProject(
            {
              id: thread.projectId,
              name: "Project",
              location: { kind: "posix", path: "/repo" },
              createdAt: thread.createdAt,
            },
            0,
          );
          await launchThread(thread, 0);
        }
        const before = kind === "desktop" ? [] : ["desktop tail"];
        expect(() => getSqlite()).toThrow("Managed profiles require native database operations");
        const activity = dbGetThread(thread.id, "activity");
        expect(activity).toMatchObject({
          agentKind: thread.agentKind,
          projectId: thread.projectId,
        });
        expect(activity).not.toHaveProperty("config");
        const messages = async () =>
          (await readDatabaseAsync("runtimeItems", [thread.id])).map(
            (row) => row.streams.assistant_text,
          );
        expect(await messages()).toEqual(before);
        const write = vi.spyOn(writer!, "writeSingle");
        const item = { threadId: thread.id, itemId: kind };
        const delta = kind + " tail";
        await supervisorState.options!.prepareRuntimeLaunch!(thread.id);
        const tailAdmission = applyRuntimeEvents(thread.id, [
          { ...item, type: "item.started", itemType: "assistant_message" },
          { ...item, type: "content.delta", stream: "assistant_text", delta },
          { type: "turn.completed", threadId: thread.id, turnId: kind, state: "completed" },
        ]);
        expect(tailAdmission.kind).toBe("accepted");
        await core.disposeSupervisor();
        expect(write).toHaveBeenCalledOnce();
        expect(getAsyncDatabaseWrites()).toBeNull();
        if (kind === "desktop") assertDesktopFenceHeld(lease.paths.dataFencePath, core);
        expect(
          inspectFixtureDatabase((db) =>
            dbReadThreadRuntimeItems(thread.id, db).map((row) => row.streams.assistant_text),
          ),
        ).toEqual([...before, delta]);
        // Closing the owner drains the final transcript and the canonical
        // usage records together. Both are readable after process exit.
        expect(
          inspectFixtureDatabase((db) =>
            db.prepare("SELECT provider,model,mode FROM usage_events WHERE kind='turn'").all(),
          ),
        ).toEqual(
          Array.from({ length: before.length + 1 }, () => ({
            provider: thread.agentKind,
            model: thread.config.model,
            mode: "chat",
          })),
        );
      } finally {
        await core?.dispose();
        core = undefined;
        await owner.close();
      }
      expect(getAsyncDatabaseWrites()).toBeNull();
      expect(readdirSync(owner.lease.paths.dataRoot)).not.toContain(".host-owner.json");
    }
  });

  it("headless settings require both the real outer lease and the live Core callback", async () => {
    const owner = HostOwnerController.acquire(join(root, "namespace"), "headless");
    const runtime = await owner.initialize({ mode: "session-only" });
    let headless: Awaited<ReturnType<typeof composeHeadlessSettingsAuthority>> | undefined;
    try {
      core = new OfflineBackendHostCore(options(runtime.paths.baseDir));
      const host = core;
      configureSettingsTestManagedHost(runtime.lease.paths.dataRoot);
      managedSettingsFixture.enabled = true;
      headless = await composeHeadlessSettingsAuthority(runtime, {
        assertPreparedDatabaseForWrite: () =>
          host.assertPreparedDatabaseForWrite(runtime.paths.baseDir),
        readProject: () => null,
        writeProject: async () => {},
        projectsChanged: () => {},
      });
      expect(core.getDataCustody()).toBeNull();
      expect(() => HostOwnerController.acquire(join(root, "namespace"), "desktop")).toThrow(
        HostRootInUseError,
      );
      await expect(headless.editSettingsField("themeMode", () => "light")).resolves.toMatchObject({
        status: "committed",
      });
      setSchema("malformed");
      await expect(headless.editSettingsField("themeMode", () => "dark")).rejects.toThrow(
        admission.PreparedDatabaseUnavailableError,
      );
      setSchema(String(LATEST_SCHEMA_VERSION));
      runtime.lease.release();
      expect(() => host.assertPreparedDatabaseForWrite(runtime.paths.baseDir)).not.toThrow();
      await expect(headless.editSettingsField("themeMode", () => "dark")).rejects.toThrow(
        "no longer active",
      );
      expect(readSharedSettingsFile(runtime.paths.settingsPath).themeMode).toBe("light");
    } finally {
      await headless?.dispose();
      managedSettingsFixture.enabled = false;
      await core?.dispose();
      await owner.close();
    }
  });
});

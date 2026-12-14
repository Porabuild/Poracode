import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project, Thread } from "@/shared/contracts";
import * as database from "@/host/db";
import * as asyncWrites from "./asyncWrites";
import { nativeProjectNotes } from "./nativeProjectNotes";
import { callDatabaseRpc } from "./databaseRpc";
import * as deletedThreadNotifications from "./deletedThreadNotifications";
import * as mainCreatedThreads from "./mainCreatedThreads.testFixtures";
import * as projectThreadChanges from "./projectThreadChanges";
import * as runtimeItems from "./runtimeItems";
import * as runtimePersistenceRuntime from "./runtimePersistenceRuntime";

const project: Project = {
  id: "project-1",
  name: "Project",
  location: { kind: "posix", path: "/repo" },
  createdAt: "2026-01-01T00:00:00.000Z",
};

const thread = {
  id: "thread-1",
  projectId: project.id,
  title: "Thread",
  agentKind: "claude",
  config: {},
  status: "inactive",
  attention: "none",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
} as unknown as Thread;

const legacyNotes = {
  projectId: project.id,
  doc: null,
  todos: [],
  updatedAt: "2026-01-02T00:00:00.000Z",
};

const guardedNotes = {
  projectId: project.id,
  baseRevision: "revision-1" as string | null,
  replacement: { doc: null, todos: [] },
};

const savedNotes = {
  ...legacyNotes,
  revision: "revision-2",
};

let events: string[];

function mockRoutedWriter(result: unknown = null) {
  const executeOp = vi.fn<(op: string, params: Record<string, unknown>) => Promise<unknown>>(
    async (op) => {
      events.push("writer:" + op);
      return result;
    },
  );
  vi.spyOn(asyncWrites, "getAsyncDatabaseWrites").mockReturnValue({
    isReady: true,
    executeOp,
  } as unknown as NonNullable<ReturnType<typeof asyncWrites.getAsyncDatabaseWrites>>);
  return executeOp;
}

function recordSideEffects(): void {
  vi.spyOn(deletedThreadNotifications, "notifyThreadsDeleted").mockImplementation((threadIds) => {
    events.push(`threads-deleted:${threadIds.join(",")}`);
  });
  vi.spyOn(runtimeItems, "dbDiscardThreadRuntimeWrites").mockImplementation((threadId) => {
    events.push(`discard-runtime:${threadId}`);
  });
  vi.spyOn(runtimePersistenceRuntime, "forgetRuntimeThreadDurableGap").mockImplementation(
    (threadId) => {
      events.push(`forget-gap:${threadId}`);
    },
  );
  vi.spyOn(mainCreatedThreads, "forgetMainCreatedThread").mockImplementation((threadId) => {
    events.push(`forget-main:${threadId}`);
  });
  vi.spyOn(projectThreadChanges, "notifyProjectThreadDataChanged").mockImplementation(() => {
    events.push("notify-project-thread-data");
  });
}

beforeEach(() => {
  events = [];
  vi.spyOn(database, "dbRegisterProject").mockImplementation(async () => {
    events.push("sync:upsert_project");
    return null;
  });
  vi.spyOn(database, "dbUpsertThread").mockImplementation(async () => {
    events.push("sync:upsert_thread");
  });
  vi.spyOn(database, "dbDeleteThread").mockImplementation(async () => {
    events.push("sync:delete_thread");
  });
  vi.spyOn(database, "dbDeleteProject").mockImplementation(async () => {
    events.push("sync:delete_project");
  });
  vi.spyOn(database, "dbGetThreads").mockReturnValue([
    thread,
    { ...thread, id: "thread-2", projectId: "project-2" },
    { ...thread, id: "thread-3" },
  ]);
  recordSideEffects();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Cluster 1 write RPCs with a ready Rust writer", () => {
  it("saves snapshots in order across a native pre-delete capture", async () => {
    const execute = mockRoutedWriter({ deletedIds: [], repaired: false });
    execute.mockResolvedValueOnce({
      deletedIds: ["thread-1"],
      repaired: true,
    });
    const first = callDatabaseRpc({
      name: "dbSyncAll",
      payload: { projects: [project], threads: [], viewJson: "first" },
    });
    const second = callDatabaseRpc({
      name: "dbSyncChanges",
      payload: {
        projects: [],
        threads: [],
        deletedProjectIds: [],
        deletedThreadIds: [],
        viewJson: "second",
      },
    });
    await expect(Promise.all([first, second])).resolves.toEqual([true, undefined]);
    expect(execute.mock.calls.map(([op, params]) => [op, params.viewJson])).toEqual([
      ["sync_all", "first"],
      ["sync_changes", "second"],
    ]);
    expect(events).toEqual([
      "threads-deleted:thread-1",
      "discard-runtime:thread-1",
      "notify-project-thread-data",
      "writer:sync_changes",
      "threads-deleted:",
    ]);
  });

  it("never publishes a refused mirror or replays it through SQLite", async () => {
    const execute = mockRoutedWriter({ deletedIds: [], repaired: false });
    execute.mockRejectedValueOnce(new Error("constraint"));
    const payload = { projects: [project], threads: [], viewJson: "first" };
    await expect(callDatabaseRpc({ name: "dbSyncAll", payload })).rejects.toThrow("constraint");
    expect(events).toEqual([]);
    await expect(callDatabaseRpc({ name: "dbSyncAll", payload })).resolves.toBe(false);
  });

  it("reads window state from Rust without a worker pool", async () => {
    const executeOp = vi
      .fn<() => Promise<Record<string, string>>>()
      .mockResolvedValue({ "window-bounds": "saved" });
    vi.spyOn(asyncWrites, "getAsyncDatabaseWrites").mockReturnValue({
      isReady: true,
      executeOp,
    } as unknown as NonNullable<ReturnType<typeof asyncWrites.getAsyncDatabaseWrites>>);
    await expect(callDatabaseRpc({ name: "dbGetState", payload: "window-bounds" })).resolves.toBe(
      "saved",
    );
    expect(executeOp).toHaveBeenCalledWith("read_state_keys", { keys: ["window-bounds"] });
  });

  it("routes set_state and skips the sync writer", async () => {
    const execute = mockRoutedWriter();

    await expect(
      callDatabaseRpc({ name: "dbSetState", payload: { key: "window-bounds", value: "{}" } }),
    ).resolves.toBeUndefined();

    expect(execute).toHaveBeenCalledExactlyOnceWith("set_state", {
      key: "window-bounds",
      value: "{}",
    });
    expect(events).toEqual(["writer:set_state"]);
  });

  it("routes upsert_project and still notifies project/thread data", async () => {
    const execute = mockRoutedWriter();

    await expect(
      callDatabaseRpc({ name: "dbUpsertProject", payload: project }),
    ).resolves.toBeUndefined();

    expect(execute).toHaveBeenCalledExactlyOnceWith("upsert_project", { project, sortOrder: 0 });
    expect(events).toEqual(["writer:upsert_project", "notify-project-thread-data"]);
  });

  it("routes the replica upsert_thread and still notifies project/thread data", async () => {
    const execute = mockRoutedWriter();

    await expect(
      callDatabaseRpc({ name: "dbUpsertThread", payload: thread }),
    ).resolves.toBeUndefined();

    expect(execute).toHaveBeenCalledExactlyOnceWith("upsert_thread", {
      thread,
      sortOrder: 0,
      replica: true,
    });
    expect(events).toEqual(["writer:upsert_thread", "notify-project-thread-data"]);
  });

  it("reads run history through the bound native schedule ledger", async () => {
    const execute = mockRoutedWriter([]);
    await expect(
      callDatabaseRpc({ name: "getScheduleRuns", payload: { id: "schedule-1" } }),
    ).resolves.toEqual([]);
    expect(execute).toHaveBeenCalledExactlyOnceWith("read_schedule_runs", {
      scheduleId: "schedule-1",
    });
  });

  it("reads Project Notes only through the current native owner", async () => {
    const execute = mockRoutedWriter(savedNotes);
    await expect(
      callDatabaseRpc({ name: "dbGetProjectNotes", payload: { projectId: project.id } }),
    ).resolves.toEqual(savedNotes);
    expect(execute).toHaveBeenCalledExactlyOnceWith("read_project_notes", {
      projectId: project.id,
      requireProject: false,
    });
    expect(events).toEqual(["writer:read_project_notes"]);
  });

  it("rejects late Notes edits and reads across a profile change", async () => {
    const original = mockRoutedWriter(savedNotes);
    const store = nativeProjectNotes();
    const read = store.read(project.id);
    const replacement = mockRoutedWriter();
    await expect(read).rejects.toThrow("Native host changed");
    await expect(store.compareAndSet(guardedNotes)).rejects.toThrow("Native host unavailable");
    expect(original).toHaveBeenCalledExactlyOnceWith("read_project_notes", {
      projectId: project.id,
      requireProject: true,
    });
    expect(replacement).not.toHaveBeenCalled();
  });

  it("refuses mismatched Project Notes receipts", async () => {
    mockRoutedWriter({ status: "saved", notes: { ...savedNotes, projectId: "another" } });
    await expect(
      callDatabaseRpc({ name: "dbSetProjectNotes", payload: guardedNotes }),
    ).rejects.toThrow("Invalid Project Notes receipt");
  });

  it("routes the legacy set_project_notes write", async () => {
    const execute = mockRoutedWriter();

    await expect(
      callDatabaseRpc({ name: "dbSetProjectNotes", payload: legacyNotes }),
    ).resolves.toBeUndefined();

    expect(execute).toHaveBeenCalledExactlyOnceWith("set_project_notes", { notes: legacyNotes });
    expect(events).toEqual(["writer:set_project_notes"]);
  });

  it("routes compare_and_set_project_notes and returns the writer result", async () => {
    const execute = mockRoutedWriter({ status: "saved", notes: savedNotes });

    await expect(
      callDatabaseRpc({ name: "dbSetProjectNotes", payload: guardedNotes }),
    ).resolves.toEqual({ status: "saved", notes: savedNotes });

    expect(execute).toHaveBeenCalledExactlyOnceWith("compare_and_set_project_notes", guardedNotes);
    expect(events).toEqual(["writer:compare_and_set_project_notes"]);
  });

  it("captures a thread before native deletion and publishes only after commit", async () => {
    const execute = mockRoutedWriter({ deletedIds: [thread.id] });
    await expect(
      callDatabaseRpc({ name: "dbDeleteThread", payload: { threadId: thread.id } }),
    ).resolves.toBeUndefined();
    expect(execute.mock.calls).toEqual([
      ["delete_thread_reviewed", { threadId: thread.id }, expect.any(Function)],
    ]);
    expect(events).toEqual([
      "writer:delete_thread_reviewed",
      "threads-deleted:thread-1",
      "discard-runtime:thread-1",
      "forget-gap:thread-1",
      "notify-project-thread-data",
    ]);
  });

  it("uses the committed cascade, including late members, before newer upserts", async () => {
    const execute = mockRoutedWriter({ deletedIds: [thread.id, "late"] });
    const deletion = callDatabaseRpc({
      name: "dbDeleteProject",
      payload: { projectId: project.id },
    });
    const create = callDatabaseRpc({ name: "dbUpsertProject", payload: project });
    await Promise.all([deletion, create]);
    expect(database.dbGetThreads).not.toHaveBeenCalled();
    expect(execute).toHaveBeenNthCalledWith(
      1,
      "delete_project_reviewed",
      {
        projectId: project.id,
      },
      expect.any(Function),
    );
    expect(events).toEqual([
      "writer:delete_project_reviewed",
      "threads-deleted:thread-1,late",
      "discard-runtime:thread-1",
      "forget-gap:thread-1",
      "discard-runtime:late",
      "forget-gap:late",
      "notify-project-thread-data",
      "writer:upsert_project",
      "notify-project-thread-data",
    ]);
  });

  it("surfaces an active revert claimed during capture without publishing a delete", async () => {
    const execute = mockRoutedWriter({ blockedIds: [thread.id], operationKeys: ["running"] });
    await expect(
      callDatabaseRpc({ name: "dbDeleteProject", payload: { projectId: project.id } }),
    ).rejects.toMatchObject({
      code: "CHECKPOINT_REVERT_ACTIVE",
      threadIds: [thread.id],
      operationKeys: ["running"],
    });
    expect(events).toEqual(["writer:delete_project_reviewed"]);
  });
});

describe("renderer writes require the native owner", () => {
  it("never replays a write against an offline SQLite connection", async () => {
    vi.spyOn(asyncWrites, "getAsyncDatabaseWrites").mockReturnValue(null);
    const calls = [
      { name: "dbSetState", payload: { key: "window-bounds", value: "{}" } },
      { name: "dbUpsertProject", payload: project },
      { name: "dbUpsertThread", payload: thread },
      { name: "getScheduleRuns", payload: { id: "schedule-1" } },
      { name: "dbGetProjectNotes", payload: { projectId: project.id } },
      { name: "dbSetProjectNotes", payload: legacyNotes },
      { name: "dbSetProjectNotes", payload: guardedNotes },
      { name: "dbDeleteThread", payload: { threadId: thread.id } },
      { name: "dbDeleteProject", payload: { projectId: project.id } },
      { name: "appendUsageEvents", payload: { events: [] } },
      { name: "dbSyncAll", payload: { projects: [], threads: [], viewJson: "{}" } },
      {
        name: "dbSyncChanges",
        payload: {
          projects: [],
          threads: [],
          deletedProjectIds: [],
          deletedThreadIds: [],
          viewJson: "{}",
        },
      },
    ] satisfies Parameters<typeof callDatabaseRpc>[0][];
    for (const call of calls)
      await expect(callDatabaseRpc(call)).rejects.toThrow("Native host unavailable");
    expect(events).toEqual([]);
  });

  it("rejects queued snapshots when the profile changes before dispatch", async () => {
    const original = mockRoutedWriter();
    const pending = callDatabaseRpc({
      name: "dbSyncAll",
      payload: { projects: [], threads: [], viewJson: "{}" },
    });
    const replacement = mockRoutedWriter();
    await expect(pending).rejects.toThrow("Native host changed");
    expect(original).not.toHaveBeenCalled();
    expect(replacement).not.toHaveBeenCalled();
  });

  it("never publishes a stale capture receipt into a replacement profile", async () => {
    const original = mockRoutedWriter();
    const receipt = Promise.withResolvers<unknown>();
    original.mockReturnValueOnce(receipt.promise);
    const pending = callDatabaseRpc({
      name: "dbSyncAll",
      payload: { projects: [], threads: [], viewJson: "{}" },
    });
    await Promise.resolve();
    expect(original).toHaveBeenCalledOnce();
    const replacement = mockRoutedWriter();
    receipt.resolve({ deletedIds: [thread.id] });
    await expect(pending).rejects.toThrow("Native host changed");
    expect(events).toEqual([]);
    expect(replacement).not.toHaveBeenCalled();
  });
});

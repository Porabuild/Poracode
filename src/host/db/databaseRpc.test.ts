import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project, Thread } from "@/shared/contracts";
import * as database from "@/host/db";
import * as asyncWrites from "./asyncWrites";
import { callDatabaseRpc } from "./databaseRpc";
import * as checkpointReverts from "./checkpointRevertOperations";
import * as deletedThreadNotifications from "./deletedThreadNotifications";
import * as mainCreatedThreads from "./mainCreatedThreads";
import * as memoryDeleteHook from "./memoryDeleteHook";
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

function mockRoutedWriter(result: unknown = null): void {
  vi.spyOn(asyncWrites, "isAsyncDatabaseWritesReady").mockReturnValue(true);
  vi.spyOn(asyncWrites, "tryExecuteAsyncDatabaseOp").mockImplementation(async (op) => {
    events.push(`writer:${op}`);
    return { routed: true, result };
  });
}

function mockNoWriter(): void {
  vi.spyOn(asyncWrites, "isAsyncDatabaseWritesReady").mockReturnValue(false);
  vi.spyOn(asyncWrites, "tryExecuteAsyncDatabaseOp").mockResolvedValue({ routed: false });
}

function recordSideEffects(): void {
  vi.spyOn(checkpointReverts, "dbAssertNoRunningCheckpointRevert").mockImplementation(
    (threadIds) => {
      events.push(`assert-revert:${threadIds.join(",")}`);
    },
  );
  vi.spyOn(memoryDeleteHook, "notifyMemoryThreadDeleting").mockImplementation((threadId) => {
    events.push(`memory-deleting:${threadId}`);
  });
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
  vi.spyOn(database, "dbSetState").mockImplementation(() => {
    events.push("sync:set_state");
  });
  vi.spyOn(database, "dbUpsertProject").mockImplementation(() => {
    events.push("sync:upsert_project");
  });
  vi.spyOn(database, "dbUpsertReplicaThread").mockImplementation(() => {
    events.push("sync:upsert_thread");
  });
  vi.spyOn(database, "dbDeleteThread").mockImplementation(() => {
    events.push("sync:delete_thread");
  });
  vi.spyOn(database, "dbDeleteProject").mockImplementation(() => {
    events.push("sync:delete_project");
  });
  vi.spyOn(database, "dbSetProjectNotes").mockImplementation(() => {
    events.push("sync:set_project_notes");
  });
  vi.spyOn(database, "dbCompareAndSetProjectNotes").mockImplementation((input) => {
    events.push("sync:compare_and_set_project_notes");
    return { status: "saved", notes: { ...savedNotes, baseRevision: input.baseRevision } };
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
  it("routes set_state and skips the sync writer", async () => {
    mockRoutedWriter();
    const tryExecute = vi.spyOn(asyncWrites, "tryExecuteAsyncDatabaseOp");

    await expect(
      callDatabaseRpc({ name: "dbSetState", payload: { key: "window-bounds", value: "{}" } }),
    ).resolves.toBeUndefined();

    expect(tryExecute).toHaveBeenCalledExactlyOnceWith("set_state", {
      key: "window-bounds",
      value: "{}",
    });
    expect(events).toEqual(["writer:set_state"]);
  });

  it("routes upsert_project and still notifies project/thread data", async () => {
    mockRoutedWriter();

    await expect(
      callDatabaseRpc({ name: "dbUpsertProject", payload: project }),
    ).resolves.toBeUndefined();

    expect(asyncWrites.tryExecuteAsyncDatabaseOp).toHaveBeenCalledExactlyOnceWith(
      "upsert_project",
      { project, sortOrder: 0 },
    );
    expect(events).toEqual(["writer:upsert_project", "notify-project-thread-data"]);
  });

  it("routes the replica upsert_thread and still notifies project/thread data", async () => {
    mockRoutedWriter();

    await expect(
      callDatabaseRpc({ name: "dbUpsertThread", payload: thread }),
    ).resolves.toBeUndefined();

    expect(asyncWrites.tryExecuteAsyncDatabaseOp).toHaveBeenCalledExactlyOnceWith("upsert_thread", {
      thread,
      sortOrder: 0,
      replica: true,
    });
    expect(events).toEqual(["writer:upsert_thread", "notify-project-thread-data"]);
  });

  it("routes the legacy set_project_notes write", async () => {
    mockRoutedWriter();

    await expect(
      callDatabaseRpc({ name: "dbSetProjectNotes", payload: legacyNotes }),
    ).resolves.toBeUndefined();

    expect(asyncWrites.tryExecuteAsyncDatabaseOp).toHaveBeenCalledExactlyOnceWith(
      "set_project_notes",
      { notes: legacyNotes },
    );
    expect(events).toEqual(["writer:set_project_notes"]);
  });

  it("routes compare_and_set_project_notes and returns the writer result", async () => {
    mockRoutedWriter({ status: "saved", notes: savedNotes });

    await expect(
      callDatabaseRpc({ name: "dbSetProjectNotes", payload: guardedNotes }),
    ).resolves.toEqual({ status: "saved", notes: savedNotes });

    expect(asyncWrites.tryExecuteAsyncDatabaseOp).toHaveBeenCalledExactlyOnceWith(
      "compare_and_set_project_notes",
      guardedNotes,
    );
    expect(events).toEqual(["writer:compare_and_set_project_notes"]);
  });

  it("routes delete_thread after the pre-delete notice and before the postcommit effects", async () => {
    mockRoutedWriter();

    await expect(
      callDatabaseRpc({ name: "dbDeleteThread", payload: { threadId: thread.id } }),
    ).resolves.toBeUndefined();

    expect(asyncWrites.tryExecuteAsyncDatabaseOp).toHaveBeenCalledExactlyOnceWith("delete_thread", {
      threadId: thread.id,
    });
    expect(events).toEqual([
      `assert-revert:${thread.id}`,
      `memory-deleting:${thread.id}`,
      "writer:delete_thread",
      `threads-deleted:${thread.id}`,
      `discard-runtime:${thread.id}`,
      `forget-gap:${thread.id}`,
      `forget-main:${thread.id}`,
      "notify-project-thread-data",
    ]);
  });

  it("routes delete_project and keeps the cascaded thread announcements", async () => {
    mockRoutedWriter();

    await expect(
      callDatabaseRpc({ name: "dbDeleteProject", payload: { projectId: project.id } }),
    ).resolves.toBeUndefined();

    expect(asyncWrites.tryExecuteAsyncDatabaseOp).toHaveBeenCalledExactlyOnceWith(
      "delete_project",
      {
        projectId: project.id,
      },
    );
    expect(events).toEqual([
      `assert-revert:${thread.id},thread-3`,
      `memory-deleting:${thread.id}`,
      `memory-deleting:thread-3`,
      "writer:delete_project",
      `threads-deleted:${thread.id},thread-3`,
      `discard-runtime:${thread.id}`,
      `forget-gap:${thread.id}`,
      "discard-runtime:thread-3",
      `forget-gap:thread-3`,
      "notify-project-thread-data",
    ]);
  });
});

describe("Cluster 1 write RPCs without a ready Rust writer", () => {
  it("falls back to the sync set_state write", async () => {
    mockNoWriter();

    await expect(
      callDatabaseRpc({ name: "dbSetState", payload: { key: "window-bounds", value: "{}" } }),
    ).resolves.toBeUndefined();

    expect(database.dbSetState).toHaveBeenCalledExactlyOnceWith("window-bounds", "{}");
    expect(events).toEqual(["sync:set_state"]);
  });

  it("falls back to the sync upsert_project write without notifying", async () => {
    mockNoWriter();

    await expect(
      callDatabaseRpc({ name: "dbUpsertProject", payload: project }),
    ).resolves.toBeUndefined();

    expect(database.dbUpsertProject).toHaveBeenCalledExactlyOnceWith(project, 0);
    expect(events).toEqual(["sync:upsert_project"]);
  });

  it("falls back to the sync replica thread upsert without notifying", async () => {
    mockNoWriter();

    await expect(
      callDatabaseRpc({ name: "dbUpsertThread", payload: thread }),
    ).resolves.toBeUndefined();

    expect(database.dbUpsertReplicaThread).toHaveBeenCalledExactlyOnceWith(thread, 0);
    expect(events).toEqual(["sync:upsert_thread"]);
  });

  it("falls back to the sync legacy notes write", async () => {
    mockNoWriter();

    await expect(
      callDatabaseRpc({ name: "dbSetProjectNotes", payload: legacyNotes }),
    ).resolves.toBeUndefined();

    expect(database.dbSetProjectNotes).toHaveBeenCalledExactlyOnceWith(legacyNotes);
    expect(events).toEqual(["sync:set_project_notes"]);
  });

  it("falls back to the sync guarded notes write", async () => {
    mockNoWriter();

    await expect(
      callDatabaseRpc({ name: "dbSetProjectNotes", payload: guardedNotes }),
    ).resolves.toMatchObject({ status: "saved" });

    expect(database.dbCompareAndSetProjectNotes).toHaveBeenCalledExactlyOnceWith(guardedNotes);
    expect(events).toEqual(["sync:compare_and_set_project_notes"]);
  });

  it("falls back to the sync delete_thread without publishing delete effects twice", async () => {
    mockNoWriter();

    await expect(
      callDatabaseRpc({ name: "dbDeleteThread", payload: { threadId: thread.id } }),
    ).resolves.toBeUndefined();

    expect(database.dbDeleteThread).toHaveBeenCalledExactlyOnceWith(thread.id);
    expect(events).toEqual(["sync:delete_thread"]);
  });

  it("falls back to the sync delete_project without publishing delete effects twice", async () => {
    mockNoWriter();

    await expect(
      callDatabaseRpc({ name: "dbDeleteProject", payload: { projectId: project.id } }),
    ).resolves.toBeUndefined();

    expect(database.dbDeleteProject).toHaveBeenCalledExactlyOnceWith(project.id);
    expect(events).toEqual(["sync:delete_project"]);
  });

  it("falls back once when a ready writer disappears before taking the op", async () => {
    vi.spyOn(asyncWrites, "isAsyncDatabaseWritesReady").mockReturnValue(true);
    vi.spyOn(asyncWrites, "tryExecuteAsyncDatabaseOp").mockResolvedValue({ routed: false });

    await expect(
      callDatabaseRpc({ name: "dbUpsertProject", payload: project }),
    ).resolves.toBeUndefined();

    expect(database.dbUpsertProject).toHaveBeenCalledExactlyOnceWith(project, 0);
    expect(events).toEqual(["sync:upsert_project"]);
  });
});

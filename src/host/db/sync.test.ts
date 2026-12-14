import "@/host/db/nativeReads.testFixtures";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PrWatch, Project, Thread } from "@/shared/contracts";
import { closeDatabase, initDatabase } from "./connection";
import {
  createClosedDatabaseTemplate,
  type ClosedDatabaseTemplate,
} from "./migratedDatabase.testFixtures";
import { dbGetProjects, dbGetState, dbGetThread, dbGetThreads } from "./projectsThreads.testFixtures";
import { dbSetState } from "./appState.testFixtures";
import { dbRetargetThread, dbUpsertThread } from "./threadWrites.testFixtures";
import { dbDeleteProject, dbUpsertProject } from "./projectWrites.testFixtures";
import { dbApplyThreadRuntimeEvents, dbGetThreadRuntimeItems } from "./runtimeItems";
import { dbSyncAll, dbSyncChanges } from "./sync.testFixtures";
import { startManagedDatabase, closeAsyncDatabaseWrites } from "./asyncWrites";
import { resolveHostDbWriterBinary } from "./rustWriter";
import { callDatabaseRpc } from "./databaseRpc";
import { dbGetProjectNotes, dbSetProjectNotes } from "./notes.testFixtures";
import { dbGetPrWatch, dbGetPrWatches } from "./prWatches.testFixtures";
import { dbUpsertPrWatch } from "./prWatches.testFixtures";

const serverNativeBinding = join(process.cwd(), "dist", "server-native", "better_sqlite3.node");
let nativeBindingEnv: string | undefined;
let sqliteAvailable = true;
try {
  new Database(":memory:").close();
} catch {
  if (existsSync(serverNativeBinding)) {
    nativeBindingEnv = serverNativeBinding;
  } else {
    sqliteAvailable = false;
  }
}

const project: Project = {
  id: "project-1",
  name: "Test project",
  location: { kind: "posix", path: "/tmp/project" },
  createdAt: "2026-01-01T00:00:00.000Z",
};

function remoteStartedThread(): Thread {
  return {
    id: "thread-remote",
    projectId: project.id,
    title: "Started from a remote client",
    agentKind: "claude",
    config: { model: "claude-opus-5" },
    status: "launching",
    attention: "none",
    canResumeWithConfig: false,
    archived: false,
    done: false,
    starred: false,
    presentationMode: "gui",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function persistLaunchUserMessage(threadId: string): void {
  dbApplyThreadRuntimeEvents(threadId, [
    { type: "turn.started", threadId, turnId: "turn-1" },
    {
      type: "item.started",
      threadId,
      itemId: "user-1",
      itemType: "user_message",
      payload: { content: [{ kind: "text", text: "fix the sidebar" }] },
    },
    { type: "item.completed", threadId, itemId: "user-1" },
  ]);
}

describe.skipIf(!sqliteAvailable)("dbSyncAll thread ownership", () => {
  let dir: string;

  let template: ClosedDatabaseTemplate;

  beforeAll(() => {
    template = createClosedDatabaseTemplate(nativeBindingEnv);
    return () => template.cleanup();
  });

  beforeEach(() => {
    if (nativeBindingEnv) {
      process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
    }
    dir = mkdtempSync(join(tmpdir(), "poracode-sync-db-test-"));
    initDatabase(template.copyInto(dir));
    dbUpsertProject(project, 0);
  });

  afterEach(() => {
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
    delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
  });

  it("keeps a main-created thread (and its launch transcript) that the renderer has not mirrored yet", async () => {
    dbUpsertThread(remoteStartedThread(), 0);
    persistLaunchUserMessage("thread-remote");

    // Renderer flushes its store before the forwarded `start` command lands.
    dbSyncAll([project], [], JSON.stringify({ kind: "home" }));

    expect(dbGetThread("thread-remote")).not.toBeNull();
    expect((await dbGetThreadRuntimeItems("thread-remote")).map((item) => item.type)).toEqual([
      "user_message",
    ]);
  });

  it("keeps the ownership marker across database connection lifetimes", async () => {
    dbUpsertThread(remoteStartedThread(), 0);
    persistLaunchUserMessage("thread-remote");

    closeDatabase();
    initDatabase(join(dir, "state.sqlite"));
    dbSyncAll([project], [], JSON.stringify({ kind: "home" }));

    expect(dbGetThread("thread-remote")).not.toBeNull();
    expect(await dbGetThreadRuntimeItems("thread-remote")).toHaveLength(1);
  });

  it("validates an already-migrated desktop database without taking migration ownership", async () => {
    const databasePath = join(dir, "state.sqlite");
    dbSetState("schema_version", "31");

    closeDatabase();
    initDatabase(databasePath, { schemaMode: "validate" });

    expect(dbGetState("schema_version")).toBe("31");
  });

  it("still deletes a thread the renderer dropped after it had mirrored it", async () => {
    dbUpsertThread(remoteStartedThread(), 0);
    persistLaunchUserMessage("thread-remote");

    // Renderer applied the command: its snapshot now carries the thread.
    dbSyncAll([project], [remoteStartedThread()], JSON.stringify({ kind: "home" }));
    expect(await dbGetThreadRuntimeItems("thread-remote")).toHaveLength(1);

    // The user deletes it in the renderer.
    dbSyncAll([project], [], JSON.stringify({ kind: "home" }));

    expect(dbGetThread("thread-remote")).toBeNull();
    expect(await dbGetThreadRuntimeItems("thread-remote")).toEqual([]);
  });

  it("rehomes duplicate-project threads before deleting the duplicate row", async () => {
    const duplicate: Project = {
      ...project,
      id: "project-duplicate",
      name: "Duplicate",
      location: { kind: "posix", path: "/tmp/project/" },
    };
    dbUpsertProject(duplicate, 1);
    const duplicateThread = {
      ...remoteStartedThread(),
      id: "thread-duplicate",
      projectId: duplicate.id,
    };
    dbUpsertThread(duplicateThread, 1);
    persistLaunchUserMessage(duplicateThread.id);

    dbSyncAll(
      [project],
      [duplicateThread],
      JSON.stringify({ kind: "draft", projectId: duplicate.id }),
    );

    expect(dbGetProjects().map((item) => item.id)).toEqual([project.id]);
    expect(dbGetThread(duplicateThread.id)?.projectId).toBe(project.id);
    expect(JSON.parse(dbGetState("view")!)).toEqual({ kind: "draft", projectId: project.id });
    expect((await dbGetThreadRuntimeItems(duplicateThread.id)).map((item) => item.type)).toEqual([
      "user_message",
    ]);
  });

  it("recovers an omitted original's settings and unseen transcript, then allows settings to be cleared", async () => {
    const original = {
      ...project,
      scripts: {
        setupScript: "custom setup",
        actions: [{ id: "test", name: "Test", command: "test" }],
      },
      searchSettings: { useIgnoreFiles: false },
    };
    const duplicate: Project = {
      ...project,
      id: "newest",
      createdAt: "2027-01-01T00:00:00.000Z",
      scripts: { setupScript: "auto-detected setup", actions: [] },
    };
    dbUpsertProject(original, 1);
    dbUpsertProject(duplicate, 0);
    const originalThread = remoteStartedThread();
    dbUpsertThread(originalThread, 0);
    persistLaunchUserMessage(originalThread.id);
    // An older renderer already dropped the original row from its snapshot.
    dbSyncAll([duplicate], [], JSON.stringify({ kind: "draft", projectId: duplicate.id }));
    expect(dbGetProjects()).toEqual([original]);
    expect(await dbGetThreadRuntimeItems(originalThread.id)).toHaveLength(1);
    expect(JSON.parse(dbGetState("view")!)).toEqual({ kind: "draft", projectId: original.id });

    const cleared = { ...project, createdAt: original.createdAt };
    dbSyncAll([cleared], [originalThread], JSON.stringify({ kind: "home" }));
    expect(dbGetProjects()).toEqual([cleared]);
    // Once repaired, ordinary renderer deletions are still authoritative.
    dbSyncAll([], [], JSON.stringify({ kind: "home" }));
    expect(dbGetProjects()).toEqual([]);
    expect(await dbGetThreadRuntimeItems(originalThread.id)).toEqual([]);
  });

  it.each([false, true])(
    "merges settings before dropping incoming or persisted duplicates (incoming=%s)",
    (incoming) => {
      const duplicate: Project = {
        ...project,
        id: "newest",
        createdAt: "2026-02-01T00:00:00.000Z",
        scripts: {
          cleanupScript: "cleanup",
          actions: [{ id: "test", name: "Test", command: "test" }],
        },
        searchSettings: { useIgnoreFiles: false },
      };
      dbUpsertProject(duplicate, 0);
      dbSyncAll(incoming ? [duplicate, project] : [project], [], JSON.stringify({ kind: "home" }));
      expect(dbGetProjects()).toEqual([
        {
          ...project,
          scripts: duplicate.scripts,
          searchSettings: duplicate.searchSettings,
        },
      ]);
    },
  );

  it("recreates a missing canonical row before rehoming and preserves an unseen thread once", async () => {
    dbDeleteProject(project.id);
    const duplicate: Project = {
      ...project,
      id: "project-duplicate-only",
      location: { kind: "posix", path: "/tmp/project/" },
    };
    dbUpsertProject(duplicate, 0);
    const duplicateThread = {
      ...remoteStartedThread(),
      id: "thread-unseen",
      projectId: duplicate.id,
    };
    dbUpsertThread(duplicateThread, 0);
    persistLaunchUserMessage(duplicateThread.id);

    dbSyncAll([project], [], JSON.stringify({ kind: "home" }));

    expect(dbGetProjects().map((item) => item.id)).toEqual([project.id]);
    expect(dbGetThread(duplicateThread.id)?.projectId).toBe(project.id);
    expect((await dbGetThreadRuntimeItems(duplicateThread.id)).map((item) => item.type)).toEqual([
      "user_message",
    ]);
  });

  it("normalizes duplicate project ids in an incoming snapshot before upserting threads", () => {
    const duplicate: Project = {
      ...project,
      id: "project-incoming-duplicate",
      location: { kind: "posix", path: "/tmp/project/" },
    };
    const duplicateThread = {
      ...remoteStartedThread(),
      id: "thread-incoming-duplicate",
      projectId: duplicate.id,
    };

    dbSyncAll(
      [project, duplicate],
      [duplicateThread],
      JSON.stringify({ kind: "draft", projectId: duplicate.id }),
    );

    expect(dbGetProjects().map((item) => item.id)).toEqual([project.id]);
    expect(dbGetThread(duplicateThread.id)?.projectId).toBe(project.id);
    expect(JSON.parse(dbGetState("view")!)).toEqual({ kind: "draft", projectId: project.id });
  });

  it("keeps both documents and to-do lists when duplicate projects have populated notes", () => {
    const duplicate = {
      ...project,
      id: "duplicate-with-notes",
      createdAt: "2027-01-01T00:00:00.000Z",
    };
    dbUpsertProject(duplicate, 1);
    const paragraph = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
    const todo = (text: string) => ({
      id: "same-todo-id",
      text,
      done: false,
      createdAt: project.createdAt,
    });
    dbSetProjectNotes({
      projectId: project.id,
      doc: { type: "doc", content: [paragraph("first")] },
      todos: [todo("first task")],
      updatedAt: project.createdAt,
    });
    dbSetProjectNotes({
      projectId: duplicate.id,
      doc: { type: "doc", content: [paragraph("second")] },
      todos: [todo("second task")],
      updatedAt: project.createdAt,
    });
    dbSyncAll([project], [], JSON.stringify({ kind: "home" }));
    const notes = dbGetProjectNotes(project.id);
    expect(notes?.doc).toEqual({ type: "doc", content: [paragraph("first"), paragraph("second")] });
    expect(notes?.todos.map((item) => item.text)).toEqual(["first task", "second task"]);
    expect(new Set(notes?.todos.map((item) => item.id)).size).toBe(2);
    expect(dbGetProjectNotes(duplicate.id)).toBeNull();
  });

  it.each([
    {
      canonicalActive: null,
      duplicateActive: "watch-duplicate",
      preferred: "duplicate",
      paused: false,
    },
    {
      canonicalActive: "watch-canonical",
      duplicateActive: "watch-duplicate",
      preferred: "canonical",
      paused: true,
    },
    { canonicalActive: null, duplicateActive: null, preferred: "duplicate", paused: false },
    {
      canonicalActive: "watch-canonical",
      duplicateActive: "watch-canonical",
      preferred: "canonical",
      paused: false,
    },
    {
      canonicalActive: null,
      duplicateActive: "watch-duplicate",
      preferred: "duplicate",
      paused: true,
      alreadyPaused: true,
    },
  ])(
    "reconciles colliding PR watches while preserving their fix threads: $preferred/$paused",
    (scenario) => {
      const { canonicalActive, duplicateActive, preferred, paused } = scenario;
      const duplicate = {
        ...project,
        id: "duplicate-with-watch",
        createdAt: "2027-01-01T00:00:00.000Z",
      };
      dbUpsertProject(duplicate, 1);
      const threads = [
        { ...remoteStartedThread(), id: "watch-canonical", projectId: project.id },
        { ...remoteStartedThread(), id: "watch-duplicate", projectId: duplicate.id },
      ];
      threads.forEach((thread, index) => dbUpsertThread(thread, index));
      const makeWatch = (
        projectId: string,
        label: string,
        activeThreadId: string | null,
        enabled: boolean,
      ): PrWatch => ({
        projectId,
        prNumber: 42,
        headBranch: "fix",
        worktreePath: `/worktrees/${label}`,
        watchEnabled: enabled,
        autoMerge: enabled,
        agentKind: "test-agent",
        config: { model: label },
        activeThreadId,
        lastCheckKey: `${label}-checkpoint`,
        lastCommentCursor: label,
        lastReviewCursor: label,
        lastReviewCommentCursor: label,
        lastError: `${label}-error`,
        blockedReason: null,
      });
      const canonicalWatch = makeWatch(
        project.id,
        "canonical",
        canonicalActive,
        Boolean(canonicalActive),
      );
      const duplicateWatch = makeWatch(duplicate.id, "duplicate", duplicateActive, true);
      if ("alreadyPaused" in scenario && scenario.alreadyPaused) {
        canonicalWatch.blockedReason = "duplicate-project-watches";
      }
      dbUpsertPrWatch(canonicalWatch);
      dbUpsertPrWatch(duplicateWatch);

      dbSyncAll([project], threads, JSON.stringify({ kind: "home" }));

      const selected = preferred === "canonical" ? canonicalWatch : duplicateWatch;
      expect(dbGetPrWatches()).toHaveLength(1);
      expect(dbGetPrWatch(project.id, 42)).toEqual({
        ...selected,
        projectId: project.id,
        ...(paused
          ? {
              watchEnabled: false,
              autoMerge: false,
              lastError: null,
              blockedReason: "duplicate-project-watches",
            }
          : {}),
      });
      expect(dbGetThread("watch-canonical")?.projectId).toBe(project.id);
      expect(dbGetThread("watch-duplicate")?.projectId).toBe(project.id);
    },
  );

  it.each(["bulk", "delta", "single RPC"] as const)(
    "keeps the authoritative owner and transcript after a stale %s replica write",
    async (source) => {
      const old: Thread = {
        ...remoteStartedThread(),
        agentKind: "cursor:work",
        agentInstanceId: "old-instance",
        config: { model: "old-model" },
        sessionRef: { providerSessionId: "retired-cli", discoveredAt: project.createdAt },
      };
      dbUpsertThread(old, 0);
      persistLaunchUserMessage(old.id);
      expect(dbGetThread(old.id)?.config.runtimeVariant).toBe("retired");
      const target = {
        agentKind: "fixture:profile",
        config: { model: "new-model" },
        presentationMode: "gui" as const,
      };
      dbRetargetThread(old.id, (current) => {
        const { sessionRef: _sessionRef, agentInstanceId: _agentInstanceId, ...metadata } = current;
        return { ...metadata, ...target };
      });
      const stale = { ...old, title: "Replica rename", presentationMode: "terminal" as const };
      if (source === "bulk") dbSyncAll([project], [stale], "{}");
      else if (source === "delta") {
        dbSyncChanges({
          projects: [],
          threads: [{ thread: stale, sortOrder: 0 }],
          deletedProjectIds: [],
          deletedThreadIds: [],
          viewJson: "{}",
        });
      } else {
        const path = join(dir, "state.sqlite");
        await startManagedDatabase(path, resolveHostDbWriterBinary(), [
          "--serve",
          "--database",
          path,
        ]);
        try {
          await callDatabaseRpc({ name: "dbUpsertThread", payload: stale });
        } finally {
          await closeAsyncDatabaseWrites();
        }
      }

      expect(dbGetThread(old.id)).toMatchObject({ ...target, title: stale.title });
      expect(dbGetThread(old.id)?.agentInstanceId).toBeUndefined();
      expect(dbGetThread(old.id)?.sessionRef).toBeUndefined();
      expect((await dbGetThreadRuntimeItems(old.id)).map((item) => item.type)).toEqual([
        "user_message",
      ]);
    },
  );

  it("moves an existing thread row to its new provider through dbUpsertThread", async () => {
    dbUpsertThread(remoteStartedThread(), 0);
    expect(dbGetThread("thread-remote")?.agentKind).toBe("claude");

    dbUpsertThread({ ...remoteStartedThread(), agentKind: "codex" }, 0);

    expect(dbGetThread("thread-remote")?.agentKind).toBe("codex");
  });

  it("persists thread workspace tags through a full renderer sync", async () => {
    const unfiled: Thread = { ...remoteStartedThread(), id: "thread-tagged" };
    const tagged = { ...unfiled, workspaceId: "ws-work" };
    const moved = { ...unfiled, workspaceId: "ws-side" };
    const untagged: Thread = { ...remoteStartedThread(), id: "thread-untagged" };
    const readDefaults = { additionalDirectories: [], workspaceGrantRevision: 0 };
    const expectedUntagged = { ...untagged, ...readDefaults };
    const viewJson = JSON.stringify({ kind: "home" });

    // Insert path: a fresh row carries its tag through the first sync.
    dbSyncAll([structuredClone(project)], structuredClone([tagged, untagged]), viewJson);
    expect(dbGetThread(unfiled.id)).toStrictEqual({ ...tagged, ...readDefaults });
    expect(dbGetThread(untagged.id)).toStrictEqual(expectedUntagged);

    // Conflict-update path: moving the thread files it under the new workspace…
    dbSyncAll([structuredClone(project)], structuredClone([moved, untagged]), "{}");
    expect(dbGetThread(unfiled.id)).toStrictEqual({ ...moved, ...readDefaults });
    expect(dbGetThread(untagged.id)).toStrictEqual(expectedUntagged);

    // …and un-filing clears the column instead of leaving the old value.
    dbSyncAll([structuredClone(project)], structuredClone([unfiled, untagged]), "{}");
    expect(dbGetThread(unfiled.id)).toStrictEqual({ ...unfiled, ...readDefaults });
    expect(dbGetThread(untagged.id)).toStrictEqual(expectedUntagged);
  });
});

describe.skipIf(!sqliteAvailable)("dbSyncChanges row-scoped sync", () => {
  let dir: string;

  let template: ClosedDatabaseTemplate;

  beforeAll(() => {
    template = createClosedDatabaseTemplate(nativeBindingEnv);
    return () => template.cleanup();
  });

  beforeEach(() => {
    if (nativeBindingEnv) {
      process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
    }
    dir = mkdtempSync(join(tmpdir(), "poracode-sync-changes-test-"));
    initDatabase(template.copyInto(dir));
    dbUpsertProject(project, 0);
  });

  afterEach(() => {
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
    delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
  });

  it("upserts only the changed rows it receives and never touches unlisted rows", async () => {
    dbUpsertThread(remoteStartedThread(), 0);

    dbSyncChanges({
      projects: [],
      threads: [
        {
          thread: { ...remoteStartedThread(), id: "thread-scoped", title: "Scoped" },
          sortOrder: 1,
        },
      ],
      deletedProjectIds: [],
      deletedThreadIds: [],
      viewJson: JSON.stringify({ kind: "home" }),
    });

    // The changed row landed at its full-list position, not the subset index —
    // with the subset index it would sort before thread-remote. The row absent
    // from the payload survives: unlike dbSyncAll, absence is not a deletion.
    expect(dbGetThreads().map((thread) => thread.id)).toEqual(["thread-remote", "thread-scoped"]);
    expect(dbGetThread("thread-scoped")?.title).toBe("Scoped");
    expect(dbGetState("view")).toBe('{"kind":"home"}');
  });

  it("reindexes every row from a shipped order list so drags survive a restart", async () => {
    const a = { ...remoteStartedThread(), id: "thread-a" };
    const b = { ...remoteStartedThread(), id: "thread-b" };
    dbSyncChanges({
      projects: [],
      threads: [
        { thread: a, sortOrder: 0 },
        { thread: b, sortOrder: 1 },
      ],
      deletedProjectIds: [],
      deletedThreadIds: [],
      viewJson: "{}",
    });

    // The renderer reordered the same row objects: no row content changed, so
    // only the order list travels.
    dbSyncChanges({
      projects: [],
      threads: [],
      deletedProjectIds: [],
      deletedThreadIds: [],
      threadOrder: ["thread-b", "thread-a"],
      viewJson: "{}",
    });

    expect(dbGetThreads().map((thread) => thread.id)).toEqual(["thread-b", "thread-a"]);
  });

  it("deletes explicitly listed threads with their transcripts and ownership markers", async () => {
    dbUpsertThread(remoteStartedThread(), 0);
    persistLaunchUserMessage("thread-remote");

    dbSyncChanges({
      projects: [],
      threads: [],
      deletedProjectIds: [],
      deletedThreadIds: ["thread-remote"],
      viewJson: "{}",
    });

    expect(dbGetThread("thread-remote")).toBeNull();
    expect(await dbGetThreadRuntimeItems("thread-remote")).toEqual([]);

    // A later full sync must treat this id as deletable again, not protected.
    dbSyncAll([project], [], JSON.stringify({ kind: "home" }));
    expect(dbGetThread("thread-remote")).toBeNull();
  });

  it("upserting a mirrored thread hands ownership back so full syncs can delete it", async () => {
    dbUpsertThread(remoteStartedThread(), 0);
    persistLaunchUserMessage("thread-remote");

    // The renderer mirrors the thread as a changed row.
    dbSyncChanges({
      projects: [],
      threads: [{ thread: remoteStartedThread(), sortOrder: 0 }],
      deletedProjectIds: [],
      deletedThreadIds: [],
      viewJson: "{}",
    });
    expect(await dbGetThreadRuntimeItems("thread-remote")).toHaveLength(1);

    // Now the renderer dropping the row in a full sync is a real deletion.
    dbSyncAll([project], [], JSON.stringify({ kind: "home" }));
    expect(dbGetThread("thread-remote")).toBeNull();
  });
});

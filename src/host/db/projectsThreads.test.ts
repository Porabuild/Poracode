import { applyIdleExperiment } from "@/host/db/experimentIntents.testFixtures";
import { startNativeTestWriter } from "./nativeWriter.testFixtures";
import { closeAsyncDatabaseWrites } from "./asyncWrites";
import { dbUpdateThreadMetadata, dbEditThread } from "./threadEdits";
import { dbReadThreadWorkspaceGrantOwner } from "./workspaceGrantReads.testFixtures";
import { dbMarkLiveThreadsInactive } from "@/host/db/liveThreads.testFixtures";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  EXPERIMENT_STORE_KEY,
  type Experiment,
  type ExperimentCandidateThreadCreation,
  type Thread,
} from "@/shared/contracts";
import { closeDatabase, getSqlite, initDatabase } from "./connection";
import {
  createClosedDatabaseTemplate,
  type ClosedDatabaseTemplate,
} from "./migratedDatabase.testFixtures";
import { LATEST_SCHEMA_VERSION } from "./migrations";
import {
  removeReviewScopeFixtureSchema,
  removeCostSchemaForDowngrade,
  removeConversationSearchFixtureSchema,
} from "./runtimeItems.testFixtures";
import {
  dbFindProjectByLocation,
  dbGetThread,
  dbGetState,
  dbGetProject,
  dbGetThreads,
  dbGetThreadsPage,
  dbGetTraySnapshot,
} from "./projectsThreads.testFixtures";
import { dbGetThreadSortOrder } from "./projectsThreads.testFixtures";
import { dbSetState } from "./appState.testFixtures";
import { dbDeleteThread, dbUpsertThread } from "./threadWrites.testFixtures";
import { dbUpdateProject, dbUpsertProject } from "./projectWrites.testFixtures";
import { onProjectThreadDataChanged } from "./projectThreadChanges";
import {
  dbClaimRemoteCommand,
  dbCompleteRemoteCommand,
  dbFailRemoteCommand,
} from "./remoteCommandReceipts.testFixtures";
import { dbSyncAll } from "./sync.testFixtures";
import {
  dbGetThreadTerminalScrollback,
  dbGetThreadTerminalScrollbackRecord,
  MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS,
  dbAppendThreadTerminalOutput,
  dbClearThreadTerminalScrollback,
} from "@/host/db/terminalScrollback.testFixtures";

// node_modules/better-sqlite3 may be compiled for Electron's ABI. Fall back to
// the Node-ABI binding used by the headless server, preparing it on demand so
// these real-database tests never silently skip on Electron development installs.
const serverNativeBinding = join(process.cwd(), "dist", "server-native", "better_sqlite3.node");
let nativeBindingEnv: string | undefined;

function databaseOpens(nativeBinding?: string): boolean {
  if (nativeBinding && !existsSync(nativeBinding)) return false;
  try {
    const database = nativeBinding
      ? new Database(":memory:", { nativeBinding })
      : new Database(":memory:");
    database.close();
    return true;
  } catch {
    return false;
  }
}

if (!databaseOpens()) {
  if (!databaseOpens(serverNativeBinding)) {
    execFileSync(process.execPath, [join(process.cwd(), "scripts", "prepare-server-native.mjs")], {
      stdio: "inherit",
    });
  }
  if (!databaseOpens(serverNativeBinding)) {
    throw new Error("Unable to prepare a Node-compatible better-sqlite3 binding for tests.");
  }
  nativeBindingEnv = serverNativeBinding;
}

function testThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "thread-1",
    projectId: "project-1",
    title: "Test thread",
    agentKind: "claude",
    config: { model: "sonnet" },
    status: "idle",
    attention: "none",
    canResumeWithConfig: false,
    archived: false,
    done: false,
    starred: false,
    presentationMode: "gui",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("projectsThreads (real sqlite round-trip)", () => {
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
    dir = mkdtempSync(join(tmpdir(), "lc-db-test-"));
    initDatabase(template.copyInto(dir));
    dbUpsertProject(
      {
        id: "project-1",
        name: "Test project",
        location: { kind: "posix", path: "/tmp/project" },
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      0,
    );
  });

  afterEach(async () => {
    await closeAsyncDatabaseWrites();
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
    delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
  });

  it("updates fresh metadata without rewriting configuration, runtime state, order or history", async () => {
    await startNativeTestWriter(join(dir, "state.sqlite"));
    const original = testThread({ starred: true, status: "working" });
    dbUpsertThread(original, 17.5);
    const sqlite = getSqlite();
    const config = '{ "model": "sonnet", "futureField": { "keep": true } }';
    sqlite.prepare("UPDATE threads SET config = ? WHERE id = ?").run(config, original.id);
    dbAppendThreadTerminalOutput(original.id, "Retained history", "Retained history".length);
    const before = sqlite.prepare("SELECT * FROM threads WHERE id = ?").get(original.id) as Record<
      string,
      unknown
    >;
    const owner = dbReadThreadWorkspaceGrantOwner(original.id).owner;
    sqlite.pragma("query_only = ON");
    const updated = await dbUpdateThreadMetadata(
      { threadId: original.id, kind: "rename", title: "New title" },
      owner,
    );
    expect(updated?.status).toBe("working");
    await dbEditThread({ threadId: original.id, kind: "archive" });
    expect(updated?.title).toBe("New title");
    const after = sqlite.prepare("SELECT * FROM threads WHERE id = ?").get(original.id) as Record<
      string,
      unknown
    >;
    const allowed = new Set(["title", "archived", "archived_at", "updated_at"]);
    const retained = (row: Record<string, unknown>) =>
      Object.fromEntries(Object.entries(row).filter(([key]) => !allowed.has(key)));
    expect(retained(after)).toEqual(retained(before));
    expect(after.config).toBe(config);
    expect(dbGetThreadTerminalScrollback(original.id)).toBe("Retained history");
  });

  it("does not recreate missing metadata or commit a rejected computation", async () => {
    await startNativeTestWriter(join(dir, "state.sqlite"));
    dbUpsertThread(testThread(), 2);
    await expect(
      dbUpdateThreadMetadata({ kind: "rename", threadId: "thread-1", title: "Rejected" }, "stale"),
    ).rejects.toThrow("identity changed");
    expect(dbGetThread("thread-1")?.title).toBe("Test thread");
    expect(
      await dbUpdateThreadMetadata({ kind: "archive", threadId: "missing" }, "stale"),
    ).toBeNull();
    expect(dbGetThread("missing")).toBeNull();
  });

  it("finds normalized locations without loading unrelated projects", () => {
    dbUpsertProject(
      {
        id: "windows-project",
        name: "Windows project",
        location: { kind: "windows", path: "C:\\Work\\App" },
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      1,
    );
    dbUpsertProject(
      {
        id: "wsl-project",
        name: "WSL project",
        location: {
          kind: "wsl",
          distro: "Ubuntu",
          linuxPath: "/home/user/app",
          uncPath: "\\\\wsl.localhost\\Ubuntu\\home\\user\\app",
        },
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      2,
    );

    expect(dbFindProjectByLocation({ kind: "posix", path: "/tmp/project/" })?.id).toBe("project-1");
    expect(dbFindProjectByLocation({ kind: "windows", path: "c:/work/app/" })?.id).toBe(
      "windows-project",
    );
    expect(
      dbFindProjectByLocation({
        kind: "wsl",
        distro: "ubuntu",
        linuxPath: "/home/user/app/",
        uncPath: "unused-for-identity",
      })?.id,
    ).toBe("wsl-project");
    expect(dbFindProjectByLocation({ kind: "posix", path: "/tmp/other" })).toBeNull();
  });

  it("pages threads in stable (sort_order, id) order with resumable cursors", () => {
    for (let index = 0; index < 25; index += 1) {
      dbUpsertThread(testThread({ id: `thread-${index}` }), index);
    }
    const paged: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = dbGetThreadsPage({ limit: 10, ...(cursor !== undefined ? { cursor } : {}) });
      pages += 1;
      paged.push(...page.threads.map((thread) => thread.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    expect(pages).toBe(3);
    expect(paged).toEqual(Array.from({ length: 25 }, (_, index) => `thread-${index}`));
    // The last page reports the end of the list, not a degenerate cursor.
    expect(dbGetThreadsPage({ limit: 25 }).nextCursor).toBeNull();
    expect(dbGetThreadsPage({ limit: 10 }).nextCursor).toBeTruthy();
  });

  it("keeps cursor paging stable when sort_order values tie", () => {
    for (let index = 0; index < 6; index += 1) {
      // Same sort_order for every row: the id tiebreaker owns the order.
      dbUpsertThread(testThread({ id: `thread-${index}` }), 3);
    }
    const first = dbGetThreadsPage({ limit: 3 });
    expect(first.threads).toHaveLength(3);
    expect(first.nextCursor).toBeTruthy();
    const second = dbGetThreadsPage({ limit: 3, cursor: first.nextCursor! });
    expect(second.threads).toHaveLength(3);
    expect(second.nextCursor).toBeNull();
    const firstIds = new Set(first.threads.map((thread) => thread.id));
    for (const thread of second.threads) {
      expect(firstIds.has(thread.id)).toBe(false);
    }
    expect([...first.threads, ...second.threads].map((thread) => thread.id)).toEqual(
      [...dbGetThreads().map((thread) => thread.id)].sort(),
    );
  });

  it("scopes a page to one project", () => {
    dbUpsertProject(
      {
        id: "project-2",
        name: "Other project",
        location: { kind: "posix", path: "/tmp/other" },
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      1,
    );
    for (let index = 0; index < 5; index += 1) {
      dbUpsertThread(testThread({ id: `thread-a-${index}` }), index);
      dbUpsertThread(testThread({ id: `thread-b-${index}`, projectId: "project-2" }), index);
    }
    const page = dbGetThreadsPage({ limit: 200, projectId: "project-2" });
    expect(page.threads.map((thread) => thread.id)).toEqual([
      "thread-b-0",
      "thread-b-1",
      "thread-b-2",
      "thread-b-3",
      "thread-b-4",
    ]);
  });

  it("rejects malformed or foreign cursors instead of mispaging", () => {
    dbUpsertThread(testThread(), 0);
    expect(() => dbGetThreadsPage({ limit: 10, cursor: "bogus" })).toThrow(/Malformed/);
    expect(() => dbGetThreadsPage({ limit: 10, cursor: "tp2.not-a-cursor" })).toThrow(/Malformed/);
    expect(() => dbGetThreadsPage({ limit: 0 })).toThrow(/limit/);
    expect(() => dbGetThreadsPage({ limit: 201 })).toThrow(/limit/);
    expect(dbGetThreadsPage({ limit: 10 }).threads).toHaveLength(1);
  });

  describe("thread round trip", () => {
    it("a thread with server status source", () => {
      const item = testThread({ id: "server-source", threadStatusSource: "server" });
      dbUpsertThread(item, 0);
      expect(dbGetThread(item.id)).toEqual({
        ...item,
        additionalDirectories: [],
        workspaceGrantRevision: 0,
      });
    });

    it("a thread whose source changes to a CLI hook", () => {
      const item = testThread({ id: "cli-source", threadStatusSource: "cli_hook" });
      dbUpsertThread({ ...item, threadStatusSource: "server" }, 0);
      dbUpsertThread(item, 0);
      expect(dbGetThread(item.id)).toEqual({
        ...item,
        additionalDirectories: [],
        workspaceGrantRevision: 0,
      });
    });

    it("a thread whose status source is cleared", () => {
      const item = testThread({ id: "cleared-source" });
      dbUpsertThread({ ...item, threadStatusSource: "cli_hook" }, 0);
      dbUpsertThread(item, 0);
      expect(dbGetThread(item.id)).toEqual({
        ...item,
        additionalDirectories: [],
        workspaceGrantRevision: 0,
      });
    });

    it("an archived thread with its timestamp", () => {
      const item = testThread({
        id: "archived-with-date",
        archived: true,
        archivedAt: "2026-02-02T03:04:05.000Z",
      });
      dbUpsertThread(item, 0);
      expect(dbGetThread(item.id)).toEqual({
        ...item,
        additionalDirectories: [],
        workspaceGrantRevision: 0,
      });
    });

    it("an unarchived thread with its timestamp cleared", () => {
      const item = testThread({ id: "archive-cleared" });
      dbUpsertThread({ ...item, archived: true, archivedAt: "2026-02-02T03:04:05.000Z" }, 0);
      dbUpsertThread(item, 0);
      expect(dbGetThread(item.id)).toEqual({
        ...item,
        additionalDirectories: [],
        workspaceGrantRevision: 0,
      });
    });

    it("a thread filed in a workspace", () => {
      const item = testThread({ id: "workspace-filed", workspaceId: "ws-work" });
      dbUpsertThread(item, 0);
      expect(dbGetThread(item.id)).toEqual({
        ...item,
        additionalDirectories: [],
        workspaceGrantRevision: 0,
      });
    });

    it("a thread moved to another workspace", () => {
      // Conflict-update path: "Move to Workspace" must survive a full re-sync.
      const item = testThread({ id: "workspace-moved", workspaceId: "ws-side" });
      dbUpsertThread({ ...item, workspaceId: "ws-work" }, 0);
      dbUpsertThread(item, 0);
      expect(dbGetThread(item.id)).toEqual({
        ...item,
        additionalDirectories: [],
        workspaceGrantRevision: 0,
      });
    });

    it("a thread removed from its workspace", () => {
      // Un-filing ("All workspaces") clears the column rather than leaving the previous value behind.
      const item = testThread({ id: "workspace-cleared" });
      dbUpsertThread({ ...item, workspaceId: "ws-side" }, 0);
      dbUpsertThread(item, 0);
      expect(dbGetThread(item.id)).toEqual({
        ...item,
        additionalDirectories: [],
        workspaceGrantRevision: 0,
      });
    });
  });

  it("persists bounded terminal scrollback across output batches", () => {
    dbUpsertThread(testThread({ presentationMode: "terminal" }), 0);
    dbAppendThreadTerminalOutput("thread-1", "hello", 5);
    dbAppendThreadTerminalOutput("thread-1", " world", 11);
    expect(dbGetThreadTerminalScrollback("thread-1")).toBe("hello world");

    const replacement = "x".repeat(MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS + 10);
    dbAppendThreadTerminalOutput("thread-1", replacement, 10);
    expect(dbGetThreadTerminalScrollback("thread-1")).toHaveLength(
      MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS,
    );

    dbClearThreadTerminalScrollback("thread-1");
    expect(dbGetThreadTerminalScrollback("thread-1")).toBe("");
  });

  it("replaces terminal scrollback when an absolute cursor restarts", () => {
    dbUpsertThread(testThread({ presentationMode: "terminal" }), 0);
    dbAppendThreadTerminalOutput("thread-1", "gen-A-full", 10);
    expect(dbGetThreadTerminalScrollbackRecord("thread-1")).toEqual({
      transcript: "gen-A-full",
      outputLength: 10,
    });

    dbAppendThreadTerminalOutput("thread-1", "Bok", 3);
    expect(dbGetThreadTerminalScrollbackRecord("thread-1")).toEqual({
      transcript: "Bok",
      outputLength: 3,
    });
    dbAppendThreadTerminalOutput("thread-1", "!", 4);
    expect(dbGetThreadTerminalScrollbackRecord("thread-1")).toEqual({
      transcript: "Bok!",
      outputLength: 4,
    });
  });

  it("repairs databases created by the divergent schema 32/33 lineage", () => {
    dbUpsertThread(testThread({ presentationMode: "terminal" }), 0);
    closeDatabase();
    const databasePath = join(dir, "state.sqlite");
    const legacy = nativeBindingEnv
      ? new Database(databasePath, { nativeBinding: nativeBindingEnv })
      : new Database(databasePath);
    removeReviewScopeFixtureSchema(legacy);
    removeConversationSearchFixtureSchema(legacy);
    removeCostSchemaForDowngrade(legacy);
    legacy.exec(`
      ALTER TABLE projects DROP COLUMN gh_account;
      ALTER TABLE pr_watches DROP COLUMN blocked_reason;
      UPDATE app_state SET value = '33' WHERE key = 'schema_version';
    `);
    legacy.close();

    initDatabase(databasePath);

    const projectColumns = getSqlite().prepare("PRAGMA table_info(projects)").all() as Array<{
      name: string;
    }>;
    const watchColumns = getSqlite().prepare("PRAGMA table_info(pr_watches)").all() as Array<{
      name: string;
    }>;
    expect(projectColumns.map((column) => column.name)).toContain("gh_account");
    expect(watchColumns.map((column) => column.name)).toContain("blocked_reason");
    expect(dbGetThread("thread-1")?.title).toBe("Test thread");
    expect(dbGetState("schema_version")).toBe(String(LATEST_SCHEMA_VERSION));
  });

  it("backfills archive timestamps when upgrading schema v34", () => {
    dbUpsertThread(
      testThread({
        archived: true,
        updatedAt: "2026-02-03T04:05:06.000Z",
      }),
      0,
    );
    removeReviewScopeFixtureSchema(getSqlite());
    removeConversationSearchFixtureSchema(getSqlite());
    removeCostSchemaForDowngrade(getSqlite());
    dbSetState("schema_version", "34");

    closeDatabase();
    initDatabase(join(dir, "state.sqlite"));

    expect(dbGetThread("thread-1")?.archivedAt).toBe("2026-02-03T04:05:06.000Z");
    expect(dbGetState("schema_version")).toBe(String(LATEST_SCHEMA_VERSION));
  });

  it("keeps pre-upgrade threads untagged after the v37 workspace migration", () => {
    const thread = testThread();
    dbUpsertThread(structuredClone(thread), 0);
    // Simulate a pre-v37 database: the column absent, the version rewound.
    getSqlite().exec("ALTER TABLE threads DROP COLUMN workspace_id");
    removeReviewScopeFixtureSchema(getSqlite());
    removeConversationSearchFixtureSchema(getSqlite());
    removeCostSchemaForDowngrade(getSqlite());
    dbSetState("schema_version", "36");

    closeDatabase();
    initDatabase(join(dir, "state.sqlite"));

    expect(dbGetState("schema_version")).toBe(String(LATEST_SCHEMA_VERSION));
    const columns = getSqlite().prepare("PRAGMA table_info(threads)").all() as {
      name: string;
    }[];
    expect(columns.some((column) => column.name === "workspace_id")).toBe(true);
    // Untagged = visible in every workspace, so upgraded threads keep today's
    // behavior instead of vanishing from sidebars.
    expect(dbGetThread(thread.id)).toStrictEqual({
      ...thread,
      additionalDirectories: [],
      workspaceGrantRevision: 0,
    });
  });

  it("adopts generic Antigravity ACP threads during the v39 migration", () => {
    dbUpsertThread(
      testThread({
        agentKind: "acp-generic:antigravity-acp",
        agentInstanceId: "antigravity-acp",
        presentationMode: "gui",
      }),
      0,
    );
    getSqlite()
      .prepare(
        `INSERT INTO scheduled_tasks
          (id, name, prompt, agent_kind, config, recurrence, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "schedule-antigravity",
        "Antigravity",
        "Run",
        "acp-generic:antigravity-acp",
        JSON.stringify({ model: "gemini" }),
        JSON.stringify({ type: "daily", hour: 9, minute: 0 }),
        "2026-08-01T00:00:00.000Z",
        "2026-08-01T00:00:00.000Z",
      );
    getSqlite()
      .prepare(
        `INSERT INTO pr_watches (project_id, pr_number, head_branch, agent_kind, config)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        "project-1",
        42,
        "feature",
        "acp-generic:antigravity-acp",
        JSON.stringify({ model: "gemini" }),
      );
    getSqlite()
      .prepare("UPDATE projects SET last_draft_config = ? WHERE id = ?")
      .run(
        JSON.stringify({ agentKind: "acp-generic:antigravity-acp", model: "gemini-3-pro" }),
        "project-1",
      );
    getSqlite()
      .prepare(
        `INSERT INTO scheduled_tasks
          (id, name, prompt, agent_kind, config, recurrence, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "schedule-antigravity-v39",
        "Antigravity",
        "Run",
        "antigravity",
        JSON.stringify({ model: "gemini-3.5-flash-low" }),
        JSON.stringify({ type: "daily", hour: 9, minute: 0 }),
        "2026-08-01T00:00:00.000Z",
        "2026-08-01T00:00:00.000Z",
      );
    getSqlite()
      .prepare(
        `INSERT INTO pr_watches (project_id, pr_number, head_branch, agent_kind, config)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        "project-1",
        43,
        "feature-v39",
        "antigravity",
        JSON.stringify({ model: "gemini-3.5-flash-low" }),
      );
    removeReviewScopeFixtureSchema(getSqlite());
    removeConversationSearchFixtureSchema(getSqlite());
    removeCostSchemaForDowngrade(getSqlite());
    dbSetState("schema_version", "37");

    closeDatabase();
    initDatabase(join(dir, "state.sqlite"));

    expect(dbGetThread("thread-1")).toMatchObject({
      agentKind: "antigravity",
      presentationMode: "gui",
    });
    expect(dbGetThread("thread-1")?.agentInstanceId).toBeUndefined();
    expect(dbGetProject("project-1")?.lastDraftConfig).toMatchObject({
      agentKind: "antigravity",
      model: "gemini-3-pro",
      presentationMode: "gui",
    });
    expect(
      JSON.parse(
        (
          getSqlite()
            .prepare("SELECT config FROM scheduled_tasks WHERE id = ?")
            .get("schedule-antigravity-v39") as { config: string }
        ).config,
      ),
    ).toMatchObject({ model: "gemini-3.5-flash", effort: "Medium" });
    expect(
      JSON.parse(
        (
          getSqlite()
            .prepare("SELECT config FROM pr_watches WHERE project_id = ? AND pr_number = ?")
            .get("project-1", 43) as { config: string }
        ).config,
      ),
    ).toMatchObject({ model: "gemini-3.5-flash", effort: "Medium" });
    expect(
      getSqlite()
        .prepare("SELECT agent_kind FROM scheduled_tasks WHERE id = ?")
        .get("schedule-antigravity"),
    ).toEqual({ agent_kind: "antigravity" });
    expect(
      getSqlite()
        .prepare("SELECT agent_kind FROM pr_watches WHERE project_id = ? AND pr_number = ?")
        .get("project-1", 42),
    ).toEqual({ agent_kind: "antigravity" });
    expect(dbGetState("schema_version")).toBe(String(LATEST_SCHEMA_VERSION));
  });

  it("normalizes persisted Antigravity ACP model variants during the v40 migration", () => {
    dbUpsertThread(
      testThread({
        agentKind: "antigravity",
        config: { model: "gemini-3.7-flash-high" },
        presentationMode: "gui",
      }),
      0,
    );
    dbUpsertThread(
      testThread({
        id: "terminal-thread",
        agentKind: "antigravity",
        config: { model: "gemini-3.5-flash-low", effort: "Low" },
        presentationMode: "terminal",
      }),
      0,
    );
    getSqlite()
      .prepare("UPDATE projects SET last_draft_config = ? WHERE id = ?")
      .run(
        JSON.stringify({
          agentKind: "antigravity",
          model: "gemini-3-flash-agent",
          presentationMode: "gui",
        }),
        "project-1",
      );
    removeReviewScopeFixtureSchema(getSqlite());
    removeConversationSearchFixtureSchema(getSqlite());
    removeCostSchemaForDowngrade(getSqlite());
    dbSetState("schema_version", "38");

    closeDatabase();
    initDatabase(join(dir, "state.sqlite"));

    expect(dbGetThread("thread-1")?.config).toMatchObject({
      model: "gemini-3.7-flash",
      effort: "High",
    });
    expect(dbGetThread("terminal-thread")?.config).toMatchObject({
      model: "gemini-3.5-flash-low",
      effort: "Low",
    });
    expect(dbGetProject("project-1")?.lastDraftConfig).toMatchObject({
      model: "gemini-3.5-flash",
      effort: "High",
      presentationMode: "gui",
    });
    expect(dbGetState("schema_version")).toBe(String(LATEST_SCHEMA_VERSION));
  });

  it("repairs Antigravity project drafts for databases that already recorded v39", () => {
    getSqlite()
      .prepare("UPDATE projects SET last_draft_config = ? WHERE id = ?")
      .run(
        JSON.stringify({
          agentKind: "antigravity",
          model: "gemini-3-flash-agent",
          presentationMode: "gui",
        }),
        "project-1",
      );
    removeReviewScopeFixtureSchema(getSqlite());
    removeConversationSearchFixtureSchema(getSqlite());
    removeCostSchemaForDowngrade(getSqlite());
    dbSetState("schema_version", "39");

    closeDatabase();
    initDatabase(join(dir, "state.sqlite"));

    expect(dbGetProject("project-1")?.lastDraftConfig).toMatchObject({
      model: "gemini-3.5-flash",
      effort: "High",
      presentationMode: "gui",
    });
    expect(dbGetState("schema_version")).toBe(String(LATEST_SCHEMA_VERSION));
  });

  it("adopts opencode2 threads, drafts, schedules, watches, crews, bindings, and usage rows during the v79 migration", () => {
    const crewConfig = {
      id: "ship",
      name: "Ship",
      lead: { agentKind: "opencode2", model: "opencode-go/deepseek-v4.1-flash" },
      policy: "crew-only",
      roles: [
        {
          id: "reviewer",
          label: "Reviewer",
          selection: { agentKind: "opencode2", model: "opencode-go/kimi-k2.5" },
          fallbacks: [{ agentKind: "opencode2", model: "opencode/big-pickle" }],
        },
      ],
    };
    const selectionBinding = {
      version: 1,
      kind: "family-member",
      owner: { agentKind: "opencode2", presentationMode: "gui" },
      model: "opencode-go/deepseek-v4.1-flash",
      inertValues: { effort: "", fast: false },
    };
    dbUpsertThread(
      testThread({
        id: "thread-oc2",
        agentKind: "opencode2",
        config: {
          model: "opencode-go/deepseek-v4.1-flash",
          crew: crewConfig,
          selectionBinding,
        } as unknown as Thread["config"],
        presentationMode: "gui",
      }),
      0,
    );
    getSqlite()
      .prepare(
        `INSERT INTO scheduled_tasks
          (id, name, prompt, agent_kind, config, recurrence, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "schedule-oc2",
        "OpenCode 2 schedule",
        "Run",
        "opencode2",
        JSON.stringify({ model: "opencode-go/deepseek-v4.1-flash", crew: crewConfig }),
        JSON.stringify({ type: "daily", hour: 9, minute: 0 }),
        "2026-08-01T00:00:00.000Z",
        "2026-08-01T00:00:00.000Z",
      );
    getSqlite()
      .prepare(
        `INSERT INTO pr_watches (project_id, pr_number, head_branch, agent_kind, config)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        "project-1",
        99,
        "feature-oc2",
        "opencode2",
        JSON.stringify({ model: "opencode-go/deepseek-v4.1-flash", selectionBinding }),
      );
    getSqlite()
      .prepare("UPDATE projects SET last_draft_config = ? WHERE id = ?")
      .run(
        JSON.stringify({
          agentKind: "opencode2",
          model: "opencode-go/deepseek-v4.1-flash",
          crew: crewConfig,
        }),
        "project-1",
      );
    getSqlite()
      .prepare("INSERT INTO usage_events (ts, kind, provider, value) VALUES (?, ?, ?, ?)")
      .run(Date.now(), "tokens_v2", "opencode2", 42);
    getSqlite()
      .prepare(
        "INSERT INTO usage_token_ledger (provider, scope_id, epoch, last_counter, cost_details) VALUES (?, ?, ?, ?, ?)",
      )
      .run("opencode2", "session-oc2", 1, 500, "{}");
    getSqlite()
      .prepare(
        `INSERT INTO thread_token_usage
          (thread_id, member, provider, model, input, output, cache_read, cache_write, total,
           cost_usd, priced_total, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "thread-oc2",
        "lead",
        "opencode2",
        "opencode-go/deepseek-v4.1-flash",
        10,
        5,
        0,
        0,
        15,
        0,
        0,
        1000,
      );
    dbSetState("schema_version", "78");

    closeDatabase();
    initDatabase(join(dir, "state.sqlite"));

    const migratedThread = dbGetThread("thread-oc2");
    expect(migratedThread?.agentKind).toBe("opencode");
    expect(
      (migratedThread?.config as unknown as { selectionBinding?: { owner: { agentKind: string } } })
        ?.selectionBinding?.owner.agentKind,
    ).toBe("opencode");
    expect(
      (migratedThread?.config as unknown as { crew?: typeof crewConfig })?.crew?.lead.agentKind,
    ).toBe("opencode");
    expect(
      (migratedThread?.config as unknown as { crew?: typeof crewConfig })?.crew?.roles[0]?.selection
        .agentKind,
    ).toBe("opencode");
    expect(
      (migratedThread?.config as unknown as { crew?: typeof crewConfig })?.crew?.roles[0]
        ?.fallbacks?.[0]?.agentKind,
    ).toBe("opencode");

    const draft = dbGetProject("project-1")?.lastDraftConfig as
      | { agentKind?: string; crew?: typeof crewConfig }
      | undefined;
    expect(draft?.agentKind).toBe("opencode");
    expect(draft?.crew?.lead.agentKind).toBe("opencode");

    expect(
      getSqlite()
        .prepare("SELECT agent_kind FROM scheduled_tasks WHERE id = ?")
        .get("schedule-oc2"),
    ).toEqual({ agent_kind: "opencode" });
    expect(
      getSqlite()
        .prepare("SELECT agent_kind FROM pr_watches WHERE project_id = ? AND pr_number = ?")
        .get("project-1", 99),
    ).toEqual({ agent_kind: "opencode" });
    expect(getSqlite().prepare("SELECT provider FROM usage_events").get()).toEqual({
      provider: "opencode",
    });
    expect(
      getSqlite()
        .prepare("SELECT provider, last_counter FROM usage_token_ledger WHERE scope_id = ?")
        .get("session-oc2"),
    ).toEqual({ provider: "opencode", last_counter: 500 });
    expect(
      getSqlite()
        .prepare("SELECT provider, total FROM thread_token_usage WHERE thread_id = ?")
        .get("thread-oc2"),
    ).toEqual({ provider: "opencode", total: 15 });
    expect(dbGetState("schema_version")).toBe(String(LATEST_SCHEMA_VERSION));
  });

  describe("tray projection and single-row rank", () => {
    it("returns only the tray fields and ranks one thread without hydrating the table", () => {
      const first = testThread({
        id: "tray-first",
        title: "First",
        status: "working",
        worktreeBranch: "poracode/first",
      });
      const second = testThread({ id: "tray-second", title: "Second", status: "idle" });
      dbUpsertThread(first, 2);
      dbUpsertThread(second, 0);

      expect(dbGetTraySnapshot()).toEqual({
        projects: [expect.objectContaining({ id: "project-1" })],
        threads: [
          {
            id: "tray-second",
            projectId: "project-1",
            title: "Second",
            status: "idle",
            updatedAt: second.updatedAt,
            archived: false,
            done: false,
          },
          {
            id: "tray-first",
            projectId: "project-1",
            title: "First",
            status: "working",
            updatedAt: first.updatedAt,
            archived: false,
            done: false,
            worktreeBranch: "poracode/first",
          },
        ],
      });
      expect(dbGetTraySnapshot().threads[0]).not.toHaveProperty("config");
      expect(dbGetThreadSortOrder("tray-first")).toBe(1);
      expect(dbGetThreadSortOrder("tray-second")).toBe(0);
      expect(dbGetThreadSortOrder("missing")).toBeLessThan(0);
    });
  });

  describe("project round trip", () => {
    const projectRow = (id: string) => ({
      id,
      name: "Test project",
      location: { kind: "posix" as const, path: `/tmp/${id}` },
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    it("a project with its MCP server", () => {
      const item = {
        ...projectRow("stored-mcp"),
        mcpServers: [
          {
            id: "memory-id",
            name: "memory",
            description: "Memory tools",
            enabled: true,
            timeoutMs: 30_000,
            transport: { type: "stdio" as const, command: "node", args: ["server.js"], env: {} },
          },
        ],
      };
      dbUpsertProject(projectRow(item.id), 0);
      dbUpsertProject(item, 0);
      expect(dbGetProject(item.id)).toEqual(item);
    });

    it("a project with a global worktree base", () => {
      const item = {
        ...projectRow("stored-worktree-location"),
        worktreeLocation: { mode: "global" as const, basePath: "/tmp/worktrees" },
      };
      dbUpsertProject(projectRow(item.id), 0);
      dbUpsertProject(item, 0);
      expect(dbGetProject(item.id)).toEqual(item);
    });

    it("a project with a GitHub account", () => {
      const item = {
        ...projectRow("stored-account"),
        ghAccount: { host: "github.com", login: "octocat" },
      };
      dbUpsertProject(projectRow(item.id), 0);
      dbUpsertProject(item, 0);
      expect(dbGetProject(item.id)).toEqual(item);
    });

    it("a project with an initial pinned base", () => {
      const item = { ...projectRow("pinned-base"), worktreeBaseBranch: "origin/main" };
      dbUpsertProject(projectRow(item.id), 0);
      dbUpsertProject(item, 0);
      expect(dbGetProject(item.id)).toEqual(item);
    });

    it("a project whose pinned base is replaced", () => {
      const item = { ...projectRow("pinned-base-updated"), worktreeBaseBranch: "develop" };
      dbUpsertProject({ ...projectRow(item.id), worktreeBaseBranch: "origin/main" }, 0);
      dbUpdateProject(item);
      expect(dbGetProject(item.id)).toEqual(item);
    });

    it("a project whose pinned base is cleared", () => {
      const item = projectRow("pinned-base-cleared");
      dbUpsertProject({ ...projectRow(item.id), worktreeBaseBranch: "develop" }, 0);
      dbUpdateProject(item);
      expect(dbGetProject(item.id)).toStrictEqual(item);
    });

    it("a project with ordered pinned branches", () => {
      const item = { ...projectRow("pinned-branches"), pinnedBranches: ["release", "develop"] };
      dbUpsertProject(projectRow(item.id), 0);
      dbUpsertProject(item, 0);
      expect(dbGetProject(item.id)).toEqual(item);
    });

    it("a project whose pinned branches are cleared", () => {
      const item = projectRow("pinned-branches-cleared");
      dbUpsertProject({ ...projectRow(item.id), pinnedBranches: ["release", "develop"] }, 0);
      dbUpdateProject({ ...item, pinnedBranches: [] });
      expect(dbGetProject(item.id)).toStrictEqual(item);
    });
  });

  it("upgrades a schema-68 database by adding the branch pin columns", () => {
    dbUpsertProject(
      {
        id: "legacy-project",
        name: "Legacy project",
        location: { kind: "posix", path: "/tmp/legacy-project" },
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      0,
    );
    closeDatabase();
    const databasePath = join(dir, "state.sqlite");
    const legacy = nativeBindingEnv
      ? new Database(databasePath, { nativeBinding: nativeBindingEnv })
      : new Database(databasePath);
    legacy.exec(`
      ALTER TABLE projects DROP COLUMN worktree_base_branch;
      ALTER TABLE projects DROP COLUMN pinned_branches;
      UPDATE app_state SET value = '68' WHERE key = 'schema_version';
    `);
    legacy.close();

    initDatabase(databasePath);

    const projectColumns = getSqlite().prepare("PRAGMA table_info(projects)").all() as Array<{
      name: string;
    }>;
    expect(projectColumns.map((column) => column.name)).toEqual(
      expect.arrayContaining(["worktree_base_branch", "pinned_branches"]),
    );
    expect(dbGetState("schema_version")).toBe(String(LATEST_SCHEMA_VERSION));
    const legacyProject = dbGetProject("legacy-project");
    expect(legacyProject?.name).toBe("Legacy project");
    expect(legacyProject).not.toHaveProperty("worktreeBaseBranch");
    expect(legacyProject).not.toHaveProperty("pinnedBranches");
  });

  it("upgrades a schema-70 database by adding the plugin overrides column", () => {
    dbUpsertProject(
      {
        id: "legacy-project",
        name: "Legacy project",
        location: { kind: "posix", path: "/tmp/legacy-project" },
        pinnedBranches: ["main"],
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      0,
    );
    closeDatabase();
    const databasePath = join(dir, "state.sqlite");
    const legacy = nativeBindingEnv
      ? new Database(databasePath, { nativeBinding: nativeBindingEnv })
      : new Database(databasePath);
    legacy.exec(`
      ALTER TABLE projects DROP COLUMN plugin_overrides;
      UPDATE app_state SET value = '70' WHERE key = 'schema_version';
    `);
    legacy.close();

    initDatabase(databasePath);

    const projectColumns = getSqlite().prepare("PRAGMA table_info(projects)").all() as Array<{
      name: string;
    }>;
    expect(projectColumns.map((column) => column.name)).toContain("plugin_overrides");
    expect(dbGetState("schema_version")).toBe(String(LATEST_SCHEMA_VERSION));
    const legacyProject = dbGetProject("legacy-project");
    expect(legacyProject?.pinnedBranches).toEqual(["main"]);
    expect(legacyProject).not.toHaveProperty("pluginOverrides");
  });

  it("round-trips project plugin overrides and drops an empty or malformed value", () => {
    const project = {
      id: "plugins-project",
      name: "Plugins",
      location: { kind: "posix" as const, path: "/tmp/plugins-project" },
      pluginOverrides: { sentry: true, devices: false },
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    dbUpsertProject(project, 0);
    expect(dbGetProject(project.id)?.pluginOverrides).toEqual({ sentry: true, devices: false });

    dbUpdateProject({ ...project, pluginOverrides: {} });
    expect(dbGetProject(project.id)).not.toHaveProperty("pluginOverrides");

    getSqlite()
      .prepare("UPDATE projects SET plugin_overrides = ? WHERE id = ?")
      .run('{"sentry":"yes"}', project.id);
    expect(dbGetProject(project.id)).not.toHaveProperty("pluginOverrides");
  });

  it("round-trips the project workspace through the projects table", () => {
    const project = {
      id: "project-1",
      name: "Test project",
      location: { kind: "posix" as const, path: "/tmp/project" },
      createdAt: "2026-01-01T00:00:00.000Z",
    };

    // Unfiled by default — a project created before workspaces existed must not
    // come back pinned to some arbitrary group.
    expect(dbGetProject(project.id)).toStrictEqual(project);

    const filed = { ...project, workspaceId: "ws-work" };
    dbUpsertProject(structuredClone(filed), 0);
    expect(dbGetProject(project.id)).toStrictEqual(filed);

    const moved = { ...project, workspaceId: "ws-side" };
    dbUpsertProject(structuredClone(moved), 0);
    expect(dbGetProject(project.id)).toStrictEqual(moved);

    // Unfiling clears the column rather than leaving the previous value behind.
    dbUpsertProject(structuredClone(project), 0);
    expect(dbGetProject(project.id)).toStrictEqual(project);
  });

  it("round-trips the project icon through the projects table", () => {
    const project = {
      id: "project-1",
      name: "Test project",
      location: { kind: "posix" as const, path: "/tmp/project" },
      createdAt: "2026-01-01T00:00:00.000Z",
    };

    // Projects created before icons existed keep the default glyph.
    expect(dbGetProject(project.id)).toStrictEqual(project);

    dbUpsertProject({ ...structuredClone(project), icon: "lucide:rocket" }, 0);
    expect(dbGetProject(project.id)).toStrictEqual({ ...project, icon: "lucide:rocket" });

    dbUpsertProject({ ...structuredClone(project), icon: "auto" }, 0);
    expect(dbGetProject(project.id)).toStrictEqual({ ...project, icon: "auto" });

    // Clearing the icon removes the field rather than leaving the old value.
    dbUpsertProject(structuredClone(project), 0);
    expect(dbGetProject(project.id)).toStrictEqual(project);
  });

  it("migrates a schema-v32 project before persisting its GitHub account", () => {
    closeDatabase();
    const databasePath = join(dir, "schema-v32.sqlite");
    const legacy = nativeBindingEnv
      ? new Database(databasePath, { nativeBinding: nativeBindingEnv })
      : new Database(databasePath);
    legacy.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        location_kind TEXT NOT NULL,
        location_path TEXT,
        location_distro TEXT,
        location_linux_path TEXT,
        location_unc_path TEXT,
        last_draft_config TEXT,
        scripts TEXT,
        search_settings TEXT,
        worktree_location TEXT,
        mcp_servers TEXT,
        workspace_id TEXT,
        disabled INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE TABLE app_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      INSERT INTO projects (
        id, name, location_kind, location_path, disabled, sort_order, created_at
      ) VALUES (
        'legacy-project', 'Legacy project', 'posix', '/tmp/legacy-project', 0, 0,
        '2026-01-01T00:00:00.000Z'
      );
      INSERT INTO app_state (key, value) VALUES ('schema_version', '32');
    `);
    legacy.close();

    initDatabase(databasePath);

    expect(dbGetState("schema_version")).toBe(String(LATEST_SCHEMA_VERSION));
    const legacyProject = dbGetProject("legacy-project");
    expect(legacyProject).toMatchObject({
      id: "legacy-project",
      name: "Legacy project",
      location: { kind: "posix", path: "/tmp/legacy-project" },
    });
    expect(legacyProject?.ghAccount).toBeUndefined();

    dbUpsertProject({ ...legacyProject!, ghAccount: { host: "github.com", login: "octocat" } }, 0);
    expect(dbGetProject("legacy-project")?.ghAccount).toEqual({
      host: "github.com",
      login: "octocat",
    });
    dbUpsertProject(legacyProject!, 0);
    expect(dbGetProject("legacy-project")?.ghAccount).toBeUndefined();
  });

  it("repairs a schema-v28 database that is missing the workspace column", () => {
    closeDatabase();
    const databasePath = join(dir, "partial-v28.sqlite");
    const legacy = nativeBindingEnv
      ? new Database(databasePath, { nativeBinding: nativeBindingEnv })
      : new Database(databasePath);
    legacy.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        location_kind TEXT NOT NULL,
        location_path TEXT,
        location_distro TEXT,
        location_linux_path TEXT,
        location_unc_path TEXT,
        last_draft_config TEXT,
        scripts TEXT,
        search_settings TEXT,
        mcp_servers TEXT,
        disabled INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE TABLE app_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      INSERT INTO app_state (key, value) VALUES ('schema_version', '28');
    `);
    legacy.close();

    initDatabase(databasePath);

    const columns = getSqlite().prepare("PRAGMA table_info(projects)").all() as {
      name: string;
    }[];
    expect(columns.some((column) => column.name === "workspace_id")).toBe(true);
    expect(dbGetState("schema_version")).toBe(String(LATEST_SCHEMA_VERSION));
  });

  it("repairs safe schema drift even when the database claims the latest version", () => {
    closeDatabase();
    const databasePath = join(dir, "corrupt-v29.sqlite");
    const corrupt = nativeBindingEnv
      ? new Database(databasePath, { nativeBinding: nativeBindingEnv })
      : new Database(databasePath);
    corrupt.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        location_kind TEXT NOT NULL,
        location_path TEXT,
        location_distro TEXT,
        location_linux_path TEXT,
        location_unc_path TEXT,
        last_draft_config TEXT,
        scripts TEXT,
        search_settings TEXT,
        mcp_servers TEXT,
        disabled INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE TABLE app_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      INSERT INTO projects (
        id, name, location_kind, location_path, disabled, sort_order, created_at
      ) VALUES (
        'legacy-project', 'Legacy project', 'posix', '/tmp/legacy-project', 0, 0,
        '2026-01-01T00:00:00.000Z'
      );
      INSERT INTO app_state (key, value) VALUES ('schema_version', '29');
    `);
    corrupt.close();

    initDatabase(databasePath);

    const columns = getSqlite().prepare("PRAGMA table_info(projects)").all() as {
      name: string;
    }[];
    expect(columns.some((column) => column.name === "workspace_id")).toBe(true);
    expect(dbGetState("schema_version")).toBe(String(LATEST_SCHEMA_VERSION));
    expect(dbGetProject("legacy-project")).toMatchObject({
      id: "legacy-project",
      name: "Legacy project",
      location: { kind: "posix", path: "/tmp/legacy-project" },
    });
  });

  it("repairs and backfills archived_at when schema v35 is missing the column", () => {
    closeDatabase();
    const databasePath = join(dir, "corrupt-v35.sqlite");
    const corrupt = nativeBindingEnv
      ? new Database(databasePath, { nativeBinding: nativeBindingEnv })
      : new Database(databasePath);
    corrupt.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        location_kind TEXT NOT NULL,
        location_path TEXT,
        location_distro TEXT,
        location_linux_path TEXT,
        location_unc_path TEXT,
        last_draft_config TEXT,
        scripts TEXT,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        agent_kind TEXT NOT NULL,
        agent_instance_id TEXT,
        config TEXT NOT NULL,
        status TEXT NOT NULL,
        attention TEXT NOT NULL,
        thread_status_source TEXT,
        can_resume_with_config INTEGER NOT NULL DEFAULT 0,
        session_ref TEXT,
        terminal_prompt TEXT,
        worktree_path TEXT,
        worktree_branch TEXT,
        pr_number INTEGER,
        group_id TEXT,
        group_name TEXT,
        parent_thread_id TEXT,
        archived INTEGER NOT NULL DEFAULT 0,
        done INTEGER NOT NULL DEFAULT 0,
        done_at TEXT,
        starred INTEGER NOT NULL DEFAULT 0,
        presentation_mode TEXT NOT NULL DEFAULT 'terminal',
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        active_turn_started_at TEXT,
        last_turn_started_at TEXT,
        last_turn_ended_at TEXT
      );
      CREATE TABLE app_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      INSERT INTO projects (
        id, name, location_kind, location_path, sort_order, created_at
      ) VALUES (
        'legacy-project', 'Legacy project', 'posix', '/tmp/legacy-project', 0,
        '2026-01-01T00:00:00.000Z'
      );
      INSERT INTO threads (
        id, project_id, title, agent_kind, config, status, attention,
        can_resume_with_config, archived, done, starred, presentation_mode,
        sort_order, created_at, updated_at
      ) VALUES (
        'legacy-archived', 'legacy-project', 'Legacy archived', 'claude',
        '{"model":"sonnet"}', 'inactive', 'none', 0, 1, 0, 0, 'gui', 0,
        '2026-01-01T00:00:00.000Z', '2026-02-03T04:05:06.000Z'
      );
      INSERT INTO app_state (key, value) VALUES ('schema_version', '35');
    `);
    corrupt.close();

    initDatabase(databasePath);

    expect(dbGetThread("legacy-archived")?.archivedAt).toBe("2026-02-03T04:05:06.000Z");
    expect(dbGetState("schema_version")).toBe(String(LATEST_SCHEMA_VERSION));
  });

  it("repairs blank legacy thread models from schema v29 without changing valid configs", () => {
    const sqlite = getSqlite();
    const insert = sqlite.prepare(`
      INSERT INTO threads (
        id, project_id, title, agent_kind, config, status, attention,
        can_resume_with_config, archived, done, starred, presentation_mode,
        sort_order, created_at, updated_at
      ) VALUES (
        @id, 'project-1', @title, 'claude', @config, 'idle', 'none',
        0, 0, 0, 0, 'gui', @sortOrder,
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
      )
    `);
    insert.run({
      id: "legacy-empty-model",
      title: "Legacy",
      config: JSON.stringify({ model: "", effort: "high" }),
      sortOrder: 0,
    });
    insert.run({
      id: "valid-model",
      title: "Valid",
      config: JSON.stringify({ model: "sonnet", effort: "low" }),
      sortOrder: 1,
    });
    removeReviewScopeFixtureSchema(getSqlite());
    removeConversationSearchFixtureSchema(getSqlite());
    removeCostSchemaForDowngrade(getSqlite());
    dbSetState("schema_version", "29");

    closeDatabase();
    initDatabase(join(dir, "state.sqlite"));

    expect(dbGetState("schema_version")).toBe(String(LATEST_SCHEMA_VERSION));
    expect(dbGetThread("legacy-empty-model")?.config).toEqual({
      model: "auto",
      effort: "high",
    });
    expect(dbGetThread("valid-model")?.config).toEqual({
      model: "sonnet",
      effort: "low",
    });
  });

  it("round-trips the project workspace through the bulk renderer sync", () => {
    const project = {
      id: "project-bulk",
      name: "Bulk project",
      location: { kind: "posix" as const, path: "/tmp/project-bulk" },
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    const viewJson = JSON.stringify({ kind: "home" });

    const filed = {
      ...project,
      workspaceId: "ws-work",
      ghAccount: { host: "github.com", login: "octocat" },
    };
    dbSyncAll([structuredClone(filed)], [], viewJson);
    expect(dbGetProject(project.id)).toStrictEqual(filed);

    const moved = { ...project, workspaceId: "ws-side" };
    dbSyncAll([structuredClone(moved)], [], viewJson);
    expect(dbGetProject(project.id)).toStrictEqual(moved);

    dbSyncAll([structuredClone(project)], [], viewJson);
    expect(dbGetProject(project.id)).toStrictEqual(project);
  });

  it("round-trips the project icon through the bulk renderer sync", () => {
    const project = {
      id: "project-bulk-icon",
      name: "Bulk icon project",
      location: { kind: "posix" as const, path: "/tmp/project-bulk-icon" },
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    const viewJson = JSON.stringify({ kind: "home" });

    dbSyncAll([{ ...structuredClone(project), icon: "lucide:rocket" }], [], viewJson);
    expect(dbGetProject(project.id)).toStrictEqual({ ...project, icon: "lucide:rocket" });

    dbSyncAll([{ ...structuredClone(project), icon: "auto" }], [], viewJson);
    expect(dbGetProject(project.id)).toStrictEqual({ ...project, icon: "auto" });

    dbSyncAll([structuredClone(project)], [], viewJson);
    expect(dbGetProject(project.id)).toStrictEqual(project);
  });

  it("upgrades a schema-v32 database to carry the projects.icon column", () => {
    closeDatabase();
    const databasePath = join(dir, "upgrade-v32.sqlite");
    const legacy = nativeBindingEnv
      ? new Database(databasePath, { nativeBinding: nativeBindingEnv })
      : new Database(databasePath);
    // The exact v32 shape: every projects column except the v33 `icon`.
    legacy.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        location_kind TEXT NOT NULL,
        location_path TEXT,
        location_distro TEXT,
        location_linux_path TEXT,
        location_unc_path TEXT,
        last_draft_config TEXT,
        scripts TEXT,
        search_settings TEXT,
        worktree_location TEXT,
        mcp_servers TEXT,
        workspace_id TEXT,
        disabled INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE TABLE app_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      INSERT INTO projects (
        id, name, location_kind, location_path, disabled, sort_order, created_at
      ) VALUES (
        'v32-project', 'Pre-icon project', 'posix', '/tmp/v32-project', 0, 0,
        '2026-01-01T00:00:00.000Z'
      );
      INSERT INTO app_state (key, value) VALUES ('schema_version', '32');
    `);
    legacy.close();

    initDatabase(databasePath);

    const columns = getSqlite().prepare("PRAGMA table_info(projects)").all() as {
      name: string;
    }[];
    expect(columns.some((column) => column.name === "icon")).toBe(true);
    expect(dbGetState("schema_version")).toBe(String(LATEST_SCHEMA_VERSION));
    expect(dbGetProject("v32-project")).toMatchObject({
      id: "v32-project",
      name: "Pre-icon project",
      location: { kind: "posix", path: "/tmp/v32-project" },
    });
    expect(dbGetProject("v32-project")?.icon).toBeUndefined();
  });

  it("persists candidates with the record, refuses conflicts, and rolls back mid-write failures", async () => {
    await startNativeTestWriter(join(dir, "state.sqlite"));
    // Migrated from the retired `dbPersistExperimentState` atomicity test
    // (hop 16): the host experiment authority is the only experiment writer
    // now, so the same invariant — candidate rows and the experiment record
    // land together, and a refused write leaves prior rows and the raw store
    // value byte-identical — is proven against `dbApplyExperimentIntent`.
    const candidate = (threadId: string) => ({
      threadId,
      agentKind: "claude" as const,
      worktreeBranch: `poracode/experiment-${threadId}`,
      worktreeOwnerToken: "tok",
      worktreeState: "pending" as const,
    });
    const record = (id: string, candidateIds: [string, string]): Experiment => ({
      id,
      projectId: "project-1",
      title: `Experiment ${id}`,
      prompt: "compare",
      baseBranch: "main",
      baseCommit: "a".repeat(40),
      status: "running",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      candidates: candidateIds.map(candidate),
    });
    const spec = (experiment: Experiment, threadId: string): ExperimentCandidateThreadCreation => ({
      threadId,
      projectId: experiment.projectId,
      title: `Candidate ${threadId}`,
      agentKind: "claude",
      config: { model: "sonnet" },
      worktreeBranch: `poracode/experiment-${threadId}`,
    });
    const create = (experiment: Experiment) => ({
      kind: "create" as const,
      experimentId: experiment.id,
      record: experiment,
      threads: experiment.candidates.map(({ threadId }) => spec(experiment, threadId)),
    });

    const applied = await applyIdleExperiment(create(record("E1", ["c1", "c2"])));
    expect(applied).toMatchObject({ status: "applied", stage: "created" });
    expect(dbGetThread("c1")).toBeDefined();
    expect(dbGetThread("c2")).toBeDefined();

    const rawStoreBefore = dbGetState(EXPERIMENT_STORE_KEY);
    const rowsBefore = JSON.stringify([dbGetThread("c1"), dbGetThread("c2")]);

    const refused = await applyIdleExperiment(create(record("E2", ["c1", "c3"])));
    expect(refused).toEqual({ status: "thread_exists", threadIds: ["c1"] });

    expect(dbGetThread("c3")).toBeNull();
    expect(JSON.stringify([dbGetThread("c1"), dbGetThread("c2")])).toBe(rowsBefore);
    expect(dbGetState(EXPERIMENT_STORE_KEY)).toBe(rawStoreBefore);

    // Preserve the retired writer's stronger guarantee: a failure AFTER row
    // mutations must roll those mutations back, not merely refuse preflight.
    // The trigger verifies both candidates have already been deleted before
    // failing the store update; without the enclosing transaction they stay gone.
    if (applied.status !== "applied") throw new Error("Experiment create failed");
    const sqlite = getSqlite();
    sqlite.exec(`
      CREATE TRIGGER fail_experiment_store_update
      BEFORE UPDATE ON app_state WHEN NEW.key = '${EXPERIMENT_STORE_KEY}'
      BEGIN
        SELECT CASE
          WHEN (SELECT count(*) FROM threads WHERE id IN ('c1', 'c2')) = 0
          THEN RAISE(ABORT, 'forced failure after candidate deletion')
          ELSE RAISE(ABORT, 'store write preceded candidate deletion')
        END;
      END;
    `);
    try {
      await expect(
        applyIdleExperiment({
          kind: "remove",
          experimentId: "E1",
          revision: applied.revision,
          candidateDisposition: "delete",
        }),
      ).rejects.toThrow("forced failure after candidate deletion");
      expect(JSON.stringify([dbGetThread("c1"), dbGetThread("c2")])).toBe(rowsBefore);
      expect(dbGetState(EXPERIMENT_STORE_KEY)).toBe(rawStoreBefore);
    } finally {
      sqlite.exec("DROP TRIGGER fail_experiment_store_update");
    }
  });

  it("notifies subscribers after single and bulk project or thread writes", () => {
    let notificationCount = 0;
    const unsubscribe = onProjectThreadDataChanged(() => {
      notificationCount += 1;
    });

    dbUpsertThread(testThread(), 0);
    expect(notificationCount).toBe(1);

    dbSyncAll(
      [dbGetProject("project-1")!],
      [testThread({ title: "Synced thread" })],
      JSON.stringify({ kind: "home" }),
    );
    expect(notificationCount).toBe(2);

    unsubscribe();
    dbDeleteThread("thread-1");
    expect(notificationCount).toBe(2);
  });

  it("replays durable remote command receipts without reclaiming them", () => {
    const identity = (route: string) => ({
      route,
      principalId: "session-1",
      requestDigest: "digest-1",
    });
    expect(dbClaimRemoteCommand("command-1", identity("/api/threads/start"))).toEqual({
      state: "claimed",
    });
    dbCompleteRemoteCommand("command-1", { threadId: "thread-1" });
    expect(dbClaimRemoteCommand("command-1", identity("/api/threads/start"))).toEqual({
      state: "completed",
      response: { threadId: "thread-1" },
    });
    expect(dbClaimRemoteCommand("command-1", identity("/api/threads/thread-1/send"))).toEqual({
      state: "conflict",
    });

    expect(dbClaimRemoteCommand("command-2", identity("/api/threads/thread-1/send"))).toEqual({
      state: "claimed",
    });
    dbFailRemoteCommand("command-2");
    expect(dbClaimRemoteCommand("command-2", identity("/api/threads/thread-1/send"))).toEqual({
      state: "failed",
    });
  });

  it("marks live threads inactive on launch but leaves settled ones alone", () => {
    dbUpsertThread(
      testThread({
        id: "t-working",
        status: "working",
        attention: "working",
        activeTurnStartedAt: "2026-01-01T00:00:00.000Z",
      }),
      0,
    );
    dbUpsertThread(testThread({ id: "t-launching", status: "launching" }), 1);
    dbUpsertThread(testThread({ id: "t-inactive", status: "inactive" }), 2);
    dbUpsertThread(testThread({ id: "t-error", status: "error" }), 3);

    dbMarkLiveThreadsInactive();

    const byId = new Map(dbGetThreads().map((thread) => [thread.id, thread]));
    expect(byId.get("t-working")).toMatchObject({ status: "inactive", attention: "none" });
    expect(byId.get("t-working")?.activeTurnStartedAt).toBeUndefined();
    expect(byId.get("t-launching")).toMatchObject({
      status: "inactive",
      presentationMode: "gui",
      canResumeWithConfig: false,
    });
    expect(byId.get("t-launching")?.sessionRef).toBeUndefined();
    expect(byId.get("t-inactive")?.status).toBe("inactive");
    expect(byId.get("t-error")?.status).toBe("error");
  });
});

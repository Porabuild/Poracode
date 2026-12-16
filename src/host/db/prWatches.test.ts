import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "@/shared/sqliteCompat";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ForgeReviewScope, PrWatch } from "@/shared/contracts";
import type { PrWatchStore } from "@/host/prWatch/PrWatchService";
import { memoryStore } from "@/host/prWatch/prWatchStore.testFixtures";
import { nativeWatchTimer } from "@/host/prWatch/nativeWatchTimer";
import { createRoutedPrWatchStore } from "@/host/prWatch/writeRouting";
import { startNativeTestWriter } from "./nativeWriter.testFixtures";
import { closeAsyncDatabaseWrites } from "./asyncWrites";
import { dbDeleteProject } from "./projectWrites";
import { closeDatabase, getSqlite, initDatabase } from "./connection";
import {
  createClosedDatabaseTemplate,
  type ClosedDatabaseTemplate,
} from "./migratedDatabase.testFixtures";
import { dbUpsertProject } from "./projectWrites.testFixtures";
import {
  dbDeletePrWatch,
  dbGetPrWatch,
  dbGetPrWatches,
  dbUpsertPrWatch,
} from "./prWatches.testFixtures";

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

function watch(overrides: Partial<PrWatch> = {}): PrWatch {
  return {
    projectId: "project-1",
    prNumber: 42,
    headBranch: "feature/pr-watch",
    watchEnabled: true,
    autoMerge: false,
    agentKind: "codex",
    config: { model: "gpt-5.6", effort: "high" },
    lastCommentCursor: null,
    lastReviewCommentCursor: null,
    lastReviewCursor: null,
    lastCheckKey: null,
    activeThreadId: null,
    lastError: null,
    blockedReason: null,
    ...overrides,
  };
}

const reviewScopeFixture: ForgeReviewScope = {
  version: 1,
  forge: "gitlab",
  host: "https://gitlab.example.com",
  repository: "team/subgroup/app",
  account: {
    forge: "gitlab",
    host: "https://gitlab.example.com",
    login: "alice",
  },
};

describe.each(["real sqlite", "memory"] as const)("prWatches (%s round-trip)", (backend) => {
  const sqlite = backend === "real sqlite";
  describe.skipIf(sqlite && !sqliteAvailable)("watch round trip", () => {
    let dir: string;
    let template: ClosedDatabaseTemplate;
    let store: Pick<PrWatchStore, "list" | "get" | "upsert" | "delete">;

    beforeAll(() => {
      if (!sqlite) return;
      template = createClosedDatabaseTemplate(nativeBindingEnv);
      return () => template.cleanup();
    });

    beforeEach(() => {
      if (!sqlite) {
        store = memoryStore();
        return;
      }
      if (nativeBindingEnv) {
        process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
      }
      dir = mkdtempSync(join(tmpdir(), "poracode-pr-watch-"));
      initDatabase(template.copyInto(dir));
      dbUpsertProject(
        {
          id: "project-1",
          name: "Poracode",
          location: { kind: "posix", path: "/repo" },
          createdAt: "2026-07-25T00:00:00.000Z",
        },
        0,
      );
      store = {
        list: dbGetPrWatches,
        get: dbGetPrWatch,
        upsert: dbUpsertPrWatch,
        delete: dbDeletePrWatch,
      };
    });

    afterEach(() => {
      if (!sqlite) return;
      closeDatabase();
      rmSync(dir, { recursive: true, force: true });
      delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
    });

    it.runIf(sqlite)("updates the managed timer on receipts and project cascades", async () => {
      await startNativeTestWriter(getSqlite().name);
      try {
        const timer = nativeWatchTimer();
        await timer.prepare();
        const routed = createRoutedPrWatchStore(timer, timer);
        const row = watch({ reviewScope: reviewScopeFixture });
        const key = [row.projectId, row.prNumber] as const;
        routed.upsert(row);
        await routed.pending?.(...key);
        expect(routed.list()).toEqual([row]);
        const captured = routed.readExecutionSnapshot(...key)!;
        routed.admitExecution(captured);
        routed.patchRuntime(...key, { lastError: "check failed" });
        await routed.pending?.(...key);
        expect(timer.get(...key)?.lastError).toBe("check failed");
        routed.upsert({ ...row, headBranch: "other" });
        await routed.pending?.(...key);
        expect(() => routed.admitExecution(captured)).toThrow(
          "The PR watch changed before its fix could launch.",
        );
        await dbDeleteProject(row.projectId);
        expect(routed.list()).toEqual([]);
      } finally {
        await closeAsyncDatabaseWrites();
      }
    });

    it("a new watch", () => {
      const item = watch();
      store.upsert(item);
      expect(store.get(item.projectId, item.prNumber)).toEqual(item);
    });

    it("an existing watch with auto-merge enabled", () => {
      const item = watch({ prNumber: 43, autoMerge: true });
      store.upsert({ ...item, autoMerge: false });
      store.upsert(item);
      expect(store.list()).toEqual([item]);
    });

    it("a deleted watch", () => {
      const item = watch({ prNumber: 44, autoMerge: true });
      store.upsert(item);
      store.delete(item.projectId, item.prNumber);
      expect(store.get(item.projectId, item.prNumber)).toBeNull();
    });

    it("a watch with a blocked reason", () => {
      const item = watch({ prNumber: 45, blockedReason: "worktree-unavailable" });
      store.upsert(item);
      expect(store.get(item.projectId, item.prNumber)).toEqual(item);
    });

    it("a watch with a cleared blocked reason", () => {
      const item = watch({ prNumber: 46, blockedReason: null });
      store.upsert({ ...item, blockedReason: "worktree-unavailable" });
      store.upsert(item);
      expect(store.get(item.projectId, item.prNumber)).toEqual(item);
    });

    it("a watch with every persisted field", () => {
      const item: PrWatch = {
        ...watch({ prNumber: 47 }),
        worktreePath: "/repo/.worktrees/pr-47",
        lastCommentCursor: "comment-cursor-47",
        lastReviewCommentCursor: "review-comment-cursor-47",
        lastReviewCursor: "review-cursor-47",
        lastCheckKey: "check-key-47",
        activeThreadId: "thread-47",
        lastError: "last-error-47",
        blockedReason: "worktree-unavailable",
        reviewScope: reviewScopeFixture,
      };
      store.upsert(item);
      expect(store.get(item.projectId, item.prNumber)).toEqual(item);
    });

    it("a disabled watch without optional fields", () => {
      const item: PrWatch = {
        projectId: "project-1",
        prNumber: 48,
        headBranch: "feature/pr-watch",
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
      store.upsert(item);
      expect(store.get(item.projectId, item.prNumber)).toStrictEqual(item);
    });

    it("a watch that keeps its review scope when a save omits it", () => {
      const seeded = watch({ prNumber: 49, reviewScope: reviewScopeFixture });
      store.upsert(seeded);
      const updated = watch({ prNumber: 49, autoMerge: true });
      store.upsert(updated);
      expect(store.get(updated.projectId, updated.prNumber)).toEqual({
        ...updated,
        reviewScope: reviewScopeFixture,
      });
    });

    it("a watch that replaces its review scope when a save provides one", () => {
      store.upsert(watch({ prNumber: 50, reviewScope: reviewScopeFixture }));
      const updated = watch({
        prNumber: 50,
        reviewScope: {
          ...reviewScopeFixture,
          account: { ...reviewScopeFixture.account, login: "bob" },
        },
      });
      store.upsert(updated);
      expect(store.get(updated.projectId, updated.prNumber)).toEqual(updated);
    });
  });
});

describe.skipIf(!sqliteAvailable)("prWatches (upgrade from a pre-blocked-reason database)", () => {
  let dir: string;

  beforeEach(() => {
    if (nativeBindingEnv) {
      process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
    }
    dir = mkdtempSync(join(tmpdir(), "poracode-pr-watch-upgrade-"));
  });

  afterEach(() => {
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
    delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
  });

  it("adds blocked_reason to a table created before schema 32", () => {
    const dbPath = join(dir, "state.sqlite");
    // A schema-31 database: pr_watches exists without blocked_reason, and
    // app_state claims the migrations are done, so `CREATE TABLE IF NOT EXISTS`
    // will not fix the shape on its own.
    const legacy = new Database(
      dbPath,
      nativeBindingEnv ? { nativeBinding: nativeBindingEnv } : {},
    );
    legacy.exec(`
      CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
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
        worktree_location TEXT,
        workspace_id TEXT,
        mcp_servers TEXT,
        disabled INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE TABLE pr_watches (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        pr_number INTEGER NOT NULL,
        head_branch TEXT NOT NULL,
        worktree_path TEXT,
        watch_enabled INTEGER NOT NULL DEFAULT 1,
        auto_merge INTEGER NOT NULL DEFAULT 0,
        agent_kind TEXT,
        config TEXT,
        last_comment_cursor TEXT,
        last_review_comment_cursor TEXT,
        last_review_cursor TEXT,
        last_check_key TEXT,
        active_thread_id TEXT,
        last_error TEXT,
        PRIMARY KEY (project_id, pr_number)
      );
      INSERT INTO app_state (key, value) VALUES ('schema_version', '31');
      INSERT INTO projects (id, name, location_kind, location_path, created_at)
        VALUES ('project-1', 'Poracode', 'posix', '/repo', '2026-07-25T00:00:00.000Z');
      INSERT INTO pr_watches (project_id, pr_number, head_branch, agent_kind, config)
        VALUES ('project-1', 42, 'feature/pr-watch', 'codex', '{"model":"gpt-5.6"}');
    `);
    legacy.close();

    initDatabase(dbPath);

    const migrated = dbGetPrWatch("project-1", 42);
    expect(migrated?.blockedReason).toBeNull();
    dbUpsertPrWatch({ ...migrated!, blockedReason: "agent-unavailable" });
    expect(dbGetPrWatch("project-1", 42)?.blockedReason).toBe("agent-unavailable");
  });
});

import { startNativeTestWriter } from "./nativeWriter.testFixtures";
import { closeAsyncDatabaseWrites } from "./asyncWrites";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  EXPERIMENT_STORE_KEY,
  EXPERIMENT_STORE_VERSION,
  type GitWorktreeInfo,
  type Project,
  type Thread,
} from "@/shared/contracts";
import { assertRemoteGitMutationExperimentSafe } from "@/host/remote/experimentOwnership";
import { closeDatabase, getSqlite, initDatabase } from "./connection";
import {
  createClosedDatabaseTemplate,
  type ClosedDatabaseTemplate,
} from "./migratedDatabase.testFixtures";
import { dbGetThread } from "./projectsThreads.testFixtures";
import { dbSetState } from "./appState.testFixtures";
import { dbUpsertThread } from "./threadWrites.testFixtures";
import { dbUpsertProject } from "./projectWrites.testFixtures";
import { nativeBindingEnv, testThread } from "./runtimeItems.testFixtures";
import { dbBeginWorktreeObservation, dbReconcileProjectWorktrees } from "./worktreeLinks";

const project: Project = {
  id: "project-1",
  name: "Repo",
  location: { kind: "posix", path: "/repo" },
  createdAt: "2026-01-01T00:00:00.000Z",
};
const worktree: GitWorktreeInfo = {
  path: "/repo/worktree",
  branch: "renamed-branch",
  commit: "abc123",
  isMain: false,
};

describe("persisted worktree links", () => {
  let dir: string;
  let template: ClosedDatabaseTemplate;

  beforeAll(() => {
    template = createClosedDatabaseTemplate(nativeBindingEnv);
    return () => template.cleanup();
  });

  beforeEach(async () => {
    if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
    mkdirSync("tmp", { recursive: true });
    dir = mkdtempSync(join("tmp", "worktree-links-"));
    initDatabase(template.copyInto(dir));
    await startNativeTestWriter(getSqlite().name);
    dbUpsertProject(project, 0);
  });
  afterEach(async () => {
    await closeAsyncDatabaseWrites();
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
    delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
  });

  function seed(id: string, overrides: Partial<Thread> = {}): Thread {
    const thread = {
      ...testThread(),
      id,
      worktreePath: worktree.path,
      worktreeBranch: "saved-branch",
      ...overrides,
    };
    dbUpsertThread(thread, 42);
    return dbGetThread(id)!;
  }

  it("repairs previous-release branch links for every sibling without changing other saved fields", async () => {
    const active = seed("active");
    const archived = seed("archived", { archived: true });
    const orderBefore = getSqlite().prepare("SELECT id, sort_order FROM threads ORDER BY id").all();

    expect(await dbReconcileProjectWorktrees(project.id, [worktree])).toEqual([
      "active",
      "archived",
    ]);
    expect(dbGetThread(active.id)).toEqual({ ...active, worktreeBranch: worktree.branch });
    expect(dbGetThread(archived.id)).toEqual({ ...archived, worktreeBranch: worktree.branch });
    expect(getSqlite().prepare("SELECT id, sort_order FROM threads ORDER BY id").all()).toEqual(
      orderBefore,
    );
    expect(await dbReconcileProjectWorktrees(project.id, [worktree])).toEqual([]);
  });

  describe("dbReconcileProjectWorktrees", () => {
    it("moves a registered branch to its observed path", async () => {
      const thread = seed("moved-branch", {
        worktreePath: "/repo/old-worktree",
        worktreeBranch: worktree.branch,
      });
      expect(await dbReconcileProjectWorktrees(project.id, [worktree])).toEqual([thread.id]);
      expect(dbGetThread(thread.id)).toEqual({
        ...thread,
        worktreePath: worktree.path,
        workspaceGrantRevision: 1,
      });
    });

    it("renames a branch at its registered path", async () => {
      const thread = seed("renamed-branch", { worktreeBranch: worktree.branch });
      expect(
        await dbReconcileProjectWorktrees(project.id, [{ ...worktree, branch: "next-name" }]),
      ).toEqual([thread.id]);
      expect(dbGetThread(thread.id)).toEqual({ ...thread, worktreeBranch: "next-name" });
    });

    it("preserves a link with no registered worktree", async () => {
      const thread = seed("missing-link", {
        worktreePath: "/repo/missing",
        worktreeBranch: "main",
      });
      expect(await dbReconcileProjectWorktrees(project.id, [])).toEqual([]);
      expect(dbGetThread(thread.id)).toEqual(thread);
    });

    it("preserves a missing link when its branch is on the main worktree", async () => {
      const thread = seed("main-link", { worktreePath: "/repo/missing", worktreeBranch: "main" });
      expect(
        await dbReconcileProjectWorktrees(project.id, [
          { ...worktree, branch: "main", isMain: true },
        ]),
      ).toEqual([]);
      expect(dbGetThread(thread.id)).toEqual(thread);
    });

    it("does not modify threads owned by another project", async () => {
      dbUpsertProject({ ...project, id: "other" }, 1);
      const thread = seed("other-thread", { projectId: "other" });
      expect(await dbReconcileProjectWorktrees(project.id, [worktree])).toEqual([]);
      expect(dbGetThread(thread.id)).toEqual(thread);
    });

    it("preserves the path from an applied newer observation", async () => {
      const thread = seed("stale-applied", { worktreeBranch: worktree.branch });
      const older = dbBeginWorktreeObservation(project.id);
      const newer = dbBeginWorktreeObservation(project.id);
      const moved = { ...worktree, path: "/repo/moved-wt" };
      expect(await dbReconcileProjectWorktrees(project.id, [moved], newer)).toEqual([thread.id]);
      expect(await dbReconcileProjectWorktrees(project.id, [worktree], older)).toBeNull();
      expect(dbGetThread(thread.id)).toEqual({
        ...thread,
        worktreePath: moved.path,
        workspaceGrantRevision: 1,
      });
    });

    it("preserves the stored path when a newer observation never applies", async () => {
      const thread = seed("stale-pending", {
        worktreePath: "/repo/moved-wt",
        worktreeBranch: worktree.branch,
      });
      const pending = dbBeginWorktreeObservation(project.id);
      dbBeginWorktreeObservation(project.id);
      expect(await dbReconcileProjectWorktrees(project.id, [worktree], pending)).toBeNull();
      expect(dbGetThread(thread.id)).toEqual(thread);
    });
  });

  it("refuses a Git result for a project moved after the observation", async () => {
    const thread = seed("relocated");
    const observation = dbBeginWorktreeObservation(project.id, project.location);
    getSqlite().prepare("UPDATE projects SET location_path=? WHERE id=?").run("/new", project.id);
    const moved = dbGetThread(thread.id);
    expect(moved?.workspaceGrantRevision).toBe(1);
    expect(await dbReconcileProjectWorktrees(project.id, [worktree], observation)).toBeNull();
    expect(dbGetThread(thread.id)).toEqual(moved);
  });

  it("does not apply an observation to a reopened database", async () => {
    const thread = seed("linked");
    const observation = dbBeginWorktreeObservation(project.id);
    await closeAsyncDatabaseWrites();
    closeDatabase();
    initDatabase(join(dir, "state.sqlite"));
    await startNativeTestWriter(getSqlite().name);
    expect(await dbReconcileProjectWorktrees(project.id, [worktree], observation)).toBeNull();
    expect(dbGetThread(thread.id)).toEqual(thread);
  });

  it("preserves experiment custody for both frozen and repaired worktree identities", async () => {
    seed("candidate", { worktreePath: "/repo/old-wt", worktreeBranch: "candidate-old" });
    const experiment = {
      id: "experiment",
      projectId: project.id,
      title: "Compare",
      prompt: "Compare",
      baseBranch: "main",
      baseCommit: "a".repeat(40),
      candidates: [
        {
          threadId: "candidate",
          agentKind: "codex",
          worktreePath: "/repo/old-wt",
          worktreeBranch: "candidate-old",
          worktreeOwnerToken: "experiment:candidate",
          worktreeState: "owned",
        },
        {
          threadId: "other-candidate",
          agentKind: "codex",
          worktreePath: "/repo/other",
          worktreeBranch: "candidate-other",
          worktreeOwnerToken: "experiment:other",
          worktreeState: "owned",
        },
      ],
      status: "running",
      createdAt: project.createdAt,
      updatedAt: project.createdAt,
    };
    dbSetState(
      EXPERIMENT_STORE_KEY,
      JSON.stringify({ state: { experiments: { experiment } }, version: EXPERIMENT_STORE_VERSION }),
    );
    await dbReconcileProjectWorktrees(project.id, [
      { ...worktree, path: "/repo/new-wt", branch: "candidate-old" },
    ]);
    await dbReconcileProjectWorktrees(project.id, [
      { ...worktree, path: "/repo/new-wt", branch: "candidate-new" },
    ]);
    for (const path of ["/repo/old-wt", "/repo/new-wt"]) {
      await expect(
        assertRemoteGitMutationExperimentSafe("gitStagePaths", {
          projectLocation: { kind: "posix", path },
          filePaths: ["one", "two"],
          unstage: false,
        }),
      ).rejects.toThrow("Experiment candidates");
      await expect(
        assertRemoteGitMutationExperimentSafe("gitRevertAll", {
          projectLocation: { kind: "posix", path },
        }),
      ).rejects.toThrow("Experiment candidates");
    }
    for (const branch of ["candidate-old", "candidate-new"]) {
      await expect(
        assertRemoteGitMutationExperimentSafe("gitDeleteBranch", {
          projectLocation: project.location,
          branch,
        }),
      ).rejects.toThrow("Experiment candidates");
    }
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "@/shared/contracts";
import { closeAsyncDatabaseWrites } from "./asyncWrites";
import { dbClaimCheckpointRevertOperation } from "./checkpointRevert.testFixtures";
import { ThreadCheckpointRevertActiveError } from "./checkpointRevertOperations";
import { getSqlite } from "./connection";
import { onThreadsDeleted } from "./deletedThreadNotifications";
import { openNativeTestDatabase } from "./nativeWriter.testFixtures";
import { onProjectThreadDataChanged } from "./projectThreadChanges";
import { dbGetProject, dbGetThread } from "./projectsThreads.testFixtures";
import { dbUpsertThread } from "./threadWrites.testFixtures";
import { dbRegisterProject, dbUpdateProject, dbDeleteProject } from "./projectWrites";
import { nativeBindingEnv, sqliteAvailable, testThread } from "./runtimeItems.testFixtures";

const project: Project = {
  id: "project-1",
  name: "Repo",
  createdAt: "2026-01-01T00:00:00.000Z",
  location: { kind: "posix", path: "/repo" },
  ghAccount: { host: "github.com", login: "fixture" },
};

describe.skipIf(!sqliteAvailable)("native project lifecycle", () => {
  beforeEach(async () => {
    if (nativeBindingEnv) vi.stubEnv("PORACODE_BETTER_SQLITE3_NATIVE_BINDING", nativeBindingEnv);
    const close = await openNativeTestDatabase();
    return async () => {
      await close();
      vi.unstubAllEnvs();
    };
  });
  it("publishes only one insert for competing registrations with the same location", async ({
    onTestFinished,
  }) => {
    getSqlite().pragma("query_only=ON");
    const changed = vi.fn<() => void>();
    onTestFinished(onProjectThreadDataChanged(changed));
    const results = await Promise.all([
      dbRegisterProject(project, 1),
      dbRegisterProject({ ...project, id: "other" }, 2),
    ]);
    expect(results.filter((row) => row === null)).toHaveLength(1);
    const stored = [dbGetProject(project.id), dbGetProject("other")].filter(Boolean);
    expect(stored).toHaveLength(1);
    expect(results.find(Boolean)).toMatchObject({
      id: stored[0]?.id,
      ghAccount: project.ghAccount,
    });
    expect(changed).toHaveBeenCalledOnce();
  });
  it("merges independent edits and retains opaque draft bytes, account and fractional order", async () => {
    await dbRegisterProject(project, 1);
    const draft = JSON.stringify({
      agentKind: "codex",
      model: "future",
      selectionBinding: { version: 777, opaque: true },
    });
    const db = getSqlite();
    db.prepare("UPDATE projects SET last_draft_config=?,sort_order=0.125 WHERE id=?").run(
      draft,
      project.id,
    );
    const original = dbGetProject(project.id)!;
    db.pragma("query_only=ON");
    await dbUpdateProject({ ...original, name: "Renamed" }, original);
    const fresh = await dbUpdateProject({ ...original, workspaceId: "workspace" }, original);
    expect(fresh).toMatchObject({
      name: "Renamed",
      ghAccount: project.ghAccount,
      workspaceId: "workspace",
    });
    await expect(dbUpdateProject({ ...original, name: "Lost" }, original)).rejects.toThrow(
      /Project settings changed/,
    );
    expect(
      db
        .prepare("SELECT name,last_draft_config,sort_order FROM projects WHERE id=?")
        .get(project.id),
    ).toEqual({ name: "Renamed", last_draft_config: draft, sort_order: 0.125 });
    const cleared = await dbUpdateProject({ ...fresh, ghAccount: undefined }, fresh);
    expect(cleared.ghAccount).toBeUndefined();
    expect(dbGetProject(project.id)?.ghAccount).toBeUndefined();
  });
  it("refuses removal during checkpoint revert before capture or publication", async ({
    onTestFinished,
  }) => {
    await dbRegisterProject(project, 1);
    const thread = testThread();
    dbUpsertThread(thread, 1);
    dbClaimCheckpointRevertOperation({
      operationKey: "running",
      threadId: thread.id,
      checkpointItemId: "item",
      projectLocationJson: JSON.stringify(project.location),
      configJson: null,
    });
    const deleted = vi.fn<(ids: readonly string[]) => void>();
    onTestFinished(onThreadsDeleted(deleted));
    await expect(dbDeleteProject(project.id)).rejects.toBeInstanceOf(
      ThreadCheckpointRevertActiveError,
    );
    expect(dbGetThread(thread.id)).toBeTruthy();
    expect(getSqlite().prepare("SELECT * FROM memory_capture_spool").all()).toEqual([]);
    expect(deleted).not.toHaveBeenCalled();
  });
  it("reviews a late member before committing and announces only the confirmed cascade", async ({
    onTestFinished,
  }) => {
    await dbRegisterProject(project, 1);
    const thread = testThread();
    dbUpsertThread(thread, 1);
    dbUpsertThread({ ...thread, id: "late" }, 2);
    const deleted = vi.fn<(ids: readonly string[]) => void>();
    onTestFinished(onThreadsDeleted(deleted));
    await dbDeleteProject(project.id);
    expect(deleted).toHaveBeenCalledExactlyOnceWith(expect.arrayContaining([thread.id, "late"]));
    expect(dbGetProject(project.id)).toBeNull();
    expect(dbGetThread("late")).toBeNull();
  });
  it("refuses writes when the native owner is unavailable", async () => {
    await dbRegisterProject(project, 1);
    await closeAsyncDatabaseWrites();
    await expect(dbRegisterProject({ ...project, id: "other" }, 2)).rejects.toThrow(
      "Native host unavailable",
    );
    await expect(dbUpdateProject({ ...project, name: "Lost" }, project)).rejects.toThrow(
      "Native host unavailable",
    );
    await expect(dbDeleteProject(project.id)).rejects.toThrow("Native host unavailable");
    expect(dbGetProject(project.id)?.name).toBe(project.name);
  });
});

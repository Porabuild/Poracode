// Offline seeds and independent parity references. Production uses projectWrites.
import type { Project } from "@/shared/contracts";
import { getSqlite } from "./connection";
import { prepareProjectUpsertStatement, runProjectUpsert } from "./upsertStatements";
import { notifyProjectThreadDataChanged } from "./projectThreadChanges";
import {
  assertSelectionDataReplaceable,
  assertStoredProjectDraftReplaceable,
} from "./persistedSelectionData";
import { projectMutableRow } from "./rowMappers";
import { dbAssertNoRunningCheckpointRevert } from "./checkpointAdmission.testFixtures";
import { notifyThreadsDeleted } from "./deletedThreadNotifications";
import { dbDiscardThreadRuntimeWrites } from "./runtimeItems";
import { forgetRuntimeThreadDurableGap } from "./runtimePersistenceRuntime";

export function dbUpsertProject(project: Project, sortOrder: number): void {
  const sqlite = getSqlite();
  runProjectUpsert(prepareProjectUpsertStatement(sqlite), project, sortOrder);
  notifyProjectThreadDataChanged();
}

export function dbUpdateProject(project: Project): void {
  const sqlite = getSqlite();
  sqlite
    .transaction(() => {
      assertStoredProjectDraftReplaceable(sqlite, project.id);
      assertSelectionDataReplaceable(project.lastDraftConfig);
      sqlite
        .prepare(
          `UPDATE projects SET
         name = @name,
         icon = @icon,
         location_kind = @locationKind,
         location_path = @locationPath,
         location_distro = @locationDistro,
         location_linux_path = @locationLinuxPath,
         location_unc_path = @locationUncPath,
         last_draft_config = @lastDraftConfig,
         scripts = @scripts,
         search_settings = @searchSettings,
         worktree_location = @worktreeLocation,
         mcp_servers = @mcpServers,
         gh_account = @ghAccount,
         worktree_base_branch = @worktreeBaseBranch,
         pinned_branches = @pinnedBranches,
         plugin_overrides = @pluginOverrides,
         workspace_id = @workspaceId,
         disabled = @disabled
       WHERE id = @id`,
        )
        .run({ id: project.id, ...projectMutableRow(project) });
    })
    .immediate();
  notifyProjectThreadDataChanged();
}

export function dbDeleteProject(projectId: string): void {
  const sqlite = getSqlite();
  const threadIds = (
    sqlite.prepare("SELECT id FROM threads WHERE project_id = ?").all(projectId) as {
      id: string;
    }[]
  ).map((row) => row.id);
  // Same custody rule as dbDeleteProject's per-thread counterpart: any thread
  // of the project with a running revert blocks the whole project deletion.
  dbAssertNoRunningCheckpointRevert(threadIds);
  // Notes are not foreign-key cascaded. A failure in either deletion must
  // retain the rows backing pending canonical events until a successful retry.
  sqlite.transaction(() => {
    sqlite.prepare("DELETE FROM projects WHERE id = ?").run(projectId);
    sqlite.prepare("DELETE FROM project_notes WHERE project_id = ?").run(projectId);
  })();
  // The transaction (including the cascaded thread rows) has committed.
  notifyThreadsDeleted(threadIds);
  for (const threadId of threadIds) {
    dbDiscardThreadRuntimeWrites(threadId);
    forgetRuntimeThreadDurableGap(threadId);
  }
  notifyProjectThreadDataChanged();
}

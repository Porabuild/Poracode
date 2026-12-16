import { z } from "zod";
import {
  parseSavedWorkspaceDirectories,
  workspaceDirectorySelectionSchema,
  workspaceGrantRevisionSchema,
} from "@/shared/workspaceDirectorySelection";
import { getSqlite } from "./profileConnection";
import {
  type WorkspaceGrantOperationState,
  type WorkspaceGrantOperation,
  tokenSchema,
  ownerSchema,
} from "./threadWorkspaceGrants";
export * from "./threadWorkspaceGrants";
interface OperationRow {
  thread_id: string;
  operation_token: string;
  expected_revision: number;
  owner_json: string;
  candidate_json: string;
  state: WorkspaceGrantOperationState;
}

/** Capture authoritative identity, project location, worktree and execution ownership. */
export function dbReadThreadWorkspaceGrantOwner(threadId: string): {
  owner: string;
  revision: number;
  /** Owner-only revisions never opt legacy threads into an explicitly committed scope. */
  hasCommittedScope: boolean;
  additionalDirectories: z.infer<typeof workspaceDirectorySelectionSchema>;
} {
  const row = getSqlite()
    .prepare(`SELECT
      t.additional_directories, t.workspace_grant_revision,
      t.workspace_owner_incarnation, t.workspace_grants_initialized,
      json_array(t.id, t.created_at, t.project_id, p.created_at,
        p.location_kind, p.location_path, p.location_distro, p.location_linux_path, p.location_unc_path,
        t.worktree_path, t.agent_kind, t.agent_instance_id, t.presentation_mode,
        json_extract(t.config, '$.executionEnvironment'),
        t.workspace_owner_incarnation, t.workspace_grant_revision) AS owner
    FROM threads t JOIN projects p ON p.id = t.project_id WHERE t.id = ?`)
    .get(threadId) as
    | {
        additional_directories: string;
        workspace_grant_revision: number;
        workspace_owner_incarnation: string;
        workspace_grants_initialized: number;
        owner: string;
      }
    | undefined;
  if (!row) throw new Error("Workspace grant owner does not exist");
  const revision = workspaceGrantRevisionSchema.parse(row.workspace_grant_revision);
  const additionalDirectories = parseSavedWorkspaceDirectories(row.additional_directories);
  if (
    typeof row.workspace_owner_incarnation !== "string" ||
    !/^[0-9a-f]{32}$/.test(row.workspace_owner_incarnation) ||
    (row.workspace_grants_initialized !== 0 && row.workspace_grants_initialized !== 1) ||
    (row.workspace_grants_initialized === 0 && additionalDirectories.length > 0) ||
    (row.workspace_grants_initialized === 1 && revision === 0)
  ) {
    throw new Error("Invalid workspace grant owner metadata");
  }
  return {
    owner: ownerSchema.parse(row.owner),
    revision,
    hasCommittedScope: row.workspace_grants_initialized === 1,
    additionalDirectories,
  };
}

export function dbGetThreadWorkspaceGrantOperation(
  threadId: string,
  operationToken: string,
): WorkspaceGrantOperation | null {
  const row = getSqlite()
    .prepare(
      "SELECT * FROM thread_workspace_grant_operations WHERE thread_id = ? AND operation_token = ?",
    )
    .get(threadId, tokenSchema.parse(operationToken)) as OperationRow | undefined;
  if (!row) return null;
  return {
    threadId: row.thread_id,
    operationToken: row.operation_token,
    expectedRevision: workspaceGrantRevisionSchema.parse(row.expected_revision),
    owner: ownerSchema.parse(row.owner_json),
    candidate: parseSavedWorkspaceDirectories(row.candidate_json),
    state: row.state,
  };
}

/** Recovery reads unresolved custody only; it must reconcile effects before releasing it. */
export function dbGetUnresolvedThreadWorkspaceGrantOperation(
  threadId: string,
): WorkspaceGrantOperation | null {
  const row = getSqlite()
    .prepare(`SELECT operation_token FROM thread_workspace_grant_operations
    WHERE thread_id = ? AND state IN ('pending', 'dispatched', 'ambiguous')`)
    .get(threadId) as { operation_token: string } | undefined;
  return row ? dbGetThreadWorkspaceGrantOperation(threadId, row.operation_token) : null;
}

/** Reference writer for parity tests only. */
import { z } from "zod";
import { getSqlite } from "./connection";
import { notifyProjectThreadDataChanged } from "./projectThreadChanges";
import {
  workspaceDirectorySelectionSchema,
  workspaceGrantRevisionSchema,
} from "@/shared/workspaceDirectorySelection";
import {
  dbReadThreadWorkspaceGrantOwner,
  dbGetThreadWorkspaceGrantOperation,
  type WorkspaceGrantOperation,
  tokenSchema,
  ownerSchema,
} from "./workspaceGrantReads.testFixtures";

function assertOwner(threadId: string, owner: string, revision: number): void {
  const current = dbReadThreadWorkspaceGrantOwner(threadId);
  if (current.owner !== owner || current.revision !== revision) {
    throw new Error("Workspace grant owner or revision conflict");
  }
}

/**
 * Inputs must already be canonically validated by the future host service/runtime.
 * This store checks structure/custody only; it never infers runtime open success.
 * Same-body replay returns its recorded state and never repeats runtime effects.
 */
export function dbBeginThreadWorkspaceGrantOperation(
  input: Omit<WorkspaceGrantOperation, "state">,
): WorkspaceGrantOperation {
  const operationToken = tokenSchema.parse(input.operationToken);
  const expectedRevision = workspaceGrantRevisionSchema
    .max(Number.MAX_SAFE_INTEGER - 1)
    .parse(input.expectedRevision);
  const owner = ownerSchema.parse(input.owner);
  const candidate = workspaceDirectorySelectionSchema.parse(input.candidate);
  return getSqlite()
    .transaction(() => {
      const existing = dbGetThreadWorkspaceGrantOperation(input.threadId, operationToken);
      if (existing) {
        if (
          existing.owner !== owner ||
          existing.expectedRevision !== expectedRevision ||
          JSON.stringify(existing.candidate) !== JSON.stringify(candidate)
        ) {
          throw new Error("Workspace grant operation token conflict");
        }
        return existing;
      }
      assertOwner(input.threadId, owner, expectedRevision);
      getSqlite()
        .prepare(`INSERT INTO thread_workspace_grant_operations
      (thread_id, operation_token, expected_revision, owner_json, candidate_json, state)
      VALUES (?, ?, ?, ?, ?, 'pending')`)
        .run(input.threadId, operationToken, expectedRevision, owner, JSON.stringify(candidate));
      return {
        threadId: input.threadId,
        operationToken,
        expectedRevision,
        owner,
        candidate,
        state: "pending" as const,
      };
    })
    .immediate();
}

function requireOperation(threadId: string, operationToken: string): WorkspaceGrantOperation {
  const operation = dbGetThreadWorkspaceGrantOperation(threadId, operationToken);
  if (!operation) throw new Error("Workspace grant operation token not found");
  return operation;
}

/** Mark before the first external effect. No retry or transition out of ambiguity to dispatch. */
export function dbMarkThreadWorkspaceGrantDispatched(
  threadId: string,
  operationToken: string,
): void {
  getSqlite()
    .transaction(() => {
      const operation = requireOperation(threadId, operationToken);
      if (operation.state !== "pending")
        throw new Error("Workspace grant operation is not pending");
      assertOwner(threadId, operation.owner, operation.expectedRevision);
      getSqlite()
        .prepare(
          "UPDATE thread_workspace_grant_operations SET state = 'dispatched' WHERE thread_id = ? AND operation_token = ? AND state = 'pending'",
        )
        .run(threadId, operationToken);
    })
    .immediate();
}

/** Atomic CAS publication. Caller must hold runtime reservation and confirmed quiescent open. */
export function dbCommitThreadWorkspaceGrants(threadId: string, operationToken: string): number {
  const revision = getSqlite()
    .transaction(() => {
      const operation = requireOperation(threadId, operationToken);
      if (operation.state !== "dispatched")
        throw new Error("Workspace grant operation is not dispatched");
      assertOwner(threadId, operation.owner, operation.expectedRevision);
      const result = getSqlite()
        .prepare(`UPDATE threads SET additional_directories = ?, workspace_grant_revision = workspace_grant_revision + 1,
        workspace_grants_initialized = 1
      WHERE id = ? AND workspace_grant_revision = ?`)
        .run(JSON.stringify(operation.candidate), threadId, operation.expectedRevision);
      if (result.changes !== 1) throw new Error("Workspace grant revision conflict");
      getSqlite()
        .prepare(
          "UPDATE thread_workspace_grant_operations SET state = 'committed' WHERE thread_id = ? AND operation_token = ? AND state = 'dispatched'",
        )
        .run(threadId, operationToken);
      return operation.expectedRevision + 1;
    })
    .immediate();
  notifyProjectThreadDataChanged();
  return revision;
}

/**
 * 'failed' asserts positive no-effect/retirement evidence, including during recovery.
 * Uncertain disposal MUST use 'ambiguous', which retains exclusive custody.
 * No error payload is persisted; candidates and tokens remain bounded.
 */
export function dbSettleThreadWorkspaceGrantFailure(
  threadId: string,
  operationToken: string,
  state: "ambiguous" | "failed",
): void {
  z.enum(["ambiguous", "failed"]).parse(state);
  getSqlite()
    .transaction(() => {
      const operation = requireOperation(threadId, operationToken);
      if (
        operation.state === "committed" ||
        operation.state === "failed" ||
        (state === "ambiguous" && operation.state !== "dispatched")
      ) {
        throw new Error("Invalid workspace grant failure transition");
      }
      getSqlite()
        .prepare(
          "UPDATE thread_workspace_grant_operations SET state = ? WHERE thread_id = ? AND operation_token = ? AND state = ?",
        )
        .run(state, threadId, operationToken, operation.state);
    })
    .immediate();
}

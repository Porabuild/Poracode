import { z } from "zod";
import { bindNativeStorage } from "./nativeStorage";

export type CheckpointRevertProviderPhase =
  | "pending"
  | "completed"
  | "failed"
  | "ambiguous"
  | "skipped_no_turns"
  | "skipped_missing_checkpoint";
export type CheckpointRevertFilesPhase =
  | "pending"
  | "completed"
  | "failed"
  | "skipped_no_location"
  | "skipped_missing_checkpoint";
export type CheckpointRevertTruncatePhase = "pending" | "completed" | "noop";
export type CheckpointRevertOutcome =
  | "running"
  | "completed"
  | "completed_local_only"
  | "ambiguous"
  | "failed";

export interface CheckpointRevertOperationRow {
  operationKey: string;
  threadId: string;
  checkpointItemId: string;
  numTurns: number;
  projectLocationJson: string | null;
  configJson: string | null;
  /** Absolute provider revert target (WS2 stage 3), journalled before the
   * restore side effect. `null` when the provider lacks anchors or the
   * anchor has not been created yet. */
  providerAnchorJson: string | null;
  providerPhase: CheckpointRevertProviderPhase;
  filesPhase: CheckpointRevertFilesPhase;
  truncatePhase: CheckpointRevertTruncatePhase;
  removedAnchors: string[];
  outcome: CheckpointRevertOutcome;
  createdAt: number;
  updatedAt: number;
}

export type CheckpointRevertClaim =
  | { kind: "claimed"; row: CheckpointRevertOperationRow }
  | { kind: "resume"; row: CheckpointRevertOperationRow }
  | { kind: "replay"; row: CheckpointRevertOperationRow };

export interface ClaimCheckpointRevertOperationInput {
  operationKey: string;
  threadId: string;
  checkpointItemId: string;
  projectLocationJson: string | null;
  configJson: string | null;
  /**
   * Caller-supplied project location, when the caller explicitly provided one.
   * `undefined` means the caller omitted it and `projectLocationJson` was
   * resolved server-side from durable state. Only an explicit caller payload
   * participates in same-ID conflict detection: server-derived context may
   * legitimately change between a settled operation and its replay, and a
   * replay must retain the frozen result rather than misclassify derived
   * drift as a new client payload.
   */
  explicitProjectLocationJson?: string | null;
}

/**
 * A thread (or project) must not be deleted while a compound checkpoint revert
 * is mid-flight: the journal row is claimed before the revert's first side
 * effect and settled only after its last one, so a `running` row is exactly
 * the durable claim the per-thread revert lock is held under. A crash leaves
 * the row running on purpose — the next revert attempt resumes and settles it
 * (a resumed attempt whose checkpoint is already gone settles as a completed
 * noop), so the operator remedy is one retry of the revert, never manual
 * journal edits.
 */
export class ThreadCheckpointRevertActiveError extends Error {
  readonly code = "CHECKPOINT_REVERT_ACTIVE";

  constructor(
    readonly threadIds: readonly string[],
    readonly operationKeys: readonly string[],
  ) {
    super(
      `Thread deletion refused: a checkpoint revert is still running for ` +
        `${threadIds.join(", ")} (${operationKeys.join(", ")}). Re-run the checkpoint revert ` +
        "once so it resumes and settles, then delete; the journal is never edited behind " +
        "the operation.",
    );
    this.name = "ThreadCheckpointRevertActiveError";
  }
}

const admission = z.strictObject({
  threadIds: z.string().array(),
  operationKeys: z.string().array(),
  unresolved: z.boolean(),
});

/** Check before external effects under the host's mutation lock. Rust
 * repeats the journal check inside the final delete transaction. */
export async function dbAssertNoRunningCheckpointRevert(
  threadIds: readonly string[],
  workspaceRefusal?: string,
): Promise<void> {
  if (!threadIds.length) return;
  const result = admission.parse(
    await bindNativeStorage().request("read_mutation_admission", {
      threadIds,
      workspace: workspaceRefusal !== undefined,
    }),
  );
  if (result.threadIds.length)
    throw new ThreadCheckpointRevertActiveError(result.threadIds, result.operationKeys);
  if (result.unresolved)
    throw new Error(workspaceRefusal ?? "Unresolved workspace grant operation.");
}

import type { CheckpointRevertOperationRow } from "@/host/db/checkpointRevertOperations";
import type { CheckpointEvent, CheckpointStep } from "@/host/db/nativeCheckpointStore";
import type { SupervisorClient } from "@/host/supervisor/SupervisorClient";
import type { ProjectLocation } from "@/shared/contracts/common";
import type { ThreadConfig } from "@/shared/contracts/config";
import {
  createRevertAnchorResultSchema,
  providerRevertAnchorSchema,
} from "@/shared/contracts/thread";

function providerFailure(error: unknown): CheckpointEvent {
  return {
    kind:
      error instanceof Error && error.message.includes("timed out")
        ? "providerAmbiguous"
        : "providerFailed",
  };
}

/** Execute exactly one effect authorized by the native journal. Protocol,
 * guard and storage errors must propagate separately from provider failures. */
export async function runCheckpointEffect(
  client: SupervisorClient,
  step: Exclude<CheckpointStep, "failed" | "finish" | "replay">,
  row: CheckpointRevertOperationRow,
  intact: (location: ProjectLocation) => boolean,
): Promise<CheckpointEvent> {
  const { threadId, checkpointItemId, numTurns } = row;
  if (step === "files") {
    const projectLocation = row.projectLocationJson
      ? (JSON.parse(row.projectLocationJson) as ProjectLocation)
      : null;
    if (!projectLocation || !intact(projectLocation)) return { kind: "filesSkipped" };
    try {
      await client.call("restoreFileCheckpoint", { threadId, checkpointItemId, projectLocation });
      return { kind: "filesCompleted" };
    } catch {
      return { kind: "filesFailed" };
    }
  }
  const target = {
    threadId,
    ...(row.configJson ? { config: JSON.parse(row.configJson) as ThreadConfig } : {}),
  };
  // The caller holds the supervisor's per-thread coordinator across every phase.
  const options = { skipThreadMutation: true };
  if (step === "plan") {
    let result: unknown;
    try {
      result = await client.call("createRevertAnchor", { ...target, numTurns }, options);
    } catch (error) {
      // Providers without absolute targets declare this capability via IPC.
      if (error instanceof Error && error.message.includes("does not support revert anchors"))
        return { kind: "unsupported" };
      return providerFailure(error);
    }
    return { kind: "anchored", anchor: createRevertAnchorResultSchema.parse(result).anchor };
  }
  const anchor =
    step === "restore"
      ? providerRevertAnchorSchema.parse(JSON.parse(row.providerAnchorJson ?? "null"))
      : null;
  try {
    if (anchor) await client.call("restoreToRevertAnchor", { ...target, anchor }, options);
    else await client.call("rollbackThreadConversation", { ...target, numTurns }, options);
    return { kind: "providerCompleted" };
  } catch (error) {
    return providerFailure(error);
  }
}

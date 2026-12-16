import type { ProviderRevertAnchor } from "@/shared/contracts/thread";
import { threadSchema } from "@/shared/contracts/thread";
import { projectSchema } from "@/shared/contracts/project";
import { z } from "zod";
import type {
  ClaimCheckpointRevertOperationInput,
  CheckpointRevertOperationRow,
} from "./checkpointRevertOperations";
import { bindNativeStorage } from "./nativeStorage";
import { commitRuntimeThreadPrefixAsync, runNativeTruncate } from "./runtimePersistenceRuntime";

const journalRow = z.object({
  operationKey: z.string(),
  threadId: z.string(),
  checkpointItemId: z.string(),
  numTurns: z.number().int().nonnegative(),
  projectLocationJson: z.string().nullable(),
  configJson: z.string().nullable(),
  providerAnchorJson: z.string().nullable(),
  providerPhase: z.enum([
    "pending",
    "completed",
    "failed",
    "ambiguous",
    "skipped_no_turns",
    "skipped_missing_checkpoint",
  ]),
  filesPhase: z.enum([
    "pending",
    "completed",
    "failed",
    "skipped_no_location",
    "skipped_missing_checkpoint",
  ]),
  truncatePhase: z.enum(["pending", "completed", "noop"]),
  removedAnchors: z.array(z.string()),
  outcome: z.enum(["running", "completed", "completed_local_only", "ambiguous", "failed"]),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
}) satisfies z.ZodType<CheckpointRevertOperationRow>;

const plan = z.object({
  step: z.enum(["plan", "restore", "rollback", "files", "finish", "failed", "replay"]),
  row: journalRow,
});
const claim = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("missing") }),
  plan.extend({ kind: z.enum(["claimed", "resume", "replay"]) }),
]);
export type CheckpointStep = z.infer<typeof plan>["step"];
export type CheckpointEvent =
  | { kind: "anchored"; anchor: ProviderRevertAnchor }
  | {
      kind:
        | "unsupported"
        | "rollbackRefused"
        | "providerCompleted"
        | "providerFailed"
        | "providerAmbiguous"
        | "filesCompleted"
        | "filesSkipped"
        | "filesFailed";
    };

function verifyTarget(
  row: CheckpointRevertOperationRow,
  expected: Pick<CheckpointRevertOperationRow, "operationKey" | "threadId" | "checkpointItemId">,
) {
  if (
    row.threadId !== expected.threadId ||
    row.checkpointItemId !== expected.checkpointItemId ||
    row.operationKey !== expected.operationKey
  )
    throw new Error("Checkpoint revert target changed.");
}

const mutation = z.object({ truncated: z.boolean(), clearedInterruptedTurn: z.boolean() });
const refused = z.union([
  z.object({ activeStatus: z.enum(["working", "launching"]) }),
  z.object({ inherited: z.literal(true) }),
]);
const contextSchema = z.object({
  thread: threadSchema.nullable(),
  project: projectSchema.nullable(),
  inherited: z.boolean().optional(),
});
const standalone = z.union([
  refused,
  mutation.extend({ removedCompletedTurnAnchors: z.array(z.string()) }),
]);
const settlement = z.union([refused, mutation.extend({ row: journalRow })]);

/** Bind before waiting for the per-thread lock. An old continuation must
 * never submit work to the replacement profile, even with the same IDs. */
export function bindCheckpointStore() {
  const owner = bindNativeStorage();
  return {
    assertOwner: owner.assertOwner,
    async context(threadId: string, itemId: string) {
      const context = contextSchema.parse(
        await owner.request("read_checkpoint_context", { id: threadId, itemId }),
      );
      if (
        context.thread &&
        (context.thread.id !== threadId ||
          context.inherited === undefined ||
          (context.project && context.project.id !== context.thread.projectId))
      )
        throw new Error("Invalid checkpoint context.");
      return context;
    },
    async flush(threadId: string) {
      owner.assertOwner();
      await commitRuntimeThreadPrefixAsync(threadId);
      owner.assertOwner();
    },
    async begin(input: ClaimCheckpointRevertOperationInput) {
      const result = claim.parse(await owner.request("begin_checkpoint_revert", { ...input }));
      if (result.kind === "missing") return null;
      verifyTarget(result.row, input);
      if (
        (result.kind === "replay") !== (result.step === "replay") ||
        result.step === "rollback" ||
        result.step === "failed"
      )
        throw new Error("Invalid checkpoint revert plan.");
      return result;
    },
    async advance(current: CheckpointRevertOperationRow, event: CheckpointEvent) {
      const { operationKey, threadId, checkpointItemId } = current;
      const next = plan.parse(
        await owner.request("advance_checkpoint_revert", {
          operationKey,
          threadId,
          checkpointItemId,
          event,
        }),
      );
      verifyTarget(next.row, current);
      if (
        next.step === "replay" ||
        (next.step === "plan" && event.kind !== "rollbackRefused") ||
        (next.step === "restore" && event.kind !== "anchored") ||
        (next.step === "rollback" && event.kind !== "unsupported") ||
        (next.step === "files" && event.kind.startsWith("files"))
      )
        throw new Error("Invalid checkpoint revert transition.");
      return next;
    },
    truncate(threadId: string, itemId: string, guard: () => void) {
      return runNativeTruncate(threadId, async () => {
        owner.assertOwner();
        guard();
        return standalone.parse(
          await owner.request("truncate_thread_runtime_after", { threadId, itemId }),
        );
      });
    },
    finish(current: CheckpointRevertOperationRow, guard: () => void) {
      const { threadId, checkpointItemId: itemId, operationKey } = current;
      return runNativeTruncate(threadId, async () => {
        owner.assertOwner();
        guard();
        const receipt = settlement.parse(
          await owner.request("finish_checkpoint_revert", { threadId, itemId, operationKey }),
        );
        if ("row" in receipt) verifyTarget(receipt.row, current);
        if (
          "row" in receipt &&
          (receipt.row.truncatePhase === "pending" ||
            receipt.row.outcome === "running" ||
            receipt.row.outcome === "failed")
        )
          throw new Error("Invalid checkpoint revert settlement.");
        return receipt;
      });
    },
  };
}
export type CheckpointStore = ReturnType<typeof bindCheckpointStore>;

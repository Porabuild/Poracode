import { z } from "zod";
import {
  MAX_EXPERIMENT_CANDIDATES,
  type Experiment,
  type ExperimentCandidateRowUpdate,
  type ExperimentCandidateThreadCreation,
} from "@/shared/contracts";
import { memorySpoolAt } from "@/host/memory/settingsReader";
import { bindNativeStorage } from "./nativeStorage";
import {
  requestCatalogWrite,
  writeCatalog,
  type CatalogIntentCommittedSignal,
} from "./catalogIntents";
import { parseStoredExperimentRecord, readExperimentStoreSnapshot } from "./experimentStore";
import { notifyThreadsDeleted } from "./deletedThreadNotifications";
import { notifyProjectThreadDataChanged } from "./projectThreadChanges";
import { beginProjectExperimentOperation, isProjectRemoving } from "./projectLifecycleGuard";
import { dbDiscardThreadRuntimeWrites } from "./runtimeItems";
import { forgetRuntimeThreadDurableGap } from "./runtimePersistenceRuntime";

export type DbExperimentIntentCommand =
  | {
      readonly kind: "create";
      readonly experimentId: string;
      readonly record: Experiment;
      readonly threads: readonly ExperimentCandidateThreadCreation[];
    }
  | {
      readonly kind: "replace";
      readonly experimentId: string;
      readonly revision: string;
      readonly record: Experiment;
      readonly rows: readonly ExperimentCandidateRowUpdate[];
    }
  | {
      readonly kind: "remove";
      readonly experimentId: string;
      readonly revision: string;
      readonly candidateDisposition: "delete" | "release";
    };

const revision = z.string().regex(/^xh1:[0-9a-f]{64}$/);
const refused = z.union([
  z.strictObject({
    status: z.enum([
      "state_unavailable",
      "already_exists",
      "not_found",
      "project_missing",
      "project_mismatch",
      "project_removing",
      "experiment_state_too_large",
      "revision_conflict",
    ]),
  }),
  z.strictObject({
    status: z.enum([
      "thread_exists",
      "thread_not_candidate",
      "thread_project_mismatch",
      "candidate_row_missing",
      "candidate_ownership_changed",
      "candidate_session_present",
      "checkpoint_revert_running",
    ]),
    threadIds: z.array(z.string()).min(1),
  }),
]);
const applied = z.strictObject({
  status: z.literal("applied"),
  revision,
  stage: z.enum(["created", "replaced", "removed", "unchanged"]),
  touchedThreadIds: z.array(z.string()),
  deletedThreadIds: z.array(z.string()),
});
const planReceipt = z.strictObject({
  status: z.literal("plan"),
  retiringThreadIds: z.array(z.string()).max(MAX_EXPERIMENT_CANDIDATES),
  proof: z.string().regex(/^[a-f0-9]{64}$/),
});
type RefusedExperimentOutcome = z.infer<typeof refused>;
export type DbExperimentIntentStage = z.infer<typeof applied>["stage"];
export type DbExperimentIntentOutcome =
  | RefusedExperimentOutcome
  | (Omit<z.infer<typeof applied>, "deletedThreadIds"> & { deletedThreadIds?: string[] });
export type DbExperimentReconcileOutcome =
  | { readonly kind: "resume" }
  | { readonly kind: "unresolved" };
export const MAX_EXPERIMENT_CUSTODY_THREADS = MAX_EXPERIMENT_CANDIDATES;

interface Baseline {
  readonly storage: ReturnType<typeof bindNativeStorage>;
  readonly baseline: string;
  readonly projectId: string | undefined;
}
export type DbExperimentIntentPlan = z.infer<typeof planReceipt> & Baseline;

async function inspect(
  command: DbExperimentIntentCommand,
): Promise<Baseline | RefusedExperimentOutcome> {
  const storage = bindNativeStorage();
  const id = command.experimentId;
  const snapshot = await readExperimentStoreSnapshot(storage, [id]);
  if (snapshot.status !== "ok") return { status: "state_unavailable" };
  const present = Object.hasOwn(snapshot.records, id);
  const prior = present ? parseStoredExperimentRecord(id, snapshot.records[id]) : null;
  if (present && !prior) return { status: "state_unavailable" };
  const projectId = command.kind === "remove" ? prior?.projectId : command.record.projectId;
  if (projectId && isProjectRemoving(projectId)) return { status: "project_removing" };
  return { storage, baseline: snapshot.revision, projectId };
}

/** Keep the original writer, validated baseline and retirement proof across
 * the supervisor await. No recalculated plan can expand a confirmed delete. */
export async function dbPreflightExperimentIntent(
  command: DbExperimentIntentCommand,
): Promise<DbExperimentIntentPlan | RefusedExperimentOutcome> {
  const inspected = await inspect(command);
  if ("status" in inspected) return inspected;
  const result = z.union([planReceipt, refused]).parse(
    await inspected.storage.request("experiment_intent", {
      phase: "preflight",
      command,
      baseline: inspected.baseline,
    }),
  );
  if (inspected.projectId && isProjectRemoving(inspected.projectId))
    return { status: "project_removing" };
  return result.status === "plan" ? { ...result, ...inspected } : result;
}

export async function dbApplyExperimentIntent(
  command: DbExperimentIntentCommand,
  plan: DbExperimentIntentPlan,
  onCommitted?: CatalogIntentCommittedSignal,
): Promise<DbExperimentIntentOutcome> {
  const { storage, baseline, projectId, proof } = plan;
  storage.assertOwner();
  if (projectId && isProjectRemoving(projectId)) return { status: "project_removing" };
  const release = projectId ? beginProjectExperimentOperation(projectId) : undefined;
  try {
    const receipt = await requestCatalogWrite(
      "experiment_intent",
      {
        phase: "apply",
        baseline,
        proof,
        command,
        memorySpoolAt: memorySpoolAt(),
        now: new Date().toISOString(),
      },
      z.union([applied, refused]),
    );
    if (receipt.status !== "applied") return receipt;
    const { deletedThreadIds, ...outcome } = receipt;
    if (receipt.stage !== "unchanged") onCommitted?.();
    notifyThreadsDeleted(deletedThreadIds);
    for (const threadId of deletedThreadIds) {
      dbDiscardThreadRuntimeWrites(threadId);
      forgetRuntimeThreadDurableGap(threadId);
    }
    if (receipt.stage !== "unchanged") notifyProjectThreadDataChanged();
    return deletedThreadIds.length ? receipt : outcome;
  } finally {
    release?.();
  }
}

export async function dbReconcileExperimentIntent(
  command: DbExperimentIntentCommand,
): Promise<DbExperimentReconcileOutcome> {
  try {
    const inspected = await inspect(command);
    if ("status" in inspected) return { kind: "unresolved" };
    const result = await inspected.storage.request("experiment_intent", {
      phase: "reconcile",
      command,
      baseline: inspected.baseline,
    });
    if (z.strictObject({ kind: z.literal("resume") }).safeParse(result).success)
      return { kind: "resume" };
  } catch {
    // A failed read cannot prove that retrying an uncertain command is safe.
  }
  return { kind: "unresolved" };
}

const removed = z.strictObject({ status: z.literal("ok"), removedIds: z.array(z.string()) });
export async function dbRemoveProjectExperiments(
  projectId: string,
  recordIds: readonly string[],
  onCommitted?: CatalogIntentCommittedSignal,
): Promise<z.infer<typeof removed> | { status: "unavailable" }> {
  if (!recordIds.length) return { status: "ok", removedIds: [] };
  const storage = bindNativeStorage();
  for (let attempt = 0; attempt < 3; attempt++) {
    const snapshot = await readExperimentStoreSnapshot(storage, recordIds);
    if (snapshot.status !== "ok") break;
    const ids = recordIds.filter(
      (id) =>
        Object.hasOwn(snapshot.records, id) &&
        parseStoredExperimentRecord(id, snapshot.records[id])?.projectId === projectId,
    );
    if (!ids.length) return { status: "ok", removedIds: [] };
    storage.assertOwner();
    const result = await writeCatalog(
      "experiment_intent",
      {
        phase: "apply",
        baseline: snapshot.revision,
        command: { kind: "remove-project", projectId, recordIds: ids },
        now: new Date().toISOString(),
      },
      z.union([removed, refused]),
      (r) => r.status === "ok" && r.removedIds.length > 0,
      onCommitted,
    );
    if (result.status === "ok") return result;
    if (result.status !== "revision_conflict") break;
  }
  return { status: "unavailable" };
}

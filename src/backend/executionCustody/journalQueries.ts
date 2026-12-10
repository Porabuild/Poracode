import Database from "better-sqlite3";
import { LEGACY_UNVERIFIED_PREDISPATCH, RETIREMENT_OUTCOME } from "./schema";
import type { ExecutionClaim, ExecutionOperation } from "./journalTypes";
import { retirementOperationId, uuid } from "./journalValidation";

export const claimSelect = `SELECT execution_generation_id AS executionGenerationId, root_id AS rootId,
  scope_kind AS scopeKind, scope_key AS scopeKey, launch_digest AS launchDigest,
  root_epoch AS rootEpoch, lease_id AS leaseId, executor_instance_id AS executorInstanceId,
  os_pid AS pid, os_creation_time AS creationTicks, job_name AS jobName,
  executor_kind AS executorKind, wsl_distro AS wslDistro, wsl_pid AS wslPid,
  wsl_process_start AS wslProcessStart, wsl_daemon_instance_id AS wslDaemonInstanceId,
  stream_generation_id AS streamGenerationId, output_byte_high_water AS outputByteHighWater,
  state, desired_state AS desiredState FROM execution_claims`;
export const operationSelect = `SELECT operation_id AS operationId, execution_generation_id AS executionGenerationId,
  scope_kind AS scopeKind, scope_key AS scopeKey, kind, request_digest AS requestDigest, root_epoch AS rootEpoch,
  operation_seq AS operationSeq, lease_id AS leaseId, controller_incarnation AS controllerIncarnation, state
  FROM execution_operations`;
export const NOT_ADMITTED_OUTCOME = "executor-not-admitted-v1";
export const INVENTORY_NOT_ADMITTED_OUTCOME = "executor-inventory-not-admitted-v1";
export const NOT_ATTEMPTED_OUTCOME = "supervisor-not-attempted-v1";
export const EXECUTOR_RETIREMENT_OUTCOME = "executor-retirement-proof-v1";
export const INVENTORY_RETIREMENT_OUTCOME = "executor-inventory-retired-v1";
/** WSL retirement is proven only by the daemon inventory's retired record. */
export const WSL_INVENTORY_RETIREMENT_OUTCOME = "wslexec-inventory-retired-v1";

/** Lease changes are valid only when a dispatched journal operation accounts for them. */
export function leaseHistory(
  db: Database.Database,
  witness = Number.MAX_SAFE_INTEGER,
): Map<string, string[]> {
  const operations = db
    .prepare(
      `${operationSelect} WHERE kind IN ('launch', 're-adopt')
      AND lease_id IS NOT NULL AND (kind = 'launch' OR state IN
        ('dispatching', 'acknowledged', 'ambiguous', 'completed'))
      ORDER BY operation_seq`,
    )
    .all() as ExecutionOperation[];
  const histories = new Map<string, string[]>();
  for (const operation of operations) {
    if (operation.kind === "re-adopt" && (operation.operationSeq ?? Infinity) > witness) continue;
    const history = histories.get(operation.executionGenerationId) ?? [];
    history.push(operation.leaseId!);
    histories.set(operation.executionGenerationId, history);
  }
  return histories;
}

export function recordContradiction(
  db: Database.Database,
  rootEpoch: number,
  executorInstanceId: string,
  reason: string,
  evidence: unknown,
  scopes: readonly { scopeKey: string; executionGenerationId: string }[],
): number {
  let sanitizedEvidence = JSON.stringify(evidence) ?? "null";
  const keys = db
    .prepare(
      `SELECT control_key AS key FROM executor_instances WHERE control_key IS NOT NULL
    UNION SELECT control_key AS key FROM executor_provisions`,
    )
    .all() as { key: string }[];
  for (const { key } of keys) sanitizedEvidence = sanitizedEvidence.replaceAll(key, "[redacted]");
  db.prepare(
    `INSERT INTO executor_contradictions
      (executor_instance_id, root_epoch, global, reason, evidence, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    executorInstanceId,
    rootEpoch,
    scopes.length === 0 ? 1 : 0,
    reason,
    sanitizedEvidence,
    Date.now(),
  );
  const { id } = db.prepare("SELECT last_insert_rowid() AS id").get() as { id: number };
  const insert = db.prepare(`INSERT OR IGNORE INTO executor_contradiction_scopes
    (contradiction_id, scope_key, execution_generation_id) VALUES (?, ?, ?)`);
  for (const scope of scopes) insert.run(id, scope.scopeKey, scope.executionGenerationId);
  return id;
}

export function isScopeQuarantined(
  db: Database.Database,
  scopeKey: string,
  excludedRejectedGeneration?: string,
  includeGlobal = true,
): boolean {
  return (
    db.prepare("SELECT 1 FROM executor_quarantined_scopes WHERE scope_key = ?").get(scopeKey) !==
      undefined ||
    db
      .prepare(
        `SELECT 1 FROM executor_rejected_constraints WHERE scope_key = ?
        AND (? IS NULL OR execution_generation_id <> ?) LIMIT 1`,
      )
      .get(scopeKey, excludedRejectedGeneration ?? null, excludedRejectedGeneration ?? null) !==
      undefined ||
    db
      .prepare(
        `SELECT 1 FROM executor_contradictions c WHERE (? = 1 AND c.global = 1) OR EXISTS
      (SELECT 1 FROM executor_contradiction_scopes s WHERE s.contradiction_id = c.id AND s.scope_key = ?) LIMIT 1`,
      )
      .get(includeGlobal ? 1 : 0, scopeKey) !== undefined ||
    db
      .prepare(
        `SELECT 1 FROM execution_claims c JOIN execution_operations o
      ON o.execution_generation_id = c.execution_generation_id AND o.kind = 'launch'
      WHERE c.scope_key = ? AND c.state = 'retired' AND NOT (
        (o.state = 'rejected' AND o.operation_seq IS NULL AND c.executor_instance_id IS NULL
          AND COALESCE(o.outcome, '') <> ?) OR
        (o.state = 'rejected' AND COALESCE(o.outcome, '') IN (?, ?) AND c.executor_instance_id IS NOT NULL
          AND o.operation_seq IS NOT NULL AND c.lease_id IS NOT NULL AND c.root_epoch IS NOT NULL
          AND EXISTS (SELECT 1 FROM execution_operations r WHERE r.execution_generation_id = c.execution_generation_id
            AND r.kind = 'retire' AND r.state = 'completed')) OR
        (o.state = 'rejected' AND COALESCE(o.outcome, '') = ? AND c.executor_instance_id IS NOT NULL
          AND o.operation_seq IS NOT NULL AND c.lease_id IS NOT NULL AND c.root_epoch IS NOT NULL) OR
        (o.state = 'completed' AND COALESCE(o.outcome, '') = ? AND c.executor_instance_id IS NOT NULL
          AND o.operation_seq IS NOT NULL AND c.lease_id IS NOT NULL AND c.root_epoch IS NOT NULL) OR
        (o.state = 'completed' AND COALESCE(o.outcome, '') = ? AND c.executor_kind = 'wslexec-v2') OR
        (o.state <> 'rejected' AND EXISTS (SELECT 1 FROM execution_operations r
          WHERE r.execution_generation_id = c.execution_generation_id AND r.kind = 'retire'
            AND r.state = 'completed' AND r.outcome = CASE WHEN c.executor_instance_id IS NULL THEN ? ELSE ? END)
          AND (c.executor_instance_id IS NULL OR (o.operation_seq IS NOT NULL AND c.lease_id IS NOT NULL AND c.root_epoch IS NOT NULL)))
      ) LIMIT 1`,
      )
      .get(
        scopeKey,
        LEGACY_UNVERIFIED_PREDISPATCH,
        NOT_ADMITTED_OUTCOME,
        NOT_ATTEMPTED_OUTCOME,
        INVENTORY_NOT_ADMITTED_OUTCOME,
        INVENTORY_RETIREMENT_OUTCOME,
        WSL_INVENTORY_RETIREMENT_OUTCOME,
        RETIREMENT_OUTCOME,
        EXECUTOR_RETIREMENT_OUTCOME,
      ) !== undefined
  );
}

export function assertExecutorWitnessCoversClaims(db: Database.Database, witness: number): void {
  const maximum = db
    .prepare(
      `SELECT MAX(o.operation_seq) AS value FROM execution_operations o
      JOIN execution_claims c ON c.execution_generation_id = o.execution_generation_id
      WHERE c.executor_instance_id IS NOT NULL AND o.kind = 'launch' AND o.state <> 'rejected'`,
    )
    .get() as { value: number | null };
  // A dispatch may have reached the executor even if its reply was lost. A
  // possibly-unreceived dispatch therefore blocks later executor admission:
  // advancing the witness past this gap could conceal an executor rollback.
  if (witness < (maximum.value ?? 0))
    throw new Error("Executor store witness does not cover dispatched claims");
}

export function fetchOperation(
  db: Database.Database,
  operationId: string,
): ExecutionOperation | undefined {
  return db.prepare(`${operationSelect} WHERE operation_id = ?`).get(uuid(operationId)) as
    | ExecutionOperation
    | undefined;
}

export function fetchClaim(
  db: Database.Database,
  executionGenerationId: string,
): ExecutionClaim | undefined {
  return db
    .prepare(`${claimSelect} WHERE execution_generation_id = ?`)
    .get(uuid(executionGenerationId)) as ExecutionClaim | undefined;
}

export function fetchScopeClaim(
  db: Database.Database,
  threadId: string,
): ExecutionClaim | undefined {
  return db
    .prepare(
      `${claimSelect} WHERE scope_kind = 'controlled-windows-terminal' AND scope_key = ? AND state <> 'retired'`,
    )
    .get(threadId) as ExecutionClaim | undefined;
}

export function hasExactRetirementEvidence(db: Database.Database, operationId: string): boolean {
  const operation = fetchOperation(db, operationId);
  const claim = operation && fetchClaim(db, operation.executionGenerationId);
  if (
    !operation ||
    operation.kind !== "launch" ||
    !claim ||
    claim.state !== "retired" ||
    claim.desiredState !== "retire"
  )
    return false;
  const launchOutcome = db
    .prepare("SELECT outcome FROM execution_operations WHERE operation_id = ?")
    .pluck()
    .get(operation.operationId);
  // WSL retirement is proven only by the daemon inventory record, recorded
  // as the launch outcome by the recovery reconciliation. The Windows
  // job/lease/root-epoch evidence below remains untouched.
  if (claim.executorKind === "wslexec-v2") {
    return operation.state === "completed" && launchOutcome === WSL_INVENTORY_RETIREMENT_OUTCOME;
  }
  if (
    operation.state === "rejected" &&
    operation.operationSeq === null &&
    claim.executorInstanceId === null
  )
    return launchOutcome !== LEGACY_UNVERIFIED_PREDISPATCH;
  if (
    claim.executorInstanceId !== null &&
    (operation.operationSeq === null || claim.leaseId === null || claim.rootEpoch === null)
  )
    return false;
  const retirement = fetchOperation(db, retirementOperationId(operation.operationId));
  const retirementOutcome =
    retirement &&
    db
      .prepare("SELECT outcome FROM execution_operations WHERE operation_id = ?")
      .pluck()
      .get(retirement.operationId);
  return (
    (operation.state === "rejected" &&
      claim.executorInstanceId !== null &&
      (([NOT_ADMITTED_OUTCOME, NOT_ATTEMPTED_OUTCOME].includes(String(launchOutcome)) &&
        retirement?.state === "completed") ||
        launchOutcome === INVENTORY_NOT_ADMITTED_OUTCOME)) ||
    (operation.state === "completed" &&
      claim.executorInstanceId !== null &&
      launchOutcome === INVENTORY_RETIREMENT_OUTCOME) ||
    (operation.state !== "rejected" &&
      retirement?.state === "completed" &&
      retirementOutcome ===
        (claim.executorInstanceId === null ? RETIREMENT_OUTCOME : EXECUTOR_RETIREMENT_OUTCOME))
  );
}

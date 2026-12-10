import Database from "better-sqlite3";
import { LEGACY_UNVERIFIED_PREDISPATCH } from "./schema";
import type {
  ClaimState,
  CommitName,
  ExecutionAuthority,
  ExecutionClaim,
  ExecutionOperation,
  ExecutorInventoryEvidence,
  InventoryReconciliation,
  OperationState,
} from "./journalTypes";
import {
  EXECUTOR_RETIREMENT_OUTCOME,
  INVENTORY_NOT_ADMITTED_OUTCOME,
  INVENTORY_RETIREMENT_OUTCOME,
  NOT_ADMITTED_OUTCOME,
  NOT_ATTEMPTED_OUTCOME,
  claimSelect,
  leaseHistory,
  operationSelect,
} from "./journalQueries";
import {
  couldBeSameProcess,
  epoch,
  hasRetirementProof,
  jobNameMatchesExpected,
  leaseAdvanced,
  retirementOperationId,
  uuid,
} from "./journalValidation";

export function quarantineConflictingInventory(db: Database.Database): void {
  const snapshot = db
    .prepare("SELECT id, evidence FROM executor_inventory ORDER BY id DESC LIMIT 1")
    .get() as { id: number; evidence: string } | undefined;
  if (!snapshot) return;
  // V2 snapshots already contain the evidence. Rebuild missing quarantines on
  // takeover so journals written before this check remain safe without a migration.
  const items = (JSON.parse(snapshot.evidence) as ExecutorInventoryEvidence).items;
  const claims = db.prepare(claimSelect).all() as ExecutionClaim[];
  const histories = leaseHistory(db);
  const launches = new Map(
    (db.prepare(`${operationSelect} WHERE kind = 'launch'`).all() as ExecutionOperation[]).map(
      (operation) => [operation.executionGenerationId, operation],
    ),
  );
  const insert = db.prepare(`INSERT OR IGNORE INTO executor_quarantined_scopes
    (scope_key, execution_generation_id, inventory_id, created_at) VALUES (?, ?, ?, ?)`);
  for (const item of items) {
    for (const claim of claims) {
      const launch = launches.get(claim.executionGenerationId);
      if (!launch) continue;
      if (
        item.executionGenerationId !== claim.executionGenerationId &&
        item.operationId !== launch.operationId &&
        (launch.operationSeq === null || item.operationSeq !== launch.operationSeq) &&
        (claim.leaseId === null || item.leaseId !== claim.leaseId) &&
        (claim.jobName === null || item.jobName !== claim.jobName) &&
        !couldBeSameProcess(item, claim)
      )
        continue;
      const matches =
        item.executionGenerationId === claim.executionGenerationId &&
        item.operationId === launch.operationId &&
        item.operationSeq === launch.operationSeq &&
        item.scopeKey === claim.scopeKey &&
        claim.leaseId !== null &&
        (leaseAdvanced(histories, claim.executionGenerationId, item.leaseId, claim.leaseId) ||
          leaseAdvanced(histories, claim.executionGenerationId, claim.leaseId, item.leaseId)) &&
        (claim.pid === null || item.pid === null || claim.pid === item.pid) &&
        (claim.creationTicks === null ||
          item.creationTicks === null ||
          claim.creationTicks === item.creationTicks) &&
        (claim.jobName === null || item.jobName === null || claim.jobName === item.jobName) &&
        (item.jobName === null ||
          jobNameMatchesExpected(
            claim.rootId,
            claim.executionGenerationId,
            item.jobName,
            item.pid,
          ));
      if (!matches) {
        insert.run(item.scopeKey, item.executionGenerationId, snapshot.id, Date.now());
        insert.run(claim.scopeKey, item.executionGenerationId, snapshot.id, Date.now());
      }
    }
  }
}

export function addRejectedInventoryConstraints(
  db: Database.Database,
  contradictionId: number,
  items: ExecutorInventoryEvidence["items"],
  claims: ExecutionClaim[],
): void {
  const insert = db.prepare(`INSERT OR IGNORE INTO executor_rejected_constraints
    (contradiction_id, scope_key, execution_generation_id) VALUES (?, ?, ?)`);
  for (const item of items) {
    if (item.state === "not-admitted" || hasPriorExecutorRetirement(db, item)) continue;
    insert.run(contradictionId, item.scopeKey, item.executionGenerationId);
    for (const claim of claims) {
      if (couldBeSameProcess(item, claim))
        insert.run(contradictionId, claim.scopeKey, item.executionGenerationId);
    }
  }
}

export function migrateRejectedInventoryConstraints(db: Database.Database, rootId: string): void {
  // V3 retained snapshots, but could omit process-linked scopes or store an
  // independent orphan as a permanent contradiction. Preserve ambiguous
  // scopes and move only demonstrably independent orphan rows.
  const contradictions = db
    .prepare("SELECT id, evidence FROM executor_contradictions WHERE global = 0")
    .all() as { id: number; evidence: string }[];
  const snapshots = db.prepare("SELECT evidence FROM executor_inventory").all() as {
    evidence: string;
  }[];
  const claims = db.prepare(claimSelect).all() as ExecutionClaim[];
  const launches = db
    .prepare(`${operationSelect} WHERE kind = 'launch'`)
    .all() as ExecutionOperation[];
  const deleteScope = db.prepare(`DELETE FROM executor_contradiction_scopes
    WHERE contradiction_id = ? AND scope_key = ? AND execution_generation_id = ?`);
  for (const row of contradictions) {
    const evidence = JSON.parse(row.evidence) as Partial<ExecutorInventoryEvidence> & {
      reasons?: string[];
    };
    if (evidence.rootId !== rootId || !Array.isArray(evidence.items)) continue;
    const otherEvidence = [...snapshots, ...contradictions.filter((other) => other.id !== row.id)]
      .map((other) => JSON.parse(other.evidence) as Partial<ExecutorInventoryEvidence>)
      .filter(
        (other) =>
          typeof other.rootEpoch !== "number" ||
          typeof evidence.rootEpoch !== "number" ||
          other.rootEpoch <= evidence.rootEpoch,
      );
    for (const item of evidence.items) {
      const relatedClaim = claims.some((claim) => {
        const launch = launches.find(
          (operation) => operation.executionGenerationId === claim.executionGenerationId,
        );
        return (
          claim.executionGenerationId === item.executionGenerationId ||
          launch?.operationId === item.operationId ||
          (launch?.operationSeq != null && launch.operationSeq === item.operationSeq) ||
          (claim.leaseId !== null && claim.leaseId === item.leaseId) ||
          (claim.jobName !== null && claim.jobName === item.jobName)
        );
      });
      const duplicate = evidence.items.some(
        (other) =>
          other !== item &&
          (other.executionGenerationId === item.executionGenerationId ||
            other.operationId === item.operationId ||
            other.operationSeq === item.operationSeq ||
            other.leaseId === item.leaseId ||
            (item.jobName !== null && other.jobName === item.jobName)),
      );
      const priorConflict =
        (!Array.isArray(evidence.reasons) ||
          evidence.reasons.includes("Executor inventory contradicts previously witnessed rows")) &&
        otherEvidence.some(
          (other) =>
            other.rootId === rootId &&
            other.executorStoreId === evidence.executorStoreId &&
            Array.isArray(other.items) &&
            other.items.some((old) => {
              const related =
                old.executionGenerationId === item.executionGenerationId ||
                old.operationId === item.operationId ||
                old.operationSeq === item.operationSeq ||
                old.leaseId === item.leaseId;
              return (
                related &&
                (old.executionGenerationId !== item.executionGenerationId ||
                  old.operationId !== item.operationId ||
                  old.operationSeq !== item.operationSeq ||
                  old.scopeKey !== item.scopeKey ||
                  old.leaseId !== item.leaseId ||
                  (old.pid !== null && old.pid !== item.pid) ||
                  (old.creationTicks !== null && old.creationTicks !== item.creationTicks) ||
                  (old.jobName !== null && old.jobName !== item.jobName) ||
                  (old.state === "not-admitted") !== (item.state === "not-admitted") ||
                  (old.state === "retired" &&
                    (item.state !== "retired" ||
                      (old.pid === null && item.pid !== null) ||
                      (old.creationTicks === null && item.creationTicks !== null) ||
                      (hasRetirementProof(old.proof) && !hasRetirementProof(item.proof)))))
              );
            }),
        );
      if (item.state !== "not-admitted" && !relatedClaim && !duplicate && !priorConflict)
        deleteScope.run(row.id, item.scopeKey, item.executionGenerationId);
    }
    addRejectedInventoryConstraints(db, row.id, evidence.items, claims);
    for (const snapshot of snapshots) {
      const accepted = JSON.parse(snapshot.evidence) as Partial<ExecutorInventoryEvidence> & {
        provenRetiredOrphanOperationSeqs?: number[];
      };
      if (
        accepted.rootId !== rootId ||
        accepted.executorStoreId !== evidence.executorStoreId ||
        !Array.isArray(accepted.items) ||
        !Array.isArray(accepted.provenRetiredOrphanOperationSeqs)
      )
        continue;
      for (const item of evidence.items) {
        const retired = accepted.items.find(
          (candidate) =>
            candidate.executionGenerationId === item.executionGenerationId &&
            candidate.operationId === item.operationId &&
            candidate.operationSeq === item.operationSeq &&
            candidate.scopeKey === item.scopeKey &&
            candidate.leaseId === item.leaseId &&
            (item.pid === null || candidate.pid === item.pid) &&
            (item.creationTicks === null || candidate.creationTicks === item.creationTicks) &&
            (item.jobName === null || candidate.jobName === item.jobName) &&
            candidate.state === "retired" &&
            hasRetirementProof(candidate.proof),
        );
        if (retired && accepted.provenRetiredOrphanOperationSeqs.includes(item.operationSeq))
          db.prepare(
            `DELETE FROM executor_rejected_constraints
            WHERE contradiction_id = ? AND execution_generation_id = ?`,
          ).run(row.id, item.executionGenerationId);
      }
    }
  }
}

export function hasPriorExecutorRetirement(
  db: Database.Database,
  item: ExecutorInventoryEvidence["items"][number],
): boolean {
  if (item.state !== "retired" || !hasRetirementProof(item.proof)) return false;
  return (
    db
      .prepare(
        `SELECT 1 FROM execution_claims c JOIN execution_operations o
    ON o.execution_generation_id = c.execution_generation_id AND o.kind = 'launch'
    WHERE c.execution_generation_id = ? AND c.state = 'retired' AND c.desired_state = 'retire'
      AND c.executor_instance_id IS NOT NULL AND c.root_epoch IS NOT NULL
      AND c.scope_key = ? AND c.lease_id = ? AND c.os_pid IS ?
      AND c.os_creation_time IS ? AND c.job_name IS ?
      AND o.operation_id = ? AND o.operation_seq = ? AND (
        (o.state = 'completed' AND o.outcome = ?) OR
        (o.state <> 'rejected' AND EXISTS (SELECT 1 FROM execution_operations r
          WHERE r.execution_generation_id = c.execution_generation_id AND r.kind = 'retire'
            AND r.state = 'completed' AND r.outcome = ?))
      ) LIMIT 1`,
      )
      .get(
        item.executionGenerationId,
        item.scopeKey,
        item.leaseId,
        item.pid,
        item.creationTicks,
        item.jobName,
        item.operationId,
        item.operationSeq,
        INVENTORY_RETIREMENT_OUTCOME,
        EXECUTOR_RETIREMENT_OUTCOME,
      ) !== undefined
  );
}

export interface InventoryReconciliationContext {
  readonly db: Database.Database;
  readonly authority: ExecutionAuthority;
  readonly currentExecutorInstanceId: string | undefined;
  setInventoryRequired(required: boolean): void;
  commit<T>(
    name: CommitName,
    action: () => T,
    committedAuthority?: (result: T) => ExecutionAuthority,
    applyCommitted?: (result: T) => void,
  ): T;
  getExecutorWitness():
    | { executorStoreId: string; highestAdmittedOperationSeq: number }
    | undefined;
  recordContradiction(
    executorInstanceId: string,
    reason: string,
    evidence: unknown,
    scopes: readonly { scopeKey: string; executionGenerationId: string }[],
  ): number;
  hasExactRetirementEvidence(operationId: string): boolean;
  isScopeQuarantined(
    scopeKey: string,
    excludedRejectedGeneration?: string,
    includeGlobal?: boolean,
  ): boolean;
  getOperation(operationId: string): ExecutionOperation | undefined;
  setOperation(operationId: string, state: OperationState): void;
  setClaim(generation: string, state: ClaimState, desired: "run" | "retire"): void;
}

/**
 * Reconcile a complete inventory returned by epoch-offer while admission is closed.
 * Authentication, completeness, and the closed barrier are the caller's responsibility.
 */
export function reconcileInventory(
  ctx: InventoryReconciliationContext,
  input: ExecutorInventoryEvidence,
): InventoryReconciliation {
  const rootId = uuid(input.rootId);
  const authorityInstanceId = uuid(input.authorityInstanceId);
  const executorInstanceId = uuid(input.executorInstanceId);
  const executorStoreId = uuid(input.executorStoreId);
  const rootEpoch = epoch(input.rootEpoch);
  const highest = epoch(input.highestAcceptedEpoch);
  const witness = epoch(input.highestAdmittedOperationSeq);
  if (
    rootId !== ctx.authority.rootId ||
    rootEpoch !== ctx.authority.rootEpoch ||
    authorityInstanceId !== ctx.authority.authorityInstanceId ||
    executorInstanceId !== ctx.currentExecutorInstanceId ||
    highest > rootEpoch
  )
    throw new Error("Inventory does not match the current closed-barrier authority");
  if (!Array.isArray(input.items) || input.items.length > 4096)
    throw new Error("Invalid executor inventory size");
  const items = input.items.map((item) => {
    const executionGenerationId = uuid(item.executionGenerationId);
    const operationId = uuid(item.operationId);
    const leaseId = uuid(item.leaseId);
    if (
      !Number.isSafeInteger(item.operationSeq) ||
      item.operationSeq <= 0 ||
      item.operationSeq > witness ||
      typeof item.scopeKey !== "string" ||
      item.scopeKey.length === 0 ||
      item.scopeKey.length > 200 ||
      item.scopeKey.includes("\0") ||
      ![
        "starting",
        "running",
        "orphaned",
        "exited",
        "retiring",
        "retired",
        "unresolved",
        "not-admitted",
      ].includes(item.state) ||
      (item.pid !== null &&
        (!Number.isSafeInteger(item.pid) || item.pid <= 0 || item.pid > 0xffff_ffff)) ||
      (item.creationTicks !== null &&
        (typeof item.creationTicks !== "string" ||
          !/^[1-9][0-9]{0,19}$/u.test(item.creationTicks))) ||
      (item.jobName !== null &&
        (typeof item.jobName !== "string" ||
          item.jobName.length === 0 ||
          item.jobName.length > 512 ||
          item.jobName.includes("\0"))) ||
      (item.remainingLeaseMs !== undefined &&
        item.remainingLeaseMs !== null &&
        (!Number.isSafeInteger(item.remainingLeaseMs) || item.remainingLeaseMs < 0)) ||
      (item.state === "orphaned" &&
        (item.pid === null || item.creationTicks === null || item.remainingLeaseMs == null)) ||
      (item.proof !== null &&
        (typeof item.proof !== "object" ||
          typeof item.proof.executorConfirmed !== "boolean" ||
          typeof item.proof.kernelEmpty !== "boolean" ||
          typeof item.proof.resourcesJoined !== "boolean" ||
          typeof item.proof.launchEffectsFenced !== "boolean"))
    )
      throw new Error("Invalid executor inventory item");
    return {
      executionGenerationId,
      operationId,
      operationSeq: item.operationSeq,
      scopeKey: item.scopeKey,
      leaseId,
      state: item.state,
      pid: item.pid,
      creationTicks: item.creationTicks,
      jobName: item.jobName,
      ...(item.remainingLeaseMs !== undefined ? { remainingLeaseMs: item.remainingLeaseMs } : {}),
      proof: item.proof && {
        executorConfirmed: item.proof.executorConfirmed,
        kernelEmpty: item.proof.kernelEmpty,
        resourcesJoined: item.proof.resourcesJoined,
        launchEffectsFenced: item.proof.launchEffectsFenced,
      },
    };
  });
  const inventoryText = JSON.stringify(items);
  const keys = ctx.db
    .prepare(
      `SELECT control_key AS key FROM executor_instances WHERE control_key IS NOT NULL
    UNION SELECT control_key AS key FROM executor_provisions`,
    )
    .all() as { key: string }[];
  if (keys.some(({ key }) => inventoryText.includes(key)))
    throw new Error("Invalid executor inventory evidence");
  ctx.setInventoryRequired(true);
  const reconciliation = ctx.commit(
    "inventory",
    (): InventoryReconciliation | { contradiction: string } => {
      const instance = ctx.db
        .prepare(
          `SELECT highest_accepted_epoch AS highest, executor_store_id AS storeId FROM executor_instances
      WHERE executor_instance_id = ?`,
        )
        .get(executorInstanceId) as { highest: number; storeId: string } | undefined;
      // The store identity is part of authenticating the snapshot against ready.
      if (!instance || instance.storeId !== executorStoreId)
        throw new Error("Executor store witness is missing or rolled back");
      const maximum = ctx.db
        .prepare("SELECT MAX(highest_accepted_epoch) AS value FROM executor_instances")
        .get() as { value: number | null };
      const observed = ctx.getExecutorWitness();
      const snapshots = (
        ctx.db.prepare("SELECT evidence FROM executor_inventory ORDER BY id").all() as {
          evidence: string;
        }[]
      ).map(
        (row) =>
          JSON.parse(row.evidence) as {
            items: typeof items;
            rootId: string;
            executorStoreId: string;
            highestAdmittedOperationSeq: number;
            provenRejectedOperationSeqs?: number[];
            provenRetiredOrphanOperationSeqs?: number[];
          },
      );
      // Rejected authenticated snapshots constrain later identity decisions,
      // but cannot provide positive retirement or orphan attestations.
      const rejectedItems = (
        ctx.db.prepare("SELECT evidence FROM executor_contradictions ORDER BY id").all() as {
          evidence: string;
        }[]
      ).flatMap((row) => {
        const evidence = JSON.parse(row.evidence) as Partial<ExecutorInventoryEvidence>;
        return evidence.rootId === rootId &&
          evidence.executorStoreId === executorStoreId &&
          Array.isArray(evidence.items)
          ? evidence.items
          : [];
      });
      const previous = [...snapshots.flatMap((snapshot) => snapshot.items), ...rejectedItems];
      const bySequence = new Map<number, (typeof items)[number]>();
      const generations = new Map<string, (typeof items)[number]>();
      const operations = new Map<string, (typeof items)[number]>();
      const leases = new Map<string, (typeof items)[number]>();
      const jobs = new Map<string, (typeof items)[number]>();
      const allClaims = ctx.db.prepare(claimSelect).all() as ExecutionClaim[];
      const knownGenerations = new Map(
        allClaims.map((claim) => [claim.executionGenerationId, claim]),
      );
      const knownLaunches = ctx.db
        .prepare(`${operationSelect} WHERE kind = 'launch'`)
        .all() as ExecutionOperation[];
      const readoptions = ctx.db
        .prepare(`${operationSelect} WHERE kind = 're-adopt' AND operation_seq IS NOT NULL`)
        .all() as ExecutionOperation[];
      const storeInstances = new Set(
        (
          ctx.db
            .prepare(
              "SELECT executor_instance_id AS id FROM executor_instances WHERE root_id = ? AND executor_store_id = ?",
            )
            .all(rootId, executorStoreId) as { id: string }[]
        ).map(({ id }) => id),
      );
      const histories = leaseHistory(ctx.db, witness);
      const launchesByGeneration = new Map(
        knownLaunches.map((launch) => [launch.executionGenerationId, launch]),
      );
      const noAdmissionMatches = (
        item: (typeof items)[number],
        claim: ExecutionClaim,
        launch: ExecutionOperation,
      ) =>
        item.state === "not-admitted" &&
        item.pid === null &&
        item.creationTicks === null &&
        item.proof === null &&
        claim.pid === null &&
        claim.creationTicks === null &&
        claim.jobName === null &&
        ["dispatching", "acknowledged", "ambiguous", "rejected"].includes(launch.state) &&
        claim.executorInstanceId !== null &&
        claim.rootEpoch !== null &&
        claim.rootEpoch <= highest &&
        item.executionGenerationId === claim.executionGenerationId &&
        item.operationId === launch.operationId &&
        item.operationSeq === launch.operationSeq &&
        item.scopeKey === claim.scopeKey &&
        item.leaseId === claim.leaseId &&
        jobNameMatchesExpected(rootId, claim.executionGenerationId, item.jobName, item.pid);
      const scopes = new Map<string, { scopeKey: string; executionGenerationId: string }>();
      const reasons: string[] = [];
      let global = false;
      const addScope = (scopeKey: string, executionGenerationId: string) => {
        scopes.set(JSON.stringify([scopeKey, executionGenerationId]), {
          scopeKey,
          executionGenerationId,
        });
      };
      const conflict = (
        reason: string,
        related: readonly (typeof items)[number][],
        globalConflict = false,
      ) => {
        reasons.push(reason);
        global ||= globalConflict;
        for (const item of related) {
          addScope(item.scopeKey, item.executionGenerationId);
          for (const claim of allClaims) {
            const launch = launchesByGeneration.get(claim.executionGenerationId);
            if (
              item.executionGenerationId === claim.executionGenerationId ||
              item.operationId === launch?.operationId ||
              (launch?.operationSeq != null && item.operationSeq === launch.operationSeq) ||
              (claim.leaseId !== null && item.leaseId === claim.leaseId) ||
              (claim.jobName !== null && item.jobName === claim.jobName) ||
              couldBeSameProcess(item, claim)
            )
              addScope(claim.scopeKey, claim.executionGenerationId);
          }
        }
      };
      if (highest < (maximum.value ?? 0)) conflict("Executor high-water rolled back", [], true);
      if (
        !observed ||
        observed.executorStoreId !== executorStoreId ||
        witness < observed.highestAdmittedOperationSeq
      )
        conflict("Executor store witness is missing or rolled back", [], true);
      for (const item of items) {
        if (
          item.state === "not-admitted" &&
          (item.pid !== null ||
            item.creationTicks !== null ||
            item.proof !== null ||
            item.operationId !== item.executionGenerationId ||
            !jobNameMatchesExpected(rootId, item.executionGenerationId, item.jobName, item.pid))
        )
          conflict("Executor inventory contradicts non-admission identity", [item]);
        const duplicates = [
          bySequence.get(item.operationSeq),
          generations.get(item.executionGenerationId),
          operations.get(item.operationId),
          leases.get(item.leaseId),
          item.jobName === null ? undefined : jobs.get(item.jobName),
        ].filter((value) => value !== undefined);
        if (duplicates.length > 0)
          conflict("Executor inventory contains duplicate identities", [
            item,
            ...new Set(duplicates),
          ]);
        bySequence.set(item.operationSeq, item);
        generations.set(item.executionGenerationId, item);
        operations.set(item.operationId, item);
        leases.set(item.leaseId, item);
        if (item.jobName !== null) jobs.set(item.jobName, item);
      }
      for (const old of previous) {
        const item = bySequence.get(old.operationSeq);
        if (
          !item ||
          old.executionGenerationId !== item.executionGenerationId ||
          old.operationId !== item.operationId ||
          old.scopeKey !== item.scopeKey ||
          !leaseAdvanced(histories, old.executionGenerationId, old.leaseId, item.leaseId) ||
          (old.pid !== null && old.pid !== item.pid) ||
          (old.creationTicks !== null && old.creationTicks !== item.creationTicks) ||
          (old.jobName !== null && old.jobName !== item.jobName) ||
          (old.state === "not-admitted") !== (item.state === "not-admitted") ||
          (old.state === "retired" &&
            (item.state !== "retired" ||
              (old.pid === null && item.pid !== null) ||
              (old.creationTicks === null && item.creationTicks !== null) ||
              (hasRetirementProof(old.proof) && !hasRetirementProof(item.proof))))
        )
          conflict("Executor inventory contradicts previously witnessed rows", [
            old,
            ...new Set(
              [
                bySequence.get(old.operationSeq),
                generations.get(old.executionGenerationId),
                operations.get(old.operationId),
                leases.get(old.leaseId),
              ].filter((value) => value !== undefined),
            ),
          ]);
      }
      const rejected = ctx.db
        .prepare(
          `SELECT o.operation_seq AS sequence, o.outcome AS outcome FROM execution_operations o
        JOIN execution_claims c ON c.execution_generation_id = o.execution_generation_id
        WHERE o.kind = 'launch' AND o.state = 'rejected' AND o.operation_seq IS NOT NULL
        AND o.operation_seq <= ? AND c.executor_instance_id IS NOT NULL`,
        )
        .all(witness) as { sequence: number; outcome: string | null }[];
      const nonExecutor = ctx.db
        .prepare(
          `SELECT o.operation_seq AS sequence FROM execution_operations o
        JOIN execution_claims c ON c.execution_generation_id = o.execution_generation_id
        WHERE o.kind = 'launch' AND o.operation_seq IS NOT NULL AND o.operation_seq <= ?
        AND c.executor_instance_id IS NULL`,
        )
        .all(witness) as { sequence: number }[];
      const nonExecutorOperationSeqs = nonExecutor.map(({ sequence }) => {
        const item = bySequence.get(sequence);
        if (item) conflict("Executor inventory contradicts a non-executor launch", [item]);
        return sequence;
      });
      const provenRejectedOperationSeqs = rejected
        .filter(({ sequence, outcome }) => {
          const item = bySequence.get(sequence);
          if (item) {
            const claim = knownGenerations.get(item.executionGenerationId);
            const launch = claim && launchesByGeneration.get(claim.executionGenerationId);
            if (
              !claim ||
              !launch ||
              !noAdmissionMatches(item, claim, launch) ||
              ![NOT_ADMITTED_OUTCOME, INVENTORY_NOT_ADMITTED_OUTCOME].includes(outcome ?? "")
            )
              conflict("Executor inventory contradicts a rejected launch", [item]);
            return false;
          }
          // Only a supervisor-fenced, never-sent launch may have no executor row.
          return (
            outcome === NOT_ATTEMPTED_OUTCOME &&
            snapshots.every(
              (snapshot) =>
                snapshot.highestAdmittedOperationSeq < sequence ||
                snapshot.provenRejectedOperationSeqs?.includes(sequence),
            )
          );
        })
        .map(({ sequence }) => sequence);
      for (const item of items) {
        for (const claim of allClaims) {
          const launch = launchesByGeneration.get(claim.executionGenerationId);
          if (!launch) continue;
          const related =
            item.executionGenerationId === claim.executionGenerationId ||
            item.operationId === launch.operationId ||
            (launch.operationSeq !== null && item.operationSeq === launch.operationSeq) ||
            (claim.leaseId !== null && item.leaseId === claim.leaseId);
          if (!related) continue;
          if (claim.state === "retired" && launch.state === "rejected") {
            const outcome = ctx.db
              .prepare("SELECT outcome FROM execution_operations WHERE operation_id = ?")
              .pluck()
              .get(launch.operationId);
            if (
              !noAdmissionMatches(item, claim, launch) ||
              ![NOT_ADMITTED_OUTCOME, INVENTORY_NOT_ADMITTED_OUTCOME].includes(String(outcome))
            )
              conflict(
                claim.executorInstanceId === null
                  ? "Executor inventory contradicts a non-executor launch"
                  : "Executor inventory contradicts a rejected launch",
                [item],
              );
          } else if (item.state === "not-admitted" && !noAdmissionMatches(item, claim, launch)) {
            conflict("Executor inventory contradicts non-admission identity", [item]);
          } else if (
            item.executionGenerationId !== claim.executionGenerationId ||
            item.operationId !== launch.operationId ||
            (launch.operationSeq !== null && item.operationSeq !== launch.operationSeq) ||
            item.scopeKey !== claim.scopeKey ||
            (claim.leaseId !== null &&
              !leaseAdvanced(
                histories,
                claim.executionGenerationId,
                claim.leaseId,
                item.leaseId,
              )) ||
            (claim.pid !== null && item.pid !== null && item.pid !== claim.pid) ||
            (claim.creationTicks !== null &&
              item.creationTicks !== null &&
              item.creationTicks !== claim.creationTicks) ||
            (claim.jobName !== null && item.jobName !== null && item.jobName !== claim.jobName) ||
            (claim.executorInstanceId !== null &&
              item.jobName !== null &&
              !jobNameMatchesExpected(rootId, claim.executionGenerationId, item.jobName, item.pid))
          ) {
            conflict("Executor inventory contradicts immutable launch identity", [item]);
          } else if (
            claim.state === "retired" &&
            (item.state !== "retired" || !hasRetirementProof(item.proof))
          ) {
            conflict("Executor inventory contradicts a retired launch", [item]);
          }
        }
      }
      // The v3 inventory keeps one row per launch; re-adoption advances the
      // same witness without creating another inventory row. An ambiguous
      // operation is covered only when the exact execution is still present
      // with either its previous or its journaled replacement lease.
      const readoptionSequences = readoptions.flatMap((operation) => {
        if (operation.operationSeq === null || operation.operationSeq > witness) return [];
        const claim = knownGenerations.get(operation.executionGenerationId);
        if (!claim?.executorInstanceId || !storeInstances.has(claim.executorInstanceId)) return [];
        if (operation.state === "completed" || operation.state === "failed")
          return [operation.operationSeq];
        const item = generations.get(operation.executionGenerationId);
        const launch = launchesByGeneration.get(operation.executionGenerationId);
        if (
          !item ||
          !launch ||
          claim.pid === null ||
          claim.creationTicks === null ||
          claim.jobName === null ||
          item.operationId !== launch.operationId ||
          item.operationSeq !== launch.operationSeq ||
          item.scopeKey !== claim.scopeKey ||
          item.pid !== claim.pid ||
          item.creationTicks !== claim.creationTicks ||
          item.jobName !== claim.jobName ||
          (item.leaseId !== claim.leaseId && item.leaseId !== operation.leaseId)
        )
          return [];
        return [operation.operationSeq];
      });
      const coveredSequences = [
        ...bySequence.keys(),
        ...provenRejectedOperationSeqs,
        ...nonExecutorOperationSeqs,
        ...readoptionSequences,
      ].sort((a, b) => a - b);
      if (
        coveredSequences.length !== witness ||
        coveredSequences.some((sequence, index) => sequence !== index + 1)
      ) {
        const covered = new Set(coveredSequences);
        const missing = knownLaunches.filter(
          (launch) =>
            launch.operationSeq !== null &&
            launch.operationSeq <= witness &&
            !covered.has(launch.operationSeq),
        );
        if (witness - covered.size !== new Set(missing.map((launch) => launch.operationSeq)).size)
          conflict("Executor inventory does not cover its admission witness", [], true);
        else {
          reasons.push("Executor inventory does not cover its admission witness");
          for (const launch of missing) addScope(launch.scopeKey, launch.executionGenerationId);
        }
      }
      if (reasons.length > 0) {
        const contradictionId = ctx.recordContradiction(
          executorInstanceId,
          reasons[0]!,
          {
            rootId,
            rootEpoch,
            authorityInstanceId,
            executorStoreId,
            highestAcceptedEpoch: highest,
            highestAdmittedOperationSeq: witness,
            items,
            reasons,
          },
          global ? [] : [...scopes.values()],
        );
        if (!global) addRejectedInventoryConstraints(ctx.db, contradictionId, items, allClaims);
        return { contradiction: reasons[0]! };
      }
      // A v2 owner could have discarded a failed contradiction. Only this
      // authenticated, complete inventory can revalidate those old intents.
      ctx.db
        .prepare("UPDATE execution_operations SET outcome = NULL, updated_at = ? WHERE outcome = ?")
        .run(Date.now(), LEGACY_UNVERIFIED_PREDISPATCH);
      const claims = ctx.db
        .prepare(
          `${claimSelect} WHERE executor_instance_id IS NOT NULL AND state NOT IN ('retired', 'prepared')`,
        )
        .all() as ExecutionClaim[];
      const result: InventoryReconciliation = {
        noEffect: [],
        retired: [],
        unresolved: [],
        unclaimed: [],
      };
      const provenRetiredOrphans = new Set(
        items.filter(
          (item) =>
            !knownGenerations.has(item.executionGenerationId) &&
            item.executionGenerationId === item.operationId &&
            jobNameMatchesExpected(rootId, item.executionGenerationId, item.jobName, item.pid) &&
            (item.pid === null) === (item.creationTicks === null) &&
            item.state === "retired" &&
            hasRetirementProof(item.proof) &&
            !allClaims.some(
              (claim) =>
                (claim.state !== "retired" &&
                  (claim.scopeKey === item.scopeKey || couldBeSameProcess(item, claim))) ||
                claim.leaseId === item.leaseId ||
                (claim.jobName !== null && claim.jobName === item.jobName),
            ) &&
            !knownLaunches.some(
              (launch) =>
                launch.operationId === item.operationId ||
                launch.operationSeq === item.operationSeq,
            ) &&
            !items.some((other) => other !== item && couldBeSameProcess(item, other)),
        ),
      );
      // These markers are written only after authenticating the complete inventory
      // and proving an orphan safe to release. Older v2 snapshots without the
      // marker are not evidence that the row was unclaimed when first seen.
      const attestedOrphans = snapshots.flatMap((snapshot) =>
        snapshot.rootId === rootId &&
        snapshot.executorStoreId === executorStoreId &&
        Array.isArray(snapshot.provenRetiredOrphanOperationSeqs)
          ? snapshot.items.filter((item) =>
              snapshot.provenRetiredOrphanOperationSeqs!.includes(item.operationSeq),
            )
          : [],
      );
      const historicalOrphans = new Set(
        items.filter((item) => {
          if (
            knownGenerations.has(item.executionGenerationId) ||
            item.state !== "retired" ||
            !hasRetirementProof(item.proof) ||
            !attestedOrphans.some(
              (old) =>
                old.executionGenerationId === item.executionGenerationId &&
                old.operationId === item.operationId &&
                old.operationSeq === item.operationSeq &&
                old.scopeKey === item.scopeKey &&
                old.leaseId === item.leaseId &&
                old.pid === item.pid &&
                old.creationTicks === item.creationTicks &&
                old.jobName === item.jobName &&
                old.state === "retired" &&
                hasRetirementProof(old.proof),
            ) ||
            knownLaunches.some(
              (launch) =>
                launch.operationId === item.operationId ||
                launch.operationSeq === item.operationSeq,
            ) ||
            allClaims.some((claim) => {
              if (
                claim.leaseId === item.leaseId ||
                (claim.jobName !== null && claim.jobName === item.jobName)
              )
                return true;
              if (claim.state === "retired") return false;
              if (couldBeSameProcess(item, claim)) return true;
              const launch = knownLaunches.find(
                (operation) => operation.executionGenerationId === claim.executionGenerationId,
              );
              return (
                claim.scopeKey === item.scopeKey &&
                launch?.operationSeq != null &&
                launch.operationSeq <= item.operationSeq
              );
            }) ||
            items.some((other) => other !== item && couldBeSameProcess(item, other))
          )
            return false;
          return true;
        }),
      );
      const historicalRetirements = new Set(
        items.filter((item) => {
          if (item.state === "not-admitted") return true;
          if (provenRetiredOrphans.has(item) || historicalOrphans.has(item)) return true;
          const old = knownGenerations.get(item.executionGenerationId);
          if (!old || old.state !== "retired" || old.executorInstanceId === null) return false;
          const launch = ctx.db
            .prepare(`${operationSelect} WHERE execution_generation_id = ? AND kind = 'launch'`)
            .get(old.executionGenerationId) as ExecutionOperation | undefined;
          return (
            launch?.state !== "rejected" &&
            launch?.operationId === item.operationId &&
            launch.operationSeq === item.operationSeq &&
            old.leaseId === item.leaseId &&
            old.scopeKey === item.scopeKey &&
            (old.pid === null || old.pid === item.pid) &&
            (old.creationTicks === null || old.creationTicks === item.creationTicks) &&
            (old.jobName === null || old.jobName === item.jobName) &&
            ((item.pid === null && item.creationTicks === null) ||
              (item.pid !== null && item.creationTicks !== null)) &&
            item.jobName !== null &&
            jobNameMatchesExpected(old.rootId, old.executionGenerationId, item.jobName, item.pid) &&
            item.state === "retired" &&
            hasRetirementProof(item.proof)
          );
        }),
      );
      const releasableOrphans = [...provenRetiredOrphans].filter(
        (item) =>
          !items.some(
            (other) =>
              other !== item &&
              other.scopeKey === item.scopeKey &&
              other.state !== "retired" &&
              other.state !== "not-admitted",
          ),
      );
      const evidence = JSON.stringify({
        rootId,
        rootEpoch,
        authorityInstanceId,
        executorInstanceId,
        executorStoreId,
        highestAcceptedEpoch: highest,
        highestAdmittedOperationSeq: witness,
        provenRejectedOperationSeqs,
        provenRetiredOrphanOperationSeqs: releasableOrphans.map((item) => item.operationSeq),
        items,
      });
      ctx.db
        .prepare(
          `INSERT INTO executor_inventory (executor_instance_id, root_id, root_epoch, authority_instance_id,
      highest_accepted_epoch, executor_store_id, highest_admitted_operation_seq, evidence, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          executorInstanceId,
          rootId,
          rootEpoch,
          authorityInstanceId,
          highest,
          executorStoreId,
          witness,
          evidence,
          Date.now(),
        );
      const inventoryId = ctx.db.prepare("SELECT last_insert_rowid() AS id").get() as {
        id: number;
      };
      const historicallyConfirmedClaims = [...historicalRetirements].filter((item) => {
        const claim = knownGenerations.get(item.executionGenerationId);
        const launch = claim && launchesByGeneration.get(claim.executionGenerationId);
        return (
          item.state === "retired" &&
          launch !== undefined &&
          launch.state !== "rejected" &&
          ctx.hasExactRetirementEvidence(launch.operationId)
        );
      });
      for (const item of [
        ...releasableOrphans,
        ...historicalOrphans,
        ...historicallyConfirmedClaims,
      ])
        ctx.db
          .prepare("DELETE FROM executor_rejected_constraints WHERE execution_generation_id = ?")
          .run(item.executionGenerationId);
      for (const item of items) {
        // An unclaimed refusal neither quarantines nor releases prior evidence.
        if (item.state === "not-admitted" && !knownGenerations.has(item.executionGenerationId))
          continue;
        ctx.db
          .prepare("DELETE FROM executor_quarantined_scopes WHERE execution_generation_id = ?")
          .run(item.executionGenerationId);
        if (provenRetiredOrphans.has(item) || historicalOrphans.has(item)) continue;
        const known = knownGenerations.get(item.executionGenerationId);
        if (
          !known ||
          known.state === "prepared" ||
          (known.state === "retired" && !historicalRetirements.has(item))
        )
          ctx.db
            .prepare(
              `INSERT OR IGNORE INTO executor_quarantined_scopes
          (scope_key, execution_generation_id, inventory_id, created_at) VALUES (?, ?, ?, ?)`,
            )
            .run(item.scopeKey, item.executionGenerationId, inventoryId.id, Date.now());
      }
      quarantineConflictingInventory(ctx.db);
      for (const claim of claims) {
        const launch = ctx.db
          .prepare(`${operationSelect} WHERE execution_generation_id = ? AND kind = 'launch'`)
          .get(claim.executionGenerationId) as ExecutionOperation | undefined;
        if (!launch) throw new Error("Execution claim has no launch operation");
        const candidates = items.filter(
          (item) =>
            item.executionGenerationId === claim.executionGenerationId ||
            item.operationId === launch.operationId ||
            (launch.operationSeq !== null && item.operationSeq === launch.operationSeq) ||
            (claim.leaseId !== null && item.leaseId === claim.leaseId) ||
            (item.scopeKey === claim.scopeKey && !historicalRetirements.has(item)) ||
            couldBeSameProcess(item, claim),
        );
        const item = candidates.length === 1 ? candidates[0] : undefined;
        const collision =
          item &&
          items.some(
            (other) =>
              other !== item &&
              (other.executionGenerationId === item.executionGenerationId ||
                other.operationId === item.operationId ||
                other.operationSeq === item.operationSeq ||
                other.leaseId === item.leaseId ||
                (other.scopeKey === item.scopeKey && !historicalRetirements.has(other)) ||
                couldBeSameProcess(item, other)),
          );
        const priorItems = previous.filter(
          (old) =>
            old.executionGenerationId === claim.executionGenerationId ||
            old.operationId === launch.operationId ||
            (launch.operationSeq !== null && old.operationSeq === launch.operationSeq) ||
            (claim.leaseId !== null && old.leaseId === claim.leaseId),
        );
        const conflictingEvidence =
          item &&
          priorItems.some(
            (old) =>
              old.executionGenerationId !== item.executionGenerationId ||
              old.operationId !== item.operationId ||
              old.operationSeq !== item.operationSeq ||
              old.scopeKey !== item.scopeKey ||
              !leaseAdvanced(histories, old.executionGenerationId, old.leaseId, item.leaseId) ||
              (old.pid !== null && old.pid !== item.pid) ||
              (old.creationTicks !== null && old.creationTicks !== item.creationTicks) ||
              (old.jobName !== null && old.jobName !== item.jobName),
          );
        const quarantined = ctx.isScopeQuarantined(
          claim.scopeKey,
          item?.executionGenerationId === claim.executionGenerationId &&
            item.state === "retired" &&
            hasRetirementProof(item.proof)
            ? item.executionGenerationId
            : undefined,
        );
        const retired =
          item &&
          !quarantined &&
          !collision &&
          !conflictingEvidence &&
          claim.rootEpoch !== null &&
          claim.rootEpoch <= highest &&
          launch.operationSeq !== null &&
          item.operationSeq === launch.operationSeq &&
          item.executionGenerationId === claim.executionGenerationId &&
          item.operationId === launch.operationId &&
          item.scopeKey === claim.scopeKey &&
          claim.leaseId !== null &&
          item.leaseId === claim.leaseId &&
          ((item.pid === null && item.creationTicks === null) ||
            (item.pid !== null && item.creationTicks !== null)) &&
          item.jobName !== null &&
          jobNameMatchesExpected(
            claim.rootId,
            claim.executionGenerationId,
            item.jobName,
            item.pid,
          ) &&
          (claim.pid === null || item.pid === claim.pid) &&
          (claim.creationTicks === null || item.creationTicks === claim.creationTicks) &&
          (claim.jobName === null || item.jobName === claim.jobName) &&
          item.state === "retired" &&
          hasRetirementProof(item.proof);
        const retirement = ctx.getOperation(retirementOperationId(launch.operationId));
        const notAdmitted =
          item &&
          !quarantined &&
          !collision &&
          !conflictingEvidence &&
          noAdmissionMatches(item, claim, launch);
        if (notAdmitted) {
          ctx.setOperation(launch.operationId, "rejected");
          ctx.db
            .prepare("UPDATE execution_operations SET outcome = ? WHERE operation_id = ?")
            .run(INVENTORY_NOT_ADMITTED_OUTCOME, launch.operationId);
          if (retirement?.state === "prepared")
            ctx.setOperation(retirement.operationId, "rejected");
          else if (
            retirement &&
            ["dispatching", "acknowledged", "ambiguous"].includes(retirement.state)
          )
            ctx.setOperation(retirement.operationId, "completed");
          ctx.setClaim(claim.executionGenerationId, "retired", "retire");
          result.noEffect.push(claim.executionGenerationId);
        } else if (retired) {
          ctx.db
            .prepare(
              `UPDATE execution_claims SET os_pid = ?, os_creation_time = ?, job_name = ?, updated_at = ?
            WHERE execution_generation_id = ?`,
            )
            .run(
              item.pid,
              item.creationTicks,
              item.jobName,
              Date.now(),
              claim.executionGenerationId,
            );
          if (["dispatching", "acknowledged", "ambiguous"].includes(launch.state))
            ctx.setOperation(launch.operationId, "completed");
          ctx.db
            .prepare("UPDATE execution_operations SET outcome = ? WHERE operation_id = ?")
            .run(INVENTORY_RETIREMENT_OUTCOME, launch.operationId);
          if (retirement?.state === "prepared")
            ctx.setOperation(retirement.operationId, "rejected");
          else if (
            retirement &&
            ["dispatching", "acknowledged", "ambiguous"].includes(retirement.state)
          )
            ctx.setOperation(retirement.operationId, "completed");
          ctx.setClaim(claim.executionGenerationId, "retired", "retire");
          ctx.db
            .prepare("DELETE FROM executor_rejected_constraints WHERE execution_generation_id = ?")
            .run(item.executionGenerationId);
          result.retired.push(claim.executionGenerationId);
        } else {
          if (["dispatching", "acknowledged"].includes(launch.state))
            ctx.setOperation(launch.operationId, "ambiguous");
          if (retirement && ["dispatching", "acknowledged"].includes(retirement.state))
            ctx.setOperation(retirement.operationId, "ambiguous");
          ctx.setClaim(
            claim.executionGenerationId,
            claim.state === "unresolved" ? "unresolved" : "reconciling",
            claim.desiredState,
          );
          result.unresolved.push(claim.executionGenerationId);
        }
      }
      items.forEach((item) => {
        if (!knownGenerations.has(item.executionGenerationId))
          result.unclaimed.push(item.executionGenerationId);
      });
      ctx.db
        .prepare(
          `UPDATE executor_instances SET highest_accepted_epoch = ?, highest_admitted_operation_seq = ?,
      root_epoch = ?, updated_at = ? WHERE executor_instance_id = ?`,
        )
        .run(highest, witness, rootEpoch, Date.now(), executorInstanceId);
      ctx.db
        .prepare(
          "UPDATE execution_sequence SET highest_assigned = MAX(highest_assigned, ?) WHERE id = 1",
        )
        .run(witness);
      return result;
    },
  );
  if ("contradiction" in reconciliation) throw new Error(reconciliation.contradiction);
  ctx.setInventoryRequired(false);
  return reconciliation;
}

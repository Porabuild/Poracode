import type {
  ExecutorBinding,
  ExecutorInstanceEvidence,
  InventoryReconciliation,
  OperationState,
  ClaimState,
  CommitName,
  ExecutorOperationIdentity,
  RetirementProof,
  ExecutionClaim,
  ExecutionOperation,
  ExecutorInventoryEvidence,
} from "./journalTypes";
import {
  EXECUTOR_RETIREMENT_OUTCOME,
  INVENTORY_RETIREMENT_OUTCOME,
  INVENTORY_NOT_ADMITTED_OUTCOME,
  WSL_INVENTORY_RETIREMENT_OUTCOME,
  NOT_ADMITTED_OUTCOME,
  NOT_ATTEMPTED_OUTCOME,
  claimSelect,
  fetchScopeClaim,
  isScopeQuarantined as isScopeQuarantinedRow,
  fetchClaim,
  fetchOperation,
  operationSelect,
} from "./journalQueries.testFixtures";
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { resolveBetterSqliteNativeBindingOptions } from "@/host/db/nativeBinding";
import {
  ExecutionCustodyJournal as Journal,
  type ExecutionCustodyOpenOptions,
  type ControlledLaunchInput,
  type DispatchReceipt,
  type JournalEntry,
  type ExecutionChange,
  controlledLaunchDigest,
  type ExecutionAuthority,
  type LaunchEvidence,
} from "./ExecutionCustodyJournal";
import {
  schema,
  additions,
  contradictionAdditions,
  rejectedConstraintAdditions,
  provisioningAdditions,
  wslRecoveryAdditions,
  RETIREMENT_OUTCOME,
  LEGACY_UNVERIFIED_PREDISPATCH,
  EXECUTION_CUSTODY_SCHEMA_VERSION,
  readAndValidateSchema,
} from "./schema";
import {
  retirementOperationId,
  validProcessIdentity,
  jobNameMatchesExpected,
  couldBeSameProcess,
  hasRetirementProof,
  uuid,
  epoch,
  validExecutorEndpoint,
} from "./journalValidation";
import {
  recordContradiction as recordContradictionRow,
  assertExecutorWitnessCoversClaims as assertExecutorWitnessCoversClaimsRow,
  reconcileInventory,
  addRejectedInventoryConstraints,
  quarantineConflictingInventory,
} from "./journalInventory.testFixtures";

export * from "./ExecutionCustodyJournal";

/** Synchronous takeover for offline crash fixtures and legacy parity tests only. */
export class ExecutionCustodyJournal extends Journal {
  protected override assertCurrent(authority: ExecutionAuthority = this.authority): void {
    if (this.closed) throw new Error("Execution custody journal is closed");
    this.options.assertActive?.();
    const row = this.db
      .prepare(
        `SELECT root_id AS rootId, root_epoch AS rootEpoch,
      authority_instance_id AS authorityInstanceId, owner_generation AS ownerGeneration,
      writer_generation AS writerGeneration FROM execution_authority WHERE id = 1`,
      )
      .get() as ExecutionAuthority | undefined;
    if (
      !row ||
      row.rootId !== authority.rootId ||
      row.rootEpoch !== authority.rootEpoch ||
      row.authorityInstanceId !== authority.authorityInstanceId ||
      row.ownerGeneration !== authority.ownerGeneration ||
      row.writerGeneration !== authority.writerGeneration
    )
      throw new Error("Execution custody authority has been superseded");
  }

  protected isScopeQuarantined(
    scopeKey: string,
    excludedRejectedGeneration?: string,
    includeGlobal = true,
  ): boolean {
    return isScopeQuarantinedRow(this.db, scopeKey, excludedRejectedGeneration, includeGlobal);
  }

  getOperation(operationId: string): ExecutionOperation | undefined {
    this.assertCurrent();
    return fetchOperation(this.db, operationId);
  }

  getClaim(executionGenerationId: string): ExecutionClaim | undefined {
    this.assertCurrent();
    return fetchClaim(this.db, executionGenerationId);
  }

  getScopeClaim(threadId: string): ExecutionClaim | undefined {
    this.assertCurrent();
    return fetchScopeClaim(this.db, threadId);
  }

  override isScopeBlocked(threadId: string): boolean {
    this.assertCurrent();
    return this.getScopeClaim(threadId) !== undefined || this.isScopeQuarantined(threadId);
  }

  /** Scope recovery excludes global launch blocks that identify no affected thread. */
  override isScopeRecoveryBlocked(threadId: string): boolean {
    this.assertCurrent();
    const claim = this.getScopeClaim(threadId);
    if (!claim) this.recoveryScopes.delete(threadId);
    return (
      (claim !== undefined &&
        (this.recoveryScopes.has(threadId) ||
          claim.state === "reconciling" ||
          claim.state === "unresolved")) ||
      this.isScopeQuarantined(threadId, undefined, false)
    );
  }

  override isGloballyBlocked(): boolean {
    this.assertCurrent();
    return (
      this.db.prepare("SELECT 1 FROM executor_contradictions WHERE global = 1 LIMIT 1").get() !==
      undefined
    );
  }

  protected entry(operationId: string): JournalEntry {
    const operation = this.getOperation(operationId);
    if (!operation) throw new Error("Unknown execution operation");
    const claim = this.getClaim(operation.executionGenerationId);
    if (!claim) throw new Error("Execution operation has no claim");
    return {
      operation,
      claim,
      canDispatch:
        operation.state === "prepared" &&
        (operation.kind === "launch"
          ? claim.state === "prepared" &&
            claim.desiredState === "run" &&
            !this.isScopeQuarantined(claim.scopeKey)
          : operation.kind === "re-adopt"
            ? claim.state === "reconciling" &&
              claim.desiredState === "run" &&
              !this.isScopeQuarantined(claim.scopeKey)
            : claim.state === "retiring" && claim.desiredState === "retire"),
    };
  }

  override close(): void {
    if (this.db.open) this.db.close();
    super.close();
  }
  override async readOperation(id: string) {
    return this.getOperation(id);
  }
  override async readClaim(id: string) {
    return this.getClaim(id);
  }
  override async readScopeClaim(id: string) {
    return this.getScopeClaim(id);
  }
  override hasScopeClaim(id: string) {
    return this.getScopeClaim(id) !== undefined;
  }
  override hasActiveLaunch(id: string) {
    const operation = this.getOperation(id);
    return !!operation && this.getClaim(operation.executionGenerationId)?.state !== "retired";
  }

  hasUnresolvedScopeEvidence(threadId: string): boolean {
    this.assertCurrent();
    return this.isScopeQuarantined(threadId);
  }

  hasExactRetirementEvidence(operationId: string): boolean {
    this.assertCurrent();
    return hasExactRetirementEvidenceRow(this.db, operationId);
  }

  getExactExecutorOutcome(
    operationId: string,
  ): "not-admitted" | "not-attempted" | "retired" | undefined {
    if (!this.hasExactRetirementEvidence(operationId)) return undefined;
    const operation = this.getOperation(operationId)!;
    if (operation.state !== "rejected") return "retired";
    const outcome = this.db
      .prepare("SELECT outcome FROM execution_operations WHERE operation_id = ?")
      .pluck()
      .get(operation.operationId);
    return outcome === NOT_ATTEMPTED_OUTCOME ? "not-attempted" : "not-admitted";
  }

  getExecutorWitness():
    | { executorStoreId: string; highestAdmittedOperationSeq: number }
    | undefined {
    this.assertCurrent();
    return this.db
      .prepare(
        `SELECT executor_store_id AS executorStoreId,
      MAX(highest_admitted_operation_seq) AS highestAdmittedOperationSeq FROM executor_instances
      HAVING COUNT(*) > 0`,
      )
      .get() as { executorStoreId: string; highestAdmittedOperationSeq: number } | undefined;
  }

  override async readExecutorWitness() {
    return this.getExecutorWitness();
  }

  override async getLaunchEvidence(operationId: string): Promise<LaunchEvidence | undefined> {
    const op = this.getOperation(operationId);
    if (!op) return;
    const claim = this.getClaim(op.executionGenerationId);
    return {
      ...op,
      executorInstanceId: claim?.executorInstanceId ?? null,
      sequenceWitnessed:
        claim?.state === "retired" &&
        op.operationSeq !== null &&
        (this.getExecutorWitness()?.highestAdmittedOperationSeq ?? 0) >= op.operationSeq,
      claimScopeKey: claim?.scopeKey ?? null,
      claimScopeKind: claim?.scopeKind ?? null,
      claimState: claim?.state ?? null,
      desiredState: claim?.desiredState ?? null,
      leaseId: claim?.leaseId ?? null,
      quarantined: this.hasUnresolvedScopeEvidence(op.scopeKey),
      outcome: this.getExactExecutorOutcome(operationId) ?? null,
    };
  }

  /** At boot there is no live supervisor. Only scopes with persisted
   * execution evidence can be blocked. Avoid hydrating the entire profile
   * and probing this journal for every unrelated thread. */
  override async recoveryBlockedThreadIds(): Promise<string[]> {
    this.assertCurrent();
    const scopes = this.db
      .prepare(
        [
          "SELECT scope_key FROM execution_claims",
          "SELECT scope_key FROM executor_quarantined_scopes",
          "SELECT scope_key FROM executor_rejected_constraints",
          "SELECT scope_key FROM executor_contradiction_scopes",
        ].join(" UNION "),
      )
      .pluck()
      .all() as string[];
    return scopes.filter((id) => this.isScopeRecoveryBlocked(id));
  }

  getExecutorBinding(executorInstanceId: string): ExecutorBinding | undefined {
    this.assertCurrent();
    const id = uuid(executorInstanceId);
    return this.db
      .prepare(
        `SELECT executor_instance_id AS executorInstanceId, root_id AS rootId,
      pipe_endpoint AS pipeEndpoint, control_key AS controlKey,
      highest_minted_controller_incarnation AS highestMintedControllerIncarnation,
      executor_store_id AS executorStoreId, pid, boot_id AS bootId, process_creation_time AS creationTicks
      FROM executor_instances WHERE executor_instance_id = ? AND root_id = ? AND pipe_endpoint IS NOT NULL AND control_key IS NOT NULL
      UNION ALL SELECT executor_instance_id, root_id, pipe_endpoint, control_key,
      highest_minted_controller_incarnation, NULL, NULL, NULL, NULL
      FROM executor_provisions WHERE executor_instance_id = ? AND root_id = ?`,
      )
      .get(id, this.authority.rootId, id, this.authority.rootId) as ExecutorBinding | undefined;
  }

  private activeChanges: { scopes: Set<string>; global: boolean } | undefined;
  protected constructor(
    private readonly db: Database.Database,
    authority: ExecutionAuthority,
    options: ExecutionCustodyOpenOptions,
  ) {
    super(authority, options);
    const active = db
      .prepare("SELECT scope_key AS scopeKey FROM execution_claims WHERE state <> 'retired'")
      .all() as { scopeKey: string }[];
    for (const row of active) this.recoveryScopes.add(row.scopeKey);
    db.function("poracode_custody_scope_changed", (scope: string | null) => {
      if (this.activeChanges) {
        if (scope === null) this.activeChanges.global = true;
        else this.activeChanges.scopes.add(scope);
      }
      return 0;
    });
    // Temporary triggers collect actual row changes, including quarantine and
    // contradiction writes made by inventory helpers, without changing the
    // durable schema or relying on each caller to name its affected scopes.
    for (const table of [
      "execution_claims",
      "execution_operations",
      "executor_quarantined_scopes",
      "executor_rejected_constraints",
      "executor_contradiction_scopes",
    ]) {
      db.exec(`
        CREATE TEMP TRIGGER ${table}_scope_insert AFTER INSERT ON main.${table}
        BEGIN SELECT poracode_custody_scope_changed(NEW.scope_key); END;
        CREATE TEMP TRIGGER ${table}_scope_update AFTER UPDATE ON main.${table}
        BEGIN SELECT poracode_custody_scope_changed(OLD.scope_key);
          SELECT poracode_custody_scope_changed(NEW.scope_key); END;
        CREATE TEMP TRIGGER ${table}_scope_delete AFTER DELETE ON main.${table}
        BEGIN SELECT poracode_custody_scope_changed(OLD.scope_key); END;
      `);
    }
    db.exec(`
      CREATE TEMP TRIGGER custody_global_insert AFTER INSERT ON main.executor_contradictions
      WHEN NEW.global = 1 BEGIN SELECT poracode_custody_scope_changed(NULL); END;
      CREATE TEMP TRIGGER custody_global_update AFTER UPDATE ON main.executor_contradictions
      WHEN OLD.global = 1 OR NEW.global = 1 BEGIN SELECT poracode_custody_scope_changed(NULL); END;
      CREATE TEMP TRIGGER custody_global_delete AFTER DELETE ON main.executor_contradictions
      WHEN OLD.global = 1 BEGIN SELECT poracode_custody_scope_changed(NULL); END;
    `);
  }
  // Local journal writes use this boundary so publication cannot precede
  // a commit or be skipped when a post-commit fault interrupts the caller.
  protected commit<T>(
    name: CommitName,
    action: () => T,
    committedAuthority?: (result: T) => ExecutionAuthority,
    applyCommitted?: (result: T) => void,
  ): T {
    this.assertCurrent();
    if (this.activeChanges) throw new Error("Nested execution custody commit");
    const changes = { scopes: new Set<string>(), global: false };
    this.activeChanges = changes;
    let result: T;
    try {
      result = this.db
        .transaction(() => {
          this.assertCurrent();
          const value = action();
          this.assertCurrent(committedAuthority?.(value));
          this.options.fault?.(`before-${name}-commit`);
          this.assertCurrent(committedAuthority?.(value));
          return value;
        })
        .immediate();
    } finally {
      this.activeChanges = undefined;
    }
    applyCommitted?.(result);
    const scopes = changes.global ? null : [...changes.scopes];
    this.publishCommitted(scopes);
    this.options.fault?.(`after-${name}-commit`);
    return result;
  }

  protected recordContradiction(
    executorInstanceId: string,
    reason: string,
    evidence: unknown,
    scopes: readonly { scopeKey: string; executionGenerationId: string }[],
  ): number {
    return recordContradictionRow(
      this.db,
      this.authority.rootEpoch,
      executorInstanceId,
      reason,
      evidence,
      scopes,
    );
  }

  protected assertExecutorWitnessCoversClaims(witness: number): void {
    assertExecutorWitnessCoversClaimsRow(this.db, witness);
  }

  protected setOperation(operationId: string, state: OperationState): void {
    this.db
      .prepare("UPDATE execution_operations SET state = ?, updated_at = ? WHERE operation_id = ?")
      .run(state, Date.now(), operationId);
  }

  protected setClaim(generation: string, state: ClaimState, desired: "run" | "retire"): void {
    this.db
      .prepare(
        "UPDATE execution_claims SET state = ?, desired_state = ?, updated_at = ? WHERE execution_generation_id = ?",
      )
      .run(state, desired, Date.now(), generation);
  }

  /** The request is hashed, never persisted; the replacement lease stays pending until confirmation. */
  prepareReAdoption(input: {
    operationId: string;
    executionGenerationId: string;
    scopeKey: string;
    launchDigest: string;
    executorInstanceId: string;
    executorStoreId: string;
    leaseId: string;
    controllerIncarnation: number;
    request: object;
  }): JournalEntry {
    const operationId = uuid(input.operationId);
    const executionGenerationId = uuid(input.executionGenerationId);
    const executorInstanceId = uuid(input.executorInstanceId);
    const executorStoreId = uuid(input.executorStoreId);
    const leaseId = uuid(input.leaseId);
    if (!Number.isSafeInteger(input.controllerIncarnation) || input.controllerIncarnation <= 0)
      throw new Error("Invalid controller incarnation");
    const digest = controlledLaunchDigest({
      kind: "re-adopt",
      rootId: this.authority.rootId,
      executionGenerationId,
      scopeKey: input.scopeKey,
      launchDigest: input.launchDigest,
      executorInstanceId,
      executorStoreId,
      leaseId,
      controllerIncarnation: input.controllerIncarnation,
      request: input.request,
    });
    return this.commit("readopt-prepare", () => {
      const existing = this.getOperation(operationId);
      if (existing) {
        if (
          existing.kind !== "re-adopt" ||
          existing.executionGenerationId !== executionGenerationId ||
          existing.scopeKey !== input.scopeKey ||
          existing.requestDigest !== digest ||
          existing.leaseId !== leaseId ||
          existing.controllerIncarnation !== input.controllerIncarnation
        )
          throw new Error("Execution operation identity conflict");
        return this.entry(operationId);
      }
      const claim = this.getClaim(executionGenerationId);
      const binding = this.getExecutorBinding(executorInstanceId);
      if (
        !claim ||
        claim.state !== "reconciling" ||
        claim.desiredState !== "run" ||
        claim.scopeKey !== input.scopeKey ||
        claim.launchDigest !== input.launchDigest ||
        claim.executorInstanceId !== executorInstanceId ||
        claim.leaseId === null ||
        claim.pid === null ||
        claim.creationTicks === null ||
        claim.jobName === null ||
        !binding ||
        binding.executorStoreId !== executorStoreId ||
        binding.pid === null ||
        binding.creationTicks === null ||
        binding.highestMintedControllerIncarnation !== input.controllerIncarnation
      )
        throw new Error("Re-adoption does not match the reconciling claim");
      if (this.isScopeQuarantined(claim.scopeKey))
        throw new Error("Execution scope has quarantined executor evidence");
      if (
        this.db
          .prepare(
            `SELECT 1 FROM execution_claims WHERE lease_id = ? UNION ALL
        SELECT 1 FROM execution_operations WHERE lease_id = ? LIMIT 1`,
          )
          .get(leaseId, leaseId)
      )
        throw new Error("Re-adoption lease is not fresh");
      if (
        this.db
          .prepare(
            `SELECT 1 FROM execution_operations WHERE execution_generation_id = ?
        AND kind = 're-adopt' AND state IN ('prepared', 'dispatching', 'acknowledged', 'ambiguous')`,
          )
          .get(executionGenerationId)
      )
        throw new Error("Re-adoption already requires reconciliation");
      const now = Date.now();
      this.db
        .prepare(
          `INSERT INTO execution_operations
        (operation_id, execution_generation_id, scope_kind, scope_key, kind, request_digest,
         root_epoch, lease_id, controller_incarnation, state, created_at, updated_at)
        VALUES (?, ?, 'controlled-windows-terminal', ?, 're-adopt', ?, ?, ?, ?, 'prepared', ?, ?)`,
        )
        .run(
          operationId,
          executionGenerationId,
          claim.scopeKey,
          digest,
          this.authority.rootEpoch,
          leaseId,
          input.controllerIncarnation,
          now,
          now,
        );
      return this.entry(operationId);
    });
  }

  markReAdoptionDispatching(operationId: string): JournalEntry {
    return this.commit("readopt-dispatch", () => {
      const entry = this.entry(operationId);
      const binding =
        entry.claim.executorInstanceId && this.getExecutorBinding(entry.claim.executorInstanceId);
      if (
        entry.operation.kind !== "re-adopt" ||
        !entry.canDispatch ||
        entry.operation.rootEpoch !== this.authority.rootEpoch ||
        entry.claim.executorInstanceId !== this.currentExecutorInstanceId ||
        this.currentExecutorOpenedEpoch !== this.authority.rootEpoch ||
        this.currentExecutorInventoryRequired ||
        this.currentExecutorOpenedIncarnation !== entry.operation.controllerIncarnation ||
        !binding ||
        binding.highestMintedControllerIncarnation !== entry.operation.controllerIncarnation
      )
        throw new Error("Re-adoption cannot be dispatched");
      const current = this.db
        .prepare("SELECT highest_assigned AS value FROM execution_sequence WHERE id = 1")
        .get() as { value: number };
      const operationSeq = current.value + 1;
      if (!Number.isSafeInteger(operationSeq))
        throw new Error("Execution operation sequence exhausted");
      this.db
        .prepare("UPDATE execution_sequence SET highest_assigned = ? WHERE id = 1")
        .run(operationSeq);
      this.db
        .prepare("UPDATE execution_operations SET operation_seq = ? WHERE operation_id = ?")
        .run(operationSeq, entry.operation.operationId);
      this.setOperation(entry.operation.operationId, "dispatching");
      return this.entry(operationId);
    });
  }

  acknowledgeReAdoption(operationId: string): JournalEntry {
    return this.commit("readopt-ack", () => {
      const entry = this.entry(operationId);
      if (
        entry.operation.kind !== "re-adopt" ||
        !["dispatching", "acknowledged", "completed"].includes(entry.operation.state)
      )
        throw new Error("Re-adoption cannot be acknowledged");
      if (entry.operation.state === "dispatching")
        this.setOperation(entry.operation.operationId, "acknowledged");
      return this.entry(operationId);
    });
  }

  /** A caller authenticates the executor's readopted reply and its commit-time checks. */
  completeReAdoption(
    operationId: string,
    evidence: {
      rootId: string;
      rootEpoch: number;
      authorityInstanceId: string;
      executorInstanceId: string;
      executorStoreId: string;
      executionGenerationId: string;
      operationSeq: number;
      leaseId: string;
      controllerIncarnation: number;
      pid: number;
      creationTicks: string;
      jobName: string;
      executorConfirmed: true;
      wasOrphaned: true;
      leaseUnexpiredAtCommit: true;
    },
  ): JournalEntry {
    return this.commit(
      "readopt-complete",
      () => {
        const entry = this.entry(operationId);
        const binding = this.getExecutorBinding(evidence.executorInstanceId);
        if (entry.operation.kind !== "re-adopt") throw new Error("Expected re-adoption operation");
        if (entry.operation.state === "completed") return entry;
        if (
          !["dispatching", "acknowledged", "ambiguous"].includes(entry.operation.state) ||
          entry.claim.state !== "reconciling" ||
          entry.claim.desiredState !== "run" ||
          this.isScopeQuarantined(entry.claim.scopeKey) ||
          evidence.executorConfirmed !== true ||
          evidence.wasOrphaned !== true ||
          evidence.leaseUnexpiredAtCommit !== true ||
          uuid(evidence.rootId) !== this.authority.rootId ||
          evidence.rootEpoch !== this.authority.rootEpoch ||
          uuid(evidence.authorityInstanceId) !== this.authority.authorityInstanceId ||
          uuid(evidence.executorInstanceId) !== this.currentExecutorInstanceId ||
          entry.claim.executorInstanceId !== uuid(evidence.executorInstanceId) ||
          !binding ||
          binding.executorStoreId !== uuid(evidence.executorStoreId) ||
          binding.highestMintedControllerIncarnation !== evidence.controllerIncarnation ||
          entry.operation.controllerIncarnation !== evidence.controllerIncarnation ||
          entry.operation.rootEpoch !== this.authority.rootEpoch ||
          this.currentExecutorOpenedEpoch !== this.authority.rootEpoch ||
          this.currentExecutorOpenedIncarnation !== evidence.controllerIncarnation ||
          this.currentExecutorInventoryRequired ||
          entry.operation.operationSeq !== evidence.operationSeq ||
          entry.operation.leaseId !== uuid(evidence.leaseId) ||
          entry.claim.executionGenerationId !== uuid(evidence.executionGenerationId) ||
          entry.claim.pid !== evidence.pid ||
          entry.claim.creationTicks !== evidence.creationTicks ||
          entry.claim.jobName !== evidence.jobName
        )
          throw new Error("Re-adoption outcome does not match the dispatched claim");
        this.db
          .prepare(
            `UPDATE execution_claims SET lease_id = ?, state = 'running', desired_state = 'run',
        updated_at = ? WHERE execution_generation_id = ?`,
          )
          .run(entry.operation.leaseId, Date.now(), entry.claim.executionGenerationId);
        this.setOperation(entry.operation.operationId, "completed");
        this.db
          .prepare(
            `UPDATE executor_instances SET highest_admitted_operation_seq = MAX(highest_admitted_operation_seq, ?),
        updated_at = ? WHERE executor_instance_id = ?`,
          )
          .run(entry.operation.operationSeq, Date.now(), entry.claim.executorInstanceId);
        return this.entry(operationId);
      },
      undefined,
      (entry) => {
        if (entry.claim.state === "running") this.recoveryScopes.delete(entry.claim.scopeKey);
      },
    );
  }

  rejectReAdoptionBeforeEffect(operationId: string): JournalEntry {
    return this.commit("readopt-fail", () => {
      const entry = this.entry(operationId);
      if (entry.operation.kind !== "re-adopt") throw new Error("Expected re-adoption operation");
      if (entry.operation.state === "rejected") return entry;
      if (entry.operation.state !== "prepared" || entry.claim.state !== "reconciling")
        throw new Error("Re-adoption may already have taken effect");
      this.setOperation(entry.operation.operationId, "rejected");
      return this.entry(operationId);
    });
  }

  markReAdoptionAmbiguous(operationId: string): JournalEntry {
    return this.commit("readopt-ambiguous", () => {
      const entry = this.entry(operationId);
      if (entry.operation.kind !== "re-adopt") throw new Error("Expected re-adoption operation");
      if (entry.operation.state === "ambiguous") return entry;
      if (
        !["dispatching", "acknowledged"].includes(entry.operation.state) ||
        entry.claim.state !== "reconciling"
      )
        throw new Error("Re-adoption cannot become ambiguous");
      this.setOperation(entry.operation.operationId, "ambiguous");
      return this.entry(operationId);
    });
  }

  /** Only authenticated proof of no effect can resolve a dispatched failure. */
  failReAdoption(
    operationId: string,
    evidence: ExecutorOperationIdentity & { noEffect: true },
  ): JournalEntry {
    return this.commit("readopt-fail", () => {
      const entry = this.entry(operationId);
      const binding = this.getExecutorBinding(evidence.executorInstanceId);
      if (entry.operation.kind !== "re-adopt") throw new Error("Expected re-adoption operation");
      if (entry.operation.state === "failed") return entry;
      if (
        !["dispatching", "acknowledged", "ambiguous"].includes(entry.operation.state) ||
        entry.claim.state !== "reconciling" ||
        evidence.noEffect !== true ||
        uuid(evidence.executorInstanceId) !== this.currentExecutorInstanceId ||
        this.currentExecutorOpenedEpoch !== this.authority.rootEpoch ||
        !binding ||
        binding.highestMintedControllerIncarnation !== this.currentExecutorOpenedIncarnation ||
        entry.claim.executorInstanceId !== uuid(evidence.executorInstanceId) ||
        entry.operation.operationSeq !== evidence.operationSeq ||
        entry.operation.leaseId !== uuid(evidence.leaseId)
      )
        throw new Error("Re-adoption failure lacks exact no-effect evidence");
      this.setOperation(entry.operation.operationId, "failed");
      return this.entry(operationId);
    });
  }

  /** Reconcile an earlier rotation without treating it as a new live connection. */
  resolveAmbiguousReAdoption(
    operationId: string,
    evidence: {
      rootId: string;
      rootEpoch: number;
      authorityInstanceId: string;
      executorInstanceId: string;
      executorStoreId: string;
      executionGenerationId: string;
      operationSeq: number;
      leaseId: string;
      controllerIncarnation: number;
      pid: number;
      creationTicks: string;
      jobName: string;
      rotationApplied: boolean;
      executorConfirmed: true;
    },
  ): JournalEntry {
    return this.commit("readopt-complete", () => {
      const entry = this.entry(operationId);
      const binding = this.getExecutorBinding(evidence.executorInstanceId);
      if (
        entry.operation.kind !== "re-adopt" ||
        entry.operation.state !== "ambiguous" ||
        (entry.claim.state !== "reconciling" &&
          !(entry.claim.state === "retiring" && entry.claim.desiredState === "retire")) ||
        this.isScopeQuarantined(entry.claim.scopeKey) ||
        evidence.executorConfirmed !== true ||
        typeof evidence.rotationApplied !== "boolean" ||
        uuid(evidence.rootId) !== this.authority.rootId ||
        evidence.rootEpoch !== this.authority.rootEpoch ||
        uuid(evidence.authorityInstanceId) !== this.authority.authorityInstanceId ||
        uuid(evidence.executorInstanceId) !== this.currentExecutorInstanceId ||
        entry.claim.executorInstanceId !== uuid(evidence.executorInstanceId) ||
        !binding ||
        binding.executorStoreId !== uuid(evidence.executorStoreId) ||
        binding.highestMintedControllerIncarnation !== evidence.controllerIncarnation ||
        this.currentExecutorOpenedEpoch !== this.authority.rootEpoch ||
        this.currentExecutorOpenedIncarnation !== evidence.controllerIncarnation ||
        this.currentExecutorInventoryRequired ||
        entry.operation.operationSeq !== evidence.operationSeq ||
        entry.operation.leaseId !== uuid(evidence.leaseId) ||
        entry.claim.executionGenerationId !== uuid(evidence.executionGenerationId) ||
        entry.claim.pid !== evidence.pid ||
        entry.claim.creationTicks !== evidence.creationTicks ||
        entry.claim.jobName !== evidence.jobName
      )
        throw new Error("Re-adoption reconciliation does not match the dispatched claim");
      if (evidence.rotationApplied)
        this.db
          .prepare(
            "UPDATE execution_claims SET lease_id = ?, updated_at = ? WHERE execution_generation_id = ?",
          )
          .run(entry.operation.leaseId, Date.now(), entry.claim.executionGenerationId);
      if (evidence.rotationApplied)
        this.db
          .prepare(
            `UPDATE executor_instances SET highest_admitted_operation_seq = MAX(highest_admitted_operation_seq, ?),
          updated_at = ? WHERE executor_instance_id = ?`,
          )
          .run(entry.operation.operationSeq, Date.now(), entry.claim.executorInstanceId);
      this.setOperation(
        entry.operation.operationId,
        evidence.rotationApplied ? "completed" : "failed",
      );
      return this.entry(operationId);
    });
  }

  override async prepareExecutorAdoption(input: Parameters<Journal["prepareExecutorAdoption"]>[0]) {
    this.prepareReAdoption(input);
  }
  override async dispatchExecutorAdoption(operationId: string) {
    return this.markReAdoptionDispatching(operationId).operation.operationSeq!;
  }
  override async completeExecutorAdoption(
    ...args: Parameters<Journal["completeExecutorAdoption"]>
  ) {
    this.completeReAdoption(...args);
  }
  override async markExecutorAdoptionAmbiguous(operationId: string) {
    this.markReAdoptionAmbiguous(operationId);
  }
  override async resolveExecutorAdoption(...args: Parameters<Journal["resolveExecutorAdoption"]>) {
    this.resolveAmbiguousReAdoption(...args);
  }

  reconcileInventory(input: ExecutorInventoryEvidence): InventoryReconciliation {
    return reconcileInventory(
      {
        db: this.db,
        authority: this.authority,
        currentExecutorInstanceId: this.currentExecutorInstanceId,
        setInventoryRequired: (required) => {
          this.currentExecutorInventoryRequired = required;
        },
        commit: (name, action, committedAuthority, applyCommitted) =>
          this.commit(name, action, committedAuthority, applyCommitted),
        getExecutorWitness: () => this.getExecutorWitness(),
        recordContradiction: (executorInstanceId, reason, evidence, scopes) =>
          this.recordContradiction(executorInstanceId, reason, evidence, scopes),
        hasExactRetirementEvidence: (operationId) => this.hasExactRetirementEvidence(operationId),
        isScopeQuarantined: (scopeKey, excludedRejectedGeneration, includeGlobal) =>
          this.isScopeQuarantined(scopeKey, excludedRejectedGeneration, includeGlobal),
        getOperation: (operationId) => this.getOperation(operationId),
        setOperation: (operationId, state) => this.setOperation(operationId, state),
        setClaim: (generation, state, desired) => this.setClaim(generation, state, desired),
      },
      input,
    );
  }

  override async reconcileExecutorInventory(input: ExecutorInventoryEvidence) {
    return this.reconcileInventory(input);
  }

  override async registerExecutor(input: ExecutorInstanceEvidence) {
    this.recordExecutorInstance(input);
  }
  override async reportBarrierConflict(...args: Parameters<Journal["reportBarrierConflict"]>) {
    this.recordExecutorBarrierIdentityContradiction(...args);
  }
  override async openExecutorEpoch(input: Parameters<Journal["openExecutorEpoch"]>[0]) {
    this.confirmExecutorEpochOpened(input);
  }
  /** Register only a service-ready/opened reply authenticated to the current child. */
  recordExecutorInstance(input: ExecutorInstanceEvidence): void {
    if (uuid(input.rootId) !== this.authority.rootId)
      throw new Error("Executor root identity mismatch");
    const executorInstanceId = uuid(input.executorInstanceId);
    const executorStoreId = uuid(input.executorStoreId);
    const bootId = uuid(input.bootId);
    const highest = epoch(input.highestAcceptedEpoch);
    const witness = epoch(input.highestAdmittedOperationSeq);
    if (!Number.isSafeInteger(input.pid) || input.pid <= 0 || input.pid > 0xffff_ffff)
      throw new Error("Invalid executor PID");
    if (input.creationTicks !== undefined && !/^[1-9][0-9]{0,19}$/u.test(input.creationTicks))
      throw new Error("Invalid executor creation time");
    if (witness > 0) this.currentExecutorInventoryRequired = true;
    const contradiction = this.commit("executor-instance", () => {
      const maximum = this.db
        .prepare("SELECT MAX(highest_accepted_epoch) AS value FROM executor_instances")
        .get() as { value: number | null };
      const previous = this.db
        .prepare(
          `SELECT executor_store_id AS storeId,
        MAX(highest_admitted_operation_seq) AS witness FROM executor_instances`,
        )
        .get() as { storeId: string | null; witness: number | null };
      const existing = this.db
        .prepare(
          `SELECT root_id AS rootId, authority_instance_id AS authorityInstanceId,
        pid, boot_id AS bootId, executor_store_id AS storeId, process_creation_time AS creationTicks,
        control_key IS NOT NULL AS provisioned FROM executor_instances WHERE executor_instance_id = ?`,
        )
        .get(executorInstanceId) as
        | {
            rootId: string;
            authorityInstanceId: string;
            pid: number;
            bootId: string;
            storeId: string;
            creationTicks: string | null;
            provisioned: number;
          }
        | undefined;
      let reason: string | undefined;
      if (this.currentExecutorInstanceId && this.currentExecutorInstanceId !== executorInstanceId)
        reason = "Executor instance is already bound to this authority";
      else if (highest < (maximum.value ?? 0)) reason = "Executor high-water rolled back";
      else if (
        (previous.storeId !== null && previous.storeId !== executorStoreId) ||
        witness < (previous.witness ?? 0)
      )
        reason = "Executor store witness is missing or rolled back";
      else if (
        existing &&
        (existing.rootId !== this.authority.rootId ||
          (existing.authorityInstanceId !== this.authority.authorityInstanceId &&
            (!existing.provisioned ||
              existing.creationTicks === null ||
              input.creationTicks !== existing.creationTicks)) ||
          existing.pid !== input.pid ||
          existing.bootId !== bootId ||
          existing.storeId !== executorStoreId ||
          (existing.creationTicks !== null && existing.creationTicks !== input.creationTicks))
      )
        reason = "Executor instance identity conflict";
      if (reason) {
        const priorInstance = this.db
          .prepare(
            "SELECT executor_instance_id AS id FROM executor_instances ORDER BY updated_at DESC LIMIT 1",
          )
          .get() as { id: string } | undefined;
        if (priorInstance)
          this.recordContradiction(
            priorInstance.id,
            reason,
            {
              phase: "service-ready",
              rootId: input.rootId,
              executorInstanceId,
              executorStoreId,
              highestAcceptedEpoch: highest,
              highestAdmittedOperationSeq: witness,
              pid: input.pid,
              bootId,
            },
            [],
          );
        return reason;
      }
      const now = Date.now();
      const provision = this.db
        .prepare(
          `SELECT pipe_endpoint AS pipeEndpoint, control_key AS controlKey,
        highest_minted_controller_incarnation AS incarnation FROM executor_provisions
        WHERE executor_instance_id = ? AND root_id = ?`,
        )
        .get(executorInstanceId, this.authority.rootId) as
        | { pipeEndpoint: string; controlKey: string; incarnation: number }
        | undefined;
      this.db
        .prepare(
          `INSERT INTO executor_instances
        (executor_instance_id, root_id, authority_instance_id, root_epoch, highest_accepted_epoch,
         executor_store_id, highest_admitted_operation_seq, pid, boot_id, created_at, updated_at,
         pipe_endpoint, control_key, highest_minted_controller_incarnation, process_creation_time)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(executor_instance_id) DO UPDATE SET root_epoch = excluded.root_epoch, authority_instance_id = excluded.authority_instance_id,
          highest_accepted_epoch = excluded.highest_accepted_epoch,
          highest_admitted_operation_seq = excluded.highest_admitted_operation_seq, updated_at = excluded.updated_at,
          process_creation_time = COALESCE(executor_instances.process_creation_time, excluded.process_creation_time)`,
        )
        .run(
          executorInstanceId,
          this.authority.rootId,
          this.authority.authorityInstanceId,
          this.authority.rootEpoch,
          highest,
          executorStoreId,
          witness,
          input.pid,
          bootId,
          now,
          now,
          provision?.pipeEndpoint ?? null,
          provision?.controlKey ?? null,
          provision?.incarnation ?? 0,
          input.creationTicks ?? null,
        );
      if (provision)
        this.db
          .prepare("DELETE FROM executor_provisions WHERE executor_instance_id = ?")
          .run(executorInstanceId);
      this.db
        .prepare(
          `INSERT INTO executor_instance_events (executor_instance_id, root_epoch,
        authority_instance_id, highest_accepted_epoch, executor_store_id, highest_admitted_operation_seq, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          executorInstanceId,
          this.authority.rootEpoch,
          this.authority.authorityInstanceId,
          highest,
          executorStoreId,
          witness,
          now,
        );
      this.db
        .prepare(
          "UPDATE execution_sequence SET highest_assigned = MAX(highest_assigned, ?) WHERE id = 1",
        )
        .run(witness);
      return undefined;
    });
    if (contradiction) throw new Error(contradiction);
    this.currentExecutorInstanceId = executorInstanceId;
  }

  /** Record an identity contradiction only after the barrier is bound to the ready nonce. */
  recordExecutorBarrierIdentityContradiction(
    executorInstanceId: string,
    evidence: {
      rootId: string;
      rootEpoch: number;
      authorityInstanceId: string;
      executorStoreId: string;
      highestAcceptedEpoch: number;
      highestAdmittedOperationSeq: number;
    },
  ): void {
    if (uuid(executorInstanceId) !== this.currentExecutorInstanceId)
      throw new Error("Executor instance is not bound to this authority");
    this.commit("contradiction", () => {
      this.recordContradiction(
        executorInstanceId,
        "Executor inventory identity differs",
        evidence,
        [],
      );
    });
  }

  /** Record an authenticated epoch-opened reply before allowing a start. */
  confirmExecutorEpochOpened(input: {
    rootId: string;
    rootEpoch: number;
    authorityInstanceId: string;
    executorInstanceId: string;
    controllerIncarnation?: number;
  }): void {
    const executorInstanceId = uuid(input.executorInstanceId);
    if (
      uuid(input.rootId) !== this.authority.rootId ||
      input.rootEpoch !== this.authority.rootEpoch ||
      uuid(input.authorityInstanceId) !== this.authority.authorityInstanceId ||
      executorInstanceId !== this.currentExecutorInstanceId
    )
      throw new Error("Executor epoch acknowledgement does not match the current authority");
    this.commit("executor-instance", () => {
      if (input.controllerIncarnation !== undefined) {
        const binding = this.getExecutorBinding(executorInstanceId);
        if (
          !binding ||
          !Number.isSafeInteger(input.controllerIncarnation) ||
          input.controllerIncarnation <= 0 ||
          binding.highestMintedControllerIncarnation !== input.controllerIncarnation
        )
          throw new Error("Executor incarnation acknowledgement is stale");
      }
      const instance = this.db
        .prepare(
          `SELECT highest_accepted_epoch AS highest,
        executor_store_id AS storeId, highest_admitted_operation_seq AS witness
        FROM executor_instances WHERE executor_instance_id = ?`,
        )
        .get(executorInstanceId) as
        | { highest: number; storeId: string; witness: number }
        | undefined;
      if (!instance || instance.highest > input.rootEpoch)
        throw new Error("Executor epoch is stale");
      this.assertExecutorWitnessCoversClaims(instance.witness);
      if (this.currentExecutorInventoryRequired)
        throw new Error("Executor inventory must be reconciled before admission");
      const now = Date.now();
      this.db
        .prepare(
          `UPDATE executor_instances SET root_epoch = ?, highest_accepted_epoch = ?, updated_at = ?
        WHERE executor_instance_id = ?`,
        )
        .run(input.rootEpoch, input.rootEpoch, now, executorInstanceId);
      this.db
        .prepare(
          `INSERT INTO executor_instance_events (executor_instance_id, root_epoch,
        authority_instance_id, highest_accepted_epoch, executor_store_id, highest_admitted_operation_seq, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          executorInstanceId,
          input.rootEpoch,
          this.authority.authorityInstanceId,
          input.rootEpoch,
          instance.storeId,
          instance.witness,
          now,
        );
    });
    this.currentExecutorOpenedEpoch = input.rootEpoch;
    this.currentExecutorOpenedIncarnation = input.controllerIncarnation;
  }

  override async getRecoveryExecutorBinding() {
    this.assertCurrent();
    const row = this.db
      .prepare(
        `SELECT executor_instance_id AS id FROM executor_instances
        WHERE root_id = ? AND pipe_endpoint IS NOT NULL AND control_key IS NOT NULL
          AND process_creation_time IS NOT NULL ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(this.authority.rootId) as { id: string } | undefined;
    return row ? this.getExecutorBinding(row.id) : undefined;
  }

  override async readRecoveryClaim(executionGenerationId: string) {
    this.assertCurrent();
    const claim = this.getClaim(executionGenerationId);
    if (!claim) return;
    const ambiguous = this.db
      .prepare(
        `${operationSelect} WHERE execution_generation_id = ? AND kind = 're-adopt'
        AND state = 'ambiguous' ORDER BY operation_seq DESC LIMIT 1`,
      )
      .get(uuid(executionGenerationId)) as ExecutionOperation | undefined;
    return { ...claim, ambiguous: ambiguous ?? null };
  }

  override async provisionExecutor(input: {
    executorInstanceId: string;
    pipeEndpoint: string;
    controlKey: string;
  }) {
    this.recordExecutorBinding(input);
    return this.mintControllerIncarnation(input.executorInstanceId);
  }

  override async advanceExecutorEpoch(highestAcceptedEpoch: number) {
    return this.reserveEpochAbove(highestAcceptedEpoch);
  }

  /** Reserve a fresh epoch before offering it to the executor. */
  reserveEpochAbove(highestAcceptedEpoch: number): ExecutionAuthority {
    const observed = epoch(highestAcceptedEpoch);
    return this.commit(
      "epoch-reserve",
      () => {
        const rootEpoch = Math.max(this.authority.rootEpoch, observed) + 1;
        if (!Number.isSafeInteger(rootEpoch)) throw new Error("Execution custody epoch exhausted");
        const authority = Object.freeze({ ...this.authority, rootEpoch });
        const now = Date.now();
        this.db
          .prepare(`UPDATE execution_authority SET root_epoch = ?, updated_at = ? WHERE id = 1`)
          .run(rootEpoch, now);
        this.db
          .prepare(`INSERT INTO execution_epochs VALUES (?, ?, ?, ?, ?, ?)`)
          .run(
            rootEpoch,
            authority.rootId,
            authority.authorityInstanceId,
            authority.ownerGeneration,
            authority.writerGeneration,
            now,
          );
        return authority;
      },
      (next) => next,
      (next) => this.adoptExecutorEpoch(next),
    );
  }

  /** Persist provisioning before spawn; an instance's credentials cannot be replaced. */
  recordExecutorBinding(input: {
    executorInstanceId: string;
    pipeEndpoint: string;
    controlKey: string;
  }): void {
    const executorInstanceId = uuid(input.executorInstanceId);
    const expectedEndpoint = `\\\\.\\pipe\\poracode-execd-${this.authority.rootId}-${executorInstanceId}`;
    if (
      !validExecutorEndpoint(input.pipeEndpoint, expectedEndpoint) ||
      !/^[0-9a-f]{64}$/u.test(input.controlKey)
    )
      throw new Error("Invalid executor provisioning");
    this.commit("executor-binding", () => {
      const instance = this.db
        .prepare(
          `SELECT root_id AS rootId, pipe_endpoint AS pipeEndpoint, control_key AS controlKey
          FROM executor_instances WHERE executor_instance_id = ?`,
        )
        .get(executorInstanceId) as
        | {
            rootId: string;
            pipeEndpoint: string | null;
            controlKey: string | null;
          }
        | undefined;
      const existing =
        instance ??
        (this.db
          .prepare(
            `SELECT root_id AS rootId, pipe_endpoint AS pipeEndpoint, control_key AS controlKey
          FROM executor_provisions WHERE executor_instance_id = ?`,
          )
          .get(executorInstanceId) as typeof instance);
      if (
        existing &&
        (existing.rootId !== this.authority.rootId ||
          (existing.pipeEndpoint !== null && existing.pipeEndpoint !== input.pipeEndpoint) ||
          (existing.controlKey !== null && existing.controlKey !== input.controlKey))
      )
        throw new Error("Executor provisioning identity conflict");
      if (instance && instance.controlKey === null)
        throw new Error("Executor was not provisioned before startup");
      if (instance)
        this.db
          .prepare(
            `UPDATE executor_instances SET pipe_endpoint = ?, control_key = ?, updated_at = ?
          WHERE executor_instance_id = ?`,
          )
          .run(input.pipeEndpoint, input.controlKey, Date.now(), executorInstanceId);
      else if (!existing)
        this.db
          .prepare(
            `INSERT INTO executor_provisions
          (executor_instance_id, root_id, pipe_endpoint, control_key) VALUES (?, ?, ?, ?)`,
          )
          .run(executorInstanceId, this.authority.rootId, input.pipeEndpoint, input.controlKey);
    });
  }

  /** Connection bookkeeping has no effect on a scope's recovery projection. */
  mintControllerIncarnation(executorInstanceId: string): number {
    const id = uuid(executorInstanceId);
    return this.commit("controller-incarnation", () => {
      const binding = this.getExecutorBinding(id);
      if (!binding) throw new Error("Unknown executor provisioning");
      const next = binding.highestMintedControllerIncarnation + 1;
      if (!Number.isSafeInteger(next)) throw new Error("Controller incarnation exhausted");
      const table = binding.pid === null ? "executor_provisions" : "executor_instances";
      this.db
        .prepare(
          `UPDATE ${table} SET highest_minted_controller_incarnation = ?
        WHERE executor_instance_id = ? AND root_id = ?`,
        )
        .run(next, id, this.authority.rootId);
      return next;
    });
  }

  override async admitControlledLaunch<T extends { threadId: string }>(
    input: ControlledLaunchInput<T>,
    executorInstanceId?: string,
  ): Promise<DispatchReceipt> {
    const entry = this.prepareControlledLaunch({
      ...input,
      executionGenerationId: input.operationId,
    });
    if (!entry.canDispatch) throw new Error("Controlled launch was already dispatched or retired.");
    try {
      const { operation, claim } = this.markLaunchDispatching(
        input.operationId,
        executorInstanceId,
      );
      return {
        operationSeq: operation.operationSeq!,
        leaseId: claim.leaseId!,
        scopeKey: claim.scopeKey,
        executionGenerationId: claim.executionGenerationId,
      };
    } catch (error) {
      if (this.getOperation(input.operationId)?.state === "prepared")
        this.rejectLaunchBeforeEffect(input.operationId);
      throw error;
    }
  }

  prepareControlledLaunch<T extends { threadId: string }>(input: {
    operationId: string;
    executionGenerationId?: string;
    leaseId?: string;
    /** Present for W3b journaled WSL terminal launches; Windows stays NULL here. */
    executorKind?: "wslexec-v2" | undefined;
    wslDistro?: string | undefined;
    launch: T;
  }): JournalEntry {
    const operationId = uuid(input.operationId);
    const requestedGeneration =
      input.executionGenerationId === undefined ? undefined : uuid(input.executionGenerationId);
    const requestedLease = input.leaseId === undefined ? undefined : uuid(input.leaseId);
    if (
      typeof input.launch.threadId !== "string" ||
      input.launch.threadId.length === 0 ||
      input.launch.threadId.length > 200
    )
      throw new Error("Invalid execution scope");
    const digest = controlledLaunchDigest(input.launch);
    return this.commit("claim", () => {
      const existing = this.getOperation(operationId);
      if (existing) {
        const entry = this.entry(operationId);
        if (
          existing.kind !== "launch" ||
          existing.scopeKey !== input.launch.threadId ||
          existing.requestDigest !== digest ||
          (requestedGeneration && requestedGeneration !== existing.executionGenerationId) ||
          (requestedLease && requestedLease !== existing.leaseId)
        )
          throw new Error("Execution operation identity conflict");
        return entry;
      }
      if (this.getScopeClaim(input.launch.threadId))
        throw new Error("Execution scope is already claimed");
      if (this.isScopeQuarantined(input.launch.threadId))
        throw new Error("Execution scope has quarantined executor evidence");
      this.recoveryScopes.delete(input.launch.threadId);
      const generation = requestedGeneration ?? operationId;
      const leaseId = requestedLease ?? randomUUID();
      const now = Date.now();
      this.db
        .prepare(
          `INSERT INTO execution_claims (execution_generation_id, root_id, scope_kind, scope_key, launch_digest, launch_schema_version, lease_id, executor_kind, wsl_distro, state, desired_state, created_at, updated_at)
        VALUES (?, ?, 'controlled-windows-terminal', ?, ?, 1, ?, ?, ?, 'prepared', 'run', ?, ?)`,
        )
        .run(
          generation,
          this.authority.rootId,
          input.launch.threadId,
          digest,
          leaseId,
          input.executorKind ?? null,
          input.wslDistro ?? null,
          now,
          now,
        );
      this.db
        .prepare(
          `INSERT INTO execution_operations (operation_id, execution_generation_id, scope_kind, scope_key, kind, request_digest, lease_id, state, created_at, updated_at)
        VALUES (?, ?, 'controlled-windows-terminal', ?, 'launch', ?, ?, 'prepared', ?, ?)`,
        )
        .run(operationId, generation, input.launch.threadId, digest, leaseId, now, now);
      return this.entry(operationId);
    });
  }

  markLaunchDispatching(operationId: string, executorInstanceId?: string): JournalEntry {
    return this.commit("launch-dispatch", () => {
      const entry = this.entry(operationId);
      if (this.isScopeQuarantined(entry.claim.scopeKey))
        throw new Error("Execution scope has quarantined executor evidence");
      if (entry.operation.kind !== "launch" || !entry.canDispatch)
        throw new Error("Launch cannot be dispatched again");
      const current = this.db
        .prepare("SELECT highest_assigned AS value FROM execution_sequence WHERE id = 1")
        .get() as { value: number };
      const operationSeq = current.value + 1;
      if (!Number.isSafeInteger(operationSeq))
        throw new Error("Execution operation sequence exhausted");
      this.db
        .prepare("UPDATE execution_sequence SET highest_assigned = ? WHERE id = 1")
        .run(operationSeq);
      this.db
        .prepare("UPDATE execution_operations SET operation_seq = ? WHERE operation_id = ?")
        .run(operationSeq, entry.operation.operationId);
      if (executorInstanceId !== undefined) {
        const instanceId = uuid(executorInstanceId);
        const instance = this.db
          .prepare(
            `SELECT highest_accepted_epoch AS highest,
          highest_admitted_operation_seq AS witness,
          highest_minted_controller_incarnation AS incarnation,
          control_key IS NOT NULL AS provisioned FROM executor_instances
          WHERE executor_instance_id = ?`,
          )
          .get(instanceId) as
          | {
              highest: number;
              witness: number;
              incarnation: number;
              provisioned: number;
            }
          | undefined;
        if (
          instanceId !== this.currentExecutorInstanceId ||
          instance?.highest !== this.authority.rootEpoch ||
          this.currentExecutorOpenedEpoch !== this.authority.rootEpoch ||
          (instance.provisioned === 1 &&
            this.currentExecutorOpenedIncarnation !== instance.incarnation) ||
          entry.claim.executionGenerationId !== entry.operation.operationId
        )
          throw new Error("Executor has not accepted the current authority");
        this.assertExecutorWitnessCoversClaims(instance.witness);
        if (this.currentExecutorInventoryRequired)
          throw new Error("Executor inventory must be reconciled before admission");
        this.db
          .prepare(
            `UPDATE execution_claims SET root_epoch = ?, executor_instance_id = ?
          WHERE execution_generation_id = ?`,
          )
          .run(this.authority.rootEpoch, instanceId, entry.claim.executionGenerationId);
        this.db
          .prepare("UPDATE execution_operations SET root_epoch = ? WHERE operation_id = ?")
          .run(this.authority.rootEpoch, entry.operation.operationId);
      }
      this.setOperation(entry.operation.operationId, "dispatching");
      this.setClaim(entry.claim.executionGenerationId, "dispatching", "run");
      return this.entry(operationId);
    });
  }

  override transition(change: ExecutionChange): void {
    const { operationId: id } = change;
    switch (change.action) {
      case "dispatchRetirement":
        if (!this.prepareRetirement(id).canDispatch)
          throw new Error("Controlled retirement cannot be dispatched.");
        this.markRetirementDispatching(id);
        return;
      case "observeScopeExit": {
        const entry = this.entry(id);
        if (entry.claim.state === "dispatching" && entry.operation.state === "dispatching")
          this.markLaunchAmbiguous(id);
        else this.observeScopeExit(change.scopeKey);
        return;
      }
      case "recordExecutionIdentity":
        this.recordExecutionIdentity(change);
        return;
      case "completeRetirement":
        this.completeRetirement(id, change.proof);
        return;
      case "completeExecutorRetirement":
        this.completeExecutorRetirement(id, change.evidence);
        return;
      case "recordExecutorNotAdmitted":
        this.recordExecutorNotAdmitted(id, change.evidence);
        return;
      case "recordSupervisorNotAttempted":
        this.recordSupervisorNotAttempted(id, change.evidence);
        return;
      case "recordExecutorOutcomeContradiction":
        this.recordExecutorOutcomeContradiction(
          id,
          change.identity,
          change.reported,
          change.evidence,
        );
        return;
      default:
        this[change.action](id);
    }
  }

  /** Persist started identity only after authenticating the originating executor. */
  recordExecutionIdentity(input: {
    operationId: string;
    executorInstanceId: string;
    leaseId: string;
    pid: number;
    creationTicks: string;
    jobName: string;
  }): ExecutionClaim {
    const executorInstanceId = uuid(input.executorInstanceId);
    const leaseId = uuid(input.leaseId);
    if (!validProcessIdentity(input.pid, input.creationTicks, input.jobName))
      throw new Error("Invalid execution process identity");
    return this.commit("execution-identity", () => {
      const entry = this.entry(input.operationId);
      const claim = entry.claim;
      if (
        entry.operation.kind !== "launch" ||
        entry.operation.operationSeq === null ||
        claim.state === "prepared" ||
        claim.state === "retired" ||
        executorInstanceId !== this.currentExecutorInstanceId ||
        claim.executorInstanceId !== executorInstanceId ||
        claim.leaseId !== leaseId ||
        !jobNameMatchesExpected(claim.rootId, claim.executionGenerationId, input.jobName, input.pid)
      )
        throw new Error("Execution identity does not match the dispatched claim");
      if (
        (claim.pid !== null && claim.pid !== input.pid) ||
        (claim.creationTicks !== null && claim.creationTicks !== input.creationTicks) ||
        (claim.jobName !== null && claim.jobName !== input.jobName)
      )
        throw new Error("Execution process identity conflict");
      this.db
        .prepare(
          `UPDATE execution_claims SET os_pid = ?, os_creation_time = ?, job_name = ?, updated_at = ?
        WHERE execution_generation_id = ?`,
        )
        .run(
          input.pid,
          input.creationTicks,
          input.jobName,
          Date.now(),
          claim.executionGenerationId,
        );
      const updated = this.db
        .prepare(
          `UPDATE executor_instances SET highest_admitted_operation_seq = MAX(highest_admitted_operation_seq, ?),
        updated_at = ? WHERE executor_instance_id = ? AND root_id = ? AND authority_instance_id = ?`,
        )
        .run(
          entry.operation.operationSeq,
          Date.now(),
          executorInstanceId,
          this.authority.rootId,
          this.authority.authorityInstanceId,
        );
      if (updated.changes !== 1)
        throw new Error("Execution identity has no exact executor binding");
      return this.getClaim(claim.executionGenerationId)!;
    });
  }

  acknowledgeLaunch(operationId: string): JournalEntry {
    return this.commit("launch-ack", () => {
      const entry = this.entry(operationId);
      if (
        entry.operation.kind !== "launch" ||
        !["dispatching", "acknowledged", "completed"].includes(entry.operation.state)
      )
        throw new Error("Launch cannot be acknowledged");
      if (entry.operation.state === "dispatching")
        this.setOperation(entry.operation.operationId, "acknowledged");
      return this.entry(operationId);
    });
  }

  completeLaunch(operationId: string): JournalEntry {
    return this.commit("launch-complete", () => {
      const entry = this.entry(operationId);
      if (entry.operation.kind !== "launch") throw new Error("Expected launch operation");
      if (entry.operation.state === "completed") return entry;
      if (
        !["dispatching", "acknowledged"].includes(entry.operation.state) ||
        entry.claim.state !== "dispatching" ||
        entry.claim.desiredState !== "run"
      )
        throw new Error("Launch cannot be completed");
      this.setOperation(entry.operation.operationId, "completed");
      this.setClaim(entry.claim.executionGenerationId, "running", "run");
      return this.entry(operationId);
    });
  }

  rejectLaunchBeforeEffect(operationId: string): JournalEntry {
    return this.commit("launch-reject", () => {
      const entry = this.entry(operationId);
      if (entry.operation.kind !== "launch") throw new Error("Expected launch operation");
      if (entry.operation.state === "rejected") return entry;
      if (
        entry.operation.state !== "prepared" ||
        entry.claim.state !== "prepared" ||
        entry.claim.desiredState !== "run"
      )
        throw new Error("Launch may already have taken effect");
      this.setOperation(entry.operation.operationId, "rejected");
      this.setClaim(entry.claim.executionGenerationId, "retired", "retire");
      return this.entry(operationId);
    });
  }

  markLaunchAmbiguous(operationId: string): JournalEntry {
    return this.commit("launch-ambiguous", () => {
      const entry = this.entry(operationId);
      if (entry.operation.kind !== "launch") throw new Error("Expected launch operation");
      if (entry.operation.state === "ambiguous") return entry;
      if (
        !["dispatching", "acknowledged"].includes(entry.operation.state) ||
        entry.claim.state !== "dispatching"
      )
        throw new Error("Launch cannot become ambiguous");
      this.setOperation(entry.operation.operationId, "ambiguous");
      this.setClaim(entry.claim.executionGenerationId, "reconciling", "run");
      return this.entry(operationId);
    });
  }

  prepareRetirement(executionOperationId: string): JournalEntry {
    const launchId = uuid(executionOperationId);
    const operationId = retirementOperationId(launchId);
    return this.commit("retire-prepare", () => {
      const launch = this.entry(launchId);
      if (launch.operation.kind !== "launch") throw new Error("Expected launch operation");
      const existing = this.getOperation(operationId);
      if (existing) {
        if (
          existing.kind !== "retire" ||
          existing.executionGenerationId !== launch.claim.executionGenerationId
        )
          throw new Error("Retirement operation identity conflict");
        return this.entry(operationId);
      }
      if (["retired", "unresolved"].includes(launch.claim.state))
        throw new Error("Execution cannot be retired automatically");
      if (launch.claim.state === "reconciling") this.recoveryScopes.add(launch.claim.scopeKey);
      const now = Date.now();
      this.db
        .prepare(
          `UPDATE execution_operations SET state = CASE WHEN state = 'prepared'
        THEN 'rejected' ELSE 'ambiguous' END, updated_at = ? WHERE execution_generation_id = ?
        AND kind = 're-adopt' AND state IN ('prepared', 'dispatching', 'acknowledged')`,
        )
        .run(now, launch.claim.executionGenerationId);
      const digest = controlledLaunchDigest({
        kind: "retire",
        launchId,
        executionGenerationId: launch.claim.executionGenerationId,
        scopeKey: launch.claim.scopeKey,
      });
      this.db
        .prepare(
          `INSERT INTO execution_operations (operation_id, execution_generation_id, scope_kind, scope_key, kind, request_digest, state, created_at, updated_at)
        VALUES (?, ?, 'controlled-windows-terminal', ?, 'retire', ?, 'prepared', ?, ?)`,
        )
        .run(
          operationId,
          launch.claim.executionGenerationId,
          launch.claim.scopeKey,
          digest,
          now,
          now,
        );
      this.setClaim(launch.claim.executionGenerationId, "retiring", "retire");
      return this.entry(operationId);
    });
  }

  markRetirementDispatching(executionOperationId: string): JournalEntry {
    const operationId = retirementOperationId(executionOperationId);
    return this.commit("retire-dispatch", () => {
      const entry = this.entry(operationId);
      if (entry.operation.kind !== "retire" || !entry.canDispatch)
        throw new Error("Retirement cannot be dispatched again");
      this.setOperation(operationId, "dispatching");
      return this.entry(operationId);
    });
  }

  acknowledgeRetirement(executionOperationId: string): JournalEntry {
    const operationId = retirementOperationId(executionOperationId);
    return this.commit("retire-ack", () => {
      const entry = this.entry(operationId);
      if (
        entry.operation.kind !== "retire" ||
        !["dispatching", "acknowledged", "completed"].includes(entry.operation.state)
      )
        throw new Error("Retirement cannot be acknowledged");
      if (entry.operation.state === "dispatching") this.setOperation(operationId, "acknowledged");
      return this.entry(operationId);
    });
  }

  markRetirementAmbiguous(executionOperationId: string): JournalEntry {
    const operationId = retirementOperationId(executionOperationId);
    return this.commit("retire-ambiguous", () => {
      const entry = this.entry(operationId);
      if (entry.operation.kind !== "retire") throw new Error("Expected retirement operation");
      if (entry.operation.state === "ambiguous") return entry;
      if (
        !["dispatching", "acknowledged"].includes(entry.operation.state) ||
        entry.claim.state !== "retiring"
      )
        throw new Error("Retirement cannot become ambiguous");
      this.setOperation(operationId, "ambiguous");
      this.setClaim(entry.claim.executionGenerationId, "reconciling", "retire");
      return this.entry(operationId);
    });
  }

  private completeRetirementInTransaction(executionOperationId: string): JournalEntry {
    const operationId = retirementOperationId(executionOperationId);
    const entry = this.entry(operationId);
    if (entry.operation.kind !== "retire") throw new Error("Expected retirement operation");
    if (this.isScopeQuarantined(entry.claim.scopeKey))
      throw new Error("Execution scope has quarantined executor evidence");
    if (entry.operation.state === "completed") return entry;
    if (
      !["dispatching", "acknowledged", "ambiguous"].includes(entry.operation.state) ||
      !["retiring", "reconciling"].includes(entry.claim.state)
    )
      throw new Error("Retirement cannot be completed");
    this.setOperation(operationId, "completed");
    this.setClaim(entry.claim.executionGenerationId, "retired", "retire");
    const launch = this.entry(executionOperationId);
    if (launch.operation.state === "prepared")
      this.setOperation(launch.operation.operationId, "rejected");
    else if (["dispatching", "acknowledged"].includes(launch.operation.state))
      this.setOperation(launch.operation.operationId, "ambiguous");
    return this.entry(operationId);
  }

  private exactExecutorLaunch(
    executionOperationId: string,
    identity: ExecutorOperationIdentity,
  ): JournalEntry {
    const executorInstanceId = uuid(identity.executorInstanceId);
    const leaseId = uuid(identity.leaseId);
    const launch = this.entry(executionOperationId);
    if (
      launch.operation.kind !== "launch" ||
      launch.operation.operationSeq === null ||
      launch.operation.operationSeq !== identity.operationSeq ||
      executorInstanceId !== this.currentExecutorInstanceId ||
      launch.claim.executorInstanceId !== executorInstanceId ||
      launch.claim.leaseId !== leaseId
    )
      throw new Error("Executor outcome identity does not match the dispatched claim");
    return launch;
  }

  completeRetirement(executionOperationId: string, proof: RetirementProof): JournalEntry {
    if (!hasRetirementProof(proof)) throw new Error("Retirement proof is required");
    return this.commit("retire-complete", () => {
      const retirement = this.completeRetirementInTransaction(executionOperationId);
      this.db
        .prepare("UPDATE execution_operations SET outcome = ? WHERE operation_id = ?")
        .run(RETIREMENT_OUTCOME, retirement.operation.operationId);
      return retirement;
    });
  }

  recordExecutorNotAdmitted(
    executionOperationId: string,
    evidence: ExecutorOperationIdentity & { launchEffectsFenced: true },
  ): JournalEntry {
    if (evidence.launchEffectsFenced !== true) throw new Error("Launch effects must be fenced");
    return this.commit("retire-complete", () => {
      const launch = this.exactExecutorLaunch(executionOperationId, evidence);
      if (
        !["dispatching", "acknowledged", "ambiguous", "rejected"].includes(
          launch.operation.state,
        ) ||
        launch.claim.pid !== null ||
        launch.claim.creationTicks !== null ||
        launch.claim.jobName !== null
      )
        throw new Error("Executor no-admission evidence conflicts with the launch");
      if (
        launch.operation.state === "rejected" &&
        this.getExactExecutorOutcome(executionOperationId) !== "not-admitted"
      )
        throw new Error("Executor no-admission evidence conflicts with the launch");
      const retirement = this.completeRetirementInTransaction(executionOperationId);
      this.setOperation(launch.operation.operationId, "rejected");
      this.db
        .prepare("UPDATE execution_operations SET outcome = ? WHERE operation_id = ?")
        .run(NOT_ADMITTED_OUTCOME, launch.operation.operationId);
      const updated = this.db
        .prepare(
          `UPDATE executor_instances SET highest_admitted_operation_seq = MAX(highest_admitted_operation_seq, ?),
        updated_at = ? WHERE executor_instance_id = ? AND root_id = ? AND authority_instance_id = ?`,
        )
        .run(
          launch.operation.operationSeq,
          Date.now(),
          launch.claim.executorInstanceId,
          this.authority.rootId,
          this.authority.authorityInstanceId,
        );
      if (updated.changes !== 1) throw new Error("Executor refusal has no exact executor binding");
      return retirement;
    });
  }

  recordSupervisorNotAttempted(
    executionOperationId: string,
    evidence: ExecutorOperationIdentity & { launchEffectsFenced: true },
  ): JournalEntry {
    if (evidence.launchEffectsFenced !== true) throw new Error("Launch effects must be fenced");
    return this.commit("retire-complete", () => {
      const launch = this.exactExecutorLaunch(executionOperationId, evidence);
      if (
        !["dispatching", "acknowledged", "ambiguous", "rejected"].includes(
          launch.operation.state,
        ) ||
        launch.claim.pid !== null ||
        launch.claim.creationTicks !== null ||
        launch.claim.jobName !== null
      )
        throw new Error("Supervisor no-attempt evidence conflicts with the launch");
      if (
        launch.operation.state === "rejected" &&
        this.getExactExecutorOutcome(executionOperationId) !== "not-attempted"
      )
        throw new Error("Supervisor no-attempt evidence conflicts with the launch");
      const retirement = this.completeRetirementInTransaction(executionOperationId);
      this.setOperation(launch.operation.operationId, "rejected");
      this.db
        .prepare("UPDATE execution_operations SET outcome = ? WHERE operation_id = ?")
        .run(NOT_ATTEMPTED_OUTCOME, launch.operation.operationId);
      return retirement;
    });
  }

  completeExecutorRetirement(
    executionOperationId: string,
    proof: RetirementProof & ExecutorOperationIdentity,
  ): JournalEntry {
    if (!hasRetirementProof(proof)) throw new Error("Retirement proof is required");
    return this.commit("retire-complete", () => {
      const launch = this.exactExecutorLaunch(executionOperationId, proof);
      if (
        !["dispatching", "acknowledged", "ambiguous", "completed"].includes(launch.operation.state)
      )
        throw new Error("Executor retirement evidence conflicts with the launch");
      const retirement = this.completeRetirementInTransaction(executionOperationId);
      this.db
        .prepare("UPDATE execution_operations SET outcome = ? WHERE operation_id = ?")
        .run(EXECUTOR_RETIREMENT_OUTCOME, retirement.operation.operationId);
      const updated = this.db
        .prepare(
          `UPDATE executor_instances SET highest_admitted_operation_seq = MAX(highest_admitted_operation_seq, ?),
        updated_at = ? WHERE executor_instance_id = ? AND root_id = ? AND authority_instance_id = ?`,
        )
        .run(
          launch.operation.operationSeq,
          Date.now(),
          launch.claim.executorInstanceId,
          this.authority.rootId,
          this.authority.authorityInstanceId,
        );
      if (updated.changes !== 1)
        throw new Error("Executor retirement has no exact executor binding");
      this.setOperation(launch.operation.operationId, "completed");
      return retirement;
    });
  }

  recordExecutorOutcomeContradiction(
    executionOperationId: string,
    identity: ExecutorOperationIdentity,
    reported: "started" | "retired" | "not-admitted" | "not-attempted",
    evidence: unknown,
  ): void {
    this.commit("contradiction", () => {
      const launch = this.exactExecutorLaunch(executionOperationId, identity);
      const outcome = this.db
        .prepare("SELECT outcome FROM execution_operations WHERE operation_id = ?")
        .pluck()
        .get(launch.operation.operationId);
      const expected =
        launch.operation.state === "rejected"
          ? outcome === NOT_ATTEMPTED_OUTCOME
            ? "not-attempted"
            : "not-admitted"
          : "retired";
      if (
        !this.hasExactRetirementEvidence(executionOperationId) ||
        reported === expected ||
        (reported === "started" && expected === "retired")
      )
        throw new Error("Executor outcome is not a proven contradiction");
      this.recordContradiction(
        identity.executorInstanceId,
        "Executor outcome contradicts a proven retirement",
        {
          operationId: launch.operation.operationId,
          identity,
          reported,
          evidence,
        },
        [launch.claim],
      );
    });
  }

  observeScopeExit(threadId: string): ExecutionClaim | undefined {
    return this.commit("scope-exit", () => {
      const claim = this.getScopeClaim(threadId);
      if (claim?.state === "running")
        this.setClaim(claim.executionGenerationId, "exit_observed", "run");
      return claim ? this.getClaim(claim.executionGenerationId) : undefined;
    });
  }

  markOwnerLost(executionOperationId: string): void {
    const claim = this.entry(executionOperationId).claim;
    // Keep the scope fenced even if the owner-loss transaction cannot acquire
    // the SQLite write lock. A retired claim needs no recovery projection.
    if (claim.state !== "retired") this.recoveryScopes.add(claim.scopeKey);
    this.commit("scope-exit", () => {
      const launch = this.entry(executionOperationId);
      if (launch.operation.kind !== "launch") throw new Error("Expected launch operation");
      if (["dispatching", "acknowledged"].includes(launch.operation.state)) {
        this.setOperation(executionOperationId, "ambiguous");
      }
      const retirement = this.getOperation(retirementOperationId(executionOperationId));
      if (retirement && ["dispatching", "acknowledged"].includes(retirement.state)) {
        this.setOperation(retirement.operationId, "ambiguous");
      }
      this.db
        .prepare(
          `UPDATE execution_operations SET state = CASE WHEN state = 'prepared'
        THEN 'rejected' ELSE 'ambiguous' END, updated_at = ? WHERE execution_generation_id = ?
        AND kind = 're-adopt' AND state IN ('prepared', 'dispatching', 'acknowledged')`,
        )
        .run(Date.now(), launch.claim.executionGenerationId);
      if (["dispatching", "running", "exit_observed", "retiring"].includes(launch.claim.state)) {
        this.setClaim(launch.claim.executionGenerationId, "reconciling", launch.claim.desiredState);
      }
    });
  }
  static open(options: ExecutionCustodyOpenOptions): ExecutionCustodyJournal {
    const ownerGeneration = uuid(options.ownerGeneration);
    const writerGeneration = uuid(options.writerGeneration);
    options.assertActive?.();
    const db = new Database(options.path, resolveBetterSqliteNativeBindingOptions());
    try {
      db.pragma("busy_timeout = 5000");
      db.pragma("foreign_keys = ON");
      readAndValidateSchema(db); // Refuse unknown versions before modifying their journal mode.
      if (db.pragma("journal_mode = WAL", { simple: true }) !== "wal")
        throw new Error("Execution custody requires WAL");
      db.pragma("synchronous = FULL");
      if (
        db.pragma("synchronous", { simple: true }) !== 2 ||
        db.pragma("foreign_keys", { simple: true }) !== 1 ||
        db.pragma("busy_timeout", { simple: true }) !== 5000
      )
        throw new Error("Execution custody durability pragmas could not be established");
      const authority = db
        .transaction((): ExecutionAuthority => {
          options.assertActive?.();
          const version = readAndValidateSchema(db);
          const current =
            version === 0
              ? undefined
              : (db
                  .prepare(
                    `SELECT root_id AS rootId, root_epoch AS rootEpoch
          FROM execution_authority WHERE id = 1`,
                  )
                  .get() as { rootId: string; rootEpoch: number } | undefined);
          if (version === 0) createSchema(db);
          else {
            if (version === 1) migrateV1Schema(db);
            if (version <= 2) migrateV2Schema(db);
            if (version <= 3) migrateV3Schema(db);
            if (version <= 4) migrateV4Schema(db);
            if (version <= 5) migrateV5Schema(db);
          }
          const rootEpoch = (current?.rootEpoch ?? 0) + 1;
          if (!Number.isSafeInteger(rootEpoch))
            throw new Error("Execution custody epoch exhausted");
          const next: ExecutionAuthority = {
            rootId: current?.rootId ?? randomUUID(),
            rootEpoch,
            authorityInstanceId: randomUUID(),
            ownerGeneration,
            writerGeneration,
          };
          const now = Date.now();
          if (current)
            db.prepare(
              `UPDATE execution_authority SET root_epoch = ?, authority_instance_id = ?,
          owner_generation = ?, writer_generation = ?, updated_at = ? WHERE id = 1`,
            ).run(rootEpoch, next.authorityInstanceId, ownerGeneration, writerGeneration, now);
          else
            db.prepare(`INSERT INTO execution_authority VALUES (1, ?, ?, ?, ?, ?, ?, ?)`).run(
              next.rootId,
              rootEpoch,
              next.authorityInstanceId,
              ownerGeneration,
              writerGeneration,
              now,
              now,
            );
          db.prepare(`INSERT INTO execution_epochs VALUES (?, ?, ?, ?, ?, ?)`).run(
            rootEpoch,
            next.rootId,
            next.authorityInstanceId,
            ownerGeneration,
            writerGeneration,
            now,
          );
          // A prepared launch cannot have reached IPC: dispatch is committed
          // first. Retire that old intent atomically with the new authority.
          db.prepare(
            `UPDATE execution_claims SET state = 'retired', desired_state = 'retire', updated_at = ?
            WHERE execution_generation_id IN (SELECT execution_generation_id FROM execution_operations
              WHERE kind = 'launch' AND state = 'prepared')`,
          ).run(now);
          db.prepare(
            `UPDATE execution_operations SET state = 'rejected', updated_at = ?
            WHERE state = 'prepared' AND execution_generation_id IN
              (SELECT execution_generation_id FROM execution_claims WHERE state = 'retired')`,
          ).run(now);
          // A prepared re-adoption was never sent; an interrupted dispatch may
          // have rotated the executor lease and must be reconciled, not retried.
          db.prepare(
            `UPDATE execution_operations SET state = CASE WHEN state = 'prepared'
            THEN 'rejected' ELSE 'ambiguous' END, updated_at = ? WHERE kind = 're-adopt'
            AND state IN ('prepared', 'dispatching', 'acknowledged')`,
          ).run(now);
          // A new authority has no live supervisor-child identity for prior
          // running or exited claims. They stay blocked pending reconciliation.
          db.prepare(
            `UPDATE execution_claims SET state = 'reconciling', updated_at = ?
            WHERE state IN ('running', 'exit_observed')`,
          ).run(now);
          quarantineConflictingInventory(db);
          if (version === 3) migrateRejectedInventoryConstraints(db, next.rootId);
          if (version === 3) readAndValidateSchema(db);
          options.assertActive?.();
          options.fault?.("before-takeover-commit");
          options.assertActive?.();
          return next;
        })
        .immediate();
      options.fault?.("after-takeover-commit");
      return new ExecutionCustodyJournal(db, Object.freeze(authority), options);
    } catch (error) {
      db.close();
      throw error;
    }
  }
}

function createSchema(db: Database.Database): void {
  for (const [, , sql] of schema) db.exec(sql);
  migrateV1Schema(db);
  migrateV2Schema(db);
  migrateV3Schema(db);
  migrateV4Schema(db);
  migrateV5Schema(db);
}

function migrateV1Schema(db: Database.Database): void {
  // V1 completed retirements were written only after a confirmed retirement
  // proof. Preserve that provenance only while migrating the actual V1 schema.
  db.prepare(`UPDATE execution_operations SET outcome = ? WHERE kind = 'retire'
    AND state = 'completed' AND outcome IS NULL AND execution_generation_id IN
      (SELECT execution_generation_id FROM execution_claims
       WHERE state = 'retired' AND desired_state = 'retire' AND executor_instance_id IS NULL)`).run(
    RETIREMENT_OUTCOME,
  );
  db.exec(
    "ALTER TABLE execution_claims ADD COLUMN root_epoch INTEGER REFERENCES execution_epochs(root_epoch)",
  );
  db.exec("ALTER TABLE execution_claims ADD COLUMN job_name TEXT");
  db.exec(
    "ALTER TABLE execution_operations ADD COLUMN root_epoch INTEGER REFERENCES execution_epochs(root_epoch)",
  );
  db.exec(
    "ALTER TABLE execution_operations ADD COLUMN operation_seq INTEGER CHECK (operation_seq > 0)",
  );
  for (const [, , sql] of additions) db.exec(sql);
  db.exec("INSERT INTO execution_sequence VALUES (1, 0)");
  db.pragma("user_version = 2");
}

function migrateV2Schema(db: Database.Database): void {
  for (const [, , sql] of contradictionAdditions) db.exec(sql);
  db.prepare(`UPDATE execution_operations SET outcome = ? WHERE kind = 'launch' AND state = 'rejected'
    AND operation_seq IS NULL AND execution_generation_id IN
      (SELECT execution_generation_id FROM execution_claims WHERE executor_instance_id IS NULL)
    AND EXISTS (SELECT 1 FROM executor_instances)`).run(LEGACY_UNVERIFIED_PREDISPATCH);
  db.pragma("user_version = 3");
}

function migrateV3Schema(db: Database.Database): void {
  for (const [, , sql] of rejectedConstraintAdditions) db.exec(sql);
  db.pragma("user_version = 4");
}

function migrateV4Schema(db: Database.Database): void {
  db.exec("ALTER TABLE executor_instances ADD COLUMN pipe_endpoint TEXT");
  db.exec(
    "ALTER TABLE executor_instances ADD COLUMN control_key TEXT CHECK (control_key IS NULL OR (length(control_key) = 64 AND control_key NOT GLOB '*[^0-9a-f]*'))",
  );
  db.exec(
    "ALTER TABLE executor_instances ADD COLUMN highest_minted_controller_incarnation INTEGER NOT NULL DEFAULT 0 CHECK (highest_minted_controller_incarnation >= 0)",
  );
  db.exec("ALTER TABLE executor_instances ADD COLUMN process_creation_time TEXT");
  db.exec("ALTER TABLE execution_operations ADD COLUMN lease_id TEXT");
  db.exec(
    "ALTER TABLE execution_operations ADD COLUMN controller_incarnation INTEGER CHECK (controller_incarnation IS NULL OR controller_incarnation > 0)",
  );
  db.exec(`UPDATE execution_operations SET lease_id = (SELECT lease_id FROM execution_claims c
    WHERE c.execution_generation_id = execution_operations.execution_generation_id) WHERE kind = 'launch'`);
  for (const [, , sql] of provisioningAdditions) db.exec(sql);
  db.pragma("user_version = 5");
}

function migrateV5Schema(db: Database.Database): void {
  // V5 -> V6: WSL claim identity sits beside the Windows job shape. Existing
  // authenticated Windows claims are labeled from their executor evidence;
  // every other V5 claim remains unclassified until the host's recovery pass
  // resolves its thread location (never guessed here).
  db.exec(
    "ALTER TABLE execution_claims ADD COLUMN executor_kind TEXT CHECK (executor_kind IS NULL OR executor_kind IN ('windows-execd','wslexec-v2'))",
  );
  db.exec("ALTER TABLE execution_claims ADD COLUMN wsl_distro TEXT");
  db.exec("ALTER TABLE execution_claims ADD COLUMN wsl_pid INTEGER");
  db.exec("ALTER TABLE execution_claims ADD COLUMN wsl_process_start TEXT");
  db.exec("ALTER TABLE execution_claims ADD COLUMN wsl_daemon_instance_id TEXT");
  for (const [, , sql] of wslRecoveryAdditions) db.exec(sql);
  db.prepare(
    "UPDATE execution_claims SET executor_kind = 'windows-execd' WHERE executor_instance_id IS NOT NULL",
  ).run();
  db.pragma(`user_version = ${EXECUTION_CUSTODY_SCHEMA_VERSION}`);
}

function migrateRejectedInventoryConstraints(db: Database.Database, rootId: string): void {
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

function hasExactRetirementEvidenceRow(db: Database.Database, operationId: string): boolean {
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

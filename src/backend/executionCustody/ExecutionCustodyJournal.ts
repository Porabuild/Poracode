import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type {
  CommitName,
  ExecutionAuthority,
  ExecutionClaim,
  ExecutionCustodyChangedScopes,
  ExecutionCustodyOpenOptions,
  ExecutionOperation,
  ExecutorBinding,
  ExecutorInstanceEvidence,
  ExecutorInventoryEvidence,
  ExecutorOperationIdentity,
  InventoryReconciliation,
  RetirementProof,
  WslInventoryEvidenceItem,
  WslInventoryReconciliation,
} from "./journalTypes";
import { controlledLaunchDigest, epoch, uuid } from "./journalValidation";

/** A single authority-fenced read of launch, claim, and retirement evidence. */
export type LaunchEvidence = Pick<
  ExecutionOperation,
  "kind" | "state" | "scopeKey" | "scopeKind" | "executionGenerationId" | "operationSeq"
> & {
  executorInstanceId: string | null;
  sequenceWitnessed: boolean;
  claimScopeKey: string | null;
  claimScopeKind: ExecutionClaim["scopeKind"] | null;
  claimState: ExecutionClaim["state"] | null;
  desiredState: ExecutionClaim["desiredState"] | null;
  leaseId: string | null;
  quarantined: boolean;
  outcome: "retired" | "not-admitted" | "not-attempted" | null;
};

export type {
  ClaimState,
  OperationState,
  FaultPoint,
  ExecutionAuthority,
  ExecutionClaim,
  ExecutionOperation,
  JournalEntry,
  RetirementProof,
  ExecutorInventoryEvidence,
  ExecutorInstanceEvidence,
  ExecutorBinding,
  InventoryReconciliation,
  WslRecoveryClaim,
  WslInventoryEvidenceItem,
  WslInventoryReconciliation,
  ExecutionCustodyChangedScopes,
  ExecutionCustodyOpenOptions,
} from "./journalTypes";
export { controlledLaunchDigest, retirementOperationId } from "./journalValidation";

export interface ControlledLaunchInput<T extends { threadId: string }> {
  operationId: string;
  launch: T;
  executorKind?: "wslexec-v2";
  wslDistro?: string;
}
export interface DispatchReceipt {
  operationSeq: number;
  executionGenerationId: string;
  scopeKey: string;
  leaseId: string;
}

export type ExecutionChange = { operationId: string } & (
  | {
      action:
        | "markOwnerLost"
        | "completeLaunch"
        | "markLaunchAmbiguous"
        | "dispatchRetirement"
        | "markRetirementAmbiguous";
    }
  | { action: "observeScopeExit"; scopeKey: string }
  | {
      action: "recordExecutionIdentity";
      executorInstanceId: string;
      leaseId: string;
      pid: number;
      creationTicks: string;
      jobName: string;
    }
  | { action: "completeRetirement"; proof: RetirementProof }
  | {
      action: "recordSupervisorNotAttempted" | "recordExecutorNotAdmitted";
      evidence: ExecutorOperationIdentity & { launchEffectsFenced: true };
    }
  | { action: "completeExecutorRetirement"; evidence: ExecutorOperationIdentity & RetirementProof }
  | {
      action: "recordExecutorOutcomeContradiction";
      identity: ExecutorOperationIdentity;
      reported: "started" | "retired" | "not-admitted" | "not-attempted";
      evidence: unknown;
    }
);
const transitionNames = {
  markOwnerLost: "scope-exit",
  observeScopeExit: "scope-exit",
  completeLaunch: "launch-complete",
  markLaunchAmbiguous: "launch-ambiguous",
  recordExecutionIdentity: "execution-identity",
  dispatchRetirement: "retire-dispatch",
  markRetirementAmbiguous: "retire-ambiguous",
  completeRetirement: "retire-complete",
  recordSupervisorNotAttempted: "retire-complete",
  recordExecutorNotAdmitted: "retire-complete",
  completeExecutorRetirement: "retire-complete",
  recordExecutorOutcomeContradiction: "contradiction",
} as const satisfies Record<ExecutionChange["action"], CommitName>;

type WslRecoveryChange =
  | { action: "classifyWsl"; executionGenerationId: string; distro: string }
  | { action: "fenceWslDistro"; distro: string }
  | { action: "fenceWslClaim"; executionGenerationId: string };

interface CustodyBootstrapWriter {
  readonly isReady: boolean;
  executeOp<T>(
    op: string,
    params: Record<string, unknown>,
    onLostReply?: (cause: unknown) => Error,
  ): Promise<T>;
}

interface CustodyProjection {
  global: boolean;
  quarantined: string[];
  active: Array<
    Pick<ExecutionClaim, "scopeKey" | "state" | "executionGenerationId"> & { operationId: string }
  >;
}

// One managed owner per journal. A successful takeover invalidates earlier
// synchronous views, including when two owners overlap during a restart.
const owners = new Map<string, string>();

export class ExecutionCustodyJournal {
  protected closed = false;
  protected currentExecutorInstanceId: string | undefined;
  protected currentExecutorOpenedEpoch: number | undefined;
  protected currentExecutorOpenedIncarnation: number | undefined;
  protected currentExecutorInventoryRequired = false;
  protected readonly recoveryScopes = new Set<string>();
  private readonly commitListeners = new Set<(scopes: ExecutionCustodyChangedScopes) => void>();
  private readonly activeByScope = new Map<string, CustodyProjection["active"][number]>();
  private readonly activeByOperation = new Map<string, string>();
  private quarantined = new Set<string>();
  private globalBlock = false;
  private projectionValid = false;

  protected constructor(
    private currentAuthority: ExecutionAuthority,
    protected readonly options: ExecutionCustodyOpenOptions,
    private readonly managedWriter?: CustodyBootstrapWriter,
    private readonly managedPath?: string,
  ) {}

  /** The writer emits this view in the same transaction as each change. */
  private installProjection(projection: CustodyProjection): void {
    this.projectionValid = false;
    if (
      typeof projection?.global !== "boolean" ||
      !Array.isArray(projection.quarantined) ||
      !Array.isArray(projection.active)
    )
      throw new Error("Invalid execution custody projection");
    this.globalBlock = projection.global;
    this.quarantined = new Set(projection.quarantined);
    this.activeByScope.clear();
    this.activeByOperation.clear();
    for (const row of projection.active) {
      if (
        !row.scopeKey ||
        !row.operationId ||
        this.activeByScope.has(row.scopeKey) ||
        this.activeByOperation.has(row.operationId)
      )
        throw new Error("Inconsistent execution custody projection");
      this.activeByScope.set(row.scopeKey, row);
      this.activeByOperation.set(row.operationId, row.scopeKey);
    }
    this.projectionValid = true;
  }

  get authority(): ExecutionAuthority {
    return this.currentAuthority;
  }

  /** Rust owns schema upgrades, authority takeover and all durable state changes.
   * The supervisor only retains active scope identities and quarantine state. */
  static async openManaged(
    options: ExecutionCustodyOpenOptions,
    writer: CustodyBootstrapWriter,
  ): Promise<ExecutionCustodyJournal> {
    if (!writer.isReady) throw new Error("Execution custody requires the managed database writer");
    options.assertActive?.();
    options.fault?.("before-takeover-commit");
    const path = resolve(options.path);
    const authority = await writer.executeOp<ExecutionAuthority>("execution_custody_open", {
      path,
      ownerGeneration: options.ownerGeneration,
      writerGeneration: options.writerGeneration,
    });
    owners.set(path, authority.authorityInstanceId);
    options.fault?.("after-takeover-commit");
    options.assertActive?.();
    if (
      !writer.isReady ||
      authority.ownerGeneration !== uuid(options.ownerGeneration) ||
      authority.writerGeneration !== uuid(options.writerGeneration)
    ) {
      throw new Error("Execution custody owner changed during takeover");
    }
    const journal = new ExecutionCustodyJournal(Object.freeze(authority), options, writer, path);
    try {
      const projection = await writer.executeOp<CustodyProjection>("execution_custody_read", {
        path,
        authority,
        query: "projection",
      });
      journal.installProjection(projection);
      journal.assertCurrent();
      for (const scope of journal.activeByScope.keys()) journal.recoveryScopes.add(scope);
      return journal;
    } catch (error) {
      journal.close();
      throw error;
    }
  }

  close(): void {
    if (this.closed) return;
    if (this.managedPath && owners.get(this.managedPath) === this.authority.authorityInstanceId)
      owners.delete(this.managedPath);
    this.closed = true;
    this.commitListeners.clear();
  }

  onCommitted(listener: (scopes: ExecutionCustodyChangedScopes) => void): () => void {
    if (this.closed) throw new Error("Execution custody journal is closed");
    this.commitListeners.add(listener);
    return () => {
      this.commitListeners.delete(listener);
    };
  }

  protected assertCurrent(authority: ExecutionAuthority = this.authority): void {
    if (this.closed) throw new Error("Execution custody journal is closed");
    this.options.assertActive?.();
    if (
      !this.managedPath ||
      !this.managedWriter?.isReady ||
      !this.projectionValid ||
      owners.get(this.managedPath) !== authority.authorityInstanceId ||
      this.authority !== authority
    )
      throw new Error("Execution custody authority has been superseded");
  }

  protected publishCommitted(scopes: ExecutionCustodyChangedScopes): void {
    for (const listener of this.commitListeners) {
      try {
        listener(scopes);
      } catch (error) {
        console.error("[execution-custody] post-commit listener failed:", error);
      }
    }
  }

  protected adoptExecutorEpoch(next: ExecutionAuthority): void {
    this.currentAuthority = next;
    this.currentExecutorOpenedEpoch = undefined;
    this.currentExecutorOpenedIncarnation = undefined;
    this.currentExecutorInventoryRequired = true;
  }

  /** Persist the binding and mint the controller number in one transaction
   * before an executor can observe either value. */
  async provisionExecutor(input: {
    executorInstanceId: string;
    pipeEndpoint: string;
    controlKey: string;
  }): Promise<number> {
    return this.executorWrite("provision", input);
  }

  async advanceExecutorEpoch(highestAcceptedEpoch: number): Promise<ExecutionAuthority> {
    const authority = this.authority;
    const rootEpoch = await this.executorWrite("reserveEpoch", {
      highestAcceptedEpoch: epoch(highestAcceptedEpoch),
    });
    return Object.freeze({ ...authority, rootEpoch });
  }

  private async executorWrite(
    action: "provision" | "reserveEpoch",
    params: Record<string, unknown>,
  ): Promise<number> {
    const authority = this.authority;
    this.assertCurrent(authority);
    if (!this.managedWriter?.isReady || !this.managedPath)
      throw new Error("Executor provisioning requires the managed database writer");
    const name = action === "provision" ? "controller-incarnation" : "epoch-reserve";
    this.options.fault?.(`before-${name}-commit`);
    const result = await this.commitProjection<number>({
      ...params,
      path: this.managedPath,
      authority,
      action,
    });
    if (!Number.isSafeInteger(result) || result <= 0)
      throw new Error("Invalid executor provisioning receipt");
    const next =
      action === "reserveEpoch" ? Object.freeze({ ...authority, rootEpoch: result }) : authority;
    this.assertCurrent(authority);
    if (next !== authority) this.adoptExecutorEpoch(next);
    this.publishCommitted([]);
    this.options.fault?.(`after-${name}-commit`);
    return result;
  }

  /** Latest authenticated v3 instance is the only candidate for live reattachment. */
  async getRecoveryExecutorBinding(): Promise<ExecutorBinding | undefined> {
    return this.managedRead<ExecutorBinding>("recoveryExecutorBinding");
  }

  async readRecoveryClaim(executionGenerationId: string) {
    return this.managedRead<
      Pick<
        ExecutionClaim,
        | "state"
        | "desiredState"
        | "executorInstanceId"
        | "scopeKey"
        | "pid"
        | "creationTicks"
        | "jobName"
        | "leaseId"
        | "launchDigest"
      > & { ambiguous: Pick<ExecutionOperation, "operationId" | "operationSeq" | "leaseId"> | null }
    >("recoveryClaim", {
      executionGenerationId: uuid(executionGenerationId),
    });
  }

  private async managedRead<T>(
    query:
      | "operation"
      | "claim"
      | "scopeClaim"
      | "executorWitness"
      | "launchEvidence"
      | "recoveryBlockedScopes"
      | "recoveryExecutorBinding"
      | "recoveryClaim"
      | "wslRecovery",
    params: Record<string, unknown> = {},
  ): Promise<T | undefined> {
    const authority = this.authority;
    this.assertCurrent(authority);
    const writer = this.managedWriter;
    if (!writer?.isReady || !this.managedPath)
      throw new Error("Execution custody recovery reads require the managed database writer");
    const result = await writer.executeOp<T | null>("execution_custody_read", {
      path: this.managedPath,
      authority,
      query,
      ...params,
    });
    this.assertCurrent(authority);
    return result ?? undefined;
  }

  async registerExecutor(input: ExecutorInstanceEvidence): Promise<void> {
    const receipt = await this.managedWrite<{ contradiction?: string }>("executor-instance", {
      ...input,
      action: "recordExecutorInstance",
      currentExecutorInstanceId: this.currentExecutorInstanceId,
    });
    if (input.highestAdmittedOperationSeq > 0) this.currentExecutorInventoryRequired = true;
    this.publishCommitted(receipt.contradiction ? null : []);
    this.options.fault?.("after-executor-instance-commit");
    if (receipt.contradiction) throw new Error(receipt.contradiction);
    this.currentExecutorInstanceId = uuid(input.executorInstanceId);
  }

  async reportBarrierConflict(
    executorInstanceId: string,
    evidence: BarrierEvidence,
  ): Promise<void> {
    await this.managedWrite("contradiction", {
      action: "recordExecutorBarrierIdentityContradiction",
      executorInstanceId,
      evidence,
      currentExecutorInstanceId: this.currentExecutorInstanceId,
    });
    this.publishCommitted(null);
    this.options.fault?.("after-contradiction-commit");
  }

  async openExecutorEpoch(input: EpochAcknowledgement): Promise<void> {
    await this.managedWrite("executor-instance", {
      ...input,
      action: "confirmExecutorEpochOpened",
      currentExecutorInstanceId: this.currentExecutorInstanceId,
      currentExecutorInventoryRequired: this.currentExecutorInventoryRequired,
    });
    this.publishCommitted([]);
    this.options.fault?.("after-executor-instance-commit");
    if (uuid(input.executorInstanceId) !== this.currentExecutorInstanceId)
      throw new Error("Executor instance changed while opening epoch");
    this.currentExecutorOpenedEpoch = input.rootEpoch;
    this.currentExecutorOpenedIncarnation = input.controllerIncarnation;
  }

  async readExecutorWitness() {
    return this.managedRead<{ executorStoreId: string; highestAdmittedOperationSeq: number }>(
      "executorWitness",
    );
  }

  /** Clear the binding only after the caller has fenced or lost the prior child. */
  forgetExecutorInstance(executorInstanceId: string): void {
    this.assertCurrent();
    if (uuid(executorInstanceId) !== this.currentExecutorInstanceId)
      throw new Error("Executor instance is not bound to this authority");
    this.currentExecutorInstanceId = undefined;
    this.currentExecutorOpenedEpoch = undefined;
    this.currentExecutorOpenedIncarnation = undefined;
    this.currentExecutorInventoryRequired = false;
  }

  /**
   * Reconcile a complete inventory returned by epoch-offer while admission is closed.
   * Authentication, completeness, and the closed barrier are the caller's responsibility.
   */
  async reconcileExecutorInventory(
    input: ExecutorInventoryEvidence,
  ): Promise<InventoryReconciliation> {
    this.currentExecutorInventoryRequired = true;
    const receipt = await this.managedWrite<
      ({ result: InventoryReconciliation } | { contradiction: string }) & {
        changed: ExecutionCustodyChangedScopes;
      }
    >("inventory", {
      ...input,
      action: "reconcileInventory",
      currentExecutorInstanceId: this.currentExecutorInstanceId,
    });
    this.publishCommitted(receipt.changed);
    this.options.fault?.("after-inventory-commit");
    if ("contradiction" in receipt) throw new Error(receipt.contradiction);
    if (uuid(input.executorInstanceId) !== this.currentExecutorInstanceId)
      throw new Error("Executor instance changed during reconciliation");
    this.currentExecutorInventoryRequired = false;
    return receipt.result;
  }

  readOperation(operationId: string) {
    return this.managedRead<ExecutionOperation>("operation", { operationId: uuid(operationId) });
  }

  readClaim(executionGenerationId: string) {
    return this.managedRead<ExecutionClaim>("claim", {
      executionGenerationId: uuid(executionGenerationId),
    });
  }

  readScopeClaim(scopeKey: string) {
    return this.managedRead<ExecutionClaim>("scopeClaim", { scopeKey });
  }

  hasScopeClaim(scopeKey: string): boolean {
    this.assertCurrent();
    return this.activeByScope.has(scopeKey);
  }

  hasActiveLaunch(operationId: string): boolean {
    this.assertCurrent();
    return this.activeByOperation.has(uuid(operationId));
  }

  isScopeBlocked(threadId: string): boolean {
    this.assertCurrent();
    return this.activeByScope.has(threadId) || this.globalBlock || this.quarantined.has(threadId);
  }

  /** One authority-fenced snapshot for startup and reset. Global admission
   * blocks without a thread identity must not mark unrelated threads as failed. */
  async recoveryBlockedThreadIds(): Promise<string[]> {
    const blocked = await this.managedRead<string[]>("recoveryBlockedScopes", {
      recoveryScopes: [...this.recoveryScopes],
    });
    if (!blocked) throw new Error("Missing execution recovery snapshot");
    return blocked;
  }

  /** Scope recovery excludes global launch blocks that identify no affected thread. */
  isScopeRecoveryBlocked(threadId: string): boolean {
    this.assertCurrent();
    const claim = this.activeByScope.get(threadId);
    if (!claim) this.recoveryScopes.delete(threadId);
    return (
      (claim !== undefined &&
        (this.recoveryScopes.has(threadId) ||
          claim.state === "reconciling" ||
          claim.state === "unresolved")) ||
      this.quarantined.has(threadId)
    );
  }

  isGloballyBlocked(): boolean {
    this.assertCurrent();
    return this.globalBlock;
  }

  async getLaunchEvidence(operationId: string): Promise<LaunchEvidence | undefined> {
    return this.managedRead<LaunchEvidence>("launchEvidence", { operationId: uuid(operationId) });
  }

  /** One durable receipt owns the scope, lease and dispatch sequence.
   * The writer receives only a digest of the caller's command and environment. */
  async admitControlledLaunch<T extends { threadId: string }>(
    input: ControlledLaunchInput<T>,
    executorInstanceId?: string,
  ): Promise<DispatchReceipt> {
    const authority = this.authority;
    this.assertCurrent(authority);
    if (!this.managedWriter?.isReady || !this.managedPath)
      throw new Error("Controlled admission requires the managed database writer");
    if (executorInstanceId !== undefined) {
      if (
        this.currentExecutorInstanceId !== uuid(executorInstanceId) ||
        this.currentExecutorOpenedEpoch !== authority.rootEpoch
      )
        throw new Error("Executor has not accepted the current authority");
      if (this.currentExecutorInventoryRequired)
        throw new Error("Executor inventory must be reconciled before admission");
    }
    const operationId = uuid(input.operationId);
    const scopeKey = input.launch.threadId;
    const requestDigest = controlledLaunchDigest(input.launch);
    this.options.fault?.("before-launch-dispatch-commit");
    const receipt = await this.commitProjection<DispatchReceipt>({
      path: this.managedPath,
      authority,
      action: "admitLaunch",
      operationId,
      scopeKey,
      requestDigest,
      executorKind: input.executorKind,
      wslDistro: input.wslDistro,
      executorInstanceId,
      openedIncarnation: this.currentExecutorOpenedIncarnation,
    });
    this.assertCurrent(authority);
    if (
      receipt.executionGenerationId !== operationId ||
      receipt.scopeKey !== scopeKey ||
      !Number.isSafeInteger(receipt.operationSeq) ||
      receipt.operationSeq < 1 ||
      !receipt.leaseId
    )
      throw new Error("Invalid controlled admission receipt");
    this.recoveryScopes.delete(scopeKey);
    this.publishCommitted([scopeKey]);
    this.options.fault?.("after-launch-dispatch-commit");
    return receipt;
  }

  private async writeAdoption(name: CommitName, change: Record<string, unknown>) {
    const receipt = await this.managedWrite<{
      scopeKey: string;
      operationSeq?: number;
      running?: boolean;
    }>(name, {
      ...change,
      currentExecutorInstanceId: this.currentExecutorInstanceId,
      currentExecutorOpenedEpoch: this.currentExecutorOpenedEpoch,
      currentExecutorOpenedIncarnation: this.currentExecutorOpenedIncarnation,
      currentExecutorInventoryRequired: this.currentExecutorInventoryRequired,
    });
    if (receipt.running) this.recoveryScopes.delete(receipt.scopeKey);
    this.publishCommitted([receipt.scopeKey]);
    this.options.fault?.(`after-${name}-commit`);
    return receipt;
  }

  async prepareExecutorAdoption(input: {
    operationId: string;
    executionGenerationId: string;
    scopeKey: string;
    launchDigest: string;
    executorInstanceId: string;
    executorStoreId: string;
    leaseId: string;
    controllerIncarnation: number;
    request: object;
  }): Promise<void> {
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
    const { request: _request, ...identity } = input;
    await this.writeAdoption("readopt-prepare", {
      ...identity,
      operationId,
      action: "prepareReAdoption",
      digest,
    });
  }

  async dispatchExecutorAdoption(operationId: string): Promise<number> {
    const receipt = await this.writeAdoption("readopt-dispatch", {
      action: "markReAdoptionDispatching",
      operationId,
    });
    if (receipt.operationSeq === undefined) throw new Error("Re-adoption sequence is unavailable.");
    return receipt.operationSeq;
  }

  async completeExecutorAdoption(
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
  ): Promise<void> {
    await this.writeAdoption("readopt-complete", {
      action: "completeReAdoption",
      operationId,
      evidence,
    });
  }

  async markExecutorAdoptionAmbiguous(operationId: string): Promise<void> {
    await this.writeAdoption("readopt-ambiguous", {
      action: "markReAdoptionAmbiguous",
      operationId,
    });
  }

  async resolveExecutorAdoption(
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
  ): Promise<void> {
    await this.writeAdoption("readopt-complete", {
      action: "resolveAmbiguousReAdoption",
      operationId,
      evidence,
    });
  }

  transition(change: ExecutionChange): Promise<void> | void {
    // Fence synchronously on owner loss. Keep the fence if SQLite is busy or the
    // receipt is lost. A failed operation must still be eligible for a retry.
    if (change.action === "markOwnerLost") {
      this.assertCurrent();
      const scope = this.activeByOperation.get(uuid(change.operationId));
      if (scope) this.recoveryScopes.add(scope);
    }
    const name = transitionNames[change.action];
    return this.managedWrite<{ scopeKey: string; wasReconciling?: boolean; changed?: boolean }>(
      name,
      {
        ...change,
        currentExecutorInstanceId: this.currentExecutorInstanceId,
        currentExecutorOpenedEpoch: this.currentExecutorOpenedEpoch,
        currentExecutorOpenedIncarnation: this.currentExecutorOpenedIncarnation,
      },
    ).then((receipt) => {
      if (receipt.wasReconciling) this.recoveryScopes.add(receipt.scopeKey);
      if (receipt.changed !== false) this.publishCommitted([receipt.scopeKey]);
      this.options.fault?.(`after-${name}-commit`);
    });
  }

  async wslRecoverySnapshot() {
    const snapshot = await this.managedRead<{
      claims: Pick<ExecutionClaim, "executionGenerationId" | "scopeKey" | "wslDistro">[];
      distros: string[];
    }>("wslRecovery");
    if (!snapshot) throw new Error("Missing WSL recovery snapshot");
    return snapshot;
  }

  private async commitProjection<T>(params: Record<string, unknown>): Promise<T> {
    const writer = this.managedWriter;
    const authority = this.authority;
    if (!writer?.isReady || !this.managedPath)
      throw new Error("Execution custody writer is unavailable");
    // Ordinary refusals roll back in Rust. On transport loss, fail closed:
    // the daemon may already have committed. Never replay a dispatch.
    const result = await writer.executeOp<{ receipt: T; projection: CustodyProjection }>(
      "execution_custody_commit",
      params,
      (cause) => {
        if (this.authority === authority) this.projectionValid = false;
        return new Error("Lost execution custody commit receipt", { cause });
      },
    );
    this.assertCurrent(authority);
    this.installProjection(result.projection);
    return result.receipt;
  }

  private async managedWrite<T>(name: CommitName, params: Record<string, unknown>): Promise<T> {
    const authority = this.authority;
    this.assertCurrent(authority);
    if (!this.managedWriter?.isReady || !this.managedPath)
      throw new Error("Execution custody requires the managed database writer");
    this.options.fault?.(`before-${name}-commit`);
    const receipt = await this.commitProjection<T>({
      ...params,
      authority,
      path: this.managedPath,
    });
    this.assertCurrent(authority);
    return receipt;
  }

  async updateWslRecovery(change: WslRecoveryChange): Promise<void> {
    const scopes = await this.managedWrite<string[]>("claim", change);
    if (change.action !== "classifyWsl") for (const scope of scopes) this.recoveryScopes.add(scope);
    if (scopes.length) this.publishCommitted(scopes);
    this.options.fault?.("after-claim-commit");
  }

  async reconcileWslInventory(input: {
    rootId: string;
    distro: string;
    daemonInstanceId: string;
    items: readonly WslInventoryEvidenceItem[];
  }): Promise<WslInventoryReconciliation> {
    const receipt = await this.managedWrite<
      WslInventoryReconciliation & { changed: string[]; blocked: string[]; cleared: string[] }
    >("inventory", { ...input, action: "wslInventory" });
    for (const scope of receipt.cleared) this.recoveryScopes.delete(scope);
    for (const scope of receipt.blocked) this.recoveryScopes.add(scope);
    this.publishCommitted(receipt.changed);
    this.options.fault?.("after-inventory-commit");
    return { live: receipt.live, finals: receipt.finals };
  }

  private async wslAdoption(name: CommitName, change: Record<string, unknown>): Promise<string> {
    const receipt = await this.managedWrite<{
      operationId: string;
      scopeKey: string;
      blocked: boolean;
    }>(name, change);
    if (name === "readopt-complete" && !receipt.blocked)
      this.recoveryScopes.delete(receipt.scopeKey);
    this.publishCommitted([receipt.scopeKey]);
    this.options.fault?.(`after-${name}-commit`);
    return receipt.operationId;
  }

  prepareWslReAdoption(input: {
    executionGenerationId: string;
    distro: string;
    daemonInstanceId: string;
    highWater: number;
    streamGenerationId: string;
  }) {
    return this.wslAdoption("readopt-prepare", {
      ...input,
      action: "prepareWslReAdoption",
      operationId: randomUUID(),
    });
  }

  markWslReAdoptionDispatching(operationId: string) {
    return this.wslAdoption("readopt-dispatch", {
      action: "markWslReAdoptionDispatching",
      operationId,
    });
  }

  completeWslReAdoption(
    operationId: string,
    evidence: {
      daemonInstanceId: string;
      pid: number;
      processStart?: string;
      verdict: "preserved" | "replaced";
      streamGenerationId: string;
      highWater: number;
    },
  ) {
    return this.wslAdoption("readopt-complete", {
      action: "completeWslReAdoption",
      operationId,
      evidence,
    });
  }

  markWslReAdoptionAmbiguous(operationId: string) {
    return this.wslAdoption("readopt-ambiguous", {
      action: "markWslReAdoptionAmbiguous",
      operationId,
    });
  }

  rejectWslReAdoption(operationId: string) {
    return this.wslAdoption("readopt-fail", { action: "rejectWslReAdoption", operationId });
  }
}

type BarrierEvidence = {
  rootId: string;
  rootEpoch: number;
  authorityInstanceId: string;
  executorStoreId: string;
  highestAcceptedEpoch: number;
  highestAdmittedOperationSeq: number;
};
type EpochAcknowledgement = {
  rootId: string;
  rootEpoch: number;
  authorityInstanceId: string;
  executorInstanceId: string;
  controllerIncarnation?: number;
};

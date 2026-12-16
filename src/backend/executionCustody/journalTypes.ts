export type ClaimState =
  | "prepared"
  | "dispatching"
  | "running"
  | "exit_observed"
  | "retiring"
  | "retired"
  | "reconciling"
  | "unresolved";
export type OperationState =
  | "prepared"
  | "dispatching"
  | "acknowledged"
  | "ambiguous"
  | "completed"
  | "failed"
  | "rejected";
export type CommitName =
  | "takeover"
  | "claim"
  | "launch-dispatch"
  | "launch-ack"
  | "launch-complete"
  | "launch-reject"
  | "launch-ambiguous"
  | "readopt-prepare"
  | "readopt-dispatch"
  | "readopt-ack"
  | "readopt-complete"
  | "readopt-fail"
  | "readopt-ambiguous"
  | "retire-prepare"
  | "retire-dispatch"
  | "retire-ack"
  | "retire-complete"
  | "retire-ambiguous"
  | "executor-instance"
  | "executor-binding"
  | "controller-incarnation"
  | "execution-identity"
  | "inventory"
  | "contradiction"
  | "epoch-reserve"
  | "scope-exit";
export type FaultPoint = `before-${CommitName}-commit` | `after-${CommitName}-commit`;

export interface ExecutionAuthority {
  readonly rootId: string;
  readonly rootEpoch: number;
  readonly authorityInstanceId: string;
  readonly ownerGeneration: string;
  readonly writerGeneration: string;
}

export interface ExecutionClaim {
  executionGenerationId: string;
  rootId: string;
  scopeKind: "controlled-windows-terminal";
  scopeKey: string;
  launchDigest: string;
  rootEpoch: number | null;
  leaseId: string | null;
  executorInstanceId: string | null;
  pid: number | null;
  creationTicks: string | null;
  jobName: string | null;
  /** V6: which executor family owns this claim; NULL means legacy/unclassified. */
  executorKind: "windows-execd" | "wslexec-v2" | null;
  /** V6: WSL distro and daemon-reported process evidence (beside the job shape). */
  wslDistro: string | null;
  wslPid: number | null;
  wslProcessStart: string | null;
  wslDaemonInstanceId: string | null;
  /** Last re-adoption's daemon stream generation and durable high-water. */
  streamGenerationId: string | null;
  outputByteHighWater: number;
  state: ClaimState;
  desiredState: "run" | "retire";
}

export interface ExecutionOperation {
  operationId: string;
  executionGenerationId: string;
  scopeKind: "controlled-windows-terminal";
  scopeKey: string;
  kind: "launch" | "cancel" | "retire" | "re-adopt";
  requestDigest: string;
  rootEpoch: number | null;
  operationSeq: number | null;
  leaseId: string | null;
  controllerIncarnation: number | null;
  state: OperationState;
}

export interface JournalEntry {
  claim: ExecutionClaim;
  operation: ExecutionOperation;
  /** Only a prepared operation may be dispatched; consume this by committing dispatching first. */
  canDispatch: boolean;
}

export interface RetirementProof {
  executorConfirmed: true;
  kernelEmpty: true;
  resourcesJoined: true;
  /** Previously dispatched launch work cannot start after this proof. */
  launchEffectsFenced: true;
}

export interface ExecutorOperationIdentity {
  executorInstanceId: string;
  operationSeq: number;
  leaseId: string;
}

/** The caller authenticates the exact child and supplies a complete, closed-barrier snapshot. */
export interface ExecutorInventoryEvidence {
  rootId: string;
  rootEpoch: number;
  authorityInstanceId: string;
  executorInstanceId: string;
  executorStoreId: string;
  highestAcceptedEpoch: number;
  highestAdmittedOperationSeq: number;
  items: readonly {
    executionGenerationId: string;
    operationId: string;
    operationSeq: number;
    scopeKey: string;
    leaseId: string;
    state:
      | "starting"
      | "running"
      | "orphaned"
      | "exited"
      | "retiring"
      | "retired"
      | "unresolved"
      | "not-admitted";
    pid: number | null;
    creationTicks: string | null;
    jobName: string | null;
    proof: RetirementProof | null;
    /** v3 reports the remaining lease for live executions. Older inventories omit it. */
    remainingLeaseMs?: number | null;
    /** v4 final records: exit and terminal stream positions once the execution ends. */
    exitCode?: number | null;
    finalFromByte?: number | null;
    finalToByte?: number | null;
  }[];
}

export interface ExecutorInstanceEvidence {
  rootId: string;
  executorInstanceId: string;
  executorStoreId: string;
  highestAcceptedEpoch: number;
  highestAdmittedOperationSeq: number;
  pid: number;
  bootId: string;
  creationTicks?: string;
}

/** Credentials are returned only to the caller establishing the authenticated connection. */
export interface ExecutorBinding {
  executorInstanceId: string;
  rootId: string;
  pipeEndpoint: string;
  controlKey: string;
  highestMintedControllerIncarnation: number;
  executorStoreId: string | null;
  pid: number | null;
  bootId: string | null;
  creationTicks: string | null;
}

export interface InventoryReconciliation {
  noEffect: string[];
  retired: string[];
  unresolved: string[];
  unclaimed: string[];
}

/** One host-owned WSL claim offered to the W3b recovery pass. */
export interface WslRecoveryClaim {
  claim: ExecutionClaim;
  launchOperationId: string;
  operationSeq: number | null;
}

/** One authenticated daemon inventory item reduced to recovery evidence. */
export interface WslInventoryEvidenceItem {
  executionId: string;
  state: "running" | "exited" | "retired" | "unresolved";
  pid: number;
  streamGenerationId: string;
  retainedFrom: number;
  retainedTo: number;
  processStart?: string | undefined;
  exitCode?: number | undefined;
  signal?: number | string | undefined;
  retired?: boolean | undefined;
}

export interface WslInventoryReconciliation {
  live: WslRecoveryClaim[];
  finals: WslRecoveryClaim[];
}

/** Null means a global change; an empty array means no scope projection changed. */
export type ExecutionCustodyChangedScopes = readonly string[] | null;

export interface ExecutionCustodyOpenOptions {
  path: string;
  ownerGeneration: string;
  writerGeneration: string;
  /** Native schema preparation source version; 3 may have a pending legacy data conversion. */
  preparedFromVersion?: number;
  assertActive?: () => void;
  /** Synchronous test fault boundary; a throw before commit rolls the transaction back. */
  fault?: (point: FaultPoint) => void;
}

import { createHash, randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { resolveBetterSqliteNativeBindingOptions } from "@/host/db/nativeBinding";
import {
  createSchema,
  LEGACY_UNVERIFIED_PREDISPATCH,
  RETIREMENT_OUTCOME,
  migrateV1Schema,
  migrateV2Schema,
  migrateV3Schema,
  migrateV4Schema,
  migrateV5Schema,
  readAndValidateSchema,
} from "./schema";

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
type CommitName =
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

interface ExecutorOperationIdentity {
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
  assertActive?: () => void;
  /** Synchronous test fault boundary; a throw before commit rolls the transaction back. */
  fault?: (point: FaultPoint) => void;
}

const claimSelect = `SELECT execution_generation_id AS executionGenerationId, root_id AS rootId,
  scope_kind AS scopeKind, scope_key AS scopeKey, launch_digest AS launchDigest,
  root_epoch AS rootEpoch, lease_id AS leaseId, executor_instance_id AS executorInstanceId,
  os_pid AS pid, os_creation_time AS creationTicks, job_name AS jobName,
  executor_kind AS executorKind, wsl_distro AS wslDistro, wsl_pid AS wslPid,
  wsl_process_start AS wslProcessStart, wsl_daemon_instance_id AS wslDaemonInstanceId,
  stream_generation_id AS streamGenerationId, output_byte_high_water AS outputByteHighWater,
  state, desired_state AS desiredState FROM execution_claims`;
const operationSelect = `SELECT operation_id AS operationId, execution_generation_id AS executionGenerationId,
  scope_kind AS scopeKind, scope_key AS scopeKey, kind, request_digest AS requestDigest, root_epoch AS rootEpoch,
  operation_seq AS operationSeq, lease_id AS leaseId, controller_incarnation AS controllerIncarnation, state
  FROM execution_operations`;
const NOT_ADMITTED_OUTCOME = "executor-not-admitted-v1";
const INVENTORY_NOT_ADMITTED_OUTCOME = "executor-inventory-not-admitted-v1";
const NOT_ATTEMPTED_OUTCOME = "supervisor-not-attempted-v1";
const EXECUTOR_RETIREMENT_OUTCOME = "executor-retirement-proof-v1";
const INVENTORY_RETIREMENT_OUTCOME = "executor-inventory-retired-v1";
/** WSL retirement is proven only by the daemon inventory's retired record. */
const WSL_INVENTORY_RETIREMENT_OUTCOME = "wslexec-inventory-retired-v1";

/** Lease changes are valid only when a dispatched journal operation accounts for them. */
function leaseHistory(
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

function leaseAdvanced(
  histories: Map<string, string[]>,
  generation: string,
  previous: string,
  current: string,
): boolean {
  if (previous === current) return true;
  const history = histories.get(generation);
  if (!history) return false;
  const before = history.indexOf(previous);
  return before >= 0 && history.indexOf(current) > before;
}

function uuid(value: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value))
    throw new Error("Expected a UUID");
  return value.toLowerCase();
}

function epoch(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid executor epoch");
  return value;
}

function validProcessIdentity(pid: number, creationTicks: string, jobName: string): boolean {
  return (
    Number.isSafeInteger(pid) &&
    pid > 0 &&
    pid <= 0xffff_ffff &&
    typeof creationTicks === "string" &&
    /^[1-9][0-9]{0,19}$/u.test(creationTicks) &&
    typeof jobName === "string" &&
    jobName.length > 0 &&
    jobName.length <= 512 &&
    !jobName.includes("\0")
  );
}

function couldBeSameProcess(
  left: Pick<ExecutionClaim, "pid" | "creationTicks">,
  right: Pick<ExecutionClaim, "pid" | "creationTicks">,
): boolean {
  // Missing ticks leave a PID collision unresolved.
  return (
    left.pid !== null &&
    left.pid === right.pid &&
    (left.creationTicks === null ||
      right.creationTicks === null ||
      left.creationTicks === right.creationTicks)
  );
}

function expectedJobName(rootId: string, executionGenerationId: string): string {
  return `Local\\poracode-execd-${rootId}-${executionGenerationId}`;
}

/**
 * POSIX custody names the session-leader process group that owns the PTY
 * child: `pgid:<pid>` once the pid is bound, and `pgid:0:<generation>` for a
 * launch refused before any pid existed (see native/execd store). Windows
 * keeps the named-job form above. Both forms are accepted interchangeably so
 * a POSIX executor inventory reconciles cleanly alongside Windows evidence;
 * when a pid is known the pgid form must name exactly that process.
 */
function jobNameMatchesExpected(
  rootId: string,
  executionGenerationId: string,
  jobName: string | null,
  pid?: number | null,
): boolean {
  if (jobName === null) return false;
  if (jobName === expectedJobName(rootId, executionGenerationId)) return true;
  if (jobName === `pgid:0:${executionGenerationId.toLowerCase()}`) return true;
  if (!/^pgid:[1-9][0-9]*$/u.test(jobName)) return false;
  return pid === null || pid === undefined || jobName === `pgid:${pid}`;
}

/**
 * Executor provisioning endpoints: the Windows named pipe, or the bounded
 * POSIX Unix-socket path the supervisor generates beside the custody store
 * (mirrors the `execdProvisioningSchema` endpoint refine).
 */
function validExecutorEndpoint(endpoint: string, expectedWindowsEndpoint: string): boolean {
  if (endpoint === expectedWindowsEndpoint) return true;
  return (
    endpoint.startsWith("/") &&
    endpoint.endsWith(".sock") &&
    Buffer.byteLength(endpoint, "utf8") <= 100 &&
    !endpoint.includes("\0")
  );
}

function hasRetirementProof(proof: RetirementProof | null): boolean {
  return (
    proof?.executorConfirmed === true &&
    proof.kernelEmpty === true &&
    proof.resourcesJoined === true &&
    proof.launchEffectsFenced === true
  );
}

function canonicalJson(value: unknown, ancestors = new Set<object>()): string {
  if (value === null || typeof value === "string" || typeof value === "boolean")
    return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (typeof value !== "object") throw new Error("Launch must contain JSON values");
  if (ancestors.has(value)) throw new Error("Launch must not contain cycles");
  ancestors.add(value);
  try {
    if (Array.isArray(value))
      return `[${Array.from(value, (item) => (item === undefined ? "null" : canonicalJson(item, ancestors))).join(",")}]`;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null)
      throw new Error("Launch must contain plain JSON objects");
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object)
      .sort()
      .filter((key) => object[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key], ancestors)}`)
      .join(",")}}`;
  } finally {
    ancestors.delete(value);
  }
}

/** Hash the complete validated launch, including environment values, without persisting it. */
export function controlledLaunchDigest(launch: object): string {
  return createHash("sha256").update(canonicalJson(launch)).digest("hex");
}

/** Stable UUID for the retire operation belonging to one execution operation. */
export function retirementOperationId(executionOperationId: string): string {
  const bytes = createHash("sha256")
    .update(`execution-custody:v1:retire:${uuid(executionOperationId)}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export class ExecutionCustodyJournal {
  private closed = false;
  private currentExecutorInstanceId: string | undefined;
  private currentExecutorOpenedEpoch: number | undefined;
  private currentExecutorOpenedIncarnation: number | undefined;
  private currentExecutorInventoryRequired = false;
  private readonly recoveryScopes: Set<string>;
  private readonly commitListeners = new Set<(scopes: ExecutionCustodyChangedScopes) => void>();
  private activeChanges: { scopes: Set<string>; global: boolean } | undefined;

  private constructor(
    private readonly db: Database.Database,
    private currentAuthority: ExecutionAuthority,
    private readonly options: ExecutionCustodyOpenOptions,
  ) {
    this.recoveryScopes = new Set(
      (
        db
          .prepare("SELECT scope_key AS scopeKey FROM execution_claims WHERE state <> 'retired'")
          .all() as { scopeKey: string }[]
      ).map(({ scopeKey }) => scopeKey),
    );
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

  get authority(): ExecutionAuthority {
    return this.currentAuthority;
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
          ExecutionCustodyJournal.quarantineConflictingInventory(db);
          if (version === 3)
            ExecutionCustodyJournal.migrateRejectedInventoryConstraints(db, next.rootId);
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

  close(): void {
    if (this.closed) return;
    this.db.close();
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

  private assertCurrent(authority: ExecutionAuthority = this.authority): void {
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

  // All runtime journal writes use this boundary so publication cannot precede
  // a commit or be skipped when a post-commit fault interrupts the caller.
  private commit<T>(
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
    for (const listener of this.commitListeners) {
      try {
        listener(scopes);
      } catch (error) {
        console.error("[execution-custody] post-commit listener failed:", error);
      }
    }
    this.options.fault?.(`after-${name}-commit`);
    return result;
  }

  private recordContradiction(
    executorInstanceId: string,
    reason: string,
    evidence: unknown,
    scopes: readonly { scopeKey: string; executionGenerationId: string }[],
  ): number {
    let sanitizedEvidence = JSON.stringify(evidence) ?? "null";
    const keys = this.db
      .prepare(
        `SELECT control_key AS key FROM executor_instances WHERE control_key IS NOT NULL
      UNION SELECT control_key AS key FROM executor_provisions`,
      )
      .all() as { key: string }[];
    for (const { key } of keys) sanitizedEvidence = sanitizedEvidence.replaceAll(key, "[redacted]");
    this.db
      .prepare(
        `INSERT INTO executor_contradictions
        (executor_instance_id, root_epoch, global, reason, evidence, created_at)
        VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        executorInstanceId,
        this.authority.rootEpoch,
        scopes.length === 0 ? 1 : 0,
        reason,
        sanitizedEvidence,
        Date.now(),
      );
    const { id } = this.db.prepare("SELECT last_insert_rowid() AS id").get() as { id: number };
    const insert = this.db.prepare(`INSERT OR IGNORE INTO executor_contradiction_scopes
      (contradiction_id, scope_key, execution_generation_id) VALUES (?, ?, ?)`);
    for (const scope of scopes) insert.run(id, scope.scopeKey, scope.executionGenerationId);
    return id;
  }

  private isScopeQuarantined(
    scopeKey: string,
    excludedRejectedGeneration?: string,
    includeGlobal = true,
  ): boolean {
    return (
      this.db
        .prepare("SELECT 1 FROM executor_quarantined_scopes WHERE scope_key = ?")
        .get(scopeKey) !== undefined ||
      this.db
        .prepare(
          `SELECT 1 FROM executor_rejected_constraints WHERE scope_key = ?
          AND (? IS NULL OR execution_generation_id <> ?) LIMIT 1`,
        )
        .get(scopeKey, excludedRejectedGeneration ?? null, excludedRejectedGeneration ?? null) !==
        undefined ||
      this.db
        .prepare(
          `SELECT 1 FROM executor_contradictions c WHERE (? = 1 AND c.global = 1) OR EXISTS
        (SELECT 1 FROM executor_contradiction_scopes s WHERE s.contradiction_id = c.id AND s.scope_key = ?) LIMIT 1`,
        )
        .get(includeGlobal ? 1 : 0, scopeKey) !== undefined ||
      this.db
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

  private assertExecutorWitnessCoversClaims(witness: number): void {
    const maximum = this.db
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

  private static quarantineConflictingInventory(db: Database.Database): void {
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

  private static addRejectedInventoryConstraints(
    db: Database.Database,
    contradictionId: number,
    items: ExecutorInventoryEvidence["items"],
    claims: ExecutionClaim[],
  ): void {
    const insert = db.prepare(`INSERT OR IGNORE INTO executor_rejected_constraints
      (contradiction_id, scope_key, execution_generation_id) VALUES (?, ?, ?)`);
    for (const item of items) {
      if (
        item.state === "not-admitted" ||
        ExecutionCustodyJournal.hasPriorExecutorRetirement(db, item)
      )
        continue;
      insert.run(contradictionId, item.scopeKey, item.executionGenerationId);
      for (const claim of claims) {
        if (couldBeSameProcess(item, claim))
          insert.run(contradictionId, claim.scopeKey, item.executionGenerationId);
      }
    }
  }

  private static migrateRejectedInventoryConstraints(db: Database.Database, rootId: string): void {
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
            evidence.reasons.includes(
              "Executor inventory contradicts previously witnessed rows",
            )) &&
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
      ExecutionCustodyJournal.addRejectedInventoryConstraints(db, row.id, evidence.items, claims);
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

  private static hasPriorExecutorRetirement(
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
      (next) => {
        this.currentAuthority = next;
        this.currentExecutorOpenedEpoch = undefined;
        this.currentExecutorOpenedIncarnation = undefined;
        this.currentExecutorInventoryRequired = true;
      },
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

  /** Latest authenticated v3 instance is the only candidate for live reattachment. */
  getRecoveryExecutorBinding(): ExecutorBinding | undefined {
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

  getAmbiguousReAdoption(executionGenerationId: string): ExecutionOperation | undefined {
    this.assertCurrent();
    return this.db
      .prepare(
        `${operationSelect} WHERE execution_generation_id = ? AND kind = 're-adopt'
        AND state = 'ambiguous' ORDER BY operation_seq DESC LIMIT 1`,
      )
      .get(uuid(executionGenerationId)) as ExecutionOperation | undefined;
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

  /**
   * Reconcile a complete inventory returned by epoch-offer while admission is closed.
   * Authentication, completeness, and the closed barrier are the caller's responsibility.
   */
  reconcileInventory(input: ExecutorInventoryEvidence): InventoryReconciliation {
    const rootId = uuid(input.rootId);
    const authorityInstanceId = uuid(input.authorityInstanceId);
    const executorInstanceId = uuid(input.executorInstanceId);
    const executorStoreId = uuid(input.executorStoreId);
    const rootEpoch = epoch(input.rootEpoch);
    const highest = epoch(input.highestAcceptedEpoch);
    const witness = epoch(input.highestAdmittedOperationSeq);
    if (
      rootId !== this.authority.rootId ||
      rootEpoch !== this.authority.rootEpoch ||
      authorityInstanceId !== this.authority.authorityInstanceId ||
      executorInstanceId !== this.currentExecutorInstanceId ||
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
    const keys = this.db
      .prepare(
        `SELECT control_key AS key FROM executor_instances WHERE control_key IS NOT NULL
      UNION SELECT control_key AS key FROM executor_provisions`,
      )
      .all() as { key: string }[];
    if (keys.some(({ key }) => inventoryText.includes(key)))
      throw new Error("Invalid executor inventory evidence");
    this.currentExecutorInventoryRequired = true;
    const reconciliation = this.commit(
      "inventory",
      (): InventoryReconciliation | { contradiction: string } => {
        const instance = this.db
          .prepare(
            `SELECT highest_accepted_epoch AS highest, executor_store_id AS storeId FROM executor_instances
        WHERE executor_instance_id = ?`,
          )
          .get(executorInstanceId) as { highest: number; storeId: string } | undefined;
        // The store identity is part of authenticating the snapshot against ready.
        if (!instance || instance.storeId !== executorStoreId)
          throw new Error("Executor store witness is missing or rolled back");
        const maximum = this.db
          .prepare("SELECT MAX(highest_accepted_epoch) AS value FROM executor_instances")
          .get() as { value: number | null };
        const observed = this.getExecutorWitness();
        const snapshots = (
          this.db.prepare("SELECT evidence FROM executor_inventory ORDER BY id").all() as {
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
          this.db.prepare("SELECT evidence FROM executor_contradictions ORDER BY id").all() as {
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
        const allClaims = this.db.prepare(claimSelect).all() as ExecutionClaim[];
        const knownGenerations = new Map(
          allClaims.map((claim) => [claim.executionGenerationId, claim]),
        );
        const knownLaunches = this.db
          .prepare(`${operationSelect} WHERE kind = 'launch'`)
          .all() as ExecutionOperation[];
        const readoptions = this.db
          .prepare(`${operationSelect} WHERE kind = 're-adopt' AND operation_seq IS NOT NULL`)
          .all() as ExecutionOperation[];
        const storeInstances = new Set(
          (
            this.db
              .prepare(
                "SELECT executor_instance_id AS id FROM executor_instances WHERE root_id = ? AND executor_store_id = ?",
              )
              .all(rootId, executorStoreId) as { id: string }[]
          ).map(({ id }) => id),
        );
        const histories = leaseHistory(this.db, witness);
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
        const rejected = this.db
          .prepare(
            `SELECT o.operation_seq AS sequence, o.outcome AS outcome FROM execution_operations o
          JOIN execution_claims c ON c.execution_generation_id = o.execution_generation_id
          WHERE o.kind = 'launch' AND o.state = 'rejected' AND o.operation_seq IS NOT NULL
          AND o.operation_seq <= ? AND c.executor_instance_id IS NOT NULL`,
          )
          .all(witness) as { sequence: number; outcome: string | null }[];
        const nonExecutor = this.db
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
              const outcome = this.db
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
                !jobNameMatchesExpected(
                  rootId,
                  claim.executionGenerationId,
                  item.jobName,
                  item.pid,
                ))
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
          if (!claim?.executorInstanceId || !storeInstances.has(claim.executorInstanceId))
            return [];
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
          const contradictionId = this.recordContradiction(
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
          if (!global)
            ExecutionCustodyJournal.addRejectedInventoryConstraints(
              this.db,
              contradictionId,
              items,
              allClaims,
            );
          return { contradiction: reasons[0]! };
        }
        // A v2 owner could have discarded a failed contradiction. Only this
        // authenticated, complete inventory can revalidate those old intents.
        this.db
          .prepare(
            "UPDATE execution_operations SET outcome = NULL, updated_at = ? WHERE outcome = ?",
          )
          .run(Date.now(), LEGACY_UNVERIFIED_PREDISPATCH);
        const claims = this.db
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
            const launch = this.db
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
              jobNameMatchesExpected(
                old.rootId,
                old.executionGenerationId,
                item.jobName,
                item.pid,
              ) &&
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
        this.db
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
        const inventoryId = this.db.prepare("SELECT last_insert_rowid() AS id").get() as {
          id: number;
        };
        const historicallyConfirmedClaims = [...historicalRetirements].filter((item) => {
          const claim = knownGenerations.get(item.executionGenerationId);
          const launch = claim && launchesByGeneration.get(claim.executionGenerationId);
          return (
            item.state === "retired" &&
            launch !== undefined &&
            launch.state !== "rejected" &&
            this.hasExactRetirementEvidence(launch.operationId)
          );
        });
        for (const item of [
          ...releasableOrphans,
          ...historicalOrphans,
          ...historicallyConfirmedClaims,
        ])
          this.db
            .prepare("DELETE FROM executor_rejected_constraints WHERE execution_generation_id = ?")
            .run(item.executionGenerationId);
        for (const item of items) {
          // An unclaimed refusal neither quarantines nor releases prior evidence.
          if (item.state === "not-admitted" && !knownGenerations.has(item.executionGenerationId))
            continue;
          this.db
            .prepare("DELETE FROM executor_quarantined_scopes WHERE execution_generation_id = ?")
            .run(item.executionGenerationId);
          if (provenRetiredOrphans.has(item) || historicalOrphans.has(item)) continue;
          const known = knownGenerations.get(item.executionGenerationId);
          if (
            !known ||
            known.state === "prepared" ||
            (known.state === "retired" && !historicalRetirements.has(item))
          )
            this.db
              .prepare(
                `INSERT OR IGNORE INTO executor_quarantined_scopes
            (scope_key, execution_generation_id, inventory_id, created_at) VALUES (?, ?, ?, ?)`,
              )
              .run(item.scopeKey, item.executionGenerationId, inventoryId.id, Date.now());
        }
        ExecutionCustodyJournal.quarantineConflictingInventory(this.db);
        for (const claim of claims) {
          const launch = this.db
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
          const quarantined = this.isScopeQuarantined(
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
          const retirement = this.getOperation(retirementOperationId(launch.operationId));
          const notAdmitted =
            item &&
            !quarantined &&
            !collision &&
            !conflictingEvidence &&
            noAdmissionMatches(item, claim, launch);
          if (notAdmitted) {
            this.setOperation(launch.operationId, "rejected");
            this.db
              .prepare("UPDATE execution_operations SET outcome = ? WHERE operation_id = ?")
              .run(INVENTORY_NOT_ADMITTED_OUTCOME, launch.operationId);
            if (retirement?.state === "prepared")
              this.setOperation(retirement.operationId, "rejected");
            else if (
              retirement &&
              ["dispatching", "acknowledged", "ambiguous"].includes(retirement.state)
            )
              this.setOperation(retirement.operationId, "completed");
            this.setClaim(claim.executionGenerationId, "retired", "retire");
            result.noEffect.push(claim.executionGenerationId);
          } else if (retired) {
            this.db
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
              this.setOperation(launch.operationId, "completed");
            this.db
              .prepare("UPDATE execution_operations SET outcome = ? WHERE operation_id = ?")
              .run(INVENTORY_RETIREMENT_OUTCOME, launch.operationId);
            if (retirement?.state === "prepared")
              this.setOperation(retirement.operationId, "rejected");
            else if (
              retirement &&
              ["dispatching", "acknowledged", "ambiguous"].includes(retirement.state)
            )
              this.setOperation(retirement.operationId, "completed");
            this.setClaim(claim.executionGenerationId, "retired", "retire");
            this.db
              .prepare(
                "DELETE FROM executor_rejected_constraints WHERE execution_generation_id = ?",
              )
              .run(item.executionGenerationId);
            result.retired.push(claim.executionGenerationId);
          } else {
            if (["dispatching", "acknowledged"].includes(launch.state))
              this.setOperation(launch.operationId, "ambiguous");
            if (retirement && ["dispatching", "acknowledged"].includes(retirement.state))
              this.setOperation(retirement.operationId, "ambiguous");
            this.setClaim(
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
        this.db
          .prepare(
            `UPDATE executor_instances SET highest_accepted_epoch = ?, highest_admitted_operation_seq = ?,
        root_epoch = ?, updated_at = ? WHERE executor_instance_id = ?`,
          )
          .run(highest, witness, rootEpoch, Date.now(), executorInstanceId);
        this.db
          .prepare(
            "UPDATE execution_sequence SET highest_assigned = MAX(highest_assigned, ?) WHERE id = 1",
          )
          .run(witness);
        return result;
      },
    );
    if ("contradiction" in reconciliation) throw new Error(reconciliation.contradiction);
    this.currentExecutorInventoryRequired = false;
    return reconciliation;
  }

  getOperation(operationId: string): ExecutionOperation | undefined {
    this.assertCurrent();
    return this.db.prepare(`${operationSelect} WHERE operation_id = ?`).get(uuid(operationId)) as
      | ExecutionOperation
      | undefined;
  }

  getClaim(executionGenerationId: string): ExecutionClaim | undefined {
    this.assertCurrent();
    return this.db
      .prepare(`${claimSelect} WHERE execution_generation_id = ?`)
      .get(uuid(executionGenerationId)) as ExecutionClaim | undefined;
  }

  getScopeClaim(threadId: string): ExecutionClaim | undefined {
    this.assertCurrent();
    return this.db
      .prepare(
        `${claimSelect} WHERE scope_kind = 'controlled-windows-terminal' AND scope_key = ? AND state <> 'retired'`,
      )
      .get(threadId) as ExecutionClaim | undefined;
  }

  isScopeBlocked(threadId: string): boolean {
    this.assertCurrent();
    return this.getScopeClaim(threadId) !== undefined || this.isScopeQuarantined(threadId);
  }

  /** Scope recovery excludes global launch blocks that identify no affected thread. */
  isScopeRecoveryBlocked(threadId: string): boolean {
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

  isGloballyBlocked(): boolean {
    this.assertCurrent();
    return (
      this.db.prepare("SELECT 1 FROM executor_contradictions WHERE global = 1 LIMIT 1").get() !==
      undefined
    );
  }

  hasUnresolvedScopeEvidence(threadId: string): boolean {
    this.assertCurrent();
    return this.isScopeQuarantined(threadId);
  }

  hasExactRetirementEvidence(operationId: string): boolean {
    const operation = this.getOperation(operationId);
    const claim = operation && this.getClaim(operation.executionGenerationId);
    if (
      !operation ||
      operation.kind !== "launch" ||
      !claim ||
      claim.state !== "retired" ||
      claim.desiredState !== "retire"
    )
      return false;
    const launchOutcome = this.db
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
    const retirement = this.getOperation(retirementOperationId(operation.operationId));
    const retirementOutcome =
      retirement &&
      this.db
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

  private entry(operationId: string): JournalEntry {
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

  private setOperation(operationId: string, state: OperationState): void {
    this.db
      .prepare("UPDATE execution_operations SET state = ?, updated_at = ? WHERE operation_id = ?")
      .run(state, Date.now(), operationId);
  }

  private setClaim(generation: string, state: ClaimState, desired: "run" | "retire"): void {
    this.db
      .prepare(
        "UPDATE execution_claims SET state = ?, desired_state = ?, updated_at = ? WHERE execution_generation_id = ?",
      )
      .run(state, desired, Date.now(), generation);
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

  /**
   * Every claim a host restart could still re-adopt. Retired and already
   * retiring claims are excluded; a claim whose desired state is retire is
   * never resurrected. The host classifies legacy (V5) claims from their
   * persisted thread location before offering them to the WSL pass.
   */
  listRecoveryClaims(): WslRecoveryClaim[] {
    this.assertCurrent();
    const claims = this.db
      .prepare(
        `${claimSelect} WHERE state <> 'retired' AND desired_state = 'run'
        AND state IN ('dispatching','running','exit_observed','reconciling')
        ORDER BY created_at, rowid`,
      )
      .all() as ExecutionClaim[];
    return claims.flatMap((claim) => {
      const launch = this.db
        .prepare(`${operationSelect} WHERE execution_generation_id = ? AND kind = 'launch'`)
        .get(claim.executionGenerationId) as ExecutionOperation | undefined;
      return launch
        ? [
            {
              claim,
              launchOperationId: launch.operationId,
              operationSeq: launch.operationSeq,
            },
          ]
        : [];
    });
  }

  /** Distros with a persisted recovery witness for the current root. */
  getWslRecoveryDistros(): string[] {
    this.assertCurrent();
    return (
      this.db
        .prepare("SELECT distro FROM wsl_recovery_distros WHERE root_id = ? ORDER BY distro")
        .all(this.authority.rootId) as { distro: string }[]
    ).map((row) => row.distro);
  }

  /**
   * Bind a legacy or freshly journaled claim to WSL recovery evidence without
   * touching Windows identity columns. The distro is derived from the persisted
   * thread location; a mismatch with an existing classification refuses.
   */
  classifyWslClaim(executionGenerationId: string, distro: string): ExecutionClaim {
    const generation = uuid(executionGenerationId);
    if (distro.length === 0 || distro.length > 256 || distro.includes("\0"))
      throw new Error("Invalid WSL recovery distro");
    return this.commit("claim", () => {
      const claim = this.getClaim(generation);
      if (!claim || claim.state === "retired" || claim.desiredState !== "run")
        throw new Error("WSL recovery claim is unavailable");
      if (claim.executorKind === "windows-execd")
        throw new Error("WSL recovery cannot reclassify a Windows executor claim");
      if (claim.wslDistro !== null && claim.wslDistro !== distro)
        throw new Error("WSL recovery distro contradicts the recorded claim");
      this.db
        .prepare(
          `UPDATE execution_claims SET executor_kind = 'wslexec-v2', wsl_distro = ?, updated_at = ?
          WHERE execution_generation_id = ?`,
        )
        .run(distro, Date.now(), generation);
      return this.getClaim(generation)!;
    });
  }

  /**
   * Reconcile one distro's authenticated daemon inventory against non-retired
   * WSL claims. Retirement is taken only from the daemon's retired inventory
   * record; absence and `unresolved` become `unresolved`, never fabricated
   * retirement. A changed daemon instance proves every prior claim on that
   * distro was lost and fences them; identity evidence mismatches do the same.
   */
  reconcileWslInventory(input: {
    rootId: string;
    distro: string;
    daemonInstanceId: string;
    items: readonly WslInventoryEvidenceItem[];
  }): WslInventoryReconciliation {
    this.assertCurrent();
    const rootId = uuid(input.rootId);
    if (rootId !== this.authority.rootId)
      throw new Error("WSL inventory does not match the current authority");
    if (
      input.distro.length === 0 ||
      input.distro.length > 256 ||
      input.distro.includes("\0") ||
      input.daemonInstanceId.length === 0 ||
      input.daemonInstanceId.length > 256
    )
      throw new Error("Invalid WSL recovery inventory identity");
    const items = input.items.map((item) => {
      const executionId = uuid(item.executionId);
      const processStart = item.processStart;
      if (
        !Number.isSafeInteger(item.pid) ||
        item.pid <= 0 ||
        item.pid > 0xffff_ffff ||
        !Number.isSafeInteger(item.retainedFrom) ||
        !Number.isSafeInteger(item.retainedTo) ||
        item.retainedFrom < 0 ||
        item.retainedTo < item.retainedFrom ||
        !["running", "exited", "retired", "unresolved"].includes(item.state) ||
        (processStart !== undefined && !/^[0-9]{1,20}$/u.test(processStart))
      )
        throw new Error("Invalid WSL recovery inventory item");
      return { ...item, executionId };
    });
    const live: WslRecoveryClaim[] = [];
    const finals: WslRecoveryClaim[] = [];
    this.commit("inventory", () => {
      const stored = this.db
        .prepare(
          "SELECT daemon_instance_id AS daemonInstanceId FROM wsl_recovery_distros WHERE root_id = ? AND distro = ?",
        )
        .get(rootId, input.distro) as { daemonInstanceId: string | null } | undefined;
      const upsertDistro = (): void => {
        this.db
          .prepare(
            `INSERT INTO wsl_recovery_distros (root_id, distro, daemon_instance_id, updated_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(root_id, distro) DO UPDATE SET
              daemon_instance_id = excluded.daemon_instance_id, updated_at = excluded.updated_at`,
          )
          .run(rootId, input.distro, input.daemonInstanceId, Date.now());
      };
      const claims = this.db
        .prepare(
          `${claimSelect} WHERE root_id = ? AND state IN
          ('dispatching','running','exit_observed','reconciling','retiring','retired')
          AND executor_kind = 'wslexec-v2' AND wsl_distro = ? ORDER BY created_at, rowid`,
        )
        .all(rootId, input.distro) as ExecutionClaim[];
      if (stored?.daemonInstanceId && stored.daemonInstanceId !== input.daemonInstanceId) {
        for (const claim of claims) {
          if (claim.state === "retired") continue;
          this.setClaim(claim.executionGenerationId, "unresolved", "run");
          this.recoveryScopes.add(claim.scopeKey);
        }
        upsertDistro();
        return;
      }
      upsertDistro();
      const byExecution = new Map(items.map((item) => [item.executionId, item]));
      for (const claim of claims) {
        const item = byExecution.get(claim.executionGenerationId);
        const retired = claim.state === "retired";
        if (!item) {
          if (!retired && claim.desiredState === "run") {
            this.setClaim(claim.executionGenerationId, "unresolved", "run");
            this.recoveryScopes.add(claim.scopeKey);
          }
          continue;
        }
        const settlesFinal =
          item.state === "retired" || item.state === "unresolved" || item.retired === true;
        if (!retired && !settlesFinal && item.processStart === undefined) {
          // A live candidate without fresh `/proc` start-time evidence cannot
          // be re-adopted: the bare numeric pid is not identity. A timed-out
          // or budget-truncated probe therefore fences instead of accepting a
          // pid reuse, even when COALESCE still holds an older start time.
          this.setClaim(claim.executionGenerationId, "unresolved", "run");
          this.recoveryScopes.add(claim.scopeKey);
          continue;
        }
        if (
          !retired &&
          ((claim.wslPid !== null && claim.wslPid !== item.pid) ||
            (claim.wslProcessStart !== null &&
              item.processStart !== undefined &&
              claim.wslProcessStart !== item.processStart) ||
            (claim.wslDaemonInstanceId !== null &&
              claim.wslDaemonInstanceId !== input.daemonInstanceId))
        ) {
          this.setClaim(claim.executionGenerationId, "unresolved", "run");
          this.recoveryScopes.add(claim.scopeKey);
          continue;
        }
        this.db
          .prepare(
            `UPDATE execution_claims SET wsl_pid = ?, wsl_process_start = COALESCE(?, wsl_process_start),
            wsl_daemon_instance_id = ?, updated_at = ? WHERE execution_generation_id = ?`,
          )
          .run(
            item.pid,
            item.processStart ?? null,
            input.daemonInstanceId,
            Date.now(),
            claim.executionGenerationId,
          );
        const launch = this.db
          .prepare(`${operationSelect} WHERE execution_generation_id = ? AND kind = 'launch'`)
          .get(claim.executionGenerationId) as ExecutionOperation | undefined;
        const recoveryClaim: WslRecoveryClaim = {
          claim: this.getClaim(claim.executionGenerationId)!,
          launchOperationId: launch?.operationId ?? claim.executionGenerationId,
          operationSeq: launch?.operationSeq ?? null,
        };
        if (item.state === "retired" || item.retired === true) {
          if (!retired) {
            if (!launch || launch.state === "rejected") {
              this.setClaim(claim.executionGenerationId, "unresolved", "run");
              this.recoveryScopes.add(claim.scopeKey);
              continue;
            }
            this.setClaim(claim.executionGenerationId, "retired", "retire");
            this.recoveryScopes.delete(claim.scopeKey);
            this.db
              .prepare(
                `UPDATE execution_operations SET state = 'completed', outcome = ?, updated_at = ?
                WHERE operation_id = ? AND kind = 'launch'`,
              )
              .run(WSL_INVENTORY_RETIREMENT_OUTCOME, Date.now(), launch.operationId);
          }
          // The final record may still be uncollected after a crash between
          // retirement and collect-final; it stays in the finals list until the
          // daemon releases it.
          finals.push(recoveryClaim);
          continue;
        }
        if (item.state === "unresolved") {
          if (!retired) {
            this.setClaim(claim.executionGenerationId, "unresolved", "run");
            this.recoveryScopes.add(claim.scopeKey);
          }
          finals.push(recoveryClaim);
          continue;
        }
        if (!retired) live.push(recoveryClaim);
      }
    });
    return { live, finals };
  }

  /** Journal one WSL re-adoption attempt before its readopt is dispatched. */
  prepareWslReAdoption(input: {
    executionGenerationId: string;
    distro: string;
    daemonInstanceId: string;
    highWater: number;
    streamGenerationId: string;
  }): JournalEntry {
    const generation = uuid(input.executionGenerationId);
    if (
      input.distro.length === 0 ||
      input.daemonInstanceId.length === 0 ||
      !Number.isSafeInteger(input.highWater) ||
      input.highWater < 0
    )
      throw new Error("Invalid WSL re-adoption request");
    const streamGenerationId = uuid(input.streamGenerationId);
    return this.commit("readopt-prepare", () => {
      const claim = this.getClaim(generation);
      if (
        !claim ||
        claim.executorKind !== "wslexec-v2" ||
        claim.wslDistro !== input.distro ||
        claim.desiredState !== "run" ||
        !["reconciling", "dispatching"].includes(claim.state) ||
        claim.leaseId === null ||
        this.isScopeQuarantined(claim.scopeKey)
      )
        throw new Error("WSL re-adoption does not match a recoverable claim");
      const operationId = randomUUID();
      const digest = controlledLaunchDigest({
        kind: "re-adopt",
        executorKind: "wslexec-v2",
        rootId: this.authority.rootId,
        executionGenerationId: generation,
        scopeKey: claim.scopeKey,
        launchDigest: claim.launchDigest,
        distro: input.distro,
        daemonInstanceId: input.daemonInstanceId,
        highWater: input.highWater,
        streamGenerationId,
      });
      const now = Date.now();
      this.db
        .prepare(
          `INSERT INTO execution_operations
          (operation_id, execution_generation_id, scope_kind, scope_key, kind, request_digest,
           root_epoch, lease_id, controller_incarnation, state, created_at, updated_at)
          VALUES (?, ?, 'controlled-windows-terminal', ?, 're-adopt', ?, ?, ?, NULL, 'prepared', ?, ?)`,
        )
        .run(
          operationId,
          generation,
          claim.scopeKey,
          digest,
          this.authority.rootEpoch,
          claim.leaseId,
          now,
          now,
        );
      return this.entry(operationId);
    });
  }

  markWslReAdoptionDispatching(operationId: string): JournalEntry {
    return this.commit("readopt-dispatch", () => {
      const entry = this.entry(operationId);
      if (
        entry.operation.kind !== "re-adopt" ||
        entry.operation.state !== "prepared" ||
        entry.claim.executorKind !== "wslexec-v2" ||
        entry.claim.desiredState !== "run" ||
        !["reconciling", "dispatching"].includes(entry.claim.state) ||
        this.isScopeQuarantined(entry.claim.scopeKey)
      )
        throw new Error("WSL re-adoption cannot be dispatched");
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
        .prepare(
          "UPDATE execution_operations SET operation_seq = ?, state = 'dispatching', updated_at = ? WHERE operation_id = ?",
        )
        .run(operationSeq, Date.now(), entry.operation.operationId);
      if (entry.claim.state === "dispatching")
        this.setClaim(entry.claim.executionGenerationId, "reconciling", "run");
      return this.entry(operationId);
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
  ): JournalEntry {
    if (
      !Number.isSafeInteger(evidence.pid) ||
      evidence.pid <= 0 ||
      evidence.pid > 0xffff_ffff ||
      !Number.isSafeInteger(evidence.highWater) ||
      evidence.highWater < 0 ||
      (evidence.processStart !== undefined && !/^[0-9]{1,20}$/u.test(evidence.processStart))
    )
      throw new Error("Invalid WSL re-adoption evidence");
    const streamGenerationId = uuid(evidence.streamGenerationId);
    return this.commit(
      "readopt-complete",
      () => {
        const entry = this.entry(operationId);
        if (
          entry.operation.kind !== "re-adopt" ||
          !["dispatching", "acknowledged", "ambiguous"].includes(entry.operation.state) ||
          entry.claim.executorKind !== "wslexec-v2" ||
          !["reconciling", "dispatching"].includes(entry.claim.state) ||
          entry.claim.wslDistro === null ||
          this.isScopeQuarantined(entry.claim.scopeKey)
        )
          throw new Error("WSL re-adoption outcome does not match the dispatched claim");
        this.db
          .prepare(
            `UPDATE execution_claims SET state = 'running', desired_state = 'run',
            wsl_pid = ?, wsl_process_start = COALESCE(?, wsl_process_start),
            wsl_daemon_instance_id = ?, stream_generation_id = ?, output_byte_high_water = ?,
            updated_at = ? WHERE execution_generation_id = ?`,
          )
          .run(
            evidence.pid,
            evidence.processStart ?? null,
            evidence.daemonInstanceId,
            streamGenerationId,
            evidence.highWater,
            Date.now(),
            entry.claim.executionGenerationId,
          );
        this.setOperation(entry.operation.operationId, "completed");
        return this.entry(operationId);
      },
      undefined,
      (entry) => {
        if (entry.claim.state === "running") this.recoveryScopes.delete(entry.claim.scopeKey);
      },
    );
  }

  markWslReAdoptionAmbiguous(operationId: string): JournalEntry {
    return this.commit("readopt-ambiguous", () => {
      const entry = this.entry(operationId);
      if (
        entry.operation.kind !== "re-adopt" ||
        !["dispatching", "acknowledged"].includes(entry.operation.state) ||
        entry.claim.executorKind !== "wslexec-v2" ||
        !["reconciling", "dispatching"].includes(entry.claim.state)
      )
        throw new Error("WSL re-adoption cannot become ambiguous");
      this.setOperation(entry.operation.operationId, "ambiguous");
      return this.entry(operationId);
    });
  }

  rejectWslReAdoption(operationId: string): JournalEntry {
    return this.commit("readopt-fail", () => {
      const entry = this.entry(operationId);
      if (entry.operation.kind !== "re-adopt") throw new Error("Expected re-adoption operation");
      if (entry.operation.state === "rejected") return entry;
      if (!["prepared", "dispatching"].includes(entry.operation.state))
        throw new Error("WSL re-adoption may already have taken effect");
      this.setOperation(entry.operation.operationId, "rejected");
      return this.entry(operationId);
    });
  }

  /**
   * Fence a WSL claim whose daemon record is absent or contradicts its
   * evidence. Unresolved is a fence, never a fabricated retirement.
   */
  markWslUnresolved(executionGenerationId: string): ExecutionClaim {
    const generation = uuid(executionGenerationId);
    const claim = this.getClaim(generation);
    if (claim && claim.state !== "retired") this.recoveryScopes.add(claim.scopeKey);
    return this.commit("claim", () => {
      const current = this.getClaim(generation);
      if (!current) throw new Error("Unknown WSL recovery claim");
      if (current.state !== "retired") this.setClaim(generation, "unresolved", "run");
      return this.getClaim(generation)!;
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
}

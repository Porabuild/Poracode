import { createHash, randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { resolveBetterSqliteNativeBindingOptions } from "@/host/db/nativeBinding";
import { createSchema, readAndValidateSchema } from "./schema";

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
  | "retire-prepare"
  | "retire-dispatch"
  | "retire-ack"
  | "retire-complete"
  | "retire-ambiguous"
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
  state, desired_state AS desiredState FROM execution_claims`;
const operationSelect = `SELECT operation_id AS operationId, execution_generation_id AS executionGenerationId,
  scope_kind AS scopeKind, scope_key AS scopeKey, kind, request_digest AS requestDigest, state
  FROM execution_operations`;

function uuid(value: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value))
    throw new Error("Expected a UUID");
  return value.toLowerCase();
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

  private constructor(
    private readonly db: Database.Database,
    readonly authority: ExecutionAuthority,
    private readonly options: ExecutionCustodyOpenOptions,
  ) {}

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
                  .prepare(`SELECT root_id AS rootId, root_epoch AS rootEpoch
          FROM execution_authority WHERE id = 1`)
                  .get() as { rootId: string; rootEpoch: number } | undefined);
          if (version === 0) createSchema(db);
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
            db.prepare(`UPDATE execution_authority SET root_epoch = ?, authority_instance_id = ?,
          owner_generation = ?, writer_generation = ?, updated_at = ? WHERE id = 1`).run(
              rootEpoch,
              next.authorityInstanceId,
              ownerGeneration,
              writerGeneration,
              now,
            );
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
          db.prepare(`UPDATE execution_claims SET state = 'retired', desired_state = 'retire', updated_at = ?
            WHERE execution_generation_id IN (SELECT execution_generation_id FROM execution_operations
              WHERE kind = 'launch' AND state = 'prepared')`).run(now);
          db.prepare(`UPDATE execution_operations SET state = 'rejected', updated_at = ?
            WHERE state = 'prepared' AND execution_generation_id IN
              (SELECT execution_generation_id FROM execution_claims WHERE state = 'retired')`).run(
            now,
          );
          // A new authority has no live supervisor-child identity for prior
          // running or exited claims. They stay blocked pending reconciliation.
          db.prepare(`UPDATE execution_claims SET state = 'reconciling', updated_at = ?
            WHERE state IN ('running', 'exit_observed')`).run(now);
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
  }

  private assertCurrent(): void {
    if (this.closed) throw new Error("Execution custody journal is closed");
    this.options.assertActive?.();
    const row = this.db
      .prepare(`SELECT root_id AS rootId, root_epoch AS rootEpoch,
      authority_instance_id AS authorityInstanceId, owner_generation AS ownerGeneration,
      writer_generation AS writerGeneration FROM execution_authority WHERE id = 1`)
      .get() as ExecutionAuthority | undefined;
    if (
      !row ||
      row.rootId !== this.authority.rootId ||
      row.rootEpoch !== this.authority.rootEpoch ||
      row.authorityInstanceId !== this.authority.authorityInstanceId ||
      row.ownerGeneration !== this.authority.ownerGeneration ||
      row.writerGeneration !== this.authority.writerGeneration
    )
      throw new Error("Execution custody authority has been superseded");
  }

  private commit<T>(name: CommitName, action: () => T): T {
    this.assertCurrent();
    const result = this.db
      .transaction(() => {
        this.assertCurrent();
        const value = action();
        this.assertCurrent();
        this.options.fault?.(`before-${name}-commit`);
        this.assertCurrent();
        return value;
      })
      .immediate();
    this.options.fault?.(`after-${name}-commit`);
    return result;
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
          ? claim.state === "prepared" && claim.desiredState === "run"
          : claim.state === "retiring" && claim.desiredState === "retire"),
    };
  }

  prepareControlledLaunch<T extends { threadId: string }>(input: {
    operationId: string;
    executionGenerationId?: string;
    launch: T;
  }): JournalEntry {
    const operationId = uuid(input.operationId);
    const requestedGeneration =
      input.executionGenerationId === undefined ? undefined : uuid(input.executionGenerationId);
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
          (requestedGeneration && requestedGeneration !== existing.executionGenerationId)
        )
          throw new Error("Execution operation identity conflict");
        return entry;
      }
      if (this.getScopeClaim(input.launch.threadId))
        throw new Error("Execution scope is already claimed");
      const generation = requestedGeneration ?? randomUUID();
      const now = Date.now();
      this.db
        .prepare(`INSERT INTO execution_claims (execution_generation_id, root_id, scope_kind, scope_key, launch_digest, launch_schema_version, state, desired_state, created_at, updated_at)
        VALUES (?, ?, 'controlled-windows-terminal', ?, ?, 1, 'prepared', 'run', ?, ?)`)
        .run(generation, this.authority.rootId, input.launch.threadId, digest, now, now);
      this.db
        .prepare(`INSERT INTO execution_operations (operation_id, execution_generation_id, scope_kind, scope_key, kind, request_digest, state, created_at, updated_at)
        VALUES (?, ?, 'controlled-windows-terminal', ?, 'launch', ?, 'prepared', ?, ?)`)
        .run(operationId, generation, input.launch.threadId, digest, now, now);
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

  markLaunchDispatching(operationId: string): JournalEntry {
    return this.commit("launch-dispatch", () => {
      const entry = this.entry(operationId);
      if (entry.operation.kind !== "launch" || !entry.canDispatch)
        throw new Error("Launch cannot be dispatched again");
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
      if (!entry.canDispatch) throw new Error("Launch may already have taken effect");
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
      const now = Date.now();
      const digest = controlledLaunchDigest({
        kind: "retire",
        launchId,
        executionGenerationId: launch.claim.executionGenerationId,
        scopeKey: launch.claim.scopeKey,
      });
      this.db
        .prepare(`INSERT INTO execution_operations (operation_id, execution_generation_id, scope_kind, scope_key, kind, request_digest, state, created_at, updated_at)
        VALUES (?, ?, 'controlled-windows-terminal', ?, 'retire', ?, 'prepared', ?, ?)`)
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

  completeRetirement(executionOperationId: string, proof: RetirementProof): JournalEntry {
    if (
      proof.executorConfirmed !== true ||
      proof.kernelEmpty !== true ||
      proof.resourcesJoined !== true ||
      proof.launchEffectsFenced !== true
    )
      throw new Error("Retirement proof is required");
    const operationId = retirementOperationId(executionOperationId);
    return this.commit("retire-complete", () => {
      const entry = this.entry(operationId);
      if (entry.operation.kind !== "retire") throw new Error("Expected retirement operation");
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
      if (["dispatching", "running", "exit_observed", "retiring"].includes(launch.claim.state)) {
        this.setClaim(launch.claim.executionGenerationId, "reconciling", launch.claim.desiredState);
      }
    });
  }
}

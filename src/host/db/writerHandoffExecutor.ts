/**
 * Quiesced writer handoff executor (Slice 5e).
 *
 * Hands `state.sqlite` from the TypeScript writer to the Rust
 * `poracode-hostdb-writer` child process under the journal contract in
 * `writerHandoffJournal.ts`: validate the binary handshake, prepare the
 * transition, quiesce the TypeScript source, take a consistent online backup
 * with a receipt, prove the live database with `integrity_check` plus a
 * canary write and a shadow-projection comparison, then record
 * `validated` -> `completed`. Any failure before `completed` shuts the Rust
 * child down cleanly and advances the journal to `aborted`, leaving the
 * TypeScript writer able to reopen the database.
 */
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LATEST_SCHEMA_VERSION, computeDatabaseRegistryDigest } from "./migrations";
import { compareShadowSnapshot } from "./shadow/comparator";
import { exportShadowSnapshot } from "./shadow/exporter";
import {
  RustHostDbWriterClient,
  readHostDbWriterHelloFromBinary,
  resolveHostDbWriterBinary,
  type RustWriterHello,
} from "./shadow/rustWriter";
import {
  WriterHandoffRefusedError,
  advanceWriterHandoff,
  assertWriterHandoffAllowsSourceOpen,
  assertWriterHandoffAllowsTargetOpen,
  prepareWriterHandoff,
  readWriterHandoffJournal,
  type WriterHandoffEvidence,
  type WriterHandoffRoot,
  type WriterHandoffSource,
  type WriterHandoffTarget,
} from "./writerHandoffJournal";

type SqliteDatabase = InstanceType<typeof Database>;

export interface QuiescedWriterHandoffOptions {
  readonly hostRoot: WriterHandoffRoot;
  readonly transitionId: string;
  readonly source: WriterHandoffSource;
  /** Stop TypeScript writes and return quiesce evidence before the backup. */
  readonly quiesce: () => WriterHandoffEvidence | Promise<WriterHandoffEvidence>;
  /** Database file; defaults to `<dataRoot>/state.sqlite`. */
  readonly databasePath?: string;
  /** Backup directory; defaults to `<dataRoot>/writer-handoff-backups/<transitionId>`. */
  readonly backupDir?: string;
  /** Writer binary override; defaults to the resolved cargo build output. */
  readonly writerBinary?: string;
  /** Expected registry digest; defaults to `computeDatabaseRegistryDigest()`. */
  readonly expectedRegistryDigest?: string;
  readonly now?: Date;
  /**
   * Test seam invoked after the `quiesced` advance and before the Rust child
   * spawns; throwing here simulates a mid-handoff failure.
   */
  readonly afterQuiesce?: () => void | Promise<void>;
}

export interface QuiescedWriterHandoffResult {
  readonly transitionId: string;
  readonly phase: "completed";
  readonly databasePath: string;
  readonly backupPath: string;
  readonly receiptPath: string;
  readonly databaseSha256: string;
  readonly schemaVersion: number;
  readonly registryDigest: string;
  readonly shadowComparisonOk: boolean;
}

export interface WriterHandoffRollbackOptions {
  readonly hostRoot: WriterHandoffRoot;
  /** Transition to roll back; defaults to the journal's latest record. */
  readonly transitionId?: string;
  /** Database file; defaults to `<dataRoot>/state.sqlite`. */
  readonly databasePath?: string;
  /** Source descriptor for the rollback transition when rolling back a completed handoff. */
  readonly source?: WriterHandoffSource;
  /** Transition id for the rollback record when rolling back a completed handoff. */
  readonly rollbackTransitionId?: string;
  /**
   * The caller computed that newer accepted writes exist beyond the handoff
   * point. Refused unless `allowLiveDatabaseRollback` is set for a cleanly
   * quiesced live database rollback.
   */
  readonly newerAcceptedWritesExist?: boolean;
  readonly allowLiveDatabaseRollback?: boolean;
}

export interface WriterHandoffRollbackResult {
  readonly transitionId: string;
  readonly phase: "aborted";
  readonly databasePath: string;
}

const SIDECAR_SUFFIXES = ["-wal", "-shm", "-journal"] as const;
export const WRITER_HANDOFF_CANARY_KEY = "writer_handoff_canary";

function databasePathFor(options: {
  readonly hostRoot: WriterHandoffRoot;
  readonly databasePath?: string;
}): string {
  return options.databasePath ?? join(options.hostRoot.dataRoot, "state.sqlite");
}

function assertZeroSidecars(databasePath: string): void {
  for (const suffix of SIDECAR_SUFFIXES) {
    if (existsSync(`${databasePath}${suffix}`)) {
      throw new Error(`SQLite sidecar present beside ${databasePath}: ${databasePath}${suffix}`);
    }
  }
}

function readSchemaVersion(database: SqliteDatabase): number {
  const row = database.prepare("SELECT value FROM app_state WHERE key = 'schema_version'").get() as
    | { value?: string }
    | undefined;
  const version = row?.value === undefined ? Number.NaN : Number(row.value);
  if (!Number.isInteger(version) || version < 1) {
    throw new Error("Database has no valid app_state.schema_version row.");
  }
  return version;
}

function runPragmaCheck(databasePath: string, pragma: "quick_check"): void {
  const database = new Database(databasePath, { readonly: true, fileMustExist: true });
  try {
    const rows = database.prepare(`PRAGMA ${pragma}`).all() as Array<Record<string, unknown>>;
    const values = rows.map((row) => Object.values(row)[0]);
    if (values.length === 0 || values.some((value) => value !== "ok")) {
      throw new Error(`PRAGMA ${pragma} failed for ${databasePath}: ${values.join(", ")}`);
    }
  } finally {
    database.close();
  }
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function validateHello(hello: RustWriterHello, expectedRegistryDigest: string): void {
  if (hello.helper !== "poracode-hostdb-writer") {
    throw new Error(`Unexpected hostdb writer helper: ${hello.helper}`);
  }
  if (hello.protocolVersion !== 1) {
    throw new Error(`Unexpected hostdb writer protocol version: ${String(hello.protocolVersion)}`);
  }
  if (hello.latestSchemaVersion !== LATEST_SCHEMA_VERSION) {
    throw new Error(
      `Hostdb writer schema ${String(hello.latestSchemaVersion)} does not match supported schema ${LATEST_SCHEMA_VERSION}.`,
    );
  }
  if (hello.registryDigest !== expectedRegistryDigest) {
    throw new Error(
      `Hostdb writer registry digest ${hello.registryDigest} does not match expected ${expectedRegistryDigest}.`,
    );
  }
}

function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0);
    if (code !== undefined && (code < 0x20 || code === 0x7f)) return true;
  }
  return false;
}

function assertSafeTransitionId(transitionId: string): void {
  // The transition id becomes a path segment below; separators, parent
  // traversal, and control characters must never reach the filesystem join.
  if (
    transitionId.length === 0 ||
    transitionId === "." ||
    transitionId.includes("/") ||
    transitionId.includes("\\") ||
    transitionId.includes("..") ||
    hasControlCharacter(transitionId)
  ) {
    throw new WriterHandoffRefusedError(
      "Invalid writer-handoff transition id; it must not contain path separators, parent traversal, or control characters.",
    );
  }
}

export async function executeQuiescedWriterHandoff(
  options: QuiescedWriterHandoffOptions,
): Promise<QuiescedWriterHandoffResult> {
  const { hostRoot, transitionId } = options;
  assertSafeTransitionId(transitionId);
  // A completed handoff is terminal: only an explicit rollback may exit it.
  // Refuse before preparing a new transition would clear the completed
  // fence the connection layer relies on.
  const existingJournal = readWriterHandoffJournal(hostRoot);
  if (existingJournal?.transitions.at(-1)?.phase === "completed") {
    throw new WriterHandoffRefusedError(
      `Writer-handoff transition "${existingJournal.transitions.at(-1)!.transitionId}" already completed; ` +
        "roll it back to TypeScript before starting a new handoff.",
    );
  }
  const databasePath = databasePathFor(options);
  const backupDir =
    options.backupDir ?? join(hostRoot.dataRoot, "writer-handoff-backups", transitionId);
  const expectedRegistryDigest = options.expectedRegistryDigest ?? computeDatabaseRegistryDigest();
  const binary = options.writerBinary ?? resolveHostDbWriterBinary();

  // Step 1: handshake validation happens before any journal write, so a bad
  // binary leaves no transition behind.
  const hello = readHostDbWriterHelloFromBinary(binary);
  validateHello(hello, expectedRegistryDigest);
  const target: WriterHandoffTarget = {
    implementation: "rust",
    probeVersion: hello.helperVersion,
    registryDigest: hello.registryDigest,
  };

  // Step 2: claim the transition while the source still owns the database.
  prepareWriterHandoff(hostRoot, { transitionId, source: options.source });

  let client: RustHostDbWriterClient | undefined;
  try {
    // Step 3: quiesce, prove zero sidecars, take the online backup, receipt it.
    const evidence = await options.quiesce();
    if (!evidence.sidecarsAbsent) {
      throw new Error("Quiesce evidence reports SQLite sidecars are present.");
    }
    assertZeroSidecars(databasePath);
    mkdirSync(backupDir, { recursive: true });
    const backupPath = join(backupDir, "state.sqlite");
    const sourceDatabase = new Database(databasePath, { fileMustExist: true });
    try {
      await sourceDatabase.backup(backupPath);
    } finally {
      sourceDatabase.close();
    }
    // Convert the backup to rollback-journal mode (the exporter precedent)
    // so its WAL sidecars are checkpointed away before receipting.
    const checkpointDatabase = new Database(backupPath, { fileMustExist: true });
    try {
      checkpointDatabase.pragma("journal_mode = DELETE");
    } finally {
      checkpointDatabase.close();
    }
    runPragmaCheck(backupPath, "quick_check");
    assertZeroSidecars(backupPath);
    const backupDatabase = new Database(backupPath, { readonly: true, fileMustExist: true });
    let schemaVersion: number;
    try {
      schemaVersion = readSchemaVersion(backupDatabase);
    } finally {
      backupDatabase.close();
    }
    const databaseSha256 = sha256File(backupPath);
    const createdAt = (options.now ?? new Date()).toISOString();
    const receiptPath = join(backupDir, "backup-receipt.json");
    const receipt = {
      databaseSha256,
      schemaVersion,
      registryDigest: hello.registryDigest,
      transitionId,
      createdAt,
    };
    writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");

    // Step 4: record quiesce before the target opens the live database.
    advanceWriterHandoff(hostRoot, { transitionId, phase: "quiesced", evidence });
    await options.afterQuiesce?.();
    assertWriterHandoffAllowsTargetOpen(hostRoot, transitionId);

    // Step 5: validate the live database in the Rust child, canary-write it,
    // shut it down cleanly, and prove zero projection drift.
    client = new RustHostDbWriterClient(databasePath, undefined, { binaryPath: binary });
    const integrity = (await client.exec("integrity_check", {})) as {
      ok?: unknown;
      status?: unknown;
    } | null;
    if (integrity?.ok !== true && integrity?.status !== "ok") {
      throw new Error(`Rust writer integrity_check failed: ${JSON.stringify(integrity)}`);
    }
    await client.exec("set_state", { key: WRITER_HANDOFF_CANARY_KEY, value: transitionId });
    const canary = (await client.exec("get_state", { key: WRITER_HANDOFF_CANARY_KEY })) as {
      value?: unknown;
    } | null;
    if (canary?.value !== transitionId) {
      throw new Error("Rust writer canary readback did not match the written value.");
    }
    await client.shutdown();
    client = undefined;
    assertZeroSidecars(databasePath);

    const liveDatabase = new Database(databasePath, { fileMustExist: true });
    let shadowComparisonOk = false;
    try {
      const snapshotDir = join(backupDir, "shadow-snapshot");
      await exportShadowSnapshot({
        database: liveDatabase,
        destination: snapshotDir,
        sourceKind: "live",
        createdAt,
        ownerGeneration: options.source.ownerGeneration,
        ownerPhase: "quiesced",
      });
    } finally {
      liveDatabase.close();
    }
    const comparison = compareShadowSnapshot(join(backupDir, "shadow-snapshot"));
    shadowComparisonOk = comparison.ok && comparison.mismatches.length === 0;
    if (!shadowComparisonOk) {
      throw new Error(
        `Shadow comparison after Rust validation failed: ${comparison.mismatches
          .map((mismatch) => mismatch.detail)
          .join("; ")}`,
      );
    }

    // Step 6: record validation, then completion with the backup receipt.
    advanceWriterHandoff(hostRoot, { transitionId, phase: "validated", target });
    advanceWriterHandoff(hostRoot, {
      transitionId,
      phase: "completed",
      target,
      note: `backup receipt: ${receiptPath}`,
    });
    return {
      transitionId,
      phase: "completed",
      databasePath,
      backupPath,
      receiptPath,
      databaseSha256,
      schemaVersion,
      registryDigest: hello.registryDigest,
      shadowComparisonOk,
    };
  } catch (error) {
    if (client) {
      try {
        await client.shutdown();
      } catch {
        // The journal abort below is the recovery record; a wedged child is
        // still surfaced through the zero-sidecar check on the next open.
      }
      client = undefined;
    }
    try {
      advanceWriterHandoff(hostRoot, {
        transitionId,
        phase: "aborted",
        note: error instanceof Error ? error.message : String(error),
      });
    } catch {
      // A prepared transition that already settled (or was never prepared)
      // needs no second record; the original error is the outcome.
    }
    throw error;
  }
}

export function rollbackWriterHandoffToTypeScript(
  options: WriterHandoffRollbackOptions,
): WriterHandoffRollbackResult {
  const { hostRoot } = options;
  const databasePath = databasePathFor(options);
  const journal = readWriterHandoffJournal(hostRoot);
  const record = journal?.transitions.at(-1);
  if (!record) {
    throw new WriterHandoffRefusedError("No writer-handoff transition exists to roll back.");
  }
  if (options.transitionId !== undefined && options.transitionId !== record.transitionId) {
    throw new WriterHandoffRefusedError(
      `Writer-handoff transition "${options.transitionId}" is not the current transition.`,
    );
  }
  if (record.phase !== "completed" && record.phase !== "validated" && record.phase !== "aborted") {
    throw new WriterHandoffRefusedError(
      `Writer-handoff transition "${record.transitionId}" is ${record.phase}; only completed, validated, or aborted records can roll back.`,
    );
  }
  if (options.newerAcceptedWritesExist === true && options.allowLiveDatabaseRollback !== true) {
    throw new WriterHandoffRefusedError(
      "Newer accepted writes exist beyond the handoff point; refusing rollback without an explicit live-database rollback.",
    );
  }

  // The Rust writer must be stopped: a clean live database has no sidecars.
  assertZeroSidecars(databasePath);
  if (existsSync(databasePath)) {
    runPragmaCheck(databasePath, "quick_check");
  }

  let rollbackTransitionId = record.transitionId;
  if (record.phase === "validated") {
    advanceWriterHandoff(hostRoot, {
      transitionId: record.transitionId,
      phase: "aborted",
      note: "rollback to typescript",
    });
  } else if (record.phase === "completed") {
    // `completed` is terminal in the journal, so ownership returns through a
    // fresh rollback transition that aborts immediately.
    rollbackTransitionId = options.rollbackTransitionId ?? `${record.transitionId}-rollback`;
    prepareWriterHandoff(hostRoot, {
      transitionId: rollbackTransitionId,
      source: options.source ?? record.source,
      note: `rollback of ${record.transitionId}`,
    });
    advanceWriterHandoff(hostRoot, {
      transitionId: rollbackTransitionId,
      phase: "aborted",
      note: "rollback to typescript",
    });
  }
  assertWriterHandoffAllowsSourceOpen(hostRoot);
  return { transitionId: rollbackTransitionId, phase: "aborted", databasePath };
}

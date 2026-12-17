import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { HostOwnerLease } from "./hostOwnerLease";
import type { HostRootPaths } from "./hostRootPaths";

/**
 * Durable credential-migration journal (`credential-migration.json`, format
 * v1). The journal records recovery evidence only — operation/record IDs,
 * phase, backend, and the SHA-256 digest of the sealed legacy blob. It
 * never carries key bytes or a second key fingerprint; the existing
 * `host-credentials.json` fingerprint stays the comparison anchor.
 */
export const CREDENTIAL_MIGRATION_FORMAT_VERSION = 1;
export const CREDENTIAL_MIGRATION_FILE = "credential-migration.json";
export const CREDENTIAL_MIGRATION_RECORD_FORMAT_VERSION = 1;
/** OS-store service label scoping every native record for this custody. */
export const CREDENTIAL_STORE_SERVICE = "poracode-host-credentials";

export const CREDENTIAL_MIGRATION_PHASES = [
  "baseline-prepared",
  "prepared",
  "dual-ready",
  "cutover-prepared",
  "native-only",
] as const;
export type CredentialMigrationPhase = (typeof CREDENTIAL_MIGRATION_PHASES)[number];

export const CREDENTIAL_MIGRATION_BACKENDS = [
  "macos-keychain",
  "windows-dpapi",
  "linux-secret-service",
] as const;
export type CredentialMigrationBackend = (typeof CREDENTIAL_MIGRATION_BACKENDS)[number];

export interface CredentialMigrationJournal {
  readonly formatVersion: typeof CREDENTIAL_MIGRATION_FORMAT_VERSION;
  readonly operationId: string;
  readonly rootId: string;
  readonly phase: CredentialMigrationPhase;
  readonly revision: number;
  readonly recordId: string;
  readonly backend: CredentialMigrationBackend;
  readonly recordFormatVersion: typeof CREDENTIAL_MIGRATION_RECORD_FORMAT_VERSION;
  readonly sourceSealedDigest: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

const MAX_JOURNAL_BYTES = 8_192;
const DIGEST_PATTERN = /^[a-f0-9]{64}$/u;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{7,127}$/u;

const JOURNAL_KEYS: ReadonlySet<string> = new Set([
  "formatVersion",
  "operationId",
  "rootId",
  "phase",
  "revision",
  "recordId",
  "backend",
  "recordFormatVersion",
  "sourceSealedDigest",
  "createdAt",
  "updatedAt",
]);

function phaseIndex(phase: CredentialMigrationPhase): number {
  return CREDENTIAL_MIGRATION_PHASES.indexOf(phase);
}

/**
 * Monotonic phase order with one rollback exception: a fenced `native-only`
 * (or not-yet-fenced `cutover-prepared`) root may explicitly return to
 * `dual-ready` through the verified rollback procedure. Every other
 * backward move is refused.
 */
export function isAllowedCredentialMigrationTransition(
  from: CredentialMigrationPhase,
  to: CredentialMigrationPhase,
): boolean {
  if (from === to) return true;
  if (phaseIndex(to) > phaseIndex(from)) return true;
  return to === "dual-ready" && (from === "native-only" || from === "cutover-prepared");
}

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function validateJournal(value: unknown, paths: HostRootPaths): CredentialMigrationJournal {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid credential migration journal.");
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (
    keys.length !== JOURNAL_KEYS.size ||
    keys.some((key) => !JOURNAL_KEYS.has(key)) ||
    record.formatVersion !== CREDENTIAL_MIGRATION_FORMAT_VERSION ||
    typeof record.operationId !== "string" ||
    !ID_PATTERN.test(record.operationId) ||
    record.rootId !== paths.dataRoot ||
    typeof record.phase !== "string" ||
    !(CREDENTIAL_MIGRATION_PHASES as readonly string[]).includes(record.phase) ||
    typeof record.revision !== "number" ||
    !Number.isSafeInteger(record.revision) ||
    record.revision < 1 ||
    typeof record.recordId !== "string" ||
    !ID_PATTERN.test(record.recordId) ||
    typeof record.backend !== "string" ||
    !(CREDENTIAL_MIGRATION_BACKENDS as readonly string[]).includes(record.backend) ||
    record.recordFormatVersion !== CREDENTIAL_MIGRATION_RECORD_FORMAT_VERSION ||
    typeof record.sourceSealedDigest !== "string" ||
    !DIGEST_PATTERN.test(record.sourceSealedDigest) ||
    !isTimestamp(record.createdAt) ||
    !isTimestamp(record.updatedAt) ||
    Date.parse(record.updatedAt) < Date.parse(record.createdAt)
  ) {
    throw new Error("Invalid credential migration journal.");
  }
  return record as unknown as CredentialMigrationJournal;
}

/** Read the journal for `paths`; a missing file means no migration began. */
export function readCredentialMigrationJournal(
  paths: HostRootPaths,
): CredentialMigrationJournal | undefined {
  const path = join(paths.dataRoot, CREDENTIAL_MIGRATION_FILE);
  let serialized: string;
  try {
    const metadata = lstatSync(path);
    if (
      metadata.isSymbolicLink() ||
      !metadata.isFile() ||
      metadata.nlink !== 1 ||
      metadata.size > MAX_JOURNAL_BYTES
    ) {
      throw new Error("Invalid credential migration journal file.");
    }
    serialized = readFileSync(path, "utf8");
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(serialized);
  } catch {
    throw new Error("Invalid credential migration journal format.");
  }
  return validateJournal(value, paths);
}

function fsyncDirectory(directory: string): void {
  // Power-loss ordering for the rename; directories cannot be fsynced on
  // every platform (Windows), where the file fsync still applies.
  if (process.platform === "win32") return;
  let descriptor: number | undefined;
  try {
    descriptor = openSync(directory, "r");
    fsyncSync(descriptor);
  } catch {
    // The file itself was fsynced before publication; directory fsync is
    // best-effort on filesystems that do not support it.
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

/**
 * Atomic, fsynced journal publication. The temp file is exclusively
 * created owner-private in the same directory, synced before rename, and
 * the parent directory is synced after — a failed durability step never
 * advances the phase.
 */
export function writeCredentialMigrationJournal(
  lease: HostOwnerLease,
  journal: CredentialMigrationJournal,
): void {
  lease.assertActive();
  const paths = lease.paths;
  validateJournal(JSON.parse(JSON.stringify(journal)) as unknown, paths);
  const existing = readCredentialMigrationJournal(paths);
  if (existing) {
    if (
      existing.operationId !== journal.operationId ||
      existing.rootId !== journal.rootId ||
      existing.recordId !== journal.recordId ||
      existing.backend !== journal.backend ||
      existing.recordFormatVersion !== journal.recordFormatVersion ||
      existing.sourceSealedDigest !== journal.sourceSealedDigest ||
      existing.createdAt !== journal.createdAt
    ) {
      throw new Error("Credential migration journal identity changed; refusing to overwrite it.");
    }
    if (journal.revision !== existing.revision + 1) {
      throw new Error("Credential migration journal revision is not monotonic.");
    }
    if (!isAllowedCredentialMigrationTransition(existing.phase, journal.phase)) {
      throw new Error("Credential migration journal phase would move backward.");
    }
  } else if (journal.revision !== 1) {
    throw new Error("Credential migration journal revision is not monotonic.");
  }
  const destination = join(paths.dataRoot, CREDENTIAL_MIGRATION_FILE);
  const temporary = `${destination}.${randomUUID()}.tmp`;
  let ownsTemporary = false;
  try {
    const descriptor = openSync(temporary, "wx", 0o600);
    ownsTemporary = true;
    try {
      writeFileSync(descriptor, `${JSON.stringify(journal, null, 2)}\n`, "utf8");
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    renameSync(temporary, destination);
    ownsTemporary = false;
    fsyncDirectory(paths.dataRoot);
  } catch (error) {
    if (ownsTemporary) {
      try {
        rmSync(temporary, { force: true });
      } catch {
        // Preserve the original durability failure.
      }
    }
    throw error;
  }
}

/** Create-and-publish the initial `prepared` journal for a new operation. */
export function createCredentialMigrationJournal(
  lease: HostOwnerLease,
  input: {
    readonly backend: CredentialMigrationBackend;
    readonly sourceSealedDigest: string;
    readonly phase?: CredentialMigrationPhase;
  },
): CredentialMigrationJournal {
  lease.assertActive();
  if (readCredentialMigrationJournal(lease.paths)) {
    throw new Error("A credential migration journal already exists for this root.");
  }
  const now = new Date().toISOString();
  const journal: CredentialMigrationJournal = {
    formatVersion: CREDENTIAL_MIGRATION_FORMAT_VERSION,
    operationId: randomUUID(),
    rootId: lease.paths.dataRoot,
    phase: input.phase ?? "prepared",
    revision: 1,
    recordId: randomUUID(),
    backend: input.backend,
    recordFormatVersion: CREDENTIAL_MIGRATION_RECORD_FORMAT_VERSION,
    sourceSealedDigest: input.sourceSealedDigest,
    createdAt: now,
    updatedAt: now,
  };
  writeCredentialMigrationJournal(lease, journal);
  return journal;
}

/** Publish the next revision at `phase`, preserving operation identity. */
export function transitionCredentialMigrationJournal(
  lease: HostOwnerLease,
  phase: CredentialMigrationPhase,
): CredentialMigrationJournal {
  lease.assertActive();
  const existing = readCredentialMigrationJournal(lease.paths);
  if (!existing) {
    throw new Error("No credential migration journal exists for this root.");
  }
  const next: CredentialMigrationJournal = {
    ...existing,
    phase,
    revision: existing.revision + 1,
    updatedAt: new Date().toISOString(),
  };
  writeCredentialMigrationJournal(lease, next);
  return next;
}

/**
 * Owner-private archive filename for the sealed legacy blob. It never
 * starts with `secret-key.`, so legacy key-file scans cannot misclassify
 * the rollback archive as the active key.
 */
export function credentialLegacyArchiveFileName(recordId: string): string {
  return `credential-legacy-archive-${recordId}.sealed`;
}

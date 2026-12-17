import { execFile } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { promisify } from "node:util";
import { writeFileAtomic } from "@/shared/atomicFile";
import { tryResolveHostdBinary } from "@/shared/native/hostdBinary";
import { restrictToOwner } from "@/shared/restrictToOwner";
import { LATEST_SCHEMA_VERSION } from "@/shared/host/db/databaseRegistry";
import { resolvePoracodeBaseDir } from "@/shared/poracodePaths";
import {
  copyImportFiles,
  EXECUTION_CUSTODY_DATABASE_FILE,
  EXECUTION_CUSTODY_DATABASE_FILES,
  hashImportFile,
  inventoryImportFiles,
} from "@/shared/hostOwnership/hostImportFiles";
import {
  assertNoExecutionCustodyJournals,
  executionCustodyFilePresent,
} from "@/shared/hostOwnership/hostImportDatabase";
import { readHostOwnerRecord } from "@/shared/hostOwnership/hostOwnerLease";
import {
  canonicalHostPath,
  HOST_ROOT_LAYOUT_VERSION_CREDENTIAL_FENCE,
  HOST_ROOT_MANIFEST_FILE,
  resolveHostRootPaths,
} from "@/shared/hostOwnership/hostRootPaths";

/**
 * `backup`: a consistent, restorable copy of one owned server data root.
 *
 * The database is captured with SQLite's own backup API from a read-only
 * connection, so a live owner may keep writing while the snapshot is taken
 * (WAL readers never block the writer). Every other regular file of the data
 * root is copied through the read-only import-staging primitives, which
 * preserve contained relative symlinks (the managed runtime ships them) and
 * refuse absolute or escaping links, special files and multiply-linked
 * files. The result is a directory whose receipt describes exactly what was
 * captured; `stageHostImport` can later import a backup produced here after
 * its owner is gone.
 */

// V1 is unchanged for backups without execution custody. V2 binds the
// separately snapshotted SQLite file instead of treating it as inventory.
export const SERVER_BACKUP_RECEIPT_VERSION = 1;
export const SERVER_BACKUP_CUSTODY_RECEIPT_VERSION = 2;
export const SERVER_BACKUP_RECEIPT_FILE = "poracode-backup.json";

const execFileAsync = promisify(execFile);

async function runHostdBackupDatabase(
  databasePath: string,
  destinationPath: string,
  options: { readonly custody?: boolean; readonly signal?: AbortSignal },
): Promise<number> {
  options.signal?.throwIfAborted();
  const binary = tryResolveHostdBinary();
  if (!binary) {
    throw new Error("poracode-hostd is required for database backup.");
  }
  const args = ["--backup-database", "--database", databasePath, "--destination", destinationPath];
  if (options.custody) args.push("--custody");
  try {
    const { stdout } = await execFileAsync(binary, args, {
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: 1024 * 1024,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const parsed = JSON.parse(stdout) as { schemaVersion?: unknown };
    if (typeof parsed.schemaVersion !== "number" || !Number.isInteger(parsed.schemaVersion)) {
      throw new Error("Native database backup returned invalid metadata.");
    }
    return parsed.schemaVersion;
  } catch (error) {
    if (options.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error("The operation was aborted.");
    }
    const stderr =
      error && typeof error === "object" && "stderr" in error && typeof error.stderr === "string"
        ? error.stderr.replace(/^poracode-hostd:\s*/u, "").trim()
        : "";
    if (stderr) {
      throw new Error(stderr, { cause: error });
    }
    throw error;
  }
}

export interface ServerBackupRequest {
  /** Profile namespace; defaults to PORACODE_BASE_DIR or the default profile. */
  readonly profileNamespace?: string;
  /** Backup destination directory; must not exist and must not overlap the root. */
  readonly destination: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Cooperative cancellation between the capture phases. */
  readonly signal?: AbortSignal;
}

interface ServerBackupReceiptFields {
  readonly createdAt: string;
  readonly sourceProfileNamespace: string;
  readonly sourceDataRoot: string;
  readonly ownerGeneration: string | null;
  readonly ownerKind: string | null;
  readonly ownerPhase: string | null;
  readonly credentialMode:
    | "os-sealed-unverified"
    | "headless-file-unverified"
    | "os-native-unverified"
    | "unknown";
  readonly databaseSchemaVersion: number;
  readonly databaseSha256: string;
  readonly fileInventorySha256: string;
  readonly files: number;
  readonly fileBytes: number;
  readonly databaseSource: "sqlite-backup-api-online-snapshot";
  readonly excludedFromInventory: readonly string[];
}

export type ServerBackupReceipt = ServerBackupReceiptFields &
  (
    | { readonly formatVersion: typeof SERVER_BACKUP_RECEIPT_VERSION }
    | {
        readonly formatVersion: typeof SERVER_BACKUP_CUSTODY_RECEIPT_VERSION;
        readonly executionCustodySha256: string;
      }
  );

function contains(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return (
    path === "" ||
    (!isAbsolute(path) &&
      path !== ".." &&
      !path.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`))
  );
}

function credentialModeFor(dataRoot: string): ServerBackupReceipt["credentialMode"] {
  let entries: readonly string[] = [];
  try {
    entries = readdirSync(dataRoot).filter((name) => name.startsWith("secret-key."));
  } catch {
    return "unknown";
  }
  if (entries.length === 1 && entries[0] === "secret-key.safe") return "os-sealed-unverified";
  if (entries.length === 1 && entries[0] === "secret-key.headless") {
    return "headless-file-unverified";
  }
  // OS-native-only custody has no legacy key file at all: the key lives in
  // the OS credential store, and the root instead carries the layout-2
  // fence (host-root.json) plus, for migrated roots, a native-only
  // migration journal. Those custody metadata files are inventoried and
  // copied like every other root file, so name the mode explicitly rather
  // than reporting a missing legacy key as "unknown".
  if (entries.length === 0 && isOsNativeOnlyRoot(dataRoot)) return "os-native-unverified";
  return "unknown";
}

function isOsNativeOnlyRoot(dataRoot: string): boolean {
  try {
    const manifestPath = join(dataRoot, HOST_ROOT_MANIFEST_FILE);
    const manifestMeta = lstatSync(manifestPath);
    if (!manifestMeta.isFile() || manifestMeta.size > 4_096) return false;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    if (manifest.layoutVersion !== HOST_ROOT_LAYOUT_VERSION_CREDENTIAL_FENCE) return false;
    const journalPath = join(dataRoot, "credential-migration.json");
    if (existsSync(journalPath)) {
      const journalMeta = lstatSync(journalPath);
      if (!journalMeta.isFile() || journalMeta.size > 8_192) return false;
      const journal = JSON.parse(readFileSync(journalPath, "utf8")) as Record<string, unknown>;
      // A brand-new OS-native root has the fence but no journal yet; a
      // migrated root must be at native-only for this classification.
      if (journal.phase !== "native-only") return false;
    }
    return true;
  } catch {
    return false;
  }
}

function journalFilesPresent(dataRoot: string): boolean {
  return ["state.sqlite-wal", "state.sqlite-shm", "state.sqlite-journal"].some((name) =>
    existsSync(join(dataRoot, name)),
  );
}

/**
 * Capture one backup. Refuses loudly rather than producing a partial or
 * misleading copy: unknown root layouts, overlapping or existing destinations,
 * symlinked/hard-linked source files, and databases that cannot be read
 * without recovery.
 */
export async function createHostDataBackup(
  request: ServerBackupRequest,
): Promise<ServerBackupReceipt> {
  request.signal?.throwIfAborted();
  const env = request.env ?? process.env;
  const namespaceInput =
    request.profileNamespace?.trim() || env.PORACODE_BASE_DIR?.trim() || resolvePoracodeBaseDir();
  const paths = resolveHostRootPaths(namespaceInput);

  if (!existsSync(paths.dataRoot)) {
    throw new Error(
      `The owned Poracode root ${paths.dataRoot} does not exist; there is nothing to back up.`,
    );
  }
  const databasePath = join(paths.dataRoot, "state.sqlite");
  if (!existsSync(databasePath)) {
    throw new Error(`The owned Poracode root has no state database at ${databasePath}.`);
  }

  const destination = canonicalHostPath(request.destination);
  for (const protectedPath of [
    paths.profileNamespace,
    paths.dataRoot,
    paths.electronUserDataRoot,
    paths.leasePath,
    paths.ownerRecordPath,
    paths.dataFencePath,
  ]) {
    if (contains(destination, protectedPath) || contains(protectedPath, destination)) {
      throw new Error(
        `Backup destination ${destination} overlaps the profile's owned paths; ` +
          "choose a directory outside the profile namespace and its siblings.",
      );
    }
  }
  if (existsSync(destination)) {
    throw new Error(`Backup destination already exists: ${destination}.`);
  }
  request.signal?.throwIfAborted();
  const hasExecutionCustody = executionCustodyFilePresent(paths.dataRoot);
  if (!hasExecutionCustody) assertNoExecutionCustodyJournals(paths.dataRoot);
  const custodyPath = join(paths.dataRoot, EXECUTION_CUSTODY_DATABASE_FILE);
  const custodyIdentity = hasExecutionCustody ? lstatSync(custodyPath) : undefined;

  // The inventory excludes the database and its journals plus ephemeral owner
  // control credentials; it refuses symlinks, special and multiply-linked files.
  const inventory = await inventoryImportFiles(paths.dataRoot);
  request.signal?.throwIfAborted();

  // Parents are created with default ACLs; the destination itself is created
  // non-recursively (EEXIST if it appeared meanwhile) so the owner-only ACL
  // below is only ever applied to a directory this backup created.
  mkdirSync(dirname(destination), { recursive: true });
  mkdirSync(destination, { mode: 0o700 });
  // Inheritable owner-only ACL on Windows so every backup output stays private.
  restrictToOwner(destination);

  const snapshotPath = join(destination, "state.sqlite");
  let databaseSchemaVersion: number;
  try {
    databaseSchemaVersion = await runHostdBackupDatabase(databasePath, snapshotPath, {
      ...(request.signal ? { signal: request.signal } : {}),
    });
  } catch (error) {
    if (!request.signal?.aborted && journalFilesPresent(paths.dataRoot)) {
      throw new Error(
        `The source database could not be opened read-only (${messageOf(error)}). ` +
          "Journal files are present with no owner running: start the owner once and " +
          "stop it cleanly (SIGTERM) so SQLite can checkpoint, then back up again.",
        { cause: error },
      );
    }
    throw error;
  }
  if (databaseSchemaVersion < 0 || databaseSchemaVersion > LATEST_SCHEMA_VERSION) {
    throw new Error("The captured database snapshot uses an unsupported schema version.");
  }
  restrictToOwner(snapshotPath);
  request.signal?.throwIfAborted();

  const custodySnapshotPath = join(destination, EXECUTION_CUSTODY_DATABASE_FILE);
  if (hasExecutionCustody) {
    await runHostdBackupDatabase(custodyPath, custodySnapshotPath, {
      custody: true,
      ...(request.signal ? { signal: request.signal } : {}),
    });
    assertNoExecutionCustodyJournals(destination);
    restrictToOwner(custodySnapshotPath);
  }
  request.signal?.throwIfAborted();

  // Copies every inventoried file and re-verifies the destination by hashing;
  // a source file that changed mid-copy is refused instead of backed up.
  await copyImportFiles(paths.dataRoot, destination, inventory);

  const custodyStillPresent = executionCustodyFilePresent(paths.dataRoot);
  if (custodyStillPresent !== hasExecutionCustody) {
    throw new Error("The source execution custody database changed during backup.");
  }
  if (custodyIdentity) {
    const current = lstatSync(custodyPath);
    if (current.dev !== custodyIdentity.dev || current.ino !== custodyIdentity.ino) {
      throw new Error("The source execution custody database changed during backup.");
    }
  } else {
    assertNoExecutionCustodyJournals(paths.dataRoot);
  }

  if (journalFilesPresent(destination)) {
    throw new Error("The state database snapshot still has SQLite journal files.");
  }
  const ownerRecord = readHostOwnerRecord(paths);
  const receipt: ServerBackupReceipt = {
    ...(hasExecutionCustody
      ? {
          formatVersion: SERVER_BACKUP_CUSTODY_RECEIPT_VERSION,
          executionCustodySha256: await hashImportFile(custodySnapshotPath),
        }
      : { formatVersion: SERVER_BACKUP_RECEIPT_VERSION }),
    createdAt: new Date().toISOString(),
    sourceProfileNamespace: paths.profileNamespace,
    sourceDataRoot: paths.dataRoot,
    ownerGeneration: ownerRecord?.generation ?? null,
    ownerKind: ownerRecord?.kind ?? null,
    ownerPhase: ownerRecord?.phase ?? null,
    credentialMode: credentialModeFor(paths.dataRoot),
    databaseSchemaVersion,
    databaseSha256: await hashImportFile(snapshotPath),
    fileInventorySha256: inventory.sha256,
    files: inventory.files,
    fileBytes: inventory.bytes,
    databaseSource: "sqlite-backup-api-online-snapshot",
    excludedFromInventory: [
      "state.sqlite",
      "state.sqlite-shm",
      "state.sqlite-wal",
      "state.sqlite-journal",
      "host-control.json",
      ...(hasExecutionCustody ? EXECUTION_CUSTODY_DATABASE_FILES : []),
    ],
  };
  // Written after the verified copy so the receipt never predates its content.
  writeFileAtomic(
    join(destination, SERVER_BACKUP_RECEIPT_FILE),
    `${JSON.stringify(receipt, null, 2)}\n`,
    {
      encoding: "utf8",
      mode: 0o600,
    },
  );
  restrictToOwner(join(destination, SERVER_BACKUP_RECEIPT_FILE));
  return receipt;
}

function messageOf(error: unknown): string {
  return redactBackupError(error instanceof Error ? error.message : String(error));
}

/** Backup errors describe the operator's own paths; secret-shaped runs are masked. */
function redactBackupError(message: string): string {
  return message.replace(/[A-Za-z0-9+/_=-]{43,}/gu, "[redacted]");
}

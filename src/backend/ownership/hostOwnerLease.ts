import type { NativeProfile } from "./nativeProfile";
import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { writeFileAtomic } from "@/shared/atomicFile";
import { loadBetterSqlite, resolveBetterSqliteNativeBindingOptions } from "@/host/db/nativeBinding";
import { assertHostRootDirectories, type HostRootPaths } from "./hostRootPaths";

export const HOST_OWNER_RECORD_VERSION = 1;
const LEASE_DATABASE_VERSION = 1;
const MAX_OWNER_RECORD_BYTES = 16_384;
// Allow a brief concurrent first-open/schema read to finish before refusing.
const LEASE_BUSY_TIMEOUT_MS = 250;

export type HostOwnerKind = "desktop" | "headless";
export type HostOwnerPhase = "preparing" | "ready" | "staging-import" | "stopped";

export interface HostOwnerRecord {
  readonly formatVersion: typeof HOST_OWNER_RECORD_VERSION;
  readonly profileNamespace: string;
  readonly dataRoot: string;
  readonly generation: string;
  readonly pid: number;
  readonly kind: HostOwnerKind;
  readonly phase: HostOwnerPhase;
  readonly startedAt: string;
}

/** Discovery metadata is informational. Only acquiring the kernel lease proves ownership. */
export function readHostOwnerRecord(paths: HostRootPaths): HostOwnerRecord | null {
  return parseOwnerRecord(paths, true);
}

/**
 * Both root mappings share one owner-record file, so a refusal raised from the
 * other mapping's paths must still find the holder's kind for guidance. Only
 * the `dataRoot` match is relaxed; every other validation is identical.
 */
function parseOwnerRecord(
  paths: HostRootPaths,
  requireMatchingDataRoot: boolean,
): HostOwnerRecord | null {
  try {
    const metadata = lstatSync(paths.ownerRecordPath);
    if (!metadata.isFile() || metadata.size > MAX_OWNER_RECORD_BYTES) return null;
    const value: unknown = JSON.parse(readFileSync(paths.ownerRecordPath, "utf8"));
    if (!value || typeof value !== "object") return null;
    const record = value as Record<string, unknown>;
    if (
      record.formatVersion !== HOST_OWNER_RECORD_VERSION ||
      record.profileNamespace !== paths.profileNamespace ||
      (requireMatchingDataRoot && record.dataRoot !== paths.dataRoot) ||
      typeof record.generation !== "string" ||
      !record.generation ||
      !Number.isSafeInteger(record.pid) ||
      Number(record.pid) <= 0 ||
      (record.kind !== "desktop" && record.kind !== "headless") ||
      !["preparing", "ready", "staging-import", "stopped"].includes(String(record.phase)) ||
      typeof record.startedAt !== "string"
    )
      return null;
    return record as unknown as HostOwnerRecord;
  } catch {
    return null;
  }
}

export class HostRootInUseError extends Error {
  readonly code = "HOST_ROOT_IN_USE";

  constructor(
    readonly paths: HostRootPaths,
    readonly owner: HostOwnerRecord | null,
  ) {
    // Guidance matches the holder's kind: a headless owner is something a
    // client attaches to, a desktop owner is another app window the user
    // quits. The record is read mapping-tolerantly because the refusing
    // mapping may be the opposite one.
    const kind = owner?.kind ?? parseOwnerRecord(paths, false)?.kind ?? null;
    const guidance =
      kind === "desktop"
        ? "Quit the running Poracode app that owns this profile before starting another owner"
        : kind === "headless"
          ? "Connect to the running Poracode host, or stop it, before starting another owner"
          : "Stop the running owner before starting another owner";
    super(
      `Poracode already owns ${paths.dataRoot}. ${guidance}; ` +
        "use a different PORACODE_BASE_DIR for a separate profile.",
    );
    this.name = "HostRootInUseError";
  }
}

/**
 * A process-lifetime SQLite kernel lock, held by the backend that owns the data.
 * The permanent lease file is never unlinked or replaced: stale PID records,
 * partial metadata writes and PID reuse cannot steal a live owner's inode.
 */
export class HostOwnerLease {
  // Failed startup/shutdown can abandon its JS caller while admitted work is
  // still running. Only explicit release or process exit may relinquish ownership.
  private static readonly activeLeases = new Set<HostOwnerLease>();
  private released = false;
  private record: HostOwnerRecord;

  private constructor(
    readonly paths: HostRootPaths,
    private readonly database: InstanceType<typeof Database> | NativeProfile,
    kind: HostOwnerKind,
    generation = randomUUID() as string,
  ) {
    this.record = {
      formatVersion: HOST_OWNER_RECORD_VERSION,
      profileNamespace: paths.profileNamespace,
      dataRoot: paths.dataRoot,
      generation,
      pid: process.pid,
      kind,
      phase: "preparing",
      startedAt: new Date().toISOString(),
    };
  }

  static async acquireNative(paths: HostRootPaths, kind: HostOwnerKind) {
    assertHostRootDirectories(paths);
    mkdirSync(dirname(paths.leasePath), { recursive: true, mode: 0o700 });
    const { NativeProfile } = await import("./nativeProfile");
    const { profile, generation } = await NativeProfile.acquire(
      paths,
      kind,
      () => new HostRootInUseError(paths, readHostOwnerRecord(paths)),
    );
    try {
      const lease = new HostOwnerLease(paths, profile, kind, generation);
      lease.writeRecord();
      HostOwnerLease.activeLeases.add(lease);
      return lease;
    } catch (error) {
      await profile.close();
      throw error;
    }
  }

  get nativeProfile(): NativeProfile | undefined {
    return "attach" in this.database ? this.database : undefined;
  }

  static acquire(paths: HostRootPaths, kind: HostOwnerKind): HostOwnerLease {
    assertHostRootDirectories(paths);
    mkdirSync(dirname(paths.leasePath), { recursive: true, mode: 0o700 });
    try {
      if (!lstatSync(paths.leasePath).isFile())
        throw new Error("Invalid Poracode owner lease file.");
    } catch (error) {
      if (!error || typeof error !== "object" || !("code" in error) || error.code !== "ENOENT") {
        throw error;
      }
    }
    // Never open an existing lease outside SQLite. On POSIX, closing any such
    // descriptor releases this process's fcntl locks on the same inode, even
    // when another SQLite connection still owns the lease.
    try {
      const descriptor = openSync(paths.leasePath, "wx", 0o600);
      closeSync(descriptor);
    } catch (error) {
      if (!error || typeof error !== "object" || !("code" in error) || error.code !== "EEXIST") {
        throw error;
      }
    }
    if (!lstatSync(paths.leasePath).isFile()) throw new Error("Invalid Poracode owner lease file.");
    let database: InstanceType<typeof Database> | undefined;
    try {
      const Database = loadBetterSqlite();
      database = new Database(paths.leasePath, {
        ...resolveBetterSqliteNativeBindingOptions(),
        timeout: LEASE_BUSY_TIMEOUT_MS,
      });
      // Acquire while reads still release their shared locks. Enabling retained
      // locking first can leave two first-open schema readers waiting on each
      // other to upgrade. Once exclusive, retain that lock across the commit.
      database.exec("BEGIN EXCLUSIVE");
      database.pragma("locking_mode = EXCLUSIVE");
      const version = database.pragma("user_version", { simple: true });
      if (version !== 0 && version !== LEASE_DATABASE_VERSION) {
        throw new Error("The Poracode ownership lease uses an unsupported format.");
      }
      database.exec(
        "CREATE TABLE IF NOT EXISTS owner_epoch (generation TEXT NOT NULL); " +
          `PRAGMA user_version = ${LEASE_DATABASE_VERSION}`,
      );
      const lease = new HostOwnerLease(paths, database, kind);
      database.prepare("DELETE FROM owner_epoch").run();
      database.prepare("INSERT INTO owner_epoch(generation) VALUES (?)").run(lease.generation);
      database.exec("COMMIT");
      // EXCLUSIVE locking mode keeps the kernel lock after the commit, while
      // making the epoch durable. A crash releases the lock automatically.
      lease.writeRecord();
      HostOwnerLease.activeLeases.add(lease);
      return lease;
    } catch (error) {
      database?.close();
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        (error.code === "SQLITE_BUSY" || error.code === "SQLITE_LOCKED")
      )
        throw new HostRootInUseError(paths, readHostOwnerRecord(paths));
      throw error;
    }
  }

  get generation(): string {
    return this.record.generation;
  }
  get kind(): HostOwnerKind {
    return this.record.kind;
  }

  assertActive(generation = this.generation): void {
    this.nativeProfile?.assertActive();
    if (this.released || generation !== this.generation) {
      throw new Error("The Poracode owner generation is no longer active.");
    }
  }

  setPhase(phase: Exclude<HostOwnerPhase, "stopped">): void {
    this.assertActive();
    this.record = { ...this.record, phase };
    this.writeRecord();
  }

  release(): void {
    if (this.released) return;
    this.released = true;
    try {
      this.nativeProfile?.assertActive();
      this.record = { ...this.record, phase: "stopped" };
      this.writeRecord();
    } catch {
      // A stale discovery record is harmless: the kernel lease is authoritative.
    } finally {
      void this.database.close();
      HostOwnerLease.activeLeases.delete(this);
    }
  }

  private writeRecord(): void {
    writeFileAtomic(
      this.paths.ownerRecordPath,
      `${JSON.stringify({ ...this.record, managedHostProtocol: 1 }, null, 2)}\n`,
      {
        encoding: "utf8",
        mode: 0o600,
      },
    );
  }
}

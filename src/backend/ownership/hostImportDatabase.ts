import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import type Database from "better-sqlite3";
import { chmodSync, lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadBetterSqlite, resolveBetterSqliteNativeBindingOptions } from "@/host/db/nativeBinding";
import { tryResolveHostdBinary } from "@/shared/native/hostdBinary";
import { readAndValidateSchema } from "../executionCustody/schema";
import {
  EXECUTION_CUSTODY_DATABASE_FILE,
  EXECUTION_CUSTODY_DATABASE_FILES,
} from "./hostImportFiles";

const HELPER_MODE = "--offline-import-stdio";

function validateExecutionCustody(database: InstanceType<typeof Database>): void {
  if (readAndValidateSchema(database) === 0) {
    throw new Error("Execution custody database uses an unsupported schema version.");
  }
}

/** Close a delivered server snapshot in rollback-journal mode. */
export function checkpointImportSnapshot(path: string): void {
  const Database = loadBetterSqlite();
  const database = new Database(path, {
    ...resolveBetterSqliteNativeBindingOptions(),
    fileMustExist: true,
    timeout: 5_000,
  });
  try {
    if (database.pragma("journal_mode = DELETE", { simple: true }) !== "delete") {
      throw new Error("SQLite snapshot could not be checkpointed.");
    }
  } finally {
    database.close();
  }
}

/** Validate and close a delivered execution-custody snapshot. */
export function finalizeExecutionCustodySnapshot(path: string): void {
  const Database = loadBetterSqlite();
  const database = new Database(path, {
    ...resolveBetterSqliteNativeBindingOptions(),
    fileMustExist: true,
    timeout: 5_000,
  });
  try {
    validateExecutionCustody(database);
    if (database.pragma("journal_mode = DELETE", { simple: true }) !== "delete") {
      throw new Error("Execution custody snapshot could not be checkpointed.");
    }
  } finally {
    database.close();
  }
  chmodSync(path, 0o600);
}

export function executionCustodyFilePresent(source: string): boolean {
  try {
    const metadata = lstatSync(join(source, EXECUTION_CUSTODY_DATABASE_FILE));
    if (!metadata.isFile() || metadata.nlink !== 1 || metadata.size === 0) {
      throw new Error("Execution custody database must be a regular, independently copied file.");
    }
    return true;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

export function assertNoExecutionCustodyJournals(source: string): void {
  for (const name of EXECUTION_CUSTODY_DATABASE_FILES.slice(1)) {
    try {
      lstatSync(join(source, name));
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
        continue;
      }
      throw error;
    }
    throw new Error(
      `Offline backup still contains ${name}; stop its owner and create a consistent backup.`,
    );
  }
}

interface HelperResponse {
  readonly id?: unknown;
  readonly ok?: unknown;
  readonly result?: unknown;
  readonly error?: unknown;
  readonly event?: unknown;
}

interface PendingRequest {
  readonly timer: NodeJS.Timeout;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly onProgress?: (remainingPages: number, totalPages: number) => void;
}

interface BackupProgressMessage extends HelperResponse {
  readonly remaining?: unknown;
  readonly total?: unknown;
}

class OfflineImportHelper {
  private nextId = 0;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly exit: Promise<void>;
  private closed = false;
  private stderr = "";

  private constructor(private readonly child: ChildProcessWithoutNullStreams) {
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => this.onLine(line));
    child.stderr.on("data", (chunk: Buffer) => {
      if (this.stderr.length < 8_192)
        this.stderr += chunk.toString("utf8").slice(0, 8_192 - this.stderr.length);
    });
    this.exit = new Promise((resolve) => {
      child.once("close", (code, signal) => {
        this.closed = true;
        const detail = this.stderr.trim();
        const failure = new Error(
          `Native offline import helper exited (code ${String(code)}, signal ${String(signal)}).${detail ? ` ${detail}` : ""}`,
        );
        for (const request of this.pending.values()) request.reject(failure);
        this.pending.clear();
        resolve();
      });
    });
    for (const stream of [child.stdin, child.stdout, child.stderr])
      stream.on("error", (error: Error) => this.fail(error));
    lines.on("error", (error) => this.fail(error));
    child.once("error", (error) => this.fail(error));
  }

  static launch(): OfflineImportHelper {
    const binary = tryResolveHostdBinary();
    if (!binary) {
      throw new Error("poracode-hostd is required for offline database import.");
    }
    const child = spawn(binary, [HELPER_MODE], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    return new OfflineImportHelper(child);
  }

  request<T>(
    op: string,
    params: Readonly<Record<string, unknown>> = {},
    onProgress?: (remainingPages: number, totalPages: number) => void,
  ): Promise<T> {
    if (this.closed) return Promise.reject(new Error("Native offline import helper is closed."));
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      // Refresh only on actual backup progress. Large profiles may take
      // longer than one deadline without stalling.
      const timer = setTimeout(
        () => this.fail(new Error("Native offline import helper stopped responding.")),
        op === "close" ? 5000 : 120000,
      );
      timer.unref();
      this.pending.set(id, {
        timer,
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value as T);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
        ...(onProgress ? { onProgress } : {}),
      });
      this.child.stdin.write(`${JSON.stringify({ ...params, id, op })}\n`, (error) => {
        if (!error) return;
        this.fail(error);
      });
    });
  }

  async close(): Promise<void> {
    if (!this.closed) {
      try {
        await this.request("close");
      } catch {
        this.child.kill("SIGKILL");
      }
    }
    await this.exit;
  }

  private onLine(line: string): void {
    let message: HelperResponse;
    try {
      message = JSON.parse(line) as HelperResponse;
    } catch {
      this.fail(new Error("Native offline import helper returned invalid JSON."));
      return;
    }
    if (message.event === "progress") {
      const id = typeof message.id === "number" ? message.id : -1;
      try {
        const progress = message as BackupProgressMessage;
        if (typeof progress.remaining === "number" && typeof progress.total === "number") {
          const request = this.pending.get(id);
          request?.timer.refresh();
          request?.onProgress?.(progress.remaining, progress.total);
        }
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error(String(error)));
      }
      return;
    }
    const id = typeof message.id === "number" ? message.id : -1;
    const request = this.pending.get(id);
    if (!request) return;
    this.pending.delete(id);
    if (message.ok === true) request.resolve(message.result);
    else
      request.reject(
        new Error(
          typeof message.error === "string" ? message.error : "Native offline import failed.",
        ),
      );
  }

  private fail(error: Error): void {
    if (!this.closed) {
      this.closed = true;
      this.child.kill("SIGKILL");
    }
    for (const request of this.pending.values()) request.reject(error);
    this.pending.clear();
  }
}

interface OpenResult {
  readonly schemaVersion: number;
  readonly hasExecutionCustody: boolean;
}

/** A native helper owns and locks source SQLite files until close. */
export class OfflineImportDatabase {
  private constructor(
    private readonly helper: OfflineImportHelper,
    private readonly source: string,
    readonly schemaVersion: number,
    private readonly hasExecutionCustody: boolean,
  ) {}

  static async open(source: string, assertOwner: () => void): Promise<OfflineImportDatabase> {
    assertOwner();
    const helper = OfflineImportHelper.launch();
    try {
      const opened = await helper.request<OpenResult>("open", { source });
      assertOwner();
      if (
        !opened ||
        !Number.isInteger(opened.schemaVersion) ||
        opened.schemaVersion < 0 ||
        typeof opened.hasExecutionCustody !== "boolean"
      ) {
        throw new Error("Native offline import helper returned invalid database metadata.");
      }
      return new OfflineImportDatabase(
        helper,
        source,
        opened.schemaVersion,
        opened.hasExecutionCustody,
      );
    } catch (error) {
      await helper.close();
      throw error;
    }
  }

  async copyExecutionCustodyTo(destination: string, assertOwner: () => void): Promise<boolean> {
    if (!this.hasExecutionCustody) return false;
    assertOwner();
    await this.helper.request("backupExecutionCustody", { destination }, assertOwner);
    assertOwner();
    assertNoExecutionCustodyJournals(join(destination, ".."));
    return true;
  }

  async assertExecutionCustodyUnchanged(source: string, assertOwner: () => void): Promise<void> {
    assertOwner();
    if (source !== this.source) {
      throw new Error("Offline backup execution custody database changed during import.");
    }
    await this.helper.request("assertUnchanged");
    assertOwner();
  }

  async copyTo(
    destination: string,
    assertOwner: () => void,
    onProgress?: (completedPages: number, totalPages: number) => void,
  ): Promise<void> {
    assertOwner();
    await this.helper.request("backupState", { destination }, (remaining, total) => {
      assertOwner();
      onProgress?.(Math.max(0, total - remaining), total);
      assertOwner();
    });
    assertOwner();
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      try {
        lstatSync(`${destination}${suffix}`);
      } catch (error) {
        if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
          continue;
        }
        throw error;
      }
      throw new Error(`SQLite snapshot still contains ${suffix} bookkeeping.`);
    }
  }

  async close(): Promise<void> {
    await this.helper.close();
  }
}

import { awaitProcessTermination } from "@/shared/awaitProcessTermination";
import { isBloodHelperPath } from "@/shared/native/launchEnvironment";
import { LATEST_SCHEMA_VERSION } from "./databaseRegistry";
import { writerResponseLines } from "./writerResponseLines";
/**
 * Drive the Rust `native/hostdb-writer` child process: one-shot `--migrate`
 * runs and the long-lived `--serve` NDJSON RPC loop used by the Slice 5c
 * parity suite against the TypeScript oracle.
 */
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MAX_CAPTURE_BYTES = 256 * 1024 * 1024;

const thisDirectory =
  typeof __dirname !== "undefined" ? __dirname : dirname(fileURLToPath(import.meta.url));

export interface RustWriterHello {
  readonly helper: string;
  readonly helperVersion: string;
  readonly protocolVersion: number;
  readonly latestSchemaVersion: number;
  readonly registryDigest: string;
}

export interface RustWriterMigrateResult {
  readonly schemaVersion: number;
}

export interface RustWriterRpcError extends Error {
  code: string;
}

function nativeDirectory(): string {
  return resolve("native");
}

function executableName(): string {
  return process.platform === "win32" ? "poracode-hostdb-writer.exe" : "poracode-hostdb-writer";
}

function stagedTargetIds(): string[] {
  if (process.platform === "darwin") {
    // macOS helpers are staged as one universal binary; also accept the
    // per-arch ids so a hand-staged darwin-<arch> artifact resolves.
    return ["darwin-universal", `darwin-${process.arch}`];
  }
  if (process.platform === "win32") return [`win32-${process.arch}`];
  if (process.platform === "linux") return [`linux-${process.arch}`];
  return [`${process.platform}-${process.arch}`];
}

function packagedBinaryPaths(): string[] {
  // Packaged Electron layout: extraResources land in
  // <resources>/hostdb-writer/<platformDir>/<binary> beside the app.
  // `process.resourcesPath` is only set inside Electron, so this is empty
  // under plain Node/Bun.
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (!resourcesPath) return [];
  return stagedTargetIds().map((id) => join(resourcesPath, "hostdb-writer", id, executableName()));
}

/**
 * Install roots that can carry a staged `resources/hostdb-writer` tree. A
 * standalone server runs `<root>/lib/server.cjs` (or `<prefix>/current/lib`),
 * the source tree lives three ancestors below the repo root, and the bundled
 * Node sits at `<root>/runtime/node`. `process.cwd()` stays first so a launch
 * from the repo still prefers the checkout's staged artifact.
 */
function installRoots(): string[] {
  const roots = new Set<string>([resolve()]);
  const addAncestors = (start: string, depth: number): void => {
    let current = resolve(start);
    for (let index = 0; index <= depth; index += 1) {
      roots.add(current);
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  };
  addAncestors(thisDirectory, 4);
  addAncestors(dirname(process.execPath), 2);
  return [...roots];
}

function stagedResourceBinaryPaths(): string[] {
  const paths: string[] = [];
  for (const root of installRoots()) {
    for (const id of stagedTargetIds()) {
      paths.push(join(root, "resources", "hostdb-writer", id, executableName()));
    }
  }
  return paths;
}

function cargoTargetDirectory(): string {
  const targetDirectory = process.env.CARGO_TARGET_DIR?.trim();
  if (!targetDirectory) return join(nativeDirectory(), "target");
  return isAbsolute(targetDirectory)
    ? targetDirectory
    : resolve(nativeDirectory(), targetDirectory);
}

function repoDebugBinaryPath(): string {
  return join(cargoTargetDirectory(), "debug", executableName());
}

function candidateBinaryPaths(): string[] {
  // Dev cargo build first (freshest while iterating), then the staged
  // release artifact under resources/hostdb-writer/<target>/ (resolved from
  // the working directory, the module install root, or the bundled Node's
  // install root), then the packaged Electron resources copy. The
  // PORACODE_HOSTDB_WRITER_BIN override in resolveHostDbWriterBinary() still
  // wins over all of these.
  const debugBinary = repoDebugBinaryPath();
  return [debugBinary, ...stagedResourceBinaryPaths(), ...packagedBinaryPaths()];
}

function collectInputFiles(directory: string, files: string[]): void {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) collectInputFiles(fullPath, files);
    else if (entry.isFile()) files.push(fullPath);
  }
}

/**
 * True when the repo `native/target/debug` writer predates an input that
 * feeds it. Cargo fingerprints handle incremental builds, but this resolver
 * hands the executable to a long-lived test writer; without a freshness check
 * an edited crate could silently run an older binary. Only used for the repo
 * debug artifact: staged/packaged copies and the explicit env override are
 * authoritative as-is.
 */
function repoDebugBinaryIsStale(binaryPath: string): boolean {
  let binaryMtimeMs: number;
  try {
    binaryMtimeMs = statSync(binaryPath).mtimeMs;
  } catch {
    return false;
  }
  const inputs: string[] = [];
  const crateDirectory = join(nativeDirectory(), "hostdb-writer");
  collectInputFiles(join(crateDirectory, "src"), inputs);
  inputs.push(join(crateDirectory, "Cargo.toml"), join(crateDirectory, ".cargo", "config.toml"));
  for (const shared of ["Cargo.toml", "Cargo.lock", "rust-toolchain.toml"]) {
    inputs.push(join(nativeDirectory(), shared));
  }
  for (const input of inputs) {
    try {
      if (statSync(input).mtimeMs > binaryMtimeMs) return true;
    } catch {
      // Optional workspace files may be absent in a trimmed checkout.
    }
  }
  return false;
}

function buildWriterBinary(): string {
  const result = spawnSync("cargo", ["build", "--quiet", "-p", "poracode-hostdb-writer"], {
    cwd: nativeDirectory(),
    maxBuffer: MAX_CAPTURE_BYTES,
  });
  if (result.error)
    throw new Error(
      `Failed to run cargo for native/hostdb-writer: ${result.error.message}. ` +
        "Install the Rust toolchain or set PORACODE_HOSTDB_WRITER_BIN.",
    );
  if (result.status !== 0)
    throw new Error(
      `cargo build -p poracode-hostdb-writer failed (${String(result.status)}): ` +
        `${result.stderr?.toString("utf8") ?? ""}`,
    );
  for (const candidate of candidateBinaryPaths()) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    `cargo build completed but no writer binary was found at ${candidateBinaryPaths().join(", ")}. ` +
      "Set PORACODE_HOSTDB_WRITER_BIN to the built executable.",
  );
}

let resolvedBinary: string | undefined;

/** Resolve (building once if needed) the native writer executable. */
export function resolveHostDbWriterBinary(options?: { readonly resetCache?: boolean }): string {
  if (options?.resetCache) resolvedBinary = undefined;
  if (resolvedBinary) return resolvedBinary;
  const override = process.env.PORACODE_HOSTDB_WRITER_BIN?.trim();
  if (override && !isBloodHelperPath(override)) {
    if (!existsSync(override))
      throw new Error(
        `PORACODE_HOSTDB_WRITER_BIN points to a file that does not exist: ${override}`,
      );
    resolvedBinary = override;
    return resolvedBinary;
  }
  for (const candidate of candidateBinaryPaths()) {
    if (!existsSync(candidate)) continue;
    if (candidate === repoDebugBinaryPath() && repoDebugBinaryIsStale(candidate)) {
      resolvedBinary = buildWriterBinary();
      return resolvedBinary;
    }
    resolvedBinary = candidate;
    return resolvedBinary;
  }
  resolvedBinary = buildWriterBinary();
  return resolvedBinary;
}

/**
 * Non-throwing resolution for production startup: env override, then the
 * dev `native/target/debug` build, then the staged `resources/hostdb-writer/`
 * artifact, then the packaged Electron resources copy. Returns `undefined`
 * when no binary has been built/staged yet — unlike
 * `resolveHostDbWriterBinary()` it NEVER invokes `cargo build` at runtime.
 */
export function tryResolveHostDbWriterBinary(): string | undefined {
  const override = process.env.PORACODE_HOSTDB_WRITER_BIN?.trim();
  if (override && !isBloodHelperPath(override)) return existsSync(override) ? override : undefined;
  for (const candidate of candidateBinaryPaths()) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/** Run `poracode-hostdb-writer --migrate` synchronously against one database file. */
export function runRustDatabaseMigrateSync(binaryPath: string, dbPath: string): void {
  const result = spawnSync(binaryPath, ["--migrate", "--database", dbPath], {
    maxBuffer: MAX_CAPTURE_BYTES,
  });
  if (result.error)
    throw new Error(
      `Failed to run ${binaryPath} --migrate for database ${dbPath}: ${result.error.message}`,
    );
  if (result.status !== 0) {
    const stderr = result.stderr?.toString("utf8") ?? "";
    // Migration failures carry the in-process migrator's message; surface it
    // verbatim so callers see the same contract whichever engine ran.
    const migrationFailure = /^error\[migration-failed\]: (.+)$/m.exec(stderr);
    if (migrationFailure?.[1]) throw new Error(migrationFailure[1].trim());
    throw new Error(
      `poracode-hostdb-writer --migrate exited ${String(result.status)} for database ${dbPath}: ${stderr}`,
    );
  }
}

/** Read one binary's `--hello` handshake document. */
export function readHostDbWriterHelloFromBinary(binary: string): RustWriterHello {
  const result = spawnSync(binary, ["--hello"], { maxBuffer: MAX_CAPTURE_BYTES });
  if (result.error) throw new Error(`Failed to run ${binary}: ${result.error.message}`);
  if (result.status !== 0)
    throw new Error(
      `poracode-hostdb-writer --hello exited ${String(result.status)}: ${result.stderr?.toString("utf8") ?? ""}`,
    );
  return JSON.parse(result.stdout.toString("utf8")) as RustWriterHello;
}

/** Read the resolved binary's `--hello` handshake document. */
export function readHostDbWriterHello(): RustWriterHello {
  const binary = resolveHostDbWriterBinary();
  const result = spawnSync(binary, ["--hello"], { maxBuffer: MAX_CAPTURE_BYTES });
  if (result.error) throw new Error(`Failed to run ${binary}: ${result.error.message}`);
  if (result.status !== 0)
    throw new Error(
      `poracode-hostdb-writer --hello exited ${String(result.status)}: ${result.stderr?.toString("utf8") ?? ""}`,
    );
  return JSON.parse(result.stdout.toString("utf8")) as RustWriterHello;
}

/** Run the Rust migration engine (`--migrate`) against one database file. */
export function migrateDatabaseWithRustWriter(
  dbPath: string,
  dataDir?: string,
): RustWriterMigrateResult {
  const binary = resolveHostDbWriterBinary();
  const args = ["--migrate", "--database", dbPath];
  if (dataDir !== undefined) args.push("--data-dir", dataDir);
  const result = spawnSync(binary, args, { maxBuffer: MAX_CAPTURE_BYTES });
  if (result.error) throw new Error(`Failed to run ${binary}: ${result.error.message}`);
  if (result.status !== 0)
    throw new Error(
      `poracode-hostdb-writer --migrate exited ${String(result.status)}: ${result.stderr?.toString("utf8") ?? ""}`,
    );
  const stdout = result.stdout.toString("utf8").trim();
  if (!stdout) return { schemaVersion: LATEST_SCHEMA_VERSION };
  try {
    const parsed = JSON.parse(stdout) as { schemaVersion?: number };
    return { schemaVersion: parsed.schemaVersion ?? LATEST_SCHEMA_VERSION };
  } catch {
    return { schemaVersion: LATEST_SCHEMA_VERSION };
  }
}

export interface RustWriterBatchOperation {
  readonly op: string;
  readonly params?: Record<string, unknown>;
}

/**
 * Run a straight-line op sequence against `--batch` synchronously and return
 * each op's result. The synchronous dual-write harness cannot await the
 * long-lived client's promises, so it drives the same ops through this
 * one-shot batch transport (same binary, same connection lifecycle).
 */
export function runRustWriterBatchSync(
  dbPath: string,
  operations: readonly RustWriterBatchOperation[],
  dataDir?: string,
): unknown[] {
  const binary = resolveHostDbWriterBinary();
  const args = ["--batch", "--database", dbPath];
  if (dataDir !== undefined) args.push("--data-dir", dataDir);
  const input =
    operations
      .map((operation, index) =>
        JSON.stringify({ id: index + 1, op: operation.op, params: operation.params ?? {} }),
      )
      .join("\n") + "\n";
  const result = spawnSync(binary, args, { input, maxBuffer: MAX_CAPTURE_BYTES });
  if (result.error) throw new Error(`Failed to run ${binary}: ${result.error.message}`);
  if (result.status !== 0)
    throw new Error(
      `poracode-hostdb-writer --batch exited ${String(result.status)}: ${result.stderr?.toString("utf8") ?? ""}`,
    );
  const results: unknown[] = [];
  for (const line of result.stdout.toString("utf8").split("\n")) {
    if (!line.trim()) continue;
    const parsed = JSON.parse(line) as {
      ok?: boolean;
      result?: unknown;
      error?: { code?: string; message?: string };
    };
    if (!parsed.ok) {
      const error = new Error(
        parsed.error?.message ?? "hostdb writer batch operation failed",
      ) as RustWriterRpcError;
      error.code = parsed.error?.code ?? "error";
      throw error;
    }
    results.push(parsed.result ?? null);
  }
  return results;
}

interface PendingRequest {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
}

/**
 * Long-lived `--serve` NDJSON client. Requests are
 * `{"id": n, "op": "...", "params": {...}}` lines; responses arrive as
 * `{"id": n, "ok": true, "result": ...}` or a typed error object.
 */
export class RustHostDbWriterClient {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #pending = new Map<number, PendingRequest>();
  #nextId = 1;
  #exitPromise: Promise<{ readonly code: number | null; readonly signal: string | null }>;
  #stderr = "";
  #shutdownPromise?: Promise<void>;

  constructor(dbPath: string, dataDir?: string, options?: { readonly binaryPath?: string }) {
    const binary = options?.binaryPath ?? resolveHostDbWriterBinary();
    const args = ["--serve", "--database", dbPath];
    if (dataDir !== undefined) args.push("--data-dir", dataDir);
    this.#child = spawn(binary, args, { stdio: ["pipe", "pipe", "pipe"] });
    // A writer exiting between write and EOF can emit EPIPE in addition to
    // the per-write callback. The exit handler rejects outstanding requests.
    this.#child.stdin.on("error", () => undefined);
    this.#exitPromise = new Promise((resolveExit) => {
      this.#child.once("error", (error) => {
        if (this.#child.pid !== undefined) return;
        resolveExit({ code: null, signal: null });
        for (const pending of this.#pending.values()) pending.reject(error);
        this.#pending.clear();
      });
      this.#child.once("exit", (code, signal) => {
        resolveExit({ code, signal });
        for (const [id, pending] of this.#pending) {
          pending.reject(
            new Error(
              `poracode-hostdb-writer exited (code ${String(code)}) with request ${id} in flight` +
                (this.#stderr ? `: ${this.#stderr}` : ""),
            ),
          );
        }
        this.#pending.clear();
      });
    });
    this.#child.stderr.setEncoding("utf8");
    this.#child.stderr.on("data", (chunk: string) => {
      this.#stderr = (this.#stderr + chunk).slice(-8192);
    });
    this.#child.stdout.setEncoding("utf8");
    this.#child.stdout.on(
      "data",
      writerResponseLines((line) => this.#handleLine(line)),
    );
  }

  #handleLine(line: string): void {
    let parsed: {
      id?: number;
      ok?: boolean;
      result?: unknown;
      error?: { code?: string; message?: string };
    };
    try {
      parsed = JSON.parse(line) as typeof parsed;
    } catch {
      return;
    }
    const id = parsed.id;
    if (typeof id !== "number") return;
    const pending = this.#pending.get(id);
    if (!pending) return;
    this.#pending.delete(id);
    if (parsed.ok) {
      pending.resolve(parsed.result ?? null);
    } else {
      const message = parsed.error?.message ?? "hostdb writer request failed";
      const error = new Error(message) as RustWriterRpcError;
      error.code = parsed.error?.code ?? "error";
      pending.reject(error);
    }
  }

  /** Send one typed RPC request and await its result. */
  exec(op: string, params: Record<string, unknown> = {}): Promise<unknown> {
    if (
      this.#shutdownPromise ||
      this.#child.pid === undefined ||
      this.#child.exitCode !== null ||
      this.#child.signalCode !== null ||
      this.#child.killed
    ) {
      return Promise.reject(new Error("poracode-hostdb-writer process is not running"));
    }
    const id = this.#nextId;
    this.#nextId += 1;
    const promise = new Promise<unknown>((resolvePromise, rejectPromise) => {
      this.#pending.set(id, { resolve: resolvePromise, reject: rejectPromise });
    });
    const line = `${JSON.stringify({ id, op, params })}\n`;
    this.#child.stdin.write(line, (error) => {
      if (error) {
        const pending = this.#pending.get(id);
        if (pending) {
          this.#pending.delete(id);
          pending.reject(error instanceof Error ? error : new Error(String(error)));
        }
      }
    });
    return promise;
  }

  /** Ask the process to shut down and await its clean exit. */
  shutdown(): Promise<void> {
    return (this.#shutdownPromise ??= this.#shutdown());
  }

  async #shutdown(): Promise<void> {
    if (this.#child.exitCode !== null || this.#child.signalCode !== null) return;
    // EOF also requests a clean checkpoint. Queue it immediately so a lost
    // reply cannot keep both sides waiting forever.
    void this.exec("shutdown", {}).catch(() => undefined);
    this.#child.stdin.end();
    const exited = await new Promise<boolean>((resolveExit) => {
      const timer = setTimeout(() => resolveExit(false), 15_000);
      void this.#exitPromise.then(() => {
        clearTimeout(timer);
        resolveExit(true);
      });
    });
    if (!exited) {
      await awaitProcessTermination(this.#child);
      throw new Error("poracode-hostdb-writer did not exit after shutdown");
    }
  }
}

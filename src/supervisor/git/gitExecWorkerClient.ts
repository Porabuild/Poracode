import { spawn, spawnSync, type ChildProcessByStdio } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve as resolvePath } from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { GitHelperIdleRetireController, terminateGitHelperChild } from "./gitHelperIdle";
import { nativeGitHelperBinaryPath, nativeGitHelperTargetId } from "./gitNativeHelperClient";
import {
  GIT_HELPER_BINARY_NAME,
  type GitHelperHello,
  isCompatibleGitHelperHello,
} from "./gitNativeHelperProtocol";

export interface GitExecWorkerRequest {
  readonly id: number;
  readonly kind: "exec";
  readonly command: string;
  readonly args: string[];
  readonly cwd: string;
  readonly env: Record<string, string | null>;
  readonly timeout: number;
  readonly maxBuffer: number;
  readonly input?: string;
}

export interface GitExecWorkerCancel {
  readonly id: number;
  readonly kind: "cancel";
}

export type GitExecWorkerInbound = GitExecWorkerRequest | GitExecWorkerCancel;

export type GitExecWorkerResponse =
  | {
      readonly id: number;
      readonly ok: true;
      readonly stdout: string;
      readonly stderr: string;
    }
  | {
      readonly id: number;
      readonly ok: false;
      readonly message: string;
      readonly name?: string;
      readonly code?: string | number | null;
      readonly signal?: NodeJS.Signals | null;
      readonly killed?: boolean;
      readonly stdout: string;
      readonly stderr: string;
    };

function moduleDirectory(): string {
  return typeof __dirname !== "undefined" ? __dirname : dirname(fileURLToPath(import.meta.url));
}

let binaryPathOverrideForTests: string | undefined;

export function setGitExecWorkerPathForTests(path: string | undefined): void {
  binaryPathOverrideForTests = path;
}

/**
 * Resolve the persistent `poracode-git-helper` binary: test override, then the
 * staged `resources/wsl-helpers` / `PORACODE_GIT_HELPER_BIN` path from
 * `nativeGitHelperBinaryPath`, then cargo `target/{debug,release}` fallbacks
 * for bare `vitest` / CLI runs. Returns `undefined` when no binary exists.
 * Candidates must also pass the cached `--hello` compatibility probe
 * (`helperVersion >= 0.7.0`, exact protocol) so watcher/status paths reject
 * stale helpers instead of spawning them. The test override keeps its
 * existence-only check so unit tests stay fast, and there is no VITEST
 * safeguard here: project watchers run their real-helper integration tests
 * under Vitest through this resolution.
 */
export function resolveGitNativeHelperBinary(): string | undefined {
  if (binaryPathOverrideForTests !== undefined) {
    return existsSync(binaryPathOverrideForTests) ? binaryPathOverrideForTests : undefined;
  }
  if (process.env.PORACODE_DISABLE_GIT_HELPER === "1") return undefined;
  // An explicit binary is authoritative: never silently use a different
  // helper when it is incompatible. Otherwise probe candidates in priority
  // order so a stale staged bundle cannot mask a freshly built target.
  const explicit = process.env.PORACODE_GIT_HELPER_BIN?.trim();
  const candidates = explicit ? [explicit] : gitNativeHelperBinaryCandidates();
  return candidates.find((candidate) => existsSync(candidate) && isCompatibleExecHelper(candidate));
}

/**
 * Every place this host may keep a helper, highest priority first. Explicit
 * `PORACODE_GIT_HELPER_BIN` wins over staged bundles, followed by the staged
 * target and repo-local Cargo outputs.
 */
export function gitNativeHelperBinaryCandidates(): string[] {
  if (process.env.PORACODE_DISABLE_GIT_HELPER === "1") return [];
  const exe =
    process.platform === "win32" ? `${GIT_HELPER_BINARY_NAME}.exe` : GIT_HELPER_BINARY_NAME;
  const candidates: string[] = [];
  const envOverride = process.env.PORACODE_GIT_HELPER_BIN?.trim();
  if (envOverride) candidates.push(envOverride);
  const staged = nativeGitHelperBinaryPath();
  if (staged) candidates.push(staged);
  const directory = moduleDirectory();
  const targetId = nativeGitHelperTargetId();
  if (targetId) {
    candidates.push(
      resolvePath(directory, "../../../resources/wsl-helpers/git-helper", targetId, exe),
    );
  }
  for (const base of [
    resolvePath(directory, "../../../native/target"),
    resolvePath(directory, "../../../native/git-helper/target"),
  ]) {
    candidates.push(join(base, "debug", exe), join(base, "release", exe));
  }
  return [...new Set(candidates)];
}

/** Run one `--hello` handshake. Missing, crashing, or older helpers yield undefined. */
export function probeGitHelperHello(path: string): GitHelperHello | undefined {
  const result = spawnSync(path, ["--hello"], {
    encoding: "utf8",
    timeout: 5_000,
    windowsHide: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (result.error || result.status !== 0 || typeof result.stdout !== "string") return undefined;
  try {
    const parsed: unknown = JSON.parse(result.stdout.trim());
    return isCompatibleGitHelperHello(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `--exec-v1` compatibility cache keyed by binary path. The probe forks a
 * process, so every hot-path exec must reuse the first answer for a path.
 */
const execHelperCompatibility = new Map<string, boolean>();

function isCompatibleExecHelper(path: string): boolean {
  const cached = execHelperCompatibility.get(path);
  if (cached !== undefined) return cached;
  const compatible = probeGitHelperHello(path) !== undefined;
  execHelperCompatibility.set(path, compatible);
  return compatible;
}

function resolveGitNativeHelperBinaryForExec(): string | undefined {
  // Unit tests stub the exec boundary at `execFile`; routing them through a
  // resolved helper would bypass those stubs. Tests opt in to the real helper
  // via setGitExecWorkerPathForTests or PORACODE_GIT_HELPER_BIN.
  if (
    process.env.VITEST &&
    binaryPathOverrideForTests === undefined &&
    !process.env.PORACODE_GIT_HELPER_BIN?.trim()
  ) {
    return undefined;
  }
  if (binaryPathOverrideForTests !== undefined) {
    return existsSync(binaryPathOverrideForTests) &&
      isCompatibleExecHelper(binaryPathOverrideForTests)
      ? binaryPathOverrideForTests
      : undefined;
  }
  if (process.env.PORACODE_DISABLE_GIT_HELPER === "1") return undefined;
  // An explicit binary is the caller's choice: never silently use a different
  // helper when it is incompatible. Otherwise probe candidates in priority
  // order so a stale staged bundle cannot mask a freshly built target.
  const explicit = process.env.PORACODE_GIT_HELPER_BIN?.trim();
  const candidates = explicit ? [explicit] : gitNativeHelperBinaryCandidates();
  return candidates.find((candidate) => existsSync(candidate) && isCompatibleExecHelper(candidate));
}

interface PendingGitExec {
  readonly resolve: (result: { stdout: string; stderr: string }) => void;
  readonly reject: (error: Error) => void;
  readonly maxBuffer: number;
  readonly requestLineBytes: number;
  readonly cleanupAbort?: () => void;
}

function createAbortedError(): Error {
  const error = new Error("The operation was aborted") as Error & {
    code?: string;
  };
  error.name = "AbortError";
  error.code = "ABORT_ERR";
  return error;
}

type HelperChild = ChildProcessByStdio<Writable, Readable, null>;

/** Base ceiling for one helper stdout line, raised by pending request headroom. */
const MAX_STDOUT_LINE_BYTES = 64 * 1024 * 1024;
/** Bytes reserved for the JSON envelope, id, message and property names. */
const RESPONSE_LINE_ENVELOPE_BYTES = 4 * 1024 * 1024;
/** Must match `MAX_LINE_BYTES` in native/git-helper/src/exec_server.rs. */
const MAX_REQUEST_LINE_BYTES = 16 * 1024 * 1024;

/**
 * Worst-case JSON expansion per payload byte: every control byte serializes as
 * `\u0000` (6 ASCII bytes), while invalid UTF-8 becomes one 3-byte replacement
 * character. Verbose helpers therefore emit at most six characters per byte.
 */
const JSON_ESCAPE_EXPANSION = 6;
/**
 * `--exec-v1` failures carry stdout, stderr, and (for a non-zero exit) a
 * message that echoes stderr again, so one request can produce three full
 * `maxBuffer` payloads. Current helpers truncate the echoed stderr to a
 * bounded preview, but budget for three copies so any 0.7.0 helper that
 * echoes the full stderr stays compatible.
 */
const RESPONSE_PAYLOAD_COPIES = 3;

/**
 * Largest helper response line one exec can legitimately produce. A response
 * echoes `maxBuffer`-sized stdout, the stderr field, and the stderr inside a
 * failure message; each is JSON-escaped. Timeout/failure messages also echo
 * the request's command and args (`requestLineBytes`). Requests with a small
 * maxBuffer keep the base cap.
 */
export function gitExecResponseLineCap(maxBuffer: number, requestLineBytes = 0): number {
  const escapedPayload =
    maxBuffer * RESPONSE_PAYLOAD_COPIES * JSON_ESCAPE_EXPANSION +
    requestLineBytes * JSON_ESCAPE_EXPANSION;
  return Math.max(MAX_STDOUT_LINE_BYTES, escapedPayload) + RESPONSE_LINE_ENVELOPE_BYTES;
}

class GitExecWorkerClient {
  private child: HelperChild | null = null;
  private childBinaryPath: string | undefined;
  /** Incomplete line fragments, newest last. Never joins until a line is whole. */
  private stdoutChunks: string[] = [];
  private stdoutChunkChars = 0;
  private nextId = 1;
  private readonly pending = new Map<number, PendingGitExec>();
  private readonly idleRetire = new GitHelperIdleRetireController<HelperChild>();
  private disabled = false;

  canOffload(): boolean {
    return !this.disabled && resolveGitNativeHelperBinaryForExec() !== undefined;
  }

  exec(input: {
    command: string;
    args: string[];
    cwd: string;
    env: Record<string, string | undefined>;
    timeout: number;
    maxBuffer: number;
    stdinInput?: string;
    signal?: AbortSignal;
  }): Promise<{ stdout: string; stderr: string }> | null {
    if (input.signal?.aborted) {
      return Promise.reject(createAbortedError());
    }
    const child = this.ensureProcess();
    if (!child) return null;
    this.idleRetire.clear();

    const id = this.nextId++;
    const env: Record<string, string | null> = {};
    for (const [key, value] of Object.entries(input.env)) {
      env[key] = value ?? null;
    }
    const payload = `${JSON.stringify({
      id,
      kind: "exec",
      command: input.command,
      args: input.args,
      cwd: input.cwd,
      env,
      timeout: input.timeout,
      maxBuffer: input.maxBuffer,
      ...(input.stdinInput !== undefined ? { input: input.stdinInput } : {}),
    } satisfies GitExecWorkerRequest)}\n`;
    // The helper cannot always recover the id from a request line over its
    // 16 MiB cap, and answers an id this client does not know. Reject here so
    // the caller's promise settles instead of waiting for an unanswered id.
    const payloadBytes = Buffer.byteLength(payload, "utf8");
    if (payloadBytes > MAX_REQUEST_LINE_BYTES) {
      this.updateChildRef();
      return Promise.reject(
        new Error(
          `Git execution request exceeded the helper's ${MAX_REQUEST_LINE_BYTES}-byte request limit (${payloadBytes} bytes).`,
        ),
      );
    }

    return new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
      let cleanupAbort: (() => void) | undefined;
      if (input.signal) {
        const onAbort = () => {
          const entry = this.pending.get(id);
          if (!entry) return;
          this.pending.delete(id);
          this.updateChildRef();
          this.post({ id, kind: "cancel" });
          reject(createAbortedError());
        };
        input.signal.addEventListener("abort", onAbort, { once: true });
        cleanupAbort = () => input.signal?.removeEventListener("abort", onAbort);
      }

      this.pending.set(id, {
        resolve,
        reject,
        maxBuffer: input.maxBuffer,
        requestLineBytes: payloadBytes,
        ...(cleanupAbort ? { cleanupAbort } : {}),
      });
      this.updateChildRef();

      try {
        child.stdin.write(payload);
      } catch (error) {
        this.pending.delete(id);
        cleanupAbort?.();
        this.updateChildRef();
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  async dispose(): Promise<void> {
    this.idleRetire.clear();
    const child = this.child;
    this.child = null;
    this.childBinaryPath = undefined;
    this.resetStdoutBuffer();
    this.rejectAll(new Error("Git execution worker disposed."));
    await Promise.all([
      ...(child ? [terminateGitHelperChild(child)] : []),
      this.idleRetire.disposeRetiring(),
    ]);
  }

  private ensureProcess(): HelperChild | null {
    if (this.disabled) return null;
    const binaryPath = resolveGitNativeHelperBinaryForExec();
    if (!binaryPath) {
      if (this.child && this.pending.size === 0) {
        this.idleRetire.clear();
        const stale = this.child;
        this.child = null;
        this.childBinaryPath = undefined;
        this.resetStdoutBuffer();
        this.idleRetire.retireNow(stale);
      }
      return null;
    }
    if (
      this.child &&
      this.childBinaryPath === binaryPath &&
      this.child.exitCode === null &&
      !this.child.killed
    ) {
      return this.child;
    }
    if (this.child) {
      this.idleRetire.clear();
      const stale = this.child;
      this.child = null;
      this.childBinaryPath = undefined;
      this.resetStdoutBuffer();
      // This child can no longer answer its requests. Settle them here because
      // its own close/error handlers stand down once `this.child` changes.
      this.rejectAll(new Error("Git execution helper was replaced."));
      try {
        stale.stdin.end();
      } catch {
        // Ignore shutdown races.
      }
      try {
        stale.kill();
      } catch {
        // Already exited.
      }
    }
    try {
      const child = spawn(binaryPath, ["--exec-v1"], {
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
      }) as HelperChild;
      child.unref();
      this.resetStdoutBuffer();
      this.child = child;
      this.childBinaryPath = binaryPath;

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        // A killed helper can still flush buffered chunks after its
        // replacement starts. Only the owning child may feed the shared line
        // buffer, or stale bytes would corrupt the next response.
        if (this.child === child) this.handleStdoutChunk(chunk);
      });
      child.stdin.on("error", () => {
        // Handled by process close/error rejection.
      });
      child.on("error", (error) => {
        if (this.child === child) {
          this.idleRetire.clear();
          this.child = null;
          this.childBinaryPath = undefined;
          this.resetStdoutBuffer();
          this.rejectAll(error instanceof Error ? error : new Error(String(error)));
        }
      });
      child.on("close", (code) => {
        if (this.child === child) {
          this.idleRetire.clear();
          this.child = null;
          this.childBinaryPath = undefined;
          this.resetStdoutBuffer();
          this.rejectAll(new Error(`Git execution worker exited (${code}).`));
        }
      });
      return child;
    } catch {
      this.disabled = true;
      return null;
    }
  }

  private handleStdoutChunk(chunk: string): void {
    // S3: scan only the newly arrived chunk. A complete line joins the pending
    // fragments once; an unterminated line keeps its chunks unjoined, so a
    // 20 MiB response is linear instead of quadratic.
    if (chunk.indexOf("\n") === -1) {
      const cap = this.stdoutLineCap();
      if (this.stdoutChunkChars + chunk.length > cap) {
        const error = new Error(
          `Git execution helper stdout line exceeded ${cap} bytes; restarting helper.`,
        );
        this.idleRetire.clear();
        const child = this.child;
        this.child = null;
        this.childBinaryPath = undefined;
        this.resetStdoutBuffer();
        this.rejectAll(error);
        try {
          child?.kill();
        } catch {
          // Already exited.
        }
        return;
      }
      this.stdoutChunks.push(chunk);
      this.stdoutChunkChars += chunk.length;
      return;
    }

    let start = 0;
    for (;;) {
      const newlineIdx = chunk.indexOf("\n", start);
      if (newlineIdx === -1) break;
      const fragment = chunk.slice(start, newlineIdx);
      const rawLine = (
        this.stdoutChunks.length ? this.stdoutChunks.join("") + fragment : fragment
      ).trim();
      this.resetStdoutBuffer();
      start = newlineIdx + 1;
      if (!rawLine) continue;
      this.handleResponseLine(rawLine);
    }
    const remainder = chunk.slice(start);
    if (remainder.length > 0) {
      this.stdoutChunks.push(remainder);
      this.stdoutChunkChars += remainder.length;
    }
  }

  private handleResponseLine(rawLine: string): void {
    let response: GitExecWorkerResponse;
    try {
      response = JSON.parse(rawLine) as GitExecWorkerResponse;
    } catch {
      return;
    }
    const entry = this.pending.get(response.id);
    if (!entry) return;
    this.pending.delete(response.id);
    entry.cleanupAbort?.();
    this.updateChildRef();
    if (response.ok) {
      entry.resolve({ stdout: response.stdout, stderr: response.stderr });
      return;
    }
    const error = new Error(response.message) as Error & {
      code?: string | number | null;
      signal?: NodeJS.Signals | null;
      killed?: boolean;
      stdout?: string;
      stderr?: string;
    };
    if (response.name) error.name = response.name;
    if (response.code !== undefined) error.code = response.code;
    if (response.signal !== undefined) error.signal = response.signal;
    if (response.killed !== undefined) error.killed = response.killed;
    error.stdout = response.stdout;
    error.stderr = response.stderr;
    entry.reject(error);
  }

  private resetStdoutBuffer(): void {
    this.stdoutChunks.length = 0;
    this.stdoutChunkChars = 0;
  }

  private stdoutLineCap(): number {
    let cap = MAX_STDOUT_LINE_BYTES;
    for (const entry of this.pending.values()) {
      cap = Math.max(cap, gitExecResponseLineCap(entry.maxBuffer, entry.requestLineBytes));
    }
    return cap;
  }

  private post(message: GitExecWorkerInbound): void {
    try {
      this.child?.stdin.write(`${JSON.stringify(message)}\n`);
    } catch {
      // Process close path rejects pending jobs.
    }
  }

  private scheduleIdleRetire(): void {
    this.idleRetire.schedule(
      () => this.child !== null && this.pending.size === 0 && !this.disabled,
      () => {
        const retiring = this.child;
        if (!retiring) return null;
        this.child = null;
        this.childBinaryPath = undefined;
        this.resetStdoutBuffer();
        return retiring;
      },
    );
  }

  private updateChildRef(): void {
    if (!this.child) return;
    if (this.pending.size > 0) {
      this.idleRetire.clear();
      this.child.ref();
    } else {
      this.child.unref();
      this.scheduleIdleRetire();
    }
  }

  private rejectAll(error: Error): void {
    for (const [, entry] of this.pending) {
      entry.cleanupAbort?.();
      entry.reject(error);
    }
    this.pending.clear();
  }
}

const gitExecWorkerClient = new GitExecWorkerClient();

export function execGitOnWorkerThread(input: {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  timeout: number;
  maxBuffer: number;
  stdinInput?: string;
  signal?: AbortSignal;
}): Promise<{ stdout: string; stderr: string }> | null {
  return gitExecWorkerClient.exec(input);
}

export async function disposeGitExecWorker(): Promise<void> {
  await gitExecWorkerClient.dispose();
}

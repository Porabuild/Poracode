import { createHash } from "node:crypto";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createReadStream, lstatSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { createInterface, type Interface } from "node:readline";
import {
  BLOOD_FRONTEND_HANDSHAKE_TIMEOUT_MS,
  BLOOD_FRONTEND_HELLO_TIMEOUT_MS,
  BLOOD_FRONTEND_MAX_BYTES,
  BLOOD_FRONTEND_PROTOCOL_VERSION,
  BLOOD_FRONTEND_STABILITY_WINDOW_MS,
  bloodFrontendBinaryName,
  bloodFrontendCandidateTargets,
  bloodFrontendHelloSchema,
  bloodFrontendManifestSchema,
  bloodFrontendReadyMessageSchema,
  isCompatibleBloodFrontendHello,
  type BloodFrontendHello,
} from "@/shared/bloodFrontend";
import type {
  ExperimentalRuntime,
  FrontendFallbackReason,
  FrontendRuntime,
} from "@/shared/experimentalRuntime";
import type { HostOwnerLease } from "@/shared/hostOwnership/hostOwnerLease";
import { attachChildProcessTreeCleanup, terminateChildProcessTree } from "@/shared/processTree";

const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_HELLO_STDOUT_BYTES = 64 * 1024;
const MAX_HANDSHAKE_STDOUT_BYTES = 64 * 1024;
const MAX_STDERR_TAIL_CHARS = 2048;
const DEFAULT_DISPOSE_GRACE_MS = 1500;
const KILL_HARD_WAIT_MS = 500;

export interface BloodFrontendRuntimeStatus {
  readonly frontendAvailable: boolean;
  readonly requestedFrontend: FrontendRuntime;
  readonly activeFrontend: FrontendRuntime;
  readonly frontendEnvironmentOverride: boolean;
  readonly frontendFallbackReason?: FrontendFallbackReason;
  readonly frontendFallbackDetail?: string;
  readonly frontendVersion?: string;
}

export interface BloodFrontendFallbackEvent {
  readonly reason: FrontendFallbackReason;
  readonly detail: string;
  readonly afterReady: boolean;
}

export interface LaunchBloodFrontendOptions {
  readonly ownerLease: {
    readonly generation: string;
    readonly paths: Pick<HostOwnerLease["paths"], "profileNamespace">;
    assertActive(): void;
  };
  readonly rootDir: string;
  readonly channel: string;
  readonly assignWindowsJobPid?: (pid: number) => Promise<void>;
  readonly onFallback?: (event: BloodFrontendFallbackEvent) => void;
  readonly onCleanExit?: () => void;
}

export type LaunchBloodFrontendResult =
  | { readonly launched: true; readonly pid?: number }
  | {
      readonly launched: false;
      readonly reason?: FrontendFallbackReason;
      readonly detail?: string;
    };

export type HelloExecFn = (binaryPath: string, timeoutMs: number) => Promise<{ stdout: string }>;

export interface ResolveDesktopBloodFrontendOptions {
  readonly resourcesDir: string;
  readonly savedBloodFrontend: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly helloTimeoutMs?: number;
  readonly handshakeTimeoutMs?: number;
  readonly stabilityWindowMs?: number;
  readonly disposeGraceMs?: number;
  readonly spawnProcess?: typeof spawn;
  readonly execHello?: HelloExecFn;
  readonly now?: () => number;
}

interface BinaryLocationFailure {
  readonly ok: false;
  readonly reason: FrontendFallbackReason;
  readonly detail: string;
}

interface BinaryLocationSuccess {
  readonly ok: true;
  readonly binaryPath: string;
  readonly manifestVersion?: string;
}

type BinaryLocationResult = BinaryLocationFailure | BinaryLocationSuccess;

type HelloProbeResult =
  | { readonly ok: true; readonly hello: BloodFrontendHello }
  | { readonly ok: false; readonly reason: FrontendFallbackReason; readonly detail: string };

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("code" in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" || typeof code === "number" ? String(code) : undefined;
}

function summarizeStderr(stderrTail: string): string | undefined {
  const compact = stderrTail.trim().replace(/\s+/g, " ");
  if (!compact) return undefined;
  return compact.length > 240 ? `${compact.slice(0, 237)}...` : compact;
}

function formatExitDetail(
  code: number | null,
  signal: NodeJS.Signals | null,
  stderrTail: string,
  duringStabilityWindow: boolean,
): string {
  const exitPart =
    code !== null
      ? `exited with code ${code}`
      : signal !== null
        ? `terminated by signal ${signal}`
        : "exited unexpectedly";
  const prefix = duringStabilityWindow
    ? `Blood Frontend ${exitPart} during startup stability window.`
    : `Blood Frontend ${exitPart}.`;
  const tail = summarizeStderr(stderrTail);
  return tail ? `${prefix} ${tail}` : prefix;
}

function defaultExecHello(binaryPath: string, timeoutMs: number): Promise<{ stdout: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = execFile(
      binaryPath,
      ["--hello"],
      {
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        maxBuffer: MAX_HELLO_STDOUT_BYTES,
        windowsHide: true,
        encoding: "utf8",
      },
      (error, stdout) => {
        if (error) {
          rejectPromise(error);
          return;
        }
        resolvePromise({ stdout });
      },
    );
    attachChildProcessTreeCleanup(child);
  });
}

async function sha256File(filePath: string): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", rejectPromise);
    stream.on("end", () => resolvePromise(hash.digest("hex")));
  });
}

function verifyEnvOverrideBinary(rawPath: string): BinaryLocationResult {
  const trimmed = rawPath.trim();
  let lstat: ReturnType<typeof lstatSync>;
  try {
    lstat = lstatSync(trimmed);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return {
        ok: false,
        reason: "missing",
        detail: "PORACODE_BLOOD_FRONTEND_BIN target does not exist.",
      };
    }
    return {
      ok: false,
      reason: "invalid",
      detail: "PORACODE_BLOOD_FRONTEND_BIN could not be inspected.",
    };
  }

  let stat: ReturnType<typeof statSync>;
  try {
    stat = lstat.isSymbolicLink() ? statSync(trimmed) : lstat;
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return {
        ok: false,
        reason: "missing",
        detail: "PORACODE_BLOOD_FRONTEND_BIN symlink target does not exist.",
      };
    }
    return {
      ok: false,
      reason: "invalid",
      detail: "PORACODE_BLOOD_FRONTEND_BIN target could not be inspected.",
    };
  }

  if (!stat.isFile()) {
    return {
      ok: false,
      reason: "invalid",
      detail: "PORACODE_BLOOD_FRONTEND_BIN must point to a regular file.",
    };
  }
  if (stat.size <= 0 || stat.size > BLOOD_FRONTEND_MAX_BYTES) {
    return {
      ok: false,
      reason: "invalid",
      detail: "PORACODE_BLOOD_FRONTEND_BIN file size is out of bounds.",
    };
  }
  return { ok: true, binaryPath: resolve(trimmed) };
}

function parseSafeRelativeSegments(rawRelativePath: string): string[] | null {
  if (!rawRelativePath || rawRelativePath.includes("\0")) return null;
  if (
    isAbsolute(rawRelativePath) ||
    rawRelativePath.startsWith("/") ||
    rawRelativePath.startsWith("\\") ||
    /^[a-zA-Z]:/.test(rawRelativePath)
  ) {
    return null;
  }
  const segments = rawRelativePath.split(/[\\/]/);
  if (segments.length === 0) return null;
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") return null;
  }
  return segments;
}

async function verifyStagedBinary(
  resourcesDir: string,
  platform: NodeJS.Platform,
  arch: string,
): Promise<BinaryLocationResult> {
  const root = resolve(resourcesDir, "blood-frontend");
  let rootStat: ReturnType<typeof lstatSync>;
  try {
    rootStat = lstatSync(root);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return { ok: false, reason: "missing", detail: "Blood Frontend bundle is not present." };
    }
    return {
      ok: false,
      reason: "invalid",
      detail: "Blood Frontend bundle directory could not be inspected.",
    };
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return {
      ok: false,
      reason: "invalid",
      detail: "Blood Frontend bundle root must be a regular directory.",
    };
  }

  const manifestPath = join(root, "manifest.json");
  let manifestStat: ReturnType<typeof lstatSync>;
  try {
    manifestStat = lstatSync(manifestPath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return { ok: false, reason: "missing", detail: "Blood Frontend manifest.json is missing." };
    }
    return {
      ok: false,
      reason: "invalid",
      detail: "Blood Frontend manifest.json could not be inspected.",
    };
  }
  if (
    manifestStat.isSymbolicLink() ||
    !manifestStat.isFile() ||
    manifestStat.size <= 0 ||
    manifestStat.size > MAX_MANIFEST_BYTES
  ) {
    return {
      ok: false,
      reason: "invalid",
      detail: "Blood Frontend manifest.json is invalid.",
    };
  }

  let parsedManifestJson: unknown;
  try {
    parsedManifestJson = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch {
    return {
      ok: false,
      reason: "invalid",
      detail: "Blood Frontend manifest.json is not valid JSON.",
    };
  }

  const manifestResult = bloodFrontendManifestSchema.safeParse(parsedManifestJson);
  if (!manifestResult.success) {
    return {
      ok: false,
      reason: "invalid",
      detail: "Blood Frontend manifest.json failed schema validation.",
    };
  }
  const manifest = manifestResult.data;

  const candidates = bloodFrontendCandidateTargets(platform, arch);
  const selectedTarget = candidates.find((candidate) => manifest.targets.includes(candidate));
  if (!selectedTarget) {
    return {
      ok: false,
      reason: "unavailable",
      detail: `Blood Frontend has no build for ${platform}-${arch}.`,
    };
  }

  const artifact = manifest.artifacts[selectedTarget];
  if (!artifact) {
    return {
      ok: false,
      reason: "invalid",
      detail: `Blood Frontend manifest is missing artifact entry for ${selectedTarget}.`,
    };
  }

  const segments = parseSafeRelativeSegments(artifact.relativePath);
  if (!segments) {
    return {
      ok: false,
      reason: "invalid",
      detail: `Blood Frontend artifact path for ${selectedTarget} is unsafe.`,
    };
  }
  const expectedFileName = bloodFrontendBinaryName(platform);
  if (segments[segments.length - 1] !== expectedFileName) {
    return {
      ok: false,
      reason: "invalid",
      detail: `Blood Frontend artifact filename must be ${expectedFileName}.`,
    };
  }

  const binaryPath = resolve(root, ...segments);
  const rel = relative(root, binaryPath);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    return {
      ok: false,
      reason: "invalid",
      detail: `Blood Frontend artifact path escapes bundle root for ${selectedTarget}.`,
    };
  }

  // Reject symlinks on every intermediate segment as well as the binary itself.
  let walk = root;
  for (let i = 0; i < segments.length; i++) {
    walk = join(walk, segments[i]!);
    let entryStat: ReturnType<typeof lstatSync>;
    try {
      entryStat = lstatSync(walk);
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        return {
          ok: false,
          reason: "missing",
          detail: `Blood Frontend binary is missing for ${selectedTarget}.`,
        };
      }
      return {
        ok: false,
        reason: "invalid",
        detail: `Blood Frontend path could not be inspected for ${selectedTarget}.`,
      };
    }
    if (entryStat.isSymbolicLink()) {
      return {
        ok: false,
        reason: "invalid",
        detail: `Blood Frontend staged bundle cannot contain symlinks (${selectedTarget}).`,
      };
    }
    const isLast = i === segments.length - 1;
    if (!isLast && !entryStat.isDirectory()) {
      return {
        ok: false,
        reason: "invalid",
        detail: `Blood Frontend staged directory is invalid for ${selectedTarget}.`,
      };
    }
    if (isLast) {
      if (!entryStat.isFile()) {
        return {
          ok: false,
          reason: "invalid",
          detail: `Blood Frontend binary must be a regular file for ${selectedTarget}.`,
        };
      }
      if (
        entryStat.size <= 0 ||
        entryStat.size > BLOOD_FRONTEND_MAX_BYTES ||
        entryStat.size !== artifact.bytes
      ) {
        return {
          ok: false,
          reason: "invalid",
          detail: `Blood Frontend binary size mismatch for ${selectedTarget}.`,
        };
      }
    }
  }

  let actualSha256: string;
  try {
    actualSha256 = await sha256File(binaryPath);
  } catch {
    return {
      ok: false,
      reason: "invalid",
      detail: `Failed to read Blood Frontend binary for ${selectedTarget}.`,
    };
  }
  if (actualSha256 !== artifact.sha256) {
    return {
      ok: false,
      reason: "invalid",
      detail: `Blood Frontend binary SHA-256 mismatch for ${selectedTarget}.`,
    };
  }

  return { ok: true, binaryPath, manifestVersion: manifest.frontendVersion };
}

async function probeBloodFrontendHello(
  binaryPath: string,
  timeoutMs: number,
  platform: NodeJS.Platform,
  arch: string,
  manifestVersion: string | undefined,
  execHello: HelloExecFn,
): Promise<HelloProbeResult> {
  let stdout: string;
  try {
    const result = await execHello(binaryPath, timeoutMs);
    stdout = result.stdout;
  } catch (error) {
    const code = errorCode(error);
    if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      return {
        ok: false,
        reason: "invalid",
        detail: "Blood Frontend --hello output exceeded size limit.",
      };
    }
    const killed = Boolean(
      error &&
      typeof error === "object" &&
      "killed" in error &&
      (error as { killed?: boolean }).killed,
    );
    const signal =
      error && typeof error === "object" && "signal" in error
        ? (error as { signal?: string | null }).signal
        : null;
    if (code === "ETIMEDOUT" || (killed && signal === "SIGKILL")) {
      return {
        ok: false,
        reason: "timeout",
        detail: `Blood Frontend --hello probe timed out after ${timeoutMs}ms.`,
      };
    }
    if (code === "ENOENT") {
      return {
        ok: false,
        reason: "missing",
        detail: "Blood Frontend binary was not found during --hello probe.",
      };
    }
    if (code === "EACCES" || code === "EPERM" || code === "ENOEXEC") {
      return {
        ok: false,
        reason: "unavailable",
        detail: `Blood Frontend binary is not executable (${code}).`,
      };
    }
    return {
      ok: false,
      reason: "invalid",
      detail: code
        ? `Blood Frontend --hello failed with code ${code}.`
        : "Blood Frontend --hello failed.",
    };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(stdout.trim());
  } catch {
    return {
      ok: false,
      reason: "invalid",
      detail: "Blood Frontend --hello returned malformed JSON.",
    };
  }

  const parsed = bloodFrontendHelloSchema.safeParse(parsedJson);
  if (!parsed.success) {
    return {
      ok: false,
      reason: "invalid",
      detail: "Blood Frontend --hello metadata failed schema validation.",
    };
  }
  const hello = parsed.data;
  if (!isCompatibleBloodFrontendHello(hello, platform, arch)) {
    return {
      ok: false,
      reason: "unavailable",
      detail: `Blood Frontend targets ${hello.platform}-${hello.arch}, incompatible with ${platform}-${arch}.`,
    };
  }
  if (manifestVersion !== undefined && hello.frontendVersion !== manifestVersion) {
    return {
      ok: false,
      reason: "invalid",
      detail: `Blood Frontend version mismatch (manifest ${manifestVersion}, binary ${hello.frontendVersion}).`,
    };
  }
  return { ok: true, hello };
}

function terminateChildBounded(child: ChildProcess, graceMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolvePromise) => {
    let settled = false;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    let hardTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (): void => {
      if (settled) return;
      settled = true;
      if (graceTimer) clearTimeout(graceTimer);
      if (hardTimer) clearTimeout(hardTimer);
      child.removeListener("exit", finish);
      child.removeListener("close", finish);
      resolvePromise();
    };

    child.once("exit", finish);
    child.once("close", finish);

    try {
      child.kill("SIGTERM");
    } catch {
      finish();
      return;
    }

    graceTimer = setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null) {
        finish();
        return;
      }
      if (process.platform === "win32") {
        terminateChildProcessTree(child);
      } else {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process already exited.
        }
      }
      hardTimer = setTimeout(finish, KILL_HARD_WAIT_MS);
      hardTimer.unref?.();
    }, graceMs);
    graceTimer.unref?.();
  });
}

type FrontendLifecycleState =
  | "idle"
  | "launching"
  | "active"
  | "fallback"
  | "exited-clean"
  | "disposed";

interface DesktopBloodFrontendConfig {
  readonly requestedFrontend: FrontendRuntime;
  readonly frontendEnvironmentOverride: boolean;
  readonly frontendAvailable: boolean;
  readonly binaryPath?: string;
  readonly frontendVersion?: string;
  readonly initialFallbackReason?: FrontendFallbackReason;
  readonly initialFallbackDetail?: string;
  readonly env: NodeJS.ProcessEnv;
  readonly handshakeTimeoutMs: number;
  readonly stabilityWindowMs: number;
  readonly disposeGraceMs: number;
  readonly spawnProcess: typeof spawn;
  readonly now: () => number;
}

/**
 * Manages the optional Blood Frontend child process under the single Electron
 * desktop host owner lease. Any startup failure, handshake timeout, or
 * unexpected crash permanently latches fallback to Electron for this session
 * (never auto-relaunching Blood Frontend in a loop).
 */
export class DesktopBloodFrontend {
  readonly requestedFrontend: FrontendRuntime;
  readonly frontendEnvironmentOverride: boolean;
  readonly frontendAvailable: boolean;
  readonly frontendVersion: string | undefined;

  private readonly binaryPath: string | undefined;
  private readonly env: NodeJS.ProcessEnv;
  private readonly handshakeTimeoutMs: number;
  private readonly stabilityWindowMs: number;
  private readonly disposeGraceMs: number;
  private readonly spawnProcess: typeof spawn;
  private readonly now: () => number;

  private state: FrontendLifecycleState;
  private activeFrontend: FrontendRuntime = "electron";
  private fallbackReason: FrontendFallbackReason | undefined;
  private fallbackDetail: string | undefined;
  private fallbackCallbackFired = false;
  private child: ChildProcess | null = null;
  private stdoutReader: Interface | null = null;
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  private readyAtMs: number | null = null;
  private disposing = false;
  private disposePromise: Promise<void> | null = null;
  private launchAttempted = false;
  private cancelPendingLaunch: (() => void) | null = null;

  constructor(config: DesktopBloodFrontendConfig) {
    this.requestedFrontend = config.requestedFrontend;
    this.frontendEnvironmentOverride = config.frontendEnvironmentOverride;
    this.frontendAvailable = config.frontendAvailable;
    this.binaryPath = config.binaryPath;
    this.frontendVersion = config.frontendVersion;
    this.fallbackReason = config.initialFallbackReason;
    this.fallbackDetail = config.initialFallbackDetail;
    this.state = config.initialFallbackReason ? "fallback" : "idle";
    this.env = config.env;
    this.handshakeTimeoutMs = config.handshakeTimeoutMs;
    this.stabilityWindowMs = config.stabilityWindowMs;
    this.disposeGraceMs = config.disposeGraceMs;
    this.spawnProcess = config.spawnProcess;
    this.now = config.now;
  }

  /** True when Blood Frontend was requested, passed verification, and has not launched or fallen back. */
  shouldLaunch(): boolean {
    return (
      this.requestedFrontend === "blood" &&
      this.binaryPath !== undefined &&
      this.state === "idle" &&
      !this.launchAttempted &&
      !this.disposing
    );
  }

  /** True while the managed Blood Frontend child is completing its startup handshake. */
  get isLaunching(): boolean {
    return this.state === "launching" && !this.disposing;
  }

  /** True while the managed Blood Frontend child completed handshake and is alive. */
  get isActive(): boolean {
    return (
      this.state === "active" &&
      this.child !== null &&
      this.child.exitCode === null &&
      this.child.signalCode === null &&
      !this.disposing
    );
  }

  status(): BloodFrontendRuntimeStatus {
    return {
      frontendAvailable: this.frontendAvailable,
      requestedFrontend: this.requestedFrontend,
      activeFrontend: this.activeFrontend,
      frontendEnvironmentOverride: this.frontendEnvironmentOverride,
      ...(this.fallbackReason ? { frontendFallbackReason: this.fallbackReason } : {}),
      ...(this.fallbackDetail ? { frontendFallbackDetail: this.fallbackDetail } : {}),
      ...(this.frontendVersion ? { frontendVersion: this.frontendVersion } : {}),
    };
  }

  /** Send a JSON focus command to an active Blood Frontend child. Returns true if sent. */
  focus(): boolean {
    if (!this.isActive) return false;
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) return false;
    try {
      stdin.write(`${JSON.stringify({ type: "focus" })}\n`, () => undefined);
      return true;
    } catch {
      return false;
    }
  }

  async launch(options: LaunchBloodFrontendOptions): Promise<LaunchBloodFrontendResult> {
    if (!this.shouldLaunch() || !this.binaryPath) {
      return {
        launched: false,
        ...(this.fallbackReason ? { reason: this.fallbackReason } : {}),
        ...(this.fallbackDetail ? { detail: this.fallbackDetail } : {}),
      };
    }

    // Single Host Owner Invariant: verify the parent desktop still holds the
    // exclusive host owner lease before spawning a delegated UI child.
    options.ownerLease.assertActive();

    this.launchAttempted = true;
    this.state = "launching";

    const args = [
      "--managed-desktop",
      "--protocol-version",
      String(BLOOD_FRONTEND_PROTOCOL_VERSION),
      "--parent-pid",
      String(process.pid),
      "--root",
      options.rootDir,
      "--owner-generation",
      options.ownerLease.generation,
      "--profile-namespace",
      options.ownerLease.paths.profileNamespace,
      "--channel",
      options.channel,
    ];
    const env: NodeJS.ProcessEnv = {
      ...this.env,
      PORACODE_BLOOD_FRONTEND_MANAGED: "1",
      PORACODE_BLOOD_FRONTEND_PROTOCOL_VERSION: String(BLOOD_FRONTEND_PROTOCOL_VERSION),
      PORACODE_OWNER_GENERATION: options.ownerLease.generation,
      PORACODE_HOST_OWNER_LEASE: "delegated-client",
    };

    let child: ChildProcess;
    try {
      child = this.spawnProcess(this.binaryPath, args, {
        env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      const code = errorCode(error);
      const reason: FrontendFallbackReason =
        code === "ENOENT"
          ? "missing"
          : code === "EACCES" || code === "EPERM" || code === "ENOEXEC"
            ? "unavailable"
            : "crashed";
      const detail =
        error instanceof Error ? error.message : "Failed to spawn Blood Frontend process.";
      this.latchFallback(reason, detail, false, options.onFallback);
      return { launched: false, reason, detail };
    }

    this.child = child;
    child.stdin?.on("error", () => undefined);

    if (typeof child.pid === "number" && options.assignWindowsJobPid) {
      void options.assignWindowsJobPid(child.pid).catch(() => undefined);
    }

    let stderrTail = "";
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderrTail = `${stderrTail}${String(chunk)}`.slice(-MAX_STDERR_TAIL_CHARS);
    });

    return new Promise<LaunchBloodFrontendResult>((resolveLaunch) => {
      let launchSettled = false;
      let handshakeBytes = 0;

      const clearHandshake = (): void => {
        this.cancelPendingLaunch = null;
        if (this.handshakeTimer) {
          clearTimeout(this.handshakeTimer);
          this.handshakeTimer = null;
        }
        if (this.stdoutReader) {
          this.stdoutReader.removeAllListeners();
          this.stdoutReader.close();
          this.stdoutReader = null;
        }
      };

      this.cancelPendingLaunch = () => {
        if (launchSettled) return;
        launchSettled = true;
        clearHandshake();
        resolveLaunch({ launched: false });
      };

      const failDuringLaunch = (
        reason: FrontendFallbackReason,
        detail: string,
        terminate: boolean,
      ): void => {
        if (launchSettled) return;
        launchSettled = true;
        clearHandshake();
        if (this.disposing) {
          resolveLaunch({ launched: false });
          return;
        }
        const finalize = (): void => {
          if (this.child === child) this.child = null;
          this.latchFallback(reason, detail, false, options.onFallback);
          resolveLaunch({ launched: false, reason, detail });
        };
        if (terminate && child.exitCode === null && child.signalCode === null) {
          void terminateChildBounded(child, this.disposeGraceMs).then(finalize, finalize);
        } else {
          finalize();
        }
      };

      this.handshakeTimer = setTimeout(() => {
        failDuringLaunch(
          "timeout",
          `Blood Frontend did not signal ready within ${this.handshakeTimeoutMs}ms.`,
          true,
        );
      }, this.handshakeTimeoutMs);
      this.handshakeTimer.unref?.();

      if (child.stdout) {
        child.stdout.on("data", (chunk: Buffer | string) => {
          if (launchSettled) return;
          handshakeBytes += Buffer.byteLength(chunk);
          if (handshakeBytes > MAX_HANDSHAKE_STDOUT_BYTES) {
            failDuringLaunch(
              "handshake",
              "Blood Frontend exceeded stdout limit before signaling ready.",
              true,
            );
          }
        });

        const reader = createInterface({ input: child.stdout });
        this.stdoutReader = reader;
        reader.on("line", (line) => {
          if (launchSettled) return;
          const trimmed = line.trim();
          if (!trimmed) return;

          let parsedJson: unknown;
          try {
            parsedJson = JSON.parse(trimmed);
          } catch {
            failDuringLaunch(
              "handshake",
              "Blood Frontend emitted invalid JSON during startup handshake.",
              true,
            );
            return;
          }

          const ready = bloodFrontendReadyMessageSchema.safeParse(parsedJson);
          if (!ready.success) {
            failDuringLaunch(
              "handshake",
              "Blood Frontend startup ready message failed validation.",
              true,
            );
            return;
          }

          launchSettled = true;
          clearHandshake();
          // Keep draining stdout so the child never blocks on a full pipe.
          child.stdout?.resume();

          if (this.disposing) {
            void terminateChildBounded(child, this.disposeGraceMs);
            resolveLaunch({ launched: false });
            return;
          }

          this.state = "active";
          this.activeFrontend = "blood";
          this.readyAtMs = this.now();
          resolveLaunch({
            launched: true,
            ...(typeof child.pid === "number" ? { pid: child.pid } : {}),
          });
        });
      } else {
        failDuringLaunch("handshake", "Blood Frontend stdout pipe is unavailable.", true);
        return;
      }

      child.once("error", (error) => {
        if (!launchSettled) {
          const code = errorCode(error);
          const reason: FrontendFallbackReason =
            code === "ENOENT"
              ? "missing"
              : code === "EACCES" || code === "EPERM" || code === "ENOEXEC"
                ? "unavailable"
                : "crashed";
          failDuringLaunch(reason, error.message || "Blood Frontend failed to launch.", false);
        }
      });

      child.once("exit", (code, signal) => {
        if (!launchSettled) {
          failDuringLaunch("crashed", formatExitDetail(code, signal, stderrTail, false), false);
          return;
        }

        if (this.child === child) this.child = null;
        clearHandshake();

        if (this.disposing || this.state !== "active") {
          return;
        }

        const aliveMs = this.readyAtMs === null ? 0 : this.now() - this.readyAtMs;
        if (aliveMs < this.stabilityWindowMs) {
          this.latchFallback(
            "crashed",
            formatExitDetail(code, signal, stderrTail, true),
            true,
            options.onFallback,
          );
          return;
        }

        if (code === 0 && signal === null) {
          this.state = "exited-clean";
          this.activeFrontend = "electron";
          options.onCleanExit?.();
          return;
        }

        this.latchFallback(
          "crashed",
          formatExitDetail(code, signal, stderrTail, false),
          true,
          options.onFallback,
        );
      });
    });
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposing = true;
    this.cancelPendingLaunch?.();
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
    if (this.stdoutReader) {
      this.stdoutReader.removeAllListeners();
      this.stdoutReader.close();
      this.stdoutReader = null;
    }

    const child = this.child;
    this.child = null;
    if (this.state === "active" || this.state === "launching" || this.state === "idle") {
      this.state = "disposed";
      this.activeFrontend = "electron";
    }

    if (!child) {
      this.disposePromise = Promise.resolve();
      return this.disposePromise;
    }

    this.disposePromise = terminateChildBounded(child, this.disposeGraceMs);
    return this.disposePromise;
  }

  private latchFallback(
    reason: FrontendFallbackReason,
    detail: string,
    afterReady: boolean,
    onFallback?: (event: BloodFrontendFallbackEvent) => void,
  ): void {
    if (!this.fallbackReason) {
      this.fallbackReason = reason;
      this.fallbackDetail = detail;
    }
    this.state = "fallback";
    this.activeFrontend = "electron";
    if (!this.fallbackCallbackFired) {
      this.fallbackCallbackFired = true;
      onFallback?.({
        reason: this.fallbackReason,
        detail: this.fallbackDetail ?? detail,
        afterReady,
      });
    }
  }
}

export async function resolveDesktopBloodFrontend(
  options: ResolveDesktopBloodFrontendOptions,
): Promise<DesktopBloodFrontend> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const helloTimeoutMs = options.helloTimeoutMs ?? BLOOD_FRONTEND_HELLO_TIMEOUT_MS;
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? BLOOD_FRONTEND_HANDSHAKE_TIMEOUT_MS;
  const stabilityWindowMs = options.stabilityWindowMs ?? BLOOD_FRONTEND_STABILITY_WINDOW_MS;
  const disposeGraceMs = options.disposeGraceMs ?? DEFAULT_DISPOSE_GRACE_MS;
  const spawnProcess = options.spawnProcess ?? spawn;
  const execHello = options.execHello ?? defaultExecHello;
  const now = options.now ?? Date.now;

  const envFrontend = env.PORACODE_FRONTEND;
  const frontendEnvironmentOverride = envFrontend === "electron" || envFrontend === "blood";
  const requestedFrontend: FrontendRuntime = frontendEnvironmentOverride
    ? envFrontend
    : options.savedBloodFrontend
      ? "blood"
      : "electron";

  const envBin = env.PORACODE_BLOOD_FRONTEND_BIN?.trim();
  const located = envBin
    ? verifyEnvOverrideBinary(envBin)
    : await verifyStagedBinary(options.resourcesDir, platform, arch);

  if (!located.ok) {
    return new DesktopBloodFrontend({
      requestedFrontend,
      frontendEnvironmentOverride,
      frontendAvailable: false,
      ...(requestedFrontend === "blood"
        ? { initialFallbackReason: located.reason, initialFallbackDetail: located.detail }
        : {}),
      env,
      handshakeTimeoutMs,
      stabilityWindowMs,
      disposeGraceMs,
      spawnProcess,
      now,
    });
  }

  const hello = await probeBloodFrontendHello(
    located.binaryPath,
    helloTimeoutMs,
    platform,
    arch,
    located.manifestVersion,
    execHello,
  );
  if (!hello.ok) {
    return new DesktopBloodFrontend({
      requestedFrontend,
      frontendEnvironmentOverride,
      frontendAvailable: false,
      ...(requestedFrontend === "blood"
        ? { initialFallbackReason: hello.reason, initialFallbackDetail: hello.detail }
        : {}),
      env,
      handshakeTimeoutMs,
      stabilityWindowMs,
      disposeGraceMs,
      spawnProcess,
      now,
    });
  }

  return new DesktopBloodFrontend({
    requestedFrontend,
    frontendEnvironmentOverride,
    frontendAvailable: true,
    binaryPath: located.binaryPath,
    frontendVersion: hello.hello.frontendVersion,
    env,
    handshakeTimeoutMs,
    stabilityWindowMs,
    disposeGraceMs,
    spawnProcess,
    now,
  });
}

/**
 * Merges desktop-owned Blood Frontend runtime projection onto the hostd-returned
 * `experimentalRuntime` without overwriting any backend helper fields.
 */
export function mergeBloodFrontendRuntime(
  base: ExperimentalRuntime | undefined,
  frontend: BloodFrontendRuntimeStatus | null | undefined,
): ExperimentalRuntime | undefined {
  if (!frontend) return base;
  const shouldSynthesize =
    frontend.frontendAvailable ||
    frontend.frontendFallbackReason !== undefined ||
    frontend.activeFrontend === "blood" ||
    frontend.frontendEnvironmentOverride;
  if (!base && !shouldSynthesize) return undefined;

  const {
    frontendAvailable: _fa,
    requestedFrontend: _rf,
    activeFrontend: _af,
    frontendEnvironmentOverride: _feo,
    frontendFallbackReason: _ffr,
    frontendFallbackDetail: _ffd,
    frontendVersion: _fv,
    ...backendFields
  } = base ?? {
    requestedBackend: "rust" as const,
    activeBackend: "rust" as const,
    available: false,
    environmentOverride: false,
    frontendAvailable: false,
    helpers: [],
  };

  return {
    ...backendFields,
    frontendAvailable: frontend.frontendAvailable,
    requestedFrontend: frontend.requestedFrontend,
    activeFrontend: frontend.activeFrontend,
    frontendEnvironmentOverride: frontend.frontendEnvironmentOverride,
    ...(frontend.frontendFallbackReason
      ? { frontendFallbackReason: frontend.frontendFallbackReason }
      : {}),
    ...(frontend.frontendFallbackDetail
      ? { frontendFallbackDetail: frontend.frontendFallbackDetail }
      : {}),
    ...(frontend.frontendVersion ? { frontendVersion: frontend.frontendVersion } : {}),
  };
}

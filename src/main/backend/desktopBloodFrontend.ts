import { delegatedDesktopSettings } from "./delegatedDesktopSettings";
import type { DesktopFrontendPreference } from "./desktopFrontendPreference";
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface, type Interface } from "node:readline";
import {
  BLOOD_FRONTEND_HANDSHAKE_TIMEOUT_MS,
  BLOOD_FRONTEND_STDIN_LINE_MAX,
  BLOOD_FRONTEND_HELLO_TIMEOUT_MS,
  BLOOD_FRONTEND_PROTOCOL_VERSION,
  BLOOD_FRONTEND_STABILITY_WINDOW_MS,
  bloodFrontendCommandSchema,
  bloodFrontendReadyMessageSchema,
} from "@/shared/bloodFrontend";
import type {
  ExperimentalRuntime,
  FrontendFallbackReason,
  FrontendRuntime,
} from "@/shared/experimentalRuntime";
import type { HostOwnerLease } from "@/shared/hostOwnership/hostOwnerLease";
import { terminateChildProcessTree } from "@/shared/processTree";
import {
  defaultExecHello,
  frontendEnvironment,
  probeBloodFrontendHello,
  spawnErrorToFallbackReason,
  verifyEnvOverrideBinary,
  verifyStagedBinary,
  type HelloExecFn,
} from "./bloodFrontendVerification";

export type { HelloExecFn } from "./bloodFrontendVerification";

const MAX_HANDSHAKE_STDOUT_BYTES = 64 * 1024;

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
  readonly wasVisible?: boolean;
}

export interface LaunchBloodFrontendOptions {
  readonly ownerLease: {
    readonly generation: string;
    readonly paths: Pick<HostOwnerLease["paths"], "profileNamespace">;
    assertActive(): void;
  };
  readonly rootDir: string;
  readonly channel: string;
  /**
   * Single-use loopback pairing URL delivered privately over `stdin` as a
   * `bootstrap` JSON line (never passed via CLI argv or environment).
   */
  readonly pairingUrl?: string;
  readonly preference?: DesktopFrontendPreference;
  /** False for start-minimized / login launches so Blood Frontend starts hidden in tray. */
  readonly showOnReady?: boolean;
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

function formatExitDetail(
  code: number | null,
  signal: NodeJS.Signals | null,

  duringStabilityWindow: boolean,
): string {
  const exitPart =
    code !== null
      ? `exited with code ${code}`
      : signal !== null
        ? `terminated by signal ${signal}`
        : "exited unexpectedly";
  return duringStabilityWindow
    ? `Blood Frontend ${exitPart} during startup stability window.`
    : `Blood Frontend ${exitPart}.`;
}

function terminateChildBounded(
  child: ChildProcess,
  graceMs: number,
  options: { readonly gracefulStdinEof?: boolean } = {},
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolvePromise) => {
    let settled = false;
    let eofTimer: ReturnType<typeof setTimeout> | null = null;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    let hardTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (): void => {
      if (settled) return;
      settled = true;
      if (eofTimer) clearTimeout(eofTimer);
      if (graceTimer) clearTimeout(graceTimer);
      if (hardTimer) clearTimeout(hardTimer);
      child.removeListener("exit", finish);
      child.removeListener("close", finish);
      resolvePromise();
    };

    const sendSigterm = (remainingGraceMs: number): void => {
      if (settled || child.exitCode !== null || child.signalCode !== null) {
        finish();
        return;
      }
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
      }, remainingGraceMs);
      graceTimer.unref?.();
    };

    child.once("exit", finish);
    child.once("close", finish);

    const eofGraceMs = options.gracefulStdinEof ? Math.min(500, Math.floor(graceMs / 2)) : 0;
    const stdin = child.stdin;
    if (eofGraceMs > 0 && stdin && !stdin.destroyed && stdin.writable) {
      try {
        stdin.end();
      } catch {
        // Fall through to SIGTERM if closing stdin throws.
      }
      eofTimer = setTimeout(() => {
        sendSigterm(Math.max(0, graceMs - eofGraceMs));
      }, eofGraceMs);
      eofTimer.unref?.();
      return;
    }

    sendSigterm(graceMs);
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
  private requested: FrontendRuntime;
  get requestedFrontend() {
    return this.requested;
  }
  private readonly verificationFailure: FrontendFallbackReason | undefined;
  private readonly verificationDetail: string | undefined;
  /** Called after the backend has loaded profile-scoped shell state, before
   * choosing a window. An explicit environment selection always wins. */
  restoreChoice(enabled: boolean) {
    if (this.frontendEnvironmentOverride || this.launchAttempted || this.disposing) return;
    this.requested = enabled ? "blood" : "electron";
    this.fallbackReason = enabled ? this.verificationFailure : undefined;
    this.fallbackDetail = enabled ? this.verificationDetail : undefined;
    this.state = this.fallbackReason ? "fallback" : "idle";
  }
  readonly frontendEnvironmentOverride: boolean;
  readonly frontendAvailable: boolean;
  readonly frontendVersion: string | undefined;

  private bridge: { close(): void } | null = null;
  private hostLost = false;

  /** The old loopback port must never be reused after a host replacement. */
  hostExited() {
    if (!this.isActive && !this.isLaunching) return;
    this.hostLost = true;
    this.bridge?.close();
    this.onControlError?.();
  }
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
  private pendingFocus = false;
  private onControlError: (() => void) | null = null;
  private retirement: Promise<void> | null = null;
  private wasShown = false;
  private cancelPendingLaunch: (() => void) | null = null;

  constructor(config: DesktopBloodFrontendConfig) {
    this.requested = config.requestedFrontend;
    this.verificationFailure = config.initialFallbackReason;
    this.verificationDetail = config.initialFallbackDetail;
    this.frontendEnvironmentOverride = config.frontendEnvironmentOverride;
    this.frontendAvailable = config.frontendAvailable;
    this.binaryPath = config.binaryPath;
    this.frontendVersion = config.frontendVersion;
    if (this.requested === "blood") {
      this.fallbackReason = config.initialFallbackReason;
      this.fallbackDetail = config.initialFallbackDetail;
    }
    this.state = this.fallbackReason ? "fallback" : "idle";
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

  /**
   * Latches a pre-launch fallback (for example when managed loopback bootstrap
   * is unavailable) so status reporting and restart prompts never treat Blood
   * Frontend as still launchable in this session.
   */
  recordFallback(reason: FrontendFallbackReason, detail: string): boolean {
    const show = this.pendingFocus;
    this.launchAttempted = true;
    this.latchFallback(reason, detail, false);
    return show;
  }

  /**
   * Send a JSON focus command to an active Blood Frontend child, or queue a
   * pending focus when Blood Frontend is about to launch / mid-handshake so
   * Tray Show and Dock activate never spawn a duplicate Electron window or
   * drop a Show request on `--start-hidden` launches. Returns true if handled.
   */
  focus(): boolean {
    if (this.shouldLaunch() || this.isLaunching) {
      this.pendingFocus = true;
      return true;
    }
    if (!this.isActive) return false;
    this.wasShown = true;
    if (this.retirement) return true;
    const stdin = this.child?.stdin;
    try {
      if (!stdin || stdin.destroyed || !stdin.writable) this.onControlError?.();
      else
        stdin.write(`${JSON.stringify({ type: "focus" })}\n`, (error) => {
          if (error) this.onControlError?.();
        });
    } catch {
      this.onControlError?.();
    }
    return true;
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

    let pairingUrl = options.pairingUrl;
    if (options.preference && pairingUrl) {
      this.launchAttempted = true;
      this.state = "launching";
      try {
        const bridge = await delegatedDesktopSettings(
          pairingUrl,
          options.preference,
          this.status(),
        );
        this.bridge = bridge;
        if (this.disposing) {
          bridge.close();
          return { launched: false };
        }
        if (this.hostLost) throw new Error("Desktop host ended.");
        options.ownerLease.assertActive();
        pairingUrl = bridge.pairingUrl;
      } catch {
        const detail = "Blood Frontend settings delegation failed.";
        this.latchFallback("handshake", detail, false, options.onFallback);
        return { launched: false, reason: "handshake", detail };
      }
    }

    const bootstrapCommand =
      pairingUrl !== undefined
        ? bloodFrontendCommandSchema.safeParse({
            type: "bootstrap",
            protocolVersion: BLOOD_FRONTEND_PROTOCOL_VERSION,
            pairingUrl,
            experimentalRuntime: {
              frontendAvailable: this.frontendAvailable,
              activeFrontend: "blood",
              requestedFrontend: this.requestedFrontend,
              frontendEnvironmentOverride: this.frontendEnvironmentOverride,
              frontendVersion: this.frontendVersion,
            },
          })
        : null;
    const bootstrapLine = bootstrapCommand?.success ? JSON.stringify(bootstrapCommand.data) : "";
    if (
      bootstrapCommand &&
      (!bootstrapCommand.success ||
        Buffer.byteLength(bootstrapLine) > BLOOD_FRONTEND_STDIN_LINE_MAX)
    ) {
      const detail = "Blood Frontend bootstrap pairing URL is invalid.";
      this.launchAttempted = true;
      this.latchFallback("handshake", detail, false, options.onFallback);
      return { launched: false, reason: "handshake", detail };
    }

    this.launchAttempted = true;
    this.state = "launching";

    const startHidden = options.showOnReady === false && !this.pendingFocus;
    if (!startHidden) {
      this.pendingFocus = false;
    }
    this.wasShown = !startHidden;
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
      ...(startHidden ? ["--start-hidden"] : []),
    ];
    const env: NodeJS.ProcessEnv = {
      ...frontendEnvironment(this.env),
      PORACODE_BLOOD_FRONTEND_MANAGED: "1",
      PORACODE_BLOOD_FRONTEND_PROTOCOL_VERSION: String(BLOOD_FRONTEND_PROTOCOL_VERSION),
      PORACODE_OWNER_GENERATION: options.ownerLease.generation,
      PORACODE_HOST_OWNER_LEASE: "delegated-client",
      ...(startHidden ? { PORACODE_BLOOD_FRONTEND_START_HIDDEN: "1" } : {}),
    };

    let child: ChildProcess;
    try {
      child = this.spawnProcess(this.binaryPath, args, {
        env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      const reason = spawnErrorToFallbackReason(error);
      const detail = "Failed to spawn Blood Frontend process.";
      this.latchFallback(reason, detail, false, options.onFallback);
      return { launched: false, reason, detail };
    }

    this.child = child;

    if (typeof child.pid === "number" && options.assignWindowsJobPid) {
      void options.assignWindowsJobPid(child.pid).catch(() => undefined);
    }

    // An error can echo an entire bootstrap or just a credential fragment.
    child.stderr?.resume();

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
          this.onControlError = null;
          if (this.child === child) this.child = null;
          if (!this.disposing) this.latchFallback(reason, detail, false, options.onFallback);
          resolveLaunch({ launched: false, reason, detail });
        };
        if (terminate && child.exitCode === null && child.signalCode === null) {
          this.retirement = terminateChildBounded(child, this.disposeGraceMs);
          void this.retirement.then(finalize, finalize);
        } else {
          finalize();
        }
      };

      this.onControlError = () => {
        if (this.disposing || this.child !== child || this.retirement) return;
        const detail = "Blood Frontend control pipe closed.";
        if (!launchSettled) {
          failDuringLaunch("handshake", detail, true);
          return;
        }
        // Keep ownership until termination. An exit racing the failed write
        // must neither count as a clean close nor trigger a second fallback.
        this.retirement = terminateChildBounded(child, this.disposeGraceMs);
        void this.retirement.then(() => {
          if (this.child === child) this.child = null;
          if (!this.disposing) this.latchFallback("crashed", detail, true, options.onFallback);
        });
      };
      child.stdin?.on("error", this.onControlError);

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
          if (!ready.success || (ready.data.pid !== undefined && ready.data.pid !== child.pid)) {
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
          if (this.pendingFocus) {
            this.pendingFocus = false;
            this.focus();
          }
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
          failDuringLaunch(
            spawnErrorToFallbackReason(error),
            "Blood Frontend failed to launch.",
            false,
          );
        }
      });

      child.once("exit", (code, signal) => {
        this.bridge?.close();
        if (!launchSettled) {
          failDuringLaunch("crashed", formatExitDetail(code, signal, false), false);
          return;
        }

        if (this.child === child) this.child = null;
        clearHandshake();

        this.onControlError = null;
        if (this.disposing || this.retirement || this.state !== "active") {
          return;
        }

        const aliveMs = this.readyAtMs === null ? 0 : this.now() - this.readyAtMs;
        if (aliveMs < this.stabilityWindowMs) {
          this.latchFallback(
            "crashed",
            formatExitDetail(code, signal, true),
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
          formatExitDetail(code, signal, false),
          true,
          options.onFallback,
        );
      });

      if (bootstrapCommand) {
        const stdin = child.stdin;
        if (!stdin || stdin.destroyed || !stdin.writable) {
          failDuringLaunch(
            "handshake",
            "Blood Frontend stdin pipe is unavailable for bootstrap.",
            true,
          );
          return;
        }
        try {
          stdin.write(`${bootstrapLine}\n`, (error) => {
            if (error) this.onControlError?.();
          });
        } catch {
          failDuringLaunch(
            "handshake",
            "Failed to write bootstrap command to Blood Frontend stdin.",
            true,
          );
        }
      }
    });
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposing = true;
    this.bridge?.close();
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

    const wasActive = this.state === "active";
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

    this.disposePromise =
      this.retirement ??
      terminateChildBounded(child, this.disposeGraceMs, {
        gracefulStdinEof: wasActive,
      });
    return this.disposePromise;
  }

  private latchFallback(
    reason: FrontendFallbackReason,
    detail: string,
    afterReady: boolean,
    onFallback?: (event: BloodFrontendFallbackEvent) => void,
  ): void {
    this.bridge?.close();
    const wasVisible = this.wasShown || this.pendingFocus;
    this.pendingFocus = false;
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
        wasVisible,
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
  const execHello = options.execHello ?? defaultExecHello;

  const envFrontend = env.PORACODE_FRONTEND;
  const frontendEnvironmentOverride = envFrontend === "electron" || envFrontend === "blood";
  const requestedFrontend: FrontendRuntime = frontendEnvironmentOverride
    ? envFrontend
    : options.savedBloodFrontend
      ? "blood"
      : "electron";

  const baseConfig = {
    requestedFrontend,
    frontendEnvironmentOverride,
    env,
    handshakeTimeoutMs: options.handshakeTimeoutMs ?? BLOOD_FRONTEND_HANDSHAKE_TIMEOUT_MS,
    stabilityWindowMs: options.stabilityWindowMs ?? BLOOD_FRONTEND_STABILITY_WINDOW_MS,
    disposeGraceMs: options.disposeGraceMs ?? DEFAULT_DISPOSE_GRACE_MS,
    spawnProcess: options.spawnProcess ?? spawn,
    now: options.now ?? Date.now,
  };

  // An installed but invalid frontend must never enable the switch.

  const envBin = env.PORACODE_BLOOD_FRONTEND_BIN?.trim();
  const located = envBin
    ? verifyEnvOverrideBinary(envBin)
    : await verifyStagedBinary(options.resourcesDir, platform, arch, {
        verifyChecksum: true,
      });

  if (!located.ok) {
    return new DesktopBloodFrontend({
      ...baseConfig,
      frontendAvailable: false,
      initialFallbackReason: located.reason,
      initialFallbackDetail: located.detail,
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
      ...baseConfig,
      frontendAvailable: false,
      initialFallbackReason: hello.reason,
      initialFallbackDetail: hello.detail,
    });
  }

  return new DesktopBloodFrontend({
    ...baseConfig,
    frontendAvailable: true,
    binaryPath: located.binaryPath,
    frontendVersion: hello.hello.frontendVersion,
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

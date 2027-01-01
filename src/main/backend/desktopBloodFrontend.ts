import { openBloodControl, type BloodOwner } from "./bloodControl";
import { desktopSettingsReceiver, type PrivacyAuthority } from "./bloodPrivacy";
import { delegatedDesktopSettings } from "./delegatedDesktopSettings";
import type { DesktopFrontendPreference } from "./desktopFrontendPreference";
import { spawn, type ChildProcess } from "node:child_process";
import type { UpdateStatus } from "@/shared/ipc";
import {
  BLOOD_FRONTEND_HANDSHAKE_TIMEOUT_MS,
  BLOOD_FRONTEND_STDIN_LINE_MAX,
  BLOOD_FRONTEND_HELLO_TIMEOUT_MS,
  BLOOD_FRONTEND_PROTOCOL_VERSION,
  BLOOD_FRONTEND_STABILITY_WINDOW_MS,
  bloodFrontendCommandSchema,
  bloodFrontendReadyMessageSchema,
  bloodFrontendUpdateActionSchema,
  bloodFrontendUpdateStatusSchema,
} from "@/shared/bloodFrontend";
import type {
  BloodFrontendRuntimeStatus,
  FrontendFallbackReason,
  FrontendRuntime,
} from "@/shared/experimentalRuntime";
import type { HostOwnerLease } from "@/shared/hostOwnership/hostOwnerLease";
import { terminateChildProcessTree } from "@/shared/processTree";
import {
  defaultExecHello,
  frontendEnvironment,
  inspectStagedBinary,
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
  readonly appVersion?: string;
  readonly getUpdateStatus?: () => UpdateStatus | null;
  readonly onUpdateAction?: (action: "check" | "download" | "install") => void;
  /**
   * Single-use loopback pairing URL delivered privately over `stdin` as a
   * `bootstrap` JSON line (never passed via CLI argv or environment).
   */
  readonly pairingUrl?: string;
  readonly preference?: DesktopFrontendPreference;
  readonly control?: BloodOwner;
  readonly privacy?: PrivacyAuthority;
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
  readonly requestedFrontend: FrontendRuntime;
  readonly frontendEnvironmentOverride: boolean;
  readonly frontendAvailable: boolean;
  readonly frontendVersion: string | undefined;

  private bridge: { close(): void } | null = null;
  private control: { close(): void } | null = null;
  private hostLost = false;

  /** The settings bridge and control channel live no longer than the child. */
  private closeDelegation(): void {
    this.bridge?.close();
    this.control?.close();
    this.control = null;
  }

  /** The old loopback port must never be reused after a host replacement. */
  hostExited() {
    if (!this.isActive && !this.isLaunching) return;
    this.hostLost = true;
    this.closeDelegation();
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
    this.requestedFrontend = config.requestedFrontend;
    this.frontendEnvironmentOverride = config.frontendEnvironmentOverride;
    this.frontendAvailable = config.frontendAvailable;
    this.binaryPath = config.binaryPath;
    this.frontendVersion = config.frontendVersion;
    if (this.requestedFrontend === "blood") {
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
    this.writeControl({ type: "focus" });
    return true;
  }

  sendUpdateStatus(status: UpdateStatus): void {
    if (!this.isActive || this.retirement) return;
    const command = bloodFrontendCommandSchema.safeParse({ type: "updateStatus", status });
    if (command.success) this.writeControl(command.data);
  }

  private writeControl(command: object): void {
    const stdin = this.child?.stdin;
    try {
      if (
        !stdin ||
        stdin.destroyed ||
        !stdin.writable ||
        stdin.writableLength > MAX_HANDSHAKE_STDOUT_BYTES
      )
        this.onControlError?.();
      else
        stdin.write(`${JSON.stringify(command)}\n`, (error) => {
          if (error) this.onControlError?.();
        });
    } catch {
      this.onControlError?.();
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
    // Claimed before the first await so one launch runs and host loss is seen.
    this.launchAttempted = true;
    this.state = "launching";

    let pairingUrl = options.pairingUrl;
    if (options.preference && pairingUrl) {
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
        pairingUrl = bridge.pairingUrl;
      } catch {
        if (this.disposing) return { launched: false };
        const detail = "Blood Frontend settings delegation failed.";
        this.latchFallback("handshake", detail, false, options.onFallback);
        return { launched: false, reason: "handshake", detail };
      }
      // Lease loss is fatal to the desktop, not a UI handshake failure.
      try {
        options.ownerLease.assertActive();
      } catch (error) {
        this.closeDelegation();
        this.state = "disposed";
        throw error;
      }
    }

    const initialStatus = options.getUpdateStatus?.();
    const snapshot = bloodFrontendUpdateStatusSchema.safeParse(initialStatus);
    let desktopControl: Awaited<ReturnType<typeof openBloodControl>>["grant"] | undefined;
    if (options.control && pairingUrl) {
      const control = await openBloodControl(options.control, () => {
        options.ownerLease.assertActive();
        if (this.hostLost || this.disposing || this.retirement) throw new Error("Inactive desktop");
      }).catch(() => null);
      this.control = control;
      desktopControl = control?.grant;
      // Quitting while the endpoint opens is not a frontend failure.
      if (this.disposing) {
        this.closeDelegation();
        return { launched: false };
      }
      // Lease loss is fatal to the desktop, not a UI handshake failure.
      try {
        options.ownerLease.assertActive();
      } catch (error) {
        this.closeDelegation();
        this.state = "disposed";
        throw error;
      }
      if (!control || this.hostLost) {
        const detail = "Desktop control unavailable.";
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
            ...(desktopControl ? { desktopControl } : {}),
            ...(options.appVersion
              ? { appVersion: options.appVersion, channel: options.channel }
              : {}),
            ...(process.versions.electron ? { electronVersion: process.versions.electron } : {}),
            ...(snapshot.success ? { updateStatus: snapshot.data } : {}),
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
      this.latchFallback("handshake", detail, false, options.onFallback);
      return { launched: false, reason: "handshake", detail };
    }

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
      PORACODE_BLOOD_PRIVACY_V1: options.privacy ? "1" : "0",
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
        let receiveSettings: ((value: unknown) => void) | undefined;
        const receiveLine = (line: string) => {
          if (launchSettled) {
            if (!this.isActive || this.child !== child || this.retirement || this.disposing) return;
            let value: unknown;
            try {
              value = JSON.parse(line);
            } catch {
              return;
            }
            const message = bloodFrontendUpdateActionSchema.safeParse(value);
            if (message.success) {
              if (line.length <= 1024) options.onUpdateAction?.(message.data.action);
            } else if (Buffer.byteLength(line) <= BLOOD_FRONTEND_STDIN_LINE_MAX)
              receiveSettings?.(value);
            return;
          }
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

          if (this.disposing) {
            void terminateChildBounded(child, this.disposeGraceMs);
            resolveLaunch({ launched: false });
            return;
          }

          if (options.privacy)
            receiveSettings = desktopSettingsReceiver(
              (reply) => this.writeControl(reply),
              options.privacy,
              this.env,
              () => this.child === child && !this.disposing && !this.hostLost && !this.retirement,
            );
          this.state = "active";
          this.activeFrontend = "blood";
          this.readyAtMs = this.now();
          const current = options.getUpdateStatus?.();
          if (current && current !== initialStatus) this.sendUpdateStatus(current);
          if (this.pendingFocus) {
            this.pendingFocus = false;
            this.focus();
          }
          resolveLaunch({
            launched: true,
            ...(typeof child.pid === "number" ? { pid: child.pid } : {}),
          });
        };
        // One bounded reader across ready, including actions in the same chunk.
        // Discard an oversized line through its newline, never parse its tail.
        let pending = "";
        let discarding = false;
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
          for (let start = 0; start < chunk.length;) {
            const newline = chunk.indexOf("\n", start);
            const part = chunk.slice(start, newline < 0 ? chunk.length : newline);
            if (!launchSettled) {
              handshakeBytes += Buffer.byteLength(part) + 1;
              if (handshakeBytes > MAX_HANDSHAKE_STDOUT_BYTES) {
                failDuringLaunch(
                  "handshake",
                  "Blood Frontend exceeded stdout limit before signaling ready.",
                  true,
                );
                return;
              }
            }
            if (
              launchSettled &&
              pending.length + part.length >
                (receiveSettings ? BLOOD_FRONTEND_STDIN_LINE_MAX : 1024)
            )
              discarding = true;
            if (!discarding) pending += part;
            if (newline < 0) break;
            if (!discarding) receiveLine(pending);
            discarding = false;
            pending = "";
            start = newline + 1;
          }
        });
      } else {
        failDuringLaunch("handshake", "Blood Frontend stdout pipe is unavailable.", true);
        return;
      }

      child.once("error", (error) => {
        this.closeDelegation();
        if (!launchSettled) {
          failDuringLaunch(
            spawnErrorToFallbackReason(error),
            "Blood Frontend failed to launch.",
            false,
          );
        }
      });

      child.once("exit", (code, signal) => {
        this.closeDelegation();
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
    this.closeDelegation();
    this.cancelPendingLaunch?.();
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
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
    this.closeDelegation();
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

export function frontendOverride(
  env: NodeJS.ProcessEnv = process.env,
): FrontendRuntime | undefined {
  const value = env.PORACODE_FRONTEND;
  return value === "electron" || value === "blood" ? value : undefined;
}

export function electronFrontendStatus(
  resourcesDir: string,
  env: NodeJS.ProcessEnv = process.env,
): BloodFrontendRuntimeStatus {
  const override = env.PORACODE_BLOOD_FRONTEND_BIN?.trim();
  const installed = override
    ? verifyEnvOverrideBinary(override)
    : inspectStagedBinary(resourcesDir, process.platform, process.arch);
  return {
    activeFrontend: "electron",
    requestedFrontend: "electron",
    frontendEnvironmentOverride: frontendOverride(env) !== undefined,
    frontendAvailable: installed.ok,
    ...(installed.ok && installed.manifestVersion
      ? { frontendVersion: installed.manifestVersion }
      : {}),
  };
}

export async function resolveDesktopBloodFrontend(
  options: ResolveDesktopBloodFrontendOptions,
): Promise<DesktopBloodFrontend> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const helloTimeoutMs = options.helloTimeoutMs ?? BLOOD_FRONTEND_HELLO_TIMEOUT_MS;
  const execHello = options.execHello ?? defaultExecHello;

  const envFrontend = frontendOverride(env);
  const frontendEnvironmentOverride = envFrontend !== undefined;
  const requestedFrontend: FrontendRuntime =
    envFrontend ?? (options.savedBloodFrontend ? "blood" : "electron");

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

  const envBin = env.PORACODE_BLOOD_FRONTEND_BIN?.trim();
  const located = envBin
    ? verifyEnvOverrideBinary(envBin)
    : await verifyStagedBinary(options.resourcesDir, platform, arch);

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

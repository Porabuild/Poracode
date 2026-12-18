import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
  LockedComputerUseActionResult,
  LockedComputerUseStatus,
} from "@/shared/contracts/lockedComputerUse";
import {
  buildAdminPromptArgs,
  mapInstallerFailure,
  type LockedUseInstallerVerb,
} from "./adminCommand";

export const LOCKED_USE_RESOURCES_DIR_NAME = "locked-computer-use";
export const LOCKED_USE_INSTALLER_NAME = "locked-computer-use-installer";

/** The administrator prompt waits on the user, so allow 10 minutes. */
const ADMIN_PROMPT_TIMEOUT_MS = 10 * 60_000;

export function resolveLockedComputerUseResourcesDir(computerUseHelperRootDir: string): string {
  return join(dirname(computerUseHelperRootDir), LOCKED_USE_RESOURCES_DIR_NAME);
}

export interface AdminPromptResult {
  /** Exit code; null when the process was killed or could not start. */
  code: number | null;
  stdout: string;
  stderr: string;
}

export type AdminPromptRunner = (
  file: string,
  args: readonly string[],
  options: { timeoutMs: number },
) => Promise<AdminPromptResult>;

export const defaultAdminPromptRunner: AdminPromptRunner = (file, args, options) =>
  new Promise((resolve) => {
    execFile(
      file,
      [...args],
      { timeout: options.timeoutMs, maxBuffer: 1024 * 1024, encoding: "utf8" },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : null;
        resolve({ code, stdout, stderr });
      },
    );
  });

export interface LockedComputerUseController {
  status(): Promise<LockedComputerUseStatus>;
  install(): Promise<LockedComputerUseActionResult>;
  uninstall(): Promise<LockedComputerUseActionResult>;
}

export interface LockedComputerUseAdminOptions {
  /** `<resources>/locked-computer-use` folder; see `resolveLockedComputerUseResourcesDir`. */
  readonly resourcesDir: string;
  getStatus(): Promise<LockedComputerUseStatus>;
  prepareUninstall(): Promise<void>;
  refreshStatus(): Promise<LockedComputerUseStatus>;
  readonly platform?: NodeJS.Platform;
  readonly uid?: number | null;
  readonly runAdminPrompt?: AdminPromptRunner;
  readonly fileExists?: (path: string) => boolean;
}

/**
 * Main-local Locked Computer Use administrator prompt controller (macOS).
 *
 * Non-privileged status inspection and relock coordination live in
 * `poracode-hostd`. Only the `/usr/bin/osascript` elevation prompt runs in the
 * signed Electron main process, strictly reachable through local desktop IPC.
 */
export class LockedComputerUseAdmin implements LockedComputerUseController {
  private readonly platform: NodeJS.Platform;
  private readonly uid: number | null;
  private readonly runAdminPrompt: AdminPromptRunner;
  private readonly fileExists: (path: string) => boolean;
  private running: Promise<LockedComputerUseActionResult> | null = null;

  constructor(private readonly options: LockedComputerUseAdminOptions) {
    this.platform = options.platform ?? process.platform;
    this.uid = options.uid === undefined ? (process.getuid?.() ?? null) : options.uid;
    this.runAdminPrompt = options.runAdminPrompt ?? defaultAdminPromptRunner;
    this.fileExists = options.fileExists ?? existsSync;
  }

  get installerPath(): string {
    return join(this.options.resourcesDir, LOCKED_USE_INSTALLER_NAME);
  }

  status(): Promise<LockedComputerUseStatus> {
    return this.options.getStatus();
  }

  install(): Promise<LockedComputerUseActionResult> {
    return this.runExclusive("install");
  }

  uninstall(): Promise<LockedComputerUseActionResult> {
    return this.runExclusive("uninstall");
  }

  private async runExclusive(verb: LockedUseInstallerVerb): Promise<LockedComputerUseActionResult> {
    if (this.running) {
      return { ok: false, error: "busy", status: await this.options.getStatus() };
    }
    const run = this.runInstaller(verb);
    this.running = run;
    try {
      return await run;
    } finally {
      this.running = null;
    }
  }

  private async runInstaller(verb: LockedUseInstallerVerb): Promise<LockedComputerUseActionResult> {
    if (this.platform !== "darwin" || this.uid === null) {
      return { ok: false, error: "unsupported_platform", status: await this.options.getStatus() };
    }
    if (verb === "install") {
      // The plug-in only honors a helper signed by the app's own team; an
      // unsigned (development) build would install a plug-in that always
      // denies, so refuse before asking for an administrator password.
      const before = await this.options.getStatus();
      if (!before.signed) {
        return { ok: false, error: "unsigned_build", status: before };
      }
    } else {
      await this.options.prepareUninstall();
    }

    const installerPath = this.installerPath;
    if (!this.fileExists(installerPath)) {
      return { ok: false, error: "installer_missing", status: await this.options.getStatus() };
    }

    const result = await this.runAdminPrompt(
      "/usr/bin/osascript",
      buildAdminPromptArgs(installerPath, verb, this.uid),
      { timeoutMs: ADMIN_PROMPT_TIMEOUT_MS },
    );
    const status = await this.options.refreshStatus();
    if (result.code === 0) return { ok: true, status };
    const error = mapInstallerFailure(verb, result.stderr);
    return error === null ? { ok: true, status } : { ok: false, error, status };
  }
}

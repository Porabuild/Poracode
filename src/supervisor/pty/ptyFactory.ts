import { statSync } from "node:fs";
import { dirname, join, resolve, win32 } from "node:path";
import { readExecdArtifact } from "@/shared/execdArtifact";
import { execdResource } from "@/shared/runtimeResourceInventory";
import { resolveWslHelpersDir } from "../wsl/wslDeploy";
import type { WslExecPtyHost } from "../wsl/wslexec/pty";
import { spawnExecdPty, execdTargetForHost } from "./execdPtySpawn";
import type { ExecdExecutorService } from "./execdExecutorService";
import type { TerminalPtyFactory } from "./managedPty";

/** Trusted composition paths; never read from a provider config or public request. */
interface PtyAssets {
  bundleDirectory?: string;
  resourcesDirectory?: string;
}

function executorEnabled(): boolean {
  if (process.env.PORACODE_CONTROLLED_WINDOWS_EXECD === "1") return true;
  return process.platform !== "win32" && Boolean(process.env.PORACODE_EXECD_BIN);
}

export function resolveSupervisorExecdPath(assets: PtyAssets = {}): string | undefined {
  if (!executorEnabled()) return undefined;
  for (const key of ["PORACODE_EXECD_BIN", "PORACODE_CONTROLLED_WINDOWS_EXECD_PATH"]) {
    const executorPath = process.env[key];
    if (executorPath) {
      const executable = resolve(executorPath);
      try {
        if (statSync(executable).isFile()) return executable;
      } catch {
        // Check the staged artifact before giving up.
      }
    }
  }
  const target = execdTargetForHost();
  if (!target) return undefined;
  const helpers = resolveWslHelpersDir();
  const resources = assets.resourcesDirectory ?? (helpers ? dirname(helpers) : undefined);
  if (!resources) return undefined;
  try {
    const root = join(resources, "execd");
    execdResource(root);
    return readExecdArtifact(root, target).path;
  } catch {
    return undefined;
  }
}

export function createSupervisorPtyFactory(
  assets: PtyAssets = {},
  service?: ExecdExecutorService,
  wslExec?: WslExecPtyHost,
): TerminalPtyFactory {
  return (command, args, options, location, controlled, execution) => {
    if (!controlled) return spawnExecdPty(command, args, options);
    if (location.kind === "wsl" || /^(?:wsl|wsl\.exe)$/iu.test(win32.basename(command))) {
      // The WSL arm is admitted only when the selected distro can host the
      // custody daemon. Otherwise the refusal below stays exactly as honest
      // as it was before the capability existed.
      if (location.kind === "wsl" && wslExec?.isAvailable(location.distro)) {
        if (!execution) throw new Error("Executor authority was not established before admission.");
        return wslExec.openPty({
          distro: location.distro,
          command,
          args,
          options,
          execution,
          linuxPath: location.linuxPath,
        });
      }
      throw new Error(
        "Controlled WSL terminal execution cannot yet confirm Linux-child retirement. Use a terminal client in the selected distro, or explicitly select a native provider profile.",
      );
    }
    const nativeKind = process.platform === "win32" ? "windows" : "posix";
    if (location.kind !== nativeKind || !["x64", "arm64"].includes(process.arch))
      throw new Error(
        process.platform === "win32"
          ? "Controlled Windows terminal execution requires a native Windows project and an x64 or arm64 runtime."
          : "Controlled terminal execution requires a native project on this host and an x64 or arm64 runtime.",
      );
    if (service?.selected || resolveSupervisorExecdPath(assets)) {
      if (!service || !execution)
        throw new Error("Executor authority was not established before admission.");
      return service.openPty(command, args, options, execution);
    }
    if (process.platform !== "win32") {
      // POSIX hosts without a configured custody daemon keep the previous
      // direct-spawn behavior through the bridge instead of refusing to
      // launch; custody begins once the executor is configured above.
      return spawnExecdPty(command, args, options);
    }
    throw new Error(
      "The controlled terminal executor is not configured for this runtime. Enable the executor (PORACODE_CONTROLLED_WINDOWS_EXECD=1) with a staged poracode-execd, or rebuild this runtime; no provider was started.",
    );
  };
}

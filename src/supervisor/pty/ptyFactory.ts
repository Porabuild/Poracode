import { existsSync, lstatSync, statSync } from "node:fs";
import { dirname, join, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node-pty";
import { readExecdArtifact } from "@/shared/execdArtifact";
import { execdResource } from "@/shared/runtimeResourceInventory";
import { readPtyJobOwnerArtifact } from "@/shared/ptyJobOwnerArtifact";
import { resolveWslHelpersDir } from "../wsl/wslDeploy";
import type { WslExecPtyHost } from "../wsl/wslexec/pty";
import type { ExecdExecutorService } from "./execdExecutorService";
import type { TerminalPtyFactory } from "./managedPty";
import { WindowsPty } from "./windowsPty";

/** Trusted composition paths; never read from a provider config or public request. */
interface PtyAssets {
  bundleDirectory?: string;
  resourcesDirectory?: string;
}

export function resolveSupervisorExecdPath(assets: PtyAssets = {}): string | undefined {
  if (process.env.PORACODE_CONTROLLED_WINDOWS_EXECD !== "1") return undefined;
  const executorPath = process.env.PORACODE_CONTROLLED_WINDOWS_EXECD_PATH;
  if (executorPath) {
    const executable = resolve(executorPath);
    try {
      if (statSync(executable).isFile()) return executable;
    } catch {
      // Check the staged artifact before falling back to the legacy owner.
    }
  }
  const helpers = resolveWslHelpersDir();
  const resources = assets.resourcesDirectory ?? (helpers ? dirname(helpers) : undefined);
  if (!resources) return undefined;
  try {
    const root = join(resources, "execd");
    execdResource(root);
    return readExecdArtifact(root, process.arch === "arm64" ? "win32-arm64" : "win32-x64").path;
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
    if (!controlled || process.platform !== "win32") return spawn(command, args, options);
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
    if (location.kind !== "windows" || !["x64", "arm64"].includes(process.arch))
      throw new Error(
        "Controlled Windows terminal execution requires a native Windows project and an x64 or arm64 runtime.",
      );
    if (service?.selected || resolveSupervisorExecdPath(assets)) {
      if (!service || !execution)
        throw new Error("Executor authority was not established before admission.");
      return service.openPty(command, args, options, execution);
    }
    const helpers = resolveWslHelpersDir();
    const resources = assets.resourcesDirectory ?? (helpers ? dirname(helpers) : undefined);
    if (!resources)
      throw new Error(
        "Windows PTY owner resources are not configured. Rebuild or reinstall the selected runtime.",
      );
    const target = process.arch === "arm64" ? "win32-arm64" : "win32-x64";
    let owner: ReturnType<typeof readPtyJobOwnerArtifact>;
    try {
      owner = readPtyJobOwnerArtifact(join(resources, "pty-job-owner"), target);
    } catch (cause) {
      throw new Error(
        "The selected runtime's Windows PTY owner is unavailable or incompatible. Rebuild or reinstall that runtime; no provider was started.",
        { cause },
      );
    }
    const directory =
      assets.bundleDirectory ??
      (typeof __dirname !== "undefined" ? __dirname : dirname(fileURLToPath(import.meta.url)));
    const brokerPath = join(
      directory.replace(/([\\/])app\.asar([\\/])/u, "$1app.asar.unpacked$2"),
      "ptyBroker.cjs",
    );
    if (!existsSync(brokerPath) || !lstatSync(brokerPath).isFile())
      throw new Error(
        "The selected runtime's PTY broker is missing. Rebuild or reinstall that runtime.",
      );
    return new WindowsPty(command, args, options, { helperPath: owner.path, brokerPath });
  };
}

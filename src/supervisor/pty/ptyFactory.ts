import { statSync } from "node:fs";
import { dirname, join, resolve, win32 } from "node:path";
import type { ProjectLocation } from "@/shared/contracts";
import type { ExecdTerminalOscFrame } from "@/shared/contracts/execd";
import { readExecdArtifact } from "@/shared/execdArtifact";
import { execdResource } from "@/shared/runtimeResourceInventory";
import { resolveWslHelpersDir } from "../wsl/wslDeploy";
import type { WslExecPtyHost } from "../wsl/wslexec/pty";
import { spawnExecdPty, execdTargetForHost, resolveExecdBinaryPath } from "./execdPtySpawn";
import type { ExecdExecutorService } from "./execdExecutorService";
import type { ExecdTerminalRuleOptions } from "./execdWindowsPty";
import type { ControlledPtyExecution, IPty, IWindowsPtyForkOptions } from "./managedPty";

/**
 * One live executor PTY's rule table plus its pre-extracted OSC subscription.
 * `onOscEvent` is not an executor start-frame rule: the handle exposes it as
 * an event, and the wiring below subscribes on the caller's behalf.
 */
export interface ExecutorTerminalCallbacks extends ExecdTerminalRuleOptions {
  onOscEvent?(frame: ExecdTerminalOscFrame): void;
}

/**
 * The shared `TerminalPtyFactory` contract plus one optional terminal-rule
 * table. The extra slot is optional, so this remains assignable to
 * `TerminalPtyFactory`; production composition forwards rest arguments to it.
 */
export type TerminalPtyFactoryWithCallbacks = (
  command: string,
  args: string[],
  options: IWindowsPtyForkOptions,
  location: ProjectLocation,
  controlled: boolean,
  execution?: ControlledPtyExecution,
  terminal?: ExecutorTerminalCallbacks,
) => IPty;

/** Subscribe to a handle's pre-extracted OSC batches when it exposes them. */
export function bindExecutorTerminalOsc(
  pty: IPty,
  onOscEvent: (frame: ExecdTerminalOscFrame) => void,
): void {
  const subscribe = (pty as { onOscEvent?: unknown }).onOscEvent;
  if (typeof subscribe !== "function") return;
  (subscribe as (listener: (frame: ExecdTerminalOscFrame) => void) => { dispose(): void }).call(
    pty,
    onOscEvent,
  );
}

/** Trusted composition paths; never read from a provider config or public request. */
interface PtyAssets {
  bundleDirectory?: string;
  resourcesDirectory?: string;
}

function executorSupportedOnHost(): boolean {
  return (
    process.platform === "win32" || process.platform === "darwin" || process.platform === "linux"
  );
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function packagedExecdPath(target: string): string | undefined {
  const resourcesPath = process.resourcesPath;
  if (typeof resourcesPath !== "string" || resourcesPath.length === 0) return undefined;
  const root = join(resourcesPath, "execd");
  try {
    execdResource(root);
    return readExecdArtifact(root, target as Parameters<typeof readExecdArtifact>[1]).path;
  } catch {
    // A packaged layout without the staged manifest still resolves below.
  }
  const names =
    process.platform === "win32"
      ? ["poracode-execd.exe", "execd-v1.exe"]
      : ["poracode-execd", "execd-v1"];
  for (const name of names) {
    const candidate = join(root, target, name);
    if (isFile(candidate)) return candidate;
  }
  return undefined;
}

export function resolveSupervisorExecdPath(assets: PtyAssets = {}): string | undefined {
  if (!executorSupportedOnHost()) return undefined;
  const executorOverride = process.env.PORACODE_EXECD_BIN;
  if (executorOverride) {
    const executable = resolve(executorOverride);
    if (isFile(executable)) return executable;
    // Check the packaged/staged/dev artifacts before giving up.
  }
  const target = execdTargetForHost();
  if (!target) return undefined;
  if (process.platform !== "win32") {
    const packaged = packagedExecdPath(target);
    if (packaged) return packaged;
  }
  const helpers = resolveWslHelpersDir();
  const resources = assets.resourcesDirectory ?? (helpers ? dirname(helpers) : undefined);
  if (resources) {
    try {
      const root = join(resources, "execd");
      execdResource(root);
      return readExecdArtifact(root, target).path;
    } catch {
      // Fall through to the dev fallback on POSIX below.
    }
  }
  if (process.platform !== "win32") {
    // Packaged/dev resolution (including a cargo debug build) is the last
    // POSIX fallback; Windows keeps the strict staged-artifact refusal.
    return resolveExecdBinaryPath(assets);
  }
  return undefined;
}

export function createSupervisorPtyFactory(
  assets: PtyAssets = {},
  service?: ExecdExecutorService,
  wslExec?: WslExecPtyHost,
): TerminalPtyFactoryWithCallbacks {
  return (command, args, options, location, controlled, execution, terminal) => {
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
      const pty = terminal
        ? service.openPty(command, args, options, execution, terminal)
        : service.openPty(command, args, options, execution);
      if (terminal?.onOscEvent) bindExecutorTerminalOsc(pty, terminal.onOscEvent);
      return pty;
    }
    throw new Error(
      process.platform === "win32"
        ? "The controlled terminal executor is not configured for this runtime. Stage a poracode-execd artifact or set PORACODE_EXECD_BIN, or rebuild this runtime; no provider was started."
        : "The controlled terminal executor is not configured for this runtime. Build or stage a poracode-execd binary or set PORACODE_EXECD_BIN, or rebuild this runtime; no provider was started.",
    );
  };
}

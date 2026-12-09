import { existsSync } from "node:fs";
import { join } from "node:path";
import { WSLEXEC_BINARY_NAME } from "./protocol";

/**
 * Same env contract as `resolveWslHelpersDir` (`wslDeploy.ts`), duplicated
 * here so host-approved gates can read the capability without loading the
 * supervisor's staging/runtime graph into the host process.
 */
export function resolveWslexecHelpersDir(): string | undefined {
  return process.env.PORACODE_WSL_HELPERS_DIR ?? process.env.PORACODE_WSL_WATCHER_DIR;
}

/**
 * Resolve the Windows-side staged binary for a distro architecture. Mirrors
 * `wslfsBinaryPath`: a missing artifact is honestly "unavailable", never a
 * thrown error, so callers can fall back without a partially started daemon.
 */
export function wslExecBinaryPath(
  arch: "x64" | "arm64",
  helpersDir: string | undefined = resolveWslexecHelpersDir(),
): string | undefined {
  if (!helpersDir) return undefined;
  const candidate = join(helpersDir, "wslexec", `linux-${arch}`, WSLEXEC_BINARY_NAME);
  return existsSync(candidate) ? candidate : undefined;
}

/**
 * Synchronous capability probe used by gates that must decide before any
 * process effect (the pty factory and the host journal gate). WSL2 runs the
 * host architecture (an x64 distro on x64 Windows, arm64 on arm64 Windows),
 * so only that target is a meaningful answer; the distro arch is still
 * probed before the daemon starts.
 */
export function hasStagedWslexecHelper(helpersDir?: string): boolean {
  return wslExecBinaryPath(process.arch === "arm64" ? "arm64" : "x64", helpersDir) !== undefined;
}

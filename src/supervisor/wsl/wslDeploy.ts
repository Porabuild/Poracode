import { existsSync } from "node:fs";
import { toWslUncPath } from "@/shared/wsl";
import { invalidateDistroExecutableCache, markDistroBinaryExecutable } from "./runtime";
import { getWslStagingService, type WslStagingService } from "./staging";

/**
 * Shared staging for native WSL helpers and provider plugins.
 *
 * Every copy runs in the supervisor-owned staging worker over
 * `\\wsl.localhost\<distro>\...` UNC paths. There is no synchronous entry
 * point: callers await, so a stalled distro only ever stalls its own
 * operation while the supervisor event loop (and every other session) keeps
 * advancing.
 */

export interface WslHomeDeployResult {
  /** Linux path of the user's home directory inside the distro. */
  home: string;
  /** Linux path of the deploy base (`<home>/.poracode`). */
  linuxBaseDir: string;
}

export interface WslDeployFile {
  /** Absolute Windows source path. */
  src: string;
  /**
   * POSIX-style path relative to `<home>/.poracode/` inside the distro.
   * Example: `"wslexec/poracode-wslexec"` →
   * `~/.poracode/wslexec/poracode-wslexec`.
   */
  relDest: string;
}

export interface WslBaseDeployResult {
  /** Linux path of the deploy base inside the distro. */
  linuxBaseDir: string;
  /** Number of staged files written or overwritten during this deploy. */
  filesWritten?: number;
}

export interface WslDeployOptions {
  /** Test seam: replace the shared staging service. */
  staging?: WslStagingService;
  signal?: AbortSignal;
}

/**
 * Resolve the directory containing WSL helper assets shipped with the app
 * from the directory supplied by the current host.
 */
export function resolveWslHelpersDir(): string | undefined {
  return process.env.PORACODE_WSL_HELPERS_DIR;
}

/**
 * Idempotently stage a set of files into a WSL distro's
 * `<home>/.poracode/<relDest>`. Returns the resolved home + linuxBaseDir on
 * success, or `null` when `$HOME` cannot be resolved, a source file is
 * missing, or the staging worker fails.
 *
 * Content-addressed freshness: a destination whose bytes already match the
 * source is left alone, and every write lands through a temp file + rename so
 * a reader never sees a partial helper.
 */
export async function deployFilesToWslHome(
  distro: string,
  files: readonly WslDeployFile[],
  options?: WslDeployOptions,
): Promise<WslHomeDeployResult | null> {
  if (!filesArePresent(files)) return null;
  const staging = options?.staging ?? getWslStagingService();
  const home = await staging.resolveHome(distro, options);
  if (!home) return null;
  const linuxBaseDir = `${home}/.poracode`;
  try {
    const result = await staging.deployHome(distro, { home, files }, options);
    if (result.filesWritten > 0) {
      for (const file of files) {
        invalidateDistroExecutableCache(distro, `${linuxBaseDir}/${file.relDest}`);
      }
    }
  } catch {
    return null;
  }
  return { home, linuxBaseDir };
}

/** Copies over UNC can lose their execute bit. Never launch a daemon
 * until its path has been checked inside the target distribution. */
export async function deployExecutablesToWslHome(distro: string, files: readonly WslDeployFile[]) {
  const deployed = await deployFilesToWslHome(distro, files);
  if (!deployed) return null;
  for (const file of files) {
    if (!(await markDistroBinaryExecutable(distro, deployed.linuxBaseDir + "/" + file.relDest)))
      return null;
  }
  return deployed;
}

/**
 * Stage a file set under a content-addressed `/tmp/<baseName>-<hash>` base
 * inside the distro. Identical content shares one directory (single-flight
 * per distro), and two different file sets can never overwrite each other.
 */
export async function deployFilesToWslTempBase(
  distro: string,
  baseName: string,
  files: readonly WslDeployFile[],
  options?: WslDeployOptions,
): Promise<WslBaseDeployResult | null> {
  if (!filesArePresent(files)) return null;
  try {
    const staging = options?.staging ?? getWslStagingService();
    const deployed = await staging.deployTemp(distro, { baseName, files }, options);
    if ((deployed.filesWritten ?? 0) > 0) {
      invalidateDistroExecutableCache(distro, deployed.linuxBaseDir);
    }
    return deployed;
  } catch {
    return null;
  }
}

/**
 * Best-effort removal for a staged path, isolated in the staging worker.
 * Cleanup is advisory: callers await it so the removal is visible to later
 * staging work, but a failure never fails the operation that owns the
 * resource.
 */
export async function removeWslStagedPath(
  distro: string,
  linuxPath: string,
  options?: WslDeployOptions,
): Promise<void> {
  try {
    const staging = options?.staging ?? getWslStagingService();
    await staging.remove(distro, toWslUncPath(distro, linuxPath), options);
    invalidateDistroExecutableCache(distro, linuxPath);
  } catch {
    // Cleanup is best effort.
  }
}

function filesArePresent(files: readonly WslDeployFile[]): boolean {
  return files.every((file) => existsSync(file.src));
}

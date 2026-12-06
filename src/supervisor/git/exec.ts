import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join, normalize, posix, win32 } from "node:path";
import { promisify } from "node:util";
import type { GitRemoteInfo, ProjectLocation, RemoteHostPlatform } from "@/shared/contracts";
import { parseForgeRemote } from "@/shared/forgeRemote";
import { resolvePoracodePaths } from "@/shared/poracodePaths";
import { attachErrorDetails, errorDetail, msg } from "@/shared/messages";
import { getProjectName } from "@/shared/wsl";
import { sanitizeWorktreeBranchName, sanitizeWorktreePathSegment } from "@/shared/worktree";
import { attachChildProcessTreeCleanup } from "@/shared/processTree";
import type { WslBridgeClient, WslGitExecResult } from "../wsl/bridge/client";
import {
  getPrimedPosixEnv,
  getProjectShellEnv,
  primeProjectShellEnv,
} from "../agents/base/processRuntime";
import {
  admitGitProcess,
  classifyGitProcess,
  firstGitSubcommandToken,
  gitProcessAdmissionUsage,
  type GitProcessAdmissionTicket,
  type GitProcessClass,
} from "./gitProcessAdmission";
import { disposeGitExecWorker, execGitOnWorkerThread } from "./gitExecWorkerClient";
import { disposeNativeGitHelper } from "./gitNativeHelperClient";
import { mkdir } from "node:fs/promises";

export { disposeGitExecWorker, disposeNativeGitHelper };

const execFileAsync = promisify(execFile);

function execFileWithInput(
  command: string,
  args: string[],
  options: Parameters<typeof execFile>[2],
  input: string,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    let stdinError: Error | undefined;
    let settled = false;
    const settle = (error: Error | null, result?: { stdout: string; stderr: string }): void => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve(result!);
    };
    const child = execFile(command, args, options, (error, stdout, stderr) => {
      const stdoutText = typeof stdout === "string" ? stdout : stdout.toString("utf8");
      const stderrText = typeof stderr === "string" ? stderr : stderr.toString("utf8");
      if (error) {
        Object.assign(error, { stdout: stdoutText, stderr: stderrText });
        settle(error);
        return;
      }
      settle(stdinError ?? null, { stdout: stdoutText, stderr: stderrText });
    });
    attachChildProcessTreeCleanup(child);
    if (!child.stdin) {
      child.kill();
      settle(new Error(`Unable to write stdin for ${command}.`));
      return;
    }
    // A child may reject its argv and exit before consuming stdin. Without an
    // error listener the resulting EPIPE becomes an uncaught supervisor error.
    // Save it for the command callback, whose stderr remains the authoritative
    // diagnostic when the child itself failed.
    child.stdin.once("error", (error) => {
      stdinError = error;
    });
    child.stdin.end(input);
  });
}

export const GIT_STATUS_TIMEOUT = 10_000;
export const GIT_DIFF_TIMEOUT = 15_000;
export const GIT_NETWORK_TIMEOUT = 30_000;
export const GIT_DEFAULT_TIMEOUT = 15_000;
// Cloning a repository can pull a lot of history over the network; allow plenty
// of time before giving up so large repos don't fail spuriously.
export const GIT_CLONE_TIMEOUT = 600_000;
// Operations that invoke user-defined hooks (pre-commit lint/typecheck/test, etc.).
// Generous bound so common hook chains complete; still finite so a hung hook can't pin the UI forever.
export const GIT_HOOK_TIMEOUT = 300_000;
// Adding a worktree checks out every tracked file and can invoke post-checkout
// hooks. Keep its Git deadline below the long remote request budget so the
// caller normally receives the result instead of abandoning a live checkout.
export const GIT_WORKTREE_ADD_TIMEOUT = 240_000;
// Removing a worktree deletes its whole checkout from disk. Worktrees can carry
// multi-gigabyte ignored trees (node_modules, build output), and killing git
// mid-delete leaves a half-removed husk that later removals refuse to touch.
export const GIT_WORKTREE_REMOVE_TIMEOUT = 600_000;

/**
 * Force `core.quotepath=false` on every git invocation. With the default
 * (`true`), git C-quotes non-ASCII bytes in porcelain/numstat output — e.g.
 * `файл.txt` prints as `"\321\204\320\260\320\271\320\273.txt"` — which our
 * parsers would then treat as the literal path, corrupting the git panel and
 * every per-path operation. Passing it via `-c` overrides the user's config for
 * this process only. The `-c` pair MUST precede the git subcommand.
 */
const QUOTEPATH_DISABLE_ARGS = ["-c", "core.quotepath=false"];

/** Prepend the quotepath override in front of a git subcommand's args. */
export function withQuotePathDisabled(args: string[]): string[] {
  return [...QUOTEPATH_DISABLE_ARGS, ...args];
}

let wslGitBridgeClient: WslBridgeClient | undefined;

export function setWslGitBridgeClient(client: WslBridgeClient | undefined): void {
  wslGitBridgeClient = client;
}

export interface WslGitBatchCommand {
  cwd: string;
  args: string[];
  env?: Record<string, string>;
  loginEnv?: boolean;
  /** Written to the command's stdin, then closed. */
  input?: string;
}

export async function execGitBatchWslBridge(
  location: ProjectLocation & { kind: "wsl" },
  commands: WslGitBatchCommand[],
  timeoutMs: number,
  options?: { signal?: AbortSignal },
): Promise<WslGitExecResult[]> {
  const client = wslGitBridgeClient;
  if (!client) {
    throw new Error(`WSL bridge unavailable for Git in distro "${location.distro}"`);
  }
  if (commands.length === 0) return [];

  // The WSL bridge starts one child per command concurrently. Split an
  // arbitrarily large caller batch into bounded, same-class chunks, admitting
  // and releasing each chunk independently. This preserves positional result
  // order, supports projects with many worktrees, and prevents one mixed batch
  // from charging short reads to the long pool (or vice versa).
  const results: WslGitExecResult[] = [];
  let offset = 0;
  while (offset < commands.length) {
    const batchClass: GitProcessClass = classifyGitProcess(commands[offset]!.args);
    const classLimit = gitProcessAdmissionUsage()[batchClass].limit;
    const chunk: WslGitBatchCommand[] = [];
    while (
      offset + chunk.length < commands.length &&
      chunk.length < classLimit &&
      classifyGitProcess(commands[offset + chunk.length]!.args) === batchClass
    ) {
      chunk.push(commands[offset + chunk.length]!);
    }
    const ticket = await admitGitProcess(batchClass, {
      units: chunk.length,
      environment: location.kind,
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    try {
      const result = await client.gitBatch(location, {
        commands: chunk.map((command) => ({
          ...command,
          args: withQuotePathDisabled(command.args),
          ...(command.loginEnv === undefined ? { loginEnv: true } : {}),
        })),
        timeoutMs,
      });
      results.push(...result.results);
    } finally {
      ticket.release();
    }
    offset += chunk.length;
  }
  return results;
}

export async function ghVersionWslBridge(
  location: ProjectLocation & { kind: "wsl" },
  timeoutMs: number,
): Promise<boolean | undefined> {
  const client = wslGitBridgeClient;
  if (!client) return undefined;
  try {
    const result = await client.ghVersion(location, {
      cwd: location.linuxPath,
      loginEnv: true,
      timeoutMs,
    });
    return result.ok;
  } catch {
    return undefined;
  }
}

export async function execGit(
  location: ProjectLocation,
  args: string[],
  options?: {
    timeout?: number;
    allowNonZeroExit?: boolean;
    acceptedExitCodes?: readonly number[];
    env?: Record<string, string>;
    input?: string;
    maxBuffer?: number;
    /** Explicit admission class override; defaults to the declared subcommand policy. */
    admissionClass?: GitProcessClass;
    /** Cancels admission while queued; local children also honor it mid-run. */
    signal?: AbortSignal;
  },
): Promise<string> {
  // Admission runs outside the command try/catch: queue overflow, admission
  // wait timeout and queued cancellation stay typed admission refusals and are
  // never re-wrapped as Git command failures. The permit is released exactly
  // once when the awaited command settles — the exec callback/reap boundary
  // for local children, the bridge call settling for WSL. The admit site is
  // the only place that knows the execution environment and subcommand, so it
  // declares both for the diagnostics gauges (no subcommand tag on batch
  // chunks: their permits cover several commands and are never fetch-counted).
  const subcommand = firstGitSubcommandToken(args);
  const ticket = await admitGitProcess(options?.admissionClass ?? classifyGitProcess(args), {
    environment: location.kind,
    ...(subcommand !== undefined ? { subcommand } : {}),
    ...(options?.signal ? { signal: options.signal } : {}),
  });
  try {
    return await execGitAdmitted(location, args, options);
  } finally {
    ticket.release();
  }
}

/** Reserve checkout capacity before stashing or preparing an owned branch. */
export function reserveWorktreeCheckout(
  location: ProjectLocation,
): Promise<GitProcessAdmissionTicket> {
  return admitGitProcess("checkout", { environment: location.kind, subcommand: "worktree" });
}

/** Execute the one worktree-add command covered by a caller-owned reservation. */
export function execGitWithCheckoutReservation(
  location: ProjectLocation,
  args: string[],
  ticket: GitProcessAdmissionTicket,
  timeout: number,
): Promise<string> {
  if (
    ticket.gitClass !== "checkout" ||
    ticket.units !== 1 ||
    classifyGitProcess(args) !== "checkout"
  ) {
    throw new TypeError("A worktree checkout requires its checkout admission reservation.");
  }
  return execGitAdmitted(location, args, { timeout });
}

/**
 * GUI-launched macOS/Linux hosts often receive a minimal service PATH without
 * Homebrew, Bun, or version-manager shims. WSL Git already runs with the
 * distro's login-shell environment; native hook-running commands need the
 * same user environment so hooks behave as they do in a terminal. Long and
 * checkout operations include the network/hook commands, while `checkout` and
 * `switch` are short admissions that can still run post-checkout hooks. They
 * can pay for one cached project-scoped probe. Status/diff reads run
 * constantly (sometimes once per worktree), so they only reuse a capture that
 * already exists.
 */
async function posixGitShellEnv(
  cwd: string,
  args: readonly string[],
): Promise<Record<string, string> | undefined> {
  const cached = getProjectShellEnv(cwd) ?? getPrimedPosixEnv();
  const subcommand = firstGitSubcommandToken(args);
  const hookCapable =
    classifyGitProcess(args) !== "short" || subcommand === "checkout" || subcommand === "switch";
  if (!hookCapable) return cached;
  return (await primeProjectShellEnv(cwd).catch(() => undefined)) ?? cached;
}

async function execGitAdmitted(
  location: ProjectLocation,
  args: string[],
  options?: {
    timeout?: number;
    allowNonZeroExit?: boolean;
    acceptedExitCodes?: readonly number[];
    env?: Record<string, string>;
    input?: string;
    maxBuffer?: number;
    signal?: AbortSignal;
  },
): Promise<string> {
  const timeout = options?.timeout ?? GIT_DEFAULT_TIMEOUT;
  const maxBuffer = options?.maxBuffer ?? 50 * 1024 * 1024;

  try {
    if (location.kind === "wsl") {
      const bridgeResult = await execGitWslBridge(
        location,
        args,
        timeout,
        options?.env,
        options?.input,
      );
      if (bridgeResult.stdout.length > maxBuffer) {
        throw new Error(`Git output exceeded the ${maxBuffer}-byte limit`);
      }
      if (bridgeResult.ok) return bridgeResult.stdout;
      if (options?.acceptedExitCodes?.includes(bridgeResult.exitCode)) return bridgeResult.stdout;
      if (options?.allowNonZeroExit && bridgeResult.stdout) return bridgeResult.stdout;
      throw gitBridgeResultToError(bridgeResult);
    }

    const shellEnv =
      location.kind === "posix" ? await posixGitShellEnv(location.path, args) : undefined;
    const env = {
      ...process.env,
      ...(shellEnv ?? {}),
      GIT_OPTIONAL_LOCKS: "0",
      ...(options?.env ?? {}),
    };
    const fullArgs = withQuotePathDisabled(args);
    const workerExec = execGitOnWorkerThread({
      command: "git",
      args: fullArgs,
      cwd: location.path,
      env,
      timeout,
      maxBuffer,
      ...(options?.input !== undefined ? { stdinInput: options.input } : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    if (workerExec) {
      const { stdout } = await workerExec;
      return stdout;
    }

    const execOptions = {
      cwd: location.path,
      env,
      timeout,
      maxBuffer,
      windowsHide: true,
      ...(options?.signal ? { signal: options.signal } : {}),
    };
    if (options?.input !== undefined) {
      return (await execFileWithInput("git", fullArgs, execOptions, options.input)).stdout;
    }
    const pending = execFileAsync("git", fullArgs, execOptions);
    attachChildProcessTreeCleanup(pending.child);
    return (await pending).stdout;
  } catch (error: unknown) {
    if (
      options?.signal?.aborted &&
      error instanceof Error &&
      (error.name === "AbortError" || (error as Error & { code?: string }).code === "ABORT_ERR")
    ) {
      throw error;
    }
    if (
      options?.acceptedExitCodes &&
      error &&
      typeof error === "object" &&
      "code" in error &&
      typeof error.code === "number" &&
      options.acceptedExitCodes.includes(error.code)
    ) {
      return "stdout" in error ? String(error.stdout ?? "") : "";
    }
    if (options?.allowNonZeroExit && error && typeof error === "object" && "stdout" in error) {
      const stdout = String((error as { stdout: unknown }).stdout);
      if (stdout) {
        return stdout;
      }
    }
    throw buildGitCommandError(args[0]!, error);
  }
}

async function execGitWslBridge(
  location: ProjectLocation & { kind: "wsl" },
  args: string[],
  timeoutMs: number,
  env: Record<string, string> | undefined,
  input?: string,
): Promise<WslGitExecResult> {
  const client = wslGitBridgeClient;
  if (!client) {
    throw new Error(`WSL bridge unavailable for Git in distro "${location.distro}"`);
  }
  return await client.gitExec(location, {
    cwd: location.linuxPath,
    args: withQuotePathDisabled(args),
    loginEnv: true,
    timeoutMs,
    ...(env ? { env } : {}),
    ...(input !== undefined ? { input } : {}),
  });
}

function gitBridgeResultToError(result: WslGitExecResult): Error {
  const error = new Error(
    result.error || result.stderr || `git exited ${result.exitCode}`,
  ) as Error & {
    stdout?: string;
    stderr?: string;
    code?: number;
    signal?: string;
  };
  error.stdout = result.stdout;
  error.stderr = result.stderr;
  error.code = result.exitCode;
  if (result.signal) error.signal = result.signal;
  return error;
}

/**
 * Wrap a child_process error into a user-facing message that preserves the
 * original stderr as a separate detail block. Node's promisified `execFile`
 * truncates stderr inside `error.message`, so we read the full `error.stderr`
 * field and attach it via the {@link DETAILS_SENTINEL} so the renderer can
 * disclose it without parsing the truncated message tail.
 */
function buildGitCommandError(command: string, error: unknown): Error {
  const stderr = extractStderr(error);
  const summary = msg("git.commandFailed", { command, detail: errorDetail(error) });
  const message = stderr ? attachErrorDetails(summary, stderr) : summary;
  return new Error(message, { cause: error });
}

function extractStderr(error: unknown): string {
  if (!error || typeof error !== "object" || !("stderr" in error)) return "";
  const raw = (error as { stderr: unknown }).stderr;
  return typeof raw === "string" ? raw.trim() : "";
}

export function toForwardSlash(path: string): string {
  return path.replace(/\\/g, "/");
}

export function normalizeWorktreePath(location: ProjectLocation, path: string): string {
  if (location.kind === "wsl") {
    return path;
  }
  return normalize(path).replace(/\\/g, "/").toLowerCase();
}

export function getLocationIdentity(location: ProjectLocation): string {
  if (location.kind === "wsl") {
    return `wsl:${location.distro}:${location.linuxPath}`;
  }
  if (location.kind === "windows") {
    return `windows:${toForwardSlash(location.path).toLowerCase()}`;
  }
  return `posix:${location.path}`;
}

function getWorktreeRepoDirName(location: ProjectLocation): string {
  const repoName = sanitizeWorktreePathSegment(getProjectName(location));
  const hash = createHash("sha256").update(getLocationIdentity(location)).digest("hex").slice(0, 4);
  return `${repoName}-${hash}`;
}

async function resolveWslHomeDirectory(distro: string): Promise<string> {
  if (!wslGitBridgeClient) {
    throw new Error(msg("git.wsl.homeNotFound", { distro }));
  }
  const result = await wslGitBridgeClient.home({
    kind: "wsl",
    distro,
    linuxPath: "/",
    uncPath: `\\\\wsl.localhost\\${distro}\\`,
  });
  if (!result.home) {
    throw new Error(msg("git.wsl.homeNotFound", { distro }));
  }
  return result.home;
}

export interface WorktreePathOptions {
  /** Worktree root; falls back to the built-in default per location when absent. */
  root?: string;
  /** Skip the disambiguating `<repo-hash>` segment (project-relative placement). */
  omitRepoDir?: boolean;
}

/** Built-in default worktree root for a location (`~/.poracode/worktrees`). */
export async function resolveBuiltInWorktreeRoot(location: ProjectLocation): Promise<string> {
  if (location.kind === "wsl") {
    const homePath = await resolveWslHomeDirectory(location.distro);
    return posix.join(homePath, ".poracode", "worktrees");
  }
  return resolvePoracodePaths(join(homedir(), ".poracode")).worktreesDir;
}

export async function computeDefaultWorktreePath(
  location: ProjectLocation,
  branch: string,
  options?: WorktreePathOptions,
): Promise<string> {
  const branchDir = sanitizeWorktreeBranchName(branch);
  const segments = options?.omitRepoDir
    ? [branchDir]
    : [getWorktreeRepoDirName(location), branchDir];
  if (location.kind === "wsl") {
    const root = options?.root ?? (await resolveBuiltInWorktreeRoot(location));
    return posix.join(root, ...segments);
  }
  const root = options?.root ?? (await resolveBuiltInWorktreeRoot(location));
  return join(root, ...segments);
}

export async function ensureWorktreeParentExists(
  location: ProjectLocation,
  worktreePath: string,
): Promise<void> {
  if (location.kind === "wsl") {
    const parentPath = posix.dirname(worktreePath);
    if (!wslGitBridgeClient) {
      throw new Error(`WSL bridge unavailable for Git in distro "${location.distro}"`);
    }
    await wslGitBridgeClient.mkdir({ ...location, linuxPath: parentPath }, parentPath, {
      recursive: true,
    });
    return;
  }

  await mkdir(dirname(worktreePath), { recursive: true });
}

export async function removeWslPathViaBridge(
  location: ProjectLocation & { kind: "wsl" },
  path: string,
  options: { recursive?: boolean; force?: boolean },
): Promise<boolean> {
  if (!wslGitBridgeClient) return false;
  try {
    await wslGitBridgeClient.rm({ ...location, linuxPath: posix.dirname(path) }, path, options);
    return true;
  } catch {
    return false;
  }
}

function detectPlatform(hostname: string): RemoteHostPlatform {
  const normalized = hostname.toLowerCase();
  if (normalized === "github.com" || normalized.includes("github")) return "github";
  if (normalized === "gitlab.com" || normalized.includes("gitlab")) return "gitlab";
  if (normalized === "bitbucket.org" || normalized.includes("bitbucket")) return "bitbucket";
  return "unknown";
}

/**
 * Path of a child folder (e.g. a freshly cloned repo) inside a parent location.
 * Mirrors the join rules of the main process's `createProjectDirectory`: posix
 * uses `/`, while windows and WSL clones live at the parent's UNC path joined
 * with `\` so the renderer can derive the project location from the result.
 *
 * The WSL UNC path is intentionally kept even for DrvFs (`/mnt/c/...`) parents:
 * this is a project identity, not a host fs path, and a `C:\` path would make
 * the renderer register the clone as a Windows project instead of a WSL one.
 * Host fs access must use `getWslLocationHostFsPath` instead.
 */
export function resolveClonedProjectPath(parent: ProjectLocation, name: string): string {
  if (parent.kind === "posix") return posix.join(parent.path, name);
  if (parent.kind === "windows") return win32.join(parent.path, name);
  return win32.join(parent.uncPath, name);
}

export function parseRemoteUrl(url: string): GitRemoteInfo | null {
  const parsed = parseForgeRemote(url, "origin");
  if (!parsed) return null;
  const segments = parsed.path.split("/");
  const repo = segments.pop()!;
  return {
    url,
    platform: detectPlatform(new URL(parsed.host).hostname),
    owner: segments.join("/"),
    repo,
  };
}

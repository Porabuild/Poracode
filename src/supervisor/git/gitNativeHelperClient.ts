import { execFile, spawn, type ChildProcessByStdio } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import type {
  FileEntry,
  GitStatusDetail,
  HostDirectoryEntry,
  ProjectTreeEntry,
} from "@/shared/contracts";
import { resolveWslHelpersDir } from "../wsl/wslDeploy";
import { runNativeCommand } from "@/shared/native/runNativeCommand";
import { execGit } from "./exec";
import { GitHelperIdleRetireController } from "./gitHelperIdle";
import {
  GIT_HELPER_BINARY_NAME,
  GIT_HELPER_PROTOCOL_VERSION,
  type GitHelperRequest,
  type GitHelperResponse,
  type NativeGitStatusEntry,
} from "./gitNativeHelperProtocol";

interface PendingRequest {
  resolve: (response: GitHelperResponse) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const REQUEST_GRACE_MS = 5_000;
const MAX_QUEUED_REQUESTS = 64;

export function buildNativeGitHelperChildEnv(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const childEnv = { ...env };
  delete childEnv.PORACODE_GIT_HELPER_IDLE_EXIT_MS;
  return childEnv;
}

/**
 * True when the native `poracode-git-helper` sidecar may execute real OS/Git
 * queries without bypassing an active unit-test mock on `execGit`, `execFile`,
 * or `runNativeCommand`.
 */
export function isNativeGitHelperActive(): boolean {
  if ("mock" in execGit || "mock" in execFile || "mock" in runNativeCommand) {
    return false;
  }
  return nativeGitHelperBinaryPath() !== undefined;
}

/**
 * Returns `false` if any exclude pattern uses negation, brace expansion or bash extglobs
 * (`{a,b}`, `!(foo)`, `+(bar)`, `\` escapes) that require the JavaScript glob matcher. Standard
 * globs (`*`, `**`, `?`, `[abc]`, `[!abc]`) are handled natively in Rust.
 */
export function areSearchExcludePatternsNativeCompatible(patterns: readonly string[]): boolean {
  for (const p of patterns) {
    if (p.startsWith("!") || /[{}\\]|(?:!|\+|\*|@|\?)\(/u.test(p)) {
      return false;
    }
  }
  return true;
}

export function nativeGitHelperTargetId(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | undefined {
  if (platform === "darwin") return "darwin-universal";
  if (platform === "win32") {
    return arch === "x64" || arch === "arm64" ? `win32-${arch}` : undefined;
  }
  if (platform === "linux") {
    return arch === "x64" || arch === "arm64" ? `linux-${arch}` : undefined;
  }
  return undefined;
}

export function nativeGitHelperBinaryPath(helpersDir?: string): string | undefined {
  const override = process.env.PORACODE_GIT_HELPER_BIN?.trim();
  if (override) {
    return existsSync(override) ? override : undefined;
  }

  const id = nativeGitHelperTargetId();
  if (!id) return undefined;
  const exe =
    process.platform === "win32" ? `${GIT_HELPER_BINARY_NAME}.exe` : GIT_HELPER_BINARY_NAME;

  const candidateRoots: string[] = [];
  const envDir = helpersDir ?? resolveWslHelpersDir();
  if (envDir) candidateRoots.push(envDir);

  // Repo-local fallback for direct `vitest` / CLI runs where `PORACODE_WSL_HELPERS_DIR`
  // is not injected by Electron main.
  try {
    const moduleDir = dirname(fileURLToPath(import.meta.url));
    candidateRoots.push(resolve(moduleDir, "../../../resources/wsl-helpers"));
    candidateRoots.push(resolve(moduleDir, "../../resources/wsl-helpers"));
  } catch {
    // Ignore CJS or synthetic URL contexts without fileURLToPath.
  }

  for (const root of candidateRoots) {
    const candidate = join(root, "git-helper", id, exe);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

class GitNativeHelperDaemon {
  private child: ChildProcessByStdio<Writable, Readable, null> | null = null;
  /** Incomplete line fragments, newest last. Never joins until a line is whole. */
  private stdoutChunks: string[] = [];
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly idleRetire = new GitHelperIdleRetireController<
    ChildProcessByStdio<Writable, Readable, null>
  >();
  private disabled = false;

  constructor(private readonly binaryPath: string) {}

  isAvailable(): boolean {
    return !this.disabled;
  }

  pid(): number | null {
    return this.child?.pid ?? null;
  }
  nextRequestId(): number {
    return this.nextId++;
  }

  private ensureProcess(): ChildProcessByStdio<Writable, Readable, null> | null {
    if (this.disabled) return null;
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      return this.child;
    }

    try {
      const child = spawn(this.binaryPath, ["--serve-v3"], {
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
        env: buildNativeGitHelperChildEnv(),
      });
      child.unref();
      this.stdoutChunks.length = 0;
      this.child = child;

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        if (this.child === child) this.handleStdoutChunk(chunk);
      });
      child.stdin.on("error", () => {
        // Handled by process close/exit rejection.
      });
      child.on("error", (err) => {
        if (this.child !== child) return;
        this.idleRetire.clear();
        this.failAll(err instanceof Error ? err : new Error(String(err)), true);
      });
      child.on("close", (code) => {
        if (this.child !== child) return;
        this.idleRetire.clear();
        this.child = null;
        this.stdoutChunks.length = 0;
        const fatalProtocolExit = code === 2;
        this.failAll(
          new Error(`poracode-git-helper exited (code ${code ?? "null"})`),
          fatalProtocolExit,
        );
      });
      return child;
    } catch {
      this.disabled = true;
      return null;
    }
  }

  private handleStdoutChunk(chunk: string): void {
    // S3: scan only the new chunk and join a line once, when it is complete.
    if (chunk.indexOf("\n") === -1) {
      this.stdoutChunks.push(chunk);
      return;
    }
    let start = 0;
    for (;;) {
      const newlineIdx = chunk.indexOf("\n", start);
      if (newlineIdx === -1) break;
      const fragment = chunk.slice(start, newlineIdx);
      const rawLine = (
        this.stdoutChunks.length ? this.stdoutChunks.join("") + fragment : fragment
      ).trim();
      this.stdoutChunks.length = 0;
      start = newlineIdx + 1;
      if (!rawLine) continue;
      if (!this.handleResponseLine(rawLine)) return;
    }
    const remainder = chunk.slice(start);
    if (remainder.length > 0) this.stdoutChunks.push(remainder);
  }

  /** Returns false when the helper failed and its stream must stop. */
  private handleResponseLine(rawLine: string): boolean {
    let parsed: GitHelperResponse;
    try {
      parsed = JSON.parse(rawLine) as GitHelperResponse;
    } catch {
      return true;
    }
    if (parsed.protocolVersion !== GIT_HELPER_PROTOCOL_VERSION) {
      this.failAll(
        new Error(`Incompatible git-helper protocolVersion: ${parsed.protocolVersion}`),
        true,
      );
      this.dispose();
      return false;
    }
    const entry = this.pending.get(parsed.id);
    if (!entry) return true;
    this.pending.delete(parsed.id);
    clearTimeout(entry.timer);
    if (this.pending.size === 0) this.scheduleIdleRetire();

    if (parsed.ok) {
      entry.resolve(parsed);
    } else {
      entry.reject(new Error(parsed.error ?? "poracode-git-helper request failed"));
    }
    return true;
  }

  private failAll(error: Error, disablePermanently: boolean): void {
    if (disablePermanently) {
      this.disabled = true;
    }
    const entries = [...this.pending.values()];
    this.pending.clear();
    for (const entry of entries) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
  }

  request(req: GitHelperRequest, timeoutMs: number): Promise<GitHelperResponse> | null {
    if (this.pending.size >= MAX_QUEUED_REQUESTS) {
      throw new Error("poracode-git-helper request queue is full");
    }
    const child = this.ensureProcess();
    if (!child) return null;
    this.idleRetire.clear();

    return new Promise<GitHelperResponse>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(req.id)) {
          if (this.pending.size === 0) this.scheduleIdleRetire();
          rejectPromise(new Error("poracode-git-helper request timed out"));
        }
      }, timeoutMs + REQUEST_GRACE_MS);
      timer.unref?.();

      this.pending.set(req.id, {
        resolve: resolvePromise,
        reject: rejectPromise,
        timer,
      });

      try {
        child.stdin.write(`${JSON.stringify(req)}\n`);
      } catch (err) {
        this.pending.delete(req.id);
        clearTimeout(timer);
        if (this.pending.size === 0) this.scheduleIdleRetire();
        rejectPromise(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  sendFireAndForgetIfAlive(req: GitHelperRequest): void {
    if (!this.child || this.child.exitCode !== null || this.child.killed) {
      return;
    }
    try {
      this.child.stdin.write(`${JSON.stringify(req)}\n`);
      if (this.pending.size === 0) this.scheduleIdleRetire();
    } catch {
      // Ignore write failures during shutdown; cache is process-local anyway.
    }
  }

  private scheduleIdleRetire(): void {
    this.idleRetire.schedule(
      () => this.child !== null && this.pending.size === 0 && !this.disabled,
      () => {
        const retiring = this.child;
        if (!retiring) return null;
        this.child = null;
        this.stdoutChunks.length = 0;
        return retiring;
      },
    );
  }

  dispose(): void {
    this.idleRetire.clear();
    const child = this.child;
    this.child = null;
    this.stdoutChunks.length = 0;
    this.failAll(new Error("poracode-git-helper disposed"), false);
    if (child) {
      try {
        child.stdin.end();
      } catch {
        // Ignore
      }
      try {
        child.kill();
      } catch {
        // Ignore
      }
    }
    this.idleRetire.killRetiringSync();
  }
}

let sharedDaemon: { path: string; instance: GitNativeHelperDaemon } | null = null;

function getSharedDaemon(): GitNativeHelperDaemon | null {
  const binaryPath = nativeGitHelperBinaryPath();
  if (!binaryPath) {
    if (sharedDaemon) {
      sharedDaemon.instance.dispose();
      sharedDaemon = null;
    }
    return null;
  }
  if (!sharedDaemon || sharedDaemon.path !== binaryPath) {
    sharedDaemon?.instance.dispose();
    sharedDaemon = {
      path: binaryPath,
      instance: new GitNativeHelperDaemon(binaryPath),
    };
  }
  return sharedDaemon.instance.isAvailable() ? sharedDaemon.instance : null;
}

export async function queryNativeGitStatusBatch(args: {
  paths: string[];
  detail: GitStatusDetail;
  timeoutMs: number;
  maxConcurrency: number;
}): Promise<Record<string, NativeGitStatusEntry> | null> {
  if (args.paths.length === 0) return {};
  const daemon = getSharedDaemon();
  if (!daemon) return null;
  const pending = daemon.request(
    {
      protocolVersion: GIT_HELPER_PROTOCOL_VERSION,
      id: daemon.nextRequestId(),
      kind: "statusBatch",
      paths: args.paths,
      detail: args.detail,
      timeoutMs: args.timeoutMs,
      maxConcurrency: args.maxConcurrency,
    },
    args.timeoutMs,
  );
  if (!pending) return null;
  try {
    const res = await pending;
    return res.statuses ?? null;
  } catch {
    return null;
  }
}

const treeNameCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});

export function getNativeGitHelperPidForTests(): number | null {
  return sharedDaemon?.instance.pid() ?? null;
}
export async function queryNativeListTree(args: {
  rootPath: string;
  directoryPath: string;
  timeoutMs: number;
}): Promise<ProjectTreeEntry[]> {
  const daemon = getSharedDaemon();
  if (!daemon) throw new Error("Native git helper is unavailable");
  const pending = daemon.request(
    {
      protocolVersion: GIT_HELPER_PROTOCOL_VERSION,
      id: daemon.nextRequestId(),
      kind: "listTree",
      ...args,
    },
    args.timeoutMs,
  );
  if (!pending) throw new Error("Native git helper is unavailable");
  let res: GitHelperResponse;
  try {
    res = await pending;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/containment refused/i.test(message) && /escap/i.test(message)) {
      throw new Error("Directory path escapes the project root.", { cause: error });
    }
    throw error;
  }
  if (!res.ok) throw new Error(res.error ?? "Native git helper listTree request failed");
  if (!res.treeEntries) throw new Error("Native git helper listTree response omitted treeEntries");
  // libuv sorts POSIX names by bytes, but Windows retains filesystem order.
  // Preserve the same tie order before applying the host's locale collator.
  return res.treeEntries.sort((a, b) => {
    if (a.type !== b.type) return a.type === "directory" ? -1 : 1;
    return (
      treeNameCollator.compare(a.name, b.name) ||
      (process.platform === "win32" ? 0 : Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)))
    );
  });
}

export async function queryNativeHostDirectory(args: {
  rootPath: string;
  timeoutMs: number;
}): Promise<{ entries: HostDirectoryEntry[]; truncated: boolean }> {
  const daemon = getSharedDaemon();
  if (!daemon) throw new Error("Native git helper is unavailable");
  const pending = daemon.request(
    {
      protocolVersion: GIT_HELPER_PROTOCOL_VERSION,
      id: daemon.nextRequestId(),
      kind: "browseHostDirectory",
      rootPath: args.rootPath,
      timeoutMs: args.timeoutMs,
    },
    args.timeoutMs,
  );
  if (!pending) throw new Error("Native git helper is unavailable");
  const res = await pending;
  if (!res.ok) {
    throw new Error(res.error ?? "Native git helper browseHostDirectory request failed");
  }
  if (!res.hostEntries || typeof res.truncated !== "boolean") {
    throw new Error("Native git helper browseHostDirectory response is incomplete");
  }
  return { entries: res.hostEntries, truncated: res.truncated };
}

export async function queryNativeSearchTree(args: {
  rootPath: string;
  query: string;
  limit: number;
  entryType?: "file" | "directory";
  useIgnoreFiles: boolean;
  excludePatterns: string[];
  timeoutMs: number;
}): Promise<ProjectTreeEntry[] | null> {
  const daemon = getSharedDaemon();
  if (!daemon) return null;
  const pending = daemon.request(
    {
      protocolVersion: GIT_HELPER_PROTOCOL_VERSION,
      id: daemon.nextRequestId(),
      kind: "searchTree",
      rootPath: args.rootPath,
      query: args.query,
      limit: args.limit,
      ...(args.entryType ? { entryType: args.entryType } : {}),
      useIgnoreFiles: args.useIgnoreFiles,
      excludePatterns: args.excludePatterns,
      timeoutMs: args.timeoutMs,
    },
    args.timeoutMs,
  );
  if (!pending) return null;
  try {
    const res = await pending;
    return res.treeEntries ?? null;
  } catch {
    return null;
  }
}

export async function queryNativeSearchFiles(args: {
  rootPath: string;
  query: string;
  limit: number;
  useIgnoreFiles: boolean;
  excludePatterns: string[];
  timeoutMs: number;
}): Promise<{ entries: FileEntry[]; totalIndexed: number } | null> {
  const daemon = getSharedDaemon();
  if (!daemon) return null;
  const pending = daemon.request(
    {
      protocolVersion: GIT_HELPER_PROTOCOL_VERSION,
      id: daemon.nextRequestId(),
      kind: "searchFiles",
      rootPath: args.rootPath,
      query: args.query,
      limit: args.limit,
      useIgnoreFiles: args.useIgnoreFiles,
      excludePatterns: args.excludePatterns,
      timeoutMs: args.timeoutMs,
    },
    args.timeoutMs,
  );
  if (!pending) return null;
  try {
    const res = await pending;
    if (!res.fileEntries || typeof res.totalIndexed !== "number") return null;
    return { entries: res.fileEntries, totalIndexed: res.totalIndexed };
  } catch {
    return null;
  }
}

/**
 * Write one checkpoint commit through the helper's in-process libgit2 path.
 * Returns `null` when the helper is unavailable or refuses the repository, so
 * the caller can keep its TypeScript sequence (WSL uses the bridge instead).
 */
export async function queryNativeCheckpoint(args: {
  rootPath: string;
  refName: string;
  message: string;
  timeoutMs: number;
}): Promise<{ commit: string; tree: string } | null> {
  const daemon = getSharedDaemon();
  if (!daemon) return null;
  const pending = daemon.request(
    {
      protocolVersion: GIT_HELPER_PROTOCOL_VERSION,
      id: daemon.nextRequestId(),
      kind: "checkpoint",
      rootPath: args.rootPath,
      refName: args.refName,
      message: args.message,
      timeoutMs: args.timeoutMs,
    },
    args.timeoutMs,
  );
  if (!pending) return null;
  try {
    const res = await pending;
    if (!res.commit || !res.tree) return null;
    return { commit: res.commit, tree: res.tree };
  } catch {
    return null;
  }
}

export function invalidateNativeSearchCache(rootPath?: string): void {
  if (!sharedDaemon) return;
  const daemon = sharedDaemon.instance;
  daemon.sendFireAndForgetIfAlive({
    protocolVersion: GIT_HELPER_PROTOCOL_VERSION,
    id: daemon.nextRequestId(),
    kind: "invalidateSearch",
    ...(rootPath !== undefined ? { rootPath } : {}),
  });
}

export function disposeNativeGitHelper(): void {
  if (!sharedDaemon) return;
  const current = sharedDaemon.instance;
  sharedDaemon = null;
  current.dispose();
}

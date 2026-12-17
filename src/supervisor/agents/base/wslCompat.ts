import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { ProjectLocation } from "@/shared/contracts";
import { getWslCommand } from "./shellBasics";
import { toWslUncPath } from "@/shared/wsl";

function windowsDriveToWslMnt(windowsPath: string): string | null {
  const match = /^([A-Za-z]):[\\/](.*)$/u.exec(windowsPath.trim());
  if (!match) return null;
  const drive = match[1]!.toLowerCase();
  const tail = match[2]!.replaceAll("\\", "/").replace(/^\/+|\/+$/gu, "");
  return tail ? `/mnt/${drive}/${tail}` : `/mnt/${drive}`;
}

export type WslLocation = Extract<ProjectLocation, { kind: "wsl" }>;

export interface WslProcessExecInput {
  readonly command: string;
  readonly cwd: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly loginEnv?: boolean;
  readonly timeoutMs?: number;
}

export interface WslProcessExecResult {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: string;
}

export interface WslBridgeClient {
  home(location: WslLocation): Promise<{ home?: string }>;
  readdir(
    location: WslLocation,
    path: string,
  ): Promise<{
    entries: Array<{ name: string; type: "file" | "directory" | "symlink" | "other" }>;
  }>;
  stat(
    location: WslLocation,
    paths: readonly string[],
  ): Promise<{
    stats: Array<{
      path: string;
      exists: boolean;
      mtimeMs?: number;
      isDirectory?: boolean;
      isFile?: boolean;
    }>;
  }>;
  readFile(
    location: WslLocation,
    path: string,
    options?: { maxBytes?: number },
  ): Promise<{ contentBase64: string; tooLarge?: false } | { tooLarge: true }>;
  find(
    location: WslLocation,
    options: {
      root: string;
      maxEntries?: number;
      ignore?: readonly string[];
      fileName?: string;
      newestFirst?: boolean;
    },
  ): Promise<{
    entries: Array<{
      path: string;
      name: string;
      type: "file" | "directory" | "symlink" | "other";
      mtimeMs?: number;
    }>;
  }>;
  watch(
    location: WslLocation,
    options: {
      paths: ReadonlyArray<{ path: string; scope: "unknown" | "file" | "directory" }>;
      ignore?: readonly string[];
    },
    onEvent: (event: unknown) => void,
  ): Promise<{ unsubscribe(): Promise<void> }>;
  processExec(location: WslLocation, input: WslProcessExecInput): Promise<WslProcessExecResult>;
  processBatch(
    location: WslLocation,
    input: { commands: readonly WslProcessExecInput[]; timeoutMs?: number },
  ): Promise<{ results: WslProcessExecResult[] }>;
}

export interface WslStagingOptions {
  readonly signal?: AbortSignal;
  readonly mode?: number;
}

export interface WslDeployFile {
  readonly src: string;
  readonly relDest: string;
}

export interface WslHomeDeployResult {
  readonly home: string;
  readonly linuxBaseDir: string;
}

export interface WslBaseDeployResult {
  readonly linuxBaseDir: string;
  readonly filesWritten?: number;
}

export interface WslStagingService {
  readTextFile(
    distro: string,
    hostPath: string,
    options?: WslStagingOptions,
  ): Promise<string | null>;
  writeTextFile(
    distro: string,
    hostPath: string,
    content: string,
    options?: WslStagingOptions,
  ): Promise<void>;
  pathExists(distro: string, hostPath: string, options?: WslStagingOptions): Promise<boolean>;
  readDirectory(
    distro: string,
    hostPath: string,
    options?: WslStagingOptions,
  ): Promise<{ entries: Array<{ name: string; directory: boolean }> }>;
  mkdirp(distro: string, hostPath: string, options?: WslStagingOptions): Promise<void>;
  stageFile(
    distro: string,
    spec: { src: string; dest: string },
    options?: WslStagingOptions,
  ): Promise<void>;
  remove(distro: string, hostPath: string, options?: WslStagingOptions): Promise<void>;
  resolveHome(distro: string, options?: WslStagingOptions): Promise<string | undefined>;
}

export interface WslDeployOptions {
  readonly staging?: WslStagingService;
  readonly signal?: AbortSignal;
}

export interface ResolvedNode {
  readonly nodePath: string;
  readonly nodeVersion: string;
  readonly source: "user-installed" | "poracode-managed";
}

export interface ResolveNodeOptions {
  readonly minimumVersion?: string;
  readonly signal?: AbortSignal;
  readonly staging?: WslStagingService;
}

const WSL_COMMAND_TIMEOUT_MS = 15_000;
const distroHomeCache = new Map<string, string>();
const distroArchCache = new Map<string, "x64" | "arm64">();
const distroExecutableCache = new Set<string>();

function runWslExec(
  distro: string,
  args: readonly string[],
  options?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  options?.signal?.throwIfAborted();
  const wsl = getWslCommand();
  return new Promise((resolvePromise, rejectPromise) => {
    const child: ChildProcess = spawn(wsl, ["-d", distro, "--exec", ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    const finish = (cb: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options?.signal?.removeEventListener("abort", onAbort);
      cb();
    };
    const onAbort = () => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore kill races.
      }
      finish(() => rejectPromise(new Error("aborted")));
    };
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore timeout kill races.
      }
      finish(() =>
        resolvePromise({
          ok: false,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
        }),
      );
    }, options?.timeoutMs ?? WSL_COMMAND_TIMEOUT_MS);
    timer.unref?.();
    options?.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.once("error", () =>
      finish(() =>
        resolvePromise({
          ok: false,
          stdout: "",
          stderr: "",
        }),
      ),
    );
    child.once("close", (code) =>
      finish(() =>
        resolvePromise({
          ok: code === 0,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
        }),
      ),
    );
  });
}

async function atomicWriteFile(hostPath: string, data: Uint8Array | string, mode?: number) {
  await mkdir(dirname(hostPath), { recursive: true });
  const tempPath = join(
    dirname(hostPath),
    `.${basename(hostPath)}.tmp-${process.pid}-${Date.now()}`,
  );
  await writeFile(tempPath, data);
  if (mode !== undefined) {
    await chmod(tempPath, mode).catch(() => undefined);
  }
  await rename(tempPath, hostPath);
}

const defaultWslStagingService: WslStagingService = {
  async readTextFile(_distro, hostPath, options) {
    options?.signal?.throwIfAborted();
    try {
      return await readFile(hostPath, {
        encoding: "utf8",
        ...(options?.signal ? { signal: options.signal } : {}),
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  },
  async writeTextFile(_distro, hostPath, content, options) {
    options?.signal?.throwIfAborted();
    await atomicWriteFile(hostPath, content, options?.mode);
  },
  async pathExists(_distro, hostPath, options) {
    options?.signal?.throwIfAborted();
    try {
      await stat(hostPath);
      return true;
    } catch {
      return false;
    }
  },
  async readDirectory(_distro, hostPath, options) {
    options?.signal?.throwIfAborted();
    try {
      const dirents = await readdir(hostPath, { withFileTypes: true });
      return {
        entries: dirents.map((entry) => ({
          name: entry.name,
          directory: entry.isDirectory(),
        })),
      };
    } catch {
      return { entries: [] };
    }
  },
  async mkdirp(_distro, hostPath, options) {
    options?.signal?.throwIfAborted();
    await mkdir(hostPath, {
      recursive: true,
      ...(options?.mode !== undefined ? { mode: options.mode } : {}),
    });
  },
  async stageFile(_distro, spec, options) {
    options?.signal?.throwIfAborted();
    const bytes = await readFile(
      spec.src,
      options?.signal ? { signal: options.signal } : undefined,
    );
    await atomicWriteFile(spec.dest, bytes, options?.mode);
  },
  async remove(_distro, hostPath, options) {
    options?.signal?.throwIfAborted();
    await rm(hostPath, { recursive: true, force: true }).catch(() => undefined);
  },
  async resolveHome(distro, options) {
    const cached = distroHomeCache.get(distro);
    if (cached) return cached;
    const result = await runWslExec(distro, ["sh", "-lc", 'printf %s "$HOME"'], options);
    const trimmed = result.stdout.trim();
    if (!result.ok || !trimmed.startsWith("/")) return undefined;
    distroHomeCache.set(distro, trimmed);
    return trimmed;
  },
};

export function getWslStagingService(): WslStagingService {
  return defaultWslStagingService;
}

export async function windowsProjectLocationInWslDistro(
  location: Extract<ProjectLocation, { kind: "windows" }>,
  distro: string,
  signal?: AbortSignal,
): Promise<WslLocation> {
  const driveLinuxPath = windowsDriveToWslMnt(location.path);
  if (driveLinuxPath) {
    return {
      kind: "wsl",
      distro,
      linuxPath: driveLinuxPath,
      uncPath: toWslUncPath(distro, driveLinuxPath),
    };
  }
  const translated = await runWslExec(distro, ["wslpath", "-a", "-u", location.path], {
    ...(signal ? { signal } : {}),
  });
  const linuxPath = translated.ok ? translated.stdout.trim() : "";
  if (!linuxPath.startsWith("/")) {
    throw new Error(
      `Failed to translate Windows path "${location.path}" for WSL distro "${distro}".`,
    );
  }
  return {
    kind: "wsl",
    distro,
    linuxPath,
    uncPath: toWslUncPath(distro, linuxPath),
  };
}

export function resolveWslHelpersDir(): string | undefined {
  const candidates = [
    process.env.PORACODE_WSL_HELPERS_DIR?.trim(),
    typeof (process as { resourcesPath?: string }).resourcesPath === "string"
      ? join((process as { resourcesPath: string }).resourcesPath, "wsl-helpers")
      : undefined,
    resolve(__dirname, "../../../../resources/wsl-helpers"),
    resolve(__dirname, "../../resources/wsl-helpers"),
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return undefined;
}

export async function resolveDistroArch(distro: string): Promise<"x64" | "arm64" | null> {
  const cached = distroArchCache.get(distro);
  if (cached) return cached;
  const result = await runWslExec(distro, ["uname", "-m"]);
  if (!result.ok) return null;
  const machine = result.stdout.trim();
  const arch =
    machine === "x86_64" || machine === "amd64"
      ? "x64"
      : machine === "aarch64" || machine === "arm64"
        ? "arm64"
        : null;
  if (arch) distroArchCache.set(distro, arch);
  return arch;
}

export async function markDistroBinaryExecutable(
  distro: string,
  linuxBinaryPath: string,
): Promise<boolean> {
  const key = `${distro}\0${linuxBinaryPath}`;
  if (distroExecutableCache.has(key)) return true;
  const result = await runWslExec(distro, ["chmod", "755", linuxBinaryPath]);
  if (result.ok) {
    distroExecutableCache.add(key);
    return true;
  }
  return false;
}

function invalidateExecutableCache(distro: string, prefix: string): void {
  const exact = `${distro}\0${prefix}`;
  const dirPrefix = `${exact.replace(/\/+$/u, "")}/`;
  for (const key of distroExecutableCache) {
    if (key === exact || key.startsWith(dirPrefix)) {
      distroExecutableCache.delete(key);
    }
  }
}

async function copyStagedFileIfChanged(
  src: string,
  dest: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const sourceBytes = await readFile(src, signal ? { signal } : undefined);
  try {
    const destBytes = await readFile(dest, signal ? { signal } : undefined);
    if (destBytes.equals(sourceBytes)) return false;
  } catch {
    // Missing or unreadable target — write fresh.
  }
  await atomicWriteFile(dest, sourceBytes);
  return true;
}

export async function deployFilesToWslHome(
  distro: string,
  files: readonly WslDeployFile[],
  options?: WslDeployOptions,
): Promise<WslHomeDeployResult | null> {
  if (!files.every((file) => existsSync(file.src))) return null;
  const staging = options?.staging ?? getWslStagingService();
  const home = await staging.resolveHome(distro, options);
  if (!home) return null;
  const linuxBaseDir = `${home}/.poracode`;
  try {
    for (const file of files) {
      const linuxDest = `${linuxBaseDir}/${file.relDest}`;
      const changed = await copyStagedFileIfChanged(
        file.src,
        toWslUncPath(distro, linuxDest),
        options?.signal,
      );
      if (changed) invalidateExecutableCache(distro, linuxDest);
    }
  } catch {
    return null;
  }
  return { home, linuxBaseDir };
}

export async function deployFilesToWslTempBase(
  distro: string,
  baseName: string,
  files: readonly WslDeployFile[],
  options?: WslDeployOptions,
): Promise<WslBaseDeployResult | null> {
  if (!files.every((file) => existsSync(file.src))) return null;
  try {
    const hash = createHash("sha256");
    const sorted = [...files].sort((a, b) => a.relDest.localeCompare(b.relDest));
    const buffers = await Promise.all(
      sorted.map(async (file) => ({
        file,
        bytes: await readFile(file.src, options?.signal ? { signal: options.signal } : undefined),
      })),
    );
    for (const entry of buffers) {
      hash.update(entry.file.relDest);
      hash.update("\0");
      hash.update(entry.bytes);
      hash.update("\0");
    }
    const contentKey = hash.digest("hex").slice(0, 12);
    const linuxBaseDir = `/tmp/${baseName}-${contentKey}`;
    let filesWritten = 0;
    for (const entry of buffers) {
      const dest = toWslUncPath(distro, `${linuxBaseDir}/${entry.file.relDest}`);
      const existing = await readFile(dest).catch(() => null);
      if (existing && existing.equals(entry.bytes)) continue;
      await atomicWriteFile(dest, entry.bytes);
      filesWritten += 1;
    }
    if (filesWritten > 0) invalidateExecutableCache(distro, linuxBaseDir);
    return { linuxBaseDir, filesWritten };
  } catch {
    return null;
  }
}

export async function resolveNodeForDistro(
  distro: string,
  options?: ResolveNodeOptions,
): Promise<ResolvedNode> {
  const probe = await runWslExec(
    distro,
    ["sh", "-lc", 'p="$(command -v node)" && printf "%s\\n" "$p" && "$p" -v'],
    options?.signal ? { signal: options.signal } : undefined,
  );
  const lines = probe.stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  const nodePath = lines[0];
  const rawVersion = lines[1]?.replace(/^v/u, "");
  if (!probe.ok || !nodePath || !nodePath.startsWith("/") || !rawVersion) {
    throw new Error(`Node.js runtime not found inside WSL distro "${distro}".`);
  }
  const minMajor = options?.minimumVersion
    ? Number.parseInt(options.minimumVersion.split(".")[0] ?? "0", 10)
    : 22;
  const actualMajor = Number.parseInt(rawVersion.split(".")[0] ?? "0", 10);
  if (!Number.isFinite(actualMajor) || actualMajor < minMajor) {
    throw new Error(
      `Node.js ${rawVersion} in WSL distro "${distro}" is below required ${options?.minimumVersion ?? String(minMajor)}.`,
    );
  }
  return {
    nodePath,
    nodeVersion: rawVersion,
    source: "user-installed",
  };
}

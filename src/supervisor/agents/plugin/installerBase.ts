import {
  constants as fsConstants,
  copyFileSync,
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { readFile, stat as statFile } from "node:fs/promises";
import { dirname, join, posix as posixJoin, resolve } from "node:path";
import { resolvePoracodePaths } from "@/shared/poracodePaths";
import { toWslUncPath } from "@/shared/wsl";
import { markDistroBinaryExecutable, resolveDistroArch } from "../../wsl/runtime";
import type { WslStagingService } from "../../wsl/staging/service";
import { getCachedWslHomeDirectory, type AgentEnvContext, type Awaitable } from "../base";
import {
  deployFilesToWslHome,
  resolveWslHelpersDir,
  type WslHomeDeployResult,
} from "../../wsl/wslDeploy";
import {
  readWslTextFile,
  removeWslPath,
  resolveWslHomePath,
  wslPathExists,
  type WslFileIoOptions,
} from "./wslStaging";

export {
  copyWslFile,
  ensureWslDirectory,
  readWslTextFile,
  removeWslPath,
  resolveWslHomePath,
  wslPathExists,
  writeWslTextFile,
  type WslFileIoOptions,
} from "./wslStaging";

/**
 * Shared plumbing for provider hook plugin installers (claude/codex/gemini).
 * Each provider keeps its hook-event list, settings/hooks document shape, and
 * intent map private; this module only handles the generic plumbing — source
 * resolution, manifest reading, asset copy/freshness, and WSL path math.
 */

/** Declarative provider mapping consumed by the native `poracode-hook`. */
export const HOOK_SPEC_FILE = "hook-spec.json";
/** Staged native forwarder filename (without the Windows `.exe` suffix). */
export const HOOK_BINARY_NAME = "poracode-hook";

export const PLUGIN_ASSET_FILES = ["plugin.json", HOOK_SPEC_FILE] as const;

export interface PluginManifest {
  version: string;
  [key: string]: unknown;
}

export type WslAgentEnvContext = AgentEnvContext & { envKind: "wsl"; wslDistro: string };

export function isWslPluginContext(ctx: AgentEnvContext | undefined): ctx is WslAgentEnvContext {
  return Boolean(ctx && ctx.envKind === "wsl" && ctx.wslDistro);
}

export interface PluginSourceResolverOptions {
  kind: string;
  /** Env var override for the source dir, e.g. `PORACODE_CLAUDE_PLUGIN_SOURCE`. */
  sourceEnvVar: string;
  /**
   * `__dirname` of the *caller* (the provider's install.ts). Fallback candidate
   * paths are computed relative to this so both bundled and source-checkout
   * layouts resolve correctly.
   */
  callerDir: string;
}

/**
 * Memoized per-call: the first successful resolve is cached for the lifetime
 * of the closure. The `PORACODE_*_PLUGIN_SOURCE` env override is therefore
 * read only on the first call; subsequent env mutations are ignored.
 */
export function createPluginSourceResolver(opts: PluginSourceResolverOptions): () => string {
  let cached: string | undefined;
  return () => {
    if (cached) return cached;
    const candidates: string[] = [];
    const override = process.env[opts.sourceEnvVar];
    if (override) candidates.push(resolve(override));
    if (typeof process.resourcesPath === "string" && process.resourcesPath.length > 0) {
      candidates.push(join(process.resourcesPath, "agent-plugins", opts.kind));
    }
    candidates.push(resolve(opts.callerDir));
    candidates.push(resolve(opts.callerDir, `../../../agent-plugins/${opts.kind}`));
    candidates.push(resolve(opts.callerDir, `../../src/supervisor/agents/${opts.kind}/plugin`));
    candidates.push(resolve(opts.callerDir, `../../../src/supervisor/agents/${opts.kind}/plugin`));
    candidates.push(resolve(opts.callerDir, `../../resources/agent-plugins/${opts.kind}`));
    candidates.push(resolve(opts.callerDir, `../resources/agent-plugins/${opts.kind}`));
    for (const candidate of candidates) {
      if (existsSync(join(candidate, "plugin.json"))) {
        cached = candidate;
        return candidate;
      }
    }
    throw new Error(`${opts.kind} plugin source dir not found; checked: ${candidates.join(", ")}`);
  };
}

export function readPluginManifest(dir: string): PluginManifest {
  const raw = readFileSync(join(dir, "plugin.json"), "utf8");
  return JSON.parse(raw) as PluginManifest;
}

export function readBundledPluginVersion(resolveSourceDir: () => string): string {
  try {
    const v = readPluginManifest(resolveSourceDir()).version;
    return typeof v === "string" && v.length > 0 ? v : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export function copyPluginAssetFile(source: string, target: string): void {
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(source, target);
}

export function isPluginAssetsFresh(
  sourceDir: string,
  targetDir: string,
  files: readonly string[] = PLUGIN_ASSET_FILES,
): boolean {
  for (const file of files) {
    try {
      const sourceStat = statSync(join(sourceDir, file));
      const targetStat = statSync(join(targetDir, file));
      if (sourceStat.size !== targetStat.size) return false;
      if (sourceStat.mtimeMs > targetStat.mtimeMs) return false;
    } catch {
      return false;
    }
  }
  return true;
}

export function copyPluginAssetsIfStale(
  sourceDir: string,
  targetDir: string,
  files: readonly string[] = PLUGIN_ASSET_FILES,
): void {
  if (isPluginAssetsFresh(sourceDir, targetDir, files)) return;
  for (const file of files) {
    copyPluginAssetFile(join(sourceDir, file), join(targetDir, file));
  }
}

/**
 * Quote a path for embedding in a hook command line. POSIX shells and Claude's
 * settings reader want single-quoted; Windows cmd inside a JSON command field
 * wants double-quoted with embedded `"` escaped.
 */
export function quoteHookCommandArg(value: string, target: "native" | "wsl"): string {
  if (target === "native" && process.platform === "win32") {
    return `"${value.replaceAll('"', '\\"')}"`;
  }
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Native executable invocation for each provider shell. */
export interface NativeHookCommandHeads {
  /**
   * Generic hook command field used by providers whose hook config exposes a
   * single shell command string (Claude/Codex/Gemini/Cursor).
   */
  command: string;
  /**
   * Bash-specific hook command for providers with per-shell config fields
   * (Copilot).
   */
  bashCommand: string;
  /**
   * PowerShell-specific hook command for providers with per-shell config
   * fields.
   */
  powershellCommand?: string;
}

// ── Staged native hook binary ────────────────────────────────────────────

/** Staged filename of the native forwarder on this host. */
export function getNativeHookBinaryFilename(): string {
  return process.platform === "win32" ? `${HOOK_BINARY_NAME}.exe` : HOOK_BINARY_NAME;
}

/** Staged target id of a native helper for this host, when one exists. */
export function nativeHookTargetId(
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

/** Packaged hosts supply the helper root. A source checkout uses its own staged build. */
export function resolveStagedHookBinarySource(): string | undefined {
  const helpersDir =
    resolveWslHelpersDir() ?? resolve(__dirname, "../../../../resources/wsl-helpers");
  const targetId = nativeHookTargetId();
  if (!helpersDir || !targetId) return undefined;
  const path = join(helpersDir, "hook", targetId, getNativeHookBinaryFilename());
  return existsSync(path) ? path : undefined;
}

export function getNativeHookBinaryPath(pluginDir: string): string {
  return join(pluginDir, getNativeHookBinaryFilename());
}

/**
 * Copy the staged forwarder next to `hook-spec.json` in a plugin dir. Returns
 * the command target, or `undefined` when no staged binary exists for this
 * host. Installers report the failure without changing hook commands.
 */
export function stageNativeHookBinary(pluginDir: string): string | undefined {
  const source = resolveStagedHookBinarySource();
  if (!source) return undefined;
  const target = getNativeHookBinaryPath(pluginDir);
  if (resolve(source) === resolve(target)) return target;
  try {
    const sourceStat = statSync(source);
    let needsCopy = true;
    try {
      const targetStat = statSync(target);
      needsCopy = targetStat.size !== sourceStat.size || sourceStat.mtimeMs > targetStat.mtimeMs;
    } catch {
      // Target missing — copy below.
    }
    if (needsCopy) copyFileSync(source, target);
    if (process.platform !== "win32") chmodSync(target, 0o755);
    return target;
  } catch {
    return undefined;
  }
}

/**
 * Hook command heads for a staged binary. The binary defaults its config to
 * the sibling `hook-spec.json`, so the head is only the quoted executable and
 * each provider appends its event name exactly as it did for the wrapper.
 */
export function buildNativeHookBinaryCommandHeads(binaryPath: string): NativeHookCommandHeads {
  const bashCommand = quoteHookCommandArg(binaryPath, "wsl");
  if (process.platform === "win32") {
    return {
      command: quoteHookCommandArg(binaryPath, "native"),
      bashCommand,
      powershellCommand: `& ${quotePowerShellSingleQuoted(binaryPath)}`,
    };
  }
  return { command: quoteHookCommandArg(binaryPath, "native"), bashCommand };
}

/** A legacy script-only installation must be restaged on upgrade. */
export async function hasStagedHookCommand(
  io: StagedPluginIo,
  dir: string,
  target: "native" | "wsl",
): Promise<boolean> {
  return io.pathExists(
    io.joinPath(dir, target === "native" ? getNativeHookBinaryFilename() : HOOK_BINARY_NAME),
  );
}

export async function stageWslHookBinary(
  distro: string,
  kind: string,
  linuxPluginDir: string,
): Promise<string | undefined> {
  const helpersDir = resolveWslHelpersDir();
  if (!helpersDir) return undefined;
  const arch = await resolveDistroArch(distro);
  if (arch !== "x64" && arch !== "arm64") return undefined;
  const source = join(helpersDir, "hook", `linux-${arch}`, HOOK_BINARY_NAME);
  if (!existsSync(source)) return undefined;
  const linuxPath = `${linuxPluginDir}/${HOOK_BINARY_NAME}`;
  const deploy = await deployFilesToWslHome(distro, [
    { src: source, relDest: `agent-plugins/${kind}/${HOOK_BINARY_NAME}` },
  ]);
  if (!deploy) return undefined;
  try {
    if (!(await markDistroBinaryExecutable(distro, linuxPath))) return undefined;
  } catch {
    return undefined;
  }
  return linuxPath;
}

export interface WslPluginBaseDirs {
  /** Linux home dir, e.g. `/home/sdsle`. */
  home: string;
  /** Linux-side plugin dir inside the distro. */
  linuxBase: string;
  /** Windows UNC path to that Linux plugin dir, for `fs.*` access from Win32. */
  uncBase: string;
}

export function getWslPluginBaseDirs(distro: string, kind: string): WslPluginBaseDirs | undefined {
  const home = getCachedWslHomeDirectory(distro);
  if (!home) return undefined;
  const linuxBase = `${home}/.poracode/agent-plugins/${kind}`;
  return { home, linuxBase, uncBase: toWslUncPath(distro, linuxBase) };
}

/**
 * Home-resolving variant of {@link getWslPluginBaseDirs}. Install/uninstall
 * paths use this so a cold home probe runs through the staging worker (async)
 * instead of a synchronous `wsl.exe` spawn.
 */
export async function resolveWslPluginBaseDirs(
  distro: string,
  kind: string,
  options?: WslFileIoOptions,
): Promise<WslPluginBaseDirs | undefined> {
  const home = await resolveWslHomePath(distro, options);
  if (!home) return undefined;
  const linuxBase = `${home}/.poracode/agent-plugins/${kind}`;
  return { home, linuxBase, uncBase: toWslUncPath(distro, linuxBase) };
}

export function getNativePluginBaseDir(kind: string, baseDir?: string): string {
  const paths = resolvePoracodePaths(baseDir);
  return join(paths.agentPluginsDir, kind);
}

export async function removeStagedPluginDir(
  kind: string,
  ctx?: AgentEnvContext,
  options?: WslFileIoOptions,
): Promise<void> {
  if (isWslPluginContext(ctx)) {
    const dirs = await resolveWslPluginBaseDirs(ctx.wslDistro, kind, options);
    if (!dirs) return;
    await removeWslPath(ctx.wslDistro, dirs.linuxBase, options);
    return;
  }
  removeWithoutFollowingSymlinks(getNativePluginBaseDir(kind, ctx?.baseDir));
}

// `fs.rmSync({ recursive: true, force: true })` is unreliable here because
// codex stages a `home/` subdir whose contents are Windows junctions (e.g.
// `sessions/ → ~/.codex/sessions`) and POSIX symlinks (over WSL UNC). On
// Windows the recursive remover can either follow the junction and EPERM
// inside the user's real `~/.codex/`, or leave the symlink behind so the
// parent dir reports ENOTEMPTY. Walk the tree ourselves, lstat every entry,
// and remove links via their own inode without ever following them.
export function removeWithoutFollowingSymlinks(target: string): void {
  let stat;
  try {
    stat = lstatSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (stat.isSymbolicLink()) {
    try {
      unlinkSync(target);
    } catch (error) {
      // Windows directory junctions can report ENOENT on unlink yet need
      // rmdir to be removed; EPERM/EISDIR is the other shape Node returns.
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EPERM" || code === "EISDIR") {
        rmdirSync(target);
        return;
      }
      throw error;
    }
    return;
  }
  if (stat.isDirectory()) {
    for (const entry of readdirSync(target)) {
      removeWithoutFollowingSymlinks(join(target, entry));
    }
    rmdirSync(target);
    return;
  }
  unlinkSync(target);
}

/**
 * Generic in-memory memo over a callable. Keyed by `keyFn(...args)`. Intended
 * for closure-scoped caches inside individual adapters (path resolution, node
 * resolution, project-hook install). Process-lifetime cache; no TTL. Pass an
 * `invalidate(key)` returned alongside the wrapped fn to clear an entry after
 * a write that should re-trigger the underlying op next time.
 */
export function memoByCtx<TArgs extends unknown[], TResult>(
  fn: (...args: TArgs) => TResult,
  keyFn: (...args: TArgs) => string,
): {
  call: (...args: TArgs) => TResult;
  invalidate: (...args: TArgs) => void;
  clear: () => void;
} {
  const cache = new Map<string, TResult>();
  return {
    call(...args: TArgs): TResult {
      const key = keyFn(...args);
      if (cache.has(key)) return cache.get(key) as TResult;
      const value = fn(...args);
      cache.set(key, value);
      return value;
    },
    invalidate(...args: TArgs): void {
      cache.delete(keyFn(...args));
    },
    clear(): void {
      cache.clear();
    },
  };
}

/** Stable string key for an `AgentEnvContext`. Process-local; not for persistence. */
export function ctxCacheKey(ctx: AgentEnvContext | undefined): string {
  if (!ctx) return "no-ctx";
  return `${ctx.envKind}|${ctx.wslDistro ?? ""}|${ctx.baseDir ?? ""}`;
}

/**
 * Print a one-line warning at module load when a provider's bundled plugin
 * manifest is missing (the `0.0.0` sentinel from `readBundledPluginVersion`).
 * The coordinator treats `0.0.0` as a no-cache retry-on-success state.
 *
 * Optionally pass `devHint` to surface the path layout that contributors
 * should check (dev source dir, packaged resources dir, prepare script).
 */
export function warnIfPluginManifestMissing(kind: string, version: string, devHint?: string): void {
  if (version !== "0.0.0") return;
  let message =
    `[${kind}] plugin manifest not found at module load — CLI hooks disabled for this session. ` +
    "If you just added the plugin files, restart the app to enable hooks.";
  if (devHint) message += ` ${devHint}`;
  console.warn(message);
}

function quotePowerShellSingleQuoted(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/** WSL hook command head for a staged linux `poracode-hook` binary. */
export function buildWslHookBinaryCommandHead(binaryPath: string): string {
  return quoteHookCommandArg(binaryPath, "wsl");
}

// ── Shared hooks.json IO ─────────────────────────────────────────────────

/**
 * Read and JSON-parse a hooks document. Empty or zero-filled files are treated
 * as an empty document. Returns `null` if the file is missing or otherwise
 * unparseable — callers can then distinguish "missing" from "malformed" by
 * following with `existsSync(path)` if they need to.
 */
export function parseExistingHooksJson(path: string): unknown | null {
  if (!existsSync(path)) return null;
  try {
    const buffer = readFileSync(path);
    for (const text of hooksJsonTextCandidates(buffer)) {
      if (text.trim() === "") return {};
      try {
        return JSON.parse(text) as unknown;
      } catch {
        // Try the next plausible encoding/sanitized variant.
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Parse a hooks document that already arrived as decoded text (the staging
 * worker reads file bytes back as UTF-8). Mirrors {@link parseExistingHooksJson}
 * for callers that cannot use a synchronous UNC handle.
 */
export function parseHooksJsonText(text: string | null): unknown | null {
  if (text === null) return null;
  const stripped = stripLeadingJsonPadding(text);
  if (stripped.trim() === "") return {};
  try {
    return JSON.parse(stripped) as unknown;
  } catch {
    return null;
  }
}

function hooksJsonTextCandidates(buffer: Buffer): string[] {
  const candidates = [stripLeadingJsonPadding(buffer.toString("utf8"))];

  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    candidates.push(stripLeadingJsonPadding(buffer.subarray(2).toString("utf16le")));
  } else if (looksLikeUtf16Le(buffer)) {
    candidates.push(stripLeadingJsonPadding(buffer.toString("utf16le")));
  }

  return [...new Set(candidates)];
}

function stripLeadingJsonPadding(text: string): string {
  let start = 0;
  while (
    start < text.length &&
    (text.charCodeAt(start) === 0 || text.charCodeAt(start) === 0xfeff)
  ) {
    start += 1;
  }
  return start > 0 ? text.slice(start) : text;
}

function looksLikeUtf16Le(buffer: Buffer): boolean {
  const sampleLength = Math.min(buffer.length, 256);
  if (sampleLength < 4) return false;

  let oddNulls = 0;
  let evenNulls = 0;
  for (let index = 0; index < sampleLength; index += 1) {
    if (buffer[index] !== 0) continue;
    if (index % 2 === 0) evenNulls += 1;
    else oddNulls += 1;
  }

  return oddNulls > sampleLength / 4 && evenNulls < oddNulls / 4;
}

/** Write a hooks document with stable 2-space indent and trailing newline. */
export function writeHooksJsonFile(path: string, doc: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
}

// ── Shared private-home state mirroring ──────────────────────────────────

/**
 * `lstatSync`-based existence check that succeeds for symlinks even when
 * their target is missing — matches the semantics installers want when
 * deciding whether to (re)create a state link.
 */
export function pathExistsOrSymlink(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Mirror a global-home file/dir into a private agent-home dir, preferring
 * symlinks. Falls back to hardlink, then file copy on platforms where
 * symlinks are restricted (e.g. Windows without dev mode). Skips when the
 * source is missing — the agent CLI is expected to recreate state on first
 * use in that case.
 */
export function ensureNativeStateLink(source: string, target: string, kind: "dir" | "file"): void {
  if (pathExistsOrSymlink(target)) return;
  if (!existsSync(source)) return;
  mkdirSync(dirname(target), { recursive: true });
  try {
    symlinkSync(source, target, kind === "dir" && process.platform === "win32" ? "junction" : kind);
    return;
  } catch {
    // Fall through to hard-link/copy compatibility.
  }
  if (kind === "file") {
    try {
      linkSync(source, target);
      return;
    } catch {
      try {
        copyFileSync(source, target, fsConstants.COPYFILE_EXCL);
      } catch {
        // Best-effort; the agent CLI will recreate state if missing.
      }
    }
  }
}

// ── Shared install-verification ──────────────────────────────────────────

/**
 * Path IO for install verification. Native verification touches the host
 * filesystem directly; WSL verification routes every read through the
 * per-distro staging worker (bounded, cancellable) instead of a synchronous
 * UNC handle that can pin the supervisor on a stalled distro.
 */
export interface StagedPluginIo {
  /** Join segments in the path space this IO speaks (native vs posix). */
  joinPath(dir: string, ...segments: readonly string[]): string;
  pathExists(path: string): Promise<boolean>;
  /** `null` when the path does not exist; throws when it exists but is unreadable. */
  readTextFile(path: string): Promise<string | null>;
}

export interface PluginVerificationTarget {
  distro?: string;
  staging?: WslStagingService;
  signal?: AbortSignal;
}

const nativePluginIo: StagedPluginIo = {
  joinPath: (dir, ...segments) => join(dir, ...segments),
  async pathExists(path) {
    try {
      await statFile(path);
      return true;
    } catch {
      return false;
    }
  },
  async readTextFile(path) {
    try {
      return await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  },
};

const wslPluginIoCache = new Map<string, StagedPluginIo>();

function wslPluginIo(distro: string, options?: PluginVerificationTarget): StagedPluginIo {
  const key = `${distro}\u0000${options?.staging ? "seam" : "shared"}`;
  const cached = options?.staging ? undefined : wslPluginIoCache.get(key);
  if (cached) return cached;
  const ioOptions: WslFileIoOptions = {
    ...(options?.staging ? { staging: options.staging } : {}),
    ...(options?.signal ? { signal: options.signal } : {}),
  };
  const io: StagedPluginIo = {
    joinPath: (dir, ...segments) => posixJoin.join(dir, ...segments),
    pathExists: (path) => wslPathExists(distro, path, ioOptions),
    readTextFile: (path) => readWslTextFile(distro, path, ioOptions),
  };
  if (!options?.staging) wslPluginIoCache.set(key, io);
  return io;
}

/**
 * Resolve the verification IO for a target. WSL verification requires the
 * distro so reads run through that distro's worker; a missing distro is a
 * programming error (there is no synchronous fallback).
 */
export function resolvePluginVerificationIo(
  target: "native" | "wsl",
  options?: PluginVerificationTarget,
): StagedPluginIo {
  if (target === "native") return nativePluginIo;
  if (!options?.distro) {
    throw new Error("WSL plugin verification requires the distro for worker-backed reads");
  }
  return wslPluginIo(options.distro, options);
}

export async function readPluginManifestWith(
  io: StagedPluginIo,
  dir: string,
): Promise<PluginManifest> {
  const raw = await io.readTextFile(io.joinPath(dir, "plugin.json"));
  if (raw === null) throw new Error(`plugin.json missing in ${dir}`);
  return JSON.parse(raw) as PluginManifest;
}

export interface VerifyStagedPluginOptions extends PluginVerificationTarget {
  /**
   * Asset list whose existence is required for "installed" to be true.
   * Defaults to `PLUGIN_ASSET_FILES` (plugin.json + hook-spec.json). Providers
   * that ship different files (e.g. OpenCode's plugin.mjs) override this.
   */
  assets?: readonly string[];
  /**
   * Require the staged native or WSL forwarder for command-based hooks.
   */
  requireNativeBinary?: boolean;
  /**
   * Optional provider-specific extra check run after the asset existence
   * checks pass. Returns true to continue treating the install as good.
   * Used by Cursor (hooks.json must contain a Poracode entry) and OpenCode
   * (dropped files must byte-match the staging dir).
   */
  extraCheck?: () => Awaitable<boolean>;
}

/**
 * Generic "is the staged plugin layout intact" check used by every provider's
 * `isXxxPluginInstalled`. Returns `{ installed: false }` on any missing
 * asset, missing wrapper (native + required), failing extra check, or
 * unreadable manifest. On success, includes the manifest version.
 */
export async function verifyStagedPluginAt(
  readableDir: string,
  target: "native" | "wsl",
  options?: VerifyStagedPluginOptions,
): Promise<{ installed: boolean; version?: string }> {
  const io = resolvePluginVerificationIo(target, options);
  const assets = options?.assets ?? PLUGIN_ASSET_FILES;
  for (const asset of assets) {
    if (!(await io.pathExists(io.joinPath(readableDir, asset)))) return { installed: false };
  }
  const requireBinary = options?.requireNativeBinary ?? true;
  if (requireBinary && !(await hasStagedHookCommand(io, readableDir, target))) {
    return { installed: false };
  }
  if (options?.extraCheck && !(await options.extraCheck())) return { installed: false };
  try {
    const manifest = await readPluginManifestWith(io, readableDir);
    return { installed: true, version: manifest.version };
  } catch {
    return { installed: false };
  }
}

// ── Shared WSL plugin staging ────────────────────────────────────────────

export interface StagePluginAssetsToWslOptions {
  /**
   * Asset list (filenames in sourceDir) to deploy. Defaults to
   * `PLUGIN_ASSET_FILES`. OpenCode passes its own list (`plugin.mjs` instead
   * of the hook specification).
   */
  assets?: readonly string[];
  /** Cancels the staging request (e.g. install aborted by the coordinator). */
  signal?: AbortSignal;
}

/**
 * Stage a provider's plugin assets into a WSL distro under
 * `<home>/.poracode/agent-plugins/<kind>/`. Returns the deploy result on
 * success; on failure returns a `reason` string the caller should propagate.
 * Centralizes the `deployFilesToWslHome → !deploy → reason` pattern shared
 * across copilot/cursor/opencode (and matches the shape used by claude/codex
 * /gemini callers, even though those have extra steps after staging).
 */
export async function stagePluginAssetsToWsl(
  distro: string,
  sourceDir: string,
  kind: string,
  options?: StagePluginAssetsToWslOptions | readonly string[],
): Promise<
  { ok: true; deploy: WslHomeDeployResult; linuxPluginDir: string } | { ok: false; reason: string }
> {
  let opts: StagePluginAssetsToWslOptions;
  if (Array.isArray(options)) {
    opts = { assets: options as readonly string[] };
  } else if (options) {
    opts = options as StagePluginAssetsToWslOptions;
  } else {
    opts = {};
  }
  const assets = opts.assets ?? PLUGIN_ASSET_FILES;
  const files: Array<{ src: string; relDest: string }> = assets.map((file) => ({
    src: join(sourceDir, file),
    relDest: `agent-plugins/${kind}/${file}`,
  }));
  const deploy = await deployFilesToWslHome(
    distro,
    files,
    opts.signal ? { signal: opts.signal } : undefined,
  );
  if (!deploy) {
    return { ok: false, reason: `failed to stage ${kind} plugin into wsl distro ${distro}` };
  }
  return {
    ok: true,
    deploy,
    linuxPluginDir: `${deploy.linuxBaseDir}/agent-plugins/${kind}`,
  };
}

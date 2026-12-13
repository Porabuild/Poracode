import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getCachedWslHomeDirectory, type AgentEnvContext } from "../../base";
import {
  FORWARD_RUNTIME_FILE,
  buildNativeHookBinaryCommandHeads,
  buildNativeHookCommandHeads,
  buildWslHookBinaryCommandHead,
  buildWslHookCommandHead,
  copyForwardRuntimeFile,
  copyPluginAssetsIfStale,
  createPluginSourceResolver,
  ctxCacheKey,
  getNativePluginBaseDir,
  getWslPluginBaseDirs,
  isWslPluginContext,
  memoByCtx,
  readBundledPluginVersion,
  readPluginManifest,
  readWslTextFile,
  removeStagedPluginDir,
  removeWslPath,
  resolvePluginVerificationIo,
  stageNativeHookBinary,
  stagePluginAssetsToWsl,
  stageWslHookBinary,
  writeWslTextFile,
  verifyStagedPluginAt,
  writeNativeHookWrapper,
  type PluginManifest,
} from "../../plugin/installerBase";

/**
 * Grok CLI plugin installer.
 *
 * Two writes per install:
 *   1. **Plugin staging** under `~/.poracode/agent-plugins/grok/` — copies
 *      `forward.mjs` + `plugin.json` + the shared forwarder runtime + the
 *      native wrapper script. Same shape as Claude/Codex/Gemini/Copilot.
 *   2. **Global hook config** at `~/.grok/hooks/poracode-status.json`. Grok
 *      loads global hooks at every session and always trusts them — no
 *      `/hooks-trust` prompt is required. Done at install time, not per-spawn.
 *
 * Both files are owned by Poracode — we replace them on reinstall and never
 * merge into user-authored config.
 */

export interface GrokPluginPaths {
  /**
   * Directory containing forward.mjs, plugin.json, and the native wrapper.
   * For WSL contexts this is a Linux path inside the distro; native fs APIs
   * must use `toWslUncPath(distro, ...)` instead.
   */
  pluginDir: string;
  /** Absolute path of the user-global hook config file written by install. */
  globalHookFilePath: string;
  /** Plugin semver from plugin.json. */
  version?: string;
}

const GROK_HOOK_EVENTS = ["SessionStart", "UserPromptSubmit", "Stop", "Notification"] as const;

const GLOBAL_HOOK_FILENAME = "poracode-status.json";
const LEGACY_GLOBAL_HOOK_FILENAME = "lightcode-status.json";
const GLOBAL_HOOK_DIR_NAME = "hooks";
const GLOBAL_GROK_DIR_NAME = ".grok";
const HOOK_TIMEOUT_SEC = 5;

const callerDir =
  typeof __dirname !== "undefined"
    ? __dirname
    : dirname(fileURLToPath(import.meta.url ?? "file://"));

const resolveSourceDir = createPluginSourceResolver({
  kind: "grok",
  sourceEnvVar: "PORACODE_GROK_PLUGIN_SOURCE",
  callerDir,
});

export function readBundledGrokPluginVersion(): string {
  return readBundledPluginVersion(resolveSourceDir);
}

function nativeGlobalGrokDir(): string {
  return join(homedir(), GLOBAL_GROK_DIR_NAME);
}

function wslGlobalGrokDir(distro: string): string {
  const home = getCachedWslHomeDirectory(distro);
  return home ? `${home}/${GLOBAL_GROK_DIR_NAME}` : "";
}

function computeGrokPluginPaths(ctx?: AgentEnvContext): GrokPluginPaths {
  if (isWslPluginContext(ctx)) {
    const wsl = getWslPluginBaseDirs(ctx.wslDistro, "grok");
    if (!wsl) return { pluginDir: "", globalHookFilePath: "", version: "0.0.0" };
    const grokDir = wslGlobalGrokDir(ctx.wslDistro);
    return {
      pluginDir: wsl.linuxBase,
      globalHookFilePath: grokDir
        ? `${grokDir}/${GLOBAL_HOOK_DIR_NAME}/${GLOBAL_HOOK_FILENAME}`
        : "",
    };
  }
  const pluginDir = getNativePluginBaseDir("grok", ctx?.baseDir);
  let version = "0.0.0";
  try {
    version = readPluginManifest(pluginDir).version;
  } catch {
    // staged manifest missing; caller should run installGrokPlugin first.
  }
  return {
    pluginDir,
    globalHookFilePath: join(nativeGlobalGrokDir(), GLOBAL_HOOK_DIR_NAME, GLOBAL_HOOK_FILENAME),
    version,
  };
}

const grokPluginPathsMemo = memoByCtx(computeGrokPluginPaths, ctxCacheKey);

export function getGrokPluginPaths(ctx?: AgentEnvContext): GrokPluginPaths {
  return grokPluginPathsMemo.call(ctx);
}

export interface InstallGrokPluginOptions {
  /**
   * Absolute path to the Node binary the staged hook command should use.
   *
   * - **WSL contexts:** required. Comes from `resolveNodeForDistro`.
   * - **Native contexts:** optional. When provided (preferred), the wrapper
   *   exec's the bare Node binary directly; otherwise it falls back to
   *   `ELECTRON_RUN_AS_NODE=1` against the bundled Electron binary.
   */
  resolvedNodePath?: string | undefined;
  /**
   * Override `~/.grok` (or the WSL distro equivalent) when writing the global
   * hook file. Tests pass a temp dir to avoid touching the user's real Grok
   * config; production calls leave this undefined.
   */
  globalGrokDirOverride?: string;
  /** Separate staging keeps profile uninstall from removing another account’s forwarder. */
  stagingName?: string;
}

export async function installGrokPlugin(
  ctx?: AgentEnvContext,
  options?: InstallGrokPluginOptions,
): Promise<{ ok: true; paths: GrokPluginPaths; version: string } | { ok: false; reason: string }> {
  let sourceDir: string;
  try {
    sourceDir = resolveSourceDir();
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }

  let manifest: PluginManifest;
  try {
    manifest = readPluginManifest(sourceDir);
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }

  if (isWslPluginContext(ctx)) {
    if (!options?.resolvedNodePath) {
      return {
        ok: false,
        reason:
          "WSL Grok plugin install requires a resolved node path; the adapter must call resolveNodeForDistro before installing.",
      };
    }
    return installGrokPluginWsl(
      ctx.wslDistro,
      sourceDir,
      manifest,
      options.resolvedNodePath,
      options.globalGrokDirOverride,
      options.stagingName,
    );
  }

  const pluginDir = getNativePluginBaseDir(options?.stagingName ?? "grok", ctx?.baseDir);
  mkdirSync(pluginDir, { recursive: true });
  copyPluginAssetsIfStale(sourceDir, pluginDir);
  copyForwardRuntimeFile(pluginDir);
  const hookBinaryPath = stageNativeHookBinary(pluginDir);

  const globalGrokDir = options?.globalGrokDirOverride
    ? resolve(options.globalGrokDirOverride)
    : nativeGlobalGrokDir();
  const hookFilePath = join(globalGrokDir, GLOBAL_HOOK_DIR_NAME, GLOBAL_HOOK_FILENAME);

  const nativeCommands = hookBinaryPath
    ? buildNativeHookBinaryCommandHeads(hookBinaryPath)
    : buildNativeHookCommandHeads(
        writeNativeHookWrapper(pluginDir, {
          ...(options?.resolvedNodePath ? { nodePath: options.resolvedNodePath } : {}),
        }),
      );

  const writeResult = writeGrokHookFileIfChanged(hookFilePath, {
    command: nativeCommands.command,
  });
  if (!writeResult.ok) return writeResult;
  removeManagedHookFile(join(globalGrokDir, GLOBAL_HOOK_DIR_NAME, LEGACY_GLOBAL_HOOK_FILENAME));

  console.log(
    [
      `[supervisor] Grok hook plugin staged v${manifest.version}`,
      `  pluginDir: ${pluginDir}`,
      `  hookFile: ${hookFilePath}`,
    ].join("\n"),
  );

  return {
    ok: true,
    version: manifest.version,
    paths: { pluginDir, globalHookFilePath: hookFilePath, version: manifest.version },
  };
}

async function installGrokPluginWsl(
  distro: string,
  sourceDir: string,
  manifest: PluginManifest,
  resolvedNodePath: string,
  globalGrokDirOverride: string | undefined,
  stagingName = "grok",
): Promise<{ ok: true; paths: GrokPluginPaths; version: string } | { ok: false; reason: string }> {
  const staged = await stagePluginAssetsToWsl(distro, sourceDir, stagingName, {
    includeForwardRuntime: true,
  });
  if (!staged.ok) return staged;

  const linuxForward = `${staged.linuxPluginDir}/forward.mjs`;
  const linuxGrokDir = globalGrokDirOverride ?? `${staged.deploy.home}/${GLOBAL_GROK_DIR_NAME}`;
  const linuxHookFilePath = `${linuxGrokDir}/${GLOBAL_HOOK_DIR_NAME}/${GLOBAL_HOOK_FILENAME}`;

  const linuxHookBinary = await stageWslHookBinary(distro, stagingName, staged.linuxPluginDir);
  const command = linuxHookBinary
    ? buildWslHookBinaryCommandHead(linuxHookBinary)
    : buildWslHookCommandHead(resolvedNodePath, linuxForward);

  const writeResult = await writeGrokHookFileIfChangedWsl(distro, linuxHookFilePath, { command });
  if (!writeResult.ok) {
    return {
      ok: false,
      reason: `failed to write Grok hook file at ${linuxHookFilePath} in wsl distro ${distro}: ${writeResult.reason}`,
    };
  }
  await removeManagedHookFileWsl(
    distro,
    `${linuxGrokDir}/${GLOBAL_HOOK_DIR_NAME}/${LEGACY_GLOBAL_HOOK_FILENAME}`,
  );

  console.log(
    [
      `[supervisor] Grok hook plugin staged v${manifest.version} in WSL distro ${distro}`,
      `  pluginDir: ${staged.linuxPluginDir}`,
      `  hookFile: ${linuxHookFilePath}`,
    ].join("\n"),
  );

  return {
    ok: true,
    version: manifest.version,
    paths: {
      pluginDir: staged.linuxPluginDir,
      globalHookFilePath: linuxHookFilePath,
      version: manifest.version,
    },
  };
}

const GROK_VERIFY_ASSETS = ["plugin.json", "forward.mjs", FORWARD_RUNTIME_FILE] as const;

export async function isGrokPluginInstalled(
  ctx?: AgentEnvContext,
  target?: Pick<InstallGrokPluginOptions, "globalGrokDirOverride" | "stagingName">,
): Promise<{ installed: boolean; version?: string }> {
  if (isWslPluginContext(ctx)) {
    const wsl = getWslPluginBaseDirs(ctx.wslDistro, target?.stagingName ?? "grok");
    if (!wsl) return { installed: false };
    const grokDir = target?.globalGrokDirOverride ?? wslGlobalGrokDir(ctx.wslDistro);
    const io = resolvePluginVerificationIo("wsl", { distro: ctx.wslDistro });
    const hookFile = grokDir ? `${grokDir}/${GLOBAL_HOOK_DIR_NAME}/${GLOBAL_HOOK_FILENAME}` : "";
    return verifyStagedPluginAt(wsl.linuxBase, "wsl", {
      assets: GROK_VERIFY_ASSETS,
      extraCheck: () => hookFile.length > 0 && hookFileMatchesPoracodeAsync(io, hookFile),
      distro: ctx.wslDistro,
    });
  }
  const hookFile = join(
    target?.globalGrokDirOverride ?? nativeGlobalGrokDir(),
    GLOBAL_HOOK_DIR_NAME,
    GLOBAL_HOOK_FILENAME,
  );
  return verifyStagedPluginAt(
    getNativePluginBaseDir(target?.stagingName ?? "grok", ctx?.baseDir),
    "native",
    {
      assets: GROK_VERIFY_ASSETS,
      extraCheck: () => hookFileMatchesPoracode(hookFile),
    },
  );
}

export async function uninstallGrokPlugin(
  ctx?: AgentEnvContext,
  target?: Pick<InstallGrokPluginOptions, "globalGrokDirOverride" | "stagingName">,
): Promise<void> {
  if (isWslPluginContext(ctx)) {
    const hookDir = `${target?.globalGrokDirOverride ?? wslGlobalGrokDir(ctx.wslDistro)}/${GLOBAL_HOOK_DIR_NAME}`;
    await removeManagedHookFileWsl(ctx.wslDistro, `${hookDir}/${GLOBAL_HOOK_FILENAME}`);
    await removeManagedHookFileWsl(ctx.wslDistro, `${hookDir}/${LEGACY_GLOBAL_HOOK_FILENAME}`);
    await removeStagedPluginDir(target?.stagingName ?? "grok", ctx);
    return;
  }
  const hookDir = join(
    target?.globalGrokDirOverride ?? nativeGlobalGrokDir(),
    GLOBAL_HOOK_DIR_NAME,
  );
  removeManagedHookFile(join(hookDir, GLOBAL_HOOK_FILENAME));
  removeManagedHookFile(join(hookDir, LEGACY_GLOBAL_HOOK_FILENAME));
  await removeStagedPluginDir(target?.stagingName ?? "grok", ctx);
}

/**
 * Match either the WSL command shape (absolute node path + forward.mjs) or
 * the native shape (`poracode-hook.{sh,cmd,ps1}` wrapper). Used to confirm
 * the hook file points at our staged wrapper and not at a stale or
 * user-authored entry.
 */
const PORACODE_GROK_HOOK_RE =
  /agent-plugins(?:[/\\]+)grok(?:-profile-[\w.%-]+)?(?:[/\\]+)(?:forward\.mjs|poracode-hook(?:\.(?:sh|cmd|ps1|exe))?)/;
const MANAGED_GROK_HOOK_RE =
  /agent-plugins(?:[/\\]+)grok(?:-profile-[\w.%-]+)?(?:[/\\]+)(?:forward\.mjs|(?:poracode|lightcode)-hook(?:\.(?:sh|cmd|ps1|exe))?)/;

function removeManagedHookFile(path: string): void {
  try {
    if (hookFileMatches(path, MANAGED_GROK_HOOK_RE)) unlinkSync(path);
  } catch {
    // best-effort cleanup
  }
}

async function removeManagedHookFileWsl(distro: string, linuxPath: string): Promise<void> {
  try {
    const raw = await readWslTextFile(distro, linuxPath);
    if (raw !== null && hookContentMatches(raw, MANAGED_GROK_HOOK_RE)) {
      await removeWslPath(distro, linuxPath);
    }
  } catch {
    // best-effort cleanup
  }
}

function hookFileMatchesPoracode(path: string): boolean {
  return hookFileMatches(path, PORACODE_GROK_HOOK_RE);
}

async function hookFileMatchesPoracodeAsync(
  io: {
    readTextFile(path: string): Promise<string | null>;
  },
  path: string,
): Promise<boolean> {
  try {
    const raw = await io.readTextFile(path);
    return raw !== null && hookContentMatches(raw, PORACODE_GROK_HOOK_RE);
  } catch {
    return false;
  }
}

function hookFileMatches(path: string, pattern: RegExp): boolean {
  if (!existsSync(path)) return false;
  try {
    return hookContentMatches(readFileSync(path, "utf8"), pattern);
  } catch {
    return false;
  }
}

function hookContentMatches(raw: string, pattern: RegExp): boolean {
  try {
    const parsed = JSON.parse(raw) as { hooks?: Record<string, unknown> };
    if (!parsed.hooks || typeof parsed.hooks !== "object") return false;
    for (const event of GROK_HOOK_EVENTS) {
      const groups = parsed.hooks[event];
      if (!Array.isArray(groups) || groups.length === 0) return false;
      const found = groups.some((group) => {
        if (!group || typeof group !== "object") return false;
        const hookEntries = (group as { hooks?: unknown }).hooks;
        if (!Array.isArray(hookEntries)) return false;
        return hookEntries.some((hook) => {
          if (!hook || typeof hook !== "object") return false;
          const command = (hook as { command?: unknown }).command;
          return typeof command === "string" && pattern.test(command);
        });
      });
      if (!found) return false;
    }
    return true;
  } catch {
    return false;
  }
}

// ── Hook config rendering / write ─────────────────────────────────────────

interface GrokHookCommand {
  type: "command";
  command: string;
  timeout: number;
}

interface GrokHookEntry {
  hooks: GrokHookCommand[];
}

interface GrokHookConfig {
  hooks: Record<string, GrokHookEntry[]>;
}

/**
 * Render the user-global hook config that points the Grok CLI at our staged
 * forwarder. Single `command` field per hook entry — Grok's hook schema
 * matches Claude Code's: one shell string the runner exec's with the event
 * name appended as `argv[2]`. Timeout is the Grok-doc default (5 s).
 */
export function renderGrokHookConfig(input: { command: string }): GrokHookConfig {
  const hooks: Record<string, GrokHookEntry[]> = {};
  for (const event of GROK_HOOK_EVENTS) {
    hooks[event] = [
      {
        hooks: [
          {
            type: "command",
            command: `${input.command} ${event}`,
            timeout: HOOK_TIMEOUT_SEC,
          },
        ],
      },
    ];
  }
  return { hooks };
}

async function writeGrokHookFileIfChangedWsl(
  distro: string,
  linuxHookFilePath: string,
  input: { command: string },
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const serialized = `${JSON.stringify(renderGrokHookConfig(input), null, 2)}\n`;
  try {
    const existing = await readWslTextFile(distro, linuxHookFilePath);
    if (existing === serialized) return { ok: true };
  } catch {
    // file missing or unreadable; fall through to write
  }
  try {
    await writeWslTextFile(distro, linuxHookFilePath, serialized);
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

function writeGrokHookFileIfChanged(
  hookFilePath: string,
  input: { command: string },
): { ok: true } | { ok: false; reason: string } {
  const serialized = `${JSON.stringify(renderGrokHookConfig(input), null, 2)}\n`;
  try {
    const existing = readFileSync(hookFilePath, "utf8");
    if (existing === serialized) return { ok: true };
  } catch {
    // file missing or unreadable; fall through to write
  }
  try {
    mkdirSync(dirname(hookFilePath), { recursive: true });
    writeFileSync(hookFilePath, serialized, "utf8");
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

export { GROK_HOOK_EVENTS, GLOBAL_HOOK_FILENAME, GLOBAL_HOOK_DIR_NAME };

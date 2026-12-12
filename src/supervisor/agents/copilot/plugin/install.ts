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
 * GitHub Copilot CLI plugin installer.
 *
 * Two writes per install:
 *   1. **Plugin staging** under `~/.poracode/agent-plugins/copilot/` — copies
 *      `forward.mjs` + `plugin.json` + the shared forwarder runtime + the
 *      native wrapper script. Same shape as Claude/Codex/Gemini.
 *   2. **Global hook config** at `${COPILOT_HOME ?? ~/.copilot}/hooks/poracode-status.json`.
 *      Copilot CLI loads this at every session regardless of cwd. Done at
 *      install time, not per-spawn — no per-project file is written.
 *
 * Both files are owned by Poracode — we replace them on reinstall and never
 * merge into user-authored config.
 */

export interface CopilotPluginPaths {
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

const COPILOT_HOOK_EVENTS = [
  "sessionStart",
  "sessionEnd",
  "userPromptSubmitted",
  "preToolUse",
  "postToolUse",
  "errorOccurred",
] as const;

const GLOBAL_HOOK_FILENAME = "poracode-status.json";
const LEGACY_GLOBAL_HOOK_FILENAME = "lightcode-status.json";
const GLOBAL_HOOK_DIR_NAME = "hooks";
const HOOK_TIMEOUT_SEC = 5;

const callerDir =
  typeof __dirname !== "undefined"
    ? __dirname
    : dirname(fileURLToPath(import.meta.url ?? "file://"));

const resolveSourceDir = createPluginSourceResolver({
  kind: "copilot",
  sourceEnvVar: "PORACODE_COPILOT_PLUGIN_SOURCE",
  callerDir,
});

export function readBundledCopilotPluginVersion(): string {
  return readBundledPluginVersion(resolveSourceDir);
}

/**
 * Resolve the user-level Copilot config dir on the host.
 *
 * Honors `COPILOT_HOME`; otherwise defaults to `~/.copilot` per
 * https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-config-dir-reference.
 */
function nativeGlobalCopilotDir(): string {
  const override = process.env.COPILOT_HOME;
  if (override && override.trim().length > 0) {
    return resolve(override);
  }
  return join(homedir(), ".copilot");
}

/**
 * Resolve the user-level Copilot config dir inside a WSL distro. We don't read
 * `COPILOT_HOME` from inside the distro (the host can't introspect distro env);
 * always default to `$HOME/.copilot`.
 */
function wslGlobalCopilotDir(distro: string): string {
  const home = getCachedWslHomeDirectory(distro);
  return home ? `${home}/.copilot` : "";
}

function computeCopilotPluginPaths(ctx?: AgentEnvContext): CopilotPluginPaths {
  if (isWslPluginContext(ctx)) {
    const wsl = getWslPluginBaseDirs(ctx.wslDistro, "copilot");
    if (!wsl) return { pluginDir: "", globalHookFilePath: "", version: "0.0.0" };
    const copilotDir = wslGlobalCopilotDir(ctx.wslDistro);
    return {
      pluginDir: wsl.linuxBase,
      globalHookFilePath: copilotDir
        ? `${copilotDir}/${GLOBAL_HOOK_DIR_NAME}/${GLOBAL_HOOK_FILENAME}`
        : "",
    };
  }
  const pluginDir = getNativePluginBaseDir("copilot", ctx?.baseDir);
  let version = "0.0.0";
  try {
    version = readPluginManifest(pluginDir).version;
  } catch {
    // staged manifest missing; caller should run installCopilotPlugin first.
  }
  return {
    pluginDir,
    globalHookFilePath: join(nativeGlobalCopilotDir(), GLOBAL_HOOK_DIR_NAME, GLOBAL_HOOK_FILENAME),
    version,
  };
}

const copilotPluginPathsMemo = memoByCtx(computeCopilotPluginPaths, ctxCacheKey);

/** Compute the plugin staging dir without performing any install work. */
export function getCopilotPluginPaths(ctx?: AgentEnvContext): CopilotPluginPaths {
  return copilotPluginPathsMemo.call(ctx);
}

export interface InstallCopilotPluginOptions {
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
   * Override `~/.copilot` (or the WSL distro equivalent) when writing the
   * global hook file. Tests pass a temp dir to avoid touching the user's
   * real Copilot config; production calls leave this undefined.
   */
  globalCopilotDirOverride?: string;
}

export async function installCopilotPlugin(
  ctx?: AgentEnvContext,
  options?: InstallCopilotPluginOptions,
): Promise<
  { ok: true; paths: CopilotPluginPaths; version: string } | { ok: false; reason: string }
> {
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
          "WSL Copilot plugin install requires a resolved node path; the adapter must call resolveNodeForDistro before installing.",
      };
    }
    return installCopilotPluginWsl(
      ctx.wslDistro,
      sourceDir,
      manifest,
      options.resolvedNodePath,
      options.globalCopilotDirOverride,
    );
  }

  const pluginDir = getNativePluginBaseDir("copilot", ctx?.baseDir);
  mkdirSync(pluginDir, { recursive: true });
  copyPluginAssetsIfStale(sourceDir, pluginDir);
  copyForwardRuntimeFile(pluginDir);
  const hookBinaryPath = stageNativeHookBinary(pluginDir);

  const globalCopilotDir = options?.globalCopilotDirOverride ?? nativeGlobalCopilotDir();
  const hookFilePath = join(globalCopilotDir, GLOBAL_HOOK_DIR_NAME, GLOBAL_HOOK_FILENAME);

  const nativeCommands = hookBinaryPath
    ? buildNativeHookBinaryCommandHeads(hookBinaryPath)
    : buildNativeHookCommandHeads(
        writeNativeHookWrapper(pluginDir, {
          ...(options?.resolvedNodePath ? { nodePath: options.resolvedNodePath } : {}),
        }),
      );

  const writeResult = writeCopilotHookFileIfChanged(hookFilePath, {
    bashCommand: nativeCommands.bashCommand,
    ...(nativeCommands.powershellCommand
      ? { powershellCommand: nativeCommands.powershellCommand }
      : {}),
  });
  if (!writeResult.ok) return writeResult;
  removeHookFile(join(globalCopilotDir, GLOBAL_HOOK_DIR_NAME, LEGACY_GLOBAL_HOOK_FILENAME));

  console.log(
    [
      `[supervisor] Copilot hook plugin staged v${manifest.version}`,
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

async function installCopilotPluginWsl(
  distro: string,
  sourceDir: string,
  manifest: PluginManifest,
  resolvedNodePath: string,
  globalCopilotDirOverride: string | undefined,
): Promise<
  { ok: true; paths: CopilotPluginPaths; version: string } | { ok: false; reason: string }
> {
  const staged = await stagePluginAssetsToWsl(distro, sourceDir, "copilot", {
    includeForwardRuntime: true,
  });
  if (!staged.ok) return staged;

  const linuxForward = `${staged.linuxPluginDir}/forward.mjs`;
  const linuxCopilotDir = globalCopilotDirOverride ?? `${staged.deploy.home}/.copilot`;
  const linuxHookFilePath = `${linuxCopilotDir}/${GLOBAL_HOOK_DIR_NAME}/${GLOBAL_HOOK_FILENAME}`;

  const linuxHookBinary = await stageWslHookBinary(distro, "copilot", staged.linuxPluginDir);
  const bashCommand = linuxHookBinary
    ? buildWslHookBinaryCommandHead(linuxHookBinary)
    : buildWslHookCommandHead(resolvedNodePath, linuxForward);

  const writeResult = await writeCopilotHookFileIfChangedWsl(distro, linuxHookFilePath, {
    bashCommand,
  });
  if (!writeResult.ok) {
    return {
      ok: false,
      reason: `failed to write Copilot hook file at ${linuxHookFilePath} in wsl distro ${distro}: ${writeResult.reason}`,
    };
  }
  await removeHookFileWsl(
    distro,
    `${linuxCopilotDir}/${GLOBAL_HOOK_DIR_NAME}/${LEGACY_GLOBAL_HOOK_FILENAME}`,
  );

  console.log(
    [
      `[supervisor] Copilot hook plugin staged v${manifest.version} in WSL distro ${distro}`,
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

const COPILOT_VERIFY_ASSETS = ["plugin.json", "forward.mjs", FORWARD_RUNTIME_FILE] as const;

export async function isCopilotPluginInstalled(
  ctx?: AgentEnvContext,
): Promise<{ installed: boolean; version?: string }> {
  if (isWslPluginContext(ctx)) {
    const wsl = getWslPluginBaseDirs(ctx.wslDistro, "copilot");
    if (!wsl) return { installed: false };
    const copilotDir = wslGlobalCopilotDir(ctx.wslDistro);
    const io = resolvePluginVerificationIo("wsl", { distro: ctx.wslDistro });
    const hookFile = copilotDir
      ? `${copilotDir}/${GLOBAL_HOOK_DIR_NAME}/${GLOBAL_HOOK_FILENAME}`
      : "";
    return verifyStagedPluginAt(wsl.linuxBase, "wsl", {
      assets: COPILOT_VERIFY_ASSETS,
      extraCheck: () => hookFile.length > 0 && io.pathExists(hookFile),
      distro: ctx.wslDistro,
    });
  }
  const hookFile = join(nativeGlobalCopilotDir(), GLOBAL_HOOK_DIR_NAME, GLOBAL_HOOK_FILENAME);
  return verifyStagedPluginAt(getNativePluginBaseDir("copilot", ctx?.baseDir), "native", {
    assets: COPILOT_VERIFY_ASSETS,
    extraCheck: () => existsSync(hookFile),
  });
}

export async function uninstallCopilotPlugin(ctx?: AgentEnvContext): Promise<void> {
  if (isWslPluginContext(ctx)) {
    const hookDir = `${wslGlobalCopilotDir(ctx.wslDistro)}/${GLOBAL_HOOK_DIR_NAME}`;
    await removeHookFileWsl(ctx.wslDistro, `${hookDir}/${GLOBAL_HOOK_FILENAME}`);
    await removeHookFileWsl(ctx.wslDistro, `${hookDir}/${LEGACY_GLOBAL_HOOK_FILENAME}`);
    await removeStagedPluginDir("copilot", ctx);
    return;
  }
  const hookDir = join(nativeGlobalCopilotDir(), GLOBAL_HOOK_DIR_NAME);
  removeHookFile(join(hookDir, GLOBAL_HOOK_FILENAME));
  removeHookFile(join(hookDir, LEGACY_GLOBAL_HOOK_FILENAME));
  await removeStagedPluginDir("copilot", ctx);
}

function removeHookFile(path: string): void {
  try {
    if (existsSync(path)) unlinkSync(path);
  } catch {
    // best-effort cleanup
  }
}

async function removeHookFileWsl(distro: string, linuxPath: string): Promise<void> {
  await removeWslPath(distro, linuxPath);
}

// ── Hook config rendering / write ─────────────────────────────────────────

interface CopilotHookCommand {
  type: "command";
  bash?: string;
  powershell?: string;
  timeoutSec: number;
}

interface CopilotHookConfig {
  version: 1;
  hooks: Record<string, CopilotHookCommand[]>;
}

/**
 * Render the user-global hook config that points Copilot CLI at our staged
 * forwarder. `bashCommand` is set for POSIX/WSL targets, `powershellCommand`
 * for Windows native targets. Both are populated when applicable so the file
 * is portable across mixed-platform shells.
 */
export function renderCopilotHookConfig(input: {
  bashCommand?: string | undefined;
  powershellCommand?: string | undefined;
}): CopilotHookConfig {
  const hooks: Record<string, CopilotHookCommand[]> = {};
  for (const event of COPILOT_HOOK_EVENTS) {
    const cmd: CopilotHookCommand = { type: "command", timeoutSec: HOOK_TIMEOUT_SEC };
    if (input.bashCommand) cmd.bash = `${input.bashCommand} ${event}`;
    if (input.powershellCommand) cmd.powershell = `${input.powershellCommand} ${event}`;
    hooks[event] = [cmd];
  }
  return { version: 1, hooks };
}

/**
 * Write the hook config file if the on-disk content differs from the rendered
 * value. Idempotent: identical content means no write (and so no mtime bump),
 * matching the pattern used by Cursor and Codex installers.
 */
async function writeCopilotHookFileIfChangedWsl(
  distro: string,
  linuxHookFilePath: string,
  input: { bashCommand?: string | undefined; powershellCommand?: string | undefined },
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const serialized = `${JSON.stringify(renderCopilotHookConfig(input), null, 2)}\n`;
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

function writeCopilotHookFileIfChanged(
  hookFilePath: string,
  input: { bashCommand?: string | undefined; powershellCommand?: string | undefined },
): { ok: true } | { ok: false; reason: string } {
  const serialized = `${JSON.stringify(renderCopilotHookConfig(input), null, 2)}\n`;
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

/** Exposed for tests. */
export { COPILOT_HOOK_EVENTS, GLOBAL_HOOK_FILENAME, GLOBAL_HOOK_DIR_NAME };

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentEnvContext } from "../../base";
import {
  HOOK_SPEC_FILE,
  buildNativeHookBinaryCommandHeads,
  buildWslHookBinaryCommandHead,
  copyPluginAssetsIfStale,
  createPluginSourceResolver,
  ctxCacheKey,
  getNativeHookBinaryFilename,
  getNativePluginBaseDir,
  getWslPluginBaseDirs,
  hasStagedHookCommand,
  isWslPluginContext,
  memoByCtx,
  readBundledPluginVersion,
  readPluginManifest,
  readPluginManifestWith,
  removeStagedPluginDir,
  resolvePluginVerificationIo,
  stageNativeHookBinary,
  stagePluginAssetsToWsl,
  stageWslHookBinary,
  writeWslTextFile,
  type PluginManifest,
  type PluginVerificationTarget,
} from "../../plugin/installerBase";

/**
 * Qoder CLI plugin installer.
 *
 * Stage the Rust forwarder and its declarative spec outside the asar
 * and render the provider settings with the executable's absolute path.
 *
 * For WSL projects the plugin must live INSIDE the distro because Qoder runs
 * there and can't read `\\wsl.localhost\` paths reliably from inside a login
 * shell. We reuse the shared `deployFilesToWslHome` primitive and emit
 * settings with Linux-side paths.
 */

export interface QoderPluginPaths {
  /**
   * Directory containing the native hook, hook-spec.json, plugin.json. For WSL contexts this is a
   * Linux path inside the distro (e.g. `/home/user/.poracode/agent-plugins/qoder`);
   * the caller must NOT pass it to native fs APIs.
   */
  pluginDir: string;
  /** Path to the generated Qoder settings file (passed via `--settings`). */
  settingsPath: string;
  /** Plugin semver from plugin.json. */
  version?: string;
}

const callerDir =
  typeof __dirname !== "undefined"
    ? __dirname
    : dirname(fileURLToPath(import.meta.url ?? "file://"));

const resolveSourceDir = createPluginSourceResolver({
  kind: "qoder",
  sourceEnvVar: "PORACODE_QODER_PLUGIN_SOURCE",
  callerDir,
});

/**
 * Single source of truth for the plugin semver: `plugin.json` next to this
 * package in the repo / resources tree. Used by the Qoder adapter for install
 * cache keys. The native forwarder reads its version from the spec.
 */
export function readBundledQoderPluginVersion(): string {
  return readBundledPluginVersion(resolveSourceDir);
}

function computeQoderPluginPaths(ctx?: AgentEnvContext): QoderPluginPaths {
  if (isWslPluginContext(ctx)) {
    const wsl = getWslPluginBaseDirs(ctx.wslDistro, "qoder");
    if (!wsl) return { pluginDir: "", settingsPath: "", version: "0.0.0" };
    return {
      pluginDir: wsl.linuxBase,
      settingsPath: `${wsl.linuxBase}/settings.json`,
    };
  }
  const pluginDir = getNativePluginBaseDir("qoder", ctx?.baseDir);
  let version = "0.0.0";
  try {
    version = readPluginManifest(pluginDir).version;
  } catch {
    // staged manifest missing; caller should run installQoderPlugin first.
  }
  return {
    pluginDir,
    settingsPath: join(pluginDir, "settings.json"),
    version,
  };
}

const qoderPluginPathsMemo = memoByCtx(computeQoderPluginPaths, ctxCacheKey);

/**
 * Compute the plugin staging dir without performing any install work.
 * Result is memoized per (envKind, wslDistro, baseDir) for the supervisor
 * lifetime — all inputs are stable across spawns. After `installQoderPlugin`
 * runs, the manifest version on disk is the same the memo would have read,
 * so re-installs don't require invalidation in practice.
 */
export function getQoderPluginPaths(ctx?: AgentEnvContext): QoderPluginPaths {
  return qoderPluginPathsMemo.call(ctx);
}

/**
 * Stage the Qoder plugin assets and write a `settings.json` that wires
 * Qoder's hook system to invoke the staged binary. Idempotent — safe
 * to call from every supervisor boot. For WSL contexts, assets are staged
 * into the distro's `~/.poracode/agent-plugins/qoder/` via the shared
 * `deployFilesToWslHome` helper.
 */
export async function installQoderPlugin(
  ctx?: AgentEnvContext,
): Promise<{ ok: true; paths: QoderPluginPaths; version: string } | { ok: false; reason: string }> {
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
    return installQoderPluginWsl(ctx.wslDistro, sourceDir, manifest);
  }

  const pluginDir = getNativePluginBaseDir("qoder", ctx?.baseDir);
  mkdirSync(pluginDir, { recursive: true });
  copyPluginAssetsIfStale(sourceDir, pluginDir);
  const hookBinaryPath = stageNativeHookBinary(pluginDir);
  if (!hookBinaryPath)
    return { ok: false, reason: "Could not stage the native poracode-hook executable." };

  const settingsPath = join(pluginDir, "settings.json");
  const nativeCommands = buildNativeHookBinaryCommandHeads(hookBinaryPath);
  const settings = renderQoderSettings(nativeCommands.command);
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2), "utf8");

  console.log(
    `[supervisor] Qoder hook plugin staged v${manifest.version} at ${pluginDir} (hook-spec.json, ${getNativeHookBinaryFilename()}, settings.json)`,
  );

  return {
    ok: true,
    version: manifest.version,
    paths: { pluginDir, settingsPath, version: manifest.version },
  };
}

async function installQoderPluginWsl(
  distro: string,
  sourceDir: string,
  manifest: PluginManifest,
): Promise<{ ok: true; paths: QoderPluginPaths; version: string } | { ok: false; reason: string }> {
  const staged = await stagePluginAssetsToWsl(distro, sourceDir, "qoder");
  if (!staged.ok) return staged;

  const linuxPluginDir = staged.linuxPluginDir;
  const linuxSettingsPath = `${linuxPluginDir}/settings.json`;
  const linuxHookBinary = await stageWslHookBinary(distro, "qoder", linuxPluginDir);
  if (!linuxHookBinary)
    return { ok: false, reason: "Could not stage the native poracode-hook executable in WSL." };
  const headExpression = buildWslHookBinaryCommandHead(linuxHookBinary);

  try {
    const settings = renderQoderSettings(headExpression);
    await writeWslTextFile(distro, linuxSettingsPath, JSON.stringify(settings, null, 2));
  } catch (error) {
    return {
      ok: false,
      reason: `failed to write Qoder settings.json in wsl distro ${distro}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }

  console.log(
    `[supervisor] Qoder hook plugin staged v${manifest.version} in WSL distro ${distro} at ${linuxPluginDir} (hook-spec.json, settings.json)`,
  );

  return {
    ok: true,
    version: manifest.version,
    paths: {
      pluginDir: linuxPluginDir,
      settingsPath: linuxSettingsPath,
      version: manifest.version,
    },
  };
}

/**
 * Read whether the plugin is already installed at the canonical staging path
 * for the given environment.
 */
export async function isQoderPluginInstalled(
  ctx?: AgentEnvContext,
): Promise<{ installed: boolean; version?: string }> {
  if (isWslPluginContext(ctx)) {
    const wsl = getWslPluginBaseDirs(ctx.wslDistro, "qoder");
    if (!wsl) return { installed: false };
    return verifyQoderInstallAt(wsl.linuxBase, "wsl", { distro: ctx.wslDistro });
  }
  return verifyQoderInstallAt(getNativePluginBaseDir("qoder", ctx?.baseDir), "native");
}

export async function uninstallQoderPlugin(ctx?: AgentEnvContext): Promise<void> {
  await removeStagedPluginDir("qoder", ctx);
}

const QODER_VERIFY_ASSETS = ["plugin.json", HOOK_SPEC_FILE, "settings.json"] as const;

async function verifyQoderInstallAt(
  readableDir: string,
  target: "native" | "wsl",
  options?: PluginVerificationTarget,
): Promise<{ installed: boolean; version?: string }> {
  const io = resolvePluginVerificationIo(target, options);
  for (const asset of QODER_VERIFY_ASSETS) {
    if (!(await io.pathExists(io.joinPath(readableDir, asset)))) return { installed: false };
  }
  if (!(await hasStagedHookCommand(io, readableDir, target))) {
    return { installed: false };
  }
  try {
    const manifest = await readPluginManifestWith(io, readableDir);
    return { installed: true, version: manifest.version };
  } catch {
    return { installed: false };
  }
}

interface QoderHookEntry {
  hooks: Array<{ type: "command"; command: string }>;
}

interface QoderSettings {
  hooks: Record<string, QoderHookEntry[]>;
}

/**
 * Default hooks: intents we forward for sidebar status detection.
 * Qoder fires `Stop` when the main agent finishes responding; user interrupts
 * surface through `StopFailure` / the absence of `Stop`, mirroring Claude.
 * A matcher is omitted everywhere — Qoder matches all when it's absent.
 */
const QODER_HOOK_EVENTS: readonly string[] = [
  "SessionStart",
  "UserPromptSubmit",
  "PermissionRequest",
  "PostToolUse",
  "PostToolUseFailure",
  "ElicitationResult",
  "Notification",
  "Stop",
  "StopFailure",
];

/**
 * Build the Qoder `--settings` document. `headExpression` is the fully
 * quoted command prefix to which we append ` <event>` per hook — caller
 * selects the native or WSL executable.
 */
function renderQoderSettings(headExpression: string): QoderSettings {
  const hooks: Record<string, QoderHookEntry[]> = {};
  for (const event of QODER_HOOK_EVENTS) {
    hooks[event] = [{ hooks: [{ type: "command", command: `${headExpression} ${event}` }] }];
  }
  return { hooks };
}

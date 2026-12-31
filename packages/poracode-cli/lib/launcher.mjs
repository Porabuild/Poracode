/**
 * `poracode` launcher: resolve the pinned runtime, install it into the
 * versioned cache if needed, then hand the terminal to the real server CLI.
 *
 * The pinned runtime decides whether a bare invocation opens the TUI or serves
 * based on its terminal. `--version` and `--help` are answered here without
 * touching the cache or the network.
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveRuntimeCacheRoot } from "./cache.mjs";
import { offlineNoCache, PoracodeLauncherError } from "./errors.mjs";
import { ensureRuntime, runtimeDirectory } from "./install.mjs";
import { loadRuntimeManifest, selectRuntimeEntry } from "./manifest.mjs";
import {
  attachChildSignalHandling,
  forwardedSignals,
  isServeInvocation,
  runServerStop,
  signalExitCode,
  windowsHardKillDeadlineMs,
} from "./signals.mjs";
import { requireRuntimeTargetKey } from "./target.mjs";
import { renderCompletion } from "./completion.mjs";
import { standaloneRuntimeSpec } from "./standalone.mjs";
import { offerCommandInstall } from "./installOffer.mjs";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function launcherVersion() {
  const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
  return manifest.version;
}

export function runtimeManifestPath() {
  return join(packageRoot, "runtime-manifest.json");
}

/**
 * The documented operator escape hatch for air-gapped or pre-release installs:
 * both the local tarball and its expected sha256 must be supplied. The bytes
 * are still verified before extraction.
 */
export function resolveArtifactOverride(env) {
  const tarball = env.PORACODE_SERVER_TARBALL?.trim();
  const sha256 = env.PORACODE_SERVER_TARBALL_SHA256?.trim();
  if (!tarball && !sha256) return null;
  if (!tarball || !sha256) {
    throw new PoracodeLauncherError(
      "PORACODE_ARTIFACT_OVERRIDE_INCOMPLETE",
      "PORACODE_SERVER_TARBALL and PORACODE_SERVER_TARBALL_SHA256 must be set together.",
      "Set both to install a local verified runtime tarball, or unset both to use the pinned release asset.",
    );
  }
  if (!/^[0-9a-f]{64}$/u.test(sha256)) {
    throw new PoracodeLauncherError(
      "PORACODE_ARTIFACT_OVERRIDE_INVALID",
      "PORACODE_SERVER_TARBALL_SHA256 must be a lowercase sha256 hex digest.",
    );
  }
  // Existence is checked only when an install is actually needed: a verified
  // cache already installed from these bytes runs without the source tarball.
  return { localTarball: resolve(tarball), sha256 };
}

export async function resolveRuntimeDir(input = {}) {
  const env = input.env ?? process.env;
  const version = launcherVersion();
  const manifest = loadRuntimeManifest(input.manifestPath ?? runtimeManifestPath());
  if (manifest.version !== version) {
    throw new PoracodeLauncherError(
      "PORACODE_RUNTIME_MANIFEST_MISMATCH",
      `The embedded runtime manifest is for ${manifest.version} but the launcher is ${version}.`,
      "Reinstall the poracode package; a mixed package/manifest pair is never used.",
    );
  }
  const target = env.PORACODE_RUNTIME_TARGET?.trim() || requireRuntimeTargetKey();
  const override = resolveArtifactOverride(env);
  const entry = override
    ? { url: `https://poracode.invalid/local/${version}/${target}`, sha256: override.sha256 }
    : selectRuntimeEntry(manifest, target);
  const cacheRoot = resolveRuntimeCacheRoot(env);
  const controller = new AbortController();
  const handlers = forwardedSignals().map((signal) => {
    const handler = () => controller.abort();
    process.on(signal, handler);
    return [signal, handler];
  });
  try {
    const directory = await ensureRuntime({
      version,
      target,
      entry,
      cacheRoot,
      signal: controller.signal,
      ...(override ? { localTarball: override.localTarball } : {}),
      ...(input.installOptions ?? {}),
    });
    input.onVerifiedRuntime?.({ directory, sha256: entry.sha256, target });
    return directory;
  } catch (error) {
    if (!override && error?.code === "PORACODE_RUNTIME_DOWNLOAD_FAILED") {
      throw offlineNoCache(entry.url, runtimeDirectory(cacheRoot, version, target));
    }
    throw error;
  } finally {
    for (const [signal, handler] of handlers) process.off(signal, handler);
  }
}

export function execServer(input) {
  const spawnImpl = input.spawnImpl ?? spawn;
  const platform = input.platform ?? process.platform;
  const entry = join(input.runtimeDir, "lib", "server.cjs");
  const childEnv = { ...input.env, PORACODE_APP_VERSION: input.version };
  // Native format-2 standalone runtimes run directly without Node; legacy
  // format-1 runtimes use their bundled Node; ordinary runtimes use ours.
  const runtimeSpec = standaloneRuntimeSpec(input.runtimeDir, {
    version: input.version,
    ...(input.target ? { target: input.target } : {}),
  });
  const isNative = runtimeSpec?.kind === "native";
  const command = isNative ? runtimeSpec.executable : (runtimeSpec?.executable ?? process.execPath);
  const spawnArgs = isNative ? [...input.args] : [entry, ...input.args];
  const child = spawnImpl(command, spawnArgs, {
    stdio: "inherit",
    env: childEnv,
  });
  let childFinished = false;
  const stopImpl =
    input.stopServer ??
    (isNative ? (stopInput) => runServerStop({ ...stopInput, spawnImpl }) : runServerStop);
  const detach = attachChildSignalHandling({
    child,
    platform,
    gracefulStop: isServeInvocation(input.args),
    hardKillDeadlineMs: windowsHardKillDeadlineMs(childEnv),
    // `node server.cjs stop` (or `poracode stop`) is its own small process;
    // keep the call behind this seam so the win32 shutdown path is testable.
    stop: () =>
      childFinished
        ? null
        : stopImpl({
            entry: isNative ? null : entry,
            env: childEnv,
            timeoutMs: windowsHardKillDeadlineMs(childEnv),
            expectedPid: child.pid,
            execPath: command,
          }),
    ...(input.processImpl ? { processImpl: input.processImpl } : {}),
    ...(input.setTimeoutImpl ? { setTimeoutImpl: input.setTimeoutImpl } : {}),
    ...(input.clearTimeoutImpl ? { clearTimeoutImpl: input.clearTimeoutImpl } : {}),
  });
  return new Promise((done, fail) => {
    child.on("error", (error) => {
      childFinished = true;
      detach();
      fail(error);
    });
    child.on("exit", (code, signal) => {
      childFinished = true;
      detach();
      if (signal) {
        // Windows cannot re-raise a signal on itself; report it as an exit code.
        if (platform === "win32") {
          done(signalExitCode(signal));
          return;
        }
        (input.killSelf ?? process.kill.bind(process))(process.pid, signal);
        return;
      }
      done(code ?? 0);
    });
  });
}

export async function runCli(argv = process.argv.slice(2), options = {}) {
  const stdout = options.stdout ?? process.stdout;
  if (argv[0] === "completion") {
    stdout.write(renderCompletion(argv.slice(1)));
    return 0;
  }
  let env = options.env ?? process.env;
  const args = [];
  let baseDir;
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] !== "--base-dir") {
      args.push(argv[index]);
      continue;
    }
    const value = argv[++index];
    if (!value || value.startsWith("--") || baseDir !== undefined)
      throw new PoracodeLauncherError(
        "PORACODE_INVALID_BASE_DIR",
        "Pass --base-dir <profile namespace path> once.",
      );
    baseDir = resolve(value);
  }
  if (baseDir) env = { ...env, PORACODE_BASE_DIR: baseDir };
  argv = args;
  const version = launcherVersion();
  if (argv[0] === "completion") {
    stdout.write(renderCompletion(argv.slice(1)));
    return 0;
  }
  if (argv.length === 1 && ["--version", "-v", "version"].includes(argv[0])) {
    stdout.write(`${version}\n`);
    return 0;
  }
  if (argv.length === 1 && ["--help", "-h", "help"].includes(argv[0])) {
    printHelp(stdout, version);
    return 0;
  }
  if (resolveArtifactOverride(env)) {
    process.stderr.write(
      "[poracode] using PORACODE_SERVER_TARBALL override; the local tarball is verified against " +
        "PORACODE_SERVER_TARBALL_SHA256 before install.\n",
    );
  }
  let verifiedRuntime;
  const runtimeDir = await resolveRuntimeDir({
    env,
    onVerifiedRuntime: (value) => {
      verifiedRuntime = value;
    },
    ...(options.installOptions ? { installOptions: options.installOptions } : {}),
  });
  // The child can reuse this exact manifest-verified cache entry for a
  // persistent service; it must not substitute a later same-version asset.
  const ordinaryEnv = { ...env };
  delete ordinaryEnv.PORACODE_LAUNCHER_RUNTIME_ROOT;
  delete ordinaryEnv.PORACODE_LAUNCHER_RUNTIME_SHA256;
  delete ordinaryEnv.PORACODE_LAUNCHER_RUNTIME_TARGET;
  const verifiedEnv = {
    ...ordinaryEnv,
    PORACODE_LAUNCHER_RUNTIME_ROOT: runtimeDir,
    PORACODE_LAUNCHER_RUNTIME_SHA256: verifiedRuntime.sha256,
    PORACODE_LAUNCHER_RUNTIME_TARGET: verifiedRuntime.target,
  };
  if (argv.length === 0) {
    await offerCommandInstall({
      env: ordinaryEnv,
      interactive:
        process.stdin.isTTY === true &&
        process.stdout.isTTY === true &&
        process.stderr.isTTY === true,
      ...(options.promptInstall ? { prompt: options.promptInstall } : {}),
      install: async () => {
        const code = await execServer({
          runtimeDir,
          args: ["install-command"],
          version,
          env: verifiedEnv,
          ...(options.spawnImpl ? { spawnImpl: options.spawnImpl } : {}),
        });
        if (code !== 0)
          process.stderr.write(
            "[poracode] Command installation failed; continuing with the npm runtime.\n",
          );
      },
    });
  }
  return await execServer({
    runtimeDir,
    args: argv,
    version,
    env: ["up", "update", "install-command"].includes(argv[0]) ? verifiedEnv : ordinaryEnv,
    ...(options.spawnImpl ? { spawnImpl: options.spawnImpl } : {}),
  });
}

// The runtime explains its commands itself. This works before it is downloaded.
function printHelp(stream, version) {
  stream.write(
    `poracode ${version} — run Poracode from npm\n` +
      "\n" +
      "Usage: poracode [COMMAND] [--base-dir PATH]\n" +
      "\n" +
      "With no command, opens the terminal UI in an interactive terminal. The first\n" +
      "run downloads the runtime of this version, verifies it and keeps it.\n" +
      "\n" +
      "  poracode                 open the terminal UI\n" +
      "  poracode serve --open    start the server and open the web app\n" +
      "  poracode up              use it from your other devices\n" +
      "  poracode setup           answer a few questions and start\n" +
      "  poracode -p PROMPT       run one prompt and print the answer\n" +
      "  poracode install-command make poracode available without npx\n" +
      "\n" +
      "More: run, sessions, projects, providers, auth, plugins, mcp, pair, pairings,\n" +
      "clients, status, stop, service, configure, init-tls, doctor, logs, backup,\n" +
      "upgrade, update, uninstall, completion, relay.\n" +
      "Run poracode COMMAND --help for one command.\n" +
      "\n" +
      "Environment:\n" +
      "  PORACODE_BASE_DIR          profile namespace\n" +
      "  PORACODE_RUNTIME_CACHE_DIR override the runtime cache root\n" +
      "  PORACODE_SERVER_TARBALL    install a local verified tarball instead of downloading\n" +
      "  PORACODE_SERVER_TARBALL_SHA256  required with PORACODE_SERVER_TARBALL\n",
  );
}

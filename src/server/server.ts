import { bloodRequested, applyBloodPlanEnv, verifiedBloodPlan } from "@/shared/native/bloodPlan";
import { hostLaunchEnvironment } from "@/shared/native/launchEnvironment";
import { tryResolveHostdBinary } from "@/shared/native/hostdBinary";
import { resolveHostRootPaths } from "@/shared/hostOwnership/hostRootPaths";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  startNodePerformanceDiagnostics,
  type NodePerformanceDiagnostics,
} from "@/shared/diagnostics/nodePerformanceDiagnostics";
import {
  describeMigrationRollbackPolicy,
  LATEST_SCHEMA_VERSION,
} from "@/shared/host/db/databaseRegistry";
import { joinRuntimeShutdown } from "@/shared/joinRuntimeShutdown";
import { chromeNativeHostEnabled } from "@/shared/host/browser/external/chromeNativeHost";
import type { HeadlessRemoteHost } from "./createHeadlessRemoteHost";
import { HeadlessCompositionShutdownError } from "./headlessCompositionShutdownError";
import {
  requestHostStatusFromRunningServer,
  requestPairingFromRunningServer,
} from "./pairingControl";
import { resolveRunningBuildIdentity } from "./serverBuildIdentity";
import {
  applyServeSettingsToEnv,
  defaultServerConfigPath,
  parseServeCliOptions,
  resolveServeSettings,
  type ServeCliOptions,
} from "./serverConfig";
import {
  resolveOptionalServerInstallLayout,
  resolveServerInstallLayout,
  resolveServerResourceDirs,
  WSL_HELPERS_DIR_ENV,
  type ServerInstallLayout,
} from "./serverInstallLayout";
import { serverLogFilePath, startServerLogFile } from "./serverLogFile";
import { assertChannelProfile, defaultServerProfile } from "./serverProfile";
import {
  installFatalErrorHandlers,
  installShutdown,
  reportFatalStartupError,
} from "./serverShutdown";
import { resolveUpgradeStaging } from "./serverUpgradeJournal";
import { resolveServerVersion } from "./serverVersion";

/**
 * The profile of `--base-dir PATH`, which the Windows launcher of earlier
 * releases puts before `serve`, and the other arguments.
 */
export function takeBaseDir(args: readonly string[]): {
  readonly baseDir?: string;
  readonly args: readonly string[];
} {
  const at = args.indexOf("--base-dir");
  const baseDir = at < 0 ? undefined : args[at + 1]?.trim();
  return baseDir ? { baseDir, args: args.toSpliced(at, 2) } : { args };
}

/**
 * `lib/server.cjs`, the Node entry of the server. It is not a command line:
 * the `poracode` program is, and every command except these goes there.
 *
 * - no arguments or `serve`: run the native host of this release. The SSH
 *   runtime, services and upgraders of earlier releases, and development
 *   start it this way.
 * - `pair --json` and `status --json`: ask the running host. The SSH runtime
 *   needs both, and it carries no `poracode` program.
 * - `doctor --json`: the report of the program with the migrations of this
 *   release. Upgraders of earlier releases refuse a release without them.
 */
export type ServerInvocation =
  | { readonly kind: "serve"; readonly options: ServeCliOptions }
  | { readonly kind: "pair" | "status" | "doctor" }
  | { readonly kind: "program" };

export function readServerInvocation(args: readonly string[]): ServerInvocation {
  const [command, option] = args;
  if (
    (command === "pair" || command === "status" || command === "doctor") &&
    option === "--json" &&
    args.length === 2
  )
    return { kind: command };
  if (command !== undefined && command !== "serve" && !command.startsWith("--"))
    return { kind: "program" };
  try {
    const options = parseServeCliOptions(args);
    return options.open === true ? { kind: "program" } : { kind: "serve", options };
  } catch {
    // The program knows more options, and words a mistake for the user.
    return { kind: "program" };
  }
}

/** The `poracode` program shipped in the release that contains `libDir`. */
export function resolveReleaseProgram(
  libDir: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | undefined {
  const root = resolveOptionalServerInstallLayout({ libDir })?.root ?? dirname(libDir);
  const windows = platform === "win32";
  // One Windows program serves both machines, and one macOS program both.
  const target = windows
    ? "win32-x64"
    : platform === "darwin"
      ? "darwin-universal"
      : `linux-${arch}`;
  return [
    join(root, "bin", windows ? "poracode.exe" : "poracode"),
    join(root, "resources", "cli", target, windows ? "poracode-cli.exe" : "poracode-cli"),
  ].find((path) => existsSync(path));
}

export async function releaseProgram(target: "cli" | "host", baseDir?: string, libDir = __dirname) {
  // A Rust-only release sends unsupported commands back to lib/server.cjs.
  // Limit the handoff to one hop even when the program is a renamed binary.
  if (process.env.PORACODE_SERVER_DELEGATED === "1")
    throw new Error("The installed poracode program delegated this command back to the server.");
  const path = resolveReleaseProgram(libDir);
  if (path === undefined)
    throw new Error(
      "This runtime has no poracode program. It answers serve, pair --json and status --json. " +
        "In a checkout, bun run prepare:cli builds the program.",
    );
  const env: NodeJS.ProcessEnv = {
    PORACODE_APP_VERSION: resolveServerVersion().version,
    ...hostLaunchEnvironment(process.env),
    PORACODE_SERVER_DELEGATED: "1",
  };
  const resources = resolveOptionalServerInstallLayout({ libDir })?.resourcesDir;
  const verifier = tryResolveHostdBinary();
  const plan =
    resources &&
    verifier &&
    bloodRequested(resolveHostRootPaths(baseDir ? resolve(baseDir) : profileNamespace()).dataRoot)
      ? await verifiedBloodPlan(verifier, resources)
      : undefined;
  applyBloodPlanEnv(env, target, resources, plan);
  return { path: plan?.paths?.cli ?? path, env };
}

/** The migrations a database gets from this release, as upgraders read them. */
export function releaseMigrations() {
  return {
    latestSchemaVersion: LATEST_SCHEMA_VERSION,
    registry: describeMigrationRollbackPolicy(),
  };
}

async function printDoctorReport(baseDir?: string) {
  const { path, env } = await releaseProgram("cli", baseDir);
  const run = spawnSync(path, ["doctor", "--json"], {
    env,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "inherit"],
  });
  if (run.error) throw run.error;
  const report = JSON.parse(run.stdout) as Record<string, unknown>;
  process.stdout.write(`${JSON.stringify({ ...report, migrations: releaseMigrations() })}\n`);
  process.exitCode = run.status ?? 1;
}

async function runProgram(args: readonly string[], baseDir?: string) {
  // Normal CLI commands can start hostd, whose terminals inherit these paths.
  const { path: program, env } = await releaseProgram("host", baseDir);
  const child = spawn(program, args, { stdio: "inherit", env });
  // The terminal signals the whole group; a service manager only this process.
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  const handlers = signals.map((signal) => {
    const handler = () => {
      if (signal !== "SIGINT" || !process.stdin.isTTY) child.kill(signal);
    };
    process.on(signal, handler);
    return [signal, handler] as const;
  });
  const release = () => {
    for (const [signal, handler] of handlers) process.off(signal, handler);
  };
  child.once("error", (error) => {
    release();
    process.stderr.write(`Could not start ${program}: ${error.message}\n`);
    process.exitCode = 1;
  });
  child.once("exit", (code, signal) => {
    release();
    if (signal !== null && process.platform !== "win32") process.kill(process.pid, signal);
    else process.exitCode = code ?? 1;
  });
}

function profileNamespace(): string {
  return (
    process.env.PORACODE_BASE_DIR?.trim() || defaultServerProfile(resolveServerVersion().version)
  );
}

let performanceDiagnostics: NodePerformanceDiagnostics | undefined;

/** The log-file sink, started once the owned root exists and joined into the
 * shutdown drain. Module-level so the fatal-error handlers can mirror their
 * final report into it. */
let logFileSink: ReturnType<typeof startServerLogFile> | undefined;

async function serve(options: ServeCliOptions): Promise<void> {
  // Published layout contract (docs/STANDALONE_SERVER.md §3.1): explicit asset
  // declarations win; otherwise the layout is inferred from the running
  // bundle's directory. An arrangement outside the supported shapes fails
  // loudly here instead of silently misresolving resources — the one escape
  // hatch is declaring the required assets explicitly (the SSH-runtime shape).
  let layout: ServerInstallLayout | undefined;
  try {
    layout = resolveServerInstallLayout({ libDir: __dirname });
  } catch (error) {
    if (process.env[WSL_HELPERS_DIR_ENV]?.trim() === undefined) throw error;
    layout = undefined;
  }
  const resources = resolveServerResourceDirs({
    env: process.env,
    ...(layout !== undefined ? { layout } : {}),
  });
  // D4: the identity this process publishes on the authenticated status call,
  // and whether an interrupted upgrade staged this exact release. A staged
  // candidate holds remote admission until the upgrader proves its build.
  const buildIdentity = resolveRunningBuildIdentity(layout);
  const staging = resolveUpgradeStaging({
    ...(layout !== undefined ? { layout } : {}),
    env: process.env,
  });
  const version = resolveServerVersion(layout !== undefined ? { layout } : {}).version;
  performanceDiagnostics = startNodePerformanceDiagnostics("server", process.env, {
    // B1: additive bounded-persistence evidence on the existing sample lines.
    sampleRuntimePersistence: () => null,
  });
  process.env.PORACODE_HEADLESS_SERVER = "1";
  // Operability configuration (plan item 4.9): optional JSON config file +
  // --host/--port/--config CLI flags, resolved with the documented precedence
  // (flag > environment > config file > built-in default) and mapped onto the
  // environment contract the composed host already reads.
  const settings = resolveServeSettings({
    flags: options,
    env: process.env,
    defaultConfigPath: defaultServerConfigPath(profileNamespace()),
  });
  for (const warning of settings.warnings) {
    console.warn("[poracode-server] %s", warning);
  }
  const appliedEnv = applyServeSettingsToEnv(settings);
  if (settings.configPath !== undefined) {
    console.log("[poracode-server] config file: %s", settings.configPath);
  }
  if (appliedEnv.length > 0) {
    console.log("[poracode-server] configured via CLI/config: %s", appliedEnv.join(", "));
  }
  const relayUrl = process.env.PORACODE_REMOTE_RELAY_URL?.trim();
  const environmentKey = process.env.PORACODE_SECRET_STORAGE_KEY;
  const relaySecret = process.env.PORACODE_REMOTE_RELAY_SECRET;
  let host: HeadlessRemoteHost | undefined;
  let closingHost: Promise<void> | undefined;
  const cancellation = new AbortController();
  const startup = Promise.withResolvers<void>();
  // A failed startup may keep its owner alive without receiving a signal yet.
  void startup.promise.catch(() => undefined);
  const closeHost = (): Promise<void> => {
    if (!host) return Promise.resolve();
    if (closingHost) return closingHost;
    closingHost = host.dispose();
    return closingHost;
  };
  const closeLogFile = (): Promise<void> => {
    logFileSink?.stop();
    logFileSink = undefined;
    return Promise.resolve();
  };
  installFatalErrorHandlers("[poracode-server]", {
    onFatal: (level, message, error) => {
      // Routed through console.error so an installed log sink captures the
      // final report synchronously before the forced exit.
      console.error("%s [%s]:", message, level, error);
    },
    flushSync: () => {
      host?.server.flushAuditSync();
    },
  });
  const shutdownControl = installShutdown(
    "[poracode-server]",
    async () => {
      cancellation.abort(new Error("Headless startup was cancelled by shutdown."));
      try {
        // Initiate cancellation while joining startup. Waiting for startup first
        // would leave a held listener's own cancellation path unreachable.
        await joinRuntimeShutdown([closeHost, () => startup.promise, closeLogFile]);
      } finally {
        await performanceDiagnostics?.stop();
      }
    },
    { drainDeadlineMs: settings.shutdownDrainDeadlineMs },
  );
  let info;
  const isDev = process.env.PORACODE_IS_DEV === "1" || Boolean(process.env.VITE_DEV_SERVER_URL);
  try {
    cancellation.signal.throwIfAborted();
    const { createHeadlessRemoteHost } = await import("./createHeadlessRemoteHost");
    cancellation.signal.throwIfAborted();
    host = await createHeadlessRemoteHost({
      // Immutable artifact metadata first; `unknown` never masquerades as a
      // version, and the `dev` placeholder is never trusted for identity.
      appVersion: version,
      isDev,
      baseDir: profileNamespace(),
      ...(settings.remoteAccessHost !== undefined ? { host: settings.remoteAccessHost } : {}),
      ...(settings.remoteAccessPort !== undefined ? { port: settings.remoteAccessPort } : {}),
      supervisorPath: join(__dirname, "sidecarEntry.cjs"),
      wslHelpersDir: resources.wslHelpersDir,
      buildIdentity,
      staging,
      requestShutdown: () => shutdownControl.requestShutdown("host-control shutdown request"),
      ...(resources.bundledSkillsDir !== undefined
        ? { bundledSkillsDir: resources.bundledSkillsDir }
        : {}),
      ...(resources.bundledPluginsDir !== undefined
        ? { bundledPluginsDir: resources.bundledPluginsDir }
        : {}),
      ...(resources.agentPluginsDir !== undefined
        ? { agentPluginsDir: resources.agentPluginsDir }
        : {}),
      ...(resources.computerUseHelperRoot !== undefined
        ? { computerUseHelperRoot: resources.computerUseHelperRoot }
        : {}),
      // Every production profile registers; dev servers only when opted in.
      registerChromeNativeHost: chromeNativeHostEnabled(!isDev, process.env),
      signal: cancellation.signal,
      ...(environmentKey !== undefined ? { environmentKey } : {}),
      ...(relayUrl ? { relayUrl } : {}),
      ...(relaySecret !== undefined ? { relaySecret } : {}),
      onRelayRegistered: () => console.log("[poracode-server] relay connected"),
      reportError: (error) => console.error("[poracode-server] supervisor error:", error),
    });
    cancellation.signal.throwIfAborted();
    // The lease is held and the owned root exists from here on: start the
    // leveled, size-rotated log file before anything else logs startup state.
    // Output before this point (and any startup failure) stays on stderr,
    // where the service manager journals it.
    logFileSink = startServerLogFile({
      path: serverLogFilePath(host.dataRoot),
      level: settings.logLevel,
      maxBytes: settings.logMaxBytes,
      maxFiles: settings.logMaxFiles,
      env: process.env,
    });
    console.log(
      "[poracode-server] log file: %s (level %s, rotation %d bytes x %d)",
      serverLogFilePath(host.dataRoot),
      logFileSink.level,
      settings.logMaxBytes,
      settings.logMaxFiles,
    );
    console.log(
      "[poracode-server] shutdown drain deadline: %dms",
      settings.shutdownDrainDeadlineMs,
    );
    info = await host.start();
    cancellation.signal.throwIfAborted();
  } catch (error) {
    let failure = error;
    // A failed startup already attempted cleanup. Bound that join before
    // awaiting it: a cleanup that hangs or refuses cannot hold the owner lease
    // indefinitely without a signal. The bound is disarmed below only when the
    // join confirms; exit status is already fatal either way.
    shutdownControl.armFatalStartup();
    try {
      await closeHost();
    } catch (shutdownError) {
      failure = new HeadlessCompositionShutdownError([error, shutdownError]);
    }
    if (failure instanceof HeadlessCompositionShutdownError) {
      startup.reject(failure);
      // The signal handler owns error reporting during an intentional stop.
      if (cancellation.signal.aborted) return;
      // Cleanup could not confirm. Report the bounded unconfirmed diagnostic
      // once; the already-armed deadline owns the exit, and the forced exit
      // releases the lease's kernel lock. Nothing is announced or released here.
      shutdownControl.failStartup(failure);
      throw failure;
    }
    startup.resolve();
    if (cancellation.signal.aborted) return;
    shutdownControl.uninstall();
    throw error;
  }
  startup.resolve();
  const runningHost = host;
  console.log("[poracode-server] profile namespace: %s", runningHost.profileNamespace);
  console.log("[poracode-server] server data root:  %s", runningHost.dataRoot);
  console.log("[poracode-server] listening at:      %s", info.httpBaseUrl);
  console.log("[poracode-server] websocket at:      %s", info.wsBaseUrl);
  console.log("[poracode-server] request pairing: poracode pair --json (same PORACODE_BASE_DIR)");
}

function reportRefusal(error: unknown): void {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}

export function runServer(args: readonly string[] = process.argv.slice(2)): void {
  const own = takeBaseDir(args);
  const invocation = readServerInvocation(own.args);
  if (invocation.kind === "program" || invocation.kind === "doctor") {
    void (
      invocation.kind === "doctor" ? printDoctorReport(own.baseDir) : runProgram(args, own.baseDir)
    ).catch(reportRefusal);
    return;
  }
  if (own.baseDir !== undefined) process.env.PORACODE_BASE_DIR = resolve(own.baseDir);
  if (invocation.kind !== "serve") {
    const ask =
      invocation.kind === "pair"
        ? requestPairingFromRunningServer
        : requestHostStatusFromRunningServer;
    ask(profileNamespace())
      .then((answer) => process.stdout.write(`${JSON.stringify(answer)}\n`))
      .catch(reportRefusal);
    return;
  }
  try {
    const profile = profileNamespace();
    assertChannelProfile(resolveServerVersion().version, profile);
    // The host and its settings read the profile from the environment.
    process.env.PORACODE_BASE_DIR = profile;
  } catch (error) {
    reportRefusal(error);
    return;
  }
  serve(invocation.options).catch(async (error) => {
    await performanceDiagnostics?.stop();
    // serve() already reported the unconfirmed cleanup and armed the bounded
    // deadline. Exiting here would release the owner too early.
    if (error instanceof HeadlessCompositionShutdownError) return;
    reportFatalStartupError("[poracode-server]", error);
  });
}

// Importing this module under the test runner never boots a listener.
if (typeof require !== "undefined" && typeof module !== "undefined" && require.main === module) {
  runServer();
}

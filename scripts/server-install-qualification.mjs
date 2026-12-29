#!/usr/bin/env node
/**
 * Out-of-checkout standalone server qualification (V6 D.1 + D.4).
 *
 * Installs a tarball to a prefix outside the checkout, runs doctor, starts,
 * pairs, sends one terminal-thread turn and reads its effect back over the
 * terminal watch, SIGTERMs, asserts the owner lease is released. A standalone
 * archive then upgrades the same prefix from the same archive, re-runs doctor
 * plus one authenticated request against the upgraded install, and SIGTERMs
 * the upgraded daemon asserting the lease is released again. A plain tarball
 * instead proves what the upgraders of earlier releases need from it.
 */
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { jsonRequest as requestJson, readQualificationEnvironment } from "./qualification-http.mjs";
import { runOneThreadTurn } from "./qualification-terminal.mjs";
import { redactSecrets } from "./server-n1-qualification/redaction.mjs";
import { installServerPrefix } from "./install-server-prefix.mjs";
import { readServerArtifactMetadata } from "./server-artifact-metadata.mjs";
import {
  readStandaloneRuntimeMarker,
  standaloneRuntimeExecutable,
} from "./server-release-install.mjs";
import { findExecutable } from "./ci-install-no-toolchain.mjs";

/**
 * The runtime executable every spawned server/CLI step uses, and its PATH. A
 * standalone qualification runs the release's native CLI (format 2) or bundled
 * Node (format 1) with a PATH that holds only that runtime directory, git and
 * the system directories, proving the installed archive needs no host Node or
 * npm.
 */
let childNode = process.execPath;
let childNativeBinary = null;
let childPath = null;
const POSIX_SYSTEM_DIRECTORIES = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];

function childCommand(entry, args = []) {
  if (childNativeBinary !== null) return { command: childNativeBinary, args };
  return { command: childNode, args: [entry, ...args] };
}

export function standaloneQualificationPath(
  runtimeDir,
  env = process.env,
  platform = process.platform,
  gitDirectory = undefined,
) {
  const git = findExecutable("git", env.PATH ?? env.Path ?? "", { platform });
  const gitDir = gitDirectory ?? (git ? dirname(git) : undefined);
  if (platform === "win32") {
    const systemRoot = env.SystemRoot ?? env.windir ?? "C:\\Windows";
    // Terminal shells resolve through PATH like on a stock Windows profile.
    return [
      runtimeDir,
      ...(gitDir ? [gitDir] : []),
      `${systemRoot}\\System32`,
      systemRoot,
      `${systemRoot}\\System32\\Wbem`,
      `${systemRoot}\\System32\\WindowsPowerShell\\v1.0`,
    ].join(";");
  }
  const directories = [runtimeDir, ...POSIX_SYSTEM_DIRECTORIES];
  if (gitDir && !directories.includes(gitDir)) directories.splice(1, 0, gitDir);
  return directories.join(":");
}

/**
 * A directory exposing only git. A package-manager bin directory such as
 * /opt/homebrew/bin often also holds node and npm, which must stay off PATH.
 */
function gitOnlyDirectory(env = process.env) {
  const git = findExecutable("git", env.PATH ?? env.Path ?? "", { platform: process.platform });
  if (!git || process.platform === "win32" || POSIX_SYSTEM_DIRECTORIES.includes(dirname(git))) {
    return undefined;
  }
  const directory = mkdtempSync(join(tmpdir(), "poracode-qualify-git-"));
  symlinkSync(realpathSync(git), join(directory, "git"));
  return directory;
}

function configureStandaloneChildren(prefix) {
  const releaseDir = realpathSync(join(prefix, "current"));
  const marker = readStandaloneRuntimeMarker(releaseDir);
  if (!marker) throw new Error(`${releaseDir} is not a standalone release (no standalone.json)`);
  const executable = standaloneRuntimeExecutable(releaseDir, marker);
  if (executable.kind === "native") {
    childNativeBinary = executable.path;
    childNode = null;
  } else {
    childNativeBinary = null;
    childNode = executable.path;
  }
  childPath = standaloneQualificationPath(
    dirname(executable.path),
    process.env,
    process.platform,
    gitOnlyDirectory(),
  );
  return { releaseDir, marker, executable };
}

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function assertUnchangedProjectCatalog(before, after) {
  if (
    before.status !== 200 ||
    after.status !== 200 ||
    !isDeepStrictEqual(before.body, after.body)
  ) {
    throw new Error("rejected writer request changed the project catalog or catalog read failed");
  }
}

/**
 * Plan D3: qualification runs on the exact artifact metadata the release will
 * promote. The tarball hash must match, and every resource the metadata
 * advertises (bundled web client, native overlay targets) must be present in
 * the installed release.
 */
function assertArtifactIntegrity({ tarball, artifactPath, prefix }) {
  if (!artifactPath) return null;
  const metadata = readServerArtifactMetadata(artifactPath);
  const actual = sha256File(tarball);
  if (actual !== metadata.tarball.sha256) {
    throw new Error(
      `artifact integrity failed: tarball sha256 ${actual} does not match server-artifact.json ` +
        `${metadata.tarball.sha256}`,
    );
  }
  const current = join(prefix, "current");
  const releasePackage = JSON.parse(readFileSync(join(current, "package.json"), "utf8"));
  if (releasePackage.version !== metadata.version) {
    throw new Error(
      `artifact integrity failed: installed version ${releasePackage.version} does not match ` +
        `server-artifact.json ${metadata.version}`,
    );
  }
  if (metadata.webClient?.present === true) {
    const index = join(current, "renderer", "index.html");
    if (!existsSync(index)) {
      throw new Error(`artifact integrity failed: advertised web client is missing (${index})`);
    }
  }
  // The documented target recipe installs and runs from the artifact alone, so
  // the frozen bytes must ship the thin prefix installer (with its full import
  // closure) and the systemd unit.
  for (const shippedPath of [
    "scripts/install-server-prefix.mjs",
    "scripts/server-release-install.mjs",
    "scripts/server-native-overlay.mjs",
    "scripts/server-host-tools.mjs",
    "packaging/systemd/poracode-server.service",
  ]) {
    if (!existsSync(join(current, shippedPath))) {
      throw new Error(`artifact integrity failed: release is missing ${shippedPath}`);
    }
  }
  return metadata;
}

export function allocateLoopbackPort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("failed to allocate port"));
        return;
      }
      const port = address.port;
      server.close((error) => (error ? reject(error) : resolvePort(port)));
    });
  });
}

function gitInit(dir) {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init"], { cwd: dir, stdio: "pipe" });
  writeFileSync(join(dir, "README.md"), "qualification\n");
  execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "pipe" });
  execFileSync(
    "git",
    ["-c", "user.email=qualify@poracode.local", "-c", "user.name=qualify", "commit", "-m", "init"],
    { cwd: dir, stdio: "pipe" },
  );
}

function waitForText(stream, needle, timeoutMs) {
  return new Promise((resolveWait, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${needle}`)), timeoutMs);
    const onData = (chunk) => {
      buf += chunk.toString("utf8");
      if (buf.includes(needle)) {
        clearTimeout(timer);
        stream.off("data", onData);
        resolveWait(buf);
      }
    };
    stream.on("data", onData);
  });
}

const jsonRequest = (url, options) => requestJson(fetch, url, options);

/** Environment for a spawned server/CLI step. `port === null` selects a
 * read-only one-shot command (doctor, pair) that must not touch a listener. */
function serverEnv(profile, port) {
  const env = { ...process.env };
  if (childPath !== null) {
    for (const key of Object.keys(env)) if (key.toLowerCase() === "path") delete env[key];
    env.PATH = childPath;
  }
  return {
    ...env,
    PORACODE_BASE_DIR: profile,
    PORACODE_HEADLESS_SERVER: "1",
    ...(port === null
      ? {}
      : { PORACODE_REMOTE_ACCESS_HOST: "127.0.0.1", PORACODE_REMOTE_ACCESS_PORT: String(port) }),
  };
}

function assertDoctorOk(entry, profile, label) {
  const cmd = childCommand(entry, ["doctor", "--json"]);
  const doctor = execFileSync(cmd.command, cmd.args, {
    encoding: "utf8",
    env: serverEnv(profile, null),
    timeout: 60_000,
  });
  const doctorReport = JSON.parse(doctor);
  if ((doctorReport.checks ?? []).some((check) => check.status === "error")) {
    throw new Error(`${label} doctor failed: ${doctor}`);
  }
  return doctorReport;
}

/** Pair against the running daemon, exchange the credential, read describe. */
async function pairAndAuthenticate(entry, profile, httpBase, doctorReport) {
  const descriptor = await readQualificationEnvironment(fetch, httpBase, doctorReport);
  const protocolVersion = descriptor.protocolVersion;
  const pairCmd = childCommand(entry, ["pair", "--json"]);
  const pairingRaw = execFileSync(pairCmd.command, pairCmd.args, {
    encoding: "utf8",
    env: serverEnv(profile, null),
    timeout: 60_000,
  });
  const pairing = JSON.parse(pairingRaw);
  const credential = new URLSearchParams(new URL(pairing.pairingUrl).hash.replace(/^#/, "")).get(
    "token",
  );
  if (!credential) throw new Error("pair --json missing token");

  const token = await jsonRequest(`${httpBase}/oauth/token`, {
    method: "POST",
    body: {
      grantType: "pairing-token",
      credential,
      scopes: [
        "session:read",
        "session:operate",
        "projects:manage",
        "terminal:operate",
        "terminal:read",
      ],
      client: { label: "qualify", deviceType: "desktop" },
    },
  });
  if (token.status !== 200) throw new Error(`token ${token.status}`);

  const describeRes = await jsonRequest(`${httpBase}/api/host/describe`, {
    token: token.body.accessToken,
  });
  if (describeRes.status !== 200) {
    throw new Error(`describe ${describeRes.status}: ${JSON.stringify(describeRes.body)}`);
  }
  return {
    token: token.body.accessToken,
    protocolVersion,
    descriptor,
    capabilities: describeRes.body?.capabilities ?? {},
  };
}

export function assertOutOfCheckoutCapabilities(
  doctorReport,
  capabilities,
  expectedComputerUse = true,
) {
  if (capabilities.ssh !== true || capabilities.computerUse !== expectedComputerUse) {
    throw new Error(
      `C.1 out-of-checkout host must declare ssh:true and computerUse:${expectedComputerUse}: ${JSON.stringify(capabilities)}`,
    );
  }
  if (
    doctorReport.hostServices?.ssh?.enabled !== true ||
    doctorReport.hostServices?.computerUse?.enabled !== expectedComputerUse
  ) {
    throw new Error(
      `doctor hostServices not enabled: ${JSON.stringify(doctorReport.hostServices)}`,
    );
  }
}

export function readOwnerRecord(profile) {
  const ownerRecordPath = `${profile}.host-owner.json`;
  if (!existsSync(ownerRecordPath)) return null;
  return JSON.parse(readFileSync(ownerRecordPath, "utf8"));
}

export async function waitForOwnerPhase(profile, phase, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const record = readOwnerRecord(profile);
    let processGone = true;
    if (record && Number.isSafeInteger(record.pid) && record.pid > 0) {
      try {
        process.kill(record.pid, 0);
        processGone = false;
      } catch {
        processGone = true;
      }
    }
    if (record?.phase === phase && processGone) return record;
    if (Date.now() >= deadline) {
      throw new Error(
        `lease did not reach phase=${phase}: ${JSON.stringify(readOwnerRecord(profile))}`,
      );
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 250));
  }
}

/**
 * Graceful stop. POSIX qualifies the signal path (SIGTERM drains the daemon);
 * Windows has no graceful signal (a kill is TerminateProcess), so it goes
 * through the authenticated `poracode-server stop` host-control command, which
 * is the supported stop there and waits for the owner to report `stopped`.
 */
function requestServerStop({ entry, profile, pid }) {
  if (process.platform !== "win32") {
    process.kill(pid, "SIGTERM");
    return;
  }
  const cmd = childCommand(entry, ["stop"]);
  const output = execFileSync(cmd.command, cmd.args, {
    encoding: "utf8",
    env: serverEnv(profile, null),
    timeout: 60_000,
  });
  if (!/stopped/u.test(output)) {
    throw new Error(`poracode-server stop did not report a stopped owner: ${output}`);
  }
}

const STOP_JOIN_TIMEOUT_MS = 20_000;
const FORCE_TASKKILL_TIMEOUT_MS = 10_000;
const FORCE_CLEANUP_JOIN_TIMEOUT_MS = 5_000;

/** A bounded wait for the exact owned child's `exit` event. */
async function waitForChildExit(child, timeoutMs, label) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    await once(child, "exit", { signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    if (error?.name === "AbortError") {
      throw new Error(`${label} did not exit within ${timeoutMs}ms`, { cause: error });
    }
    throw error;
  }
}

/**
 * Force-reap only the exact still-running owned ChildProcess. On Windows the
 * daemon owns a process tree, so use the fully-qualified system taskkill.exe
 * with /PID /T /F and a short bounded timeout (the recipe from
 * scripts/profile-startup.mjs); never select processes by name. POSIX signals
 * the exact child handle with SIGKILL.
 */
export function forceStopChild(
  child,
  { platform = process.platform, env = process.env, run = execFileSync } = {},
) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (platform === "win32" && Number.isSafeInteger(child.pid) && child.pid > 0) {
    const systemRoot = env.SystemRoot ?? env.windir ?? "C:\\Windows";
    run(join(systemRoot, "System32", "taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], {
      windowsHide: true,
      timeout: FORCE_TASKKILL_TIMEOUT_MS,
    });
    return;
  }
  child.kill("SIGKILL");
}

/**
 * Stop the owned daemon without leaking its ChildProcess on a failed graceful
 * stop, and without letting a forced stop masquerade as a clean shutdown.
 * requestStop/forceStop are small callbacks so the control flow is assertable
 * without spawning a real daemon. A failed graceful request or an expired
 * child-exit join force-reaps the exact child, then rethrows the original
 * error (aggregated with any cleanup failure).
 */
export async function stopQualificationChild(
  child,
  requestStop,
  forceStop,
  { joinTimeoutMs = STOP_JOIN_TIMEOUT_MS, cleanupTimeoutMs = FORCE_CLEANUP_JOIN_TIMEOUT_MS } = {},
) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    await requestStop();
    await waitForChildExit(child, joinTimeoutMs, "qualification daemon");
  } catch (primary) {
    try {
      if (child.exitCode === null && child.signalCode === null) {
        await forceStop();
        await waitForChildExit(child, cleanupTimeoutMs, "force-stopped qualification daemon");
      }
    } catch (cleanupError) {
      throw new AggregateError(
        [primary, cleanupError],
        "qualification daemon stop failed and forced cleanup failed",
        { cause: cleanupError },
      );
    }
    throw primary;
  }
}

async function stopChild(child, { entry, profile }) {
  await stopQualificationChild(
    child,
    () => requestServerStop({ entry, profile, pid: child.pid }),
    () => forceStopChild(child),
  );
}

/**
 * Preserve the probe failure as the primary error and keep a daemon-cleanup
 * failure alongside it instead of letting a `finally` stop mask the probe.
 */
export function combineQualificationFailures(primaryError, cleanupError) {
  if (primaryError && cleanupError) {
    return new AggregateError(
      [primaryError, cleanupError],
      "qualification probe failed and daemon cleanup failed",
    );
  }
  return primaryError ?? cleanupError ?? null;
}

/**
 * Format a thrown error for CLI stderr, including nested AggregateError member
 * details (an AggregateError.stack alone omits its members), then redact every
 * printed byte so raw app credentials cannot leak. Members keep their order,
 * so the original probe error is reported before a cleanup error.
 */
export function formatQualificationError(error) {
  const lines = [];
  const seen = new Set();
  const visit = (value) => {
    if (value == null || seen.has(value)) return;
    seen.add(value);
    if (value instanceof AggregateError && Array.isArray(value.errors)) {
      for (const member of value.errors) visit(member);
    } else {
      lines.push(value instanceof Error ? (value.stack ?? value.message) : String(value));
    }
  };
  visit(error);
  return redactSecrets(lines.join("\n"));
}

/**
 * A zero-Node command line valid in the platform's default shells (POSIX
 * `sh`/`bash`/`zsh`/`fish` via `printf`, Windows `cmd.exe`/PowerShell via
 * `powershell.exe` on `standaloneQualificationPath`). The needle only exists
 * in the command's OUTPUT because each platform interpolates or computes it at
 * runtime. Windows terminals submit with a carriage return, as a real keyboard
 * does.
 */
export { terminalTurnInput } from "./qualification-terminal.mjs";

/**
 * Upgrade the running-install prefix from the tarball just installed (V6 D.4),
 * re-run doctor plus one authenticated request against the upgraded install,
 * and SIGTERM the upgraded daemon asserting the lease is released.
 */
async function runUpgradePhase({ prefix, tarball, profile, port, httpBase, expectedComputerUse }) {
  const entry = join(prefix, "current", "lib", "server.cjs");
  const currentBefore = readlinkSync(join(prefix, "current"));

  // The upgrade CLI respawns the daemon detached with this process's
  // environment, so it rebinds the same loopback port and profile.
  const upgradeCmd = childCommand(entry, [
    "upgrade",
    "--from",
    tarball,
    "--prefix",
    prefix,
    "--json",
  ]);
  const upgradeStdout = execFileSync(upgradeCmd.command, upgradeCmd.args, {
    encoding: "utf8",
    env: serverEnv(profile, port),
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
  });
  const result = JSON.parse(upgradeStdout.trim().split("\n").at(-1));
  if (result.ok !== true || result.rolledBack !== false) {
    throw new Error(`upgrade failed: ${JSON.stringify(result)}`);
  }
  const currentAfter = readlinkSync(join(prefix, "current"));
  if (currentAfter === currentBefore) {
    throw new Error(`upgrade did not swap <prefix>/current: ${currentAfter}`);
  }
  configureStandaloneChildren(prefix);

  const doctorReport = assertDoctorOk(entry, profile, "upgraded-install");
  const { capabilities } = await pairAndAuthenticate(entry, profile, httpBase, doctorReport);
  assertOutOfCheckoutCapabilities(doctorReport, capabilities, expectedComputerUse);

  const pidPath = join(prefix, "poracode-server.pid");
  if (!existsSync(pidPath)) {
    throw new Error(
      "upgrade restart did not record the new daemon pid — the default restart is a no-op",
    );
  }
  const pid = Number(readFileSync(pidPath, "utf8").trim());
  if (!Number.isSafeInteger(pid) || pid <= 0)
    throw new Error(`invalid upgraded daemon pid: ${pid}`);
  requestServerStop({ entry, profile, pid });
  await waitForOwnerPhase(profile, "stopped", 20_000);
  return { ok: true, upgradedDaemonPid: pid, current: currentAfter };
}

/** An upgrader reads a rising list that ends at the newest schema, or refuses. */
export function assertReportedMigrations(migrations) {
  const versions = migrations?.registry?.map((entry) => entry.version) ?? [];
  const rising = versions.every((version, at) => at === 0 || version > versions[at - 1]);
  if (
    versions.length === 0 ||
    !rising ||
    versions.at(-1) !== migrations.latestSchemaVersion ||
    !migrations.registry.every((entry) =>
      ["rollback-compatible", "forward-only"].includes(entry.rollback),
    )
  )
    throw new Error("doctor --json reports no usable migrations, so earlier upgraders refuse it");
}

/**
 * Upgraders of earlier releases start `node lib/server.cjs` of a staged release
 * and admit it only as the exact file they staged. The Windows launcher of
 * those releases names the profile in front, which this start repeats.
 */
async function qualifyForEarlierUpgraders({ entry, profile, port, doctorReport }) {
  assertReportedMigrations(doctorReport.migrations);
  const { PORACODE_BASE_DIR: _named, ...env } = serverEnv(profile, port);
  const cmd = childCommand(entry, ["--base-dir", profile, "serve"]);
  const child = spawn(cmd.command, cmd.args, {
    env: { ...env, PORACODE_UPGRADE_STAGING: "1" },
    stdio: "ignore",
  });
  let failure;
  try {
    const status = childCommand(entry, ["status", "--details", "--json"]);
    const deadline = Date.now() + 60_000;
    let held;
    while (!held) {
      const run = spawnSync(status.command, status.args, {
        encoding: "utf8",
        env: serverEnv(profile, null),
      });
      held = run.status === 0 ? JSON.parse(run.stdout).status : undefined;
      if (!held && Date.now() > deadline) throw new Error(`no staged host: ${run.stderr}`);
      if (!held) await new Promise((done) => setTimeout(done, 200));
    }
    const wanted = sha256File(entry);
    if (held.admission !== "held" || held.build.entrypointSha256 !== wanted)
      throw new Error(
        `a staged release must hold admission as ${wanted}: ${held.admission}, ${held.build.entrypointSha256}`,
      );
  } catch (error) {
    failure = error;
  }
  try {
    await stopChild(child, { entry, profile });
    await waitForOwnerPhase(profile, "stopped", 20_000);
  } catch (error) {
    failure = combineQualificationFailures(failure, error);
  }
  if (failure) throw failure;
}

export async function qualifyServerInstall(options) {
  childNode = process.execPath;
  childNativeBinary = null;
  childPath = null;
  const prefix = options.prefix;
  const entry = join(prefix, "current", "lib", "server.cjs");
  const standalone = options.standalone === true ? configureStandaloneChildren(prefix) : null;
  if (!standalone && !existsSync(entry)) throw new Error(`installed server missing: ${entry}`);
  const artifactMetadata =
    options.tarball && options.artifactPath
      ? assertArtifactIntegrity({
          tarball: options.tarball,
          artifactPath: options.artifactPath,
          prefix,
        })
      : null;

  // Resolve to the long form: Windows runners hand out 8.3 temp paths
  // (RUNNER~1) that the host canonicalizes differently from the raw string.
  const profile = realpathSync.native(
    mkdtempSync(join(options.workRoot ?? tmpdir(), "poracode-qualify-profile-")),
  );
  // Project files are not legacy profile data. Keeping them in the profile
  // namespace would correctly trigger the host's offline-import admission gate.
  const project = realpathSync.native(
    mkdtempSync(join(options.workRoot ?? tmpdir(), "poracode-qualify-project-")),
  );
  gitInit(project);

  const doctorReport = assertDoctorOk(entry, profile, "pre-start");

  const port = await allocateLoopbackPort();
  const httpBase = `http://127.0.0.1:${port}`;
  const serveCmd = childCommand(entry);
  const child = spawn(serveCmd.command, serveCmd.args, {
    env: serverEnv(profile, port),
    stdio: ["ignore", "pipe", "pipe"],
  });
  const logs = [];
  let writerAdmission;
  child.stdout.on("data", (chunk) => logs.push(chunk.toString("utf8")));
  child.stderr.on("data", (chunk) => logs.push(chunk.toString("utf8")));
  let primaryError;
  let cleanupError;
  try {
    await waitForText(child.stdout, "listening at:", 60_000);
    const { token, protocolVersion, descriptor, capabilities } = await pairAndAuthenticate(
      entry,
      profile,
      httpBase,
      doctorReport,
    );
    assertOutOfCheckoutCapabilities(
      doctorReport,
      capabilities,
      options.expectedComputerUse ?? true,
    );

    // Qualify fail-closed writer admission before sending the valid mutation.
    // A rejected generation is never silently rewritten and retried by the client.
    const beforeRefusal = await jsonRequest(`${httpBase}/api/projects?reads=bounded-v1`, { token });
    const refused = await jsonRequest(`${httpBase}/api/projects/command`, {
      method: "POST",
      token,
      protocolVersion: protocolVersion - 1,
      body: { kind: "add-existing", path: project, name: "qualify" },
    });
    if (refused.status !== 409 || refused.body?.error?.code !== "protocol_version_mismatch") {
      throw new Error(
        `old writer was not refused: ${refused.status}: ${redactSecrets(JSON.stringify(refused.body))}`,
      );
    }

    const afterRefusal = await jsonRequest(`${httpBase}/api/projects?reads=bounded-v1`, { token });
    assertUnchangedProjectCatalog(beforeRefusal, afterRefusal);
    writerAdmission = { protocolVersion, refusedStatus: refused.status, noEffect: true };

    const add = await jsonRequest(`${httpBase}/api/projects/command`, {
      method: "POST",
      token,
      protocolVersion,
      body: { kind: "add-existing", path: project, name: "qualify" },
    });
    if (add.status !== 200 && add.status !== 201) {
      throw new Error(`add-existing ${add.status}: ${JSON.stringify(add.body)}`);
    }

    const shellId = "qualify-shell";
    const start = await jsonRequest(`${httpBase}/api/terminal/start`, {
      method: "POST",
      token,
      protocolVersion,
      body: {
        shellId,
        projectLocation: {
          kind: process.platform === "win32" ? "windows" : "posix",
          path: project,
        },
        initialSize: { cols: 80, rows: 24 },
      },
    });
    if (start.status !== 200) {
      throw new Error(`terminal/start ${start.status}: ${JSON.stringify(start.body)}`);
    }
    const ticket = await jsonRequest(`${httpBase}/api/auth/websocket-ticket`, {
      method: "POST",
      token,
      protocolVersion,
    });
    if (ticket.status !== 200 || typeof ticket.body?.ticket !== "string") {
      throw new Error(`websocket-ticket ${ticket.status}: ${JSON.stringify(ticket.body)}`);
    }
    await runOneThreadTurn({
      httpBase,
      token,
      protocolVersion,
      shellId,
      ticket: ticket.body.ticket,
      descriptor,
    });
  } catch (error) {
    primaryError = error;
  } finally {
    try {
      await stopChild(child, { entry, profile });
    } catch (error) {
      cleanupError = error;
    }
  }
  const failure = combineQualificationFailures(primaryError, cleanupError);
  if (failure) throw failure;

  // Throws with the observed record when the lease is not cleanly released.
  await waitForOwnerPhase(profile, "stopped", 20_000);

  // The program upgrades the archives it is installed from. The plain tarball
  // needs npm, so a new one is installed over it instead.
  if (!standalone) await qualifyForEarlierUpgraders({ entry, profile, port, doctorReport });
  let upgrade;
  if (options.tarball && standalone) {
    upgrade = await runUpgradePhase({
      prefix,
      tarball: resolve(options.tarball),
      profile,
      port,
      httpBase,
      expectedComputerUse: options.expectedComputerUse ?? true,
    });
  }

  return {
    profile,
    prefix,
    doctor: doctorReport,
    ownerPhase: "stopped",
    writerAdmission,
    upgrade,
    artifactVersion: artifactMetadata?.version ?? standalone?.marker.version ?? null,
    webClient: artifactMetadata?.webClient ?? null,
    standalone: standalone
      ? {
          target: standalone.marker.target,
          ...(childNativeBinary
            ? { executable: childNativeBinary, kind: "native" }
            : { node: childNode, kind: "node" }),
          path: childPath,
        }
      : null,
  };
}

async function main() {
  const argv = process.argv.slice(2);
  let tarball = argv.find((_, i) => argv[i - 1] === "--tarball");
  let prefix = argv.find((_, i) => argv[i - 1] === "--prefix");
  let artifactPath = argv.find((_, i) => argv[i - 1] === "--artifact");
  const standalone = argv.includes("--standalone");
  if (!tarball) {
    throw new Error(
      "Usage: server-install-qualification.mjs --tarball <file> [--prefix <dir>] " +
        "[--artifact <server-artifact.json>] [--standalone]",
    );
  }
  tarball = resolve(tarball);
  const workRoot = mkdtempSync(join(tmpdir(), "poracode-qualify-"));
  prefix = prefix ? resolve(prefix) : join(workRoot, "prefix");
  const hasEntry = existsSync(join(prefix, "current", "lib", "server.cjs"));
  const hasMarker = existsSync(join(prefix, "current", "standalone.json"));
  if (!(standalone ? hasMarker : hasEntry)) {
    installServerPrefix({ tarball, prefix });
  }
  const result = await qualifyServerInstall({
    prefix,
    workRoot,
    tarball,
    expectedComputerUse: readExpectedComputerUse(),
    ...(artifactPath ? { artifactPath: resolve(artifactPath) } : {}),
    ...(standalone ? { standalone: true } : {}),
  });
  process.stdout.write(
    `${JSON.stringify({
      ok: true,
      ownerPhase: result.ownerPhase,
      writerAdmission: result.writerAdmission,
      upgrade: result.upgrade?.ok === true,
      artifactVersion: result.artifactVersion,
      webClientPresent: result.webClient?.present === true,
      standalone: result.standalone,
    })}\n`,
  );
}

function readExpectedComputerUse() {
  const configured = process.env.PORACODE_EXPECT_COMPUTER_USE;
  if (configured === undefined || configured === "true") return true;
  if (configured === "false") return false;
  throw new Error("PORACODE_EXPECT_COMPUTER_USE must be true or false when set");
}

const invokedDirectly =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main().catch((error) => {
    process.stderr.write(`${formatQualificationError(error)}\n`);
    process.exit(1);
  });
}

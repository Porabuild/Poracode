import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, assert, describe, expect, it } from "vitest";
import { tryResolveHostdBinary } from "./native/hostdBinary";
import { PORACODE_REMOTE_PROTOCOL_VERSION } from "./remote/protocol";
import { SSH_FIXTURE_SERVER_SOURCE } from "./sshBootstrapFixtureServer.testFixtures";
import {
  createSshFixtureLifecycle,
  FIXTURE_CLOSED_REGISTRATION_DIR,
  FIXTURE_REGISTRATION_DIR,
  waitForFixtureExit as waitForExit,
} from "./sshFixtureLifecycle.testFixtures";
import { parsePairingCredential } from "./ssh";
import {
  INSTALL_REMOTE_RUNTIME_SCRIPT,
  LAUNCH_REMOTE_SERVER_SCRIPT,
  PAIR_REMOTE_SERVER_SCRIPT,
  PROBE_REMOTE_RUNTIME_SCRIPT,
  RELEASE_REMOTE_RUNTIME_SCRIPT,
} from "./sshRemoteScripts";
import { REMOTE_OWNER_SHELL_LIBRARY } from "./sshRemoteShell";
import {
  parseRemoteLaunchOutcome,
  SshBootstrapRefusedError,
  waitForRemoteEndpoint,
  type RemoteBootstrapResult,
} from "./sshBootstrap";

const CONNECTION_ID = "1a2f655a-e274-4213-9a2b-029f29062fd7";
const OLD_HASH = "b".repeat(64);
const NEW_HASH = "a".repeat(64);
const GENERATION = "3f6a1f0e-6f4e-4a3e-8b2f-4d1e0b7a9c11";

const fixtureServerSource = SSH_FIXTURE_SERVER_SOURCE;

const lifecycle = createSshFixtureLifecycle();
const IPC_MESSAGE_TIMEOUT_MS = 2_000;

afterEach(() => lifecycle.cleanupFixtures());

// Bounded IPC waiter for test-owned children: resolves on the next 'message',
// rejects promptly on 'exit' or 'error', and always detaches its listeners
// and clears its timer, so a silent child can never stall a test past the
// requested bound.
// A child that already exited rejects immediately.
function nextChildMessage(
  child: ChildProcess,
  timeoutMs = IPC_MESSAGE_TIMEOUT_MS,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      reject(new Error(`fixture child pid=${child.pid} already exited`));
      return;
    }
    const timer = setTimeout(onTimeout, timeoutMs);
    const onMessage = (message: unknown) => finish(() => resolve(message));
    const onExit = (code: number | null, signal: NodeJS.Signals | null) =>
      finish(() =>
        reject(
          new Error(
            `fixture child pid=${child.pid} exited (${code ?? signal ?? "unknown"}) before its IPC reply`,
          ),
        ),
      );
    const onError = (error: Error) => finish(() => reject(error));
    function onTimeout() {
      finish(() =>
        reject(
          new Error(`fixture child pid=${child.pid} sent no IPC message within ${timeoutMs}ms`),
        ),
      );
    }
    function finish(settle: () => void) {
      clearTimeout(timer);
      child.off("message", onMessage);
      child.off("exit", onExit);
      child.off("error", onError);
      settle();
    }
    child.on("message", onMessage);
    child.on("exit", onExit);
    child.on("error", onError);
  });
}

function createHome(): string {
  const home = mkdtempSync(join(tmpdir(), "poracode-ssh-owner-test-"));
  lifecycle.registerHome(home);
  mkdirSync(join(home, ".local", "bin"), { recursive: true });
  mkdirSync(join(home, FIXTURE_REGISTRATION_DIR), { recursive: true });
  symlinkSync(process.execPath, join(home, ".local", "bin", "node"));
  writeFileSync(join(home, "fixture-alive"), "alive\n");
  return home;
}

function homeEnv(home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: home,
    PATH: `${join(home, ".local", "bin")}:${process.env.PATH ?? ""}`,
    ...extra,
  };
}

function stateDir(home: string): string {
  return join(home, ".poracode", "ssh", "hosts", CONNECTION_ID);
}

function writeRuntime(home: string, hash: string, version = "1.2.3"): string {
  const dir = join(home, ".poracode", "ssh", "runtime", hash);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "server.cjs"), fixtureServerSource);
  writeFileSync(join(dir, "sidecarEntry.cjs"), "// fixture sidecar\n");
  writeFileSync(join(dir, "package.json"), `${JSON.stringify({ name: "fixture", version })}\n`);
  writeFileSync(join(dir, ".ready"), hash);
  return dir;
}

interface FixturePaths {
  readonly statusFile: string;
  readonly logFile: string;
  readonly leasePath: string;
}

function fixturePaths(home: string): FixturePaths {
  return {
    statusFile: join(home, "fixture-status.json"),
    logFile: join(home, "fixture.log"),
    leasePath: join(home, "fixture-lease"),
  };
}

function fixtureEnv(home: string, paths: FixturePaths, extra: Record<string, string> = {}) {
  return homeEnv(home, {
    PORACODE_FIXTURE_STATUS_FILE: paths.statusFile,
    PORACODE_FIXTURE_LOG: paths.logFile,
    PORACODE_FIXTURE_LEASE_PATH: paths.leasePath,
    PORACODE_FIXTURE_GENERATION: GENERATION,
    PORACODE_FIXTURE_LIFETIME_GUARD: join(home, "fixture-alive"),
    PORACODE_FIXTURE_REGISTRATION_DIR: join(home, FIXTURE_REGISTRATION_DIR),
    ...extra,
  });
}

async function waitForFixtureOwnerPort(child: ChildProcess): Promise<number> {
  const port = await nextChildMessage(child, 10_000);
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`Fixture child pid=${child.pid} reported an invalid listener port.`);
  }
  return port;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runShell(
  script: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve) => {
    const child = spawn("sh", ["-s", "--", ...args], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", () => resolve({ stdout, stderr, code: -1 }));
    child.once("close", (code) => resolve({ stdout, stderr, code }));
    child.stdin.end(script);
  });
}

async function processToken(pid: number): Promise<string> {
  const result = await runShell(
    `${REMOTE_OWNER_SHELL_LIBRARY}\nporacode_process_token "$1"\n`,
    [String(pid)],
    homeEnv(osHome()),
  );
  return result.stdout.trim();
}

function osHome(): string {
  return process.env.HOME ?? tmpdir();
}

function spawnFixtureOwner(
  home: string,
  runtimeDir: string,
  env: Record<string, string> = {},
): ChildProcess {
  const paths = fixturePaths(home);
  const child = spawn(process.execPath, [join(runtimeDir, "server.cjs")], {
    env: fixtureEnv(home, paths, {
      PORACODE_REMOTE_ACCESS_PORT: "0",
      PORACODE_BASE_DIR: join(stateDir(home), "data"),
      ...env,
    }),
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  return lifecycle.trackFixtureChild(child);
}

function spawnUnrelatedChild(): ChildProcess {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: ["ignore", "ignore", "ignore"],
  });
  return lifecycle.trackFixtureChild(child);
}

async function spawnTitledChild(title: string): Promise<ChildProcess> {
  const child = spawn(
    process.execPath,
    [
      "-e",
      'process.title = process.argv[1]; setInterval(() => {}, 1000); process.send("ready");',
      title,
    ],
    { stdio: ["ignore", "ignore", "ignore", "ipc"] },
  );
  lifecycle.trackFixtureChild(child);
  expect(await nextChildMessage(child)).toBe("ready");
  return child;
}

function writeIdentity(home: string, fields: Partial<Record<string, string>>): void {
  const target = join(stateDir(home), "owner-identity");
  mkdirSync(dirname(target), { recursive: true });
  const values: Record<string, string> = {
    version: "1",
    pid: "",
    token: "",
    generation: "",
    profile: join(stateDir(home), "data"),
    root: `${join(stateDir(home), "data")}.host-v1`,
    runtime: OLD_HASH,
    port: "",
    ...fields,
  };
  writeFileSync(
    target,
    `${Object.entries(values)
      .map(([key, value]) => `${key}=${value}`)
      .join("\n")}\n`,
  );
}

function readIdentity(home: string): Record<string, string> {
  const map: Record<string, string> = {};
  for (const line of readFileSync(join(stateDir(home), "owner-identity"), "utf8").split("\n")) {
    const separator = line.indexOf("=");
    if (separator > 0) map[line.slice(0, separator)] = line.slice(separator + 1);
  }
  return map;
}

function writeRawIdentity(home: string, content: string): string {
  const target = join(stateDir(home), "owner-identity");
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
  return target;
}

async function runLibrary(
  snippet: string,
  args: readonly string[] = [],
  env: NodeJS.ProcessEnv = homeEnv(osHome()),
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return runShell(`${REMOTE_OWNER_SHELL_LIBRARY}\n${snippet}\n`, args, env);
}

function readHolder(lock: string): Record<string, string> {
  const map: Record<string, string> = {};
  for (const line of readFileSync(join(lock, "holder"), "utf8").split("\n")) {
    const separator = line.indexOf("=");
    if (separator > 0) map[line.slice(0, separator)] = line.slice(separator + 1);
  }
  return map;
}

function writeLockHolder(home: string, name: string, pid: number | string, token: string): string {
  const lock = lockPath(home, name);
  mkdirSync(lock, { recursive: true });
  writeFileSync(join(lock, "holder"), `pid=${pid}\ntoken=${token}\n`);
  return lock;
}

async function spawnDeadProcess(): Promise<{ pid: number; token: string }> {
  const child = spawnUnrelatedChild();
  const token = await processToken(child.pid!);
  child.kill("SIGKILL");
  await waitForExit(child);
  return { pid: child.pid!, token };
}

/** A live process that holds `lock` (published with its own pid/token). */
function startLockHolder(home: string, name: string): { child: ChildProcess; lock: string } {
  const lock = lockPath(home, name);
  mkdirSync(dirname(lock), { recursive: true });
  const child = spawn("sh", ["-s", "--", lock, "10000"], {
    env: homeEnv(home),
    stdio: ["pipe", "pipe", "pipe"],
  });
  lifecycle.trackFixtureChild(child);
  child.stdin!.end(
    `${REMOTE_OWNER_SHELL_LIBRARY}
TOKEN="$(poracode_process_token $$ 2>/dev/null || true)"
poracode_lock_acquire "$1" "$2" "$TOKEN"
printf 'acquired\n'
exec sleep 60
`,
  );
  return { child, lock };
}

async function waitForHolder(lock: string, timeoutMs = 10_000): Promise<Record<string, string>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const holder = readHolder(lock);
      if (holder.pid && holder.token) return holder;
    } catch {
      // Not published yet.
    }
    if (Date.now() > deadline) throw new Error(`Lock ${lock} never published a holder.`);
    await delay(50);
  }
}

function readLog(home: string): string[] {
  const path = fixturePaths(home).logFile;
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

function launchArgs(hash: string, mode = "connect", lockWaitMs = 5_000): string[] {
  return [mode, CONNECTION_ID, hash, String(lockWaitMs)];
}

async function runLaunch(
  home: string,
  args: readonly string[],
  env: Record<string, string> = {},
): Promise<{ result?: RemoteBootstrapResult; error?: unknown; stdout: string; stderr: string }> {
  const paths = fixturePaths(home);
  const shell = await runShell(LAUNCH_REMOTE_SERVER_SCRIPT, args, fixtureEnv(home, paths, env));
  try {
    return {
      result: parseRemoteLaunchOutcome(shell.stdout),
      stdout: shell.stdout,
      stderr: shell.stderr,
    };
  } catch (error) {
    return { error, stdout: shell.stdout, stderr: shell.stderr };
  }
}

function writeFixtureArchive(home: string, name: string): void {
  const stage = join(home, `archive-${name}`);
  mkdirSync(stage, { recursive: true });
  writeFileSync(join(stage, "server.cjs"), "fixture runtime server\n");
  writeFileSync(join(stage, "sidecarEntry.cjs"), "fixture sidecar\n");
  writeFileSync(join(stage, "package.json"), '{"name":"fixture","version":"1.0.0"}\n');
  const uploads = join(home, ".poracode", "ssh", "uploads");
  mkdirSync(uploads, { recursive: true });
  execFileSync("tar", ["-czf", join(uploads, name), "-C", stage, "."]);
}

// Bounded release poll for hold-mode installs: exits as soon as
// $HOME/npm-hold disappears and self-terminates after 5s even if the test
// never removes it, so a failed unlink cannot leave a spinner behind.
const NPM_HOLD_POLL_SCRIPT = [
  'const fs = require("fs");',
  'const path = require("path");',
  'const hold = path.join(process.env.HOME, "npm-hold");',
  "const deadline = Date.now() + 5000;",
  "(function poll() {",
  "  if (!fs.existsSync(hold) || Date.now() >= deadline) process.exit(0);",
  "  setTimeout(poll, 20);",
  "})();",
].join("\n");

function writeFakeNpm(
  home: string,
  options: { exitCode?: number; holdUntilReleased?: boolean } = {},
): void {
  const target = join(home, ".local", "bin", "npm");
  const body = options.holdUntilReleased
    ? `exec node -e '${NPM_HOLD_POLL_SCRIPT}'\n`
    : `exit ${options.exitCode ?? 0}\n`;
  writeFileSync(target, `#!/bin/sh\nprintf '%s\\n' npm >>"$HOME/npm-calls.log"\n${body}`);
  chmodSync(target, 0o755);
}

function installArgs(hash: string, archiveName: string, lockWaitMs = 5_000): string[] {
  return [hash, archiveName, String(lockWaitMs)];
}

function runtimeReadyPath(home: string, hash: string): string {
  return join(home, ".poracode", "ssh", "runtime", hash, ".ready");
}

function lockPath(home: string, name: string): string {
  return join(home, ".poracode", "ssh", "locks", name);
}

describe("SSH launch outcome protocol", () => {
  it("rejects an unknown launch protocol version instead of guessing", () => {
    expect(() =>
      parseRemoteLaunchOutcome(
        '{"poracodeLaunchProtocol":99,"outcome":"ready","remotePort":1,"ownerRuntimeHash":"a"}\n',
      ),
    ).toThrow("Poracode Helper returned an invalid response");
  });

  it("parses a refusal into a typed error", () => {
    expect(() =>
      parseRemoteLaunchOutcome(
        `{"poracodeLaunchProtocol":1,"outcome":"refused","code":"owner-incompatible","ownerAppVersion":"0.0.1","ownerProtocolVersion":99}\n`,
      ),
    ).toThrow(SshBootstrapRefusedError);
  });
});

describe.runIf(process.platform !== "win32")("SSH harness cleanup safety", () => {
  it("never signals a live process named by an identity record during full fixture cleanup", async () => {
    const home = createHome();
    const victim = spawn(
      process.execPath,
      [
        "-e",
        'process.on("message", (message) => { if (message === "ping") process.send("pong"); }); process.send("ready");',
      ],
      { stdio: ["ignore", "ignore", "ignore", "ipc"] },
    );
    // Deliberately NOT added to the lifecycle's tracked children: cleanup
    // must work without knowing this handle, so only signalling from file
    // contents could hurt it. Its close listener is still registered so the
    // finally block can join it through its own handle — and the try starts
    // immediately so any failure still terminates it.
    lifecycle.watchChildClose(victim);
    try {
      expect(await nextChildMessage(victim)).toBe("ready");

      // Even a current-version record naming a real live pid is never kill
      // authority: cleanup must leave the process answering IPC.
      writeIdentity(home, { pid: String(victim.pid) });

      await lifecycle.cleanupFixtures();
      expect(existsSync(home)).toBe(false);

      const pong = nextChildMessage(victim);
      victim.send("ping");
      expect(await pong).toBe("pong");
      expect(victim.exitCode).toBeNull();
      expect(victim.signalCode).toBeNull();
    } finally {
      await lifecycle.stopFixtureChild(victim);
    }
  }, 15_000);

  it("rejects promptly and still joins the victim when it exits without an IPC reply", async () => {
    // The child exits on its own; the bounded waiter must reject on 'exit'
    // rather than stall, and the finally join observes the same handle.
    const victim = spawn(process.execPath, ["-e", "process.exit(0)"], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    lifecycle.watchChildClose(victim);
    let failure: unknown;
    try {
      await nextChildMessage(victim);
    } catch (error) {
      failure = error;
    } finally {
      await lifecycle.stopFixtureChild(victim);
    }
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(/exited/);
    expect(victim.exitCode).toBe(0);
    expect(victim.signalCode).toBeNull();
  }, 15_000);

  it("fails and retains a home whose owner registry is missing entirely", async () => {
    const home = createHome();
    rmSync(join(home, FIXTURE_REGISTRATION_DIR), { recursive: true });
    rmSync(join(home, FIXTURE_CLOSED_REGISTRATION_DIR), { recursive: true, force: true });

    await expect(lifecycle.cleanupFixtures()).rejects.toThrow(/registry missing/);

    // Retained for retry: restoring the gate lets the next cleanup finish.
    expect(existsSync(home)).toBe(true);
    mkdirSync(join(home, FIXTURE_REGISTRATION_DIR), { recursive: true });
    await lifecycle.cleanupFixtures();
    expect(existsSync(home)).toBe(false);
  }, 15_000);

  it("closes every guard and gate even when a tracked child cannot be proven closed", async () => {
    const homeA = createHome();
    const homeB = createHome();
    // An in-memory fake ChildProcess: kill is a recorder, and 'close' stays
    // under test control so the unproven-exit path is deterministic — no real
    // subprocess, no guessed pid, no fake timers.
    const kills: Array<string | undefined> = [];
    const fake = Object.assign(new EventEmitter(), {
      pid: 0,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill(signal?: string) {
        kills.push(signal);
        return true;
      },
    });
    lifecycle.trackFixtureChild(fake as unknown as ChildProcess);

    try {
      // A small real deadline makes the uncloseable child fail fast; the
      // default remains the shared 10s bound for real fixtures.
      await expect(lifecycle.cleanupFixtures(50)).rejects.toThrow(/did not close/);
      expect(kills).toEqual(["SIGKILL"]);

      // Phase one still ran for every home before the child wait failed.
      for (const home of [homeA, homeB]) {
        expect(existsSync(join(home, "fixture-alive"))).toBe(false);
        expect(existsSync(join(home, FIXTURE_REGISTRATION_DIR))).toBe(false);
        expect(existsSync(join(home, FIXTURE_CLOSED_REGISTRATION_DIR))).toBe(true);
        // Uncertain children mean the homes are retained, not deleted.
        expect(existsSync(home)).toBe(true);
      }
    } finally {
      // Emit close under test control, then rerun the same cleanup path so
      // the retained homes are deleted and nothing leaks into later tests.
      fake.exitCode = 0;
      fake.emit("close", 0, null);
      await lifecycle.cleanupFixtures();
      expect(existsSync(homeA)).toBe(false);
      expect(existsSync(homeB)).toBe(false);
    }
  }, 15_000);

  it("joins an IPC victim through its own handle when the test fails before cleanup", async () => {
    const home = createHome();
    const victim = spawn(
      process.execPath,
      [
        "-e",
        'process.on("message", (message) => { if (message === "ping") process.send("pong"); }); process.send("ready");',
      ],
      { stdio: ["ignore", "ignore", "ignore", "ipc"] },
    );
    lifecycle.watchChildClose(victim);
    let failure: unknown;
    try {
      expect(await nextChildMessage(victim)).toBe("ready");
      writeIdentity(home, { pid: String(victim.pid) });
      throw new Error("simulated failure before fixture cleanup");
    } catch (error) {
      failure = error;
    } finally {
      // Only the victim's own tracked handle terminates and joins it.
      await lifecycle.stopFixtureChild(victim);
    }
    expect((failure as Error).message).toBe("simulated failure before fixture cleanup");
    expect(victim.exitCode !== null || victim.signalCode !== null).toBe(true);
  }, 15_000);

  it("refuses to run a fixture owner that registers after the gate closed", async () => {
    const home = createHome();
    const runtime = writeRuntime(home, NEW_HASH);
    lifecycle.closeRegistrationGate(home);

    const owner = spawnFixtureOwner(home, runtime);
    await waitForExit(owner, 10_000);

    // The fixture exits by itself instead of running unregistered; nothing
    // signalled it.
    expect(owner.exitCode).toBe(0);
    expect(owner.signalCode).toBeNull();
  }, 15_000);

  it("exits a registered fixture owner when its registration marker disappears", async () => {
    const home = createHome();
    const runtime = writeRuntime(home, NEW_HASH);
    const owner = spawnFixtureOwner(home, runtime);

    const registrationDir = join(home, FIXTURE_REGISTRATION_DIR);
    const deadline = Date.now() + 10_000;
    while (readdirSync(registrationDir).length === 0) {
      if (Date.now() > deadline) throw new Error("fixture owner never registered");
      await delay(50);
    }

    // Only the gate closes here — the lifetime guard stays — so the exit can
    // only come from the missing registration marker.
    lifecycle.closeRegistrationGate(home);
    await waitForExit(owner, 10_000);

    expect(owner.exitCode).toBe(0);
    expect(owner.signalCode).toBeNull();
  }, 15_000);

  it("resolves waitForExit for a child terminated by signal and already exited", async () => {
    const child = spawnUnrelatedChild();
    child.kill("SIGKILL");
    await waitForExit(child, 10_000);
    expect(child.signalCode).toBe("SIGKILL");
    expect(child.exitCode).toBeNull();
    // A second wait on the dead handle resolves immediately.
    await waitForExit(child, 50);
  }, 15_000);

  it("rejects waitForExit on timeout for a child that never exits", async () => {
    const child = spawnUnrelatedChild();
    await expect(waitForExit(child, 50)).rejects.toThrow(/did not exit/);
    // Rejection is a timeout, not an exit: the child is still running and is
    // joined later through its tracked handle.
    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBeNull();
  }, 15_000);
});

// Remote-host integration fixtures require native POSIX shells and process identities.
describe.runIf(process.platform !== "win32")("SSH ownership-safe launch", () => {
  it.each(["0.1.0", "99.0.0"])(
    "reuses an authenticated owner running runtime hash %s without signalling it",
    async (appVersion) => {
      const home = createHome();
      const oldRuntime = writeRuntime(home, OLD_HASH, appVersion);
      writeRuntime(home, NEW_HASH, "1.0.0");
      const owner = spawnFixtureOwner(home, oldRuntime, {
        PORACODE_FIXTURE_APP_VERSION: appVersion,
        PORACODE_FIXTURE_PROTOCOL: String(PORACODE_REMOTE_PROTOCOL_VERSION),
      });
      const port = await waitForFixtureOwnerPort(owner);
      const token = await processToken(owner.pid!);
      expect(token).not.toBe("");
      writeIdentity(home, {
        pid: String(owner.pid),
        token,
        generation: GENERATION,
        runtime: OLD_HASH,
        port: String(port),
      });

      const { result } = await runLaunch(home, launchArgs(NEW_HASH), {
        PORACODE_FIXTURE_PROTOCOL: String(PORACODE_REMOTE_PROTOCOL_VERSION),
      });

      expect(result).toMatchObject({
        remotePort: port,
        reusedOwner: true,
        ownerRuntimeHash: OLD_HASH,
        ownerAppVersion: appVersion,
      });
      expect(owner.exitCode).toBeNull();
      const identity = readIdentity(home);
      expect(identity).toMatchObject({
        pid: String(owner.pid),
        runtime: OLD_HASH,
        generation: GENERATION,
      });
      expect(readLog(home).filter((line) => line.startsWith("stopping"))).toEqual([]);
    },
    30_000,
  );

  it("refuses a newer incompatible owner without signalling it", async () => {
    const home = createHome();
    const oldRuntime = writeRuntime(home, OLD_HASH);
    writeRuntime(home, NEW_HASH);
    const owner = spawnFixtureOwner(home, oldRuntime, {
      PORACODE_FIXTURE_PROTOCOL: "999",
    });
    const port = await waitForFixtureOwnerPort(owner);
    const token = await processToken(owner.pid!);
    writeIdentity(home, {
      pid: String(owner.pid),
      token,
      generation: GENERATION,
      runtime: OLD_HASH,
      port: String(port),
    });

    const { error } = await runLaunch(home, launchArgs(NEW_HASH), {
      PORACODE_FIXTURE_PROTOCOL: "999",
    });

    expect(error).toBeInstanceOf(SshBootstrapRefusedError);
    expect((error as SshBootstrapRefusedError).code).toBe("owner-incompatible");
    expect(owner.exitCode).toBeNull();
    expect(readLog(home).filter((line) => line.startsWith("starting"))).toEqual([]);
  }, 30_000);

  it("refuses when a live process cannot be authenticated as the owner", async () => {
    const home = createHome();
    writeRuntime(home, OLD_HASH);
    writeRuntime(home, NEW_HASH);
    const unrelated = spawnUnrelatedChild();
    const token = await processToken(unrelated.pid!);
    writeIdentity(home, {
      pid: String(unrelated.pid),
      token,
      generation: GENERATION,
      runtime: OLD_HASH,
    });

    const { error } = await runLaunch(home, launchArgs(NEW_HASH), {
      PORACODE_FIXTURE_STATUS_EXIT: "1",
    });

    expect(error).toBeInstanceOf(SshBootstrapRefusedError);
    expect((error as SshBootstrapRefusedError).code).toBe("owner-unverified");
    expect(unrelated.exitCode).toBeNull();
    expect(readLog(home)).toEqual([]);
  }, 30_000);

  it("does not signal a stale PID pointing at an owned unrelated child", async () => {
    const home = createHome();
    writeRuntime(home, OLD_HASH);
    writeRuntime(home, NEW_HASH);
    const unrelated = spawnUnrelatedChild();
    writeIdentity(home, {
      pid: String(unrelated.pid),
      token: "boot:stale-start-token",
      generation: GENERATION,
      runtime: OLD_HASH,
    });

    const { result } = await runLaunch(home, launchArgs(NEW_HASH), {
      PORACODE_FIXTURE_STATUS_EXIT: "1",
      PORACODE_FIXTURE_STATUS_SCOPE_HASH: OLD_HASH,
      PORACODE_FIXTURE_PROTOCOL: String(PORACODE_REMOTE_PROTOCOL_VERSION),
    });

    expect(result).toMatchObject({ reusedOwner: false, ownerRuntimeHash: NEW_HASH });
    // The unrelated child was never signalled, and a fresh owner now runs.
    expect(unrelated.exitCode).toBeNull();
    expect(readLog(home).filter((line) => line.startsWith("started"))).toHaveLength(1);
  }, 30_000);

  it("preserves a future identity version and refuses instead of adopting or overwriting it", async () => {
    const home = createHome();
    writeRuntime(home, OLD_HASH);
    writeRuntime(home, NEW_HASH);
    const unrelated = spawnUnrelatedChild();
    const token = await processToken(unrelated.pid!);
    const content = `version=99\npid=${unrelated.pid}\ntoken=${token}\ngeneration=${GENERATION}\nruntime=${OLD_HASH}\nport=47001\nfutureField=keep-me\n`;
    const identityPath = writeRawIdentity(home, content);

    const { error } = await runLaunch(home, [...launchArgs(NEW_HASH, "upgrade", 2_000), "1000"], {
      PORACODE_FIXTURE_STATUS_EXIT: "1",
    });

    // A record from a version this client cannot parse is never adopted,
    // signalled, replaced, or overwritten; the owner state is preserved.
    expect(error).toBeInstanceOf(SshBootstrapRefusedError);
    expect((error as SshBootstrapRefusedError).code).toBe("owner-unverified");
    expect(unrelated.exitCode).toBeNull();
    expect(readFileSync(identityPath, "utf8")).toBe(content);
    expect(readLog(home)).toEqual([]);
  }, 30_000);

  it("preserves a corrupt identity record and refuses instead of overwriting it", async () => {
    const home = createHome();
    writeRuntime(home, OLD_HASH);
    writeRuntime(home, NEW_HASH);
    const unrelated = spawnUnrelatedChild();
    const token = await processToken(unrelated.pid!);
    const content = `pid=${unrelated.pid}\ntoken=${token}\ngeneration=${GENERATION}\n`;
    const identityPath = writeRawIdentity(home, content);

    const { error } = await runLaunch(home, launchArgs(NEW_HASH), {
      PORACODE_FIXTURE_STATUS_EXIT: "1",
    });

    expect(error).toBeInstanceOf(SshBootstrapRefusedError);
    expect((error as SshBootstrapRefusedError).code).toBe("owner-unverified");
    expect(unrelated.exitCode).toBeNull();
    expect(readFileSync(identityPath, "utf8")).toBe(content);
    expect(readLog(home)).toEqual([]);
  }, 30_000);

  it("reuses an authenticated owner while preserving an unknown identity record", async () => {
    const home = createHome();
    const oldRuntime = writeRuntime(home, OLD_HASH, "1.0.0");
    writeRuntime(home, NEW_HASH, "2.0.0");
    const owner = spawnFixtureOwner(home, oldRuntime, {
      PORACODE_FIXTURE_APP_VERSION: "1.0.0",
      PORACODE_FIXTURE_PROTOCOL: String(PORACODE_REMOTE_PROTOCOL_VERSION),
    });
    const port = await waitForFixtureOwnerPort(owner);
    const token = await processToken(owner.pid!);
    const content = `version=7\npid=${owner.pid}\ntoken=${token}\ngeneration=${GENERATION}\nruntime=${OLD_HASH}\nport=${port}\nfutureField=keep-me\n`;
    const identityPath = writeRawIdentity(home, content);

    const { result } = await runLaunch(home, launchArgs(NEW_HASH), {
      PORACODE_FIXTURE_PROTOCOL: String(PORACODE_REMOTE_PROTOCOL_VERSION),
    });

    // Reuse needs no identity record: the authenticated describe is the
    // authority, so an unknown record neither blocks reuse nor gets rewritten.
    expect(result).toMatchObject({ remotePort: port, reusedOwner: true });
    expect(owner.exitCode).toBeNull();
    expect(readFileSync(identityPath, "utf8")).toBe(content);
    expect(readLog(home).filter((line) => line.startsWith("stopping"))).toEqual([]);
  }, 30_000);

  it("never overwrites an unknown identity record from the writer itself", async () => {
    const home = createHome();
    const content = `version=4\npid=0\ntoken=t\ngeneration=${GENERATION}\n`;
    const identityPath = writeRawIdentity(home, content);

    const result = await runLibrary(
      `PC_ID_PID=12345
PC_ID_TOKEN=tok
PC_ID_GENERATION=g
PC_ID_PROFILE=p
PC_ID_ROOT=r
PC_ID_RUNTIME=${OLD_HASH}
PC_ID_PORT=1
poracode_identity_write "$1"`,
      [identityPath],
    );

    expect(result.code).not.toBe(0);
    expect(readFileSync(identityPath, "utf8")).toBe(content);
  }, 15_000);

  it("repairs a partial current-version identity when a new owner starts", async () => {
    const home = createHome();
    writeRuntime(home, OLD_HASH);
    writeRuntime(home, NEW_HASH);
    writeIdentity(home, { pid: "", token: "", generation: "", runtime: "" });

    // No status file exists yet, so the first authenticated query fails; the
    // fresh owner publishes one and the identity record is repaired.
    const { result } = await runLaunch(home, launchArgs(NEW_HASH), {
      PORACODE_FIXTURE_PROTOCOL: String(PORACODE_REMOTE_PROTOCOL_VERSION),
    });

    expect(result).toMatchObject({ reusedOwner: false, ownerRuntimeHash: NEW_HASH });
    const identity = readIdentity(home);
    expect(identity.version).toBe("1");
    expect(identity.pid).not.toBe("");
    expect(identity.generation).toBe(GENERATION);
  }, 30_000);

  it("refuses a recorded live holder whose start token is unknown", async () => {
    const home = createHome();
    writeRuntime(home, OLD_HASH);
    writeRuntime(home, NEW_HASH);
    const unrelated = spawnUnrelatedChild();
    writeIdentity(home, {
      pid: String(unrelated.pid),
      token: "",
      generation: GENERATION,
      runtime: OLD_HASH,
    });

    const { error } = await runLaunch(home, launchArgs(NEW_HASH), {
      PORACODE_FIXTURE_STATUS_EXIT: "1",
    });

    expect(error).toBeInstanceOf(SshBootstrapRefusedError);
    expect((error as SshBootstrapRefusedError).code).toBe("owner-unverified");
    expect(unrelated.exitCode).toBeNull();
    expect(readLog(home)).toEqual([]);
  }, 30_000);

  it("removes legacy pid/port/runtime files instead of using them as kill authority", async () => {
    const home = createHome();
    writeRuntime(home, NEW_HASH);
    const unrelated = spawnUnrelatedChild();
    const state = stateDir(home);
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, "pid"), `${unrelated.pid}\n`);
    writeFileSync(join(state, "port"), "49152\n");
    writeFileSync(join(state, "runtime"), `${OLD_HASH}\n`);

    const outcome = await runLaunch(home, launchArgs(NEW_HASH), {
      PORACODE_FIXTURE_STATUS_EXIT: "1",
      PORACODE_FIXTURE_STATUS_SCOPE_HASH: OLD_HASH,
      PORACODE_FIXTURE_PROTOCOL: String(PORACODE_REMOTE_PROTOCOL_VERSION),
    });

    expect(outcome.error, `${outcome.stdout}\n${outcome.stderr}`).toBeUndefined();
    expect(outcome.result).toMatchObject({ reusedOwner: false, ownerRuntimeHash: NEW_HASH });
    expect(unrelated.exitCode).toBeNull();
    expect(existsSync(join(state, "pid"))).toBe(false);
    expect(existsSync(join(state, "port"))).toBe(false);
    expect(existsSync(join(state, "runtime"))).toBe(false);
  }, 30_000);

  it("refuses with owner-busy while a live lock holder keeps the lock", async () => {
    const home = createHome();
    writeRuntime(home, NEW_HASH);
    const holder = spawnUnrelatedChild();
    const token = await processToken(holder.pid!);
    const lock = lockPath(home, `owner-${CONNECTION_ID}`);
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, "holder"), `pid=${holder.pid}\ntoken=${token}\n`);

    const { error } = await runLaunch(home, launchArgs(NEW_HASH, "connect", 1_000), {
      PORACODE_FIXTURE_STATUS_EXIT: "1",
    });

    expect(error).toBeInstanceOf(SshBootstrapRefusedError);
    expect((error as SshBootstrapRefusedError).code).toBe("owner-busy");
    expect(holder.exitCode).toBeNull();
    expect(existsSync(lock)).toBe(true);
    expect(readLog(home)).toEqual([]);
  }, 30_000);

  it("serializes concurrent connects so only one owner starts", async () => {
    const home = createHome();
    writeRuntime(home, NEW_HASH);
    const env = {
      PORACODE_FIXTURE_PROTOCOL: String(PORACODE_REMOTE_PROTOCOL_VERSION),
      PORACODE_FIXTURE_START_DELAY_MS: "700",
    };

    const [first, second] = await Promise.all([
      runLaunch(home, launchArgs(NEW_HASH, "connect", 20_000), env),
      runLaunch(home, launchArgs(NEW_HASH, "connect", 20_000), env),
    ]);

    expect(first.error).toBeUndefined();
    expect(second.error).toBeUndefined();
    expect(first.result?.remotePort).toBe(second.result?.remotePort);
    const started = readLog(home).filter((line) => line.startsWith("started"));
    expect(started).toHaveLength(1);
    expect(existsSync(lockPath(home, `owner-${CONNECTION_ID}`))).toBe(false);
    const identity = readIdentity(home);
    expect(identity.generation).toBe(GENERATION);
    expect(identity.port).toBe(String(first.result?.remotePort));
  }, 60_000);

  it("starts a new owner when a crashed holder's lease records a dead pid", async () => {
    const home = createHome();
    writeRuntime(home, NEW_HASH);
    // The real data-root lease is a process-lifetime kernel lock, so a crashed
    // owner stops blocking new owners at once; a lease file naming a dead pid
    // must not outlive its holder either.
    const dead = await spawnDeadProcess();
    writeFileSync(fixturePaths(home).leasePath, `${dead.pid}\n`);

    const { result, error } = await runLaunch(home, launchArgs(NEW_HASH), {
      PORACODE_FIXTURE_PROTOCOL: String(PORACODE_REMOTE_PROTOCOL_VERSION),
    });

    expect(error, "connect must not be blocked by a dead holder's lease").toBeUndefined();
    expect(result).toMatchObject({ reusedOwner: false, ownerRuntimeHash: NEW_HASH });
    expect(readLog(home).filter((line) => line.startsWith("started"))).toHaveLength(1);
  }, 30_000);

  it("reuses an orphaned booting owner whose starter never published identity", async () => {
    const home = createHome();
    const runtime = writeRuntime(home, NEW_HASH);
    // A starter that died between spawning its owner and publishing the
    // identity leaves a booting owner holding the data-root lease with no
    // record to reuse. The connect's own child dies on that lease, and
    // bounded rediscovery must pick the orphan up once its status answers.
    const orphan = spawnFixtureOwner(home, runtime, {
      PORACODE_FIXTURE_START_DELAY_MS: "1200",
      PORACODE_FIXTURE_PROTOCOL: String(PORACODE_REMOTE_PROTOCOL_VERSION),
    });
    const port = await waitForFixtureOwnerPort(orphan);

    const { result, error } = await runLaunch(home, launchArgs(NEW_HASH), {
      PORACODE_FIXTURE_PROTOCOL: String(PORACODE_REMOTE_PROTOCOL_VERSION),
    });

    expect(error, "connect must rediscover the orphaned owner").toBeUndefined();
    expect(result).toMatchObject({ remotePort: port, reusedOwner: true });
    expect(readLog(home).filter((line) => line.startsWith("started"))).toHaveLength(1);
    expect(orphan.exitCode).toBeNull();
  }, 30_000);

  it("still refuses owner-conflict when the lease holder is never discoverable", async () => {
    const home = createHome();
    writeRuntime(home, NEW_HASH);
    const holder = spawnUnrelatedChild();
    writeFileSync(fixturePaths(home).leasePath, `${holder.pid}\n`);

    const { error } = await runLaunch(home, launchArgs(NEW_HASH), {
      PORACODE_FIXTURE_PROTOCOL: String(PORACODE_REMOTE_PROTOCOL_VERSION),
      PORACODE_REDISCOVER_WAIT_MS: "300",
    });

    expect(error).toBeInstanceOf(SshBootstrapRefusedError);
    expect((error as SshBootstrapRefusedError).code).toBe("owner-conflict");
    expect(holder.exitCode).toBeNull();
  }, 30_000);
});

describe.runIf(process.platform !== "win32")("SSH explicit upgrade", () => {
  it("joins the old owner's shutdown before the new owner enters the data root", async () => {
    const home = createHome();
    const oldRuntime = writeRuntime(home, OLD_HASH, "1.0.0");
    writeRuntime(home, NEW_HASH, "2.0.0");
    const owner = spawnFixtureOwner(home, oldRuntime, {
      PORACODE_FIXTURE_DRAIN_MS: "800",
      PORACODE_FIXTURE_PROTOCOL: String(PORACODE_REMOTE_PROTOCOL_VERSION),
    });
    const oldPort = await waitForFixtureOwnerPort(owner);
    const token = await processToken(owner.pid!);
    writeIdentity(home, {
      pid: String(owner.pid),
      token,
      generation: GENERATION,
      runtime: OLD_HASH,
      port: String(oldPort),
    });

    const { result, stderr } = await runLaunch(home, launchArgs(NEW_HASH, "upgrade", 20_000), {
      PORACODE_FIXTURE_PROTOCOL: String(PORACODE_REMOTE_PROTOCOL_VERSION),
      PORACODE_FIXTURE_LOG: fixturePaths(home).logFile,
    });
    expect(stderr).toBe("");

    expect(result).toMatchObject({ reusedOwner: false, ownerRuntimeHash: NEW_HASH });
    const lines = readLog(home);
    const stopping = lines.findIndex((line) => line.startsWith("stopping"));
    const stopped = lines.findIndex((line) => line.startsWith("stopped"));
    const restarted = lines
      .map((line, index) => ({ line, index }))
      .filter(
        ({ line }) => line.startsWith("started") && !line.startsWith(`started pid=${owner.pid} `),
      );
    expect(stopping).toBeGreaterThanOrEqual(0);
    expect(stopped).toBeGreaterThan(stopping);
    expect(restarted).toHaveLength(1);
    expect(restarted[0]!.index).toBeGreaterThan(stopped);
    await waitForExit(owner);
    expect(owner.exitCode).not.toBeNull();
    const identity = readIdentity(home);
    expect(identity.runtime).toBe(NEW_HASH);
    expect(identity.pid).not.toBe(String(owner.pid));
    expect(existsSync(fixturePaths(home).leasePath)).toBe(true);
  }, 60_000);

  it("refuses an explicit upgrade that cannot join a slow old owner in budget", async () => {
    const home = createHome();
    const oldRuntime = writeRuntime(home, OLD_HASH, "1.0.0");
    writeRuntime(home, NEW_HASH, "2.0.0");
    const owner = spawnFixtureOwner(home, oldRuntime, {
      PORACODE_FIXTURE_DRAIN_MS: "5000",
      PORACODE_FIXTURE_PROTOCOL: String(PORACODE_REMOTE_PROTOCOL_VERSION),
    });
    const oldPort = await waitForFixtureOwnerPort(owner);
    const token = await processToken(owner.pid!);
    writeIdentity(home, {
      pid: String(owner.pid),
      token,
      generation: GENERATION,
      runtime: OLD_HASH,
      port: String(oldPort),
    });

    const { error } = await runLaunch(home, ["upgrade", CONNECTION_ID, NEW_HASH, "5000", "500"]);

    expect(error).toBeInstanceOf(SshBootstrapRefusedError);
    expect((error as SshBootstrapRefusedError).code).toBe("drain-timeout");
    expect(owner.exitCode).toBeNull();
    expect(readLog(home).filter((line) => line.startsWith("started"))).toHaveLength(1);
    expect(existsSync(fixturePaths(home).leasePath)).toBe(true);
  }, 30_000);

  it("refuses an explicit upgrade whose owner token is unknown and never signals it", async () => {
    const home = createHome();
    const oldRuntime = writeRuntime(home, OLD_HASH);
    writeRuntime(home, NEW_HASH);
    const owner = spawnFixtureOwner(home, oldRuntime, {
      PORACODE_FIXTURE_PROTOCOL: String(PORACODE_REMOTE_PROTOCOL_VERSION),
    });
    const oldPort = await waitForFixtureOwnerPort(owner);
    // The authenticated describe matches the record, but the recorded token
    // is empty: unknown identity is not authority to signal.
    writeIdentity(home, {
      pid: String(owner.pid),
      token: "",
      generation: GENERATION,
      runtime: OLD_HASH,
      port: String(oldPort),
    });

    const { error } = await runLaunch(home, launchArgs(NEW_HASH, "upgrade", 5_000), {
      PORACODE_FIXTURE_PROTOCOL: String(PORACODE_REMOTE_PROTOCOL_VERSION),
    });

    expect(error).toBeInstanceOf(SshBootstrapRefusedError);
    expect((error as SshBootstrapRefusedError).code).toBe("owner-unverified");
    expect(owner.exitCode).toBeNull();
    expect(readLog(home).filter((line) => line.startsWith("stopping"))).toEqual([]);
  }, 30_000);

  it("refuses an explicit upgrade whose owner cannot be verified", async () => {
    const home = createHome();
    const oldRuntime = writeRuntime(home, OLD_HASH);
    writeRuntime(home, NEW_HASH);
    // No status file: the running process cannot authenticate as the owner.
    const owner = spawnFixtureOwner(home, oldRuntime, {
      PORACODE_FIXTURE_PROTOCOL: String(PORACODE_REMOTE_PROTOCOL_VERSION),
    });
    const oldPort = await waitForFixtureOwnerPort(owner);
    const token = await processToken(owner.pid!);
    writeIdentity(home, {
      pid: String(owner.pid),
      token,
      generation: GENERATION,
      runtime: OLD_HASH,
      port: String(oldPort),
    });

    const { error } = await runLaunch(home, launchArgs(NEW_HASH, "upgrade", 5_000), {
      PORACODE_FIXTURE_STATUS_EXIT: "1",
      PORACODE_FIXTURE_PROTOCOL: String(PORACODE_REMOTE_PROTOCOL_VERSION),
    });

    expect(error).toBeInstanceOf(SshBootstrapRefusedError);
    expect((error as SshBootstrapRefusedError).code).toBe("owner-unverified");
    expect(owner.exitCode).toBeNull();
    expect(readLog(home).filter((line) => line.startsWith("stopping"))).toEqual([]);
  }, 30_000);
});

describe.runIf(process.platform !== "win32")("SSH install lock", () => {
  it("serializes concurrent installs and removes the attempt archive", async () => {
    const home = createHome();
    const one = `${NEW_HASH}-one.tar.gz`;
    const two = `${NEW_HASH}-two.tar.gz`;
    writeFixtureArchive(home, one);
    writeFixtureArchive(home, two);
    // Hold the first npm until the second installer actually contends for its lock.
    writeFakeNpm(home, { holdUntilReleased: true });
    const hold = join(home, "npm-hold");
    writeFileSync(hold, "hold\n");
    const firstInstall = runShell(
      INSTALL_REMOTE_RUNTIME_SCRIPT,
      installArgs(NEW_HASH, one, 20_000),
      homeEnv(home),
    );
    const secondInstall = async () => {
      const deadline = Date.now() + 10_000;
      while (!existsSync(join(home, "npm-calls.log")) && Date.now() < deadline) await delay(20);
      const signalContention = `mkdir() {
  command mkdir "$@" && return 0
  if [ "$1" = "$LOCK_DIR" ]; then rm -f "$HOME/npm-hold"; fi
  return 1
}`;
      return runShell(
        `${signalContention}\n${INSTALL_REMOTE_RUNTIME_SCRIPT}`,
        installArgs(NEW_HASH, two, 20_000),
        homeEnv(home),
      );
    };
    const [first, second] = await Promise.all([firstInstall, secondInstall()]);

    assert.strictEqual(first.code, 0, first.stderr);
    assert.strictEqual(second.code, 0, second.stderr);
    expect(existsSync(hold)).toBe(false);
    expect(first.stdout.trim()).toBe("ready");
    expect(second.stdout.trim()).toBe("ready");
    expect(readFileSync(join(home, "npm-calls.log"), "utf8").trim().split("\n")).toHaveLength(1);
    expect(existsSync(runtimeReadyPath(home, NEW_HASH))).toBe(true);
    expect(existsSync(lockPath(home, `install-${NEW_HASH}`))).toBe(false);
    const uploads = join(home, ".poracode", "ssh", "uploads");
    expect(existsSync(join(uploads, one))).toBe(false);
    expect(existsSync(join(uploads, two))).toBe(false);
  }, 60_000);

  it("cleans staging and the lock when npm fails", async () => {
    const home = createHome();
    writeFakeNpm(home, { exitCode: 1 });
    writeFixtureArchive(home, "fail.tar.gz");

    const failed = await runShell(
      INSTALL_REMOTE_RUNTIME_SCRIPT,
      installArgs(NEW_HASH, "fail.tar.gz"),
      homeEnv(home),
    );
    expect(failed.code).not.toBe(0);
    expect(existsSync(runtimeReadyPath(home, NEW_HASH))).toBe(false);
    expect(existsSync(lockPath(home, `install-${NEW_HASH}`))).toBe(false);
    expect(existsSync(join(home, ".poracode", "ssh", "uploads", "fail.tar.gz"))).toBe(false);

    writeFakeNpm(home, {});
    writeFixtureArchive(home, "retry.tar.gz");
    const retried = await runShell(
      INSTALL_REMOTE_RUNTIME_SCRIPT,
      installArgs(NEW_HASH, "retry.tar.gz"),
      homeEnv(home),
    );
    expect(retried.code).toBe(0);
    expect(retried.stdout.trim()).toBe("ready");
    expect(existsSync(runtimeReadyPath(home, NEW_HASH))).toBe(true);
  }, 60_000);

  it("reclaims an interrupted installer's stale lock and stale staging", async () => {
    const home = createHome();
    writeFakeNpm(home, { holdUntilReleased: true });
    writeFixtureArchive(home, "interrupted.tar.gz");
    const holdPath = join(home, "npm-hold");
    writeFileSync(holdPath, "hold\n");

    const interrupted = spawn(
      "sh",
      ["-s", "--", ...installArgs(NEW_HASH, "interrupted.tar.gz", 5_000)],
      { env: homeEnv(home), stdio: ["pipe", "pipe", "pipe"] },
    );
    lifecycle.trackFixtureChild(interrupted);
    interrupted.stdin.end(INSTALL_REMOTE_RUNTIME_SCRIPT);
    interrupted.stdout.resume();
    interrupted.stderr.resume();
    try {
      const deadline = Date.now() + 10_000;
      const callsPath = join(home, "npm-calls.log");
      while (!existsSync(callsPath) && Date.now() < deadline) await delay(50);
      expect(existsSync(callsPath)).toBe(true);
      expect(existsSync(lockPath(home, `install-${NEW_HASH}`))).toBe(true);
      expect(existsSync(holdPath)).toBe(true);
      interrupted.kill("SIGKILL");
      await waitForExit(interrupted);
    } finally {
      try {
        rmSync(holdPath, { force: true });
      } finally {
        await lifecycle.stopFixtureChild(interrupted);
      }
    }
    expect(existsSync(join(home, ".poracode", "ssh", "uploads", "interrupted.tar.gz"))).toBe(false);
    const stagingRoot = join(home, ".poracode", "ssh", "runtime");
    expect(
      readdirSync(stagingRoot).filter((name) => name.startsWith(`.staging-${NEW_HASH}-`)).length,
    ).toBeGreaterThanOrEqual(1);

    writeFakeNpm(home, {});
    writeFixtureArchive(home, "recovery.tar.gz");
    const recovered = await runShell(
      INSTALL_REMOTE_RUNTIME_SCRIPT,
      installArgs(NEW_HASH, "recovery.tar.gz"),
      homeEnv(home),
    );
    expect(recovered.code).toBe(0);
    expect(recovered.stdout.trim()).toBe("ready");
    expect(existsSync(lockPath(home, `install-${NEW_HASH}`))).toBe(false);
    expect(
      readdirSync(stagingRoot).filter((name) => name.startsWith(`.staging-${NEW_HASH}-`)),
    ).toEqual([]);
  }, 60_000);
});

describe.runIf(process.platform !== "win32")("SSH owner lock safety", () => {
  it("reclaims a lock whose recorded holder is provably dead", async () => {
    const home = createHome();
    const dead = await spawnDeadProcess();
    const lock = writeLockHolder(home, "reap-dead", dead.pid, dead.token);

    const reaped = await runLibrary(`poracode_lock_reap "$1" "$2" "$3"`, [
      lock,
      String(dead.pid),
      dead.token,
    ]);

    expect(reaped.code).toBe(0);
    expect(existsSync(lock)).toBe(false);
  }, 15_000);

  it("never removes a lock whose recorded holder is alive, even with a matching observation", async () => {
    const home = createHome();
    const holder = startLockHolder(home, "live-holder");
    const published = await waitForHolder(holder.lock);

    const reaped = await runLibrary(`poracode_lock_reap "$1" "$2" "$3"`, [
      holder.lock,
      published.pid!,
      published.token!,
    ]);

    expect(reaped.code).not.toBe(0);
    expect(readHolder(holder.lock)).toMatchObject(published);
    expect(holder.child.exitCode).toBeNull();
  }, 20_000);

  it("never removes a lock acquired by another contender after a stale observation", async () => {
    const home = createHome();
    const dead = await spawnDeadProcess();
    const lock = writeLockHolder(home, "stale-then-new", dead.pid, dead.token);

    const first = await runLibrary(`poracode_lock_reap "$1" "$2" "$3"`, [
      lock,
      String(dead.pid),
      dead.token,
    ]);
    expect(first.code).toBe(0);
    expect(existsSync(lock)).toBe(false);

    // A new contender acquires the same lock path while the reaper still holds
    // its stale observation; the stale reaper must not delete the new lock.
    const holder = startLockHolder(home, "stale-then-new");
    const published = await waitForHolder(holder.lock);

    const [reaperOne, reaperTwo] = await Promise.all([
      runLibrary(`poracode_lock_reap "$1" "$2" "$3"`, [lock, String(dead.pid), dead.token]),
      runLibrary(`poracode_lock_reap "$1" "$2" "$3"`, [lock, String(dead.pid), dead.token]),
    ]);

    expect(reaperOne.code).not.toBe(0);
    expect(reaperTwo.code).not.toBe(0);
    expect(readHolder(lock)).toMatchObject(published);
    expect(holder.child.exitCode).toBeNull();

    holder.child.kill("SIGKILL");
    await waitForExit(holder.child);
    const afterHolder = await runLibrary(`poracode_lock_reap "$1" "$2" "$3"`, [
      lock,
      published.pid!,
      published.token!,
    ]);
    expect(afterHolder.code).toBe(0);
    expect(existsSync(lock)).toBe(false);
  }, 30_000);

  it("allows a new owner to publish while the stale generation is being removed", async () => {
    const home = createHome();
    const dead = await spawnDeadProcess();
    const lock = writeLockHolder(home, "reap-replacement", dead.pid, dead.token);

    // Reacquire at the start of recursive cleanup, before it removes the claim.
    const reaped = await runLibrary(
      `lock="$1"
rm() {
  if [ "$1" = "-rf" ]; then
    mkdir "$lock" || exit 71
    poracode_lock_write_holder "$lock" replacement || exit 72
  fi
  command rm "$@"
}
poracode_lock_reap "$1" "$2" "$3"`,
      [lock, String(dead.pid), dead.token],
    );

    assert.strictEqual(reaped.code, 0, reaped.stderr);
    expect(readHolder(lock).token).toBe("replacement");
  }, 15_000);

  it("serializes two reclaimers on one stale lock so only one removes it", async () => {
    const home = createHome();
    const dead = await spawnDeadProcess();
    const lock = writeLockHolder(home, "reap-race", dead.pid, dead.token);

    const [first, second] = await Promise.all([
      runLibrary(`poracode_lock_reap "$1" "$2" "$3"`, [lock, String(dead.pid), dead.token]),
      runLibrary(`poracode_lock_reap "$1" "$2" "$3"`, [lock, String(dead.pid), dead.token]),
    ]);

    expect([first.code, second.code].filter((code) => code === 0)).toHaveLength(1);
    expect(existsSync(lock)).toBe(false);

    const acquired = await runLibrary(
      `TOKEN="$(poracode_process_token $$ 2>/dev/null || true)"
poracode_lock_acquire "$1" 2000 "$TOKEN"`,
      [lock],
      homeEnv(home),
    );
    expect(acquired.code).toBe(0);
    expect(readHolder(lock).pid).not.toBe("");
  }, 20_000);

  it("does not reclaim a holderless lock while its creator is paused", async () => {
    const home = createHome();
    const lock = lockPath(home, "paused-creator");
    mkdirSync(lock, { recursive: true });

    const contender = await runLibrary(
      `poracode_lock_acquire "$1" 500 "$2"`,
      [lock, "contender"],
      homeEnv(home),
    );

    // No holder means unknown ownership: the contender waits its bounded turn
    // and refuses without removing the lock or speculating about the creator.
    expect(contender.code).not.toBe(0);
    expect(existsSync(lock)).toBe(true);
    expect(existsSync(join(lock, "holder"))).toBe(false);
    expect(existsSync(join(lock, ".reap"))).toBe(false);

    // The paused creator resumes: atomic publication still succeeds and its
    // own release removes the lock.
    const resumed = await runLibrary(
      `poracode_lock_write_holder "$1" "$2" && poracode_lock_release "$1" "$2"`,
      [lock, "creator-token"],
      homeEnv(home),
    );
    expect(resumed.code).toBe(0);
    expect(existsSync(lock)).toBe(false);
  }, 20_000);

  it("never reclaims an incomplete holder record, even with a dead PID", async () => {
    const home = createHome();
    const dead = await spawnDeadProcess();
    const lock = writeLockHolder(home, "partial-holder", dead.pid, "");

    const reaped = await runLibrary(`poracode_lock_reap "$1" "$2" "$3"`, [
      lock,
      String(dead.pid),
      "",
    ]);
    expect(reaped.code).not.toBe(0);
    expect(existsSync(lock)).toBe(true);
    expect(readHolder(lock).pid).toBe(String(dead.pid));
  }, 15_000);

  it("release only removes this shell's own lock, never a foreign holder's", async () => {
    const home = createHome();
    const holder = startLockHolder(home, "foreign-release");
    await waitForHolder(holder.lock);

    const foreignRelease = await runLibrary(`poracode_lock_release "$1" "$2"`, [
      holder.lock,
      "not-my-token",
    ]);
    expect(foreignRelease.code).toBe(0);
    expect(existsSync(holder.lock)).toBe(true);
    expect(holder.child.exitCode).toBeNull();
  }, 20_000);

  it("treats non-numeric wait inputs as an immediate bounded wait", async () => {
    const home = createHome();
    const lock = lockPath(home, "invalid-wait");
    mkdirSync(dirname(lock), { recursive: true });

    const started = Date.now();
    const acquired = await runLibrary(
      `TOKEN="$(poracode_process_token $$ 2>/dev/null || true)"
poracode_lock_acquire "$1" "not-a-number" "$TOKEN"`,
      [lock],
      homeEnv(home),
    );
    expect(acquired.code).toBe(0);
    expect(Date.now() - started).toBeLessThan(5_000);

    const contender = await runLibrary(
      `poracode_lock_acquire "$1" "also-bad" "$2"`,
      [lock, "x"],
      homeEnv(home),
    );
    expect(contender.code).not.toBe(0);
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 20_000);
});

describe.runIf(process.platform !== "win32")("SSH process token parsing", () => {
  function statLine(comm: string, starttime: string): string {
    return `1234 (${comm}) S ${Array.from({ length: 18 }, () => "0").join(" ")} ${starttime}`;
  }

  it.each([
    ["plain", "77"],
    ["node (fixture) with spaces", "987654"],
    ["a ) paren inside", "4242"],
  ])("parses the starttime after the final ')' for a %s title", async (comm, starttime) => {
    const parsed = await runLibrary(`printf '%s\\n' "$1" | poracode_parse_proc_stat_start`, [
      statLine(comm, starttime),
    ]);
    expect(parsed.code).toBe(0);
    expect(parsed.stdout.trim()).toBe(starttime);
  });

  it.each([
    ["no closing paren", "1234 node S 1 2 3 4"],
    ["too few fields", "1234 (node) S 1 2 3"],
    ["non-numeric starttime", statLine("node", "nope")],
    ["empty input", ""],
  ])("fails closed on %s", async (_label, line) => {
    const parsed = await runLibrary(`printf '%s\\n' "$1" | poracode_parse_proc_stat_start`, [line]);
    expect(parsed.code).not.toBe(0);
    expect(parsed.stdout.trim()).toBe("");
  });

  it("returns a stable token for a live process whose title has spaces and parens", async () => {
    const child = await spawnTitledChild("poracode (fixture) worker");
    const first = await processToken(child.pid!);
    const second = await processToken(child.pid!);
    expect(first).not.toBe("");
    expect(first).toBe(second);
  }, 15_000);

  it("computes the same token under a minimal PATH as under the full shell PATH", async () => {
    const child = spawnUnrelatedChild();
    const full = await processToken(child.pid!);
    const minimal = await runShell(
      `${REMOTE_OWNER_SHELL_LIBRARY}\nporacode_process_token "$1"\n`,
      [String(child.pid)],
      { ...homeEnv(osHome()), PATH: "/bin:/usr/bin" },
    );
    expect(full).not.toBe("");
    expect(minimal.stdout.trim()).toBe(full);
  }, 15_000);

  it.skipIf(!existsSync("/proc/self/stat"))(
    "reads the same /proc starttime for a real process title with parens",
    async () => {
      const child = await spawnTitledChild("poracode ) real title (spaces");
      const token = await processToken(child.pid!);
      expect(token).toMatch(/:\d+$/u);
      expect(token).not.toContain(" ");
    },
    15_000,
  );
});

describe.runIf(process.platform !== "win32" && existsSync("/bin/bash"))(
  "SSH owner identity record parsing (bash-backed sh)",
  () => {
    // The reader captures each field through command substitution, which
    // drops NUL bytes under bash: a version value of `1\0` still compares
    // equal to "1". Other sh implementations differ — zsh preserves the NUL
    // and reports unknown — so each home gets .local/bin/sh symlinked to
    // /bin/bash; homeEnv puts that directory first on PATH and runShell's
    // spawn("sh") then executes bash as sh. The contract above calls corrupt
    // records unknown, so the pin below records what bash-as-sh accepts
    // today; the skipped test records the desired fail-closed behavior.
    // stderr is not asserted: shells may warn about ignored NUL bytes.
    // pid= stays empty on purpose: the fixture record never names a real
    // process; home cleanup never treats file contents as kill authority.
    function writeNulVersionIdentity(home: string): string {
      const target = join(stateDir(home), "owner-identity");
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(
        target,
        Buffer.from(
          "version=1\0\npid=\ntoken=boot:nul-version\n" +
            "generation=g\nprofile=p\nroot=r\nruntime=r\nport=1\n",
          "utf8",
        ),
      );
      return target;
    }

    const READ_IDENTITY = `set -eu
poracode_identity_read "$1" || true
printf 'STATUS=%s\\nSEEN=%s\\nPID=%s\\n' "$PC_ID_STATUS" "$PC_ID_SEEN" "$PC_ID_PID"`;

    it("rejects a version value with a trailing NUL byte as corrupt", async () => {
      const home = createHome();
      symlinkSync("/bin/bash", join(home, ".local", "bin", "sh"));
      const identityPath = writeNulVersionIdentity(home);

      const result = await runLibrary(READ_IDENTITY, [identityPath], homeEnv(home));

      expect(result.code).toBe(0);
      expect(result.stdout).toBe("STATUS=unknown\nSEEN=0\nPID=\n");
    });
  },
);

describe.runIf(process.platform !== "win32")("SSH bounded waits and launch failure cleanup", () => {
  it("bounds a hung owner status command instead of stalling the launch", async () => {
    const home = createHome();
    writeRuntime(home, OLD_HASH);
    writeRuntime(home, NEW_HASH);
    const unrelated = spawnUnrelatedChild();
    writeIdentity(home, {
      pid: String(unrelated.pid),
      token: "boot:stale-start-token",
      generation: GENERATION,
      runtime: OLD_HASH,
    });

    const phaseFile = join(home, "fixture-phases");
    const started = Number(process.hrtime.bigint() / 1_000_000n);
    const { result, stderr } = await runLaunch(home, launchArgs(NEW_HASH, "connect", 5_000), {
      PORACODE_FIXTURE_PHASE_FILE: phaseFile,
      PORACODE_FIXTURE_STATUS_HANG_MS: "60000",
      PORACODE_FIXTURE_STATUS_SCOPE_HASH: OLD_HASH,
      PORACODE_OWNER_STATUS_TIMEOUT_MS: "800",
      PORACODE_FIXTURE_PROTOCOL: String(PORACODE_REMOTE_PROTOCOL_VERSION),
    });

    const elapsed = Number(process.hrtime.bigint() / 1_000_000n) - started;
    const phases = existsSync(phaseFile)
      ? readFileSync(phaseFile, "utf8")
          .split("\n")
          .slice(0, 8)
          .flatMap((line) => {
            const match = /^(status-delay-entered|status-delay-resumed|owner-ready) (\d+)$/u.exec(
              line,
            );
            if (!match) return [];
            const [, phase, timestamp] = match;
            return [{ phase, elapsed: Number(timestamp) - started }];
          })
      : [];
    const detail = phases.map((event) => `${event.phase}=+${event.elapsed}ms`).join(", ");
    const diagnostic = `launch elapsed=${elapsed}ms, phases: ${detail || "none"}`;
    expect(stderr).toBe("");
    expect(result).toMatchObject({ reusedOwner: false, ownerRuntimeHash: NEW_HASH });
    assert.isBelow(elapsed, 20_000, diagnostic);
    assert.isTrue(
      phases.some((event) => event.phase === "status-delay-entered"),
      `Old-runtime status delay was never entered. ${diagnostic}`,
    );
    assert.isFalse(
      phases.some((event) => event.phase === "status-delay-resumed"),
      `Old-runtime status delay resumed before launch returned. ${diagnostic}`,
    );
    expect(unrelated.exitCode).toBeNull();
    expect(readLog(home).filter((line) => line.startsWith("stopping"))).toEqual([]);
  }, 40_000);

  it("signals only its own failed child and leaves a recorded unrelated process alive", async () => {
    const home = createHome();
    writeRuntime(home, OLD_HASH);
    const failingRuntime = writeRuntime(home, NEW_HASH);
    writeFileSync(join(failingRuntime, "server.cjs"), "process.exit(1);\n");
    const unrelated = spawnUnrelatedChild();
    writeIdentity(home, {
      pid: String(unrelated.pid),
      token: "boot:different-lifetime",
      generation: GENERATION,
      runtime: OLD_HASH,
    });

    const { error } = await runLaunch(home, launchArgs(NEW_HASH), {
      PORACODE_FIXTURE_STATUS_EXIT: "1",
    });

    expect(error).toBeInstanceOf(SshBootstrapRefusedError);
    expect((error as SshBootstrapRefusedError).code).toBe("launch-failed");
    expect(unrelated.exitCode).toBeNull();
    expect(existsSync(join(stateDir(home), "owner-identity"))).toBe(true);
  }, 30_000);
});

describe("waitForRemoteEndpoint cancellation", () => {
  it("cancels and joins the in-flight request and the poll pause on abort", async () => {
    let calls = 0;
    let requestAborted = false;
    const fetchImpl = ((_input: unknown, init?: { signal?: AbortSignal }) => {
      calls += 1;
      return new Promise((_resolve, reject) => {
        const signal = init?.signal;
        const onAbort = (): void => {
          requestAborted = true;
          reject(Object.assign(new Error("request aborted"), { name: "AbortError" }));
        };
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    }) as unknown as typeof fetch;
    const controller = new AbortController();
    const pending = waitForRemoteEndpoint(fetchImpl, "http://127.0.0.1:9/", 60_000, {
      signal: controller.signal,
      pollIntervalMs: 5,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort("tunnel gone");
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(requestAborted).toBe(true);
    expect(calls).toBe(1);
    // No detached timer starts another attempt after the abort.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toBe(1);
  });
});

function createZeroNodeHome(): { home: string; env: NodeJS.ProcessEnv } {
  const home = mkdtempSync(join(tmpdir(), "poracode-ssh-zero-node-test-"));
  lifecycle.registerHome(home);
  mkdirSync(join(home, FIXTURE_REGISTRATION_DIR), { recursive: true });
  const binDir = join(home, "zero-node-bin");
  mkdirSync(binDir, { recursive: true });
  const blocked = new Set(["node", "npm", "npx", "bun"]);
  for (const sysDir of ["/bin", "/usr/bin"]) {
    if (!existsSync(sysDir)) continue;
    for (const entry of readdirSync(sysDir)) {
      if (blocked.has(entry)) continue;
      const target = join(binDir, entry);
      if (existsSync(target)) continue;
      try {
        symlinkSync(join(sysDir, entry), target);
      } catch {
        // Ignore entries we cannot link.
      }
    }
  }
  return {
    home,
    env: {
      HOME: home,
      PATH: binDir,
      TMPDIR: process.env.TMPDIR ?? tmpdir(),
    },
  };
}

async function runPosixShell(
  script: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve) => {
    const child = spawn("/bin/sh", ["-s", "--", ...args], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", () => resolve({ stdout, stderr, code: -1 }));
    child.once("close", (code) => resolve({ stdout, stderr, code }));
    child.stdin.end(script);
  });
}

function hostdArchiveSubpath(): string {
  if (process.platform === "darwin") return join("hostd", "darwin-universal", "poracode-hostd");
  return join("hostd", `${process.platform}-${process.arch}`, "poracode-hostd");
}

function writeTarArchiveFromStage(home: string, stage: string, archiveName: string): void {
  const uploads = join(home, ".poracode", "ssh", "uploads");
  mkdirSync(uploads, { recursive: true });
  execFileSync("tar", ["-czf", join(uploads, archiveName), "-C", stage, "."]);
}

async function waitForPidExit(pid: number, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
      throw error;
    }
    await delay(50);
  }
  return false;
}

describe.runIf(process.platform !== "win32")("SSH published package", () => {
  const stub = (home: string, name: string, lines: readonly string[]) => {
    const bin = join(home, "stub-bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, name), ["#!/bin/sh", ...lines, ""].join("\n"));
    chmodSync(join(bin, name), 0o755);
    return bin;
  };
  const release = (home: string, args: readonly string[]) =>
    runPosixShell(RELEASE_REMOTE_RUNTIME_SCRIPT, [...args], {
      ...process.env,
      HOME: home,
      PATH: `${join(home, "stub-bin")}:/usr/bin:/bin:/usr/sbin:/sbin`,
    });
  const machine = (home: string, system: string, processor: string) =>
    stub(home, "uname", [`case "$1" in -s) echo ${system} ;; -m) echo ${processor} ;; esac`]);

  it.each([
    ["Linux", "x86_64", "glibc 2.39", "0", "linux-x64"],
    ["Linux", "aarch64", "glibc 2.39", "0", "linux-arm64"],
    ["Darwin", "arm64", "", "0", "darwin-arm64"],
    ["Darwin", "x86_64", "", "0", "darwin-x64"],
    ["Darwin", "x86_64", "", "1", "darwin-arm64"],
    ["FreeBSD", "amd64", "", "0", "unsupported-system"],
    ["Linux", "riscv64", "glibc 2.39", "0", "unsupported-processor"],
  ])("names the package for %s on %s", async (system, processor, libc, translated, expected) => {
    const { home } = createZeroNodeHome();
    machine(home, system, processor);
    stub(home, "getconf", [`echo '${libc}'`]);
    stub(home, "sysctl", [`echo ${translated}`]);
    const result = await release(home, ["target"]);
    assert.strictEqual(result.code, 0, result.stderr);
    expect(result.stdout.trim()).toBe(expected);
  });

  it("recognizes a musl system", async () => {
    const { home } = createZeroNodeHome();
    machine(home, "Linux", "x86_64");
    stub(home, "getconf", ["exit 1"]);
    stub(home, "ldd", ["echo 'musl libc (x86_64)' >&2", "exit 1"]);
    const result = await release(home, ["target"]);
    assert.strictEqual(result.code, 0, result.stderr);
    expect(result.stdout.trim()).toBe("unsupported-musl");
  });

  it("keeps a download only when its checksum matches", async () => {
    const { home } = createZeroNodeHome();
    // Writes the "package" to the path given after -o.
    stub(home, "curl", [
      'while [ "$#" -gt 0 ]; do if [ "$1" = "-o" ]; then printf package >"$2"; fi; shift; done',
    ]);
    const expected = createHash("sha256").update("package").digest("hex");
    const uploads = join(home, ".poracode", "ssh", "uploads");
    const url = "https://releases.example/poracode.tar.gz";

    const good = await release(home, ["fetch", url, expected, "good.tar.gz"]);
    assert.strictEqual(good.code, 0, good.stderr);
    expect(good.stdout.trim()).toBe("fetched");
    const bad = await release(home, ["fetch", url, "0".repeat(64), "bad.tar.gz"]);
    assert.strictEqual(bad.code, 0, bad.stderr);
    expect(bad.stdout.trim()).toBe("unavailable");
    expect(readdirSync(uploads)).toEqual(["good.tar.gz"]);
    expect(readFileSync(join(uploads, "good.tar.gz"), "utf8")).toBe("package");
  });

  it("hands over to the client when the machine is offline and refuses plain http", async () => {
    const { home } = createZeroNodeHome();
    stub(home, "curl", ["exit 6"]);
    const offline = await release(home, [
      "fetch",
      "https://releases.example/poracode.tar.gz",
      "a".repeat(64),
      "offline.tar.gz",
    ]);
    assert.strictEqual(offline.code, 0, offline.stderr);
    expect(offline.stdout.trim()).toBe("unavailable");
    const insecure = await release(home, [
      "fetch",
      "http://releases.example/poracode.tar.gz",
      "a".repeat(64),
      "insecure.tar.gz",
    ]);
    expect(insecure.code).toBe(2);
    expect(insecure.stdout).toBe("");
  });
});

const resolvedHostdBinary = tryResolveHostdBinary();

describe.runIf(process.platform !== "win32")("SSH zero-Node runtime scripts", () => {
  it("probes, installs with chmod +x without npm, and pairs via bin/poracode-hostd without node or npm", async () => {
    const { home, env } = createZeroNodeHome();
    const coldProbe = await runPosixShell(PROBE_REMOTE_RUNTIME_SCRIPT, [NEW_HASH], env);
    expect(coldProbe.code).toBe(0);
    expect(coldProbe.stdout.trim()).toBe("install");

    const stage = join(home, "stage-stub");
    mkdirSync(join(stage, "bin"), { recursive: true });
    const stubPath = join(stage, "bin", "poracode-hostd");
    writeFileSync(
      stubPath,
      [
        "#!/bin/sh",
        'if [ "$1" = "--ssh-pair" ] && [ "$2" = "--root" ] && [ -n "$3" ]; then',
        '  printf \'{"pairingUrl":"http://127.0.0.1:49152/#token=zero_node_stub_token"}\\n\'',
        "  exit 0",
        "fi",
        "exit 1",
        "",
      ].join("\n"),
    );
    // Deliberately strip +x before tarring to prove INSTALL_REMOTE_RUNTIME_SCRIPT restores it.
    chmodSync(stubPath, 0o644);
    writeTarArchiveFromStage(home, stage, "zero-node-stub.tar.gz");

    const install = await runPosixShell(
      INSTALL_REMOTE_RUNTIME_SCRIPT,
      installArgs(NEW_HASH, "zero-node-stub.tar.gz"),
      env,
    );
    assert.strictEqual(install.code, 0, install.stderr);
    expect(install.stdout.trim()).toBe("ready");
    expect(existsSync(runtimeReadyPath(home, NEW_HASH))).toBe(true);
    const installedHostd = join(
      home,
      ".poracode",
      "ssh",
      "runtime",
      NEW_HASH,
      "bin",
      "poracode-hostd",
    );
    expect((statSync(installedHostd).mode & 0o111) !== 0).toBe(true);

    const warmProbe = await runPosixShell(PROBE_REMOTE_RUNTIME_SCRIPT, [NEW_HASH], env);
    expect(warmProbe.code).toBe(0);
    expect(warmProbe.stdout.trim()).toBe("ready");

    const pair = await runPosixShell(PAIR_REMOTE_SERVER_SCRIPT, [CONNECTION_ID, NEW_HASH], env);
    assert.strictEqual(pair.code, 0, pair.stderr);
    expect(parsePairingCredential(pair.stdout)).toBe("zero_node_stub_token");
  }, 30_000);

  it("refuses a legacy Node archive with exit 41 when node is absent after probe returns install", async () => {
    const { home, env } = createZeroNodeHome();
    const probe = await runPosixShell(PROBE_REMOTE_RUNTIME_SCRIPT, [OLD_HASH], env);
    expect(probe.code).toBe(0);
    expect(probe.stdout.trim()).toBe("install");

    // Shadow system node/npm directories so ensure_poracode_node sees no usable Node 24.10+.
    const binDir = env.PATH!;
    writeFileSync(join(binDir, "node"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(binDir, "node"), 0o755);
    const legacyEnv = {
      ...env,
      PATH: `${binDir}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`,
    };
    writeFixtureArchive(home, "legacy-node.tar.gz");
    const install = await runPosixShell(
      INSTALL_REMOTE_RUNTIME_SCRIPT,
      installArgs(OLD_HASH, "legacy-node.tar.gz"),
      legacyEnv,
    );
    expect(install.code).toBe(41);
    expect(install.stderr).toContain("Node 24.10");
    expect(existsSync(runtimeReadyPath(home, OLD_HASH))).toBe(false);
  }, 30_000);
});

describe.runIf(process.platform !== "win32" && Boolean(resolvedHostdBinary))(
  "SSH zero-Node static Rust hostd qualification",
  () => {
    it.each([
      { layout: "development bundle", assets: "" },
      { layout: "published release", assets: "resources" },
    ])(
      "cold-installs a $layout, launches poracode-hostd --serve, reuses on reconnect, pairs, and drains on SIGTERM without node or npm",
      async ({ assets }) => {
        const { home, env } = createZeroNodeHome();
        const stage = join(home, "stage-hostd");
        const stagedRelative = join(assets, hostdArchiveSubpath());
        const stagedBinary = join(stage, stagedRelative);
        mkdirSync(dirname(stagedBinary), { recursive: true });
        copyFileSync(resolvedHostdBinary!, stagedBinary);
        // Deliberately remove +x before tarring to verify INSTALL_REMOTE_RUNTIME_SCRIPT sets it.
        chmodSync(stagedBinary, 0o644);
        writeFileSync(
          join(stage, "package.json"),
          `${JSON.stringify({ name: "poracode-ssh-runtime", version: "2.0.0-zero-node" })}\n`,
        );
        writeTarArchiveFromStage(home, stage, "zero-node-hostd.tar.gz");

        let spawnedPid: number | undefined;
        try {
          const coldProbe = await runPosixShell(PROBE_REMOTE_RUNTIME_SCRIPT, [NEW_HASH], env);
          assert.strictEqual(coldProbe.code, 0, coldProbe.stderr);
          expect(coldProbe.stdout.trim()).toBe("install");

          const install = await runPosixShell(
            INSTALL_REMOTE_RUNTIME_SCRIPT,
            installArgs(NEW_HASH, "zero-node-hostd.tar.gz"),
            env,
          );
          assert.strictEqual(install.code, 0, install.stderr);
          expect(install.stdout.trim()).toBe("ready");
          expect(existsSync(runtimeReadyPath(home, NEW_HASH))).toBe(true);
          expect(
            existsSync(join(home, ".poracode", "ssh", "runtime", NEW_HASH, "node_modules")),
          ).toBe(false);

          const warmProbe = await runPosixShell(PROBE_REMOTE_RUNTIME_SCRIPT, [NEW_HASH], env);
          assert.strictEqual(warmProbe.code, 0, warmProbe.stderr);
          expect(warmProbe.stdout.trim()).toBe("ready");

          const firstLaunch = await runPosixShell(
            LAUNCH_REMOTE_SERVER_SCRIPT,
            launchArgs(NEW_HASH, "connect", 5_000),
            env,
          );
          assert.strictEqual(firstLaunch.code, 0, firstLaunch.stderr);
          const firstResult = parseRemoteLaunchOutcome(firstLaunch.stdout);
          expect(firstResult).toMatchObject({
            reusedOwner: false,
            ownerRuntimeHash: NEW_HASH,
            ownerAppVersion: "2.0.0-zero-node",
          });

          const identity = readIdentity(home);
          spawnedPid = Number(identity.pid);
          expect(Number.isSafeInteger(spawnedPid) && spawnedPid > 0).toBe(true);
          expect(identity.port).toBe(String(firstResult.remotePort));

          const descriptor = await waitForRemoteEndpoint(
            fetch,
            `http://127.0.0.1:${firstResult.remotePort}/`,
            5_000,
          );
          expect(descriptor.hostMode).toBe("helper");
          expect(descriptor.protocolVersion).toBe(PORACODE_REMOTE_PROTOCOL_VERSION);

          const secondLaunch = await runPosixShell(
            LAUNCH_REMOTE_SERVER_SCRIPT,
            launchArgs(NEW_HASH, "connect", 5_000),
            env,
          );
          assert.strictEqual(secondLaunch.code, 0, secondLaunch.stderr);
          const secondResult = parseRemoteLaunchOutcome(secondLaunch.stdout);
          expect(secondResult).toMatchObject({
            reusedOwner: true,
            remotePort: firstResult.remotePort,
            ownerRuntimeHash: NEW_HASH,
          });
          expect(readIdentity(home).pid).toBe(String(spawnedPid));

          const pair = await runPosixShell(
            PAIR_REMOTE_SERVER_SCRIPT,
            [CONNECTION_ID, NEW_HASH],
            env,
          );
          assert.strictEqual(pair.code, 0, pair.stderr);
          expect(parsePairingCredential(pair.stdout).length).toBeGreaterThan(0);

          process.kill(spawnedPid, "SIGTERM");
          const exitedCleanly = await waitForPidExit(spawnedPid, 10_000);
          expect(exitedCleanly).toBe(true);
          spawnedPid = undefined;
        } finally {
          if (spawnedPid !== undefined) {
            try {
              process.kill(spawnedPid, "SIGKILL");
            } catch {
              // Already exited.
            }
            await waitForPidExit(spawnedPid, 2_000).catch(() => undefined);
          }
        }
      },
      60_000,
    );
  },
);

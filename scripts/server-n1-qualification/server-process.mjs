/**
 * Runtime helpers for server processes: the installed-server CLI runner,
 * its JSON output parsing, loopback port allocation, per-profile child
 * environment, PTY/console wait signals, and daemon lifecycle (child and
 * pid-file owned).
 */

import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { forceStopChild, stopQualificationChild } from "../server-install-qualification.mjs";
import { standaloneCliRelativePath, standaloneHostRelativePath } from "../standalone-runtime.mjs";
import { redactSecrets } from "./redaction.mjs";

/** The `poracode` program of the active release under `prefix`. */
export function activeProgram(prefix) {
  const target = `${process.platform}-${process.arch}`;
  return join(prefix, "current", ...standaloneCliRelativePath(target).split("/"));
}

/** The newest schema the active release under `prefix` knows, from its host. */
export function latestSchemaVersion(prefix, databasePath) {
  const target = `${process.platform}-${process.arch}`;
  const host = join(prefix, "current", ...standaloneHostRelativePath(target).split("/"));
  const run = spawnSync(host, ["--upgrade-plan", databasePath], { encoding: "utf8" });
  const version = run.status === 0 ? JSON.parse(run.stdout).latestSchemaVersion : null;
  return Number.isSafeInteger(version) ? version : null;
}

/** Run a command of an installed release; every failure output is redacted. */
export function runServerCli(entry, args, env, { timeoutMs = 300_000 } = {}) {
  const run = spawnSync(entry, args, {
    encoding: "utf8",
    cwd: env.HOME,
    env,
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
  });
  const stdout = run.stdout ?? "";
  const stderr = run.stderr ?? "";
  if (run.status !== 0) {
    throw new Error(
      `server CLI ${args[0]} exited ${run.status}: ${redactSecrets(stdout).trim()} ${redactSecrets(stderr).trim()}`.trim(),
    );
  }
  return { status: run.status, stdout, stderr };
}

export function parseLastJsonLine(output) {
  const line = output.trim().split("\n").at(-1);
  return JSON.parse(line);
}

/** Extract the one-use pairing credential from raw `pair --json` output. */
export function pairingCredentialFromCliOutput(output) {
  const pairing = parseLastJsonLine(output);
  const credential = new URLSearchParams(new URL(pairing.pairingUrl).hash.replace(/^#/, "")).get(
    "token",
  );
  if (!credential) throw new Error("pair --json output carries no credential token");
  return credential;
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

/** Environment for a spawned server/CLI step. `port === null` selects a
 * read-only one-shot command (doctor, pair, status) that must not bind. */
export function serverEnv(profile, port) {
  const inherited = { ...process.env };
  // The qualification process needs these for GitHub release downloads; the
  // installed server and the real PTY it launches do not. Keep workflow
  // credentials out of child environments entirely.
  delete inherited.GH_TOKEN;
  delete inherited.GITHUB_TOKEN;
  return {
    ...inherited,
    PORACODE_BASE_DIR: profile,
    PORACODE_HEADLESS_SERVER: "1",
    PORACODE_SECRET_STORAGE_KEY:
      process.env.PORACODE_SECRET_STORAGE_KEY ?? "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=",
    ...(port === null
      ? {}
      : { PORACODE_REMOTE_ACCESS_HOST: "127.0.0.1", PORACODE_REMOTE_ACCESS_PORT: String(port) }),
  };
}

export function waitForDaemonReady(daemon, port, timeoutMs) {
  return new Promise((resolveReady, reject) => {
    const marker = "listening at:";
    const controller = new AbortController();
    let overlap = "";
    let finished = false;
    const finish = (error, signal) => {
      if (finished) return;
      finished = true;
      clearTimeout(deadline);
      clearTimeout(probeTimer);
      controller.abort();
      daemon.stdout.off("data", onData);
      daemon.off("exit", onExit);
      daemon.off("error", onError);
      if (error) reject(error);
      else resolveReady(signal);
    };
    const onData = (chunk) => {
      const input = overlap + chunk.toString("utf8");
      if (input.includes(marker)) {
        finish(null, "stdout");
        return;
      }
      overlap = "";
      for (let length = marker.length - 1; length > 0; length -= 1) {
        if (input.endsWith(marker.slice(0, length))) {
          overlap = marker.slice(0, length);
          break;
        }
      }
    };
    const onExit = (code, signal) =>
      finish(new Error(`N-1 daemon exited before listening (code ${code}, signal ${signal})`));
    const onError = () => finish(new Error("N-1 daemon failed to start"));
    const probe = async () => {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/healthz`, {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(2_000)]),
        });
        if (response.ok || response.status === 401) {
          finish(null, "health");
          return;
        }
      } catch {
        // The listener may not have started yet.
      }
      if (!finished) probeTimer = setTimeout(() => void probe(), 500);
    };
    const deadline = setTimeout(
      () => finish(new Error("N-1 daemon never started listening")),
      timeoutMs,
    );
    let probeTimer = setTimeout(() => void probe(), 500);
    daemon.stdout.on("data", onData);
    daemon.once("exit", onExit);
    daemon.once("error", onError);
    if (daemon.exitCode !== null || daemon.signalCode !== null)
      onExit(daemon.exitCode, daemon.signalCode);
  });
}

export function startPtyWatch(wsUrl, shellId) {
  const ws = new WebSocket(wsUrl);
  let buffer = "";
  const opened = new Promise((resolveOpened, reject) => {
    ws.addEventListener("open", () => {
      ws.send(JSON.stringify({ type: "terminal-watch", id: shellId }));
      resolveOpened();
    });
    ws.addEventListener("error", () => reject(new Error("terminal watch failed to connect")));
  });
  return {
    opened,
    waitFor(needle, timeoutMs) {
      return new Promise((resolveFrame, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`timed out waiting for PTY output ${needle}`)),
          timeoutMs,
        );
        const onMessage = (event) => {
          let frame;
          try {
            frame = JSON.parse(String(event.data));
          } catch {
            return;
          }
          if (frame?.type === "terminal-output" && typeof frame.data === "string") {
            buffer += frame.data;
            if (buffer.includes(needle)) {
              clearTimeout(timer);
              ws.removeEventListener("message", onMessage);
              resolveFrame(true);
            }
          }
        };
        if (buffer.includes(needle)) {
          clearTimeout(timer);
          resolveFrame(true);
          return;
        }
        ws.addEventListener("message", onMessage);
      });
    },
    close() {
      try {
        ws.close();
      } catch {
        // already closed
      }
    },
  };
}

export async function stopChild(child, entry, env) {
  await stopQualificationChild(
    child,
    () => {
      if (process.platform === "win32") {
        runServerCli(entry, ["stop"], env, { timeoutMs: 60_000 });
      } else {
        child.kill("SIGTERM");
      }
    },
    () => forceStopChild(child),
  );
}

function readOwnerRecord(profile) {
  const path = `${profile}.host-owner.json`;
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8"));
}

export async function waitForOwnerPhase(profile, phase, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const record = readOwnerRecord(profile);
    let holderGone = true;
    if (record && Number.isSafeInteger(record.pid) && record.pid > 0) {
      try {
        process.kill(record.pid, 0);
        holderGone = false;
      } catch {
        holderGone = true;
      }
    }
    if (record?.phase === phase && holderGone) return record;
    if (Date.now() >= deadline) {
      throw new Error(
        `owner lease did not reach phase=${phase}: ${JSON.stringify(readOwnerRecord(profile))}`,
      );
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 250));
  }
}

/**
 * Stop a daemon this script does not own as a child — the upgrade CLI
 * respawns the candidate detached and records its pid at
 * `<prefix>/poracode-server.pid`. Without this the respawned daemon would
 * outlive the gate still holding the lease and the port.
 */
export async function stopPidFileDaemon(prefix, profile, env) {
  const pidPath = join(prefix, "poracode-server.pid");
  if (!existsSync(pidPath)) return;
  const owner = readOwnerRecord(profile);
  if (owner?.phase !== "stopped") {
    // The PID marker can be from a host that has ended. The authenticated stop
    // command checks the profile owner.
    const pid = owner?.pid;
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("invalid daemon owner PID");
    runServerCli(activeProgram(prefix), ["stop", "--if-pid", String(pid)], env, {
      timeoutMs: 60_000,
    });
  }
  await waitForOwnerPhase(profile, "stopped", 30_000);
}

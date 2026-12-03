import { PORACODE_REMOTE_PROTOCOL_VERSION } from "@/shared/remote/protocol/core";

/**
 * Test-only fixture used by the SSH bootstrap suites.
 *
 * It emulates the three observable pieces of a remote owner: the authenticated
 * `status --json` host-control client, the `pair --json` CLI, and a helper
 * server exposing `/.well-known/poracode/environment` that can hold a data-root
 * lease and drain slowly on SIGTERM. Because it is run by the generated shell
 * scripts as `server.cjs`, the suites exercise the real scripts end to end
 * instead of mocking the script text.
 */
export const SSH_FIXTURE_SERVER_SOURCE = String.raw`"use strict";
const fs = require("node:fs");

const phaseFile = process.env.PORACODE_FIXTURE_PHASE_FILE;
function recordPhase(phase) {
  if (phaseFile) {
    const now = process.hrtime.bigint() / 1000000n;
    fs.appendFileSync(phaseFile, phase + " " + now + "\n");
  }
}

const args = process.argv.slice(2);
const statusFile = process.env.PORACODE_FIXTURE_STATUS_FILE;
const generation = process.env.PORACODE_FIXTURE_GENERATION || "";

// Status failure/hang can be scoped to one runtime hash, so a test can make
// the recorded (old) runtime unauthenticated while the replacement owner's
// status still answers.
const statusScopeHash = process.env.PORACODE_FIXTURE_STATUS_SCOPE_HASH;
function statusScopeMatches() {
  if (!statusScopeHash) return true;
  const match = /\/runtime\/([0-9a-f]+)\/server\.cjs$/u.exec(process.argv[1] || "");
  return Boolean(match && match[1] === statusScopeHash);
}

function statusPayload() {
  if (statusScopeMatches()) {
    if (process.env.PORACODE_FIXTURE_STATUS_EXIT) process.exit(Number(process.env.PORACODE_FIXTURE_STATUS_EXIT));
    // Emulates a wedged old runtime: the caller's bounded status run must kill
    // this process instead of stalling the launch.
    const hangMs = Number(process.env.PORACODE_FIXTURE_STATUS_HANG_MS || "0");
    if (hangMs > 0) {
      recordPhase("status-delay-entered");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, hangMs);
      recordPhase("status-delay-resumed");
    }
  }
  if (!statusFile || !fs.existsSync(statusFile)) process.exit(1);
  let live = null;
  try { live = JSON.parse(fs.readFileSync(statusFile, "utf8")); } catch { live = null; }
  if (!live) process.exit(1);
  const base = process.env.PORACODE_BASE_DIR || "";
  const protocol = Number(process.env.PORACODE_FIXTURE_PROTOCOL || "${PORACODE_REMOTE_PROTOCOL_VERSION}");
  process.stdout.write(JSON.stringify({
    requestId: "00000000-0000-4000-8000-000000000000",
    ownerGeneration: live.generation || generation,
    description: {
      profileNamespace: base,
      dataRoot: base + ".host-v1",
      mode: "headless",
      state: "ready",
      operations: ["describe", "issue-pairing"],
      capabilities: { ssh: false },
      remoteProtocolVersion: protocol,
      endpoint: "http://127.0.0.1:" + live.port + "/",
    },
  }) + "\n");
  process.exit(0);
}

if (args[0] === "status") {
  statusPayload();
}
if (args[0] === "pair") {
  process.stdout.write(JSON.stringify({ pairingUrl: "poracode://pair?token=lc_pair_fixture" }) + "\n");
  process.exit(0);
}

const logPath = process.env.PORACODE_FIXTURE_LOG;
function log(line) {
  if (logPath) fs.appendFileSync(logPath, line + "\n");
}
// Owners started by the launch script are detached, so the harness keeps a
// guard file in its temp home; removing it (including after failed assertions)
// ends the fixture instead of leaking a process. The harness also precreates a
// per-home registration directory and closes the gate by renaming it during
// teardown: registering is an atomic mkdir named by this pid, taken before the
// lease or listener exist, and a missing or renamed directory means the gate
// is closed, so the fixture exits rather than run unregistered.
const lifetimeGuard = process.env.PORACODE_FIXTURE_LIFETIME_GUARD;
const registrationDir = process.env.PORACODE_FIXTURE_REGISTRATION_DIR;
let registrationMarker = null;
if (registrationDir) {
  // Markers are never removed by the fixture: they stay until the harness
  // deletes the home, so teardown can prove each registered pid actually
  // exited instead of trusting that the marker is already gone.
  registrationMarker = registrationDir + "/" + process.pid;
  try {
    fs.mkdirSync(registrationMarker);
  } catch {
    process.exit(0);
  }
}
if (lifetimeGuard || registrationMarker) {
  setInterval(() => {
    if (lifetimeGuard && !fs.existsSync(lifetimeGuard)) process.exit(0);
    if (registrationMarker && !fs.existsSync(registrationMarker)) process.exit(0);
  }, 50);
}
const leasePath = process.env.PORACODE_FIXTURE_LEASE_PATH;
const requestedPort = Number(process.env.PORACODE_REMOTE_ACCESS_PORT || "0");
let port = requestedPort;
const protocol = Number(process.env.PORACODE_FIXTURE_PROTOCOL || "${PORACODE_REMOTE_PROTOCOL_VERSION}");
// The real owner's data-root lease is a process-lifetime kernel lock: it is
// held exactly while the owner lives, and any exit — graceful shutdown, a
// crash, SIGKILL — releases it at once. A lease file cannot borrow that
// guarantee, so it records its holder pid and only counts as held while that
// pid is still alive. A crashed holder therefore stops blocking new owners,
// like the kernel lock it stands in for.
function leaseHolderLives() {
  if (!leasePath || !fs.existsSync(leasePath)) return false;
  let holderPid = 0;
  try {
    holderPid = Number(fs.readFileSync(leasePath, "utf8").trim());
  } catch {
    return false;
  }
  if (!Number.isSafeInteger(holderPid) || holderPid <= 0) return false;
  try {
    process.kill(holderPid, 0);
    return true;
  } catch {
    return false;
  }
}
if (leaseHolderLives()) {
  process.stderr.write("Poracode already owns " + (process.env.PORACODE_BASE_DIR || "") + ".host-v1.\n");
  process.exit(3);
}
if (leasePath) fs.writeFileSync(leasePath, String(process.pid));

const { createServer } = require("node:http");
const server = createServer((req, res) => {
  if (req.url === "/.well-known/poracode/environment") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      protocolVersion: protocol,
      hostMode: "helper",
      desktopId: "fixture",
      label: "Fixture",
      appVersion: process.env.PORACODE_FIXTURE_APP_VERSION || "1.0.0",
      platform: "linux",
      auth: { policy: "remote-reachable", bootstrapMethods: ["one-time-token"], sessionMethods: ["bearer-access-token"], scopes: [] },
      endpoints: { httpBaseUrl: "http://127.0.0.1:" + port + "/", wsBaseUrl: "ws://127.0.0.1:" + port + "/" },
    }));
    return;
  }
  res.writeHead(404);
  res.end();
});

const startDelay = Number(process.env.PORACODE_FIXTURE_START_DELAY_MS || "0");
const drainMs = Number(process.env.PORACODE_FIXTURE_DRAIN_MS || "0");
function stop() {
  log("stopping pid=" + process.pid);
  setTimeout(() => {
    const finish = () => {
      if (leasePath) { try { fs.unlinkSync(leasePath); } catch {} }
      if (statusFile) { try { fs.unlinkSync(statusFile); } catch {} }
      log("stopped pid=" + process.pid);
      process.exit(0);
    };
    server.close(finish);
    setTimeout(finish, 2000).unref();
  }, drainMs);
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
// The listener binds as soon as the process starts. The launcher probes a
// port and hands it to this fixture; leaving it unbound for a whole boot
// delay invites another process on a busy host to claim it in between, which
// crashes this fixture on listen. START_DELAY models a slow owner boot, so
// only readiness publication — the status file and the started log line —
// waits for it.
server.on("error", (error) => {
  if (requestedPort === 0 && error.code === "EADDRINUSE" && attempts < portCount) {
    listen();
    return;
  }
  process.stderr.write("Poracode fixture could not listen on " + port + ": " + error.code + "\n");
  if (leasePath) { try { fs.unlinkSync(leasePath); } catch {} }
  process.exit(3);
});
// Directly spawned fixtures bind and hold a port between the live SSH suite's
// 47200-series ports and the launcher's 49152–65535 scan range.
const firstPort = 48000;
const portCount = 49152 - firstPort;
const offset = requestedPort === 0 ? Math.floor(Math.random() * portCount) : 0;
let attempts = 0;

function listen() {
  if (requestedPort === 0) port = firstPort + ((offset + attempts++) % portCount);
  server.listen(port, "127.0.0.1");
}

server.once("listening", () => {
  port = server.address().port;
  function publishReady() {
    if (statusFile) fs.writeFileSync(statusFile, JSON.stringify({ generation, port }));
    log("started pid=" + process.pid + " port=" + port);
    recordPhase("owner-ready");
  }
  if (requestedPort !== 0 || startDelay > 0) setTimeout(publishReady, startDelay);
  else publishReady();
  // Delayed-boot tests need the socket and lease before status is published.
  if (process.send) process.send(port);
});
listen();
`;

#!/usr/bin/env node
/**
 * Runs the background service of an installed release with the real service
 * manager of this machine: systemd, launchd or the Task Scheduler. It installs,
 * restarts, stops, starts and removes it. For disposable machines only.
 *
 * Usage: node scripts/service-qualification.mjs --prefix <installed prefix> --disposable
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { releaseScratchRoot } from "./server-host-tools.mjs";

const args = process.argv.slice(2);
const prefixAt = args.indexOf("--prefix");
assert(
  prefixAt >= 0 && args[prefixAt + 1] && args.includes("--disposable"),
  "Usage: service-qualification.mjs --prefix <installed prefix> --disposable",
);
const prefix = resolve(args[prefixAt + 1]);
const windows = process.platform === "win32";
const cli = join(prefix, "current", "bin", windows ? "poracode.exe" : "poracode");
const scratch = mkdtempSync(join(releaseScratchRoot(), "poracode-service-"));
const env = { ...process.env, PORACODE_BASE_DIR: join(scratch, "profile") };
delete env.PORACODE_APP_VERSION;

function poracode(line, wanted = 0) {
  const started = Date.now();
  const result = spawnSync(cli, line, { env, encoding: "utf8", timeout: 120_000 });
  const text = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  process.stdout.write(
    `$ poracode ${line.join(" ")} (${Date.now() - started} ms, ${result.status})\n`,
  );
  assert.equal(result.status, wanted, `poracode ${line.join(" ")}: ${text}${result.error ?? ""}`);
  return text;
}

const owner = () => JSON.parse(poracode(["status", "--json"]));
const pause = (ms) => new Promise((done) => setTimeout(done, ms));

async function freePort() {
  const server = createServer();
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
}

let failure;
try {
  assert.match(poracode(["service", "start"], 1), /No background service is installed/u);
  const port = await freePort();
  const up = ["up", "--local-only", "--port", String(port), "--no-pair"];
  if (windows && spawnSync("net", ["session"], { stdio: "ignore" }).status === 0) {
    // Hosted Windows runners are administrators, for whom the service is refused.
    assert.match(poracode(up, 1), /runs as administrator/u);
    assert.equal(owner().owner, "stopped");
    process.stdout.write("Windows runs this as administrator: only the refusal was checked.\n");
    rmSync(scratch, { recursive: true, force: true });
    process.exit(0);
  }
  poracode(up);
  const first = owner();
  assert.equal(first.owner, "live");
  assert.equal(
    JSON.parse(poracode(["service", "status", "--json"])).nativeRegistration,
    "installed",
  );
  assert((await fetch(`http://127.0.0.1:${port}/`)).status < 500);

  // It already runs, so nothing may replace it.
  poracode(["service", "install"]);
  poracode(["service", "start"]);
  assert.equal(owner().pid, first.pid);

  poracode(["service", "restart"]);
  const second = owner();
  assert.equal(second.owner, "live");
  assert.notEqual(second.pid, first.pid);

  assert.deepEqual(JSON.parse(poracode(["service", "stop", "--json"])), {
    service: "stop",
    state: "stopped",
  });
  // A manager that restarts what the user stopped would show up here.
  await pause(5_000);
  assert.equal(owner().owner, "stopped");
  poracode(["service", "stop"]);

  // The profile of a real server, with everything that it leaves behind.
  const backup = join(scratch, "backup");
  const receipt = JSON.parse(poracode(["backup", "--to", backup, "--json"]));
  assert(receipt.files > 0 && existsSync(join(backup, "state.sqlite")));
  poracode(["backup", "--to", backup], 1);

  poracode(["service", "start"]);
  assert.equal(owner().owner, "live");
  const { checks } = JSON.parse(poracode(["doctor", "--json"]));
  assert.equal(checks.find(({ name }) => name === "service")?.status, "ok");
  assert.match(JSON.parse(poracode(["pair", "--json"])).pairingUrl, /#.*token=/u);

  // A running service is not removed.
  poracode(["service", "uninstall"], 1);
  assert.equal(owner().owner, "live");
  poracode(["service", "stop"]);
  poracode(["service", "uninstall"]);
  assert.match(poracode(["service", "start"], 1), /No background service is installed/u);
} catch (error) {
  failure = error;
} finally {
  if (failure) {
    process.stderr.write(`${failure.stack}\n`);
    for (const line of [["doctor"], ["logs", "--lines", "60"]])
      process.stderr.write(
        spawnSync(cli, line, { env, encoding: "utf8", timeout: 60_000 }).stdout ?? "",
      );
    for (const line of [
      ["service", "stop"],
      ["service", "uninstall"],
    ])
      spawnSync(cli, line, { env, timeout: 60_000 });
  }
  rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
}
if (failure) process.exit(1);
process.stdout.write(`The background service works on ${process.platform}-${process.arch}\n`);

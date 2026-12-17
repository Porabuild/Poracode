import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildRelayArgs,
  buildRelayEnv,
  relayExecutableName,
  relayTargetId,
  resolveRelayBinary,
  runRelayCli,
} from "./run-relay.mjs";

const runRelayScriptPath = resolve(fileURLToPath(import.meta.url), "..", "run-relay.mjs");

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "poracode-run-relay-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createFakeChild() {
  const child = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  child.killedSignals = [];
  child.kill = (signal) => {
    child.killedSignals.push(signal);
    return true;
  };
  return child;
}

await test("relayTargetId and relayExecutableName map supported platforms", () => {
  assert.equal(relayTargetId("darwin", "arm64"), "darwin-universal");
  assert.equal(relayTargetId("darwin", "x64"), "darwin-universal");
  assert.equal(relayTargetId("linux", "x64"), "linux-x64");
  assert.equal(relayTargetId("linux", "arm64"), "linux-arm64");
  assert.equal(relayTargetId("win32", "x64"), "win32-x64");
  assert.equal(relayTargetId("win32", "arm64"), "win32-arm64");
  assert.throws(() => relayTargetId("freebsd", "x64"), /Unsupported platform/);

  assert.equal(relayExecutableName("darwin"), "poracode-relay");
  assert.equal(relayExecutableName("linux"), "poracode-relay");
  assert.equal(relayExecutableName("win32"), "poracode-relay.exe");
});

await test("resolveRelayBinary honors non-empty PORACODE_RELAY_BIN first", (t) => {
  const root = tempDir(t);
  const staged = join(root, "resources", "relay", "darwin-universal", "poracode-relay");
  const custom = join(root, "custom", "poracode-relay");
  mkdirSync(join(root, "resources", "relay", "darwin-universal"), { recursive: true });
  mkdirSync(join(root, "custom"), { recursive: true });
  writeFileSync(staged, "");
  writeFileSync(custom, "");

  assert.equal(
    resolveRelayBinary({
      env: { PORACODE_RELAY_BIN: `  ${custom}  ` },
      platform: "darwin",
      arch: "arm64",
      repoRoot: root,
    }),
    custom,
  );

  assert.equal(
    resolveRelayBinary({
      env: { PORACODE_RELAY_BIN: "   " },
      platform: "darwin",
      arch: "arm64",
      repoRoot: root,
    }),
    staged,
  );

  assert.throws(
    () =>
      resolveRelayBinary({
        env: { PORACODE_RELAY_BIN: join(root, "missing-relay") },
        platform: "darwin",
        arch: "arm64",
        repoRoot: root,
      }),
    /poracode-relay binary not found.*Run bun run prepare:relay\./,
  );
});

await test("resolveRelayBinary resolves staged binaries across darwin-universal, linux-x64, and win32-x64", () => {
  const repoRoot = join("/", "repo");

  for (const [platform, arch, expected] of [
    ["darwin", "arm64", join(repoRoot, "resources", "relay", "darwin-universal", "poracode-relay")],
    ["darwin", "x64", join(repoRoot, "resources", "relay", "darwin-universal", "poracode-relay")],
    ["linux", "x64", join(repoRoot, "resources", "relay", "linux-x64", "poracode-relay")],
    ["win32", "x64", join(repoRoot, "resources", "relay", "win32-x64", "poracode-relay.exe")],
  ]) {
    const checked = [];
    const resolved = resolveRelayBinary({
      env: {},
      platform,
      arch,
      repoRoot,
      exists: (candidate) => {
        checked.push(candidate);
        return candidate === expected;
      },
    });
    assert.equal(resolved, expected);
    assert.deepEqual(checked, [expected]);

    assert.throws(
      () =>
        resolveRelayBinary({
          env: {},
          platform,
          arch,
          repoRoot,
          exists: () => false,
        }),
      /poracode-relay binary not found.*Run bun run prepare:relay\./,
    );
  }
});

await test("buildRelayArgs and buildRelayEnv prepare --serve args and PORACODE_RELAY_* env", () => {
  assert.deepEqual(buildRelayArgs([]), ["--serve"]);
  assert.deepEqual(buildRelayArgs(["--host", "127.0.0.1", "--port", "4100"]), [
    "--serve",
    "--host",
    "127.0.0.1",
    "--port",
    "4100",
  ]);

  const env = buildRelayEnv({
    PATH: "/usr/bin",
    PORACODE_RELAY_HOST: " 127.0.0.1 ",
    PORACODE_RELAY_PORT: " 39000 ",
    PORACODE_RELAY_PUBLIC_BASE_URL: " https://relay.example.com ",
    PORACODE_RELAY_FORWARD_BASE_URL: "   ",
  });
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.PORACODE_RELAY_HOST, "127.0.0.1");
  assert.equal(env.PORACODE_RELAY_PORT, "39000");
  assert.equal(env.PORACODE_RELAY_PUBLIC_BASE_URL, "https://relay.example.com");
  assert.equal("PORACODE_RELAY_FORWARD_BASE_URL" in env, false);
});

await test("runRelayCli forwards args, env, signals, and exit codes", async () => {
  const repoRoot = join("/", "repo");
  const expectedBin = join(repoRoot, "resources", "relay", "linux-x64", "poracode-relay");
  const spawnCalls = [];
  const child = createFakeChild();
  const fakeProcess = new EventEmitter();

  const runPromise = runRelayCli({
    argv: ["--host", "0.0.0.0", "--port", "38990"],
    env: {
      KEEP: "1",
      PORACODE_RELAY_HOST: " 0.0.0.0 ",
      PORACODE_RELAY_PORT: "38990",
      PORACODE_RELAY_PUBLIC_BASE_URL: "https://relay.example.com",
      PORACODE_RELAY_FORWARD_BASE_URL: "https://fwd.example.com",
    },
    platform: "linux",
    arch: "x64",
    repoRoot,
    exists: (candidate) => candidate === expectedBin,
    spawnImpl: (command, args, options) => {
      spawnCalls.push({ command, args, options });
      return child;
    },
    processObj: fakeProcess,
  });

  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].command, expectedBin);
  assert.deepEqual(spawnCalls[0].args, ["--serve", "--host", "0.0.0.0", "--port", "38990"]);
  assert.equal(spawnCalls[0].options.stdio, "inherit");
  assert.equal(spawnCalls[0].options.env.KEEP, "1");
  assert.equal(spawnCalls[0].options.env.PORACODE_RELAY_HOST, "0.0.0.0");
  assert.equal(spawnCalls[0].options.env.PORACODE_RELAY_PORT, "38990");
  assert.equal(
    spawnCalls[0].options.env.PORACODE_RELAY_PUBLIC_BASE_URL,
    "https://relay.example.com",
  );
  assert.equal(
    spawnCalls[0].options.env.PORACODE_RELAY_FORWARD_BASE_URL,
    "https://fwd.example.com",
  );

  fakeProcess.emit("SIGINT");
  fakeProcess.emit("SIGTERM");
  assert.deepEqual(child.killedSignals, ["SIGINT", "SIGTERM"]);

  child.exitCode = 0;
  child.emit("exit", 0, null);
  assert.equal(await runPromise, 0);
  assert.equal(fakeProcess.listenerCount("SIGINT"), 0);
  assert.equal(fakeProcess.listenerCount("SIGTERM"), 0);
});

await test("runRelayCli returns child exit code, or 1 on signal exit, spawn failure, or missing binary", async () => {
  const errors = [];
  const missingExit = await runRelayCli({
    env: {},
    platform: "linux",
    arch: "x64",
    repoRoot: join("/", "missing"),
    exists: () => false,
    onError: (error) => errors.push(error.message),
  });
  assert.equal(missingExit, 1);
  assert.match(errors[0], /poracode-relay binary not found.*Run bun run prepare:relay\./);

  const nonZeroChild = createFakeChild();
  const nonZeroProcess = new EventEmitter();
  const nonZeroPromise = runRelayCli({
    env: { PORACODE_RELAY_BIN: "/bin/poracode-relay" },
    exists: () => true,
    spawnImpl: () => nonZeroChild,
    processObj: nonZeroProcess,
  });
  nonZeroChild.exitCode = 2;
  nonZeroChild.emit("exit", 2, null);
  assert.equal(await nonZeroPromise, 2);

  const signaledChild = createFakeChild();
  const signaledProcess = new EventEmitter();
  const signaledPromise = runRelayCli({
    env: { PORACODE_RELAY_BIN: "/bin/poracode-relay" },
    exists: () => true,
    spawnImpl: () => signaledChild,
    processObj: signaledProcess,
  });
  signaledChild.signalCode = "SIGTERM";
  signaledChild.emit("exit", null, "SIGTERM");
  assert.equal(await signaledPromise, 1);

  const errorChild = createFakeChild();
  const errorProcess = new EventEmitter();
  const spawnErrors = [];
  const errorPromise = runRelayCli({
    env: { PORACODE_RELAY_BIN: "/bin/poracode-relay" },
    exists: () => true,
    spawnImpl: () => errorChild,
    processObj: errorProcess,
    onError: (error) => spawnErrors.push(error.message),
  });
  errorChild.emit("error", new Error("ENOENT"));
  assert.equal(await errorPromise, 1);
  assert.deepEqual(spawnErrors, ["ENOENT"]);
  assert.equal(errorProcess.listenerCount("SIGINT"), 0);
  assert.equal(errorProcess.listenerCount("SIGTERM"), 0);
});

await test(
  "run-relay CLI forwards argv, env, signals, and exit code against a temp stub binary",
  { skip: process.platform === "win32" },
  async (t) => {
    const dir = tempDir(t);
    const stubScript = join(dir, "stub-relay.mjs");
    const stubBin = join(dir, "poracode-relay");
    const captureFile = join(dir, "capture.json");
    const readyFile = join(dir, "ready");

    writeFileSync(
      stubScript,
      [
        'import { writeFileSync } from "node:fs";',
        "const capture = {",
        "  argv: process.argv.slice(2),",
        "  env: {",
        "    PORACODE_RELAY_HOST: process.env.PORACODE_RELAY_HOST,",
        "    PORACODE_RELAY_PORT: process.env.PORACODE_RELAY_PORT,",
        "    PORACODE_RELAY_PUBLIC_BASE_URL: process.env.PORACODE_RELAY_PUBLIC_BASE_URL,",
        "    PORACODE_RELAY_FORWARD_BASE_URL: process.env.PORACODE_RELAY_FORWARD_BASE_URL,",
        "  },",
        "};",
        `writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify(capture));`,
        'if (process.argv.includes("--wait-signal")) {',
        '  for (const sig of ["SIGINT", "SIGTERM"]) {',
        "    process.on(sig, () => {",
        `      writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({ ...capture, signal: sig }));`,
        "      process.exit(0);",
        "    });",
        "  }",
        `  writeFileSync(${JSON.stringify(readyFile)}, "ready");`,
        "  setInterval(() => {}, 1000);",
        "} else {",
        '  const idx = process.argv.indexOf("--exit-code");',
        "  process.exit(idx >= 0 ? Number(process.argv[idx + 1]) : 0);",
        "}",
        "",
      ].join("\n"),
    );

    writeFileSync(
      stubBin,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(stubScript)} "$@"\n`,
    );
    chmodSync(stubBin, 0o755);

    const runOnce = (args, extraEnv = {}) =>
      new Promise((resolveRun) => {
        const child = spawn(process.execPath, [runRelayScriptPath, ...args], {
          env: {
            ...process.env,
            PORACODE_RELAY_BIN: stubBin,
            PORACODE_RELAY_HOST: " 127.0.0.1 ",
            PORACODE_RELAY_PORT: "42000",
            PORACODE_RELAY_PUBLIC_BASE_URL: "https://relay.example.test",
            PORACODE_RELAY_FORWARD_BASE_URL: "https://fwd.example.test",
            ...extraEnv,
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stderr = "";
        child.stderr.on("data", (chunk) => (stderr += chunk));
        child.on("exit", (code, signal) => resolveRun({ code, signal, stderr }));
      });

    const exited = await runOnce(["--exit-code", "7"]);
    assert.equal(exited.code, 7, exited.stderr);
    assert.deepEqual(JSON.parse(readFileSync(captureFile, "utf8")), {
      argv: ["--serve", "--exit-code", "7"],
      env: {
        PORACODE_RELAY_HOST: "127.0.0.1",
        PORACODE_RELAY_PORT: "42000",
        PORACODE_RELAY_PUBLIC_BASE_URL: "https://relay.example.test",
        PORACODE_RELAY_FORWARD_BASE_URL: "https://fwd.example.test",
      },
    });

    const signaled = await new Promise((resolveRun, rejectRun) => {
      const child = spawn(process.execPath, [runRelayScriptPath, "--wait-signal"], {
        env: { ...process.env, PORACODE_RELAY_BIN: stubBin },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const deadline = Date.now() + 10_000;
      const poll = setInterval(() => {
        try {
          if (readFileSync(readyFile, "utf8") === "ready") {
            clearInterval(poll);
            child.kill("SIGTERM");
          }
        } catch {
          if (Date.now() > deadline) {
            clearInterval(poll);
            child.kill("SIGKILL");
            rejectRun(new Error("Stub relay did not become ready in time"));
          }
        }
      }, 15);
      child.on("exit", (code, signal) => {
        clearInterval(poll);
        resolveRun({ code, signal });
      });
    });

    assert.equal(signaled.code, 0);
    assert.equal(JSON.parse(readFileSync(captureFile, "utf8")).signal, "SIGTERM");
  },
);

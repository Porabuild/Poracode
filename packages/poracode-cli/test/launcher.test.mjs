import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs, {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, posix, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  extractArchiveMembers,
  resolveArchiveMembers,
  validateRuntimeArchive,
} from "../lib/archive.mjs";
import { downloadArtifact } from "../lib/artifact.mjs";
import { acquireInstallLock, readReadyMarker, resolveRuntimeCacheRoot } from "../lib/cache.mjs";
import { defaultCliInstallPrefix } from "../lib/installPaths.mjs";
import { offerCommandInstall } from "../lib/installOffer.mjs";
import { execServer, launcherVersion, resolveRuntimeDir, runCli } from "../lib/launcher.mjs";
import { parseRuntimeManifest } from "../lib/manifest.mjs";
import { ensureRuntime } from "../lib/install.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const tempDirs = [];

void test("runtime cache is shared across profiles and old cache entries remain untouched", () => {
  const home = tempDir("poracode-cache-path-");
  const oldCache = join(home, ".poracode", "runtime", "2.0.0", "linux-x64");
  mkdirSync(oldCache, { recursive: true });
  writeFileSync(join(oldCache, ".poracode-runtime.json"), "old cache");
  const posixRoot = posix.join("/home/u", ".local", "share", "poracode");
  assert.equal(
    defaultCliInstallPrefix({ env: {}, home: "/home/u", platform: "linux" }),
    posix.join(posixRoot, "server"),
  );
  assert.equal(
    resolveRuntimeCacheRoot({ PORACODE_BASE_DIR: "/home/u/other" }, "/home/u", "linux"),
    posix.join(posixRoot, "runtime-cache"),
  );
  assert.equal(readFileSync(join(oldCache, ".poracode-runtime.json"), "utf8"), "old cache");
  assert.equal(
    resolveRuntimeCacheRoot({ PORACODE_RUNTIME_CACHE_DIR: join(home, "override") }, home, "linux"),
    join(home, "override"),
  );
  assert.equal(
    defaultCliInstallPrefix({
      env: { LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" },
      home: "C:\\Users\\u",
      platform: "win32",
    }),
    "C:\\Users\\u\\AppData\\Local\\Poracode\\server",
  );
});

void test("the npm launcher offers a command only in a bare interactive session", async () => {
  const home = tempDir("poracode-install-offer-");
  const calls = [];
  const common = {
    env: {},
    home,
    platform: "linux",
    prompt: async () => {
      calls.push("prompt");
      return "yes";
    },
    install: async () => {
      calls.push("install");
    },
  };
  assert.equal(await offerCommandInstall({ ...common, interactive: false }), false);
  assert.deepEqual(calls, []);
  assert.equal(await offerCommandInstall({ ...common, interactive: true }), true);
  assert.deepEqual(calls, ["prompt", "install"]);
  mkdirSync(join(home, ".local", "bin"), { recursive: true });
  writeFileSync(join(home, ".local", "bin", "poracode"), "foreign");
  assert.equal(await offerCommandInstall({ ...common, interactive: true }), false);
  assert.deepEqual(calls, ["prompt", "install"]);
});
after(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function readLockOwner(lockDir) {
  return JSON.parse(readFileSync(join(lockDir, "owner"), "utf8"));
}

function lockScratch(root) {
  return readdirSync(root).filter((name) => name.includes(".stale-") || name.includes(".new-"));
}

const STUB_SERVER =
  "process.stdout.write(JSON.stringify({ stub: true, argv: process.argv.slice(2), " +
  "appVersion: process.env.PORACODE_APP_VERSION }) + '\\n');\n";

/** A real tarball with the shipped install/overlay scripts and no dependencies. */
function buildRuntimeTarball(root, options = {}) {
  const version = options.version ?? "9.9.9";
  const stage = join(root, "stage");
  mkdirSync(join(stage, "lib"), { recursive: true });
  mkdirSync(join(stage, "resources", "wsl-helpers"), { recursive: true });
  mkdirSync(join(stage, "scripts"), { recursive: true });
  writeFileSync(
    join(stage, "package.json"),
    `${JSON.stringify(
      {
        name: "poracode-server",
        version,
        private: true,
        engines: { node: ">=24.10.0" },
        dependencies: {},
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(join(stage, "lib", "server.cjs"), options.serverSource ?? STUB_SERVER);
  writeFileSync(join(stage, "resources", "wsl-helpers", "README.md"), "helpers\n");
  if (options.standalone) {
    // A self-contained runtime: its bundled "Node" delegates to this test's Node.
    mkdirSync(join(stage, "runtime"), { recursive: true });
    writeFileSync(join(stage, "runtime", "node"), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, {
      mode: 0o755,
    });
    writeFileSync(
      join(stage, "standalone.json"),
      `${JSON.stringify({
        formatVersion: 1,
        kind: "poracode-standalone-runtime",
        version,
        target: options.standalone.target,
        node: { version: "26.13.0", executable: "runtime/node" },
      })}\n`,
    );
  }
  for (const script of [
    "server-release-install.mjs",
    "server-host-tools.mjs",
    "server-native-overlay.mjs",
  ]) {
    cpSync(join(repoRoot, "scripts", script), join(stage, "scripts", script));
  }
  const tarball = join(root, "runtime.tar.gz");
  execFileSync("tar", ["-czf", tarball, "-C", stage, "."], { stdio: "pipe" });
  return { tarball, sha256: sha256(tarball) };
}

const hermeticRun = (command, args, options = {}) => {
  if (command === "npm") return Buffer.from("");
  return execFileSync(command, args, options);
};

void test("first-install progress stays on stderr before a structured runtime response", () => {
  const root = tempDir("poracode-cli-install-json-");
  const { tarball, sha256: artifactSha } = buildRuntimeTarball(root, {
    version: launcherVersion(),
  });
  const npmCli = join(root, "npm-cli.js");
  writeFileSync(
    npmCli,
    "process.stdout.write('Owned installer progress\\n'); process.stderr.write('Owned installer warning\\n');",
  );
  if (process.platform !== "win32")
    writeFileSync(join(root, "npm"), `#!/usr/bin/env node\n${readFileSync(npmCli, "utf8")}`, {
      mode: 0o755,
    });
  const env = {
    ...process.env,
    ...(process.platform !== "win32" ? { PATH: `${root}${delimiter}${process.env.PATH}` } : {}),
    npm_execpath: npmCli,
    PORACODE_BASE_DIR: join(root, "profile"),
    PORACODE_RUNTIME_CACHE_DIR: join(root, "cache"),
    PORACODE_RUNTIME_TARGET: "test-x64",
    PORACODE_SERVER_TARBALL: tarball,
    PORACODE_SERVER_TARBALL_SHA256: artifactSha,
  };
  delete env.NODE_OPTIONS;
  const result = spawnSync(
    process.execPath,
    [join(repoRoot, "packages/poracode-cli/bin/poracode.mjs"), "doctor", "--json"],
    { env, encoding: "utf8", windowsHide: true, timeout: 15_000 },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).argv, ["doctor", "--json"]);
  assert.match(result.stderr, /Owned installer progress/u);
  assert.match(result.stderr, /Owned installer warning/u);
});

void test("ensureRuntime installs once, reuses the cache, and refuses tampering", async () => {
  const root = tempDir("poracode-cli-install-");
  const { tarball, sha256: artifactSha } = buildRuntimeTarball(root);
  const cacheRoot = join(root, "cache");
  const entry = { url: "https://example.invalid/runtime.tar.gz", sha256: artifactSha };
  const first = await ensureRuntime({
    version: "9.9.9",
    target: "test-x64",
    entry,
    cacheRoot,
    resolveArtifact: async () => tarball,
    run: hermeticRun,
  });
  assert.ok(first.endsWith(join("9.9.9", "test-x64")));
  assert.ok(readFileSync(join(first, "lib", "server.cjs"), "utf8").includes("stub"));

  const second = await ensureRuntime({
    version: "9.9.9",
    target: "test-x64",
    entry,
    cacheRoot,
    resolveArtifact: async () => {
      throw new Error("cache reuse must not resolve or download again");
    },
    run: hermeticRun,
  });
  assert.equal(second, first);

  appendFileSync(join(first, "lib", "server.cjs"), "\n// tampered\n");
  await assert.rejects(
    ensureRuntime({ version: "9.9.9", target: "test-x64", entry, cacheRoot, run: hermeticRun }),
    (error) => error.code === "PORACODE_RUNTIME_CACHE_TAMPERED",
  );
});

void test("ensureRuntime recovers a lock abandoned by a cancelled install", async () => {
  const root = tempDir("poracode-cli-lock-");
  const { tarball, sha256: artifactSha } = buildRuntimeTarball(root);
  const cacheRoot = join(root, "cache");
  const lockDir = join(cacheRoot, "9.9.9-test-x64.lock");
  mkdirSync(lockDir, { recursive: true });
  // A pid that cannot be alive; the launcher must not block for the stale window.
  writeFileSync(join(lockDir, "owner"), "2147483647\n");
  const installed = await ensureRuntime({
    version: "9.9.9",
    target: "test-x64",
    entry: { url: "https://example.invalid/runtime.tar.gz", sha256: artifactSha },
    cacheRoot,
    resolveArtifact: async () => tarball,
    run: hermeticRun,
  });
  assert.ok(existsSync(join(installed, "lib", "server.cjs")));
});

void test("a live owner keeps the install lock regardless of its age", async () => {
  const root = tempDir("poracode-cli-live-lock-");
  const lockDir = join(root, "lock");
  mkdirSync(lockDir, { recursive: true });
  writeFileSync(
    join(lockDir, "owner"),
    `${JSON.stringify({ formatVersion: 1, pid: process.pid, token: "live-owner" })}\n`,
  );
  const old = new Date(Date.now() - 60 * 60 * 1000);
  utimesSync(lockDir, old, old);
  await assert.rejects(
    acquireInstallLock(lockDir, { timeoutMs: 30, pollMs: 5 }),
    (error) =>
      error.code === "PORACODE_RUNTIME_INSTALL_LOCK_TIMEOUT" &&
      /Timed out waiting/u.test(error.message),
  );
  assert.ok(existsSync(join(lockDir, "owner")), "the live owner's lock must survive");
});

void test("a stale release never removes a newer owner's lock", async () => {
  const root = tempDir("poracode-cli-owner-token-");
  const lockDir = join(root, "lock");
  const releaseFirst = await acquireInstallLock(lockDir);
  rmSync(lockDir, { recursive: true, force: true });
  const releaseSecond = await acquireInstallLock(lockDir);
  releaseFirst();
  assert.ok(existsSync(join(lockDir, "owner")), "the newer owner's lock must survive");
  releaseSecond();
  assert.equal(existsSync(lockDir), false);
});

void test("a releasing owner never removes or strands a newer owner's lock", async () => {
  const root = tempDir("poracode-cli-release-yield-");
  const lockDir = join(root, "lock");
  const releaseFirst = await acquireInstallLock(lockDir, { timeoutMs: 500, pollMs: 5 });
  const replacement = { formatVersion: 1, pid: process.pid, token: "replacement-owner" };
  const originalRename = fs.renameSync;
  let swapped = false;
  fs.renameSync = (from, to) => {
    if (String(from) === lockDir && String(to).includes(".stale-") && !swapped) {
      swapped = true;
      // A newer owner takes the vacancy after this process verified its own
      // released generation but before the yield rename lands.
      fs.rmSync(lockDir, { recursive: true, force: true });
      fs.mkdirSync(lockDir);
      fs.writeFileSync(join(lockDir, "owner"), `${JSON.stringify(replacement)}\n`);
    }
    return originalRename(from, to);
  };
  syncBuiltinESMExports();
  try {
    releaseFirst();
  } finally {
    fs.renameSync = originalRename;
    syncBuiltinESMExports();
  }
  assert.equal(swapped, true, "the displacement interleaving must have run");
  assert.equal(readLockOwner(lockDir).token, replacement.token);
  assert.deepEqual(lockScratch(root), [], "the restored newer lock leaves no residue");
  rmSync(lockDir, { recursive: true, force: true });
});

void test("release never path-removes the shared lock directory", async () => {
  const root = tempDir("poracode-cli-release-shape-");
  const lockDir = join(root, "lock");
  const release = await acquireInstallLock(lockDir, { timeoutMs: 500, pollMs: 5 });
  const originalRm = fs.rmSync;
  const removed = [];
  fs.rmSync = (path, options) => {
    removed.push(String(path));
    return originalRm(path, options);
  };
  syncBuiltinESMExports();
  try {
    release();
  } finally {
    fs.rmSync = originalRm;
    syncBuiltinESMExports();
  }
  assert.equal(removed.includes(lockDir), false, `release must not rm the shared path: ${removed}`);
  assert.ok(
    removed.every((path) => path.startsWith(`${lockDir}.stale-`)),
    `release may only remove a verified private yield: ${removed}`,
  );
  assert.equal(existsSync(lockDir), false, "the released lock must be gone");
});

void test("a stale reclaimer never deletes a replacement live owner's lock", async () => {
  const root = tempDir("poracode-cli-aba-");
  const lockDir = join(root, "lock");
  mkdirSync(lockDir, { recursive: true });
  writeFileSync(
    join(lockDir, "owner"),
    `${JSON.stringify({ formatVersion: 1, pid: 2147483647, token: "dead-owner" })}\n`,
  );
  const originalRename = fs.renameSync;
  let replaced = false;
  fs.renameSync = (from, to) => {
    if (String(from) === lockDir && !replaced) {
      replaced = true;
      // Another reclaimer finishes first and a new live owner publishes the
      // same pathname between this process's observation and its rename.
      fs.rmSync(lockDir, { recursive: true, force: true });
      fs.mkdirSync(lockDir);
      fs.writeFileSync(
        join(lockDir, "owner"),
        `${JSON.stringify({ formatVersion: 1, pid: process.pid, token: "replacement-live-owner" })}\n`,
      );
    }
    return originalRename(from, to);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      acquireInstallLock(lockDir, { timeoutMs: 40, pollMs: 2 }),
      /Timed out waiting/u,
      "acquisition must never succeed by stealing a live owner",
    );
    assert.equal(replaced, true, "the replacement interleaving must have run");
    const owner = JSON.parse(readFileSync(join(lockDir, "owner"), "utf8"));
    assert.equal(owner.token, "replacement-live-owner", "the replacement owner must survive");
    assert.deepEqual(
      readdirSync(root).filter((name) => name.includes(".stale-")),
      [],
      "the restored lock must not leave a quarantine behind",
    );
  } finally {
    fs.renameSync = originalRename;
    syncBuiltinESMExports();
  }
});

void test("ownerless locks are age-gated and never silently replaced", async () => {
  const root = tempDir("poracode-cli-ownerless-");
  const old = new Date(Date.now() - 60 * 60 * 1000);

  const emptyFresh = join(root, "empty-fresh.lock");
  mkdirSync(emptyFresh, { recursive: true });
  await assert.rejects(
    acquireInstallLock(emptyFresh, { timeoutMs: 60, pollMs: 5 }),
    (error) => error.code === "PORACODE_RUNTIME_INSTALL_LOCK_TIMEOUT",
    "a fresh ownerless lock is not taken over",
  );
  assert.deepEqual(readdirSync(emptyFresh), [], "a fresh ownerless lock is untouched");

  const emptyOld = join(root, "empty-old.lock");
  mkdirSync(emptyOld, { recursive: true });
  utimesSync(emptyOld, old, old);
  const releaseEmpty = await acquireInstallLock(emptyOld, { timeoutMs: 300, pollMs: 5 });
  releaseEmpty();

  const junkFresh = join(root, "junk-fresh.lock");
  mkdirSync(junkFresh, { recursive: true });
  writeFileSync(join(junkFresh, "junk"), "no owner record here\n");
  await assert.rejects(
    acquireInstallLock(junkFresh, { timeoutMs: 60, pollMs: 5 }),
    (error) => error.code === "PORACODE_RUNTIME_INSTALL_LOCK_TIMEOUT",
  );
  assert.equal(readFileSync(join(junkFresh, "junk"), "utf8"), "no owner record here\n");

  const junkOld = join(root, "junk-old.lock");
  mkdirSync(junkOld, { recursive: true });
  writeFileSync(join(junkOld, "junk"), "no owner record here\n");
  utimesSync(junkOld, old, old);
  const releaseJunk = await acquireInstallLock(junkOld, { timeoutMs: 300, pollMs: 5 });
  releaseJunk();
  assert.equal(existsSync(join(junkOld, "junk")), false, "the reclaimed generation is gone");
});

void test("lock records of an unknown generation are refused, preserved, and never reclaimed", async () => {
  const root = tempDir("poracode-cli-foreign-lock-");
  const cases = [
    ["future", `${JSON.stringify({ formatVersion: 2, pid: 2147483647, token: "future" })}\n`],
    ["interim", `${JSON.stringify({ pid: 2147483647, token: "interim" })}\n`],
    ["corrupt", "{ this is not a lock record"],
  ];
  for (const [name, bytes] of cases) {
    const lockDir = join(root, `${name}.lock`);
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(join(lockDir, "owner"), bytes);
    await assert.rejects(
      acquireInstallLock(lockDir, { timeoutMs: 30, pollMs: 2 }),
      (error) => error.code === "PORACODE_RUNTIME_INSTALL_LOCK_FOREIGN",
      `${name} must fail closed immediately`,
    );
    assert.equal(readFileSync(join(lockDir, "owner"), "utf8"), bytes, `${name} bytes preserved`);
    assert.deepEqual(readdirSync(lockDir), ["owner"], `${name} must not leave residue`);
  }
});

void test("a generation-1 dead owner is reclaimed and new records carry the format gate", async () => {
  const root = tempDir("poracode-cli-dead-generation-");
  const lockDir = join(root, "lock");
  mkdirSync(lockDir, { recursive: true });
  writeFileSync(
    join(lockDir, "owner"),
    `${JSON.stringify({ formatVersion: 1, pid: 2147483647, token: "dead" })}\n`,
  );
  const release = await acquireInstallLock(lockDir, { timeoutMs: 500, pollMs: 5 });
  const owner = readLockOwner(lockDir);
  assert.equal(owner.formatVersion, 1);
  assert.equal(owner.pid, process.pid);
  assert.equal(typeof owner.token, "string");
  release();
  assert.equal(existsSync(lockDir), false);
});

void test("an owner recognizes its own restored lock after a failed publish read", async () => {
  const root = tempDir("poracode-cli-self-recognition-");
  const lockDir = join(root, "lock");
  const originalRename = fs.renameSync;
  const originalStat = fs.statSync;
  let published = false;
  let capturedToken = null;
  let failedOnce = false;
  fs.renameSync = (from, to) => {
    const isPublish = String(from).startsWith(`${lockDir}.new-`) && String(to) === lockDir;
    const result = originalRename(from, to);
    if (isPublish) {
      capturedToken = readLockOwner(lockDir).token;
      published = true;
    }
    return result;
  };
  fs.statSync = (path, ...rest) => {
    if (published && !failedOnce && String(path) === lockDir) {
      failedOnce = true;
      const error = new Error("ENOENT: simulated reclaimer window");
      error.code = "ENOENT";
      throw error;
    }
    return originalStat(path, ...rest);
  };
  syncBuiltinESMExports();
  try {
    const release = await acquireInstallLock(lockDir, { timeoutMs: 1000, pollMs: 5 });
    assert.equal(failedOnce, true, "the post-publish identity read must have failed once");
    assert.equal(readLockOwner(lockDir).token, capturedToken);
    release();
  } finally {
    fs.renameSync = originalRename;
    fs.statSync = originalStat;
    syncBuiltinESMExports();
  }
  assert.equal(existsSync(lockDir), false, "the adopted lock must release cleanly");
});

void test("a displaced generation is never deleted and a lost restore leaves inert residue", async () => {
  const root = tempDir("poracode-cli-third-owner-");
  const lockDir = join(root, "lock");
  mkdirSync(lockDir, { recursive: true });
  writeFileSync(
    join(lockDir, "owner"),
    `${JSON.stringify({ formatVersion: 1, pid: 2147483647, token: "observed-dead" })}\n`,
  );
  const originalRename = fs.renameSync;
  const originalRead = fs.readFileSync;
  let quarantine = null;
  fs.renameSync = (from, to) => {
    if (String(from) === lockDir && String(to).includes(".stale-")) {
      quarantine = String(to);
      const result = originalRename(from, to);
      // A third acquirer takes the vacancy before the identity check.
      fs.mkdirSync(lockDir);
      fs.writeFileSync(
        join(lockDir, "owner"),
        `${JSON.stringify({ formatVersion: 1, pid: process.pid, token: "third-owner" })}\n`,
      );
      return result;
    }
    return originalRename(from, to);
  };
  fs.readFileSync = (path, ...rest) => {
    if (quarantine && String(path) === join(quarantine, "owner")) {
      // Force a record mismatch so the reclaimer attempts the restore into an
      // occupied pathname.
      return `${JSON.stringify({ formatVersion: 1, pid: 2147483647, token: "not-the-observed" })}\n`;
    }
    return originalRead(path, ...rest);
  };
  syncBuiltinESMExports();
  let error = null;
  try {
    await acquireInstallLock(lockDir, { timeoutMs: 80, pollMs: 5 });
  } catch (caught) {
    error = caught;
  } finally {
    fs.renameSync = originalRename;
    fs.readFileSync = originalRead;
    syncBuiltinESMExports();
  }
  assert.equal(error?.code, "PORACODE_RUNTIME_INSTALL_LOCK_TIMEOUT");
  assert.equal(readLockOwner(lockDir).token, "third-owner", "the third owner's lock must survive");
  assert.ok(quarantine !== null && existsSync(quarantine), "the lost restore leaves inert residue");
  assert.deepEqual(lockScratch(root), [basename(quarantine)]);
});

void test("cancellation aborts the lock wait without deleting the holder's lock", async () => {
  const root = tempDir("poracode-cli-cancel-");
  const lockDir = join(root, "lock");
  const release = await acquireInstallLock(lockDir);
  const controller = new AbortController();
  const pending = acquireInstallLock(lockDir, {
    timeoutMs: 60_000,
    pollMs: 5,
    signal: controller.signal,
  });
  await new Promise((done) => setTimeout(done, 10));
  controller.abort();
  await assert.rejects(pending, (error) => error.code === "PORACODE_RUNTIME_INSTALL_CANCELLED");
  assert.ok(existsSync(join(lockDir, "owner")), "the holder's lock must survive a cancelled wait");
  release();
  assert.equal(existsSync(lockDir), false);
});

function runChild(script, args) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [script, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("close", (code) => done({ code, stdout, stderr }));
  });
}

const CHILD_INSTALLER_SOURCE = `
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { acquireInstallLock } from __CACHE_MODULE__;
import { ensureRuntime } from __INSTALL_MODULE__;

const [lockDir, cacheRoot, version, target, tarball, sha256, journal, holdMs] =
  process.argv.slice(2);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const journalLine = (line) => appendFileSync(journal, line + "\\n");

const release = await acquireInstallLock(lockDir, { timeoutMs: 60_000, pollMs: 2 });
journalLine("hold " + process.pid + " " + Date.now());
await sleep(Number(holdMs));
journalLine("end " + process.pid + " " + Date.now());
release();

const runtimeDir = await ensureRuntime({
  version,
  target,
  entry: { url: "https://example.invalid/runtime.tar.gz", sha256 },
  cacheRoot,
  resolveArtifact: async () => {
    journalLine("resolve " + process.pid + " " + Date.now());
    await sleep(80);
    return tarball;
  },
  run: (command, args, options) =>
    command === "npm" ? Buffer.from("") : execFileSync(command, args, options),
});
journalLine("installed " + process.pid + " " + runtimeDir);
`;

void test(
  "real concurrent child installers never overlap ownership and install once",
  { timeout: 120_000 },
  async () => {
    const root = tempDir("poracode-cli-concurrent-");
    const { tarball, sha256: artifactSha } = buildRuntimeTarball(root);
    const cacheRoot = join(root, "cache");
    const journal = join(root, "journal.log");
    writeFileSync(journal, "");
    const childScript = join(root, "child-installer.mjs");
    writeFileSync(
      childScript,
      CHILD_INSTALLER_SOURCE.replace(
        "__CACHE_MODULE__",
        JSON.stringify(pathToFileURL(join(repoRoot, "packages/poracode-cli/lib/cache.mjs")).href),
      ).replace(
        "__INSTALL_MODULE__",
        JSON.stringify(pathToFileURL(join(repoRoot, "packages/poracode-cli/lib/install.mjs")).href),
      ),
    );
    const lockDir = join(cacheRoot, "9.9.9-test-x64.lock");
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        runChild(childScript, [
          lockDir,
          cacheRoot,
          "9.9.9",
          "test-x64",
          tarball,
          artifactSha,
          journal,
          "80",
        ]),
      ),
    );
    for (const result of results) {
      assert.equal(result.code, 0, `child installer failed: ${result.stderr}`);
    }

    const lines = readFileSync(journal, "utf8").trim().split("\n").filter(Boolean);
    const intervals = [];
    for (const line of lines) {
      const [kind, pid, timestamp] = line.split(" ");
      if (kind === "hold") intervals.push({ pid, start: Number(timestamp), end: null });
      else if (kind === "end") {
        const interval = intervals.find((entry) => entry.pid === pid && entry.end === null);
        assert.ok(interval, `end without hold for pid ${pid}`);
        interval.end = Number(timestamp);
      }
    }
    assert.equal(intervals.length, 4, "every child must have held the install lock");
    assert.ok(
      intervals.every((entry) => entry.end !== null),
      "every child must have released the install lock",
    );
    intervals.sort((left, right) => left.start - right.start);
    for (let index = 1; index < intervals.length; index += 1) {
      assert.ok(
        intervals[index - 1].end <= intervals[index].start,
        `overlapping install lock ownership: ${JSON.stringify(intervals)}`,
      );
    }

    const resolves = lines.filter((line) => line.startsWith("resolve "));
    assert.equal(resolves.length, 1, `exactly one installer may resolve the artifact: ${resolves}`);
    const installedDirs = new Set(
      lines
        .filter((line) => line.startsWith("installed "))
        .map((line) => line.split(" ").slice(2).join(" ")),
    );
    assert.equal(
      installedDirs.size,
      1,
      `children must agree on one runtime dir: ${[...installedDirs]}`,
    );
    const ready = readReadyMarker([...installedDirs][0]);
    assert.equal(ready?.tarballSha256, artifactSha);
    assert.deepEqual(
      readdirSync(cacheRoot).filter((name) => name.includes(".stale-") || name.includes(".new-")),
      [],
      "no reclaimer or staging leftovers may remain",
    );
  },
);

const PRODUCTION_INSTALLER_SOURCE = `
import { execFileSync } from "node:child_process";
import { ensureRuntime } from __INSTALL_MODULE__;

const [cacheRoot, version, target, tarball, sha256, resolveDelay] = process.argv.slice(2);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const emit = (event) => process.stdout.write(JSON.stringify(event) + "\\n");

const runtimeDir = await ensureRuntime({
  npm: "npm",
  version,
  target,
  entry: { url: "https://example.invalid/runtime.tar.gz", sha256 },
  cacheRoot,
  resolveArtifact: async () => {
    emit({ event: "resolve", pid: process.pid });
    const delay = Number(resolveDelay);
    if (delay > 0) await sleep(delay);
    return tarball;
  },
  run: (command, args, options) =>
    command === "npm" ? Buffer.from("") : execFileSync(command, args, options),
});
emit({ event: "done", pid: process.pid, runtimeDir });
`;

void test(
  "real installer children at the production poll interval converge on one verified entry",
  { timeout: 180_000 },
  async () => {
    const root = tempDir("poracode-cli-production-poll-");
    const { tarball, sha256: artifactSha } = buildRuntimeTarball(root);
    const cacheRoot = join(root, "cache");
    const lockDir = join(cacheRoot, "9.9.9-test-x64.lock");
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(
      join(lockDir, "owner"),
      `${JSON.stringify({ formatVersion: 1, pid: 2147483647, token: "dead-generation" })}\n`,
    );
    const childScript = join(root, "production-installer.mjs");
    writeFileSync(
      childScript,
      PRODUCTION_INSTALLER_SOURCE.replace(
        "__INSTALL_MODULE__",
        JSON.stringify(pathToFileURL(join(repoRoot, "packages/poracode-cli/lib/install.mjs")).href),
      ),
    );
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        runChild(childScript, [cacheRoot, "9.9.9", "test-x64", tarball, artifactSha, "60"]),
      ),
    );
    for (const result of results) {
      assert.equal(result.code, 0, `child installer failed: ${result.stderr}`);
    }
    const events = results.flatMap((result) =>
      result.stdout
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    );
    const resolves = events.filter((event) => event.event === "resolve");
    assert.equal(
      resolves.length,
      1,
      `exactly one installer may resolve: ${JSON.stringify(resolves)}`,
    );
    const runtimeDirs = new Set(
      events.filter((event) => event.event === "done").map((event) => event.runtimeDir),
    );
    assert.equal(
      runtimeDirs.size,
      1,
      `children must agree on one runtime dir: ${[...runtimeDirs]}`,
    );
    const ready = readReadyMarker([...runtimeDirs][0]);
    assert.equal(ready?.tarballSha256, artifactSha);
    assert.deepEqual(
      readdirSync(cacheRoot).filter(
        (name) =>
          name.includes(".stale-") || name.includes(".new-") || name.startsWith(".staging-"),
      ),
      [],
      "no lock or install scratch may remain",
    );
    assert.equal(existsSync(lockDir), false, "the dead lock must be reclaimed and released");
  },
);

void test("the ready marker refuses an unknown generation and accepts generation 1", () => {
  const root = tempDir("poracode-cli-marker-");
  writeFileSync(
    join(root, ".poracode-runtime.json"),
    `${JSON.stringify({ formatVersion: 2, tarballSha256: "a".repeat(64) })}\n`,
  );
  assert.equal(readReadyMarker(root), null);
  writeFileSync(
    join(root, ".poracode-runtime.json"),
    `${JSON.stringify({ formatVersion: 1, tarballSha256: "a".repeat(64) })}\n`,
  );
  assert.equal(readReadyMarker(root)?.tarballSha256, "a".repeat(64));
});

void test("ensureRuntime sweeps dead install and lock scratch but never live scratch", async () => {
  const root = tempDir("poracode-cli-sweep-");
  const { tarball, sha256: artifactSha } = buildRuntimeTarball(root);
  const cacheRoot = join(root, "cache");
  const deadPid = 2147483647;
  const deadEntries = [
    join(cacheRoot, `.staging-9.9.9-test-x64-${deadPid}-crashed`),
    join(cacheRoot, `9.9.9-test-x64.lock.new-${deadPid}-crashed`),
    join(cacheRoot, `9.9.9-test-x64.lock.stale-${deadPid}-crashed`),
  ];
  const liveEntries = [
    join(cacheRoot, `.staging-9.9.9-test-x64-${process.pid}-live`),
    join(cacheRoot, `9.9.9-test-x64.lock.new-${process.pid}-live`),
    join(cacheRoot, `9.9.9-test-x64.lock.stale-${process.pid}-live`),
  ];
  for (const dir of [...deadEntries, ...liveEntries]) mkdirSync(dir, { recursive: true });
  await ensureRuntime({
    version: "9.9.9",
    target: "test-x64",
    entry: { url: "https://example.invalid/runtime.tar.gz", sha256: artifactSha },
    cacheRoot,
    resolveArtifact: async () => tarball,
    run: hermeticRun,
  });
  for (const dir of deadEntries) assert.equal(existsSync(dir), false, `${dir} must be swept`);
  for (const dir of liveEntries) assert.equal(existsSync(dir), true, `${dir} must be kept`);
  assert.equal(existsSync(join(cacheRoot, "9.9.9-test-x64.lock")), false);
});

void test("an existing entry with no readable generation-1 record fails closed and is preserved", async () => {
  const root = tempDir("poracode-cli-unreadable-cache-");
  const { tarball, sha256: artifactSha } = buildRuntimeTarball(root);
  const cacheRoot = join(root, "cache");
  const entry = { url: "https://example.invalid/runtime.tar.gz", sha256: artifactSha };
  const install = (target) =>
    ensureRuntime({
      version: "9.9.9",
      target,
      entry,
      cacheRoot,
      resolveArtifact: async () => tarball,
      run: hermeticRun,
    });

  const futureDir = join(cacheRoot, "9.9.9", "future-target");
  mkdirSync(futureDir, { recursive: true });
  const futureMarker = `${JSON.stringify({ formatVersion: 2, tarballSha256: "a".repeat(64) })}\n`;
  writeFileSync(join(futureDir, ".poracode-runtime.json"), futureMarker);
  await assert.rejects(install("future-target"), (error) => {
    assert.equal(error.code, "PORACODE_RUNTIME_CACHE_UNREADABLE");
    return true;
  });
  assert.equal(readFileSync(join(futureDir, ".poracode-runtime.json"), "utf8"), futureMarker);

  const markerlessDir = join(cacheRoot, "9.9.9", "markerless-target");
  mkdirSync(markerlessDir, { recursive: true });
  writeFileSync(join(markerlessDir, "junk.txt"), "partial content\n");
  await assert.rejects(
    install("markerless-target"),
    (error) => error.code === "PORACODE_RUNTIME_CACHE_UNREADABLE",
  );
  assert.equal(readFileSync(join(markerlessDir, "junk.txt"), "utf8"), "partial content\n");

  const emptyDir = join(cacheRoot, "9.9.9", "empty-target");
  mkdirSync(emptyDir, { recursive: true });
  const installed = await install("empty-target");
  assert.ok(readReadyMarker(installed), "an empty leftover directory is safely replaced");
});

void test("an unavailable lock never fails or corrupts an install", async () => {
  const root = tempDir("poracode-cli-lock-degrade-");
  const { tarball, sha256: artifactSha } = buildRuntimeTarball(root);
  const cacheRoot = join(root, "cache");
  const entry = { url: "https://example.invalid/runtime.tar.gz", sha256: artifactSha };
  const lockDir = join(cacheRoot, "9.9.9-test-x64.lock");
  const foreignRecord = `${JSON.stringify({ formatVersion: 2, pid: process.pid, token: "future" })}\n`;
  mkdirSync(lockDir, { recursive: true });
  writeFileSync(join(lockDir, "owner"), foreignRecord);
  const installed = await ensureRuntime({
    version: "9.9.9",
    target: "test-x64",
    entry,
    cacheRoot,
    resolveArtifact: async () => tarball,
    run: hermeticRun,
    lock: { timeoutMs: 30, pollMs: 5 },
  });
  assert.ok(readReadyMarker(installed));
  assert.equal(
    readFileSync(join(lockDir, "owner"), "utf8"),
    foreignRecord,
    "the foreign lock is preserved byte-for-byte",
  );
});

void test("a live lock makes ensureRuntime wait, then degrades without failing", async () => {
  const root = tempDir("poracode-cli-lock-live-degrade-");
  const { tarball, sha256: artifactSha } = buildRuntimeTarball(root);
  const cacheRoot = join(root, "cache");
  const lockDir = join(cacheRoot, "9.9.9-test-x64.lock");
  const liveRecord = `${JSON.stringify({ formatVersion: 1, pid: process.pid, token: "other-owner" })}\n`;
  mkdirSync(lockDir, { recursive: true });
  writeFileSync(join(lockDir, "owner"), liveRecord);
  const installed = await ensureRuntime({
    version: "9.9.9",
    target: "test-x64",
    entry: { url: "https://example.invalid/runtime.tar.gz", sha256: artifactSha },
    cacheRoot,
    resolveArtifact: async () => tarball,
    run: hermeticRun,
    lock: { timeoutMs: 30, pollMs: 5 },
  });
  assert.ok(readReadyMarker(installed));
  assert.equal(readFileSync(join(lockDir, "owner"), "utf8"), liveRecord);
});

void test("cancellation aborts ensureRuntime without publishing or deleting the holder's lock", async () => {
  const root = tempDir("poracode-cli-install-cancel-");
  const cacheRoot = join(root, "cache");
  const lockDir = join(cacheRoot, "9.9.9-test-x64.lock");
  const holder = `${JSON.stringify({ formatVersion: 1, pid: process.pid, token: "holder" })}\n`;
  mkdirSync(lockDir, { recursive: true });
  writeFileSync(join(lockDir, "owner"), holder);
  const controller = new AbortController();
  const pending = ensureRuntime({
    version: "9.9.9",
    target: "test-x64",
    entry: { url: "https://example.invalid/runtime.tar.gz", sha256: "a".repeat(64) },
    cacheRoot,
    signal: controller.signal,
    lock: { timeoutMs: 60_000, pollMs: 5 },
  });
  await new Promise((done) => setTimeout(done, 10));
  controller.abort();
  await assert.rejects(pending, (error) => error.code === "PORACODE_RUNTIME_INSTALL_CANCELLED");
  assert.equal(readFileSync(join(lockDir, "owner"), "utf8"), holder);
  assert.equal(existsSync(join(cacheRoot, "9.9.9", "test-x64")), false);
});

void test("downloadArtifact is byte-capped, checksum-verified, and signal-aware", async () => {
  const root = tempDir("poracode-cli-download-");
  const destination = join(root, "runtime.tar.gz");
  const entry = { url: "https://example.invalid/runtime.tar.gz", sha256: "a".repeat(64) };

  const declared = {
    ok: true,
    status: 200,
    headers: { get: (name) => (name === "content-length" ? String(64 * 1024 * 1024) : null) },
    body: null,
    arrayBuffer: async () => Buffer.alloc(0),
  };
  await assert.rejects(
    downloadArtifact(entry, destination, { fetchImpl: async () => declared, maxBytes: 32 }),
    /above the 32-byte limit/u,
  );
  assert.equal(existsSync(destination), false);

  const streamed = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.alloc(16));
        controller.enqueue(Buffer.alloc(16));
        controller.close();
      },
    }),
  );
  await assert.rejects(
    downloadArtifact(entry, destination, { fetchImpl: async () => streamed, maxBytes: 8 }),
    /above the 8-byte limit/u,
  );
  assert.equal(existsSync(destination), false);

  await assert.rejects(
    downloadArtifact(entry, destination, {
      fetchImpl: async () => new Response(Buffer.from("wrong bytes")),
    }),
    (error) => error.code === "PORACODE_ARTIFACT_CHECKSUM_MISMATCH",
  );
  assert.equal(existsSync(destination), false, "a mismatched download must not be left behind");

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    downloadArtifact(entry, destination, {
      signal: controller.signal,
      fetchImpl: async (_url, options) => {
        if (options?.signal?.aborted) throw new Error("aborted by signal");
        return new Response(Buffer.from("unreachable"));
      },
    }),
    (error) => error.code === "PORACODE_RUNTIME_DOWNLOAD_FAILED",
  );
});

void test("ensureRuntime refuses an artifact whose sha256 does not match the manifest", async () => {
  const root = tempDir("poracode-cli-checksum-");
  const { tarball } = buildRuntimeTarball(root);
  await assert.rejects(
    ensureRuntime({
      version: "9.9.9",
      target: "test-x64",
      entry: { url: "https://example.invalid/runtime.tar.gz", sha256: "0".repeat(64) },
      cacheRoot: join(root, "cache"),
      resolveArtifact: async () => tarball,
      run: hermeticRun,
    }),
    (error) => error.code === "PORACODE_ARTIFACT_CHECKSUM_MISMATCH",
  );
});

void test("validateRuntimeArchive refuses traversal and link entries", () => {
  const traversalRun = (command, args) => {
    if (args[0] === "-tzf") return "../escape\nlib/server.cjs\n";
    return "-rw-r--r--  0 0 0 1 Jan  1 00:00 ../escape\n-rw-r--r--  0 0 0 1 Jan  1 00:00 lib/server.cjs\n";
  };
  assert.throws(
    () => validateRuntimeArchive({ tarball: "unused.tar.gz", run: traversalRun }),
    /entry escapes the install directory/u,
  );

  const root = tempDir("poracode-cli-link-");
  mkdirSync(join(root, "stage"), { recursive: true });
  symlinkSync("/etc/hostname", join(root, "stage", "link"));
  const tarball = join(root, "link.tar.gz");
  execFileSync("tar", ["-czf", tarball, "-C", join(root, "stage"), "link"], { stdio: "pipe" });
  assert.throws(
    () => validateRuntimeArchive({ tarball, run: hermeticRun }),
    /link entry is not allowed/u,
  );
});

void test("the ./-prefixed production shape keeps traversal and link entries refused", () => {
  const dottedTraversalRun = (command, args) => {
    if (args[0] === "-tzf") return "./\n./scripts/\n./../escape\nlib/server.cjs\n";
    return (
      "-rw-r--r--  0 0 0 1 Jan  1 00:00 ./\n" +
      "-rw-r--r--  0 0 0 1 Jan  1 00:00 ./scripts/\n" +
      "-rw-r--r--  0 0 0 1 Jan  1 00:00 ./../escape\n" +
      "-rw-r--r--  0 0 0 1 Jan  1 00:00 lib/server.cjs\n"
    );
  };
  assert.throws(
    () => validateRuntimeArchive({ tarball: "unused.tar.gz", run: dottedTraversalRun }),
    /entry escapes the install directory/u,
  );

  const dottedLinkRun = (command, args) => {
    if (args[0] === "-tzf") return "./\n./link\n";
    return "lrwxr-xr-x  0 0 0 0 Jan  1 00:00 ./link -> /etc/hostname\n";
  };
  assert.throws(
    () => validateRuntimeArchive({ tarball: "unused.tar.gz", run: dottedLinkRun }),
    /link entry is not allowed/u,
  );
});

void test("resolveArchiveMembers maps canonical requests to stored spellings and refuses gaps", () => {
  assert.deepEqual(
    resolveArchiveMembers(
      ["./", "./scripts/", "./scripts/a.mjs", "lib/b.cjs"],
      ["scripts/a.mjs", "./lib/b.cjs"],
    ),
    ["./scripts/a.mjs", "lib/b.cjs"],
  );
  assert.deepEqual(
    resolveArchiveMembers(["./scripts/a.mjs", "scripts/a.mjs"], ["scripts/a.mjs"]),
    ["./scripts/a.mjs"],
    "duplicate stored spellings resolve deterministically to the first entry",
  );
  assert.throws(
    () => resolveArchiveMembers(["./lib/x.cjs"], ["../escape"]),
    (error) =>
      error.name === "UnsafeRuntimeArchiveError" && /requested member escapes/u.test(error.message),
    "a requested member is held to the same containment rule as archive entries",
  );
});

/** Member names exactly as the host tar stored them (a directory walk keeps `./`). */
function storedArchiveNames(tarball) {
  return execFileSync("tar", ["-tzf", tarball], { encoding: "utf8" })
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/**
 * A run shim that reproduces GNU tar's extraction contract on any host: a
 * requested member must match the archive's stored spelling verbatim, or the
 * extract fails with "Not found in archive". bsdtar matches canonically, so
 * without this shim the `./`-prefix defect is invisible on a macOS host.
 */
function gnuStrictTarRun(storedNames) {
  return (command, args, options) => {
    if (command === "npm") return Buffer.from("");
    if (command === "tar" && args[0] === "-xzf") {
      const destinationFlag = args.indexOf("-C");
      for (const member of args.slice(destinationFlag + 2)) {
        if (!storedNames.includes(member)) {
          throw new Error(`tar: ${member}: Not found in archive`);
        }
      }
    }
    return execFileSync(command, args, options);
  };
}

void test("extraction resolves members against the archive's stored ./-prefixed spelling", async () => {
  const root = tempDir("poracode-cli-dotted-");
  const { tarball, sha256: artifactSha } = buildRuntimeTarball(root);
  const storedNames = storedArchiveNames(tarball);
  // The production archive shape: a directory walk stores "./"-prefixed names
  // (GNU tar and bsdtar both do), and GNU tar refuses canonical requests.
  assert.ok(
    storedNames.includes("./scripts/server-release-install.mjs"),
    `the fixture must reproduce the ./-prefixed shape: ${storedNames.join(", ")}`,
  );
  const installed = await ensureRuntime({
    version: "9.9.9",
    target: "test-x64",
    entry: { url: "https://example.invalid/runtime.tar.gz", sha256: artifactSha },
    cacheRoot: join(root, "cache"),
    resolveArtifact: async () => tarball,
    run: gnuStrictTarRun(storedNames),
  });
  assert.ok(readFileSync(join(installed, "lib", "server.cjs"), "utf8").includes("stub"));
});

void test("a member missing from the archive fails closed before any extraction", () => {
  const root = tempDir("poracode-cli-member-missing-");
  const stage = join(root, "stage");
  mkdirSync(join(stage, "scripts"), { recursive: true });
  mkdirSync(join(stage, "lib"), { recursive: true });
  cpSync(
    join(repoRoot, "scripts", "server-release-install.mjs"),
    join(stage, "scripts", "server-release-install.mjs"),
  );
  cpSync(
    join(repoRoot, "scripts", "server-host-tools.mjs"),
    join(stage, "scripts", "server-host-tools.mjs"),
  );
  writeFileSync(join(stage, "lib", "server.cjs"), STUB_SERVER);
  writeFileSync(join(stage, "package.json"), "{}\n");
  const tarball = join(root, "runtime.tar.gz");
  execFileSync("tar", ["-czf", tarball, "-C", stage, "."], { stdio: "pipe" });

  const destination = join(root, "bootstrap");
  assert.throws(
    () =>
      extractArchiveMembers({
        tarball,
        destination,
        members: [
          "scripts/server-release-install.mjs",
          "scripts/server-native-overlay.mjs", // not shipped in this artifact
        ],
        names: validateRuntimeArchive({ tarball }),
      }),
    (error) =>
      error.code === "PORACODE_RUNTIME_ARCHIVE_MEMBER_MISSING" &&
      /server-native-overlay\.mjs/u.test(error.message),
  );
  assert.equal(
    existsSync(destination),
    false,
    "resolution must fail before the destination is created",
  );
});

void test("member extraction reuses the validated listing instead of listing the archive again", () => {
  const root = tempDir("poracode-cli-listing-reuse-");
  const { tarball } = buildRuntimeTarball(root);
  const calls = [];
  const countingRun = (command, args, options) => {
    if (/^tar(?:\.exe)?$/iu.test(basename(command))) calls.push(args[0]);
    return execFileSync(command, args, options);
  };
  const names = validateRuntimeArchive({ tarball, run: countingRun });
  assert.deepEqual(calls, ["-tzf", "-tvzf"]);
  const destination = join(root, "bootstrap");
  extractArchiveMembers({
    tarball,
    destination,
    members: [
      "scripts/server-release-install.mjs",
      "scripts/server-host-tools.mjs",
      "scripts/server-native-overlay.mjs",
    ],
    names,
    run: countingRun,
  });
  assert.deepEqual(
    calls.filter((flag) => flag === "-tzf" || flag === "-tvzf"),
    ["-tzf", "-tvzf"],
    "extraction must not list the archive again",
  );
  assert.ok(existsSync(join(destination, "scripts", "server-release-install.mjs")));
});

void test("runCli answers --version and --help without touching the cache", async () => {
  const output = [];
  const stdout = { write: (chunk) => output.push(chunk) };
  assert.equal(await runCli(["--version"], { stdout }), 0);
  assert.equal(output.join(""), `${launcherVersion()}\n`);

  output.length = 0;
  assert.equal(await runCli(["--help"], { stdout }), 0);
  const help = output.join("");
  assert.match(help, /start server \+ open web app/u);
  assert.match(help, /serve or --no-open for server only/u);
  assert.match(help, /poracode pair\|connect.*\[--json\]/u);
  assert.match(help, /--base-dir PATH/u);
  assert.match(help, /poracode auth list\|accounts\|methods\|login\|logout/u);
  assert.match(help, /poracode pairings create/u);
  assert.match(help, /service install\|start\|stop\|restart\|status\|uninstall --prefix PATH/u);
  assert.match(help, /One registration per explicit installed prefix/u);
  assert.match(help, /remove\|unset-env/u);
  assert.match(help, /PORACODE_SERVER_TARBALL/u);
  assert.match(help, /--effective/u);
  assert.match(help, /--prompt-env NAME/u);
  assert.match(help, /--env-stdin/u);
  assert.match(help, /poracode setup/u);
  assert.match(help, /--profile-env/u);
  assert.match(help, /--new-profile ID --driver DRIVER/u);
  assert.match(help, /--profile-config-file JSON/u);
  assert.match(help, /providers list\|catalog\|drivers\|install/u);
  assert.match(help, /not installation\/account status/u);
  assert.match(help, /local-admin v5/u);
  assert.match(help, /scripts supply an explicit ID/u);
  assert.match(help, /--shutdown-drain-deadline-ms/u);
  assert.match(help, /poracode providers configure --help/u);
  assert.match(help, /poracode auth login --help/u);
  assert.match(help, /poracode plugins list\|refresh/u);
  assert.match(help, /poracode plugins catalogs list\|add\|inspect\|refresh\|remove/u);
  assert.match(help, /poracode plugins inspect\|install\|update CATALOG_ID ENTRY/u);
  assert.match(help, /--review-digest SHA256/u);
  assert.match(help, /poracode plugins accounts login PLUGIN --server NAME --label TEXT/u);
  assert.match(help, /poracode mcp auth status\|login\|logout SERVER_ID/u);
  assert.match(help, /Provider logins, plugin service accounts and user MCP OAuth are separate/u);
  assert.match(help, /poracode sessions list/u);
  assert.match(help, /poracode sessions stop THREAD_ID/u);
  assert.match(help, /systemd --user, Windows scheduled task, or macOS launchd/u);
  assert.match(help, /Windows and macOS require a logged-on graphical user/u);
  assert.doesNotMatch(help, /systemd user manager only/u);
  assert.match(help, /poracode mcp list\|inspect/u);
  assert.match(help, /mcp list\|inspect\|enable\|disable\|remove/u);
  assert.match(help, /local-admin v6/u);
  assert.match(help, /mcp add\|configure SERVER_ID/u);
  assert.match(help, /--config-file JSON \| --config-stdin/u);
  assert.match(help, /local-admin v7/u);
  assert.match(help, /refuses a changed target/u);
  assert.match(help, /removal requires typed confirmation or --yes/u);
  assert.match(help, /local-admin v4/u);
  assert.match(help, /completion bash\|zsh\|fish\|powershell/u);
  assert.match(help, /No shell profile is edited/u);
});

void test("resolveRuntimeDir selects the manifest entry and reports offline installs", async () => {
  const root = tempDir("poracode-cli-offline-");
  const { tarball, sha256: artifactSha } = buildRuntimeTarball(root);
  const manifestPath = join(root, "runtime-manifest.json");
  writeFileSync(
    manifestPath,
    `${JSON.stringify({
      formatVersion: 1,
      version: launcherVersion(),
      targets: {
        "test-x64": { url: "https://example.invalid/runtime.tar.gz", sha256: artifactSha },
      },
    })}\n`,
  );
  const env = {
    PORACODE_RUNTIME_TARGET: "test-x64",
    PORACODE_RUNTIME_CACHE_DIR: join(root, "cache"),
  };

  await assert.rejects(
    resolveRuntimeDir({
      env,
      manifestPath,
      installOptions: {
        fetchImpl: async () => {
          throw new Error("network is down");
        },
      },
    }),
    (error) =>
      error.code === "PORACODE_RUNTIME_UNAVAILABLE" &&
      /PORACODE_SERVER_TARBALL/u.test(error.hint ?? ""),
  );

  const installed = await resolveRuntimeDir({
    env,
    manifestPath,
    installOptions: {
      fetchImpl: async () => new Response(readFileSync(tarball)),
      run: hermeticRun,
    },
  });
  assert.ok(readFileSync(join(installed, "lib", "server.cjs"), "utf8").includes("stub"));

  await assert.rejects(
    resolveRuntimeDir({
      env: { ...env, PORACODE_RUNTIME_TARGET: "win32-x64" },
      manifestPath,
    }),
    (error) => error.code === "PORACODE_TARGET_UNSUPPORTED" && /test-x64/u.test(error.hint ?? ""),
  );
});

void test("the local tarball override requires both variables and still verifies bytes", async () => {
  const root = tempDir("poracode-cli-override-");
  const { tarball, sha256: artifactSha } = buildRuntimeTarball(root);
  const output = [];
  await assert.rejects(
    runCli(["doctor"], {
      stdout: { write: (chunk) => output.push(chunk) },
      env: { PORACODE_SERVER_TARBALL: tarball },
    }),
    (error) => error.code === "PORACODE_ARTIFACT_OVERRIDE_INCOMPLETE",
  );
  await assert.rejects(
    runCli(["doctor"], {
      stdout: { write: (chunk) => output.push(chunk) },
      env: {
        PORACODE_SERVER_TARBALL: tarball,
        PORACODE_SERVER_TARBALL_SHA256: "0".repeat(64),
        PORACODE_RUNTIME_TARGET: "test-x64",
        PORACODE_RUNTIME_CACHE_DIR: join(root, "cache"),
      },
    }),
    (error) => error.code === "PORACODE_ARTIFACT_CHECKSUM_MISMATCH",
  );
  assert.equal(artifactSha.length, 64);
});

void test("execServer forwards argv and pins PORACODE_APP_VERSION", async () => {
  const root = tempDir("poracode-cli-exec-");
  const runtimeDir = join(root, "runtime");
  mkdirSync(join(runtimeDir, "lib"), { recursive: true });
  writeFileSync(join(runtimeDir, "lib", "server.cjs"), STUB_SERVER);
  let captured;
  const spawnImpl = (command, args, options) => {
    captured = { command, args, options };
    const child = new EventEmitter();
    child.kill = () => {};
    queueMicrotask(() => child.emit("exit", 0, null));
    return child;
  };
  const code = await execServer({
    runtimeDir,
    args: ["doctor", "--json"],
    version: "9.9.9",
    env: { PATH: process.env.PATH ?? "" },
    spawnImpl,
  });
  assert.equal(code, 0);
  assert.equal(captured.command, process.execPath);
  assert.deepEqual(captured.args.slice(-2), ["doctor", "--json"]);
  assert.equal(captured.options.env.PORACODE_APP_VERSION, "9.9.9");
});

void test("runCli forwards the selected profile to the runtime without forwarding its global flag", async () => {
  const root = tempDir("poracode-cli-profile-");
  const profile = join(root, "profile with spaces");
  const { tarball, sha256: artifactSha } = buildRuntimeTarball(root);
  const env = {
    PORACODE_SERVER_TARBALL: tarball,
    PORACODE_SERVER_TARBALL_SHA256: artifactSha,
    PORACODE_RUNTIME_TARGET: "test-x64",
    PORACODE_RUNTIME_CACHE_DIR: join(root, "cache"),
  };
  let captured;
  const code = await runCli(["auth", "list", "--base-dir", profile, "--json"], {
    env,
    installOptions: { run: hermeticRun, npm: "npm" },
    spawnImpl: (command, args, options) => {
      captured = { command, args, options };
      const child = new EventEmitter();
      child.kill = () => {};
      queueMicrotask(() => child.emit("exit", 0, null));
      return child;
    },
  });
  assert.equal(code, 0);
  assert.deepEqual(captured.args.slice(1), ["auth", "list", "--json"]);
  assert.equal(captured.options.env.PORACODE_BASE_DIR, profile);
  assert.equal(env.PORACODE_BASE_DIR, undefined);
});

void test("launcher cache custody reaches install commands but not foreground servers", async () => {
  const root = tempDir("poracode-cli-custody-");
  const { tarball, sha256: artifactSha } = buildRuntimeTarball(root);
  const env = {
    PORACODE_SERVER_TARBALL: tarball,
    PORACODE_SERVER_TARBALL_SHA256: artifactSha,
    PORACODE_RUNTIME_TARGET: "test-x64",
    PORACODE_RUNTIME_CACHE_DIR: join(root, "cache"),
    PORACODE_LAUNCHER_RUNTIME_ROOT: "stale-parent-value",
  };
  const captured = [];
  const spawnImpl = (_command, _args, options) => {
    captured.push(options.env);
    const child = new EventEmitter();
    child.kill = () => {};
    queueMicrotask(() => child.emit("exit", 0, null));
    return child;
  };
  await runCli(["up", "--local-only"], {
    env,
    installOptions: { run: hermeticRun, npm: "npm" },
    spawnImpl,
  });
  await runCli(["serve"], { env, installOptions: { run: hermeticRun, npm: "npm" }, spawnImpl });
  assert.equal(captured[0].PORACODE_LAUNCHER_RUNTIME_SHA256, artifactSha);
  assert.equal(captured[1].PORACODE_LAUNCHER_RUNTIME_ROOT, undefined);
  assert.equal(captured[1].PORACODE_LAUNCHER_RUNTIME_SHA256, undefined);
});

void test("parseRuntimeManifest reads formats 1 and 2 and pins standalone archives in 2", () => {
  const url = "https://example.invalid/poracode-1.0.0-linux-x64.tar.gz";
  const digest = "a".repeat(64);
  assert.equal(
    parseRuntimeManifest({
      formatVersion: 1,
      version: "1.0.0",
      targets: { x: { url, sha256: digest } },
    }).formatVersion,
    1,
  );
  const standalone = {
    formatVersion: 2,
    version: "1.0.0",
    targets: { "linux-x64": { url, sha256: digest, kind: "standalone", archive: "tar.gz" } },
  };
  assert.equal(parseRuntimeManifest(standalone).formatVersion, 2);
  assert.throws(
    () =>
      parseRuntimeManifest({
        ...standalone,
        targets: { "linux-x64": { url, sha256: digest } },
      }),
    /standalone tar\.gz or zip/u,
  );
});

void test("parseRuntimeManifest rejects malformed manifests", () => {
  assert.throws(
    () => parseRuntimeManifest({ formatVersion: 3, version: "1.0.0", targets: {} }),
    /formatVersion/u,
  );
  assert.throws(
    () => parseRuntimeManifest({ formatVersion: 1, version: "1.0.0", targets: [] }),
    /targets table/u,
  );
  assert.throws(
    () =>
      parseRuntimeManifest({
        formatVersion: 1,
        version: "1.0.0",
        targets: { "linux-x64": { url: "https://example.invalid/a.tgz", sha256: "nope" } },
      }),
    /malformed sha256/u,
  );
});

const posixOnly = { skip: process.platform === "win32" ? "POSIX standalone fixture" : false };

void test(
  "a standalone runtime installs without npm and runs on its bundled Node",
  posixOnly,
  async () => {
    const { hostRuntimeTarget } = await import(
      pathToFileURL(join(repoRoot, "scripts", "server-release-install.mjs")).href
    );
    const root = tempDir("poracode-cli-standalone-");
    const { tarball, sha256: artifactSha } = buildRuntimeTarball(root, {
      version: launcherVersion(),
      standalone: { target: hostRuntimeTarget() },
    });
    let captured;
    const code = await runCli(["doctor", "--json"], {
      env: {
        ...process.env,
        PORACODE_SERVER_TARBALL: tarball,
        PORACODE_SERVER_TARBALL_SHA256: artifactSha,
        PORACODE_RUNTIME_CACHE_DIR: join(root, "cache"),
      },
      installOptions: { npm: join(root, "npm-must-not-run") },
      spawnImpl: (command, args, options) => {
        captured = { command, args, options };
        const child = new EventEmitter();
        child.kill = () => {};
        queueMicrotask(() => child.emit("exit", 0, null));
        return child;
      },
    });
    assert.equal(code, 0);
    const runtimeDir = dirname(dirname(captured.args[0]));
    assert.equal(captured.command, join(runtimeDir, "runtime", "node"));
    assert.deepEqual(captured.args.slice(1), ["doctor", "--json"]);
    assert.ok(existsSync(join(runtimeDir, "standalone.json")));
    assert.equal(existsSync(join(runtimeDir, "node_modules")), false);
  },
);

void test(
  "a format-2 native standalone runtime installs without npm and runs its native binary directly",
  posixOnly,
  async () => {
    const { hostRuntimeTarget } = await import(
      pathToFileURL(join(repoRoot, "scripts", "server-release-install.mjs")).href
    );
    const root = tempDir("poracode-cli-standalone-v2-");
    const version = launcherVersion();
    const target = hostRuntimeTarget();
    const stage = join(root, "stage");
    mkdirSync(join(stage, "lib"), { recursive: true });
    mkdirSync(join(stage, "bin"), { recursive: true });
    mkdirSync(join(stage, "scripts"), { recursive: true });
    writeFileSync(
      join(stage, "package.json"),
      `${JSON.stringify({ name: "poracode-server", version, private: true })}\n`,
    );
    writeFileSync(join(stage, "lib", "server.cjs"), STUB_SERVER);
    const cliBytes = `#!/bin/sh\necho native:$*\n`;
    writeFileSync(join(stage, "bin", "poracode"), cliBytes, { mode: 0o755 });
    const cliSha = createHash("sha256").update(cliBytes).digest("hex");
    writeFileSync(
      join(stage, "standalone.json"),
      `${JSON.stringify({
        formatVersion: 2,
        kind: "poracode-standalone-runtime",
        version,
        target,
        launcher: "bin/poracode",
        runtime: { kind: "native", executable: "bin/poracode", sha256: cliSha },
      })}\n`,
    );
    for (const script of [
      "server-release-install.mjs",
      "server-host-tools.mjs",
      "server-native-overlay.mjs",
    ]) {
      cpSync(join(repoRoot, "scripts", script), join(stage, "scripts", script));
    }
    const tarball = join(root, "standalone-v2.tar.gz");
    execFileSync("tar", ["-czf", tarball, "-C", stage, "."], { stdio: "pipe" });
    const artifactSha = sha256(tarball);
    let captured;
    const code = await runCli(["doctor", "--json"], {
      env: {
        ...process.env,
        PORACODE_SERVER_TARBALL: tarball,
        PORACODE_SERVER_TARBALL_SHA256: artifactSha,
        PORACODE_RUNTIME_CACHE_DIR: join(root, "cache"),
      },
      installOptions: { npm: join(root, "npm-must-not-run") },
      spawnImpl: (command, args, options) => {
        captured = { command, args, options };
        const child = new EventEmitter();
        child.kill = () => {};
        queueMicrotask(() => child.emit("exit", 0, null));
        return child;
      },
    });
    assert.equal(code, 0);
    const runtimeDir = dirname(dirname(captured.command));
    assert.equal(captured.command, join(runtimeDir, "bin", "poracode"));
    assert.deepEqual(captured.args, ["doctor", "--json"]);
    assert.equal(existsSync(join(runtimeDir, "runtime")), false);
    assert.equal(existsSync(join(runtimeDir, "node_modules")), false);
  },
);

void test("standaloneRuntimeSpec and standaloneRuntimeNode validate formats 1 and 2 and fail closed on invalid markers", async () => {
  const { standaloneRuntimeNode, standaloneRuntimeSpec } = await import("../lib/standalone.mjs");
  const runtimeDir = tempDir("poracode-cli-standalone-marker-");
  assert.equal(standaloneRuntimeSpec(runtimeDir), null);
  assert.equal(standaloneRuntimeNode(runtimeDir), null);
  const write = (marker) =>
    writeFileSync(join(runtimeDir, "standalone.json"), `${JSON.stringify(marker)}\n`);

  const validV1 = {
    formatVersion: 1,
    kind: "poracode-standalone-runtime",
    version: "1.2.3",
    target: "linux-x64",
    node: { version: "26.13.0", executable: "runtime/node" },
  };
  write({ ...validV1, formatVersion: 3 });
  assert.throws(() => standaloneRuntimeSpec(runtimeDir), /unknown format/u);
  write({ ...validV1, node: { version: "26.13.0", executable: "../node" } });
  assert.throws(() => standaloneRuntimeNode(runtimeDir), /node executable path/u);
  write(validV1);
  assert.throws(() => standaloneRuntimeNode(runtimeDir), /node executable missing/u);
  mkdirSync(join(runtimeDir, "runtime"));
  writeFileSync(join(runtimeDir, "runtime", "node"), "");
  assert.throws(() => standaloneRuntimeNode(runtimeDir, { version: "9.9.9" }), /version mismatch/u);
  assert.equal(
    standaloneRuntimeNode(runtimeDir, { version: "1.2.3", target: "linux-x64" }),
    join(runtimeDir, "runtime", "node"),
  );
  assert.deepEqual(standaloneRuntimeSpec(runtimeDir, { version: "1.2.3", target: "linux-x64" }), {
    kind: "node",
    executable: join(runtimeDir, "runtime", "node"),
  });

  const validV2 = {
    formatVersion: 2,
    kind: "poracode-standalone-runtime",
    version: "2.2.0",
    target: "linux-x64",
    launcher: "bin/poracode",
    runtime: { kind: "native", executable: "bin/poracode", sha256: "a".repeat(64) },
  };
  write({ ...validV2, runtime: { ...validV2.runtime, executable: "../bin/poracode" } });
  assert.throws(() => standaloneRuntimeSpec(runtimeDir), /native executable path/u);
  write({ ...validV2, runtime: { ...validV2.runtime, sha256: "short" } });
  assert.throws(() => standaloneRuntimeSpec(runtimeDir), /native executable digest/u);
  write(validV2);
  assert.throws(() => standaloneRuntimeSpec(runtimeDir), /native executable missing/u);
  mkdirSync(join(runtimeDir, "bin"));
  writeFileSync(join(runtimeDir, "bin", "poracode"), "");
  assert.equal(standaloneRuntimeNode(runtimeDir, { version: "2.2.0", target: "linux-x64" }), null);
  assert.deepEqual(standaloneRuntimeSpec(runtimeDir, { version: "2.2.0", target: "linux-x64" }), {
    kind: "native",
    executable: join(runtimeDir, "bin", "poracode"),
  });
});

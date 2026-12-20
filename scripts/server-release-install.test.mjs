import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  assertSafeTarballEntries,
  extractServerTarball,
  installServerRelease,
  npmInstallRuntimeDependencies,
  readStandaloneRuntimeMarker,
  RUNTIME_NPM_INSTALL_ARGS,
  RUNTIME_NPM_INSTALL_ARGS_IGNORE_SCRIPTS,
  StandaloneRuntimeError,
  standaloneNodeExecutable,
  standaloneRuntimeExecutable,
  UnsafeServerTarballError,
  writeCurrentSymlink,
} from "./server-release-install.mjs";
import { runtimePlatformKey } from "./server-native-overlay.mjs";

const tempDirs = [];
after(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

void test("assertSafeTarballEntries refuses traversal paths", () => {
  assert.throws(() => assertSafeTarballEntries(["../escape"], []), UnsafeServerTarballError);
  assert.throws(() => assertSafeTarballEntries(["/absolute"], []), UnsafeServerTarballError);
  assert.throws(() => assertSafeTarballEntries(["a/../../b"], []), UnsafeServerTarballError);
  assert.doesNotThrow(() => assertSafeTarballEntries(["lib/server.cjs", "./resources/"], []));
});

void test("assertSafeTarballEntries refuses link entries", () => {
  assert.throws(
    () =>
      assertSafeTarballEntries(["link"], ["lrwxrwxrwx 0 0 0 0 Jan 1 00:00 link -> /etc/passwd"]),
    /link entry is not allowed/u,
  );
  assert.throws(
    () =>
      assertSafeTarballEntries(
        ["hard"],
        ["hrw-r--r-- 0 0 0 0 Jan 1 00:00 hard link to lib/server.cjs"],
      ),
    /link entry is not allowed/u,
  );
});

void test("extractServerTarball refuses a real archive carrying a symlink", () => {
  const root = tempDir("poracode-release-link-");
  mkdirSync(join(root, "stage"), { recursive: true });
  symlinkSync("/etc/hostname", join(root, "stage", "escape-link"));
  const tarball = join(root, "link.tar.gz");
  execFileSync("tar", ["-czf", tarball, "-C", join(root, "stage"), "escape-link"], {
    stdio: "pipe",
  });
  assert.throws(
    () => extractServerTarball({ tarball, destination: join(root, "out") }),
    UnsafeServerTarballError,
  );
  assert.equal(existsSync(join(root, "out", "escape-link")), false);
});

void test("installServerRelease extracts, applies the overlay, and skips npm when asked", () => {
  const root = tempDir("poracode-release-install-");
  const stage = join(root, "stage");
  mkdirSync(join(stage, "lib"), { recursive: true });
  mkdirSync(join(stage, "resources", "wsl-helpers"), { recursive: true });
  writeFileSync(join(stage, "package.json"), '{"name":"poracode-server","version":"1.0.0"}\n');
  writeFileSync(join(stage, "lib", "server.cjs"), "module.exports = {};\n");
  writeFileSync(join(stage, "resources", "wsl-helpers", "README.md"), "helpers\n");
  const tarball = join(root, "runtime.tar.gz");
  execFileSync("tar", ["-czf", tarball, "-C", stage, "."], { stdio: "pipe" });

  const releaseDir = join(root, "release");
  const result = installServerRelease({ tarball, releaseDir, skipNpmInstall: true });
  assert.equal(result.releaseDir, releaseDir);
  assert.equal(result.overlayApplied, false);
  assert.equal(
    readFileSync(join(releaseDir, "lib", "server.cjs"), "utf8"),
    "module.exports = {};\n",
  );

  const commands = [];
  installServerRelease({
    tarball,
    releaseDir: join(root, "release-npm"),
    npmResolution: { platform: "linux" },
    run: (command, args, options) => {
      commands.push({ command, args: [...args], cwd: options?.cwd });
      return Buffer.from("");
    },
  });
  assert.deepEqual(
    commands.filter((entry) => entry.command === "npm"),
    [
      {
        command: "npm",
        args: [...RUNTIME_NPM_INSTALL_ARGS_IGNORE_SCRIPTS],
        cwd: join(root, "release-npm"),
      },
    ],
  );
});

void test("installServerRelease installs with --ignore-scripts before applying the native overlay", () => {
  // D4 keeps the overlay-first order with the shared array; the launcher/prefix
  // contract must not change that array, only add the explicit flag.
  assert.ok(!RUNTIME_NPM_INSTALL_ARGS.includes("--ignore-scripts"));
  assert.ok(RUNTIME_NPM_INSTALL_ARGS_IGNORE_SCRIPTS.includes("--ignore-scripts"));

  const root = tempDir("poracode-release-overlay-");
  const hostTarget = `${runtimePlatformKey()}-${process.arch}`;
  const stage = join(root, "stage");
  mkdirSync(join(stage, "lib"), { recursive: true });
  mkdirSync(join(stage, "native-overlay"), { recursive: true });
  writeFileSync(
    join(stage, "package.json"),
    '{"name":"poracode-server","version":"1.0.0","dependencies":{"zod":"4.0.0"}}\n',
  );
  writeFileSync(join(stage, "lib", "server.cjs"), "module.exports = {};\n");
  writeFileSync(
    join(stage, "native-overlay", "overlay.json"),
    `${JSON.stringify({
      formatVersion: 1,
      hostTarget,
      targets: [hostTarget],
    })}\n`,
  );
  const tarball = join(root, "runtime.tar.gz");
  execFileSync("tar", ["-czf", tarball, "-C", stage, "."], { stdio: "pipe" });

  const releaseDir = join(root, "release");
  const npmCalls = [];
  const result = installServerRelease({
    tarball,
    releaseDir,
    npmResolution: { platform: "linux" },
    run: (command, args, options) => {
      if (command !== "npm") return execFileSync(command, args, options);
      npmCalls.push([...args]);
      return Buffer.from("");
    },
  });
  assert.equal(result.overlayApplied, true);
  assert.deepEqual(npmCalls, [[...RUNTIME_NPM_INSTALL_ARGS_IGNORE_SCRIPTS]]);
});

void test("extractServerTarball drives the resolved Windows bsdtar for every tar call", () => {
  const root = tempDir("poracode-release-win-tar-");
  const calls = [];
  const run = (command, args) => {
    calls.push([command, ...args]);
    return args[0] === "-tzf" ? "lib/server.cjs\n" : args[0] === "-tvzf" ? "-rw-r--r-- lib\n" : "";
  };
  extractServerTarball({
    tarball: "C:\\dl\\server.tar.gz",
    destination: join(root, "out"),
    run,
    tarResolution: {
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      exists: () => true,
    },
  });
  assert.deepEqual(
    calls.map((call) => call[0]),
    Array(3).fill("C:\\Windows\\System32\\tar.exe"),
  );
  assert.deepEqual(calls[2].slice(1), ["-xzf", "C:\\dl\\server.tar.gz", "-C", join(root, "out")]);
});

void test("extractServerTarball adds --force-local for a GNU tar on Windows", () => {
  const root = tempDir("poracode-release-win-gnu-");
  const calls = [];
  extractServerTarball({
    tarball: "C:\\dl\\server.tar.gz",
    destination: join(root, "out"),
    run: (command, args) => {
      calls.push([command, ...args]);
      return args.includes("-tzf") ? "lib/server.cjs\n" : args.includes("-tvzf") ? "-rw lib\n" : "";
    },
    tarResolution: {
      platform: "win32",
      env: {},
      exists: () => false,
      run: () => "tar (GNU tar) 1.35",
    },
  });
  for (const call of calls) assert.equal(call[1], "--force-local");
});

void test("an explicit tar override is used verbatim", () => {
  const root = tempDir("poracode-release-tar-override-");
  const commands = [];
  extractServerTarball({
    tarball: "x.tar.gz",
    destination: join(root, "out"),
    tar: "/custom/tar",
    run: (command, args) => {
      commands.push(command);
      return args.includes("-tzf") ? "a\n" : args.includes("-tvzf") ? "-rw a\n" : "";
    },
  });
  assert.deepEqual(commands, ["/custom/tar", "/custom/tar", "/custom/tar"]);
});

void test("npmInstallRuntimeDependencies runs node + npm-cli.js on Windows", () => {
  const calls = [];
  const cli = "C:\\node\\node_modules\\npm\\bin\\npm-cli.js";
  npmInstallRuntimeDependencies("C:\\rel", {
    ignoreScripts: true,
    run: (command, args, options) => calls.push({ command, args, options }),
    npmResolution: {
      platform: "win32",
      execPath: "C:\\node\\node.exe",
      env: {},
      exists: (path) => path === cli,
    },
  });
  assert.equal(calls[0].command, "C:\\node\\node.exe");
  assert.deepEqual(calls[0].args, [cli, ...RUNTIME_NPM_INSTALL_ARGS_IGNORE_SCRIPTS]);
  assert.equal(calls[0].options.shell, undefined);
  assert.equal(calls[0].options.cwd, "C:\\rel");
});

void test("npmInstallRuntimeDependencies uses a validated shell only for the npm.cmd fallback", () => {
  const calls = [];
  npmInstallRuntimeDependencies("C:\\rel", {
    run: (command, args, options) => calls.push({ command, args, options }),
    npmResolution: { platform: "win32", execPath: "C:\\n\\node.exe", env: {}, exists: () => false },
  });
  assert.equal(calls[0].command, "npm.cmd");
  assert.equal(calls[0].options.shell, true);
});

void test("an explicit npm override is used verbatim without a shell", () => {
  const calls = [];
  npmInstallRuntimeDependencies("/rel", {
    npm: "/custom/npm",
    run: (command, args, options) => calls.push({ command, options }),
  });
  assert.equal(calls[0].command, "/custom/npm");
  assert.equal(calls[0].options.shell, undefined);
});

void test("writeCurrentSymlink replaces a POSIX link and creates a Windows junction on win32", () => {
  const prefix = tempDir("poracode-current-link-");
  mkdirSync(join(prefix, "releases", "a"), { recursive: true });
  mkdirSync(join(prefix, "releases", "b"), { recursive: true });
  writeCurrentSymlink(prefix, join(prefix, "releases", "a"));
  writeCurrentSymlink(prefix, join(prefix, "releases", "b"));
  assert.equal(
    readlinkSync(join(prefix, "current")),
    process.platform === "win32" ? join(prefix, "releases", "b") : join("releases", "b"),
  );

  const calls = [];
  writeCurrentSymlink("C:\\p", "C:\\p\\releases\\b", {
    platform: "win32",
    rm: () => {},
    symlink: (...args) => calls.push(args),
  });
  assert.deepEqual(calls, [["C:\\p\\releases\\b", join("C:\\p", "current"), "junction"]]);
});

void test("writeCurrentSymlink rides out a transient lock on the old link", () => {
  let removals = 0;
  writeCurrentSymlink("C:\\p", "C:\\p\\releases\\b", {
    platform: "win32",
    retry: { sleep: () => {} },
    rm: () => {
      removals += 1;
      if (removals < 3) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    },
    symlink: () => {},
  });
  assert.equal(removals, 3);
});

void test("extractServerTarball refuses a link entry in a CRLF bsdtar listing", () => {
  const root = tempDir("poracode-release-crlf-");
  const run = (_command, args) =>
    args[0] === "-tzf"
      ? "lib/server.cjs\r\nlib/evil\r\n"
      : args[0] === "-tvzf"
        ? "-rw-r--r--  0 u g 1 Jan  1 00:00 lib/server.cjs\r\nlrwxr-xr-x  0 u g 0 Jan  1 00:00 lib/evil -> /etc\r\n"
        : "";
  assert.throws(
    () =>
      extractServerTarball({
        tarball: "C:\\dl\\server.tar.gz",
        destination: join(root, "out"),
        run,
        tarResolution: {
          platform: "win32",
          env: { SystemRoot: "C:\\Windows" },
          exists: () => true,
        },
      }),
    /link/iu,
  );
});

void test("archive listings are not capped at the 1 MiB exec buffer", async () => {
  // A standalone archive carries tens of thousands of node_modules entries;
  // its listing is several MiB, which execFileSync's default buffer rejects.
  const { ARCHIVE_LISTING_MAX_BUFFER } = await import("./server-release-install.mjs");
  const { validateRuntimeArchive } = await import("../packages/poracode-cli/lib/archive.mjs");
  assert.ok(ARCHIVE_LISTING_MAX_BUFFER >= 64 * 1024 * 1024);
  const listings = [];
  const run = (command, args, options = {}) => {
    if (args.some((arg) => /^-t/u.test(arg))) listings.push(options.maxBuffer);
    if (args.includes("-tzf")) return Buffer.from("./\n./lib/server.cjs\n");
    if (args.includes("-tvzf"))
      return Buffer.from("-rw-r--r--  0 0 0 1 Jan 1 00:00 ./lib/server.cjs\n");
    return Buffer.from("");
  };
  const root = tempDir("poracode-release-listing-");
  extractServerTarball({
    tarball: join(root, "a.tar.gz"),
    destination: join(root, "out"),
    tar: "tar",
    run,
  });
  validateRuntimeArchive({ tarball: join(root, "a.tar.gz"), tar: "tar", run });
  assert.deepEqual(listings, Array(4).fill(ARCHIVE_LISTING_MAX_BUFFER));
});

void test("readStandaloneRuntimeMarker supports format-2 native and legacy format-1 while failing closed on future formats", () => {
  const root = tempDir("poracode-release-marker-");
  assert.equal(readStandaloneRuntimeMarker(root), null);

  // Format 2 native marker
  const nativeMarker = {
    formatVersion: 2,
    kind: "poracode-standalone-runtime",
    version: "2.2.0",
    target: "linux-x64",
    launcher: "bin/poracode",
    runtime: { kind: "native", executable: "bin/poracode", sha256: "a".repeat(64) },
  };
  writeFileSync(join(root, "standalone.json"), `${JSON.stringify(nativeMarker)}\n`);
  const parsedNative = readStandaloneRuntimeMarker(root);
  assert.equal(parsedNative.formatVersion, 2);
  assert.equal(standaloneNodeExecutable(root, parsedNative), null);
  assert.deepEqual(standaloneRuntimeExecutable(root, parsedNative), {
    kind: "native",
    path: join(root, "bin", "poracode"),
  });

  // Legacy format 1 marker
  const legacyMarker = {
    formatVersion: 1,
    kind: "poracode-standalone-runtime",
    version: "2.1.0",
    target: "linux-x64",
    node: { version: "26.13.0", executable: "runtime/node" },
  };
  writeFileSync(join(root, "standalone.json"), `${JSON.stringify(legacyMarker)}\n`);
  const parsedLegacy = readStandaloneRuntimeMarker(root);
  assert.equal(parsedLegacy.formatVersion, 1);
  assert.equal(standaloneNodeExecutable(root, parsedLegacy), join(root, "runtime", "node"));
  assert.deepEqual(standaloneRuntimeExecutable(root, parsedLegacy), {
    kind: "node",
    path: join(root, "runtime", "node"),
  });

  // Future / escaping / missing digest fail closed
  for (const invalid of [
    { ...nativeMarker, formatVersion: 3 },
    {
      ...nativeMarker,
      runtime: { kind: "native", executable: "../bin/poracode", sha256: "a".repeat(64) },
    },
    { ...nativeMarker, runtime: { kind: "native", executable: "bin/poracode", sha256: "bad" } },
    { ...legacyMarker, node: { version: "26.13.0", executable: "../runtime/node" } },
  ]) {
    writeFileSync(join(root, "standalone.json"), `${JSON.stringify(invalid)}\n`);
    assert.throws(() => readStandaloneRuntimeMarker(root), StandaloneRuntimeError);
  }
});

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { prepareDesktopCli } from "./prepare-desktop-cli.mjs";
import { SSH_RUNTIME_MANIFEST_VERSION } from "../src/shared/sshRuntimeManifest.ts";
import { transformRuntimeClosure } from "./runtime-closure.mjs";
import { resolveBundledWebClientDir } from "../src/shared/host/remote/bundledWebClient.ts";
import { buildElectronBuilderConfig, verifyDesktopPtyTargets } from "./build-desktop-artifact.mjs";
import { parse as parseYaml } from "yaml";
import { PLATFORM_PATTERNS } from "../website/src/lib/releases.ts";
import {
  DESKTOP_CLI_MANIFEST_VERSION,
  readDesktopBundle,
  readSelectedDesktopBundle,
} from "../packages/poracode-cli/lib/desktopBundle.mjs";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const scratch = join(repoRoot, "tmp");
const roots = [];
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

void test("Windows packaging includes the verified owner for Windows and omits it on macOS", () => {
  const config = parseYaml(buildElectronBuilderConfig("branded", "win", true));
  assert(
    config.extraResources.some(
      (entry) => entry.from === "resources/pty-job-owner" && entry.to === "pty-job-owner",
    ),
  );
  const without = parseYaml(buildElectronBuilderConfig("branded", "mac", false));
  assert(!without.extraResources.some((entry) => entry.from === "resources/pty-job-owner"));
});

void test("Windows packaging requires the exact helper for every selected architecture", () => {
  const root = temporaryRoot();
  const ownerRoot = join(root, "pty-job-owner");
  mkdirSync(join(ownerRoot, "win32-x64"), { recursive: true });
  const bytes = Buffer.alloc(512);
  bytes.writeUInt16LE(0x5a4d, 0);
  bytes.writeUInt32LE(64, 0x3c);
  bytes.writeUInt32LE(0x00004550, 64);
  bytes.writeUInt16LE(0x8664, 68);
  bytes.writeUInt16LE(240, 84);
  bytes.writeUInt16LE(0x20b, 88);
  bytes.writeUInt16LE(2, 156);
  writeFileSync(join(ownerRoot, "win32-x64/poracode-pty-job-owner.exe"), bytes);
  const manifest = {
    formatVersion: 1,
    protocolVersion: 1,
    helperVersion: "1.0.0",
    sourceSha256: "a".repeat(64),
    targets: {
      "win32-x64": {
        relativePath: "win32-x64/poracode-pty-job-owner.exe",
        bytes: bytes.length,
        sha256: sha256(bytes),
      },
    },
  };
  const manifestPath = join(ownerRoot, "manifest.json");
  writeFileSync(manifestPath, JSON.stringify(manifest));
  verifyDesktopPtyTargets(root, ["x64"]);
  assert.throws(() => verifyDesktopPtyTargets(root, ["x64", "arm64"]), /win32-arm64/);
  assert.deepEqual(JSON.parse(readFileSync(manifestPath, "utf8")), manifest);
  mkdirSync(join(ownerRoot, "win32-arm64"));
  const arm = Buffer.from(bytes);
  arm.writeUInt16LE(0xaa64, 68);
  writeFileSync(join(ownerRoot, "win32-arm64/poracode-pty-job-owner.exe"), arm);
  manifest.targets["win32-arm64"] = {
    relativePath: "win32-arm64/poracode-pty-job-owner.exe",
    bytes: arm.length,
    sha256: sha256(arm),
  };
  writeFileSync(manifestPath, JSON.stringify(manifest));
  verifyDesktopPtyTargets(root, ["x64", "arm64"]);
});
after(() => {
  for (const root of roots) {
    assert.ok(resolve(root).startsWith(`${resolve(scratch)}${sep}`));
    rmSync(root, { recursive: true, force: true });
  }
});

function temporaryRoot() {
  mkdirSync(scratch, { recursive: true });
  const root = realpathSync.native(mkdtempSync(join(scratch, "desktop cli fixture-")));
  roots.push(root);
  return root;
}

const PROGRAMS = {
  darwin: "cli/darwin-universal/poracode-cli",
  linux: "cli/linux-x64/poracode-cli",
  win32: "cli/win32-x64/poracode-cli.exe",
};
const EXECUTABLES = {
  darwin: ["Poracode", "Poracode Nightly"],
  linux: ["poracode-desktop", "poracode-nightly-desktop"],
  win32: ["Poracode.exe", "Poracode Nightly.exe"],
};

/** A stage and the installed package that its resources make. */
function fixture(platform = "win32", channel = "stable") {
  const root = temporaryRoot();
  const stageRoot = join(root, "stage");
  const program = PROGRAMS[platform];
  mkdirSync(join(stageRoot, "resources", dirname(program)), { recursive: true });
  writeFileSync(join(stageRoot, "resources", program), "owned native program\n", { mode: 0o755 });
  const prepared = prepareDesktopCli({ stageRoot, appVersion: "2.0.0", platform, arch: "x64" });
  const executableName = EXECUTABLES[platform][channel === "nightly" ? 1 : 0];
  const manifest = prepared.writeManifest({ channel, executableName });
  const contents =
    platform === "darwin" ? join(root, "Selected.app", "Contents") : join(root, "selected install");
  const resources = join(contents, platform === "darwin" ? "Resources" : "resources");
  cpSync(join(stageRoot, "resources"), resources, { recursive: true });
  const executable = join(contents, ...(platform === "darwin" ? ["MacOS"] : []), executableName);
  mkdirSync(dirname(executable), { recursive: true });
  writeFileSync(executable, "owned executable fixture\n");
  return { root, stageRoot, prepared, manifest, resources, executable, platform, channel };
}

void test("Linux packages include both the verified CLI and a separate GUI executable", () => {
  const config = parseYaml(buildElectronBuilderConfig("branded", "linux", false));
  assert.equal(config.linux.executableName, "poracode-desktop");
  assert.equal(config.appImage.artifactName, "Poracode-Linux-${arch}.${ext}");
  assert.match(
    config.appImage.artifactName.replace("${arch}", "x86_64").replace("${ext}", "AppImage"),
    PLATFORM_PATTERNS["linux-x64"],
  );
  assert.match(
    config.appImage.artifactName.replace("${arch}", "arm64").replace("${ext}", "AppImage"),
    PLATFORM_PATTERNS["linux-arm64"],
  );
  assert.match(
    config.linux.artifactName
      .replace("${version}", "2.0.0")
      .replace("${arch}", "x64")
      .replace("${ext}", "pacman"),
    PLATFORM_PATTERNS["linux-pacman-x64"],
  );
  assert.match(
    config.linux.artifactName
      .replace("${version}", "2.0.0")
      .replace("${arch}", "aarch64")
      .replace("${ext}", "pacman"),
    PLATFORM_PATTERNS["linux-pacman-arm64"],
  );
  assert(config.extraResources.some((entry) => entry.from === "resources/desktop-cli"));
  for (const channel of ["stable", "nightly"]) {
    const bundle = readDesktopBundle(fixture("linux", channel).resources);
    assert.equal(bundle.platform, "linux");
    assert.equal(bundle.commandName, channel === "nightly" ? "poracode-next" : "poracode");
  }
});

void test("the actual AppImage updater preserves the CLI's stable image path", () => {
  if (process.platform === "win32") return;
  const require = createRequire(import.meta.url);
  const { AppImageUpdater } = require("electron-updater/out/AppImageUpdater");
  const root = temporaryRoot();
  const config = parseYaml(buildElectronBuilderConfig("branded", "linux", false));
  const filename = config.appImage.artifactName
    .replace("${arch}", "x64")
    .replace("${ext}", "AppImage");
  const installed = join(root, filename);
  const downloaded = join(root, "download", filename);
  mkdirSync(dirname(downloaded));
  writeFileSync(installed, "old image");
  writeFileSync(downloaded, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const previous = process.env.APPIMAGE;
  try {
    process.env.APPIMAGE = installed;
    const renamed = [];
    assert.equal(
      AppImageUpdater.prototype.doInstall.call(
        { installerPath: downloaded, emit: (...args) => renamed.push(args) },
        { isForceRunAfter: false },
      ),
      true,
    );
    assert.equal(readFileSync(installed, "utf8"), "#!/bin/sh\nexit 0\n");
    assert.deepEqual(renamed, []);
  } finally {
    if (previous === undefined) delete process.env.APPIMAGE;
    else process.env.APPIMAGE = previous;
  }
});

void test("every desktop package carries the native command and no Node command", () => {
  for (const [platform, target] of [
    ["mac", "darwin-universal"],
    ["linux", "linux-${arch}"],
    ["win", "win32-x64"],
  ]) {
    for (const arch of [undefined, "x64", "arm64"]) {
      const config = parseYaml(buildElectronBuilderConfig("branded", platform, undefined, arch));
      assert.deepEqual(
        config.extraResources.filter((entry) =>
          /^resources\/(?:cli|desktop-cli)\b/u.test(entry.from),
        ),
        [
          { from: "resources/desktop-cli", to: "desktop-cli", filter: ["**/*"] },
          { from: `resources/cli/${target}`, to: `cli/${target}`, filter: ["**/*"] },
        ],
      );
      assert.ok(
        ![...config.files, ...config.asarUnpack].some((file) => file.includes("cli-runtime")),
      );
    }
  }
});

void test("macOS signs the native command like the other helpers", () => {
  for (const presigned of ["", "1"]) {
    const previous = process.env.PORACODE_PRESIGNED_EXECD;
    process.env.PORACODE_PRESIGNED_EXECD = presigned;
    try {
      const { mac } = parseYaml(buildElectronBuilderConfig("branded", "mac"));
      assert.equal(mac.hardenedRuntime, true);
      const program = "/tmp/Poracode.app/Contents/Resources/cli/darwin-universal/poracode-cli";
      assert.ok(!(mac.signIgnore ?? []).some((pattern) => new RegExp(pattern, "u").test(program)));
    } finally {
      if (previous === undefined) delete process.env.PORACODE_PRESIGNED_EXECD;
      else process.env.PORACODE_PRESIGNED_EXECD = previous;
    }
  }
});

void test("ships the terminal UI manifest only when it was staged, and checks its format", () => {
  const input = fixture("linux");
  assert.equal(input.prepared.includeTuiManifest, false);
  const entry = { from: "resources/tui/manifest.json", to: "tui/manifest.json" };
  const resources = (includeTuiManifest) =>
    parseYaml(
      buildElectronBuilderConfig("branded", "linux", false, "x64", true, { includeTuiManifest }),
    ).extraResources.filter(({ from }) => from.startsWith("resources/tui"));
  assert.deepEqual(resources(false), []);
  assert.deepEqual(resources(true), [entry]);
  const options = {
    stageRoot: input.stageRoot,
    appVersion: "2.0.0",
    platform: "linux",
    arch: "x64",
  };
  mkdirSync(join(input.stageRoot, "resources/tui"));
  const path = join(input.stageRoot, entry.from);
  writeFileSync(path, JSON.stringify({ formatVersion: 1 }));
  assert.equal(prepareDesktopCli(options).includeTuiManifest, true);
  writeFileSync(path, JSON.stringify({ formatVersion: 2 }));
  assert.throws(() => prepareDesktopCli(options), /Invalid TUI manifest/u);
});

void test("fails the stage when the native program was not prepared", () => {
  const stageRoot = temporaryRoot();
  const options = { stageRoot, appVersion: "2.0.0", platform: "linux", arch: "arm64" };
  const missing = /resources\/cli\/linux-arm64\/poracode-cli\. Run node scripts\/prepare-cli\.mjs/u;
  assert.throws(() => prepareDesktopCli(options), missing);
  const folder = join(stageRoot, "resources/cli/linux-arm64");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "poracode-cli"), "");
  assert.throws(() => prepareDesktopCli(options), missing);
  assert.ok(!existsSync(join(stageRoot, "resources/desktop-cli")));
});

void test("stages the version 2 manifest with the launcher as its only file", () => {
  for (const [platform, launcher] of [
    ["darwin", "poracode-next"],
    ["linux", "poracode-next"],
    ["win32", "poracode-next.cmd"],
  ]) {
    const input = fixture(platform, "nightly");
    const bytes = readFileSync(join(input.prepared.helperDir, launcher));
    assert.deepEqual(input.manifest, {
      formatVersion: 2,
      runtime: "native",
      platform,
      channel: "nightly",
      commandName: "poracode-next",
      appVersion: "2.0.0",
      executableName: EXECUTABLES[platform][1],
      program: PROGRAMS[platform],
      files: [{ path: `desktop-cli/${launcher}`, bytes: bytes.length, sha256: sha256(bytes) }],
    });
    assert.deepEqual(readdirSync(input.prepared.helperDir).toSorted(), ["manifest.json", launcher]);
    assert.match(bytes.toString(), /^(?:rem|#) poracode-desktop-cli-v2\r?$/mu);
    assert.doesNotMatch(bytes.toString(), /ELECTRON|NODE|\benv\b|bootstrap/u);
    const bundle = readDesktopBundle(input.resources);
    assert.equal(bundle.programPath, join(input.resources, PROGRAMS[platform]));
    // Signing changes the program after staging.
    writeFileSync(bundle.programPath, "signed native program");
    readDesktopBundle(input.resources);
  }
});

void test("the native program and the manifest agree on the format", () => {
  const source = readFileSync(join(repoRoot, "blood-helpers/poracode-cli/desktop.blood"), "utf8");
  assert.match(
    source,
    new RegExp(`pub const DESKTOP_MANIFEST: u64 = ${DESKTOP_CLI_MANIFEST_VERSION}\\b`, "u"),
  );
  assert.match(
    readFileSync(join(repoRoot, "packages/poracode-cli/lib/desktopBundle.d.mts"), "utf8"),
    new RegExp(`readonly formatVersion: ${DESKTOP_CLI_MANIFEST_VERSION};`, "u"),
  );
});

void test("the POSIX launcher finds the program through links and forwards everything", () => {
  if (process.platform === "win32") return;
  for (const platform of ["darwin", "linux"]) {
    const input = fixture(platform);
    const program = join(input.resources, PROGRAMS[platform]);
    writeFileSync(
      program,
      '#!/bin/sh\nprintf "program=%s\\n" "$0"\nfor argument in "$@"; do printf "<%s>\\n" "$argument"; done\ncat\nexit 7\n',
    );
    chmodSync(program, 0o755);
    const bin = join(input.root, "user bin");
    mkdirSync(bin);
    // The registered command, and a relative link to it.
    symlinkSync(join(input.resources, "desktop-cli/poracode"), join(bin, "poracode"));
    symlinkSync("poracode", join(bin, "alias"));
    const args = ["-p", "two words", "", `"quoted" 'text'`, "$(echo unsafe) \\ *", "--"];
    for (const command of [
      join(input.resources, "desktop-cli/poracode"),
      join(bin, "poracode"),
      join(bin, "alias"),
    ]) {
      const result = spawnSync(command, args, {
        cwd: input.root,
        input: "piped input",
        encoding: "utf8",
        env: { PATH: "/usr/bin:/bin", CDPATH: "/" },
      });
      assert.equal(result.stderr, "");
      assert.equal(
        result.stdout,
        `program=${program}\n${args.map((argument) => `<${argument}>\n`).join("")}piped input`,
      );
      assert.equal(result.status, 7);
    }
    rmSync(program);
    const missing = spawnSync(join(bin, "poracode"), args, { encoding: "utf8" });
    assert.equal(missing.status, 127);
    assert.match(missing.stderr, /moved or been removed/u);
  }
});

void test("the Windows launcher starts the x64 program without rereading itself", () => {
  const input = fixture("win32");
  const lines = readFileSync(join(input.prepared.helperDir, "poracode.cmd"), "utf8").split("\r\n");
  const program = '"%~dp0..\\cli\\win32-x64\\poracode-cli.exe"';
  assert.deepEqual(lines.slice(0, 3), [
    "@echo off",
    "rem poracode-desktop-cli-v2",
    `if not exist ${program} (`,
  ]);
  // Nothing may follow the line that ends batch processing.
  assert.deepEqual(lines.slice(-2), [
    `goto #_undefined_# 2>NUL || title %COMSPEC% & ${program} %*`,
    "",
  ]);
  for (const channel of ["stable", "nightly"]) {
    const { stageRoot, prepared, manifest } = fixture("win32", channel);
    const launcher = readFileSync(join(prepared.helperDir, `${manifest.commandName}.cmd`));
    assert.equal(
      readFileSync(join(stageRoot, "build/desktop-cli-config.nsh"), "utf8"),
      `!define PORACODE_CLI_CHANNEL "${channel}"\n` +
        `!define PORACODE_CLI_COMMAND "${manifest.commandName}"\n` +
        `!define PORACODE_CLI_LAUNCHER_SHA256 "${sha256(launcher)}"\n`,
    );
  }
});

void test("rewrites the command for the two macOS executable names and drops a Node command", () => {
  const input = fixture("darwin", "nightly");
  writeFileSync(join(input.prepared.helperDir, "bootstrap.mjs"), "older build");
  input.prepared.writeManifest({ channel: "nightly", executableName: "Lightcode Nightly" });
  const last = input.prepared.writeManifest({
    channel: "nightly",
    executableName: "Poracode Nightly",
  });
  assert.equal(last.executableName, "Poracode Nightly");
  assert.deepEqual(readdirSync(input.prepared.helperDir).toSorted(), [
    "manifest.json",
    "poracode-next",
  ]);
  if (process.platform !== "win32")
    assert.equal(statSync(join(input.prepared.helperDir, "poracode-next")).mode & 0o777, 0o755);
});

void test("refuses other manifest versions and inconsistent metadata", () => {
  const input = fixture();
  const path = join(input.resources, "desktop-cli/manifest.json");
  const [launcher] = input.manifest.files;
  for (const change of [
    // Pre-upgrade: what a release with the Node command shipped.
    {
      formatVersion: 1,
      runtime: "electron-run-as-node",
      electronVersion: "44.4.4",
      serverPrefixRelative: "app.asar/dist/cli-runtime",
      entryRelative: "lib/server.cjs",
    },
    { formatVersion: 3 },
    { runtime: "electron-run-as-node" },
    { unknown: true },
    { commandName: "poracode-next" },
    { channel: "nightly", commandName: "poracode-nightly" },
    { executableName: "../Poracode.exe" },
    { program: "cli/linux-x64/poracode-cli" },
    { program: "../cli/win32-x64/poracode-cli.exe" },
    { files: [] },
    { files: [launcher, launcher] },
    { files: [{ ...launcher, path: "desktop-cli/other.cmd" }] },
  ]) {
    writeFileSync(path, JSON.stringify({ ...input.manifest, ...change }));
    assert.throws(() => readDesktopBundle(input.resources), /refused/u, JSON.stringify(change));
  }
});

void test("refuses a changed launcher, a missing program and another app's executable", (context) => {
  const input = fixture("darwin", "nightly");
  const select = (execPath = input.executable) =>
    readSelectedDesktopBundle({ resourcesDir: input.resources, execPath, platform: "darwin" });
  assert.equal(select().appVersion, "2.0.0");
  const foreign = join(input.root, "Poracode Nightly");
  writeFileSync(foreign, "other executable");
  assert.throws(() => select(foreign), /does not belong/u);
  const launcher = join(input.resources, "desktop-cli/poracode-next");
  const original = readFileSync(launcher);
  writeFileSync(launcher, "#!/bin/sh\n");
  assert.throws(() => select(), /declared identity/u);
  writeFileSync(launcher, original);
  const program = join(input.resources, PROGRAMS.darwin);
  rmSync(program);
  assert.throws(() => select(), /ENOENT/u);
  try {
    symlinkSync(foreign, program);
  } catch (error) {
    if (error.code !== "EPERM") throw error;
    context.skip("This account cannot create the owned symlink fixture.");
    return;
  }
  assert.throws(() => select(), /linked/u);
});

void test("the standalone install layout has its own renderer", () => {
  const root = temporaryRoot();
  const standalone = join(root, "standalone-prefix");
  mkdirSync(join(standalone, "lib"), { recursive: true });
  assert.equal(resolveBundledWebClientDir(join(standalone, "lib")), join(standalone, "renderer"));
});

/** The frozen runtime declaration that release builds inject source maps into. */
function runtimeFixture() {
  const root = temporaryRoot();
  const main = join(root, "main");
  mkdirSync(main);
  const files = Object.entries({
    "server.cjs": "exports.value = require('./lazy.cjs').value;\n",
    "sidecarEntry.cjs": "// owned sidecar\n",
    "lazy.cjs": "exports.value = 'captured';\n",
  }).map(([path, bytes]) => {
    writeFileSync(join(main, path), bytes);
    return { path, format: "commonjs", bytes: Buffer.byteLength(bytes), sha256: sha256(bytes) };
  });
  writeFileSync(
    join(main, "server.ssh-runtime-manifest.json"),
    JSON.stringify({
      version: SSH_RUNTIME_MANIFEST_VERSION,
      entry: "server",
      sourceHash: "a".repeat(64),
      captureProtocolVersion: 1,
      settingsServiceVersion: 0,
      files,
      dependencies: [],
      resources: [],
    }),
  );
  return { root, main };
}

void test("recaptures real Sentry-injected bytes in the existing runtime manifest format", () => {
  const input = runtimeFixture();
  const manifestPath = join(input.main, "server.ssh-runtime-manifest.json");
  const before = JSON.parse(readFileSync(manifestPath, "utf8"));
  const moduleCode = "export const value = 'captured';\n";
  writeFileSync(join(input.main, "worker.mjs"), moduleCode);
  before.files.push({
    path: "worker.mjs",
    format: "module",
    bytes: Buffer.byteLength(moduleCode),
    sha256: sha256(moduleCode),
  });
  writeFileSync(manifestPath, JSON.stringify(before));
  // Injection only covers code with a source map beside it, as in a release build.
  for (const { path } of before.files) {
    const map = { version: 3, sources: ["source.ts"], names: [], mappings: "AAAA" };
    writeFileSync(join(input.main, `${path}.map`), JSON.stringify(map));
  }
  const inject = () =>
    execFileSync(
      process.execPath,
      [join(repoRoot, "node_modules/@sentry/cli/dist/bin.cjs"), "sourcemap", "inject", input.main],
      {
        stdio: "pipe",
        env: {
          ...process.env,
          SENTRY_CLI_NO_TELEMETRY: "1",
          SENTRY_CONFIG_DIR: join(input.root, "sentry-config"),
        },
      },
    );
  transformRuntimeClosure(input.main, inject);
  const injectedManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  assert.notDeepEqual(injectedManifest.files, before.files);
  assert.deepEqual({ ...injectedManifest, files: before.files }, before);
  for (const file of injectedManifest.files) {
    const bytes = readFileSync(join(input.main, file.path));
    assert.match(bytes.toString(), /debugId=/u);
    assert.equal(file.bytes, bytes.length);
    assert.equal(file.sha256, sha256(bytes));
  }
  // Upload retries run injection again; already-injected code remains valid.
  transformRuntimeClosure(input.main, inject);
  assert.deepEqual(JSON.parse(readFileSync(manifestPath, "utf8")), injectedManifest);
});

void test("refuses drift and future runtime manifests before source-map injection", () => {
  const input = runtimeFixture();
  const manifestPath = join(input.main, "server.ssh-runtime-manifest.json");
  const original = readFileSync(manifestPath, "utf8");
  const codePath = join(input.main, "lazy.cjs");
  const code = readFileSync(codePath);
  writeFileSync(codePath, "// changed before injection\n");
  const refuse = () => assert.fail("Must refuse before transforming code.");
  assert.throws(() => transformRuntimeClosure(input.main, refuse), /input hash differs/u);
  assert.equal(readFileSync(manifestPath, "utf8"), original);
  writeFileSync(codePath, code);
  const future = { ...JSON.parse(original), version: 999 };
  writeFileSync(manifestPath, JSON.stringify(future));
  assert.throws(() => transformRuntimeClosure(input.main, refuse));
  assert.deepEqual(JSON.parse(readFileSync(manifestPath, "utf8")), future);
});

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import {
  EXECD_SERVICE_HELPER_VERSION,
  EXECD_SERVICE_PROTOCOL_VERSION,
} from "../src/shared/contracts/execd.ts";
import { SUPPORTED_LOCALES } from "../src/shared/locale.ts";
import {
  ARCH_LINUX_DESKTOP_DEPENDS,
  bloodFrontendTargetFor,
  buildElectronBuilderConfig,
  buildStagePackageJson,
  copyDesktopResources,
  LINUX_ICON_SIZES,
  verifyDesktopExecdTargets,
  verifyDesktopNativeHelpers,
  verifyDesktopWslTargets,
  verifyLockedComputerUseResources,
  writeLinuxIcons,
} from "./build-desktop-artifact.mjs";
import {
  checkCommand,
  checkDiscovery,
  hasTerminalResponse,
  seedUpgrade,
} from "./qualify-desktop-launch.mjs";

const requireFromBuilder = createRequire(
  createRequire(import.meta.url).resolve("electron-builder"),
);
const { WinPackager } = requireFromBuilder("app-builder-lib");
const requireFromAppBuilder = createRequire(requireFromBuilder.resolve("app-builder-lib"));
const { copyDir, DO_NOT_USE_HARD_LINKS } = requireFromAppBuilder("builder-util/out/fs.js");

void test("packaged terminal requires output beyond the echoed command", () => {
  assert.equal(hasTerminalResponse("$ echo PORACODE_SMOKE_OK\r\n"), false);
  assert.equal(
    hasTerminalResponse("PS> echo PORACODE_SMOKE_OK\r\n\x1b[0mPORACODE_SMOKE_OK\r\n"),
    true,
  );
});

void test("packaged discovery rejects missing or malformed inventories", async () => {
  const page = (result) => ({ evaluate: async () => result });
  await checkDiscovery(page({ windows: [{ kind: "codex" }], wsl: [] }));
  await assert.rejects(checkDiscovery(page({ windows: [], wsl: [] })));
  await assert.rejects(checkDiscovery(page({ windows: [{}], wsl: [] })));
  await assert.rejects(checkDiscovery(page({ windows: [], wsl: null })));
});

void test(
  "packaged command must report the version of its package",
  { skip: process.platform === "win32" },
  (t) => {
    const resources = mkdtempSync(join(tmpdir(), "desktop command-"));
    t.after(() => rmSync(resources, { recursive: true, force: true }));
    mkdirSync(join(resources, "desktop-cli"));
    const manifest = {
      platform: process.platform,
      appVersion: "2.0.0",
      files: [{ path: "desktop-cli/poracode" }],
    };
    const command = (body) =>
      writeFileSync(join(resources, "desktop-cli/poracode"), `#!/bin/sh\n${body}\n`, {
        mode: 0o755,
      });
    command('[ "$*" = --version ] && echo 2.0.0');
    checkCommand(resources, manifest);
    command("echo 1.9.0");
    assert.throws(() => checkCommand(resources, manifest), /another version/u);
    command("exit 127");
    assert.throws(() => checkCommand(resources, manifest), /command failed/u);
  },
);

void test("desktop launch checks gate both release channels before upload", () => {
  const workflow = (name) =>
    parse(readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), "utf8"));
  for (const [name, channel] of [
    ["release", "stable"],
    ["release-nightly", "nightly"],
  ]) {
    const { build, release } = workflow(name).jobs;
    assert.equal(build.uses, "./.github/workflows/_build.yml");
    assert.equal(build.with.channel, channel);
    assert.ok(release.needs.includes("build"));
  }
  const { build, package_mac: mac } = workflow("_build").jobs;
  for (const [job, platform, source] of [
    [build, "win", "release/win-unpacked"],
    [build, "linux", "release/linux*-unpacked"],
    [mac, null, '"$launch_app"'],
  ]) {
    const { steps } = job;
    const packaging = steps.findIndex((step) => step.name.startsWith("Package "));
    const launch = steps.findIndex(
      (step) =>
        step.run?.includes("node scripts/qualify-desktop-launch.mjs") && step.run.includes(source),
    );
    assert.ok(packaging >= 0);
    assert.ok(launch > packaging);
    assert.ok(launch < steps.findIndex((step) => step.name === "Upload built artifacts"));
    assert.equal(steps[launch].if, platform ? `matrix.platform == '${platform}'` : undefined);
    assert.ok(!steps[launch]["continue-on-error"]);
    assert.equal(steps[launch].env.RELEASE_VERSION, "${{ inputs.version }}");
    if (platform === "win") {
      assert.match(steps[launch].run, /ExclusiveAddressUse = \$true/u);
      assert.match(steps[launch].run, /\$socket\.LocalEndPoint\.Port/u);
    }
    const diagnostics = steps.find((step) => step.with?.path === "tmp/desktop-launch");
    assert.equal(diagnostics.if, "failure()");
    assert.ok(!diagnostics.with.name.startsWith("dist-"));
  }
});

void test("upgrade launch restores the previous LAN settings and remembered busy port", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "desktop-upgrade-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const settings = join(root, "settings.json");
  writeFileSync(settings, JSON.stringify({ locale: "fr", remoteAccessLanAllowed: false }));
  await seedUpgrade(root, "0.0.0.0", 49252);
  assert.deepEqual(JSON.parse(readFileSync(settings, "utf8")), {
    locale: "fr",
    remoteAccessEnabled: true,
    remoteAccessLanEnabled: true,
    remoteAccessTailscaleHttps: true,
  });
  assert.deepEqual(JSON.parse(readFileSync(join(root, "remote-access-port.json"), "utf8")), {
    version: 1,
    ports: { "0.0.0.0": 49252 },
  });
});

void test("desktop stages the hub bootstrap without stale generated platform trees", (t) => {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "desktop-hub-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const resources = join(root, "resources");
  const destination = join(root, "stage");
  mkdirSync(join(resources, "device-hub", "win32-x64"), { recursive: true });
  mkdirSync(join(resources, "device-hub", "darwin-arm64"), { recursive: true });
  writeFileSync(join(resources, "device-hub", "bootstrap.mjs"), "bootstrap");
  writeFileSync(join(resources, "device-hub", "win32-x64", "manifest.json"), "stale");
  writeFileSync(join(resources, "device-hub", "darwin-arm64", "manifest.json"), "stale");
  writeFileSync(join(resources, "other"), "resource");
  copyDesktopResources(resources, destination);
  assert.equal(readFileSync(join(destination, "device-hub", "bootstrap.mjs"), "utf8"), "bootstrap");
  assert.equal(readFileSync(join(destination, "other"), "utf8"), "resource");
  assert.equal(existsSync(join(destination, "device-hub", "win32-x64")), false);
  assert.equal(existsSync(join(destination, "device-hub", "darwin-arm64")), false);
  for (const platform of ["win", "mac", "linux"]) {
    const config = parse(buildElectronBuilderConfig("branded", platform));
    assert.ok(config.extraResources.some((entry) => entry.from === "resources/device-hub"));
  }
});

void test("Windows signing preserves both hash-verified helpers", async (t) => {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "desktop-signing-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "staged");
  const appOutDir = join(root, "win-unpacked");
  const destination = join(appOutDir, "resources");
  const expected = new Map();
  for (const [directory, name] of [
    ["execd", "execd-v1.exe"],
    ["pty-job-owner", "poracode-pty-job-owner.exe"],
  ]) {
    for (const arch of ["x64", "arm64"]) {
      const relativePath = `${directory}/win32-${arch}/${name}`;
      const bytes = Buffer.from(`verified ${relativePath}`);
      mkdirSync(join(source, directory, `win32-${arch}`), { recursive: true });
      writeFileSync(join(source, relativePath), bytes);
      expected.set(relativePath, bytes);
    }
  }
  writeFileSync(join(source, "other.exe"), "ordinary executable");

  const config = parse(buildElectronBuilderConfig("branded", "win"));
  assert.deepEqual(config.win.signExts, [
    "!execd-v1.exe",
    "!poracode-pty-job-owner.exe",
    "!resources\\cli\\win32-x64\\poracode-cli.exe",
  ]);
  const packager = Object.create(WinPackager.prototype);
  packager.platformSpecificBuildOptions = config.win;
  packager.signingQueue = Promise.resolve();
  // Only the native command of the package stays unsigned, not one elsewhere.
  for (const [file, isSigned] of [
    ["resources\\cli\\win32-x64\\poracode-cli.exe", false],
    ["resources\\hostd\\win32-x64\\poracode-hostd.exe", true],
    ["resources\\other\\poracode-cli.exe", true],
  ])
    assert.equal(packager.shouldSignFile(`C:\\win-unpacked\\${file}`), isSigned, file);
  const signed = [];
  packager._sign = async (file) => {
    signed.push(file);
    appendFileSync(file, " signed");
    return true;
  };
  const transformer = packager.createTransformerForExtraFiles({ appOutDir });
  await copyDir(source, destination, { transformer, isUseHardLink: DO_NOT_USE_HARD_LINKS });

  for (const [relativePath, bytes] of expected) {
    const file = join(destination, relativePath);
    assert.deepEqual(readFileSync(file), bytes, relativePath);
    assert.equal(packager.shouldSignFile(file, true), false, relativePath);
  }
  assert.deepEqual(signed, [join(destination, "other.exe")]);
  assert.equal(readFileSync(join(destination, "other.exe"), "utf8"), "ordinary executable signed");
});

void test("desktop packaging verifies every selected execd target and includes only declared resources", (t) => {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "desktop-execd-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const execd = join(root, "execd");
  const manifest = {
    formatVersion: 1,
    protocolVersion: EXECD_SERVICE_PROTOCOL_VERSION,
    helperVersion: EXECD_SERVICE_HELPER_VERSION,
    sourceSha256: "a".repeat(64),
    targets: {},
  };
  const fixtureBytes = (target, machine) => {
    if (machine === undefined) return Buffer.from(`execd fixture ${target}`);
    const bytes = Buffer.alloc(512);
    bytes.writeUInt16LE(0x5a4d, 0);
    bytes.writeUInt32LE(64, 0x3c);
    bytes.writeUInt32LE(0x00004550, 64);
    bytes.writeUInt16LE(machine, 68);
    bytes.writeUInt16LE(240, 84);
    bytes.writeUInt16LE(0x20b, 88);
    bytes.writeUInt16LE(2, 156);
    return bytes;
  };
  for (const [target, machine] of [
    ["win32-x64", 0x8664],
    ["win32-arm64", 0xaa64],
    ["darwin-x64", undefined],
    ["darwin-arm64", undefined],
    ["linux-x64", undefined],
    ["linux-arm64", undefined],
  ]) {
    const bytes = fixtureBytes(target, machine);
    mkdirSync(join(execd, target), { recursive: true });
    const relativePath = target.startsWith("win32-")
      ? `${target}/execd-v1.exe`
      : `${target}/execd-v1`;
    writeFileSync(join(execd, relativePath), bytes);
    manifest.targets[target] = {
      relativePath,
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  }
  const manifestPath = join(execd, "manifest.json");
  writeFileSync(manifestPath, JSON.stringify(manifest));
  verifyDesktopExecdTargets(root, ["x64", "arm64"]);
  verifyDesktopExecdTargets(root, ["x64", "arm64"], "mac");
  verifyDesktopExecdTargets(root, ["arm64"], "darwin");
  verifyDesktopExecdTargets(root, ["x64", "arm64"], "linux");
  const linuxArm64 = manifest.targets["linux-arm64"];
  delete manifest.targets["linux-arm64"];
  rmSync(join(execd, "linux-arm64"), { recursive: true });
  writeFileSync(manifestPath, JSON.stringify(manifest));
  assert.throws(() => verifyDesktopExecdTargets(root, ["x64", "arm64"], "linux"), /linux-arm64/u);
  manifest.targets["linux-arm64"] = linuxArm64;
  mkdirSync(join(execd, "linux-arm64"), { recursive: true });
  writeFileSync(join(execd, linuxArm64.relativePath), Buffer.from("execd fixture linux-arm64"));
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const selected = manifest.targets["win32-arm64"];
  delete manifest.targets["win32-arm64"];
  rmSync(join(execd, "win32-arm64"), { recursive: true });
  writeFileSync(manifestPath, JSON.stringify(manifest));
  assert.throws(() => verifyDesktopExecdTargets(root, ["x64", "arm64"]), /win32-arm64/u);
  manifest.targets["win32-arm64"] = selected;
  writeFileSync(join(execd, "manifest.json.pending"), "partial");
  delete manifest.targets["win32-arm64"];
  writeFileSync(manifestPath, JSON.stringify(manifest));
  assert.throws(() => verifyDesktopExecdTargets(root, ["x64"]), /partial execd publication/u);
  rmSync(join(execd, "manifest.json.pending"));
  writeFileSync(join(execd, "win32-x64/execd-v1.exe"), "corrupt");
  assert.throws(() => verifyDesktopExecdTargets(root, ["x64"]), /differs/u);

  const included = parse(buildElectronBuilderConfig("branded", "win", true, "x64", true));
  const omitted = parse(buildElectronBuilderConfig("branded", "mac", false, undefined, false));
  assert.ok(
    included.extraResources.some(
      (entry) => entry.from === "resources/execd" && entry.to === "execd",
    ),
  );
  assert.ok(!omitted.extraResources.some((entry) => entry.from === "resources/execd"));
  // Execd staging defaults on for macOS/Linux too, not only Windows.
  for (const platform of ["mac", "linux"]) {
    const defaulted = parse(buildElectronBuilderConfig("branded", platform));
    assert.ok(
      defaulted.extraResources.some(
        (entry) => entry.from === "resources/execd" && entry.to === "execd",
      ),
      platform,
    );
  }
});

void test("desktop packaging requires hostd, hostdb-writer, credstore, and chrome-native-host", () => {
  const included = parse(
    buildElectronBuilderConfig("branded", "win", true, "x64", true, {
      includeCredstore: true,
    }),
  );
  for (const [from, to] of [
    ["resources/credstore", "credstore"],
    ["resources/hostdb-writer", "hostdb-writer"],
    ["resources/hostd", "hostd"],
    ["resources/chrome-native-host", "chrome-native-host"],
  ]) {
    assert.ok(
      included.extraResources.some((entry) => entry.from === from && entry.to === to),
      from,
    );
  }
  const defaulted = parse(buildElectronBuilderConfig("branded", "win", true, "x64", true));
  assert.ok(defaulted.extraResources.some((entry) => entry.from === "resources/hostd"));
  assert.ok(defaulted.extraResources.some((entry) => entry.from === "resources/hostdb-writer"));
  assert.ok(defaulted.extraResources.some((entry) => entry.from === "resources/credstore"));
  const withoutCredstore = parse(
    buildElectronBuilderConfig("branded", "win", true, "x64", true, {
      includeCredstore: false,
    }),
  );
  assert.ok(!withoutCredstore.extraResources.some((entry) => entry.from === "resources/credstore"));
});

void test("pins runtime, required peers and packaging tools to installed versions", (t) => {
  const root = mkdtempSync(join(tmpdir(), "desktop-stage-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const installed = {};
  for (const name of [...Object.keys(pkg.dependencies), "electron", "electron-builder"]) {
    const directory = join(root, name);
    mkdirSync(directory, { recursive: true });
    installed[name] = "1.2.3";
    writeFileSync(
      join(directory, "package.json"),
      JSON.stringify({
        version: installed[name],
        ...(name === "ws"
          ? {
              peerDependencies: { react: "*", typescript: "*" },
              peerDependenciesMeta: { typescript: { optional: true } },
            }
          : {}),
      }),
    );
  }
  const stage = buildStagePackageJson(pkg, root);
  assert.equal(Object.keys(stage.dependencies).length, 5);
  assert.equal(stage.dependencies.sharp, undefined);
  for (const [name, version] of Object.entries({ ...stage.dependencies, ...stage.devDependencies }))
    assert.equal(version, installed[name]);
  assert.equal(stage.dependencies.react, "1.2.3");
  assert.equal(stage.dependencies.typescript, undefined);
  assert.deepEqual(stage.overrides, pkg.overrides);
  rmSync(join(root, "ws", "package.json"));
  assert.throws(() => buildStagePackageJson(pkg, root), /not installed/);
});

void test("preserves supported Electron locales on Windows/Linux and macOS", () => {
  const config = parse(buildElectronBuilderConfig());
  // electron-builder matches literal tags or a wanted tag starting with language + '-'/'_'.
  const keeps = (language) =>
    config.electronLanguages.some(
      (wanted) =>
        wanted.toLowerCase() === language.toLowerCase() ||
        wanted.toLowerCase().startsWith(`${language.toLowerCase()}-`) ||
        wanted.toLowerCase().startsWith(`${language.toLowerCase()}_`),
    );
  for (const locale of SUPPORTED_LOCALES) {
    for (const language of locale === "en"
      ? ["en", "en-US", "en-GB"]
      : [locale, locale.replaceAll("-", "_")])
      assert.equal(keeps(language), true, language);
  }
  assert.equal(keeps("it"), false);
  assert.ok(config.files.includes("!node_modules/effect/src/**/*"));
  assert.ok(config.files.includes("node_modules/**/*"));
  assert.ok(config.asarUnpack.includes("dist/renderer/**/*"));
  assert.ok(config.asarUnpack.includes("dist/main/sidecarEntry.cjs"));
  assert.ok(!config.asarUnpack.includes("dist/main/wslStagingWorker.cjs"));
  assert.ok(!config.asarUnpack.includes("dist/main/remoteHttpBridge.cjs"));
  assert.ok(!config.asarUnpack.includes("dist/main/sshEnvironmentWorker.cjs"));
  for (const platform of ["win", "mac", "linux"]) {
    const platformConfig = parse(buildElectronBuilderConfig("branded", platform));
    assert.ok(platformConfig.asarUnpack.includes("dist/main/sidecarEntry.cjs"));
    assert.ok(!platformConfig.asarUnpack.includes("dist/main/wslStagingWorker.cjs"));
    assert.ok(!platformConfig.asarUnpack.includes("dist/main/remoteHttpBridge.cjs"));
    assert.ok(!platformConfig.asarUnpack.includes("dist/main/sshEnvironmentWorker.cjs"));
  }
});

void test("packages and signs the locked computer use plug-in on macOS only", () => {
  const mac = parse(buildElectronBuilderConfig("branded", "mac"));
  assert.ok(
    mac.extraResources.some(
      (entry) =>
        entry.from === "resources/locked-computer-use" && entry.to === "locked-computer-use",
    ),
  );
  assert.deepEqual(mac.mac.binaries, [
    "Contents/Resources/locked-computer-use/PoracodeLockedUse.bundle",
  ]);
  for (const platform of ["win", "linux"]) {
    const config = parse(buildElectronBuilderConfig("branded", platform));
    assert.equal(
      config.extraResources.some((entry) => entry.from === "resources/locked-computer-use"),
      false,
    );
    assert.equal(config.mac.binaries, undefined);
  }
});

void test("macOS packaging requires the staged locked computer use plug-in", (t) => {
  const root = mkdtempSync(join(tmpdir(), "poracode-lcu-resources-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.throws(() => verifyLockedComputerUseResources(root), /prepare-locked-computer-use/u);
  mkdirSync(join(root, "PoracodeLockedUse.bundle", "Contents", "MacOS"), { recursive: true });
  for (const file of [
    "PoracodeLockedUse.bundle/Contents/Info.plist",
    "PoracodeLockedUse.bundle/Contents/MacOS/PoracodeLockedUse",
    "locked-computer-use-installer",
    "README.md",
  ]) {
    writeFileSync(join(root, file), "x");
  }
  verifyLockedComputerUseResources(root);
});

void test("supports x64 and arm64 Linux targets including Omarchy/Arch pacman and FUSE3 AppImage", () => {
  const full = parse(buildElectronBuilderConfig("branded", "linux", false));
  assert.equal(full.toolsets.appimage, "1.0.3");
  assert.equal(full.extraMetadata.desktopName, "poracode-desktop.desktop");
  assert.equal(full.linux.syncDesktopName, true);
  assert.deepEqual(full.linux.target, [
    { target: "AppImage", arch: ["x64", "arm64"] },
    { target: "deb", arch: ["x64", "arm64"] },
    { target: "pacman", arch: ["x64", "arm64"] },
  ]);
  assert.equal(full.pacman.compression, "zstd");
  assert.deepEqual(full.pacman.depends, ARCH_LINUX_DESKTOP_DEPENDS);
  assert.ok(!full.pacman.depends.includes("http-parser"));
  assert.ok(!full.pacman.depends.includes("libappindicator-gtk3"));
  for (const arch of ["x64", "arm64"]) {
    const pinned = parse(buildElectronBuilderConfig("branded", "linux", false, arch));
    assert.deepEqual(pinned.linux.target, [
      { target: "AppImage", arch: [arch] },
      { target: "deb", arch: [arch] },
      { target: "pacman", arch: [arch] },
    ]);
  }
});

void test("Linux packages carry an icon at every size the desktop theme looks up", async (t) => {
  const icons = mkdtempSync(join(tmpdir(), "poracode-linux-icons-"));
  t.after(() => rmSync(icons, { recursive: true, force: true }));
  await writeLinuxIcons(join(import.meta.dirname, "../build/icon-nightly.png"), icons);

  // A PNG names its width and height at fixed offsets in its header.
  for (const size of LINUX_ICON_SIZES) {
    const png = readFileSync(join(icons, `${size}x${size}.png`));
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [size, size]);
  }
  // hicolor has no 1024x1024 folder, so an icon there is never found.
  assert.equal(Math.max(...LINUX_ICON_SIZES), 512);
  assert.equal(
    parse(buildElectronBuilderConfig("branded", "linux", false)).linux.icon,
    "build/linux-icons",
  );
});

void test("presigned macOS packaging preserves only the signed execd bytes", () => {
  const original = process.env.PORACODE_PRESIGNED_EXECD;
  try {
    delete process.env.PORACODE_PRESIGNED_EXECD;
    assert.equal(parse(buildElectronBuilderConfig("branded", "mac")).mac.signIgnore, undefined);
    process.env.PORACODE_PRESIGNED_EXECD = "1";
    for (const kind of ["branded", "updater"]) {
      const { signIgnore } = parse(buildElectronBuilderConfig(kind, "mac")).mac;
      assert.equal(signIgnore.length, 1);
      const pattern = new RegExp(signIgnore[0], "u");
      assert.match("/Example.app/Contents/Resources/execd/darwin-arm64/execd-v1", pattern);
      assert.match("/Example.app/Contents/Resources/execd/darwin-x64/execd-v1", pattern);
      assert.doesNotMatch("/Example.app/Contents/Resources/execd/darwin-x64/other", pattern);
    }
  } finally {
    if (original === undefined) delete process.env.PORACODE_PRESIGNED_EXECD;
    else process.env.PORACODE_PRESIGNED_EXECD = original;
  }
});

void test("Windows desktop requires both WSL services on both distro architectures", (t) => {
  const root = mkdtempSync(join(tmpdir(), "wsl-stage-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const targets = ["linux-x64", "linux-arm64"];
  for (const name of ["wslfs", "wslexec"]) {
    const helper = "poracode-" + name;
    const dir = join(root, "wsl-helpers", name);
    for (const target of targets) {
      mkdirSync(join(dir, target), { recursive: true });
      writeFileSync(join(dir, target, helper), "fixture");
    }
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ helper, targets }));
  }
  verifyDesktopWslTargets(root);
  writeFileSync(join(root, "wsl-helpers/wslfs/linux-arm64/poracode-wslfs"), "");
  assert.throws(() => verifyDesktopWslTargets(root), /linux-arm64/u);
});

void test("desktop packaging verifies every required native helper target including Windows ARM64 and WSL", (t) => {
  const root = mkdtempSync(join(tmpdir(), "desktop-helpers-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stageHelper = (dir, binary, targets) => {
    const helperDir = join(root, dir);
    for (const target of targets) {
      mkdirSync(join(helperDir, target), { recursive: true });
      const file = target.startsWith("win32-") ? `${binary}.exe` : binary;
      writeFileSync(join(helperDir, target, file), "fixture");
    }
    writeFileSync(join(helperDir, "manifest.json"), JSON.stringify({ targets }));
  };
  for (const [dir, binary] of [
    ["credstore", "poracode-credstore"],
    ["hostd", "poracode-hostd"],
    ["hostd", "poracode-profile-owner"],
    ["hostd", "poracode-shell-listener"],
    ["hostdb-writer", "poracode-hostdb-writer"],
    ["chrome-native-host", "poracode-chrome-native-host"],
    ["wsl-helpers/usage-scanner", "poracode-usage-scanner"],
    ["wsl-helpers/git-helper", "poracode-git-helper"],
    ["computer-use-helper", "poracode-computer-use"],
  ]) {
    stageHelper(dir, binary, ["win32-x64", "win32-arm64"]);
  }
  stageHelper("wsl-helpers/hook", "poracode-hook", [
    "win32-x64",
    "win32-arm64",
    "linux-x64",
    "linux-arm64",
  ]);
  stageHelper("wsl-helpers/mcp-relay", "poracode-mcp-relay", [
    "win32-x64",
    "win32-arm64",
    "linux-x64",
    "linux-arm64",
  ]);
  stageHelper("wsl-helpers/forge-http", "poracode-forge-http", ["linux-x64", "linux-arm64"]);

  verifyDesktopNativeHelpers(root, ["x64", "arm64"], "win");
  const previous = process.env.PORACODE_RELEASE_CHANNEL;
  try {
    process.env.PORACODE_RELEASE_CHANNEL = "nightly";
    verifyDesktopNativeHelpers(root, ["arm64"], "win");
    stageHelper("relay", "poracode-relay", ["win32-x64"]);
    assert.throws(
      () => verifyDesktopNativeHelpers(root, ["x64", "arm64"], "win"),
      /relay.*win32-arm64/u,
    );
    stageHelper("relay", "poracode-relay", ["win32-x64", "win32-arm64"]);
    verifyDesktopNativeHelpers(root, ["x64", "arm64"], "win");
  } finally {
    if (previous === undefined) delete process.env.PORACODE_RELEASE_CHANNEL;
    else process.env.PORACODE_RELEASE_CHANNEL = previous;
  }
  rmSync(join(root, "hostd/win32-arm64/poracode-hostd.exe"));
  assert.throws(() => verifyDesktopNativeHelpers(root, ["x64", "arm64"], "win"), /win32-arm64/u);
});

void test("unifies versioned installer artifact names across channels while keeping AppImage channel-prefixed", () => {
  const original = process.env.PORACODE_CHANNEL;
  try {
    for (const [channel, expectedAppImage] of [
      [undefined, "Poracode-Linux-${arch}.${ext}"],
      ["stable", "Poracode-Linux-${arch}.${ext}"],
      ["nightly", "Poracode-Nightly-Linux-${arch}.${ext}"],
    ]) {
      if (channel === undefined) delete process.env.PORACODE_CHANNEL;
      else process.env.PORACODE_CHANNEL = channel;
      const config = parse(buildElectronBuilderConfig("branded"));
      assert.equal(config.nsis.artifactName, "Poracode-${version}-${arch}.${ext}", String(channel));
      assert.equal(
        config.linux.artifactName,
        "Poracode-${version}-${arch}.${ext}",
        String(channel),
      );
      assert.equal(config.mac.artifactName, "Poracode-${version}-${arch}.${ext}", String(channel));
      assert.equal(config.appImage.artifactName, expectedAppImage, String(channel));
    }
  } finally {
    if (original === undefined) delete process.env.PORACODE_CHANNEL;
    else process.env.PORACODE_CHANNEL = original;
  }
});

void test("includes optional Blood frontend extraResources and signing exclusions only when staged", () => {
  const previousPresigned = process.env.PORACODE_PRESIGNED_BLOOD_FRONTEND;
  try {
    delete process.env.PORACODE_PRESIGNED_BLOOD_FRONTEND;
    for (const platform of ["mac", "linux", "win"]) {
      const withoutFrontend = parse(
        buildElectronBuilderConfig("branded", platform, platform === "win", undefined, true, {
          includeBloodFrontend: false,
        }),
      );
      assert.equal(
        withoutFrontend.extraResources.some((entry) => entry.to === "blood-frontend"),
        false,
        platform,
      );

      const withFrontend = parse(
        buildElectronBuilderConfig("branded", platform, platform === "win", undefined, true, {
          includeBloodFrontend: true,
        }),
      );
      assert.ok(
        withFrontend.extraResources.some(
          (entry) => entry.from === "resources/blood-frontend" && entry.to === "blood-frontend",
        ),
        platform,
      );
      if (platform === "mac") {
        // Without PORACODE_PRESIGNED_BLOOD_FRONTEND=1, do not silently skip signing an unsigned Mach-O.
        assert.equal(withFrontend.mac.signIgnore, undefined);
        process.env.PORACODE_PRESIGNED_BLOOD_FRONTEND = "1";
        const presignedMac = parse(
          buildElectronBuilderConfig("branded", "mac", false, undefined, true, {
            includeBloodFrontend: true,
          }),
        );
        assert.ok(presignedMac.mac.signIgnore.includes("Contents/Resources/blood-frontend/"));
        delete process.env.PORACODE_PRESIGNED_BLOOD_FRONTEND;
      }
      if (platform === "win") {
        assert.ok(
          withFrontend.win.signExts.includes(
            "!blood-frontend\\win32-x64\\poracode-blood-frontend.exe",
          ),
        );
        const winArm64 = parse(
          buildElectronBuilderConfig("branded", "win", true, "arm64", true, {
            includeBloodFrontend: true,
          }),
        );
        assert.equal(
          winArm64.extraResources.some((entry) => entry.to === "blood-frontend"),
          false,
        );
      }
    }
  } finally {
    if (previousPresigned === undefined) delete process.env.PORACODE_PRESIGNED_BLOOD_FRONTEND;
    else process.env.PORACODE_PRESIGNED_BLOOD_FRONTEND = previousPresigned;
  }
});

void test("maps desktop build platform and arch to the matching Blood frontend target", () => {
  assert.equal(bloodFrontendTargetFor("mac", undefined), "darwin-universal");
  assert.equal(bloodFrontendTargetFor("mac", "arm64"), "darwin-arm64");
  assert.equal(bloodFrontendTargetFor("mac", "x64"), "darwin-x64");
  assert.equal(bloodFrontendTargetFor("win", undefined), "win32-x64");
  assert.equal(bloodFrontendTargetFor("win", "x64"), "win32-x64");
  assert.equal(bloodFrontendTargetFor("win", "arm64"), null);
  assert.equal(bloodFrontendTargetFor("linux", "x64"), "linux-x64");
  assert.equal(bloodFrontendTargetFor("linux", "arm64"), "linux-arm64");
});

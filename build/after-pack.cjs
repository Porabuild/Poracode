// electron-builder afterPack hook: keep only the target architecture's
// native prebuilds in each thin package and verify required binaries exist.

const {
  existsSync,
  lstatSync,
  statSync,
  chmodSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
  rmSync,
} = require("node:fs");
const blood = require("./blood-helpers.cjs");
const bloodFrontend = require("./blood-frontend.cjs");
const childProcess = require("node:child_process");
const { join } = require("node:path");

// electron-builder's Arch enum is numeric: ia32=0, x64=1, armv7l=2, arm64=3,
// universal=4. Map to the <plat>-<arch> directory names.
const ARCH_NAME = { 0: "ia32", 1: "x64", 2: "arm", 3: "arm64", 4: "universal" };

function ensureExecutable(path) {
  if (!existsSync(path)) return false;
  const stat = statSync(path);
  if (!stat.isFile()) return false;
  if ((stat.mode & 0o111) === 0o111) return false;
  chmodSync(path, stat.mode | 0o111);
  return true;
}

function findResourcesDir(appOutDir, electronPlatformName) {
  if (electronPlatformName === "darwin" || electronPlatformName === "mas") {
    const entries = readdirSync(appOutDir).filter((name) => name.endsWith(".app"));
    if (entries.length === 0) return null;
    return join(appOutDir, entries[0], "Contents", "Resources");
  }
  if (electronPlatformName === "linux") {
    return join(appOutDir, "resources");
  }
  if (electronPlatformName === "win32") {
    return join(appOutDir, "resources");
  }
  return null;
}

function computerUseTarget(electronPlatformName, archName) {
  if (electronPlatformName === "darwin" || electronPlatformName === "mas") {
    return { directory: "darwin-universal", executable: "poracode-computer-use" };
  }
  if (electronPlatformName === "win32") {
    if (archName !== "x64" && archName !== "arm64") {
      throw new Error(`[afterPack] FATAL: unsupported Windows computer-use arch ${archName}`);
    }
    return { directory: `win32-${archName}`, executable: "poracode-computer-use.exe" };
  }
  if (electronPlatformName === "linux") {
    if (archName !== "x64" && archName !== "arm64") {
      throw new Error(`[afterPack] FATAL: unsupported Linux computer-use arch ${archName}`);
    }
    return { directory: `linux-${archName}`, executable: "poracode-computer-use" };
  }
  throw new Error(`[afterPack] FATAL: unsupported computer-use platform ${electronPlatformName}`);
}

function pruneForeignComputerUseHelpers(resourcesDir, electronPlatformName, archName) {
  const root = join(resourcesDir, "computer-use-helper");
  if (!existsSync(root)) return [];
  const expected = computerUseTarget(electronPlatformName, archName).directory;
  const removed = [];
  for (const entry of readdirSync(root)) {
    if (entry === "manifest.json" || entry === expected) continue;
    const foreignPath = join(root, entry);
    rmSync(foreignPath, { recursive: true, force: true });
    removed.push(foreignPath);
  }
  return removed;
}

// macOS ships thin arm64 and x64 .app bundles, while resources/execd stages
// per-arch directories (`darwin-arm64`, `darwin-x64`). Prune foreign arch
// slices before signing so an Apple-silicon bundle never ships an x86_64-only
// Mach-O binary, and keep execd/manifest.json aligned with the remaining target.
function pruneForeignDarwinExecd(resourcesDir, electronPlatformName, archName) {
  if (electronPlatformName !== "darwin" && electronPlatformName !== "mas") return [];
  if (archName !== "arm64" && archName !== "x64") return [];
  const root = join(resourcesDir, "execd");
  const directory = lstatSync(root, { throwIfNoEntry: false });
  if (!directory) return [];
  if (!directory.isDirectory()) throw new Error(`Invalid execd directory: ${root}`);
  const manifestPath = join(root, "manifest.json");
  const manifestStat = lstatSync(manifestPath, { throwIfNoEntry: false });
  if (manifestStat && !manifestStat.isFile())
    throw new Error(`Invalid execd manifest: ${manifestPath}`);
  const expected = `darwin-${archName}`;
  const foreign = archName === "arm64" ? "darwin-x64" : "darwin-arm64";
  const removed = [];
  for (const entry of readdirSync(root)) {
    // Leave links and unexpected entries for package verification.
    if (entry !== foreign) continue;
    const foreignPath = join(root, entry);
    if (!lstatSync(foreignPath).isDirectory()) continue;
    rmSync(foreignPath, { recursive: true, force: true });
    removed.push(foreignPath);
  }
  if (removed.length > 0 && manifestStat) {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (
      manifest &&
      typeof manifest === "object" &&
      manifest.targets &&
      manifest.targets[expected]
    ) {
      delete manifest.targets[foreign];
      writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    }
  }
  return removed;
}

function assertComputerUseHelper(resourcesDir, electronPlatformName, archName) {
  const root = join(resourcesDir, "computer-use-helper");
  const manifestPath = join(root, "manifest.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`[afterPack] FATAL: computer-use helper manifest missing at ${manifestPath}`);
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (error) {
    throw new Error(
      `[afterPack] FATAL: invalid computer-use helper manifest: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  const target = computerUseTarget(electronPlatformName, archName);
  if (
    !Number.isInteger(manifest.clientProtocolVersion) ||
    manifest.protocolVersion !== manifest.clientProtocolVersion ||
    !Number.isInteger(manifest.minClientProtocolVersion) ||
    manifest.minClientProtocolVersion < 1 ||
    manifest.minClientProtocolVersion > manifest.clientProtocolVersion
  ) {
    throw new Error(
      "[afterPack] FATAL: computer-use helper protocol is incompatible with the staged client protocol",
    );
  }
  if (!Array.isArray(manifest.targets) || !manifest.targets.includes(target.directory)) {
    throw new Error(
      `[afterPack] FATAL: computer-use helper manifest does not contain ${target.directory}`,
    );
  }
  const executable = join(root, target.directory, target.executable);
  if (
    !existsSync(executable) ||
    !statSync(executable).isFile() ||
    statSync(executable).size === 0
  ) {
    throw new Error(
      `[afterPack] FATAL: computer-use helper missing or empty for ${target.directory}: ${executable}`,
    );
  }

  if (electronPlatformName !== "win32") ensureExecutable(executable);
  if (target.directory === "darwin-universal") {
    const lipo = childProcess.spawnSync("lipo", ["-archs", executable], { encoding: "utf8" });
    if (lipo.error || lipo.status !== 0) {
      throw new Error(
        `[afterPack] FATAL: could not inspect macOS computer-use helper: ${lipo.error?.message ?? lipo.stderr}`,
      );
    }
    const architectures = new Set(lipo.stdout.trim().split(/\s+/));
    if (!architectures.has("x86_64") || !architectures.has("arm64")) {
      throw new Error(
        `[afterPack] FATAL: macOS computer-use helper is not universal: ${lipo.stdout.trim()}`,
      );
    }
  }
  if (manifest.targets.length !== 1 || manifest.targets[0] !== target.directory) {
    manifest.targets = [target.directory];
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  }
  console.log(`[afterPack] verified computer-use helper for ${target.directory}`);
}

// electron-builder only warns about a missing extra resource. A package without
// the program, or with one for another machine, would ship a broken command.
function checkDesktopCli(resourcesDir, electronPlatformName, archName) {
  const manifestPath = join(resourcesDir, "desktop-cli", "manifest.json");
  if (!existsSync(manifestPath)) return;
  const { program } = JSON.parse(readFileSync(manifestPath, "utf8"));
  const windows = electronPlatformName === "win32";
  const target = windows
    ? "win32-x64"
    : electronPlatformName === "linux"
      ? `linux-${archName}`
      : "darwin-universal";
  const expected = `cli/${target}/poracode-cli${windows ? ".exe" : ""}`;
  if (program !== expected)
    throw new Error(`[afterPack] FATAL: desktop command starts ${program}, not ${expected}`);
  const path = join(resourcesDir, ...expected.split("/"));
  const info = statSync(path, { throwIfNoEntry: false });
  if (!info?.isFile() || info.size === 0)
    throw new Error(`[afterPack] FATAL: desktop CLI program missing or empty: ${path}`);
  if (!windows) ensureExecutable(path);
}

// Electron looks up this Windows Error Reporting DLL by the executable's basename.
function stageWindowsCrashHelper(appOutDir, productFilename) {
  const source = join(appOutDir, "electron_wer.dll");
  const target = join(appOutDir, `${productFilename}_wer.dll`);
  if (source !== target && existsSync(source)) renameSync(source, target);
  const helper = statSync(target, { throwIfNoEntry: false });
  if (!helper?.isFile() || helper.size === 0) {
    throw new Error(`[afterPack] Windows crash helper missing or empty: ${target}`);
  }
}

module.exports = async function afterPack(context) {
  const resourcesDir = findResourcesDir(context.appOutDir, context.electronPlatformName);
  if (!resourcesDir) {
    throw new Error(
      `[afterPack] FATAL: could not locate resources dir for platform ${context.electronPlatformName}`,
    );
  }
  if (
    context.electronPlatformName === "linux" &&
    existsSync(join(resourcesDir, "desktop-cli", "manifest.json"))
  ) {
    require("./linux-cli.cjs").writeLinuxAppRun(resourcesDir, context.appOutDir);
  }
  const archName = ARCH_NAME[context.arch];
  if (!archName) {
    throw new Error(`[afterPack] FATAL: unknown electron-builder Arch enum value ${context.arch}`);
  }
  checkDesktopCli(resourcesDir, context.electronPlatformName, archName);
  const removedHelpers = pruneForeignComputerUseHelpers(
    resourcesDir,
    context.electronPlatformName,
    archName,
  );
  for (const path of removedHelpers) {
    console.log(`[afterPack] pruned foreign computer-use helper ${path}`);
  }
  const removedExecd = pruneForeignDarwinExecd(
    resourcesDir,
    context.electronPlatformName,
    archName,
  );
  for (const path of removedExecd) {
    console.log(`[afterPack] pruned foreign execd target ${path}`);
  }
  const bloodDir = join(resourcesDir, "blood-helpers");
  if (context.electronPlatformName === "win32" && archName === "arm64") {
    // The Windows job builds both apps from one stage. Only x64 has a Blood toolchain.
    rmSync(bloodDir, { recursive: true, force: true });
  } else if (blood.includeBlood()) {
    const platform =
      context.electronPlatformName === "mas" ? "darwin" : context.electronPlatformName;
    if (!lstatSync(bloodDir).isDirectory()) throw new Error(`Invalid Blood directory: ${bloodDir}`);
    pruneForeignDarwinExecd(bloodDir, platform, archName);
    const paths = blood.verifyBlood(
      bloodDir,
      platform,
      archName === "universal" ? ["arm64", "x64"] : [archName],
      { requireHelpers: true },
    );
    if (platform !== "win32") for (const path of paths) ensureExecutable(path);
  } else if (existsSync(bloodDir)) {
    throw new Error("Unexpected Blood helpers in a Rust-only package");
  }
  const bloodFrontendDir = join(resourcesDir, "blood-frontend");
  if (lstatSync(bloodFrontendDir, { throwIfNoEntry: false })) {
    const platform =
      context.electronPlatformName === "mas" ? "darwin" : context.electronPlatformName;
    if (!bloodFrontend.hasTargetFor(bloodFrontendDir, platform, archName)) {
      // Optional side-by-side bundle: drop cleanly when this package's
      // platform/arch target is not present in the staged manifest.
      rmSync(bloodFrontendDir, { recursive: true, force: true });
      console.log(
        `[afterPack] dropped optional Blood frontend without ${platform}-${archName} target`,
      );
    } else {
      const removedFrontend = bloodFrontend.pruneForeignBloodFrontend(
        bloodFrontendDir,
        platform,
        archName,
      );
      for (const path of removedFrontend) {
        console.log(`[afterPack] pruned foreign Blood frontend target ${path}`);
      }
      const frontendPaths = bloodFrontend.verifyBloodFrontend(
        bloodFrontendDir,
        platform,
        archName === "universal" ? ["arm64", "x64"] : [archName],
      );
      if (platform !== "win32") for (const path of frontendPaths) ensureExecutable(path);
      console.log(`[afterPack] verified Blood frontend for ${platform}-${archName}`);
    }
  }
  // Throws if a required native binary is missing or mis-packed, so a broken
  // app can never be packaged or published.
  if (context.electronPlatformName === "win32") {
    stageWindowsCrashHelper(context.appOutDir, context.packager.appInfo.productFilename);
  }
  assertComputerUseHelper(resourcesDir, context.electronPlatformName, archName);
};

#!/usr/bin/env node
// Stage-and-install packaging entrypoint.
//
// Why: building electron-builder against the project's workspace pulls in
// renderer-only transitive deps (mermaid, @adobe/react-spectrum, react-aria,
// cytoscape, ...) that Vite already bundles into dist/renderer/. Excluding them
// by glob is a moving target. Instead we copy the build artifacts into a clean
// staging directory, write a fresh package.json that lists ONLY the runtime
// externals reported by `scripts/scan-runtime-externals.mjs`, run a flat
// `npm install`, and run electron-builder there.

import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import blood from "../build/blood-helpers.cjs";
import { scanRuntimeExternals } from "./runtime-externals.mjs";
import { prepareDesktopCli } from "./prepare-desktop-cli.mjs";
import { desktopCliProgram } from "../packages/poracode-cli/lib/desktopBundle.mjs";
import { WINDOWS_HOSTD_ROLES } from "./lib/native-helper-prepare.mjs";
import { preparePackagedDeviceHub } from "./prepare-device-hub.mjs";
import { pinInstalledVersions, readRuntimeClosure } from "./runtime-closure.mjs";
import { npmInvocation, releaseScratchRoot } from "./server-host-tools.mjs";
import { execdResource, verifyRuntimeResources } from "../src/shared/runtimeResourceInventory.ts";
import { readPtyJobOwnerArtifact } from "../src/shared/ptyJobOwnerArtifact.ts";
import { readExecdArtifact } from "../src/shared/execdArtifact.ts";
import { SUPPORTED_LOCALES } from "../src/shared/locale.ts";
import {
  MAC_NOTARIZE_VERSION,
  verifyMacNotarizationDependency,
} from "./mac-notarization-dependency.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const requireFromHere = createRequire(import.meta.url);
const channelTable = requireFromHere("./electron-builder.shared.cjs");
const {
  restoreMacUpdaterManifests,
  snapshotMacUpdaterManifests,
  setMacUpdaterMinimumSystemVersion,
} = requireFromHere("./mac-updater-manifest.cjs");
const { supportEmail } = requireFromHere("../branding/contact.json");

// Runtime externals — packages tsdown does NOT inline into dist/main/*.cjs.
// Regenerate with `node scripts/scan-runtime-externals.mjs`.
const RUNTIME_DEPS = ["@anthropic-ai/claude-agent-sdk", "@sentry/electron", "@sentry/node", "ws"];

// devDependencies the stage needs to run electron-builder.
const STAGE_DEV_DEPS = ["electron", "electron-builder"];
const { ARCH_LINUX_DESKTOP_DEPENDS, PACKAGED_DIST_DIRS, PACKAGED_DIST_FILES } = channelTable;

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) {
      args._.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    if (eq >= 0) {
      args[a.slice(2, eq)] = a.slice(eq + 1);
    } else {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        args[a.slice(2)] = true;
      } else {
        args[a.slice(2)] = next;
        i++;
      }
    }
  }
  return args;
}

function run(command, commandArgs, options = {}) {
  const printable = [command, ...commandArgs].join(" ");
  const shellCommands = new Set(["npm", "npx"]);
  const commandLower = command.toLowerCase();
  const usesShellOnWindows =
    process.platform === "win32" &&
    (shellCommands.has(basename(command)) ||
      commandLower.endsWith(".cmd") ||
      commandLower.endsWith(".bat"));
  console.log(`\n[stage] $ ${printable}${options.cwd ? `  (cwd=${options.cwd})` : ""}`);
  const result = spawnSync(command, commandArgs, {
    stdio: "inherit",
    env: process.env,
    shell: usesShellOnWindows,
    ...options,
  });
  if (result.error) {
    throw new Error(`Command failed to start (${result.error.message}): ${printable}`);
  }
  if (result.status !== 0) {
    throw new Error(`Command failed (${result.status ?? "signal"}): ${printable}`);
  }
}

function detectHostPlatform() {
  if (process.platform === "darwin") return "mac";
  if (process.platform === "linux") return "linux";
  if (process.platform === "win32") return "win";
  throw new Error(`Unsupported host platform: ${process.platform}`);
}

const PLATFORM_FLAG = { mac: "--mac", linux: "--linux", win: "--win" };

// Arches each platform ships when the caller does not pin --arch. Must mirror
// the per-platform `target.arch` lists emitted by buildElectronBuilderConfig().
const DEFAULT_TARGET_ARCHES = {
  win: ["x64", "arm64"],
  mac: ["x64", "arm64"],
  linux: ["x64", "arm64"],
};

export function bloodFrontendTargetFor(platform, arch) {
  if (platform === "mac") return arch ? `darwin-${arch}` : "darwin-universal";
  if (platform === "win") return arch === "arm64" ? null : "win32-x64";
  if (platform === "linux") return arch ? `linux-${arch}` : null;
  return null;
}

export { ARCH_LINUX_DESKTOP_DEPENDS };

// A Windows host may run either Linux architecture. Check the copied
// binaries even when the packaging job reuses a prebuilt runtime.
export function verifyDesktopWslTargets(resourceRoot) {
  for (const name of ["wslfs", "wslexec"]) {
    const dir = join(resourceRoot, "wsl-helpers", name);
    const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
    for (const target of ["linux-x64", "linux-arm64"]) {
      const binary = join(dir, target, "poracode-" + name);
      const file = statSync(binary, { throwIfNoEntry: false });
      if (
        manifest.helper !== "poracode-" + name ||
        !manifest.targets?.includes(target) ||
        !file?.isFile() ||
        !file.size
      )
        throw new Error("Incomplete WSL helper staging for " + binary);
    }
  }
}

export function verifyDesktopPtyTargets(resourceRoot, arches) {
  for (const arch of arches)
    readPtyJobOwnerArtifact(join(resourceRoot, "pty-job-owner"), `win32-${arch}`);
}

export function verifyDesktopExecdTargets(resourceRoot, arches, platform = "win32") {
  const root = join(resourceRoot, "execd");
  execdResource(root);
  // Accept both electron-builder platform names ("win"/"mac"/"linux") and
  // Node platform names ("win32"/"darwin"/"linux"). Execd is staged
  // per-arch on every platform (darwin-x64/darwin-arm64, linux-<arch>,
  // win32-<arch>); there is no darwin-universal execd artifact.
  const prefix = platform === "win" ? "win32" : platform === "mac" ? "darwin" : platform;
  for (const arch of arches) readExecdArtifact(root, `${prefix}-${arch}`);
}

const DESKTOP_HOST_HELPERS = [
  { dir: "credstore", binary: "poracode-credstore" },
  { dir: "hostd", binary: "poracode-hostd" },
  { dir: "hostdb-writer", binary: "poracode-hostdb-writer" },
  { dir: "chrome-native-host", binary: "poracode-chrome-native-host" },
  { dir: "wsl-helpers/usage-scanner", binary: "poracode-usage-scanner" },
  { dir: "wsl-helpers/hook", binary: "poracode-hook" },
  { dir: "wsl-helpers/mcp-relay", binary: "poracode-mcp-relay" },
  { dir: "wsl-helpers/git-helper", binary: "poracode-git-helper" },
  { dir: "computer-use-helper", binary: "poracode-computer-use" },
];

const WINDOWS_WSL_LINUX_HELPERS = [
  { dir: "wsl-helpers/mcp-relay", binary: "poracode-mcp-relay" },
  { dir: "wsl-helpers/hook", binary: "poracode-hook" },
  { dir: "wsl-helpers/forge-http", binary: "poracode-forge-http" },
];

function verifyStagedHelperTargets(resourceRoot, { dir, binary }, targetIds) {
  const helperRoot = join(resourceRoot, dir);
  const manifestPath = join(helperRoot, "manifest.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`The desktop runtime requires a staged ${dir} manifest`);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  for (const targetId of targetIds) {
    const fileName = targetId.startsWith("win32-") ? `${binary}.exe` : binary;
    const binaryPath = join(helperRoot, targetId, fileName);
    const stat = statSync(binaryPath, { throwIfNoEntry: false });
    if (
      !Array.isArray(manifest.targets) ||
      !manifest.targets.includes(targetId) ||
      !stat?.isFile() ||
      stat.size === 0
    ) {
      throw new Error(`Incomplete ${dir} staging for ${targetId}: ${binaryPath}`);
    }
  }
}

export function verifyDesktopNativeHelpers(resourceRoot, arches, platform = "win") {
  const hostTargets =
    platform === "mac"
      ? ["darwin-universal"]
      : arches.map((arch) => `${platform === "win" ? "win32" : "linux"}-${arch}`);
  for (const helper of DESKTOP_HOST_HELPERS) {
    verifyStagedHelperTargets(resourceRoot, helper, hostTargets);
  }
  if (arches.some((arch) => blood.includeBlood(process.env, platform, arch))) {
    verifyStagedHelperTargets(
      resourceRoot,
      { dir: "relay", binary: "poracode-relay" },
      hostTargets,
    );
  }
  if (platform === "win") {
    for (const binary of WINDOWS_HOSTD_ROLES) {
      verifyStagedHelperTargets(resourceRoot, { dir: "hostd", binary }, hostTargets);
    }
    for (const helper of WINDOWS_WSL_LINUX_HELPERS) {
      verifyStagedHelperTargets(resourceRoot, helper, ["linux-x64", "linux-arm64"]);
    }
  }
}

// A missing peer of a runtime external surfaces as `ERR_MODULE_NOT_FOUND` deep
// inside SDK code at app launch. Walk each external's installed package.json
// and pull in any non-optional peer that the root itself declares as a dep —
// this stays explicit regardless of the installer's auto-peer behavior.
function expandPeerDeps(externals, rootPkg, nodeModulesDir) {
  const expanded = new Set();
  const rootHasDep = (name) =>
    Boolean(rootPkg.dependencies?.[name] ?? rootPkg.devDependencies?.[name]);

  for (const name of externals) {
    const pkgPath = join(nodeModulesDir, name, "package.json");
    if (!existsSync(pkgPath)) continue;
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    const peers = pkg.peerDependencies ?? {};
    const optionalPeers = pkg.peerDependenciesMeta ?? {};
    for (const peer of Object.keys(peers)) {
      if (optionalPeers[peer]?.optional) continue;
      if (!rootHasDep(peer)) continue;
      if (externals.includes(peer)) continue;
      expanded.add(peer);
    }
  }
  return [...expanded];
}

export function buildStagePackageJson(rootPkg, nodeModulesDir = join(repoRoot, "node_modules")) {
  const pinOptions = {
    rootPackage: {
      ...rootPkg,
      dependencies: { ...rootPkg.devDependencies, ...rootPkg.dependencies },
    },
    nodeModulesDir,
  };
  const peerDeps = expandPeerDeps(RUNTIME_DEPS, rootPkg, nodeModulesDir);
  const allRuntime = [...RUNTIME_DEPS, ...peerDeps];
  const dependencies = pinInstalledVersions(allRuntime, pinOptions);
  if (peerDeps.length > 0) {
    console.log(`[stage] pulled in peer deps: ${peerDeps.join(", ")}`);
  }

  const devDependencies = pinInstalledVersions(STAGE_DEV_DEPS, pinOptions);

  return {
    name: rootPkg.name,
    version: rootPkg.version,
    description: rootPkg.description ?? "",
    homepage: rootPkg.homepage,
    license: rootPkg.license,
    author: rootPkg.author,
    repository: rootPkg.repository,
    private: true,
    type: rootPkg.type ?? "module",
    main: rootPkg.main ?? "dist/main/main.cjs",
    dependencies,
    devDependencies,
    ...(rootPkg.overrides ? { overrides: rootPkg.overrides } : {}),
    engines: rootPkg.engines,
  };
}

function validateRuntimeDeps() {
  const emittedExternals = scanRuntimeExternals(repoRoot);
  const staged = new Set(RUNTIME_DEPS);
  const missing = emittedExternals.filter((name) => !staged.has(name));
  const emitted = new Set(emittedExternals);
  const stale = RUNTIME_DEPS.filter((name) => !emitted.has(name));
  if (missing.length > 0 || stale.length > 0) {
    const details = [
      missing.length > 0 ? `missing from RUNTIME_DEPS: ${missing.join(", ")}` : "",
      stale.length > 0 ? `not present in bundled output: ${stale.join(", ")}` : "",
    ]
      .filter(Boolean)
      .join("; ");
    throw new Error(
      `Runtime dependency staging is out of sync (${details}). ` +
        "Regenerate RUNTIME_DEPS with scripts/scan-runtime-externals.mjs before packaging.",
    );
  }
  console.log(`[stage] validated ${emittedExternals.length} emitted runtime dependencies`);
}

function copyDir(from, to) {
  if (!existsSync(from)) {
    throw new Error(`Required directory missing: ${from}`);
  }
  cpSync(from, to, { recursive: true });
}

export function copyDesktopResources(resources, destination) {
  const hub = join(resources, "device-hub");
  cpSync(resources, destination, {
    recursive: true,
    filter: (source) => dirname(source) !== hub || basename(source) === "bootstrap.mjs",
  });
}

// Sizes the freedesktop hicolor theme declares. Desktops ignore an icon in any
// other size folder and show a generic one in the dock and app menu.
export const LINUX_ICON_SIZES = [16, 24, 32, 48, 64, 128, 256, 512];

/** Render `source` at every Linux theme size, named the way electron-builder reads them. */
export async function writeLinuxIcons(source, outputDir) {
  const { default: sharp } = await import("sharp");
  mkdirSync(outputDir, { recursive: true });
  for (const size of LINUX_ICON_SIZES) {
    await sharp(source)
      .resize(size, size)
      .png()
      .toFile(join(outputDir, `${size}x${size}.png`));
  }
}

function copyPackagedDist(stageRoot) {
  const stageDistRoot = join(stageRoot, "dist");
  mkdirSync(stageDistRoot, { recursive: true });
  for (const dir of PACKAGED_DIST_DIRS) {
    copyDir(resolve(repoRoot, "dist", dir), join(stageDistRoot, dir));
  }
}

// These optional SEA binaries are never used by our provider launcher. Keep
// the other optionals: dmg-builder requires dmg-license even during import.
function pruneStageBinaries(stageRoot) {
  const anthropicDir = join(stageRoot, "node_modules", "@anthropic-ai");
  if (!existsSync(anthropicDir)) return;
  let pruned = 0;
  for (const entry of readdirSync(anthropicDir)) {
    if (entry.startsWith("claude-agent-sdk-") && entry !== "claude-agent-sdk") {
      rmSync(join(anthropicDir, entry), { recursive: true, force: true });
      pruned += 1;
    }
  }
  if (pruned > 0)
    console.log(`[stage] pruned ${pruned} @anthropic-ai/claude-agent-sdk-* platform pack(s)`);
}

// Staged by scripts/prepare-locked-computer-use.mjs (macOS only).
const LOCKED_COMPUTER_USE_DIR = "resources/locked-computer-use";
const LOCKED_COMPUTER_USE_BUNDLE = "PoracodeLockedUse.bundle";

export function verifyLockedComputerUseResources(resourceDir) {
  for (const entry of [
    `${LOCKED_COMPUTER_USE_BUNDLE}/Contents/Info.plist`,
    `${LOCKED_COMPUTER_USE_BUNDLE}/Contents/MacOS/PoracodeLockedUse`,
    "locked-computer-use-installer",
    "README.md",
  ]) {
    if (!existsSync(join(resourceDir, entry))) {
      throw new Error(
        `macOS packaging requires the staged locked computer use plug-in (missing ${entry}). Run node scripts/prepare-locked-computer-use.mjs first.`,
      );
    }
  }
}

function copyArtifactsBack(stageReleaseDir, outputDir) {
  mkdirSync(outputDir, { recursive: true });
  const copied = [];
  if (!existsSync(stageReleaseDir)) {
    throw new Error(`electron-builder produced no output at ${stageReleaseDir}`);
  }
  for (const entry of readdirSync(stageReleaseDir)) {
    const from = join(stageReleaseDir, entry);
    const stat = statSync(from);
    const to = join(outputDir, entry);
    if (stat.isFile()) {
      cpSync(from, to);
    } else if (stat.isDirectory()) {
      rmSync(to, { recursive: true, force: true });
      // verbatimSymlinks preserves the original (often relative) symlink
      // targets. Without it, macOS .framework bundles get their internal
      // symlinks rewritten to point back into the now-deleted stage tmpdir.
      cpSync(from, to, { recursive: true, verbatimSymlinks: true });
    } else {
      continue;
    }
    copied.push(to);
  }
  return copied;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const platform = args.platform ?? detectHostPlatform();
  const arch =
    args.arch ??
    (platform === "linux"
      ? process.platform === "linux" && process.arch === "arm64"
        ? "arm64"
        : "x64"
      : undefined);
  const target = args.target; // optional, e.g. dmg/zip/nsis/AppImage/deb
  const skipBuild = Boolean(args["skip-build"]);
  const checkRuntimeDeps = Boolean(args["check-runtime-deps"]);
  const publish = args.publish ?? "never";
  const outputDir = resolve(repoRoot, args["output-dir"] ?? "release");
  const keepStage = Boolean(args["keep-stage"]);

  if (!PLATFORM_FLAG[platform]) {
    throw new Error(`Unknown platform "${platform}". Expected mac/linux/win.`);
  }
  if (arch && !DEFAULT_TARGET_ARCHES[platform].includes(arch)) {
    throw new Error(
      `Unsupported arch "${arch}" for platform "${platform}". Expected ${DEFAULT_TARGET_ARCHES[platform].join("/")}.`,
    );
  }
  if (platform === "mac" && publish !== "never") {
    throw new Error(
      "macOS update metadata is finalized after packaging. Use --publish never and upload the completed release artifacts separately.",
    );
  }

  const channel = channelTable.normalizeChannel(
    process.env.PORACODE_RELEASE_CHANNEL ?? process.env.PORACODE_CHANNEL,
  );
  const helperEnv = {
    ...process.env,
    PORACODE_CHANNEL: channel,
    PORACODE_RELEASE_CHANNEL: channel,
    PORACODE_RELEASE_BUILD: "1",
    PORACODE_NATIVE_CARGO_PROFILE: process.env.PORACODE_NATIVE_CARGO_PROFILE || "release",
  };

  // 1. Build dist artifacts unless caller already did it.
  if (!skipBuild) {
    run("bun", ["run", "build"], { cwd: repoRoot, env: helperEnv });
    run("bun", ["run", "clean:sourcemaps"], { cwd: repoRoot, env: helperEnv });
    const targetArgs = ["--require", "--platform", platform];
    if (arch && platform !== "mac") targetArgs.push("--arch", arch);
    for (const script of [
      "scripts/prepare-computer-use-helper.mjs",
      "scripts/prepare-mcp-relay.mjs",
      "scripts/prepare-git-helper.mjs",
      "scripts/prepare-credstore.mjs",
      "scripts/prepare-hostdb-writer.mjs",
      "scripts/prepare-hostd.mjs",
      "scripts/prepare-chrome-native-host.mjs",
      "scripts/prepare-usage-scanner.mjs",
      "scripts/prepare-hook.mjs",
    ]) {
      run("node", [script, ...targetArgs], { cwd: repoRoot, env: helperEnv });
    }
    // Builds for this machine only. prepareDesktopCli refuses another target.
    run("node", ["scripts/prepare-cli.mjs", "--require"], { cwd: repoRoot, env: helperEnv });
    if (blood.includeBlood(helperEnv, platform, arch)) {
      run("node", ["scripts/prepare-relay.mjs", ...targetArgs], { cwd: repoRoot, env: helperEnv });
      run("node", ["scripts/prepare-blood-helpers.mjs"], { cwd: repoRoot, env: helperEnv });
    }
    const bloodFrontendTarget = bloodFrontendTargetFor(platform, arch);
    if (
      bloodFrontendTarget &&
      (helperEnv.PORACODE_BLOOD_FRONTEND_BIN?.trim() ||
        helperEnv.PORACODE_BLOOD_FRONTEND_SOURCE?.trim())
    ) {
      run("node", ["scripts/prepare-blood-frontend.mjs", "--target", bloodFrontendTarget], {
        cwd: repoRoot,
        env: helperEnv,
      });
    }
    if (platform === "mac") {
      run("node", ["scripts/prepare-locked-computer-use.mjs"], { cwd: repoRoot, env: helperEnv });
    }
    if (platform === "win") {
      run("node", ["scripts/prepare-wslfs.mjs", "--require"], { cwd: repoRoot, env: helperEnv });
      run("node", ["scripts/prepare-wslexec.mjs", "--require"], { cwd: repoRoot, env: helperEnv });
      run(
        "node",
        ["scripts/prepare-forge-http.mjs", "--platform", "win", "--windows-only", "--require"],
        {
          cwd: repoRoot,
          env: helperEnv,
        },
      );
    }
    run("bun", ["run", "prepare:package-assets"], { cwd: repoRoot, env: helperEnv });
  }

  // Fail before the expensive clean install/rebuild if tsdown emitted a new
  // external that the curated staging package would otherwise omit.
  validateRuntimeDeps();
  if (checkRuntimeDeps) {
    return;
  }
  const runtimeClosure = readRuntimeClosure(join(repoRoot, "dist/main"));
  const includePtyOwner = runtimeClosure.resources.some(
    (resource) => resource.kind === "pty-job-owner",
  );
  const includeExecd = runtimeClosure.resources.some((resource) => resource.kind === "execd");
  if (platform === "win" && !includePtyOwner)
    throw new Error(
      "Windows packaging requires a runtime built with the prepared PTY job owner. Rebuild before packaging.",
    );
  if (!includeExecd)
    throw new Error(
      `${platform === "win" ? "Windows" : platform === "mac" ? "macOS" : "Linux"} packaging requires a runtime built with the prepared execd resource. Rebuild before packaging.`,
    );
  if (platform === "mac") verifyLockedComputerUseResources(join(repoRoot, LOCKED_COMPUTER_USE_DIR));
  verifyRuntimeResources(runtimeClosure.resources, {
    agentPlugins: { path: join(repoRoot, "resources/agent-plugins"), layout: "staged" },
    bundledPlugins: join(repoRoot, "resources/plugins"),
    ptyJobOwner: join(repoRoot, "resources/pty-job-owner"),
    execd: join(repoRoot, "resources/execd"),
  });
  if (platform === "win") {
    verifyDesktopPtyTargets(join(repoRoot, "resources"), arch ? [arch] : DEFAULT_TARGET_ARCHES.win);
  }
  verifyDesktopExecdTargets(
    join(repoRoot, "resources"),
    arch ? [arch] : DEFAULT_TARGET_ARCHES[platform],
    platform,
  );

  // 2. Create the stage in tmp (outside the workspace). Canonicalize through
  // realpathSync so symlinked tmpdirs (macOS /var -> /private/var) keep
  // packaged resource custody checks free of symlink segments.
  const stageRoot = realpathSync.native(mkdtempSync(join(releaseScratchRoot(), "poracode-stage-")));
  console.log(`[stage] root: ${stageRoot}`);

  try {
    // 3. Copy build artifacts.
    copyPackagedDist(stageRoot);
    copyDir(resolve(repoRoot, "build"), join(stageRoot, "build"));
    if (platform === "linux") {
      const source = channel === "nightly" ? "icon-nightly.png" : "icon.png";
      await writeLinuxIcons(join(stageRoot, "build", source), join(stageRoot, "build/linux-icons"));
    }
    copyDesktopResources(resolve(repoRoot, "resources"), join(stageRoot, "resources"));
    verifyRuntimeResources(runtimeClosure.resources, {
      agentPlugins: { path: join(stageRoot, "resources/agent-plugins"), layout: "staged" },
      bundledPlugins: join(stageRoot, "resources/plugins"),
      ptyJobOwner: join(stageRoot, "resources/pty-job-owner"),
      execd: join(stageRoot, "resources/execd"),
    });
    if (platform === "win") {
      verifyDesktopWslTargets(join(stageRoot, "resources"));
      verifyDesktopPtyTargets(
        join(stageRoot, "resources"),
        arch ? [arch] : DEFAULT_TARGET_ARCHES.win,
      );
    }
    verifyDesktopExecdTargets(
      join(stageRoot, "resources"),
      arch ? [arch] : DEFAULT_TARGET_ARCHES[platform],
      platform,
    );
    verifyDesktopNativeHelpers(
      join(stageRoot, "resources"),
      arch ? [arch] : DEFAULT_TARGET_ARCHES[platform],
      platform,
    );
    const rootPkg = JSON.parse(readFileSync(resolve(repoRoot, "package.json"), "utf8"));
    // Fails before the install below when the native program was not staged.
    const desktopCli = prepareDesktopCli({
      stageRoot,
      appVersion: rootPkg.version,
      platform: nodePlatform(platform),
      arch,
    });
    const stagedResources = {
      includeCredstore: true,
      includeTuiManifest: desktopCli.includeTuiManifest,
      includeBloodFrontend: existsSync(join(stageRoot, "resources/blood-frontend/manifest.json")),
    };

    // 4. Generate stage package.json.
    const stagePkg = buildStagePackageJson(rootPkg);
    if (platform === "mac") {
      stagePkg.overrides = { ...stagePkg.overrides, "@electron/notarize": MAC_NOTARIZE_VERSION };
    }
    writeFileSync(join(stageRoot, "package.json"), `${JSON.stringify(stagePkg, null, 2)}\n`);

    // 5. Stage the initial electron-builder config.
    const initialMacArtifactKind = macArtifactKindFor(platform, target);
    writeFileSync(
      join(stageRoot, "electron-builder.yml"),
      buildElectronBuilderConfig(
        initialMacArtifactKind,
        platform,
        includePtyOwner,
        arch,
        includeExecd,
        stagedResources,
      ),
    );

    // 6. Use a fresh flat npm layout: electron-builder's dependency collector
    // cannot reliably walk the workspace's virtual-store links on Windows.
    const npm = npmInvocation([
      "install",
      "--include=dev",
      "--ignore-scripts=false",
      "--no-audit",
      "--no-fund",
      "--loglevel=error",
    ]);
    run(npm.command, npm.args, { cwd: stageRoot, shell: npm.shell });
    if (platform === "mac") {
      const notarizeVersion = verifyMacNotarizationDependency(stageRoot);
      console.log(
        `[stage] verified macOS notarization dependency: @electron/notarize@${notarizeVersion}`,
      );
    }

    pruneStageBinaries(stageRoot);
    // SQLite ships N-API prebuilds; afterPack keeps the target architecture.
    const targetArches = arch ? [arch] : DEFAULT_TARGET_ARCHES[platform];
    await preparePackagedDeviceHub(stageRoot, { platform, arches: targetArches });

    // 7. Run electron-builder against the stage.
    const electronBuilderBin = join(
      stageRoot,
      "node_modules",
      ".bin",
      process.platform === "win32" ? "electron-builder.cmd" : "electron-builder",
    );
    const runElectronBuilder = (
      selectedTarget,
      macArtifactKind = macArtifactKindFor(platform, selectedTarget),
    ) => {
      desktopCli.writeManifest({
        channel,
        executableName:
          platform === "mac"
            ? channelTable.macExecutableNameFor(channel, macArtifactKind)
            : platform === "linux"
              ? linuxDesktopExecutableName(channel)
              : `${channelTable.productNameFor(channel)}.exe`,
      });
      if (platform === "mac") {
        writeFileSync(
          join(stageRoot, "electron-builder.yml"),
          buildElectronBuilderConfig(
            macArtifactKind,
            platform,
            includePtyOwner,
            arch,
            includeExecd,
            stagedResources,
          ),
        );
      }
      const electronBuilderArgs = [PLATFORM_FLAG[platform]];
      if (selectedTarget) {
        electronBuilderArgs.push(
          ...targetArches.map((targetArch) => `${selectedTarget}:${targetArch}`),
        );
      } else if (arch) {
        electronBuilderArgs.push(`--${arch}`);
      }
      electronBuilderArgs.push("--publish", publish);
      run(electronBuilderBin, electronBuilderArgs, { cwd: stageRoot });
    };

    if (platform === "mac" && !target) {
      // Build updater ZIPs first with the legacy technical executable name so
      // Lightcode -> Poracode does not trigger Squirrel's broken outer-bundle
      // rename. Then build branded DMGs for fresh/manual installs. The second
      // pass overwrites the channel manifest with DMG metadata, so preserve the
      // updater ZIP manifest around it and restore that as the published feed.
      runElectronBuilder("zip", "updater");
      const updaterManifests = snapshotMacUpdaterManifests(join(stageRoot, "release"));
      if (updaterManifests.size === 0) {
        throw new Error("macOS updater ZIP build produced no channel manifest");
      }
      runElectronBuilder("dmg", "branded");
      restoreMacUpdaterManifests(join(stageRoot, "release"), updaterManifests);
    } else {
      runElectronBuilder(target);
    }

    if (platform === "mac") {
      setMacUpdaterMinimumSystemVersion(join(stageRoot, "release"));
    }

    // 8. Copy artifacts back to release/.
    const copied = copyArtifactsBack(join(stageRoot, "release"), outputDir);
    console.log(`\n[stage] artifacts:`);
    for (const a of copied) console.log(`  ${a}`);
  } finally {
    if (keepStage) {
      console.log(`[stage] kept staging dir at ${stageRoot}`);
    } else {
      rmSync(stageRoot, { recursive: true, force: true });
    }
  }
}

// macOS ZIP updates ship under the legacy executable name as a Squirrel.Mac
// migration bridge; DMGs and every other platform stay fully Poracode-branded.
function macArtifactKindFor(platform, target) {
  return platform === "mac" && target === "zip" ? "updater" : "branded";
}

export function buildElectronBuilderConfig(
  macArtifactKind = "branded",
  platform,
  includePtyOwner = platform === "win",
  arch,
  includeExecd = ["win", "mac", "linux"].includes(platform),
  {
    includeCredstore = true,
    includeTuiManifest = false,
    includeBloodFrontend = existsSync(join(repoRoot, "resources/blood-frontend/manifest.json")),
  } = {},
) {
  // Generate the staged electron-builder config with a drastically simplified
  // `files:` block — the stage's node_modules contains only the runtime
  // externals we listed, so we can include all of node_modules without dragging
  // renderer-only transitive peers along.
  //
  // Channel-keyed values come from scripts/electron-builder.shared.cjs.
  const channel = channelTable.normalizeChannel(
    process.env.PORACODE_RELEASE_CHANNEL ?? process.env.PORACODE_CHANNEL,
  );
  const appId = channelTable.appIdFor(channel);
  const productName = channelTable.productNameFor(channel);
  const updaterChannel = channelTable.updaterChannelFor(channel);
  // Versioned desktop artifacts already encode the channel in `${version}`;
  // unversioned AppImage filenames keep the channel prefix to avoid collisions.
  const unversionedPrefix = channelTable.artifactPrefixFor(channel);
  const iconSuffix = channel === "nightly" ? "-nightly" : "";
  const runtimeIconSuffix = channel === "nightly" ? "-nightly-mac" : "-mac";
  const macExecutableName = channelTable.macExecutableNameFor(channel, macArtifactKind);
  const publishChannelLine = updaterChannel ? `\n  channel: ${updaterChannel}` : "";
  const includeDesktopCli = ["win", "mac", "linux"].includes(platform);
  // electron-builder expands ${arch} for each package that it builds. Only this
  // folder is copied, without the manifest.json of resources/cli.
  const desktopCliProgramPath = includeDesktopCli
    ? desktopCliProgram(nodePlatform(platform), "x64").replace("linux-x64", "linux-${arch}")
    : "";
  const desktopCliFolder = dirname(desktopCliProgramPath);
  const desktopCliResources = includeDesktopCli
    ? `\n  - from: resources/desktop-cli\n    to: desktop-cli\n    filter:\n      - "**/*"` +
      `\n  - from: resources/${desktopCliFolder}\n    to: ${desktopCliFolder}\n    filter:\n      - "**/*"`
    : "";
  const tuiResources = includeTuiManifest
    ? "\n  - from: resources/tui/manifest.json\n    to: tui/manifest.json"
    : "";
  // The plug-in bundle is signed as a whole (electron-builder only walks
  // .app/.framework directories and loose Mach-O files on its own).
  const lockedComputerUseResources =
    platform === "mac"
      ? `\n  - from: ${LOCKED_COMPUTER_USE_DIR}\n    to: locked-computer-use\n    filter:\n      - "**/*"`
      : "";
  const lockedComputerUseBinaries =
    platform === "mac"
      ? `\n  binaries:\n    - Contents/Resources/locked-computer-use/${LOCKED_COMPUTER_USE_BUNDLE}`
      : "";
  const ptyOwnerResources = includePtyOwner
    ? '\n  - from: resources/pty-job-owner\n    to: pty-job-owner\n    filter:\n      - "**/*"'
    : "";
  const execdResources = includeExecd
    ? '\n  - from: resources/execd\n    to: execd\n    filter:\n      - "**/*"'
    : "";
  const credstoreResources = includeCredstore
    ? '\n  - from: resources/credstore\n    to: credstore\n    filter:\n      - "**/*"'
    : "";
  const bloodResources = blood.includeBlood(process.env, platform, arch)
    ? '\n  - from: resources/relay\n    to: relay\n    filter:\n      - "**/*"\n  - from: resources/blood-helpers\n    to: blood-helpers\n    filter:\n      - "**/*"'
    : "";
  const includeBloodFrontendForTarget =
    includeBloodFrontend && !(platform === "win" && arch === "arm64");
  const bloodFrontendResources = includeBloodFrontendForTarget
    ? '\n  - from: resources/blood-frontend\n    to: blood-frontend\n    filter:\n      - "**/*"'
    : "";
  // electron-builder matches suffixes, so qualify exclusions with the Blood
  // directory. The identically named Rust helpers must keep their usual signing.
  const signedBloodFiles =
    platform === "win" && bloodResources
      ? blood
          .layout("win32", ["x64"])
          .filter((item) => item.slot !== "execd")
          .flatMap(({ dir, files }) =>
            files.map(
              ({ target, filename }) =>
                "\n    - " +
                JSON.stringify("!" + win32.join("blood-helpers", dir, target, filename)),
            ),
          )
          .join("")
      : "";
  const signedBloodFrontendFiles =
    platform === "win" && bloodFrontendResources
      ? "\n    - " +
        JSON.stringify(
          "!" + win32.join("blood-frontend", "win32-x64", "poracode-blood-frontend.exe"),
        )
      : "";
  // Ships unsigned like the Blood helpers. The folder keeps this to one file.
  const signedDesktopCli =
    platform === "win"
      ? `\n    - ${JSON.stringify(`!${win32.join("resources", desktopCliProgramPath)}`)}`
      : "";
  const macIgnore = [];
  if (platform === "mac" && process.env.PORACODE_PRESIGNED_EXECD === "1")
    macIgnore.push("Contents/Resources/execd/darwin-(arm64|x64)/execd-v1$");
  if (platform === "mac" && bloodResources) macIgnore.push("Contents/Resources/blood-helpers/");
  if (
    platform === "mac" &&
    bloodFrontendResources &&
    process.env.PORACODE_PRESIGNED_BLOOD_FRONTEND === "1"
  )
    macIgnore.push("Contents/Resources/blood-frontend/");
  const hostdbWriterResources =
    '\n  - from: resources/hostdb-writer\n    to: hostdb-writer\n    filter:\n      - "**/*"';
  const hostdResources = '\n  - from: resources/hostd\n    to: hostd\n    filter:\n      - "**/*"';
  const macEntitlements = "build/entitlements.mac.plist";
  const macEntitlementsInherit = "build/entitlements.mac.plist";
  const electronLanguages = [
    ...new Set(
      SUPPORTED_LOCALES.flatMap((locale) =>
        locale === "en" ? ["en-US", "en-GB"] : [locale, locale.replaceAll("-", "_")],
      ),
    ),
  ];
  const packagedDistFilesYaml = PACKAGED_DIST_FILES.map((glob) =>
    glob.startsWith("!") ? `  - "${glob}"` : `  - ${glob}`,
  ).join("\n");
  const archListYaml = (targetPlatform) =>
    (arch && (!platform || platform === targetPlatform)
      ? [arch]
      : DEFAULT_TARGET_ARCHES[targetPlatform]
    )
      .map((item) => `        - ${item}`)
      .join("\n");
  const pacmanDependsYaml = ARCH_LINUX_DESKTOP_DEPENDS.map((dep) => `    - ${dep}`).join("\n");
  const linuxExecutableName = linuxDesktopExecutableName(channel);

  return `appId: ${appId}
productName: ${productName}
copyright: Copyright (C) 2026 Poracode
electronLanguages: ${JSON.stringify(electronLanguages)}

directories:
  output: release
  buildResources: build

files:
${packagedDistFilesYaml}
  - package.json
  - node_modules/**/*
  - "!node_modules/**/*.map"
  - "!node_modules/effect/src/**/*"
  # The SDK's optionalDependencies include a 200+MB precompiled \`claude\` SEA
  # binary per platform. We ship without it; users provide \`claude\` via PATH.
  - "!node_modules/@anthropic-ai/claude-agent-sdk-*/**/*"

extraResources:${bloodResources}${bloodFrontendResources}${desktopCliResources}${tuiResources}${ptyOwnerResources}${execdResources}${credstoreResources}${hostdbWriterResources}${hostdResources}
  - from: resources/third-party
    to: third-party
    filter:
      - "**/*"
  - from: resources/device-hub
    to: device-hub
    filter:
      - "**/*"
  - from: resources/computer-use-helper
    to: computer-use-helper
    filter:
      - "**/*"${lockedComputerUseResources}
  - from: resources/chrome-native-host
    to: chrome-native-host
    filter:
      - "**/*"
  - from: resources/wsl-helpers
    to: wsl-helpers
    filter:
      - "**/*"
  - from: resources/agent-plugins
    to: agent-plugins
    filter:
      - "**/*"
  - from: resources/skills
    to: skills
    filter:
      - "**/*"
  - from: resources/plugins
    to: plugins
    filter:
      - "**/*"
  - from: build/icon${runtimeIconSuffix}.png
    to: app-icon.png
  - from: build/tray-icon${iconSuffix}.ico
    to: tray-icon.ico
  - from: build/tray-icon${iconSuffix}-dark.ico
    to: tray-icon-dark.ico
  - from: build/tray-icon-mac.png
    to: tray-icon-mac.png
  - from: build/tray-icon-mac@2x.png
    to: tray-icon-mac@2x.png

extraMetadata:
  main: dist/main/main.cjs
  desktopName: ${linuxExecutableName}.desktop

toolsets:
  # Static FUSE3-compatible type-2 AppImage runtime so AppImages launch on
  # Arch / Omarchy 4.5 and modern distros without legacy libfuse2.
  appimage: "1.0.3"

asar: true
asarUnpack:
  # Electron resolves these through app.asar, hostd needs their physical paths.
  - dist/renderer/**/*
  - dist/main/cursorSdkWorker.mjs
  - dist/main/sidecarEntry.cjs
  - node_modules/@anthropic-ai/claude-agent-sdk/**/*

afterPack: build/after-pack.cjs

publish:
  provider: github
  owner: Porabuild
  repo: Poracode${publishChannelLine}

win:
  # Both helpers are hash-verified at runtime; electron-builder signing would
  # change their bytes after verification, so they are not Authenticode-signed here.
  signExts:
    - "!execd-v1.exe"
    - "!poracode-pty-job-owner.exe"${signedDesktopCli}${signedBloodFiles}${signedBloodFrontendFiles}
  target:
    - target: nsis
      arch:
${archListYaml("win")}
  icon: build/icon${iconSuffix}.ico

nsis:
  oneClick: false${platform === "win" ? "\n  include: build/desktop-cli.nsh" : ""}
  perMachine: false
  allowToChangeInstallationDirectory: true
  buildUniversalInstaller: false
  artifactName: Poracode-\${version}-\${arch}.\${ext}

appImage:
  # A stable outer filename keeps the installed CLI binding valid through updates.
  artifactName: ${unversionedPrefix}-Linux-\${arch}.\${ext}

linux:
  executableName: ${linuxExecutableName}
  syncDesktopName: true
  target:
    - target: AppImage
      arch:
${archListYaml("linux")}
    - target: deb
      arch:
${archListYaml("linux")}
    - target: pacman
      arch:
${archListYaml("linux")}
  icon: build/linux-icons
  category: Development
  maintainer: Porabuild <${supportEmail}>
  artifactName: Poracode-\${version}-\${arch}.\${ext}

pacman:
  compression: zstd
  depends:
${pacmanDependsYaml}

mac:
  minimumSystemVersion: "13.0.0"
  executableName: ${macExecutableName}
  target:
    - target: dmg
      arch:
${archListYaml("mac")}
    - target: zip
      arch:
${archListYaml("mac")}
  icon: build/icon${iconSuffix}.icns
  category: public.app-category.developer-tools
  artifactName: Poracode-\${version}-\${arch}.\${ext}
  hardenedRuntime: true${macIgnore.length ? `\n  signIgnore: ${JSON.stringify(macIgnore)}` : ""}
  gatekeeperAssess: false
  extendInfo:
    NSMicrophoneUsageDescription: Poracode uses the microphone for local voice input in the composer.
  entitlements: ${macEntitlements}
  entitlementsInherit: ${macEntitlementsInherit}${lockedComputerUseBinaries}
  notarize: true

npmRebuild: false
`;
}

function nodePlatform(platform) {
  return platform === "mac" ? "darwin" : platform === "win" ? "win32" : platform;
}

function linuxDesktopExecutableName(channel) {
  // Keep the package manager's GUI symlink separate from the terminal command.
  return channel === "nightly" ? "poracode-nightly-desktop" : "poracode-desktop";
}

if (
  process.argv[1] &&
  realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url))
) {
  main().catch((error) => {
    console.error(error instanceof Error ? (error.stack ?? error.message) : error);
    process.exit(1);
  });
}

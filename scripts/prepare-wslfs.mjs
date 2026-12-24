#!/usr/bin/env node

/**
 * Stages the `poracode-wslfs` distro-local filesystem service into
 * `resources/wsl-helpers/wslfs/<target>/`.
 *
 * Unlike the other native helpers this binary is NEVER a host-platform
 * artifact: it only ever runs inside WSL distros, so both linux targets
 * (x64, arm64) build on every host — the pure-Rust dependency tree links
 * statically through rust-lld without needing musl-gcc, which the shared
 * helper driver's host-platform model cannot express. That is why this
 * script is standalone rather than a spec over native-helper-prepare.mjs.
 *
 * Required on Windows and when cross-packaging with --require. `--dev` keeps a
 * staged build whose sources are unchanged and may reuse one from another
 * worktree; packaging always compiles.
 */

import {
  existsSync,
  mkdirSync,
  copyFileSync,
  readFileSync,
  writeFileSync,
  statSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import {
  binarySha256,
  cargoWorkspace,
  helperFingerprint,
  launcherBuilds,
  nativeCargoEnv,
  ownsCargoTarget,
  withNativeBuildGateSync,
} from "./lib/native-helper-prepare.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const crateRoot = join(repoRoot, "native");
const resourcesRoot = join(repoRoot, "resources", "wsl-helpers", "wslfs");
const protocolPath = join(repoRoot, "native", "wslfs", "src", "protocol.rs");

const TARGETS = [
  {
    id: "linux-x64",
    triple: "x86_64-unknown-linux-musl",
    linkerEnv: "CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER",
  },
  {
    id: "linux-arm64",
    triple: "aarch64-unknown-linux-musl",
    linkerEnv: "CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER",
  },
];

const development = process.argv.includes("--dev");
const requireBuild = process.platform === "win32" || process.argv.includes("--require");

function wslfsProtocolVersion() {
  const source = readFileSync(protocolPath, "utf8");
  const match = /^pub const WSLFS_PROTOCOL_VERSION:\s*u32\s*=\s*(\d+);/mu.exec(source);
  if (!match) {
    throw new Error(`could not read WSLFS_PROTOCOL_VERSION from ${protocolPath}`);
  }
  return Number(match[1]);
}

function cargoVersion() {
  const probe = spawnSync("cargo", ["--version"], { encoding: "utf8" });
  return probe.status === 0 ? probe.stdout.trim() : null;
}

function failOrWarn(message) {
  if (requireBuild) {
    console.error(`[prepare-wslfs] ${message}`);
    process.exit(1);
  }
  console.warn(`[prepare-wslfs] ${message}; WSL filesystem operations will be unavailable`);
  process.exit(0);
}

if (!cargoVersion()) {
  failOrWarn("cargo is unavailable");
}

const binaryName = "poracode-wslfs";
const manifestPath = join(resourcesRoot, "manifest.json");
const stagedPath = (target) => join(resourcesRoot, target.id, binaryName);
const workspace = cargoWorkspace(crateRoot);
const sourceFingerprint = () =>
  helperFingerprint({ repoRoot, scriptName: "prepare-wslfs", binaryName, ...workspace });
const fingerprint = sourceFingerprint();

function writeManifest() {
  const manifest = {
    helper: binaryName,
    protocolVersion: wslfsProtocolVersion(),
    sourceFingerprint: fingerprint,
    targets: TARGETS.map((target) => target.id),
    binarySha256: Object.fromEntries(
      TARGETS.map((target) => [target.id, binarySha256(stagedPath(target))]),
    ),
    builtAt: new Date().toISOString(),
  };
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log("[prepare-wslfs] manifest written");
}

function stageIsCurrent() {
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    return (
      manifest.sourceFingerprint === fingerprint &&
      TARGETS.every(
        (target) => manifest.binarySha256[target.id] === binarySha256(stagedPath(target)),
      )
    );
  } catch {
    return false;
  }
}

const builds = launcherBuilds({
  repoRoot,
  name: "prepare-wslfs",
  sourceSha256: fingerprint,
  enabled: development,
});
if (development) {
  if (stageIsCurrent()) {
    console.log("[prepare-wslfs] staged helpers are current, skipping");
    process.exit(0);
  }
  if (builds.restoreAll(TARGETS.map((target) => [target.id, stagedPath(target)]))) {
    console.log("[prepare-wslfs] reused a build shared by another checkout");
    writeManifest();
    process.exit(0);
  }
}

for (const target of TARGETS) {
  const add = spawnSync("rustup", ["target", "add", target.triple], {
    cwd: crateRoot,
    stdio: "pipe",
  });
  if (add.status !== 0) {
    failOrWarn(`rustup target add ${target.triple} failed: ${add.stderr?.toString() ?? "unknown"}`);
  }
}

mkdirSync(resourcesRoot, { recursive: true });

withNativeBuildGateSync(
  (gateEnv) => {
    const baseEnv = nativeCargoEnv({ ...process.env, ...gateEnv });
    for (const target of TARGETS) {
      const destination = stagedPath(target);
      const env = { ...baseEnv, [target.linkerEnv]: "rust-lld" };
      console.log(`[prepare-wslfs] building ${target.triple}`);
      const build = spawnSync(
        "cargo",
        ["build", "--release", "--locked", "-p", "poracode-wslfs", "--target", target.triple],
        { cwd: crateRoot, env, stdio: "inherit" },
      );
      if (build.status !== 0) {
        failOrWarn(`cargo build failed for ${target.triple}`);
      }
      const targetDir = process.env.CARGO_TARGET_DIR
        ? join(process.env.CARGO_TARGET_DIR, target.triple, "release", "poracode-wslfs")
        : join(crateRoot, "target", target.triple, "release", "poracode-wslfs");
      if (!existsSync(targetDir) || statSync(targetDir).size === 0) {
        failOrWarn(`built binary missing at ${targetDir}`);
      }
      mkdirSync(dirname(destination), { recursive: true });
      copyFileSync(targetDir, destination);
      if (ownsCargoTarget(repoRoot, targetDir)) builds.compiled(target.id, targetDir);
      console.log(`[prepare-wslfs] staged ${target.id} (${statSync(destination).size} bytes)`);
    }
  },
  { command: "prepare-wslfs", cwd: repoRoot },
);

if (sourceFingerprint() !== fingerprint)
  failOrWarn("native workspace inputs changed during the helper build; rerun preparation");
writeManifest();
builds.share(TARGETS.map((target) => target.id));

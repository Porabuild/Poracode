#!/usr/bin/env node

/**
 * Stages the `poracode-wslexec` distro-local execution custody service into
 * `resources/wsl-helpers/wslexec/<target>/`.
 *
 * Unlike the other native helpers this binary is NEVER a host-platform
 * artifact: it only ever runs inside WSL distros, so both linux targets
 * (x64, arm64) build on every host — the pure-Rust dependency tree links
 * statically through rust-lld without needing musl-gcc, which the shared
 * helper driver's host-platform model cannot express. That is why this
 * script is standalone rather than a spec over native-helper-prepare.mjs.
 *
 * Fallback honesty: when cargo is unavailable or a target cannot build,
 * the script warns and exits 0 — controlled WSL terminal execution then
 * keeps its honest refusal, exactly as before the native service existed.
 * Pass `--require` (packaging) to turn any failure into a nonzero exit, and
 * `--dev` to reuse a build of the same sources from another worktree.
 */

import { existsSync, mkdirSync, copyFileSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import {
  launcherBuilds,
  nativeCargoEnv,
  ownsCargoTarget,
  withNativeBuildGateSync,
} from "./lib/native-helper-prepare.mjs";
import {
  invalidateStaleWslexecStage,
  validateWslexecHello,
  wslexecSourceFingerprint,
  wslexecStageIsCurrent,
  writeWslexecManifest,
} from "./lib/wslexec-prepare.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const crateRoot = join(repoRoot, "native");
const resourcesRoot = join(repoRoot, "resources", "wsl-helpers", "wslexec");
const protocolPath = join(repoRoot, "native", "wslexec", "src", "protocol.rs");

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

const requireBuild = process.argv.includes("--require");
const checkOnly = process.argv.includes("--check");
const forceBuild = process.argv.includes("--force");

const targetDirectory = resolve(crateRoot, process.env.CARGO_TARGET_DIR?.trim() || "target");

function sourceFingerprint() {
  return wslexecSourceFingerprint(crateRoot, targetDirectory);
}

function wslexecProtocolVersion() {
  const source = readFileSync(protocolPath, "utf8");
  const match = /^pub const WSLEXEC_PROTOCOL_VERSION:\s*u32\s*=\s*(\d+);/mu.exec(source);
  if (!match) {
    throw new Error(`could not read WSLEXEC_PROTOCOL_VERSION from ${protocolPath}`);
  }
  return Number(match[1]);
}

function cargoVersion() {
  const probe = spawnSync("cargo", ["--version"], { encoding: "utf8" });
  return probe.status === 0 ? probe.stdout.trim() : null;
}

function verifyRunnableHello(binaryPath, version) {
  const result = spawnSync(binaryPath, ["--hello"], { encoding: "utf8", timeout: 5_000 });
  if (result.error || result.status !== 0) return false;
  try {
    return validateWslexecHello(JSON.parse(result.stdout), version);
  } catch {
    return false;
  }
}

function failOrWarn(message, existingStageCurrent = false) {
  if (requireBuild) {
    console.error(`[prepare-wslexec] ${message}`);
    process.exit(1);
  }
  const availability = existingStageCurrent
    ? "a verified current staged helper remains available"
    : "controlled WSL terminal execution will remain unavailable";
  console.warn(`[prepare-wslexec] ${message}; ${availability}`);
  process.exit(0);
}

const protocolVersion = wslexecProtocolVersion();
const fingerprint = sourceFingerprint();
const hadCurrentStage = wslexecStageIsCurrent(resourcesRoot, protocolVersion, fingerprint);
if (checkOnly) {
  const hostTargetId = process.platform === "linux" ? `linux-${process.arch}` : undefined;
  const hostBinary = hostTargetId
    ? join(resourcesRoot, hostTargetId, "poracode-wslexec")
    : undefined;
  if (
    !hadCurrentStage ||
    (hostBinary !== undefined && !verifyRunnableHello(hostBinary, protocolVersion))
  ) {
    console.error("[prepare-wslexec] staged helper is missing, stale, or incomplete");
    process.exit(1);
  }
  console.log("[prepare-wslexec] verified linux-x64, linux-arm64");
  process.exit(0);
}
if (!forceBuild && hadCurrentStage) {
  const hostTargetId = process.platform === "linux" ? `linux-${process.arch}` : undefined;
  const hostBinary = hostTargetId
    ? join(resourcesRoot, hostTargetId, "poracode-wslexec")
    : undefined;
  if (hostBinary === undefined || verifyRunnableHello(hostBinary, protocolVersion)) {
    console.log("[prepare-wslexec] linux-x64, linux-arm64 are current, skipping");
    process.exit(0);
  }
}
invalidateStaleWslexecStage(resourcesRoot, protocolVersion, fingerprint);

if (!cargoVersion()) {
  failOrWarn("cargo is unavailable", hadCurrentStage);
}

const builds = launcherBuilds({
  repoRoot,
  name: "prepare-wslexec",
  sourceSha256: fingerprint,
  enabled: process.argv.includes("--dev") && !forceBuild,
});
if (
  builds.restoreAll(
    TARGETS.map((target) => [target.id, join(resourcesRoot, target.id, "poracode-wslexec")]),
  )
) {
  writeWslexecManifest(resourcesRoot, protocolVersion, fingerprint);
  console.log("[prepare-wslexec] reused a build shared by another checkout");
  process.exit(0);
}

for (const target of TARGETS) {
  const add = spawnSync("rustup", ["target", "add", target.triple], {
    cwd: crateRoot,
    stdio: "pipe",
  });
  if (add.status !== 0) {
    failOrWarn(
      `rustup target add ${target.triple} failed: ${add.stderr?.toString() ?? "unknown"}`,
      hadCurrentStage,
    );
  }
}

mkdirSync(resourcesRoot, { recursive: true });

const builtBinaries = [];
withNativeBuildGateSync(
  (gateEnv) => {
    const baseEnv = nativeCargoEnv({ ...process.env, ...gateEnv });
    for (const target of TARGETS) {
      const destination = join(resourcesRoot, target.id, "poracode-wslexec");
      const env = { ...baseEnv, [target.linkerEnv]: "rust-lld" };
      console.log(`[prepare-wslexec] building ${target.triple}`);
      const build = spawnSync(
        "cargo",
        ["build", "--release", "--locked", "-p", "poracode-wslexec", "--target", target.triple],
        { cwd: crateRoot, env, stdio: "inherit" },
      );
      if (build.status !== 0) {
        failOrWarn(`cargo build failed for ${target.triple}`, hadCurrentStage);
      }
      const targetDir = process.env.CARGO_TARGET_DIR
        ? join(process.env.CARGO_TARGET_DIR, target.triple, "release", "poracode-wslexec")
        : join(crateRoot, "target", target.triple, "release", "poracode-wslexec");
      if (!existsSync(targetDir) || statSync(targetDir).size === 0) {
        failOrWarn(`built binary missing at ${targetDir}`, hadCurrentStage);
      }
      builtBinaries.push({ target, source: targetDir, destination });
      if (ownsCargoTarget(repoRoot, targetDir)) builds.compiled(target.id, targetDir);
    }
  },
  { command: "prepare-wslexec", cwd: repoRoot },
);

if (process.platform === "linux") {
  const hostBuild = builtBinaries.find(({ target }) => target.id === `linux-${process.arch}`);
  if (hostBuild && !verifyRunnableHello(hostBuild.source, protocolVersion)) {
    failOrWarn(`built helper --hello is missing required capabilities for ${hostBuild.target.id}`);
  }
}

if (sourceFingerprint() !== fingerprint) {
  invalidateStaleWslexecStage(resourcesRoot, protocolVersion, sourceFingerprint());
  failOrWarn("native workspace inputs changed during the helper build; rerun preparation");
}

builds.share(TARGETS.map((target) => target.id));
for (const { target, source, destination } of builtBinaries) {
  mkdirSync(dirname(destination), { recursive: true });
  copyFileSync(source, destination);
  console.log(`[prepare-wslexec] staged ${target.id} (${statSync(destination).size} bytes)`);
}
writeWslexecManifest(resourcesRoot, protocolVersion, fingerprint);
console.log("[prepare-wslexec] manifest written");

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
 * Fallback honesty: when cargo is unavailable or a target cannot build,
 * the script warns and exits 0 — WSL filesystem operations then use the
 * bridge, exactly as they did before the native service existed. Pass
 * `--require` (packaging) to turn any failure into a nonzero exit.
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

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const crateRoot = join(repoRoot, "native");
const resourcesRoot = join(repoRoot, "resources", "wsl-helpers", "wslfs");
const protocolPath = join(repoRoot, "src", "supervisor", "wsl", "wslfs", "protocol.ts");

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

function wslfsProtocolVersion() {
  const source = readFileSync(protocolPath, "utf8");
  const match = /export const WSLFS_PROTOCOL_VERSION = (\d+);/u.exec(source);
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
  console.warn(`[prepare-wslfs] ${message}; WSL filesystem operations will use the bridge`);
  process.exit(0);
}

if (!cargoVersion()) {
  failOrWarn("cargo is unavailable");
}

for (const target of TARGETS) {
  const add = spawnSync("rustup", ["target", "add", target.triple], { stdio: "pipe" });
  if (add.status !== 0) {
    failOrWarn(`rustup target add ${target.triple} failed: ${add.stderr?.toString() ?? "unknown"}`);
  }
}

mkdirSync(resourcesRoot, { recursive: true });

let builtAny = false;
for (const target of TARGETS) {
  const destination = join(resourcesRoot, target.id, "poracode-wslfs");
  const env = { ...process.env, [target.linkerEnv]: "rust-lld" };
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
  builtAny = true;
  console.log(`[prepare-wslfs] staged ${target.id} (${statSync(destination).size} bytes)`);
}

if (builtAny) {
  const manifest = {
    helper: "poracode-wslfs",
    protocolVersion: wslfsProtocolVersion(),
    targets: TARGETS.map((target) => target.id),
    builtAt: new Date().toISOString(),
  };
  writeFileSync(join(resourcesRoot, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log("[prepare-wslfs] manifest written");
}

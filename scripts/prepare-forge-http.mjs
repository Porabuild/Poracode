#!/usr/bin/env node

// Builds Linux WSL forge transport binaries and verifies their Windows staging.
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  openSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cargoWorkspace, helperFingerprint } from "./lib/native-helper-prepare.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const nativeRoot = join(repoRoot, "native");
const resourcesRoot = join(repoRoot, "resources", "wsl-helpers", "forge-http");
const binaryName = "poracode-forge-http";
const targets = {
  x64: { triple: "x86_64-unknown-linux-musl", machine: 62 },
  arm64: { triple: "aarch64-unknown-linux-musl", machine: 183 },
};

function parseArgs(argv) {
  const options = {
    arch: null,
    buildInWsl: false,
    check: false,
    force: false,
    platform: null,
    require: false,
    windowsOnly: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--check") options.check = true;
    else if (argument === "--force") options.force = true;
    else if (argument === "--require") options.require = true;
    else if (argument === "--windows-only") options.windowsOnly = true;
    else if (argument === "--build-in-wsl") options.buildInWsl = true;
    else if (argument === "--platform" || argument === "--arch") {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) throw new Error(`${argument} requires a value`);
      options[argument === "--platform" ? "platform" : "arch"] = value;
      index += 1;
    } else if (argument.startsWith("--platform=")) options.platform = argument.slice(11);
    else if (argument.startsWith("--arch=")) options.arch = argument.slice(7);
    else throw new Error(`Unknown argument: ${argument}`);
  }
  return options;
}

function run(command, args, cwd, env = process.env) {
  const result = spawnSync(command, args, { cwd, env, encoding: "utf8", stdio: "inherit" });
  if (result.error) throw new Error(`${command} failed to start: ${result.error.message}`);
  if (result.status !== 0)
    throw new Error(`${command} ${args.join(" ")} failed (${result.status})`);
}

export function validateElf(path, arch) {
  const target = targets[arch];
  if (!target) throw new Error(`Unsupported forge HTTP architecture: ${arch}`);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size < 20)
    throw new Error(`Forge HTTP helper is missing or invalid: ${path}`);
  const header = Buffer.alloc(20);
  const fd = openSync(path, "r");
  let read;
  try {
    read = readSync(fd, header, 0, header.length, 0);
  } finally {
    closeSync(fd);
  }
  if (
    read !== 20 ||
    header[0] !== 0x7f ||
    header[1] !== 0x45 ||
    header[2] !== 0x4c ||
    header[3] !== 0x46 ||
    header[4] !== 2 ||
    header[5] !== 1 ||
    header.readUInt16LE(18) !== target.machine
  ) {
    throw new Error(`Forge HTTP helper has the wrong ELF architecture: ${path}`);
  }
}

function version() {
  const cargo = readFileSync(join(nativeRoot, "Cargo.toml"), "utf8");
  const match = /^version\s*=\s*"([^"]+)"/mu.exec(cargo);
  if (!match) throw new Error("Could not read the native workspace version");
  return match[1];
}

function binaryPath(arch) {
  return join(resourcesRoot, `linux-${arch}`, binaryName);
}

function readManifest() {
  try {
    return JSON.parse(readFileSync(join(resourcesRoot, "manifest.json"), "utf8"));
  } catch {
    return null;
  }
}

function sourceFingerprint() {
  return helperFingerprint({
    repoRoot,
    scriptName: "prepare-forge-http",
    binaryName,
    ...cargoWorkspace(nativeRoot),
  });
}

/** A WSL2 guest has the host's architecture, so development needs only that one. */
export function developmentHelperIsCurrent(manifest, fingerprint, arch, validate) {
  if (!manifest || manifest.sourceFingerprint !== fingerprint) return false;
  if (!manifest.targets?.includes(`linux-${arch}`)) return false;
  try {
    validate(arch);
    return true;
  } catch {
    return false;
  }
}

export function writeManifest(arches, fingerprint) {
  const selected = [...new Set(arches)].sort();
  for (const arch of selected) validateElf(binaryPath(arch), arch);
  mkdirSync(resourcesRoot, { recursive: true });
  const manifest = {
    helper: binaryName,
    helperVersion: version(),
    targets: selected.map((arch) => `linux-${arch}`),
    ...(fingerprint ? { sourceFingerprint: fingerprint } : {}),
  };
  writeFileSync(join(resourcesRoot, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

function quoteShell(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function wslOutput(spawn, args, timeout = 15_000) {
  const result = spawn("wsl.exe", ["--exec", ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout,
    windowsHide: true,
  });
  if (result.error || result.status !== 0) {
    const detail = result.stderr?.trim() || result.error?.message || `exit code ${result.status}`;
    throw new Error(`WSL command failed: ${detail}`);
  }
  return result.stdout.trim();
}

export function buildInWsl({
  fingerprint,
  required = false,
  spawn = spawnSync,
  platform = process.platform,
} = {}) {
  if (platform !== "win32") return false;
  try {
    const guestArch = { x86_64: "x64", aarch64: "arm64", arm64: "arm64" }[
      wslOutput(spawn, ["uname", "-m"])
    ];
    if (!guestArch || !targets[guestArch])
      throw new Error("WSL reports an unsupported architecture");
    const nativePath = wslOutput(spawn, ["wslpath", "-u", "-a", nativeRoot]);
    const destination = binaryPath(guestArch);
    mkdirSync(dirname(destination), { recursive: true });
    const destinationPath = wslOutput(spawn, ["wslpath", "-u", "-a", destination]);
    const { triple } = targets[guestArch];
    const ccKey = `CC_${triple.replaceAll("-", "_")}`;
    const command = [
      "set -e",
      "command -v cargo >/dev/null",
      "command -v rustup >/dev/null",
      "command -v cc >/dev/null",
      "command -v cmake >/dev/null",
      "command -v perl >/dev/null",
      "command -v make >/dev/null",
      "command -v musl-gcc >/dev/null",
      `cd ${quoteShell(nativePath)}`,
      `rustup target add ${triple}`,
      `${ccKey}=musl-gcc CARGO_TARGET_DIR="$HOME/.cache/poracode-forge-http/target" cargo build --release --locked --package poracode-forge-http --target ${triple}`,
      `mkdir -p ${quoteShell(destinationPath.slice(0, destinationPath.lastIndexOf("/")))}`,
      `install -m 755 "$HOME/.cache/poracode-forge-http/target/${triple}/release/${binaryName}" ${quoteShell(destinationPath)}`,
    ].join(" && ");
    wslOutput(spawn, ["bash", "-lc", command], 10 * 60_000);
    validateElf(destination, guestArch);
    const staged = ["x64", "arm64"].filter((arch) => {
      if (!existsSync(binaryPath(arch))) return false;
      try {
        validateElf(binaryPath(arch), arch);
        return true;
      } catch {
        return false;
      }
    });
    writeManifest([...staged, guestArch], fingerprint);
    console.log(`[prepare-forge-http] built and staged ${guestArch} from the default WSL distro`);
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (required) {
      throw new Error(`${message}; WSL forge HTTP development helper was required`, {
        cause: error,
      });
    }
    console.warn(
      `[prepare-forge-http] ${message}; WSL forge HTTP requests will remain unavailable until the helper is staged`,
    );
    return false;
  }
}

function buildLinux(arch, force, required, hostPlatform, hostArch) {
  if (!targets[arch]) throw new Error(`Unsupported forge HTTP architecture: ${arch}`);
  if (arch !== hostArch)
    throw new Error(`Refusing to cross-build Linux forge HTTP ${arch} on ${hostArch}`);
  const destination = binaryPath(arch);
  if (!force && existsSync(destination)) {
    try {
      validateElf(destination, arch);
      writeManifest([arch]);
      return;
    } catch {
      // Replace stale or malformed staged output below.
    }
  }
  if (hostPlatform !== "linux") {
    if (required) throw new Error("The WSL forge HTTP helper is built only on Linux");
    console.log("[prepare-forge-http] skipped outside Linux; no cross-build performed");
    return;
  }
  run("rustup", ["target", "add", targets[arch].triple], nativeRoot);
  run(
    "cargo",
    [
      "build",
      "--release",
      "--locked",
      "--package",
      "poracode-forge-http",
      "--target",
      targets[arch].triple,
    ],
    nativeRoot,
    {
      ...process.env,
      [`CC_${targets[arch].triple.replaceAll("-", "_")}`]:
        process.env[`CC_${targets[arch].triple.replaceAll("-", "_")}`] || "musl-gcc",
    },
  );
  const source = join(nativeRoot, "target", targets[arch].triple, "release", binaryName);
  validateElf(source, arch);
  mkdirSync(dirname(destination), { recursive: true });
  copyFileSync(source, destination);
  chmodSync(destination, 0o755);
  writeManifest([arch]);
  console.log(`[prepare-forge-http] staged ${arch} -> ${destination}`);
}

export function runPrepare(options, env = process) {
  if (options.windowsOnly && env.platform !== "win32") {
    console.log("[prepare-forge-http] skipped; WSL helper is Windows-only");
    return;
  }
  const hostPlatform =
    env.platform === "win32" ? "win" : env.platform === "darwin" ? "mac" : env.platform;
  const platform = options.platform ?? hostPlatform;
  if (!new Set(["linux", "win", "mac"]).has(platform))
    throw new Error(`Unsupported platform: ${platform}`);

  if (platform === "mac" || (platform === "win" && env.platform !== "win32")) {
    if (options.require)
      throw new Error("WSL forge HTTP helper staging is only supported on Linux/Windows");
    console.log("[prepare-forge-http] skipped; WSL helper is not needed on this platform");
    return;
  }
  if (platform === "linux") {
    if (env.platform !== "linux") {
      if (options.require) throw new Error("Refusing to cross-build Linux forge HTTP helper");
      console.log("[prepare-forge-http] skipped; Linux helper builds run on Linux only");
      return;
    }
    const arch = options.arch ?? env.arch;
    if (options.check) {
      validateElf(binaryPath(arch), arch);
      return;
    }
    buildLinux(arch, options.force, options.require, env.platform, env.arch);
    return;
  }
  if (platform === "win" && env.platform === "win32") {
    const arches = ["x64", "arm64"];
    const complete = arches.every((arch) => existsSync(binaryPath(arch)));
    const valid =
      complete &&
      arches.every((arch) => {
        try {
          validateElf(binaryPath(arch), arch);
          return true;
        } catch {
          return false;
        }
      });
    if ((!complete || !valid) && options.buildInWsl) {
      const fingerprint = sourceFingerprint();
      const target = `linux-${env.arch}`;
      const validate = (arch) => validateElf(binaryPath(arch), arch);
      if (developmentHelperIsCurrent(readManifest(), fingerprint, env.arch, validate)) {
        console.log(`[prepare-forge-http] ${target} is current, skipping`);
        return;
      }
      const built = buildInWsl({ fingerprint, required: options.require, platform: env.platform });
      if (built || !options.require) return;
    }
    if (!complete) {
      if (options.require)
        throw new Error("Both Linux forge HTTP artifacts must be staged for Windows WSL");
      console.log("[prepare-forge-http] skipped; Linux WSL artifacts are not staged");
      return;
    }
    writeManifest(arches);
    console.log("[prepare-forge-http] verified linux-x64 and linux-arm64 for WSL");
  }
}

function main() {
  try {
    runPrepare(parseArgs(process.argv.slice(2)));
  } catch (error) {
    console.error(`[prepare-forge-http] ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  }
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) main();

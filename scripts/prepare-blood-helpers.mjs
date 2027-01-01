#!/usr/bin/env node
// Build into an isolated resource tree. A failed build never modifies the previous
// generation or the Rust files. Both executors use the normal v1 manifest.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { launchEnvironment } from "../src/shared/native/launchEnvironment.ts";
import blood from "../build/blood-helpers.cjs";
import {
  EXECD_SERVICE_HELPER_VERSION,
  EXECD_SERVICE_PROTOCOL_VERSION,
} from "../src/shared/contracts/execd.ts";
import { EXECD_MANIFEST_VERSION } from "../src/shared/contracts/execdArtifact.ts";
import {
  PTY_JOB_OWNER_MANIFEST_VERSION,
  PTY_JOB_OWNER_PROTOCOL_VERSION,
  PTY_JOB_OWNER_VERSION,
} from "../src/shared/contracts/ptyJobOwner.ts";
import {
  SERVICE_LAUNCHER_MANIFEST_VERSION,
  SERVICE_LAUNCHER_PROTOCOL_VERSION,
  SERVICE_LAUNCHER_VERSION,
} from "../src/shared/contracts/serverServiceLauncher.ts";
import { readPtyJobOwnerArtifact } from "../src/shared/ptyJobOwnerArtifact.ts";
import { execdResource } from "../src/shared/runtimeResourceInventory.ts";
import { readServiceLauncherArtifact } from "../src/shared/serverServiceLauncherArtifact.ts";
import { isWindowsGuiExecutable } from "../src/shared/windowsGuiExecutable.ts";
import { gitSha, isMain } from "./lib/native-helper-prepare.mjs";
import { hello as verifyExecdHello } from "./prepare-execd.mjs";
import { spec as chrome } from "./prepare-chrome-native-host.mjs";
import { spec as cli } from "./prepare-cli.mjs";
import { spec as computerUse } from "./prepare-computer-use-helper.mjs";
import { spec as credstore } from "./prepare-credstore.mjs";
import { spec as git } from "./prepare-git-helper.mjs";
import { spec as hook } from "./prepare-hook.mjs";
import { spec as hostdSpec } from "./prepare-hostd.mjs";
import { spec as hostdb } from "./prepare-hostdb-writer.mjs";
import { spec as mcp } from "./prepare-mcp-relay.mjs";
import { spec as relay } from "./prepare-relay.mjs";
import { spec as usage } from "./prepare-usage-scanner.mjs";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const python = process.platform === "win32" ? "python" : "python3";
const source = join(repoRoot, "blood-helpers");

/** The Rust preparers of the WSL services are scripts without a reusable spec. */
function wslSpec(name, constant) {
  const crateRoot = join(repoRoot, "native", name);
  const expectedVersion = () =>
    Number(
      new RegExp(`^pub const ${constant}: u32 = (\\d+);`, "mu").exec(
        readFileSync(join(crateRoot, "src/protocol.rs"), "utf8"),
      )?.[1],
    );
  const check = (fields, version) => {
    assert.equal(fields.helper, "poracode-" + name);
    assert.equal(fields.protocolVersion, version);
  };
  return {
    crateRoot,
    expectedVersion,
    validateHello: (hello, _path, version) => check(hello, version),
    manifestFields: ({ helper, helperVersion, protocolVersion }) => ({
      helper,
      helperVersion,
      protocolVersion,
    }),
    verifyManifest: check,
  };
}

let cachedHostdRemoteProtocolVersion;
function hostdRemoteProtocolVersion() {
  if (cachedHostdRemoteProtocolVersion !== undefined) return cachedHostdRemoteProtocolVersion;
  const sourceText = readFileSync(join(hostdSpec.crateRoot, "src/lib.rs"), "utf8");
  const version = Number(
    /^pub const REMOTE_PROTOCOL_VERSION:\s*u64\s*=\s*(\d+);/mu.exec(sourceText)?.[1],
  );
  assert(Number.isInteger(version) && version > 0, "Missing REMOTE_PROTOCOL_VERSION in hostd");
  cachedHostdRemoteProtocolVersion = version;
  return version;
}

const specs = {
  // The v4 handshake omits the program name. Keep the helper's bare wire
  // intact and include the identity only in the Blood artifact manifest.
  "computer-use": {
    ...computerUse,
    verifyManifest(manifest, version) {
      computerUse.verifyManifest(manifest, version);
      assert.equal(manifest.helperVersion, crateVersion(computerUse.crateRoot));
      assert.equal(manifest.minClientProtocolVersion, 1);
    },
    validateHello(hello, path, version) {
      computerUse.validateHello(hello, path, version);
      assert.equal(hello.minClientProtocolVersion, 1);
      assert.equal(hello.lockedUse?.supported, hello.platform === "darwin");
      assert.equal(hello.lockedUse.active, false);
      for (const flag of [hello.screenLocked, hello.lockedUse.signed, hello.lockedUse.paused])
        assert.equal(typeof flag, "boolean");
    },
    manifestFields: (hello, version) => ({
      helper: computerUse.binaryName,
      ...computerUse.manifestFields(hello, version),
    }),
  },
  credstore,
  "git-helper": git,
  "mcp-relay": mcp,
  relay,
  "usage-scanner": usage,
  hook,
  "chrome-native-host": chrome,
  cli,
  hostd: {
    ...hostdSpec,
    validateHello(hello, path, version) {
      hostdSpec.validateHello(hello, path, version);
      assert.equal(hello.remoteProtocolVersion, hostdRemoteProtocolVersion());
    },
    verifyManifest(manifest, version) {
      hostdSpec.verifyManifest(manifest, version);
      assert.equal(manifest.helperVersion, crateVersion(hostdSpec.crateRoot));
      assert.equal(manifest.remoteProtocolVersion, hostdRemoteProtocolVersion());
    },
    manifestFields: (hello, version) => ({
      ...hostdSpec.manifestFields(hello, version),
      remoteProtocolVersion: hello.remoteProtocolVersion,
    }),
  },
  "hostdb-writer": hostdb,
  wslfs: wslSpec("wslfs", "WSLFS_PROTOCOL_VERSION"),
  wslexec: wslSpec("wslexec", "WSLEXEC_PROTOCOL_VERSION"),
};
export const pinnedManifests = {
  execd: {
    formatVersion: EXECD_MANIFEST_VERSION,
    protocolVersion: EXECD_SERVICE_PROTOCOL_VERSION,
    helperVersion: EXECD_SERVICE_HELPER_VERSION,
  },
  "service-launcher": {
    formatVersion: SERVICE_LAUNCHER_MANIFEST_VERSION,
    protocolVersion: SERVICE_LAUNCHER_PROTOCOL_VERSION,
    helperVersion: SERVICE_LAUNCHER_VERSION,
  },
  "pty-job-owner": {
    formatVersion: PTY_JOB_OWNER_MANIFEST_VERSION,
    protocolVersion: PTY_JOB_OWNER_PROTOCOL_VERSION,
    helperVersion: PTY_JOB_OWNER_VERSION,
  },
};
const hostArches = process.platform === "darwin" ? ["arm64", "x64"] : [process.arch];
const destination = join(repoRoot, "resources/blood-helpers");

/** The version of a crate, which can inherit the one of the workspace. */
function crateVersion(crateRoot) {
  const own = /^version(?:\s*=\s*"([^"]+)"|\.workspace\s*=\s*true$)/mu;
  const found = own.exec(readFileSync(join(crateRoot, "Cargo.toml"), "utf8"));
  if (found?.[1]) return found[1];
  assert(found, "Missing version of " + crateRoot);
  const workspace = readFileSync(join(repoRoot, "native/Cargo.toml"), "utf8");
  return /^\[workspace\.package\]\r?\n(?:[^[]*\n)?version\s*=\s*"([^"]+)"/mu.exec(workspace)?.[1];
}

export function validateBloodHello(slot, hello, path, platform, arch) {
  const spec = specs[slot];
  const version = spec.expectedVersion();
  spec.validateHello(hello, path, version);
  // The handshake of the storage writer names no system. `checkLinks` has read it from the image.
  if (slot !== "hostdb-writer") {
    assert.equal(hello.platform, platform);
    assert.equal(hello.arch, arch);
  }
  assert.equal(hello.helperVersion, crateVersion(spec.crateRoot));
  return spec.manifestFields(hello, version);
}

export function checkLinks(path, platform, arch, slot, filename = "") {
  if (platform === "linux") {
    const details = JSON.parse(
      execFileSync(
        python,
        [
          "-c",
          "import json,sys,linux_release as linux; from pathlib import Path; print(json.dumps(linux.linkage(Path(sys.argv[1]))))",
          path,
        ],
        { cwd: join(source, "scripts"), encoding: "utf8" },
      ),
    );
    // The desktop backend links against the system display and accessibility libraries.
    const gnu = slot === "execd" || slot === "computer-use";
    assert.deepEqual(details, { arch, static: !gnu }, "Invalid Linux linkage for " + slot);
    if (gnu) {
      const headers = execFileSync("readelf", ["-lW", path], { encoding: "utf8" });
      assert.match(
        headers,
        arch === "x64" ? /\/ld-linux-x86-64\.so\.2\]/u : /\/ld-linux-aarch64\.so\.1\]/u,
      );
    }
    console.log(
      `linux-${arch} ${slot}: verified ${details.static ? "static musl" : "GNU loader"} ELF`,
    );
  } else if (
    platform === "win32" &&
    (blood.windowsGui.has(slot) || blood.windowsGuiRoles.has(filename))
  ) {
    const bytes = readFileSync(path);
    assert(
      isWindowsGuiExecutable(bytes, "win32-x64", bytes.length),
      "Expected a Windows GUI image: " + path,
    );
  } else if (platform === "win32") {
    assert(isWindowsX64Image(readFileSync(path)), "Expected a Windows x64 image: " + path);
  }
}

function isWindowsX64Image(bytes) {
  if (bytes.length < 64 || bytes.readUInt16LE(0) !== 0x5a4d) return false;
  const pe = bytes.readUInt32LE(0x3c);
  return (
    pe <= bytes.length - 26 &&
    bytes.readUInt32LE(pe) === 0x4550 &&
    bytes.readUInt16LE(pe + 4) === 0x8664 &&
    bytes.readUInt16LE(pe + 24) === 0x20b
  );
}

// Rosetta may need to translate a freshly signed slice on its first launch.
function handshakeTimeout(platform, arch) {
  return platform === "darwin" && arch !== process.arch ? 30_000 : 5_000;
}

class BloodHandshakeError extends Error {}

function handshakeFailure(error) {
  // The execd verifier wraps launch and JSON errors. Neither stderr nor the
  // malformed payload that JSON.parse can quote belongs in the build log.
  const cause = error && typeof error === "object" ? (error.cause ?? error) : error;
  if (!cause || typeof cause !== "object" || cause instanceof assert.AssertionError)
    return "invalid handshake response";
  if (cause instanceof SyntaxError) return "invalid JSON";
  const details = [];
  if (cause.code) details.push(`code=${cause.code}`);
  if (cause.signal) details.push(`signal=${cause.signal}`);
  if (cause.status != null) details.push(`status=${cause.status}`);
  return details.join(" ") || "invalid handshake response";
}

export function inspect(path, slot, platform, arch, execute = execFileSync) {
  try {
    return inspectProgram(path, slot, platform, arch, execute);
  } catch (error) {
    throw new BloodHandshakeError(
      `Blood ${slot} handshake failed for ${platform}-${arch}: ${handshakeFailure(error)}`,
      { cause: error },
    );
  }
}

function inspectProgram(path, slot, platform, arch, execute) {
  const run = (file, args, options) => {
    const opts = {
      ...options,
      timeout: handshakeTimeout(platform, arch),
      maxBuffer: 64 * 1024,
      env: launchEnvironment(process.env),
      stdio: ["ignore", "pipe", "pipe"],
    };
    if (platform === "darwin")
      return execute("/usr/bin/arch", [arch === "x64" ? "-x86_64" : "-arm64", file, ...args], opts);
    return execute(file, args, opts);
  };
  if (slot === "execd") {
    verifyExecdHello(run, path, arch, platform);
    return null;
  }
  if (Object.hasOwn(pinnedManifests, slot)) {
    // Started by the task scheduler or over a private pipe, so there is no handshake.
    assert.equal(
      run(path, ["--version"], { encoding: "utf8", windowsHide: true }),
      `poracode-${slot} ${pinnedManifests[slot].helperVersion}\n`,
    );
    return null;
  }
  const hello = JSON.parse(run(path, ["--hello"], { encoding: "utf8", windowsHide: true }));
  return validateBloodHello(slot, hello, path, platform, arch);
}

/** The manifest of one helper, from its staged files. */
export function bloodManifest({ slot, pinned, files }, pathOf, { fields, sourceSha256, stamp }) {
  const primaryFiles = files.filter(({ role }) => !role);
  const roleFiles = files.filter(({ role }) => role);
  const records = Object.fromEntries(
    primaryFiles.map(({ target, filename }) => [
      target,
      {
        ...blood.fingerprint(pathOf(target, filename)),
        ...(pinned ? { relativePath: target + "/" + filename } : {}),
      },
    ]),
  );
  const roleArtifacts = roleFiles.length
    ? {
        roleArtifacts: Object.fromEntries(
          roleFiles.map(({ target, filename }) => [
            target + "/" + filename,
            blood.fingerprint(pathOf(target, filename)),
          ]),
        ),
      }
    : {};
  return pinned
    ? { ...pinnedManifests[slot], sourceSha256, targets: records }
    : {
        ...fields,
        ...stamp,
        targets: primaryFiles.map(({ target }) => target),
        artifacts: records,
        ...roleArtifacts,
      };
}

export function publishBlood(resources, stage) {
  const dest = join(resources, "blood-helpers");
  const scratch = mkdtempSync(join(resources, ".blood-stage-"));
  const old = join(scratch, "previous");
  const next = join(scratch, "next");
  try {
    mkdirSync(next);
    stage(next);
    if (existsSync(dest)) {
      assert(lstatSync(dest).isDirectory(), "Refusing to replace linked Blood resources");
      renameSync(dest, old);
    }
    try {
      renameSync(next, dest);
    } catch (error) {
      if (existsSync(old)) renameSync(old, dest);
      throw error;
    }
  } finally {
    if (!existsSync(old) || existsSync(dest)) rmSync(scratch, { recursive: true, force: true });
  }
}

function assembleBlood(root, entries) {
  const platform = process.platform;
  const mac = platform === "darwin";
  const bin = join(source, "bin", mac ? "darwin-universal" : "");
  const suffix = platform === "win32" ? ".exe" : "";
  const sourceSha256 = (helper) =>
    execFileSync(
      python,
      ["-c", "import sys; from lab import sources; print(sources(sys.argv[1]))", helper],
      { cwd: join(source, "scripts"), encoding: "utf8" },
    ).trim();
  const stamp = { builtAt: new Date().toISOString(), gitSha: gitSha(repoRoot) };
  for (const entry of entries) {
    const { slot, dir, pinned, files } = entry;
    const pathOf = (target, filename) => join(root, dir, target, filename);
    let fields;
    for (const { target, filename, role } of files) {
      const original = join(bin, role ? filename : "poracode-" + slot + suffix);
      assert(lstatSync(original).isFile(), "Expected a regular Blood binary: " + original);
      const path = pathOf(target, filename);
      mkdirSync(join(root, dir, target), { recursive: true });
      const arch = target.split("-")[1];
      if (mac && slot === "execd") {
        execFileSync("lipo", [
          original,
          "-thin",
          arch === "arm64" ? "arm64" : "x86_64",
          "-output",
          path,
        ]);
      } else copyFileSync(original, path);
      chmodSync(path, 0o755);
      if (mac) {
        const slices = execFileSync("lipo", ["-archs", path], { encoding: "utf8" })
          .trim()
          .split(/\s+/u)
          .sort();
        assert.deepEqual(
          slices,
          slot === "execd" ? [arch === "x64" ? "x86_64" : "arm64"] : ["arm64", "x86_64"],
        );
        // Both thin and fat Mach-O images need valid local signatures before launch.
        execFileSync("codesign", ["--force", "--sign", "-", "--options", "runtime", path]);
        execFileSync("codesign", ["--verify", "--strict", "--all-architectures", path]);
      }
      for (const cpu of arch === "universal" ? hostArches : [arch]) {
        checkLinks(path, platform, cpu, slot, filename);
        if (role) continue;
        const checked = inspect(path, slot, platform, cpu);
        fields ??= checked;
      }
    }
    const manifest = bloodManifest(entry, pathOf, {
      fields,
      stamp,
      ...(pinned ? { sourceSha256: sourceSha256(slot) } : {}),
    });
    writeFileSync(join(root, dir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  }
  checkBlood(root, platform, hostArches);
}

export function checkBlood(root, platform, arches) {
  const paths = blood.verifyBlood(root, platform, arches);
  for (const { slot, dir, pinned, files } of blood.contents(root, platform, arches)) {
    if (slot === "execd") execdResource(join(root, dir));
    // Both readers check the strict manifest, the digest and the GUI format.
    if (slot === "service-launcher") readServiceLauncherArtifact(join(root, dir), "win32-x64");
    if (slot === "pty-job-owner") readPtyJobOwnerArtifact(join(root, dir), "win32-x64");
    if (!pinned) {
      const spec = specs[slot];
      const manifest = JSON.parse(readFileSync(join(root, dir, "manifest.json"), "utf8"));
      spec.verifyManifest(manifest, spec.expectedVersion());
    }
    for (const { target, filename } of files)
      if (target === "win32-x64")
        checkLinks(join(root, dir, target, filename), platform, "x64", slot, filename);
  }
  return paths;
}

/** Asks a packaged host whether it selects the set that lies next to it. */
export function checkHostSelection(resources, platform = process.platform, arch = process.arch) {
  const name = "poracode-hostd" + (platform === "win32" ? ".exe" : "");
  const universal = join(resources, "hostd", "darwin-universal", name);
  const hostd =
    platform === "darwin" && existsSync(universal)
      ? universal
      : join(resources, "hostd", platform + "-" + arch, name);
  const plan = () => {
    try {
      const result = JSON.parse(
        execFileSync(hostd, ["--helper-plan-v1", resources], {
          encoding: "utf8",
          timeout: 30000,
          windowsHide: true,
          maxBuffer: 65536,
          env: launchEnvironment(process.env),
          stdio: ["ignore", "pipe", "pipe"],
        }),
      );
      assert(result?.status);
      return result.status;
    } catch {
      throw new Error("Blood helper preflight failed.");
    }
  };
  let status = plan();
  // Virus scanners read new programs when they first start.
  if (status.fallbackReason === "timeout") status = plan();
  if (status.activeBackend !== "blood") {
    const fallbackReason = ["missing", "invalid", "timeout", "unavailable"].includes(
      status.fallbackReason,
    )
      ? status.fallbackReason
      : "invalid";
    throw new Error("Blood helper selection failed " + JSON.stringify({ fallbackReason }));
  }
}

function main() {
  const args = process.argv.slice(2);
  if (args[0] === "--check") {
    checkBlood(
      resolve(args[1] ?? destination),
      process.platform,
      args.slice(2).length ? args.slice(2) : hostArches,
    );
  } else if (args[0] === "--check-host") {
    checkHostSelection(resolve(args[1]));
  } else if (args[0] === "--cli-to") {
    assembleBlood(resolve(args[1]), blood.cliLayout(process.platform, hostArches));
  } else if (blood.includeBlood(process.env, process.platform, process.arch)) {
    if (!args.length) {
      execFileSync(
        process.execPath,
        ["scripts/heavy-run-gate.mjs", "--", python, "scripts/build-blood-helpers.py"],
        { cwd: repoRoot, stdio: "inherit" },
      );
      execFileSync(
        process.execPath,
        ["scripts/heavy-run-gate.mjs", "--", python, "blood-helpers/computer-use-helper/stage.py"],
        { cwd: repoRoot, stdio: "inherit" },
      );
    } else assert.deepEqual(args, ["--from-bin"]);
    publishBlood(join(repoRoot, "resources"), (root) =>
      assembleBlood(root, blood.layout(process.platform, hostArches)),
    );
    console.log("Verified Blood helpers in " + destination);
  }
}

if (isMain(import.meta.url)) {
  try {
    main();
  } catch (error) {
    if (!(error instanceof BloodHandshakeError)) throw error;
    // Node's uncaught exception printer would dump the raw child output via cause.
    console.error(error.message);
    process.exitCode = 1;
  }
}

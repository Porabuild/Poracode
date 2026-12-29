#!/usr/bin/env node

// Stages the CLI, which is written in Blood, into resources/cli/. By default it
// is built for this machine. A release takes the signed programs of its own run
// instead: --from-archives <dir> [--target <id> ...].

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import blood from "../build/blood-helpers.cjs";
import { isMain } from "./lib/native-helper-prepare.mjs";
import { resolveTar, tarCommand } from "./server-host-tools.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// The Rust CLI is the reference of the Blood one and is never packaged. Both
// have the same version.
const crateManifestPath = join(repoRoot, "native", "poracode-cli", "Cargo.toml");
const workspaceManifestPath = join(repoRoot, "native", "Cargo.toml");
// Mirrors PROTOCOL_VERSION in blood-helpers/poracode-cli/usage.blood.
const expectedProtocolVersion = 1;

function workspaceVersion() {
  const workspace = readFileSync(workspaceManifestPath, "utf8");
  const lines = workspace.split("\n");
  const start = lines.findIndex((line) => line.trim() === "[workspace.package]");
  if (start === -1) {
    throw new Error(`Could not find [workspace.package] in ${workspaceManifestPath}`);
  }
  for (const line of lines.slice(start + 1)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[")) break;
    const match = /^version\s*=\s*"([^"]+)"/u.exec(trimmed);
    if (match) return match[1];
  }
  throw new Error(`Could not read the workspace version from ${workspaceManifestPath}`);
}

function crateVersion() {
  const manifest = readFileSync(crateManifestPath, "utf8");
  const direct = /^version\s*=\s*"([^"]+)"/mu.exec(manifest);
  if (direct) return direct[1];
  if (!/^version\.workspace\s*=\s*true$/mu.test(manifest)) {
    throw new Error(`Could not read the CLI version from ${crateManifestPath}`);
  }
  return workspaceVersion();
}

const expectedHelperVersion = crateVersion();

export const spec = {
  scriptName: "prepare-cli",
  noun: "cli",
  label: "CLI",
  helloNoun: "CLI",
  binaryName: "poracode-cli",
  crateRoot: join(repoRoot, "native", "poracode-cli"),
  repoRoot,
  resourcesRoot: () => join(repoRoot, "resources", "cli"),
  cargoProfile: () => "release",
  expectedVersion: () => expectedProtocolVersion,
  validateHello(parsed, path, expectedVersion) {
    if (
      parsed?.helper !== "poracode-cli" ||
      typeof parsed?.helperVersion !== "string" ||
      parsed.helperVersion.length === 0 ||
      parsed?.protocolVersion !== expectedVersion ||
      !["darwin", "win32", "linux"].includes(parsed?.platform) ||
      !["x64", "arm64"].includes(parsed?.arch)
    ) {
      throw new Error(
        `CLI returned an invalid or incompatible --hello payload (expected protocol version ${expectedVersion}): ${path}`,
      );
    }
  },
  manifestFields: (hello, expectedVersion) => {
    // A just-built CLI must report this crate's version, so an ambient binary
    // can never be recorded as staged.
    if (hello.helperVersion !== expectedHelperVersion) {
      throw new Error(
        `CLI reports helperVersion ${hello.helperVersion}; this build requires ${expectedHelperVersion}`,
      );
    }
    return {
      helper: hello.helper,
      helperVersion: hello.helperVersion,
      protocolVersion: hello.protocolVersion,
      clientProtocolVersion: expectedVersion,
    };
  },
  verifyManifest(manifest, expectedVersion) {
    if (
      manifest.helperVersion !== expectedHelperVersion ||
      manifest.protocolVersion !== expectedVersion ||
      manifest.clientProtocolVersion !== expectedVersion
    ) {
      throw new Error(
        `CLI manifest is incompatible with helper version ${expectedHelperVersion} and protocol version ${expectedVersion}`,
      );
    }
  },
  manifestMatchesHello: (manifest, hello) => manifest.helperVersion === hello.helperVersion,
};

const identity = ["helper", "helperVersion", "protocolVersion", "gitSha"];

/** The archive with the program of a package target. */
export function cliTarget(platform, arch) {
  // Windows for ARM runs the x64 program, which finds the ARM helpers itself.
  if (platform === "win32") return "win32-x64";
  return platform === "darwin" ? "darwin-universal" : `linux-${arch}`;
}

/** Replaces resources/cli with the programs from the trees, each a verified `blood-helpers` tree. */
export function stageCli(resources, trees) {
  const next = mkdtempSync(join(resources, ".cli-stage-"));
  try {
    let manifest;
    for (const { root, target } of trees) {
      const [platform, arch] = target.split("-");
      const arches = arch === "universal" ? ["arm64", "x64"] : [arch];
      blood.verifyBlood(root, platform, arches);
      const [{ dir, files }] = blood.cliLayout(platform, arches);
      const found = JSON.parse(readFileSync(join(root, dir, "manifest.json"), "utf8"));
      spec.verifyManifest(found, expectedProtocolVersion);
      if (manifest) {
        for (const key of identity)
          assert.equal(found[key], manifest[key], "Mismatched CLI builds: " + key);
        manifest.targets.push(...found.targets);
        Object.assign(manifest.artifacts, found.artifacts);
      } else manifest = found;
      for (const { target: id, filename } of files) {
        cpSync(join(root, dir, id), join(next, id), { recursive: true });
        if (platform !== "win32") chmodSync(join(next, id, filename), 0o755);
      }
    }
    assert(manifest, "No CLI to stage");
    writeFileSync(join(next, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
    const dest = join(resources, "cli");
    rmSync(dest, { recursive: true, force: true });
    renameSync(next, dest);
  } finally {
    rmSync(next, { recursive: true, force: true });
  }
}

export function stageCliFromArchives(resources, archives, targets) {
  mkdirSync(resources, { recursive: true });
  const scratch = mkdtempSync(join(archives, "cli-"));
  try {
    stageCli(
      resources,
      targets.map((target) => {
        const root = join(scratch, target);
        mkdirSync(root);
        execFileSync(
          ...tarCommand(resolveTar(), ["-xf", join(archives, target + ".tar"), "-C", root]),
        );
        return { root, target };
      }),
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function buildForThisMachine() {
  const python = process.platform === "win32" ? "python" : "python3";
  execFileSync(
    process.execPath,
    ["scripts/heavy-run-gate.mjs", "--", python, "scripts/build-blood-helpers.py", "--cli"],
    { cwd: repoRoot, stdio: "inherit" },
  );
  const resources = join(repoRoot, "resources");
  mkdirSync(resources, { recursive: true });
  const work = mkdtempSync(join(resources, ".cli-build-"));
  try {
    execFileSync(process.execPath, ["scripts/prepare-blood-helpers.mjs", "--cli-to", work], {
      cwd: repoRoot,
      stdio: "inherit",
    });
    stageCli(resources, [{ root: work, target: cliTarget(process.platform, process.arch) }]);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2);
  const at = args.indexOf("--from-archives");
  if (at < 0) {
    // The remaining flags of the native preparers. There is one way to build it.
    const known = ["--host-only", "--require"];
    assert(
      args.every((argument) => known.includes(argument)),
      "Usage: prepare-cli.mjs [--host-only] [--require] | --from-archives <dir> [--target <id> ...]",
    );
    buildForThisMachine();
  } else {
    const archives = resolve(args[at + 1]);
    const chosen = args.flatMap((argument, index) =>
      argument === "--target" ? [args[index + 1]] : [],
    );
    const found = readdirSync(archives)
      .filter(
        (name) =>
          /^(?:darwin-universal|linux-(?:x64|arm64)|win32-x64)\.tar$/u.test(name) &&
          // A Windows runner also has the Linux archives, for WSL.
          name.startsWith(process.platform),
      )
      .map((name) => name.slice(0, -4));
    stageCliFromArchives(join(repoRoot, "resources"), archives, chosen.length ? chosen : found);
  }
  assert(existsSync(join(repoRoot, "resources", "cli", "manifest.json")));
  console.log("Staged the CLI in resources/cli");
}

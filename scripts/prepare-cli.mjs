#!/usr/bin/env node

// Stages the unified Rust CLI into resources/cli/. The shared driver lives in
// scripts/lib/native-helper-prepare.mjs; this file is only the CLI's spec.

import { dirname, join, resolve } from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isMain, runScript } from "./lib/native-helper-prepare.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const crateManifestPath = join(repoRoot, "native", "poracode-cli", "Cargo.toml");
const workspaceManifestPath = join(repoRoot, "native", "Cargo.toml");
// Mirrors PROTOCOL_VERSION in native/poracode-cli/src/hello.rs.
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
  missingToolMessage: () => "Rust cargo/rustup is unavailable; the Node CLI remains the entrypoint",
  // A host without a CLI target (e.g. linux-riscv64) warns and exits 0 so the
  // Node CLI can still run on that machine.
  unsupportedHostArch: "warn",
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

if (isMain(import.meta.url)) runScript(spec);

#!/usr/bin/env node

// Stages the native provider-neutral JSONL usage scanner into
// resources/wsl-helpers/usage-scanner/. The shared driver lives in
// scripts/lib/native-helper-prepare.mjs; this file is only the helper's spec.

import { dirname, join, resolve } from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isMain, runScript } from "./lib/native-helper-prepare.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scannerSourcePath = join(repoRoot, "src", "supervisor", "runtime", "usageCostScanner.ts");
const crateManifestPath = join(repoRoot, "native", "usage-scanner", "Cargo.toml");

function scannerProtocolVersion() {
  const source = readFileSync(scannerSourcePath, "utf8");
  const match = /export const USAGE_SCANNER_PROTOCOL_VERSION = (\d+);/u.exec(source);
  if (!match) {
    throw new Error(`Could not read the usage scanner protocol version from ${scannerSourcePath}`);
  }
  return Number(match[1]);
}

function scannerCrateVersion() {
  const source = readFileSync(crateManifestPath, "utf8");
  const match = /^version\s*=\s*"([^"]+)"/mu.exec(source);
  if (!match) {
    throw new Error(`Could not read the usage scanner version from ${crateManifestPath}`);
  }
  return match[1];
}

const expectedProtocolVersion = scannerProtocolVersion();
const expectedHelperVersion = scannerCrateVersion();

export const spec = {
  scriptName: "prepare-usage-scanner",
  noun: "usage scanner",
  label: "Usage scanner",
  helloNoun: "Usage scanner",
  binaryName: "poracode-usage-scanner",
  crateRoot: join(repoRoot, "native", "usage-scanner"),
  repoRoot,
  extraFlags: { dev: true },
  cargoProfile: (options) => (options.dev ? "dev" : "release"),
  resourcesRoot: () => join(repoRoot, "resources", "wsl-helpers", "usage-scanner"),
  missingToolMessage: () =>
    "Rust cargo/rustup is unavailable; estimated cost falls back to the TypeScript scanner",
  allowMissing: () =>
    /^(1|true|yes)$/i.test(process.env.PORACODE_ALLOW_MISSING_USAGE_SCANNER ?? ""),
  expectedVersion: () => expectedProtocolVersion,
  // A host with no target for --host-only (e.g. linux-riscv64) warns and exits
  // 0 so the supervisor keeps using the TypeScript scanner.
  unsupportedHostArch: "warn",
  validateHello(parsed, path, expectedVersion) {
    if (
      parsed?.helper !== "poracode-usage-scanner" ||
      typeof parsed?.helperVersion !== "string" ||
      parsed.helperVersion.length === 0 ||
      parsed?.protocolVersion !== expectedVersion ||
      !["darwin", "win32", "linux"].includes(parsed?.platform) ||
      !["x64", "arm64"].includes(parsed?.arch)
    ) {
      throw new Error(
        `Usage scanner returned an invalid or incompatible --hello payload (expected protocol version ${expectedVersion}): ${path}`,
      );
    }
  },
  manifestFields: (hello, expectedVersion) => {
    // A just-built helper must report this crate's version, so an ambient
    // binary can never be recorded as staged.
    if (hello.helperVersion !== expectedHelperVersion) {
      throw new Error(
        `Usage scanner reports helperVersion ${hello.helperVersion}; this build requires ${expectedHelperVersion}`,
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
        `Usage scanner manifest is incompatible with helper version ${expectedHelperVersion} and protocol version ${expectedVersion}`,
      );
    }
  },
  manifestMatchesHello: (manifest, hello) => manifest.helperVersion === hello.helperVersion,
};

if (isMain(import.meta.url)) runScript(spec);

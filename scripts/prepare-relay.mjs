#!/usr/bin/env node

// Stages the Rust relay server into resources/relay/. The shared driver lives
// in scripts/lib/native-helper-prepare.mjs; this file is only the relay's spec.

import { dirname, join, resolve } from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isMain, runScript } from "./lib/native-helper-prepare.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const protocolPath = join(repoRoot, "src", "shared", "remote", "relayProtocol.ts");
const crateManifestPath = join(repoRoot, "native", "relay-server", "Cargo.toml");

function relayProtocolVersion() {
  const source = readFileSync(protocolPath, "utf8");
  const match = /export const PORACODE_RELAY_PROTOCOL_VERSION = (\d+);/u.exec(source);
  if (!match) {
    throw new Error(`Could not read the relay protocol version from ${protocolPath}`);
  }
  return Number(match[1]);
}

function relayCrateVersion() {
  const source = readFileSync(crateManifestPath, "utf8");
  const match = /^version\s*=\s*"([^"]+)"/mu.exec(source);
  if (!match) {
    throw new Error(`Could not read the relay version from ${crateManifestPath}`);
  }
  return match[1];
}

const expectedProtocolVersion = relayProtocolVersion();
const expectedHelperVersion = relayCrateVersion();

export const spec = {
  scriptName: "prepare-relay",
  noun: "relay",
  label: "Relay",
  helloNoun: "Relay",
  binaryName: "poracode-relay",
  crateRoot: join(repoRoot, "native", "relay-server"),
  repoRoot,
  resourcesRoot: () => join(repoRoot, "resources", "relay"),
  cargoProfile: () => "release",
  missingToolMessage: () =>
    "Rust cargo/rustup is unavailable; the Node relay server remains available",
  // A host without a relay target (e.g. linux-riscv64) warns and exits 0 so
  // the Node relay can still be run on that machine.
  unsupportedHostArch: "warn",
  expectedVersion: () => expectedProtocolVersion,
  validateHello(parsed, path, expectedVersion) {
    if (
      parsed?.helper !== "poracode-relay" ||
      typeof parsed?.helperVersion !== "string" ||
      parsed.helperVersion.length === 0 ||
      parsed?.protocolVersion !== expectedVersion ||
      !["darwin", "win32", "linux"].includes(parsed?.platform) ||
      !["x64", "arm64"].includes(parsed?.arch)
    ) {
      throw new Error(
        `Relay returned an invalid or incompatible --hello payload (expected protocol version ${expectedVersion}): ${path}`,
      );
    }
  },
  manifestFields: (hello, expectedVersion) => {
    // A just-built relay must report this crate's version, so an ambient
    // binary can never be recorded as staged.
    if (hello.helperVersion !== expectedHelperVersion) {
      throw new Error(
        `Relay reports helperVersion ${hello.helperVersion}; this build requires ${expectedHelperVersion}`,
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
        `Relay manifest is incompatible with helper version ${expectedHelperVersion} and protocol version ${expectedVersion}`,
      );
    }
  },
  manifestMatchesHello: (manifest, hello) => manifest.helperVersion === hello.helperVersion,
};

if (isMain(import.meta.url)) runScript(spec);

#!/usr/bin/env node

// Stages the native Chrome native-messaging host into
// resources/chrome-native-host/. The shared driver lives in
// scripts/lib/native-helper-prepare.mjs; this file is only the host's spec.

import { dirname, join, resolve } from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isMain, runScript } from "./lib/native-helper-prepare.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const protocolPath = join(repoRoot, "src", "shared", "chromeSidebarProtocol.ts");
const crateManifestPath = join(repoRoot, "native", "chrome-native-host", "Cargo.toml");

function hostProtocolVersion() {
  const source = readFileSync(protocolPath, "utf8");
  const match = /export const CHROME_NATIVE_HOST_PROTOCOL_VERSION = (\d+);/u.exec(source);
  if (!match) {
    throw new Error(`Could not read the Chrome native host protocol version from ${protocolPath}`);
  }
  return Number(match[1]);
}

function hostCrateVersion() {
  const source = readFileSync(crateManifestPath, "utf8");
  const match = /^version\s*=\s*"([^"]+)"/mu.exec(source);
  if (!match) {
    throw new Error(`Could not read the Chrome native host version from ${crateManifestPath}`);
  }
  return match[1];
}

const expectedProtocolVersion = hostProtocolVersion();
const expectedHelperVersion = hostCrateVersion();

export const spec = {
  scriptName: "prepare-chrome-native-host",
  noun: "Chrome native host",
  label: "Chrome native host",
  helloNoun: "Chrome native host",
  binaryName: "poracode-chrome-native-host",
  crateRoot: join(repoRoot, "native", "chrome-native-host"),
  repoRoot,
  extraFlags: { dev: true },
  cargoProfile: (options) => (options.dev ? "dev" : "release"),
  resourcesRoot: () => join(repoRoot, "resources", "chrome-native-host"),
  missingToolMessage: () =>
    "Rust cargo/rustup is unavailable; the Chrome bridge falls back to the generated Node native host",
  allowMissing: () =>
    /^(1|true|yes)$/i.test(process.env.PORACODE_ALLOW_MISSING_CHROME_NATIVE_HOST ?? ""),
  expectedVersion: () => expectedProtocolVersion,
  // A host with no target for --host-only (e.g. linux-riscv64) warns and exits
  // 0 so the generated Node native host keeps serving the bridge.
  unsupportedHostArch: "warn",
  validateHello(parsed, path, expectedVersion) {
    if (
      parsed?.helper !== "poracode-chrome-native-host" ||
      typeof parsed?.helperVersion !== "string" ||
      parsed.helperVersion.length === 0 ||
      parsed?.protocolVersion !== expectedVersion ||
      !["darwin", "win32", "linux"].includes(parsed?.platform) ||
      !["x64", "arm64"].includes(parsed?.arch)
    ) {
      throw new Error(
        `Chrome native host returned an invalid or incompatible --hello payload (expected protocol version ${expectedVersion}): ${path}`,
      );
    }
  },
  manifestFields: (hello, expectedVersion) => {
    // A just-built host must report this crate's version, so an ambient
    // binary can never be recorded as staged.
    if (hello.helperVersion !== expectedHelperVersion) {
      throw new Error(
        `Chrome native host reports helperVersion ${hello.helperVersion}; this build requires ${expectedHelperVersion}`,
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
        `Chrome native host manifest is incompatible with helper version ${expectedHelperVersion} and protocol version ${expectedVersion}`,
      );
    }
  },
  manifestMatchesHello: (manifest, hello) => manifest.helperVersion === hello.helperVersion,
};

if (isMain(import.meta.url)) runScript(spec);

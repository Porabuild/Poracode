#!/usr/bin/env node

// Stages the native MCP HTTP relay into resources/wsl-helpers/mcp-relay/.
// The shared driver lives in scripts/lib/native-helper-prepare.mjs; this
// file is only the relay's spec.

import { dirname, join, resolve } from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isMain, runScript } from "./lib/native-helper-prepare.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const configPath = join(repoRoot, "native", "mcp-relay", "src", "main.rs");

function relayConfigVersion() {
  const source = readFileSync(configPath, "utf8");
  const match = /^const RELAY_CONFIG_VERSION:\s*u64\s*=\s*(\d+);/mu.exec(source);
  if (!match) {
    throw new Error(`Could not read the relay config version from ${configPath}`);
  }
  return Number(match[1]);
}

const expectedConfigVersion = relayConfigVersion();

export const spec = {
  scriptName: "prepare-mcp-relay",
  noun: "relay",
  label: "MCP relay",
  helloNoun: "Relay",
  binaryName: "poracode-mcp-relay",
  crateRoot: join(repoRoot, "native", "mcp-relay"),
  repoRoot,
  cargoProfile: () => "release",
  resourcesRoot: () => join(repoRoot, "resources", "wsl-helpers", "mcp-relay"),
  expectedVersion: () => expectedConfigVersion,
  validateHello(parsed, path, expectedVersion) {
    if (
      parsed?.helper !== "poracode-mcp-relay" ||
      typeof parsed?.helperVersion !== "string" ||
      parsed.helperVersion.length === 0 ||
      parsed?.relayConfigVersion !== expectedVersion ||
      // Staged binaries without the `--probe` mode must not pass staging:
      // the probe service reads this capability from the manifest.
      parsed?.probe !== true ||
      parsed?.scopedLaunch !== true ||
      parsed?.httpRelay !== true ||
      !["darwin", "win32", "linux"].includes(parsed?.platform) ||
      !["x64", "arm64"].includes(parsed?.arch)
    ) {
      throw new Error(
        `Relay returned an invalid or incompatible --hello payload (expected config version ${expectedVersion}): ${path}`,
      );
    }
  },
  manifestFields: (hello, expectedVersion) => ({
    helper: hello.helper,
    helperVersion: hello.helperVersion,
    relayConfigVersion: hello.relayConfigVersion,
    clientRelayConfigVersion: expectedVersion,
    probe: hello.probe === true,
    scopedLaunch: hello.scopedLaunch === true,
    httpRelay: hello.httpRelay === true,
  }),
  verifyManifest(manifest, expectedVersion) {
    if (
      manifest.relayConfigVersion !== expectedVersion ||
      manifest.clientRelayConfigVersion !== expectedVersion ||
      manifest.probe !== true ||
      manifest.scopedLaunch !== true ||
      manifest.httpRelay !== true
    ) {
      throw new Error(
        `MCP relay manifest is incompatible with relay config version ${expectedVersion}`,
      );
    }
  },
  manifestMatchesHello: (manifest, hello) =>
    manifest.helperVersion === hello.helperVersion &&
    manifest.scopedLaunch === true &&
    hello.scopedLaunch === true &&
    manifest.httpRelay === true &&
    hello.httpRelay === true,
};

if (isMain(import.meta.url)) runScript(spec);

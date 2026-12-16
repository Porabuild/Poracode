#!/usr/bin/env node

// Stages the native credential-store helper into resources/credstore/.
// The shared driver lives in scripts/lib/native-helper-prepare.mjs; this
// file is only the credstore spec. The helper is required custody
// infrastructure: without it, OS-native credential migration fails closed.

import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMain, runScript } from "./lib/native-helper-prepare.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MACOS_WRITE_CAPABILITY = "macos-keychain-write-v1";

export const spec = {
  scriptName: "prepare-credstore",
  noun: "credential store",
  label: "Credential store",
  helloNoun: "Credential store",
  binaryName: "poracode-credstore",
  crateRoot: join(repoRoot, "native", "credstore"),
  repoRoot,
  cargoProfile: () => "release",
  resourcesRoot: (options) => options?.outDir ?? join(repoRoot, "resources", "credstore"),
  expectedVersion: () => 1,
  validateHello(parsed, path, expectedVersion) {
    if (
      parsed?.helper !== "poracode-credstore" ||
      typeof parsed?.helperVersion !== "string" ||
      parsed.helperVersion.length === 0 ||
      parsed?.protocolVersion !== expectedVersion ||
      !["darwin", "win32", "linux"].includes(parsed?.platform) ||
      !["x64", "arm64"].includes(parsed?.arch) ||
      !["macos-keychain", "windows-dpapi", "linux-secret-service"].includes(parsed?.backend) ||
      (parsed.platform === "darwin" &&
        (!Array.isArray(parsed.capabilities) ||
          !parsed.capabilities.includes(MACOS_WRITE_CAPABILITY)))
    ) {
      throw new Error(
        `Credential store returned an invalid or incompatible --hello payload (expected protocol version ${expectedVersion}): ${path}`,
      );
    }
  },
  manifestFields: (hello, expectedVersion) => ({
    helper: hello.helper,
    helperVersion: hello.helperVersion,
    protocolVersion: hello.protocolVersion,
    clientProtocolVersion: expectedVersion,
    platform: hello.platform,
    arch: hello.arch,
    backend: hello.backend,
    capabilities: Array.isArray(hello.capabilities) ? hello.capabilities : [],
  }),
  verifyManifest(manifest, expectedVersion) {
    if (
      manifest.helper !== "poracode-credstore" ||
      manifest.protocolVersion !== expectedVersion ||
      manifest.clientProtocolVersion !== expectedVersion ||
      (manifest.platform === "darwin" &&
        (!Array.isArray(manifest.capabilities) ||
          !manifest.capabilities.includes(MACOS_WRITE_CAPABILITY)))
    ) {
      throw new Error(
        `Credential store manifest is incompatible with protocol version ${expectedVersion}`,
      );
    }
  },
  manifestMatchesHello: (manifest, hello) =>
    manifest.helperVersion === hello.helperVersion &&
    manifest.protocolVersion === hello.protocolVersion &&
    JSON.stringify(manifest.capabilities ?? []) ===
      JSON.stringify(Array.isArray(hello.capabilities) ? hello.capabilities : []),
};

if (isMain(import.meta.url)) runScript(spec);

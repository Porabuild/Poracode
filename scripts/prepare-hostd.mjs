#!/usr/bin/env node

// Stages the native host daemon into resources/hostd/.
// The shared driver lives in scripts/lib/native-helper-prepare.mjs; this
// file is only the hostd spec.

import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMain, runScript } from "./lib/native-helper-prepare.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const expectedProtocolVersion = 1;
const expectedCapabilities = [
  "owner-lease-v1",
  "data-fence-v1",
  "http-ops-v1",
  "helper-supervisor-v1",
  "embedded-hostdb-v1",
  "remote-http-v1",
  "remote-ws-v1",
  "static-web-v1",
  "remote-env-v1",
  "managed-stdio-v2",
  "remote-ws-replay-v1",
  "ssh-transport-v1",
  "provider-registry-v1",
  "supervisor-requests-v1",
  "forge-http-v1",
  "pr-watch-v1",
  "push-gateway-v1",
  "device-hub-v1",
  "windows-setup-v1",
  "runtime-download-v1",
  "device-preview-v1",
  "usage-http-v1",
  "acp-rpc-v1",
  "dev-servers-v1",
  "image-preview-store-v1",
  "muse-rpc-v1",
  "mdns-v1",
  "pi-rpc-v1",
  "plugin-artwork-v1",
  "image-variant-store-v1",
  "child-media-v1",
  "local-image-v1",
  "plugin-digest-v1",
  "loopback-proxy-v1",
  "wsl-staging-v1",
  "remote-http-bridge-v1",
  "local-image-thumb-v1",
  "ssh-environment-v1",
  "upgrade-admission-v1",
];

export const spec = {
  scriptName: "prepare-hostd",
  noun: "hostd",
  label: "Host daemon",
  helloNoun: "Hostd",
  binaryName: "poracode-hostd",
  crateRoot: join(repoRoot, "native", "hostd"),
  repoRoot,
  cargoProfile: () => "release",
  resourcesRoot: () => join(repoRoot, "resources", "hostd"),
  expectedVersion: () => expectedProtocolVersion,
  validateHello(parsed, path, expectedVersion) {
    if (
      parsed?.helper !== "poracode-hostd" ||
      typeof parsed?.helperVersion !== "string" ||
      parsed.helperVersion.length === 0 ||
      parsed?.protocolVersion !== expectedVersion ||
      !["darwin", "win32", "linux"].includes(parsed?.platform) ||
      !["x64", "arm64"].includes(parsed?.arch) ||
      !Array.isArray(parsed?.capabilities) ||
      !expectedCapabilities.every((capability) => parsed.capabilities.includes(capability))
    ) {
      throw new Error(
        `Hostd returned an invalid or incompatible --hello payload (expected protocol version ${expectedVersion}): ${path}`,
      );
    }
  },
  manifestFields: (hello, expectedVersion) => ({
    helper: hello.helper,
    helperVersion: hello.helperVersion,
    protocolVersion: hello.protocolVersion,
    clientProtocolVersion: expectedVersion,
    capabilities: hello.capabilities,
  }),
  verifyManifest(manifest, expectedVersion) {
    if (
      manifest.protocolVersion !== expectedVersion ||
      manifest.clientProtocolVersion !== expectedVersion ||
      !Array.isArray(manifest.capabilities) ||
      !expectedCapabilities.every((capability) => manifest.capabilities.includes(capability))
    ) {
      throw new Error(
        `Hostd manifest is incompatible with protocol version ${expectedVersion} or missing required capabilities`,
      );
    }
  },
  manifestMatchesHello: (manifest, hello) =>
    manifest.helperVersion === hello.helperVersion &&
    expectedCapabilities.every((capability) => hello.capabilities.includes(capability)) &&
    JSON.stringify(manifest.capabilities) === JSON.stringify(hello.capabilities),
};

if (isMain(import.meta.url)) runScript(spec);

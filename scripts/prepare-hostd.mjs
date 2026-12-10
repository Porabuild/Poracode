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
  "remote-ws-replay-v1",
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
  missingToolMessage: () =>
    "Rust cargo/rustup is unavailable; poracode-hostd will not be staged and the TypeScript host remains the control plane",
  allowMissing: () => /^(1|true|yes)$/i.test(process.env.PORACODE_ALLOW_MISSING_HOSTD ?? ""),
  expectedVersion: () => expectedProtocolVersion,
  // A host with no target for --host-only (e.g. linux-riscv64) warns and
  // exits 0 so the TypeScript host remains in charge.
  unsupportedHostArch: "warn",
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
  }),
  verifyManifest(manifest, expectedVersion) {
    if (
      manifest.protocolVersion !== expectedVersion ||
      manifest.clientProtocolVersion !== expectedVersion
    ) {
      throw new Error(`Hostd manifest is incompatible with protocol version ${expectedVersion}`);
    }
  },
  manifestMatchesHello: (manifest, hello) => manifest.helperVersion === hello.helperVersion,
};

if (isMain(import.meta.url)) runScript(spec);

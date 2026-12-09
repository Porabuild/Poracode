#!/usr/bin/env node

// Stages the native hostdb writer into resources/hostdb-writer/.
// The shared driver lives in scripts/lib/native-helper-prepare.mjs; this
// file is only the writer's spec.

import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMain, runScript } from "./lib/native-helper-prepare.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const EXPECTED_PROTOCOL_VERSION = 1;
const EXPECTED_LATEST_SCHEMA_VERSION = 84;
const REGISTRY_DIGEST = /^[a-f0-9]{64}$/u;

export const spec = {
  scriptName: "prepare-hostdb-writer",
  noun: "hostdb writer",
  label: "HostDB writer",
  helloNoun: "HostDB writer",
  binaryName: "poracode-hostdb-writer",
  crateRoot: join(repoRoot, "native", "hostdb-writer"),
  repoRoot,
  cargoProfile: () => "release",
  resourcesRoot: () => join(repoRoot, "resources", "hostdb-writer"),
  missingToolMessage: () =>
    "Rust cargo/rustup is unavailable; the staged hostdb writer will fail closed (poracode-hostdb-writer is required for the Rust writer handoff)",
  allowMissing: () =>
    /^(1|true|yes)$/i.test(process.env.PORACODE_ALLOW_MISSING_HOSTDB_WRITER ?? ""),
  expectedVersion: () => EXPECTED_LATEST_SCHEMA_VERSION,
  // A host with no target for --host-only (e.g. linux-riscv64) warns and
  // exits 0; the Rust writer handoff then fails closed at runtime.
  unsupportedHostArch: "warn",
  validateHello(parsed, path, expectedVersion) {
    if (
      parsed?.helper !== "poracode-hostdb-writer" ||
      typeof parsed?.helperVersion !== "string" ||
      parsed.helperVersion.length === 0 ||
      parsed?.protocolVersion !== EXPECTED_PROTOCOL_VERSION ||
      parsed?.latestSchemaVersion !== expectedVersion ||
      typeof parsed?.registryDigest !== "string" ||
      !REGISTRY_DIGEST.test(parsed.registryDigest)
    ) {
      throw new Error(
        `HostDB writer returned an invalid or incompatible --hello payload (expected protocol ${EXPECTED_PROTOCOL_VERSION}, schema ${expectedVersion}): ${path}`,
      );
    }
  },
  manifestFields: (hello) => ({
    formatVersion: 1,
    helper: hello.helper,
    helperVersion: hello.helperVersion,
    protocolVersion: hello.protocolVersion,
    latestSchemaVersion: hello.latestSchemaVersion,
    registryDigest: hello.registryDigest,
  }),
  verifyManifest(manifest, expectedVersion) {
    if (
      manifest.formatVersion !== 1 ||
      manifest.protocolVersion !== EXPECTED_PROTOCOL_VERSION ||
      manifest.latestSchemaVersion !== expectedVersion ||
      typeof manifest.registryDigest !== "string" ||
      !REGISTRY_DIGEST.test(manifest.registryDigest)
    ) {
      throw new Error(
        `HostDB writer manifest is incompatible with protocol ${EXPECTED_PROTOCOL_VERSION} and schema ${expectedVersion}`,
      );
    }
  },
  manifestMatchesHello: (manifest, hello) =>
    manifest.helperVersion === hello.helperVersion &&
    manifest.protocolVersion === hello.protocolVersion &&
    manifest.latestSchemaVersion === hello.latestSchemaVersion &&
    manifest.registryDigest === hello.registryDigest,
};

if (isMain(import.meta.url)) runScript(spec);

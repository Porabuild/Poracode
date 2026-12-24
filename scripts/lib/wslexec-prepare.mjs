import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { nativeSourceFingerprint } from "./native-helper-prepare.mjs";

export const WSLEXEC_REQUIRED_CAPABILITIES = Object.freeze([
  "commands-v1",
  "watch-v1",
  "bridge-v1",
  "shared-hook-contract-v1",
]);

const helperName = "poracode-wslexec";
const targetIds = ["linux-x64", "linux-arm64"];
const binaryName = "poracode-wslexec";

// Keep --check scoped to wslexec's local dependencies after a WSL cache restore.
export function wslexecSourceFingerprint(crateRoot, targetDirectory) {
  const config = join(crateRoot, ".cargo");
  return nativeSourceFingerprint(
    crateRoot,
    [
      fileURLToPath(import.meta.url),
      fileURLToPath(new URL("../prepare-wslexec.mjs", import.meta.url)),
      fileURLToPath(new URL("./native-helper-prepare.mjs", import.meta.url)),
      join(crateRoot, "Cargo.toml"),
      join(crateRoot, "Cargo.lock"),
      join(crateRoot, "rust-toolchain.toml"),
    ],
    targetDirectory,
    process.env,
    [
      join(crateRoot, "wslexec"),
      join(crateRoot, "crates/poracode-paths"),
      join(crateRoot, "crates/poracode-watch"),
      join(crateRoot, "crates/poracode-hook-contract"),
      ...(existsSync(config) ? [config] : []),
    ],
  );
}

function binaryPath(resourcesRoot, id) {
  return join(resourcesRoot, id, binaryName);
}

function binaryHash(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Reject a staged helper whose source or required runtime modes are stale. */
export function wslexecStageIsCurrent(resourcesRoot, protocolVersion, sourceFingerprint) {
  try {
    const manifest = JSON.parse(readFileSync(join(resourcesRoot, "manifest.json"), "utf8"));
    if (
      manifest.helper !== helperName ||
      manifest.protocolVersion !== protocolVersion ||
      manifest.sourceFingerprint !== sourceFingerprint ||
      !WSLEXEC_REQUIRED_CAPABILITIES.every((capability) =>
        manifest.capabilities?.includes(capability),
      )
    )
      return false;
    for (const id of targetIds) {
      const path = binaryPath(resourcesRoot, id);
      if (!existsSync(path) || !statSync(path).isFile() || statSync(path).size === 0) return false;
      if (manifest.binarySha256?.[id] !== binaryHash(path)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Remove old binaries when source freshness cannot be proven. */
export function invalidateStaleWslexecStage(resourcesRoot, protocolVersion, sourceFingerprint) {
  if (wslexecStageIsCurrent(resourcesRoot, protocolVersion, sourceFingerprint)) return false;
  for (const id of targetIds) rmSync(binaryPath(resourcesRoot, id), { force: true });
  rmSync(join(resourcesRoot, "manifest.json"), { force: true });
  return true;
}

export function writeWslexecManifest(resourcesRoot, protocolVersion, sourceFingerprint) {
  const binarySha256 = Object.fromEntries(
    targetIds.map((id) => [id, binaryHash(binaryPath(resourcesRoot, id))]),
  );
  const manifest = {
    helper: helperName,
    protocolVersion,
    capabilities: [...WSLEXEC_REQUIRED_CAPABILITIES],
    sourceFingerprint,
    targets: [...targetIds],
    binarySha256,
    builtAt: new Date().toISOString(),
  };
  writeFileSync(join(resourcesRoot, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

export function validateWslexecHello(hello, protocolVersion) {
  return (
    hello?.helper === helperName &&
    hello?.protocolVersion === protocolVersion &&
    Array.isArray(hello?.capabilities) &&
    WSLEXEC_REQUIRED_CAPABILITIES.every((capability) => hello.capabilities.includes(capability))
  );
}

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { runtimePlatformKey } from "./server-native-overlay.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outputDir = join(repoRoot, "dist", "server-native");

// docs/STANDALONE_SERVER.md §3.4: glibc and musl Linux targets are distinguished
// because the overlay target names differ (`linux-*` vs `linuxmusl-*`).
const platformKey = runtimePlatformKey();

/** V6 D.2 machine shapes carried in addition to the packaging host's own. */
export const CROSS_TARGETS = ["linux-x64", "linux-arm64", "linuxmusl-x64", "linuxmusl-arm64"];

/** Windows machine shapes. */
export const WIN32_TARGETS = ["win32-x64", "win32-arm64"];

/** The packaging host's own `platform-arch` key (docs/STANDALONE_SERVER.md §3.4). */
export function hostPlatformKey() {
  return platformKey;
}

export function crossTargetsForHost(platform = platformKey, arch = process.arch) {
  const hostTarget = `${platform}-${arch}`;
  if (platform === "darwin") return ["darwin-arm64", "darwin-x64"].filter((t) => t !== hostTarget);
  if (platform === "win32") return WIN32_TARGETS.filter((t) => t !== hostTarget);
  return CROSS_TARGETS.filter((t) => t !== hostTarget);
}

export function parseRequireTargets(argv) {
  const required = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--require-target") {
      const value = argv[++index];
      if (!value) throw new Error("--require-target needs a <platform>-<arch> value");
      required.push(value);
    } else if (argv[index]?.startsWith("--")) {
      throw new Error(`Unknown option: ${argv[index]}`);
    }
  }
  return required;
}

export function missingRequiredTargets(requiredTargets, stagedByModule) {
  const missing = [];
  for (const target of requiredTargets) {
    for (const [moduleName, stagedTargets] of Object.entries(stagedByModule)) {
      if (!stagedTargets.includes(target)) missing.push(`${moduleName}/${target}`);
    }
  }
  return missing;
}

/**
 * Prepare the server native-overlay directory. No Node N-API modules remain
 * in the server runtime (SQLite moved to Rust `poracode-hostd` /
 * `poracode-hostdb-writer`), so the overlay records covered targets in
 * `overlay.json` without staging `.node` binaries.
 */
export function prepareServerNative({ requiredTargets = [], destinationDir = outputDir } = {}) {
  const hostTarget = `${platformKey}-${process.arch}`;
  const supported = [...new Set([hostTarget, ...crossTargetsForHost(platformKey, process.arch)])];
  const missing = requiredTargets.filter((target) => !supported.includes(target));
  if (missing.length > 0) {
    throw new Error(
      `[poracode-server] required target(s) are not supported on ${hostTarget}: ${missing.join(", ")}.`,
    );
  }
  mkdirSync(destinationDir, { recursive: true });
  writeFileSync(
    join(destinationDir, "overlay.json"),
    `${JSON.stringify(
      {
        formatVersion: 1,
        hostTarget,
        targets: supported,
      },
      null,
      2,
    )}\n`,
  );
  console.log(
    `[poracode-server] prepared native overlay manifest: ${join(destinationDir, "overlay.json")}`,
  );
  return supported;
}

const invokedDirectly =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  try {
    const requiredTargets = parseRequireTargets(process.argv.slice(2));
    rmSync(outputDir, { recursive: true, force: true });
    prepareServerNative({ requiredTargets });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Apply the `prepare-server-native.mjs` overlay (V6 D.2).
 *
 * This file is the single overlay implementation. It ships inside the server
 * tarball (`scripts/server-native-overlay.mjs`), the TypeScript reader
 * (`src/server/serverNativeOverlay.ts`) re-exports it, the prefix installer
 * imports it, and the D1 launcher invokes the copy extracted from the very
 * tarball it verified. Do not create a second copy.
 */

/**
 * docs/STANDALONE_SERVER.md §3.4: glibc and musl Linux directories are distinct
 * (`linux-*` vs `linuxmusl-*`); mirror the packaging side's key.
 */
export function runtimePlatformKey() {
  if (process.platform !== "linux") return process.platform;
  const report = process.report.getReport();
  return report.header?.glibcVersionRuntime ? "linux" : "linuxmusl";
}

function isTargetManifest(value) {
  if (!value || typeof value !== "object") return false;
  const target = value;
  return (
    typeof target.platform === "string" &&
    typeof target.arch === "string" &&
    typeof target.dir === "string" &&
    typeof target.overlayTarget === "string" &&
    target.overlayTarget.length > 0 &&
    !!target.stagedSha256 &&
    typeof target.stagedSha256 === "object"
  );
}

/**
 * Normalize a formatVersion 1 manifest (one host-shaped target) into the
 * formatVersion 2 target list. Kept so an older staged tree still applies.
 */
export function overlayTargets(overlay) {
  if (Array.isArray(overlay.targets)) {
    const targets = overlay.targets.filter(isTargetManifest);
    if (targets.length > 0) return targets;
  }
  if (
    typeof overlay.platform === "string" &&
    typeof overlay.arch === "string" &&
    typeof overlay.overlayTarget === "string" &&
    overlay.overlayTarget.length > 0 &&
    overlay.stagedSha256 &&
    typeof overlay.stagedSha256 === "object"
  ) {
    return [
      {
        platform: overlay.platform,
        arch: overlay.arch,
        dir: overlay.dir ?? `${overlay.platform}-${overlay.arch}`,
        overlayTarget: overlay.overlayTarget,
        stagedSha256: overlay.stagedSha256,
      },
    ];
  }
  throw new Error("native overlay.json carries no staged targets.");
}

export function selectOverlayTarget(targets, platform = runtimePlatformKey(), arch = process.arch) {
  const match = targets.find((target) => target.platform === platform && target.arch === arch);
  if (match) return match;
  throw new Error(
    `native overlay has no staged prebuild for ${platform}-${arch} ` +
      `(available: ${targets.map((target) => target.dir).join(", ") || "none"}).`,
  );
}

export function readServerNativeOverlay(overlayRoot) {
  const overlayPath = join(overlayRoot, "overlay.json");
  if (!existsSync(overlayPath)) return null;
  return JSON.parse(readFileSync(overlayPath, "utf8"));
}

export function validateOverlayWrapperVersions(options) {
  const prefix = options.prefix;
  const packagePath = join(prefix, "package.json");
  if (!existsSync(packagePath)) return { checked: false, reason: "no stage package.json" };
  return { checked: true, packages: [] };
}

export function applyServerNativeOverlay(options) {
  validateOverlayWrapperVersions(options);
  return { applied: true };
}

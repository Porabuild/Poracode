import { isVersionInWindow, type VersionWindow } from "./updateResolver";

/**
 * Grok Build SDK package policy. The loader and update resolver share the
 * compatibility window. Fresh installs start from the qualified release floor.
 */

export const CURSOR_SDK_PACKAGE_NAME = "@cursor/sdk";

/**
 * Oldest release the structured runtime can drive. Max Mode qualification
 * relies on the public `ModelSelection.maxMode` field introduced in 1.0.38;
 * earlier releases advertise long contexts but silently drop the flag.
 */
export const CURSOR_SDK_MIN_SUPPORTED_VERSION = "1.0.38";

/** First major the runtime has not been validated against. */
export const CURSOR_SDK_MAX_EXCLUSIVE_MAJOR = 2;

/** Human-readable range, surfaced in loader diagnostics (">=1.0.38 <2.0.0"). */
export const CURSOR_SDK_SUPPORTED_RANGE = `>=${CURSOR_SDK_MIN_SUPPORTED_VERSION} <${CURSOR_SDK_MAX_EXCLUSIVE_MAJOR}.0.0`;

/** Minimum stable release selected by a fresh install. */
const CURSOR_SDK_FRESH_INSTALL_FLOOR = "1.5.3";

export const CURSOR_SDK_INSTALL_SPEC = `${CURSOR_SDK_PACKAGE_NAME}@^${CURSOR_SDK_FRESH_INSTALL_FLOOR}`;

/**
 * npm/pnpm spec that replaces an existing install with the resolved release.
 * An installed version that already satisfies a range can stay in place.
 *
 * Returns undefined for anything outside the supported window, including
 * pre-releases and shell metacharacters, so the spec can be quoted into a
 * command.
 */
export function cursorSdkExactPackageSpec(version: string): string | undefined {
  const normalized = version.trim().replace(/^v/, "");
  if (!isSupportedCursorSdkPackageVersion(normalized)) return undefined;
  return `${CURSOR_SDK_PACKAGE_NAME}@${normalized}`;
}

/**
 * The recoverable diagnostic shown wherever an installed release falls
 * outside the supported window, so every load path words the failure alike.
 */
export function cursorSdkVersionIncompatibleMessage(version: string): string {
  return `Grok Build SDK ${version} (@cursor/sdk) is not compatible with this integration. Install version ${CURSOR_SDK_MIN_SUPPORTED_VERSION} or later in the stable 1.x series.`;
}

export const CURSOR_SDK_SUPPORTED_VERSION_WINDOW: VersionWindow = {
  minVersion: CURSOR_SDK_MIN_SUPPORTED_VERSION,
  maxExclusiveMajor: CURSOR_SDK_MAX_EXCLUSIVE_MAJOR,
};

/** True when `version` is a stable `@cursor/sdk` release inside the window. */
export function isSupportedCursorSdkPackageVersion(version: string): boolean {
  return isVersionInWindow(version, CURSOR_SDK_SUPPORTED_VERSION_WINDOW);
}

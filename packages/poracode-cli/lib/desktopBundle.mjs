import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";

// Mirrored by DESKTOP_MANIFEST in blood-helpers/poracode-cli/desktop.blood.
export const DESKTOP_CLI_MANIFEST_VERSION = 2;
// Package folders that the host names in the environment of its terminals.
export const DESKTOP_CLI_RESOURCE_DIRECTORIES = Object.freeze({
  PORACODE_WSL_HELPERS_DIR: "wsl-helpers",
  PORACODE_BUNDLED_SKILLS_DIR: "skills",
  PORACODE_BUNDLED_PLUGINS_DIR: "plugins",
  PORACODE_AGENT_PLUGINS_DIR: "agent-plugins",
  PORACODE_COMPUTER_USE_HELPER_ROOT: "computer-use-helper",
});
// Windows on ARM runs the x64 program.
const PROGRAMS = {
  darwin: ["cli/darwin-universal/poracode-cli"],
  linux: ["cli/linux-x64/poracode-cli", "cli/linux-arm64/poracode-cli"],
  win32: ["cli/win32-x64/poracode-cli.exe"],
};
const MANIFEST_KEYS = [
  "formatVersion",
  "runtime",
  "platform",
  "channel",
  "commandName",
  "appVersion",
  "executableName",
  "program",
  "files",
];
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_LAUNCHER_BYTES = 64 * 1024;
const MAX_PROGRAM_BYTES = 64 * 1024 * 1024;
const SHA256 = /^[a-f0-9]{64}$/u;
const VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u;

function fail(message) {
  throw new Error(`Desktop CLI refused: ${message} Reinstall the matching desktop release.`);
}

function exactKeys(value, keys) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

export function desktopCliCommandName(channel) {
  return channel === "nightly" ? "poracode-next" : "poracode";
}

/** The native program inside the resources folder, as `cli/<target>/poracode-cli[.exe]`. */
export function desktopCliProgram(platform, arch) {
  const programs = PROGRAMS[platform] ?? [];
  const program =
    programs.length === 1
      ? programs[0]
      : programs.find((path) => path.startsWith(`cli/${platform}-${arch}/`));
  if (!program) throw new Error(`No desktop CLI program exists for ${platform} ${arch}.`);
  return program;
}

export function desktopCliExecutableName(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 255 &&
    value !== "." &&
    value !== ".." &&
    !/[\\/%:*?"<>|]/u.test(value) &&
    !value
      .split("")
      .some((character) => character.charCodeAt(0) <= 31 || character.charCodeAt(0) === 127) &&
    !/[. ]$/u.test(value)
  );
}

function regularFile(path, maxBytes) {
  const info = lstatSync(path);
  if (!info.isFile() || info.size === 0 || info.size > maxBytes)
    fail("a packaged file is missing, linked, empty, or exceeds its size bound.");
  return info;
}

export function validateDesktopManifest(manifest) {
  if (
    !exactKeys(manifest, MANIFEST_KEYS) ||
    manifest.formatVersion !== DESKTOP_CLI_MANIFEST_VERSION ||
    manifest.runtime !== "native" ||
    !["stable", "nightly"].includes(manifest.channel) ||
    manifest.commandName !== desktopCliCommandName(manifest.channel) ||
    !Object.hasOwn(PROGRAMS, manifest.platform) ||
    !PROGRAMS[manifest.platform].includes(manifest.program) ||
    typeof manifest.appVersion !== "string" ||
    !VERSION.test(manifest.appVersion) ||
    !desktopCliExecutableName(manifest.executableName) ||
    !Array.isArray(manifest.files) ||
    manifest.files.length !== 1
  )
    fail("unknown, future, or invalid packaged metadata.");
  // Signing changes the program after staging, so only the launcher has a digest.
  const [launcher] = manifest.files;
  if (
    !exactKeys(launcher, ["path", "bytes", "sha256"]) ||
    launcher.path !==
      `desktop-cli/${manifest.commandName}${manifest.platform === "win32" ? ".cmd" : ""}` ||
    !Number.isSafeInteger(launcher.bytes) ||
    launcher.bytes < 1 ||
    launcher.bytes > MAX_LAUNCHER_BYTES ||
    typeof launcher.sha256 !== "string" ||
    !SHA256.test(launcher.sha256)
  )
    fail("invalid packaged launcher identity.");
}

export function readDesktopBundle(resourcesDir) {
  const root = realpathSync.native(resourcesDir);
  if (lstatSync(join(root, "desktop-cli")).isSymbolicLink())
    fail("a packaged parent directory is linked.");
  const manifestPath = join(root, "desktop-cli", "manifest.json");
  regularFile(manifestPath, MAX_MANIFEST_BYTES);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  validateDesktopManifest(manifest);
  const [launcher] = manifest.files;
  const launcherPath = join(root, ...launcher.path.split("/"));
  regularFile(launcherPath, MAX_LAUNCHER_BYTES);
  const bytes = readFileSync(launcherPath);
  if (
    bytes.length !== launcher.bytes ||
    createHash("sha256").update(bytes).digest("hex") !== launcher.sha256
  )
    fail("the packaged launcher does not match its declared identity.");
  const programPath = join(root, ...manifest.program.split("/"));
  regularFile(programPath, MAX_PROGRAM_BYTES);
  return { ...manifest, resourcesDir: root, programPath };
}

export function readSelectedDesktopBundle(options) {
  const bundle = readDesktopBundle(options.resourcesDir);
  const platform = options.platform ?? process.platform;
  const executable = realpathSync.native(options.execPath ?? process.execPath);
  const expected = realpathSync.native(
    resolve(bundle.resourcesDir, platform === "darwin" ? "../MacOS" : "..", bundle.executableName),
  );
  if (
    platform !== bundle.platform ||
    (platform === "win32"
      ? executable.toLowerCase() !== expected.toLowerCase()
      : executable !== expected)
  )
    fail("the selected executable does not belong to this package.");
  return bundle;
}

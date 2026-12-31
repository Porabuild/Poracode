#!/usr/bin/env node
/**
 * Self-contained ("standalone") CLI archives: the qualified server tarball plus
 * the native `poracode-cli` binary under `bin/`, one archive per target, with
 * zero bundled Node and zero `node_modules/`. One-line installers, the npm
 * launcher and package managers install these so no host Node, npm, registry
 * access or compiler is required.
 *
 * This module owns target naming, native CLI path mapping, and the sidecar
 * metadata (`standalone-<target>.json`) the release workflows verify. The
 * in-archive `standalone.json` marker is read by the shipped installer
 * (`server-release-install.mjs`), which must stay importable on its own.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  STANDALONE_RUNTIME_FORMAT_VERSION,
  STANDALONE_RUNTIME_KIND,
  STANDALONE_RUNTIME_LEGACY_FORMAT_VERSION,
} from "./server-release-install.mjs";

/** Targets that get a standalone archive (each must have a native release leg). */
export const STANDALONE_TARGETS = Object.freeze([
  "darwin-arm64",
  "darwin-x64",
  "linux-arm64",
  "linux-x64",
  "win32-x64",
]);

/** Sidecar metadata beside each archive; verified by the release workflows. */
export const STANDALONE_ARCHIVE_METADATA_VERSION = 1;
export const STANDALONE_ARCHIVE_KIND = "poracode-standalone-archive";

export {
  STANDALONE_RUNTIME_FORMAT_VERSION,
  STANDALONE_RUNTIME_KIND,
  STANDALONE_RUNTIME_LEGACY_FORMAT_VERSION,
};

export function isWindowsTarget(target) {
  return target.startsWith("win32-");
}

/** Staged native helper directory id for `target`. */
export function helperTargetId(target) {
  if (target.startsWith("darwin-")) return "darwin-universal";
  if (target.startsWith("linuxmusl-")) return `linux-${target.slice("linuxmusl-".length)}`;
  return target;
}

export function cliBinaryName(target) {
  return isWindowsTarget(target) ? "poracode-cli.exe" : "poracode-cli";
}

/** The host inside a release. A running host identifies itself by its digest. */
export function standaloneHostRelativePath(target) {
  const name = isWindowsTarget(target) ? "poracode-hostd.exe" : "poracode-hostd";
  return `resources/hostd/${helperTargetId(target)}/${name}`;
}

/** Where the native CLI binary lives inside a format-2 standalone release. */
export function standaloneCliRelativePath(target) {
  return isWindowsTarget(target) ? "bin/poracode.exe" : "bin/poracode";
}

/** The `poracode` program of the active release under `prefix`. */
export function activeProgram(prefix) {
  const target = `${process.platform}-${process.arch}`;
  return join(prefix, "current", ...standaloneCliRelativePath(target).split("/"));
}

/** Where the user-invoked launcher entrypoint lives inside a standalone release. */
export function standaloneLauncherRelativePath(target) {
  return isWindowsTarget(target) ? "bin/poracode.cmd" : "bin/poracode";
}

/** `poracode-<version>-<target>.tar.gz`, or `.zip` for Windows. */
export function standaloneArchiveName(version, target) {
  return `poracode-${version}-${target}.${isWindowsTarget(target) ? "zip" : "tar.gz"}`;
}

export function standaloneMetadataName(target) {
  return `standalone-${target}.json`;
}

export function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function assertString(value, field) {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`standalone metadata: ${field} must be a non-empty string`);
  }
  return value;
}

function assertSha256(value, field) {
  assertString(value, field);
  if (!/^[0-9a-f]{64}$/u.test(value)) {
    throw new Error(`standalone metadata: ${field} is not a sha256 digest`);
  }
  return value;
}

/** Validate a sidecar document. Unknown formats fail closed. */
export function assertStandaloneArchiveMetadata(value) {
  if (!value || typeof value !== "object") throw new Error("standalone metadata: not an object");
  if (value.formatVersion !== STANDALONE_ARCHIVE_METADATA_VERSION) {
    throw new Error(`standalone metadata: unsupported formatVersion ${value.formatVersion}`);
  }
  if (value.kind !== STANDALONE_ARCHIVE_KIND) {
    throw new Error(`standalone metadata: unexpected kind ${value.kind}`);
  }
  assertString(value.version, "version");
  assertString(value.target, "target");
  if (!value.archive || typeof value.archive !== "object") {
    throw new Error("standalone metadata: archive is required");
  }
  assertString(value.archive.name, "archive.name");
  assertSha256(value.archive.sha256, "archive.sha256");
  if (!Number.isSafeInteger(value.archive.bytes) || value.archive.bytes <= 0) {
    throw new Error("standalone metadata: archive.bytes must be a positive integer");
  }
  if (value.archive.name !== standaloneArchiveName(value.version, value.target)) {
    throw new Error(`standalone metadata: archive.name ${value.archive.name} is not canonical`);
  }
  if (value.runtime?.kind !== STANDALONE_RUNTIME_KIND) {
    throw new Error("standalone metadata: runtime marker is missing");
  }
  if (value.runtime.formatVersion === STANDALONE_RUNTIME_FORMAT_VERSION) {
    if (value.runtime.runtime?.kind !== "native") {
      throw new Error("standalone metadata: runtime.runtime.kind must be native");
    }
    assertString(value.runtime.runtime.executable, "runtime.runtime.executable");
    assertSha256(value.runtime.runtime.sha256, "runtime.runtime.sha256");
  } else if (
    value.runtime.formatVersion === undefined ||
    value.runtime.formatVersion === STANDALONE_RUNTIME_LEGACY_FORMAT_VERSION
  ) {
    assertString(value.runtime.node?.version, "runtime.node.version");
  } else {
    throw new Error(
      `standalone metadata: unsupported runtime.formatVersion ${value.runtime.formatVersion}`,
    );
  }
  return value;
}

export function readStandaloneArchiveMetadata(path) {
  if (!existsSync(path)) throw new Error(`standalone metadata is missing at ${path}`);
  return assertStandaloneArchiveMetadata(JSON.parse(readFileSync(path, "utf8")));
}

export function writeStandaloneArchiveMetadata(path, metadata) {
  const document = {
    formatVersion: STANDALONE_ARCHIVE_METADATA_VERSION,
    kind: STANDALONE_ARCHIVE_KIND,
    ...metadata,
  };
  assertStandaloneArchiveMetadata(document);
  writeFileSync(path, `${JSON.stringify(document, null, 2)}\n`);
  return document;
}

/** `SHA256SUMS` text (`<sha256>  <name>` per line, sorted by name). */
export function renderSha256Sums(entries) {
  return [...entries]
    .sort((left, right) => left.name.localeCompare(right.name))
    .map((entry) => `${assertSha256(entry.sha256, entry.name)}  ${entry.name}\n`)
    .join("");
}

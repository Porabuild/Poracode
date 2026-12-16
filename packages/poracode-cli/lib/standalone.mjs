/**
 * Self-contained runtime support. A format-2 launcher manifest pins a
 * standalone archive whose `standalone.json` marker is either format 2
 * (native `poracode-cli` binary under `bin/`, zero bundled Node) or legacy
 * format 1 (bundled Node under `runtime/`). The launcher runs format 2
 * directly and legacy format 1 with its bundled Node; an ordinary runtime keeps
 * running on the host Node.
 */
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, normalize, sep } from "node:path";
import { PoracodeLauncherError } from "./errors.mjs";

export const STANDALONE_RUNTIME_FILE = "standalone.json";
export const STANDALONE_RUNTIME_KIND = "poracode-standalone-runtime";
export const STANDALONE_RUNTIME_LEGACY_FORMAT_VERSION = 1;
export const STANDALONE_RUNTIME_FORMAT_VERSION = 2;

function containedSubpath(value, prefix) {
  if (typeof value !== "string" || value.length === 0 || isAbsolute(value)) return false;
  if (/^[A-Za-z]:[\\/]/u.test(value) || value.startsWith("\\\\") || value.includes("\\")) {
    return false;
  }
  const normalized = normalize(value);
  if (normalized === ".." || normalized.startsWith(`..${sep}`)) return false;
  return value.startsWith(prefix) && !value.split("/").includes("..");
}

/**
 * Resolved standalone runtime spec (`{ kind: "native" | "node", executable }`)
 * for a cached runtime, or `null` for an ordinary runtime. A marker that is
 * present but unreadable, foreign, for another version/target, or missing its
 * executable fails closed.
 */
export function standaloneRuntimeSpec(runtimeDir, expected = {}) {
  const path = join(runtimeDir, STANDALONE_RUNTIME_FILE);
  if (!existsSync(path)) return null;
  let marker;
  try {
    marker = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    marker = null;
  }
  const refuse = (detail) =>
    new PoracodeLauncherError(
      "PORACODE_STANDALONE_RUNTIME_INVALID",
      `The cached Poracode runtime at ${runtimeDir} has an unusable standalone marker (${detail}).`,
      `Remove ${runtimeDir} and run again to reinstall the verified runtime.`,
    );
  if (
    !marker ||
    typeof marker !== "object" ||
    marker.kind !== STANDALONE_RUNTIME_KIND ||
    (marker.formatVersion !== STANDALONE_RUNTIME_FORMAT_VERSION &&
      marker.formatVersion !== STANDALONE_RUNTIME_LEGACY_FORMAT_VERSION)
  ) {
    throw refuse("unknown format");
  }
  if (expected.version && marker.version !== expected.version) throw refuse("version mismatch");
  if (expected.target && marker.target !== expected.target) throw refuse("target mismatch");

  if (marker.formatVersion === STANDALONE_RUNTIME_FORMAT_VERSION) {
    if (marker.runtime?.kind !== "native") throw refuse("unknown runtime kind");
    if (!containedSubpath(marker.runtime?.executable, "bin/")) {
      throw refuse("native executable path");
    }
    if (
      typeof marker.runtime?.sha256 !== "string" ||
      !/^[0-9a-f]{64}$/u.test(marker.runtime.sha256)
    ) {
      throw refuse("native executable digest");
    }
    const executable = join(runtimeDir, ...marker.runtime.executable.split("/"));
    if (!existsSync(executable)) throw refuse("native executable missing");
    return { kind: "native", executable };
  }

  if (!containedSubpath(marker.node?.executable, "runtime/")) throw refuse("node executable path");
  const executable = join(runtimeDir, ...marker.node.executable.split("/"));
  if (!existsSync(executable)) throw refuse("node executable missing");
  return { kind: "node", executable };
}

/**
 * The bundled Node a legacy format-1 cached runtime runs with, or `null` for
 * an ordinary or native format-2 runtime.
 */
export function standaloneRuntimeNode(runtimeDir, expected = {}) {
  const spec = standaloneRuntimeSpec(runtimeDir, expected);
  return spec?.kind === "node" ? spec.executable : null;
}

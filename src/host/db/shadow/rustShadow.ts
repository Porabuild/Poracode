/**
 * Invoke the Rust `native/hostdb-shadow` CLI against a snapshot directory.
 *
 * The CLI is the second reader in the byte-exact comparison. It never creates
 * files; its stdout is the canonical projection and its stderr carries the
 * typed refusal (`error[<code>]: <detail>`) on exit 1.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { SHADOW_REFUSAL_CODES, type ShadowRefusalCode } from "./errors";

export type RustShadowResult =
  | { readonly kind: "projection"; readonly bytes: Buffer }
  | { readonly kind: "refusal"; readonly code: ShadowRefusalCode; readonly detail: string };

const MAX_CAPTURE_BYTES = 256 * 1024 * 1024;

function nativeDirectory(): string {
  return resolve("native");
}

function executableName(): string {
  return process.platform === "win32" ? "poracode-hostdb-shadow.exe" : "poracode-hostdb-shadow";
}

function candidateBinaryPaths(): string[] {
  const targetDirectory = process.env.CARGO_TARGET_DIR?.trim();
  const target = targetDirectory
    ? isAbsolute(targetDirectory)
      ? targetDirectory
      : resolve(nativeDirectory(), targetDirectory)
    : join(nativeDirectory(), "target");
  return [join(target, "debug", executableName())];
}

function buildShadowBinary(): string {
  const result = spawnSync("cargo", ["build", "--quiet", "-p", "poracode-hostdb-shadow"], {
    cwd: nativeDirectory(),
    maxBuffer: MAX_CAPTURE_BYTES,
  });
  if (result.error)
    throw new Error(
      `Failed to run cargo for native/hostdb-shadow: ${result.error.message}. ` +
        "Install the Rust toolchain or set PORACODE_HOSTDB_SHADOW_BIN.",
    );
  if (result.status !== 0)
    throw new Error(
      `cargo build -p poracode-hostdb-shadow failed (${String(result.status)}): ` +
        `${result.stderr?.toString("utf8") ?? ""}`,
    );
  for (const candidate of candidateBinaryPaths()) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    `cargo build completed but no shadow binary was found at ${candidateBinaryPaths().join(", ")}. ` +
      "Set PORACODE_HOSTDB_SHADOW_BIN to the built executable.",
  );
}

let resolvedBinary: string | undefined;

/** Resolve (building once if needed) the native shadow CLI executable. */
export function resolveShadowBinary(): string {
  if (resolvedBinary) return resolvedBinary;
  const override = process.env.PORACODE_HOSTDB_SHADOW_BIN?.trim();
  if (override) {
    if (!existsSync(override))
      throw new Error(
        `PORACODE_HOSTDB_SHADOW_BIN points to a file that does not exist: ${override}`,
      );
    resolvedBinary = override;
    return resolvedBinary;
  }
  for (const candidate of candidateBinaryPaths()) {
    if (existsSync(candidate)) {
      resolvedBinary = candidate;
      return resolvedBinary;
    }
  }
  resolvedBinary = buildShadowBinary();
  return resolvedBinary;
}

function parseRefusal(stderr: Buffer): { code: ShadowRefusalCode; detail: string } | undefined {
  const text = stderr.toString("utf8");
  for (const line of text.split(/\r?\n/)) {
    const match = /^error\[([a-z-]+)\]:\s?(.*)$/.exec(line);
    if (!match) continue;
    const code = match[1]!;
    if (!SHADOW_REFUSAL_CODES.includes(code as ShadowRefusalCode))
      throw new Error(`native/hostdb-shadow produced an unknown refusal code: ${line}`);
    return { code: code as ShadowRefusalCode, detail: match[2] ?? "" };
  }
  return undefined;
}

/** Run the Rust reader on a snapshot directory. */
export function projectSnapshotWithRustShadow(snapshotDir: string): RustShadowResult {
  const binary = resolveShadowBinary();
  const result = spawnSync(binary, [snapshotDir], { maxBuffer: MAX_CAPTURE_BYTES });
  if (result.error) throw new Error(`Failed to run ${binary}: ${result.error.message}`);
  const stdout = result.stdout ?? Buffer.alloc(0);
  const stderr = result.stderr ?? Buffer.alloc(0);
  if (result.status === 0) return { kind: "projection", bytes: stdout };
  if (result.status === 1) {
    const refusal = parseRefusal(stderr);
    if (refusal) return { kind: "refusal", ...refusal };
    throw new Error(
      `native/hostdb-shadow exited 1 without a typed refusal: ${stderr.toString("utf8")}`,
    );
  }
  throw new Error(
    `native/hostdb-shadow exited ${String(result.status)}: ${stderr.toString("utf8")}`,
  );
}

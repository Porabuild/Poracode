/**
 * Dev-only Rust writer-probe invocation. The probe is not packaged: it is a
 * rehearsal artifact that validates a COPY and never opens a live profile.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

export type WriterProbeResult =
  | {
      readonly kind: "ok";
      readonly schemaVersion: number;
      readonly registryFormatVersion: number;
      readonly registryDigest: string;
      readonly requiredObjects: number;
      readonly quickCheck: string;
    }
  | {
      readonly kind: "refused";
      readonly code: string;
      readonly detail: string;
    };

const MAX_CAPTURE_BYTES = 16 * 1024 * 1024;

function nativeDirectory(): string {
  return resolve("native");
}

function executableName(): string {
  return process.platform === "win32"
    ? "poracode-hostdb-writer-probe.exe"
    : "poracode-hostdb-writer-probe";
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

let resolvedBinary: string | undefined;

export function resolveWriterProbeBinary(): string {
  if (resolvedBinary) return resolvedBinary;
  const override = process.env.PORACODE_HOSTDB_WRITER_PROBE_BIN?.trim();
  if (override) {
    if (!existsSync(override))
      throw new Error(`PORACODE_HOSTDB_WRITER_PROBE_BIN does not exist: ${override}`);
    resolvedBinary = override;
    return resolvedBinary;
  }
  for (const candidate of candidateBinaryPaths()) {
    if (existsSync(candidate)) {
      resolvedBinary = candidate;
      return resolvedBinary;
    }
  }
  const result = spawnSync(
    "cargo",
    ["build", "--quiet", "-p", "poracode-hostdb-shadow", "--bin", "poracode-hostdb-writer-probe"],
    { cwd: nativeDirectory(), maxBuffer: MAX_CAPTURE_BYTES },
  );
  if (result.error)
    throw new Error(
      `Failed to run cargo for native/hostdb-shadow probe: ${result.error.message}. ` +
        "Install the Rust toolchain or set PORACODE_HOSTDB_WRITER_PROBE_BIN.",
    );
  if (result.status !== 0)
    throw new Error(
      `cargo build -p poracode-hostdb-shadow --bin poracode-hostdb-writer-probe failed ` +
        `(${String(result.status)}): ${result.stderr?.toString("utf8") ?? ""}`,
    );
  const found = candidateBinaryPaths().find((candidate) => existsSync(candidate));
  if (!found)
    throw new Error(
      `cargo build completed but no writer probe was found at ${candidateBinaryPaths().join(", ")}.`,
    );
  resolvedBinary = found;
  return resolvedBinary;
}

/** Read the probe's compiled canonical registry text for cross-language pinning. */
export function readWriterProbeRegistry(): {
  readonly registryFormatVersion: number;
  readonly latestSchemaVersion: number;
  readonly registryDigest: string;
  readonly canonicalText: string;
} {
  const binary = resolveWriterProbeBinary();
  const result = spawnSync(binary, ["--print-registry"], { maxBuffer: MAX_CAPTURE_BYTES });
  if (result.error) throw new Error(`Failed to run writer probe: ${result.error.message}`);
  if (result.status !== 0)
    throw new Error(
      `Writer probe --print-registry exited ${String(result.status)}: ` +
        (result.stderr?.toString("utf8") ?? ""),
    );
  const parsed = JSON.parse((result.stdout ?? Buffer.alloc(0)).toString("utf8")) as Record<
    string,
    unknown
  >;
  if (
    typeof parsed.registryFormatVersion !== "number" ||
    typeof parsed.latestSchemaVersion !== "number" ||
    typeof parsed.registryDigest !== "string" ||
    typeof parsed.canonicalText !== "string"
  )
    throw new Error("Writer probe --print-registry returned an invalid result.");
  return {
    registryFormatVersion: parsed.registryFormatVersion,
    latestSchemaVersion: parsed.latestSchemaVersion,
    registryDigest: parsed.registryDigest,
    canonicalText: parsed.canonicalText,
  };
}

/** Run the probe against a copy. It must never receive a live profile path. */
export function runWriterProbe(options: {
  readonly database: string;
  readonly fence: string;
  readonly schemaVersion: number;
  readonly registryDigest: string;
}): WriterProbeResult {
  const binary = resolveWriterProbeBinary();
  const result = spawnSync(
    binary,
    [
      "--database",
      options.database,
      "--fence",
      options.fence,
      "--schema-version",
      String(options.schemaVersion),
      "--registry-digest",
      options.registryDigest,
    ],
    { maxBuffer: MAX_CAPTURE_BYTES },
  );
  if (result.error) throw new Error(`Failed to run writer probe: ${result.error.message}`);
  const stdout = (result.stdout ?? Buffer.alloc(0)).toString("utf8").trim();
  if (!stdout)
    throw new Error(
      `Writer probe produced no output (status ${String(result.status)}): ` +
        (result.stderr?.toString("utf8") ?? ""),
    );
  const parsed = JSON.parse(stdout) as Record<string, unknown>;
  if (parsed.status === "ok") {
    if (
      typeof parsed.schemaVersion !== "number" ||
      typeof parsed.registryFormatVersion !== "number" ||
      typeof parsed.registryDigest !== "string" ||
      typeof parsed.requiredObjects !== "number" ||
      typeof parsed.quickCheck !== "string"
    )
      throw new Error(`Writer probe returned an invalid ok result: ${stdout}`);
    return {
      kind: "ok",
      schemaVersion: parsed.schemaVersion,
      registryFormatVersion: parsed.registryFormatVersion,
      registryDigest: parsed.registryDigest,
      requiredObjects: parsed.requiredObjects,
      quickCheck: parsed.quickCheck,
    };
  }
  if (
    parsed.status === "refused" &&
    typeof parsed.code === "string" &&
    typeof parsed.detail === "string"
  ) {
    return { kind: "refused", code: parsed.code, detail: parsed.detail };
  }
  throw new Error(`Writer probe returned an unknown result: ${stdout}`);
}

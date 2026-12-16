/**
 * Host DB writer readiness probe backed by `poracode-hostdb-writer`:
 * verifies the `--hello` schema/digest contract and validates `--migrate`
 * against disposable database copies (never against a live profile).
 */
import {
  readHostDbWriterHello,
  resolveHostDbWriterBinary,
  runRustDatabaseMigrateSync,
  type RustWriterHello,
} from "@/host/db/rustWriter";

export type WriterProbeResult =
  | {
      readonly kind: "ok";
      readonly helper: string;
      readonly helperVersion: string;
      readonly protocolVersion: number;
      readonly schemaVersion: number;
      readonly registryDigest: string;
    }
  | {
      readonly kind: "refused";
      readonly code: "schema-version-mismatch" | "registry-digest-mismatch" | "migration-failed";
      readonly detail: string;
    };

export function resolveWriterProbeBinary(): string {
  return resolveHostDbWriterBinary();
}

/** Read `poracode-hostdb-writer --hello` for schema and registry pinning. */
export function readWriterProbeHello(): RustWriterHello {
  return readHostDbWriterHello();
}

/**
 * Validate `--hello` compatibility and run `poracode-hostdb-writer --migrate`
 * against a disposable database copy. It must never receive a live profile path.
 */
export function runWriterProbe(options: {
  readonly database: string;
  readonly schemaVersion: number;
  readonly registryDigest: string;
}): WriterProbeResult {
  const binary = resolveWriterProbeBinary();
  const hello = readWriterProbeHello();
  if (hello.latestSchemaVersion !== options.schemaVersion) {
    return {
      kind: "refused",
      code: "schema-version-mismatch",
      detail: `Expected schema ${options.schemaVersion}, writer reported ${hello.latestSchemaVersion}.`,
    };
  }
  if (hello.registryDigest !== options.registryDigest) {
    return {
      kind: "refused",
      code: "registry-digest-mismatch",
      detail: `Expected registry digest ${options.registryDigest}, writer reported ${hello.registryDigest}.`,
    };
  }
  try {
    runRustDatabaseMigrateSync(binary, options.database);
  } catch (error) {
    return {
      kind: "refused",
      code: "migration-failed",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  return {
    kind: "ok",
    helper: hello.helper,
    helperVersion: hello.helperVersion,
    protocolVersion: hello.protocolVersion,
    schemaVersion: hello.latestSchemaVersion,
    registryDigest: hello.registryDigest,
  };
}

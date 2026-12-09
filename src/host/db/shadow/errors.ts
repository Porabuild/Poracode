/**
 * Typed shadow refusals.
 *
 * These strings are the stable machine-readable contract shared with
 * `native/hostdb-shadow` (`ShadowErrorCode::as_str`). The comparator compares
 * codes, never diagnostic text, so the TypeScript oracle may word a refusal
 * differently from the Rust reader as long as the class agrees.
 */
export type ShadowRefusalCode =
  | "io"
  | "manifest-invalid"
  | "hash-mismatch"
  | "sidecar-present"
  | "header-invalid"
  | "schema-invalid"
  | "constraint-violation"
  | "snapshot-mutated"
  | "sqlite";

export const SHADOW_REFUSAL_CODES: readonly ShadowRefusalCode[] = [
  "io",
  "manifest-invalid",
  "hash-mismatch",
  "sidecar-present",
  "header-invalid",
  "schema-invalid",
  "constraint-violation",
  "snapshot-mutated",
  "sqlite",
];

export class ShadowRefusal extends Error {
  override readonly name = "ShadowRefusal";
  constructor(
    readonly code: ShadowRefusalCode,
    readonly detail: string,
  ) {
    super(`error[${code}]: ${detail}`);
  }
}

export function refuse(code: ShadowRefusalCode, detail: string): never {
  throw new ShadowRefusal(code, detail);
}

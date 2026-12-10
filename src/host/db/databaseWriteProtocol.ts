/**
 * Storage-error shape carried inside the Rust writer's NDJSON outcome
 * payloads (`rolled-back` / `thrown` / `failed`). The wire protocol itself
 * is the `poracode-hostdb-writer --serve` NDJSON RPC driven from
 * `shadow/rustWriter.ts`.
 */
export interface SerializedStorageError {
  readonly message: string;
  readonly name?: string;
  readonly code?: string;
}

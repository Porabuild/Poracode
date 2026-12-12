# poracode-hostdb-writer

Native Rust child process for Poracode's `state.sqlite`: the migration engine
and the Slice 5c write-path experiment that mirrors the TypeScript oracle in
`src/host/db` byte-for-byte at the logical row level.

- `poracode-hostdb-writer --hello` prints a one-line JSON handshake (`helper`,
  `helperVersion`, `protocolVersion`, `latestSchemaVersion`, `registryDigest`).
- `poracode-hostdb-writer --migrate --database <path>` runs the migration
  registry exactly like `runDatabaseMigrations` and exits non-zero with
  `error[migration-failed]:` on failure.
- `poracode-hostdb-writer --batch --database <path>` reads newline-delimited
  JSON write ops from stdin and answers one response per line; `--serve` keeps
  the same protocol on a long-lived connection.
- `poracode-hostdb-writer --import-transfer <package>` streams a thread-transfer
  package (`PCTXFR01`) instead of materializing its transcript in Node: it
  verifies the part SHA-256 while gunzipping, validates each runtime item
  against `persistedRuntimeItemSchema`, and either writes the thread, items,
  completed turns, and fork context into the database in one transaction
  (`--database <path> --thread-file <json>`) or emits validated NDJSON with
  `--parse-only [--items-out <path>]`. The same run also accepts the package's
  attachment path rewrites through `attachmentPaths` in the thread file.
- JSON persisted by the writer follows `JSON.stringify` bytes, including
  ECMAScript number formatting and object insertion order (`src/js_json.rs`).

The migration registry digest and schema version are pinned by tests in
`src/migrations.rs`; the TypeScript parity suites in
`src/host/db/shadow/slice5cParity.test.ts` and `src/host/db/asyncWrites.test.ts`
compare both engines against disposable databases.

Build: `cargo build -p poracode-hostdb-writer`. Stage for packaging:
`bun run prepare:hostdb-writer`.

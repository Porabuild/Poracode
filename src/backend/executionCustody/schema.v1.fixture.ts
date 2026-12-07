import type Database from "better-sqlite3";

// First release of this separate custody store; no earlier custody artifacts exist.
export const EXECUTION_CUSTODY_SCHEMA_VERSION = 1;

const schema = [
  [
    "table",
    "execution_authority",
    `CREATE TABLE execution_authority (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    root_id TEXT NOT NULL UNIQUE,
    root_epoch INTEGER NOT NULL CHECK (root_epoch > 0),
    authority_instance_id TEXT NOT NULL,
    owner_generation TEXT NOT NULL,
    writer_generation TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT`,
  ],
  [
    "table",
    "execution_epochs",
    `CREATE TABLE execution_epochs (
    root_epoch INTEGER PRIMARY KEY CHECK (root_epoch > 0),
    root_id TEXT NOT NULL REFERENCES execution_authority(root_id),
    authority_instance_id TEXT NOT NULL,
    owner_generation TEXT NOT NULL,
    writer_generation TEXT NOT NULL,
    created_at INTEGER NOT NULL
  ) STRICT`,
  ],
  [
    "trigger",
    "execution_epochs_no_update",
    `CREATE TRIGGER execution_epochs_no_update
    BEFORE UPDATE ON execution_epochs BEGIN SELECT RAISE(ABORT, 'epochs are append-only'); END`,
  ],
  [
    "trigger",
    "execution_epochs_no_delete",
    `CREATE TRIGGER execution_epochs_no_delete
    BEFORE DELETE ON execution_epochs BEGIN SELECT RAISE(ABORT, 'epochs are append-only'); END`,
  ],
  [
    "table",
    "execution_claims",
    `CREATE TABLE execution_claims (
    execution_generation_id TEXT PRIMARY KEY NOT NULL,
    root_id TEXT NOT NULL REFERENCES execution_authority(root_id),
    scope_kind TEXT NOT NULL CHECK (scope_kind = 'controlled-windows-terminal'),
    scope_key TEXT NOT NULL,
    launch_digest TEXT NOT NULL CHECK (length(launch_digest) = 64),
    launch_schema_version INTEGER NOT NULL CHECK (launch_schema_version = 1),
    lease_id TEXT,
    executor_instance_id TEXT,
    os_pid INTEGER,
    os_creation_time TEXT,
    state TEXT NOT NULL CHECK (state IN ('prepared', 'dispatching', 'running', 'exit_observed', 'retiring', 'retired', 'reconciling', 'unresolved')),
    desired_state TEXT NOT NULL CHECK (desired_state IN ('run', 'retire')),
    stream_generation_id TEXT,
    output_byte_high_water INTEGER NOT NULL DEFAULT 0 CHECK (output_byte_high_water >= 0),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT`,
  ],
  [
    "index",
    "execution_claims_live_scope",
    `CREATE UNIQUE INDEX execution_claims_live_scope
    ON execution_claims(scope_kind, scope_key) WHERE state <> 'retired'`,
  ],
  [
    "table",
    "execution_operations",
    `CREATE TABLE execution_operations (
    operation_id TEXT PRIMARY KEY NOT NULL,
    execution_generation_id TEXT NOT NULL REFERENCES execution_claims(execution_generation_id),
    scope_kind TEXT NOT NULL CHECK (scope_kind = 'controlled-windows-terminal'),
    scope_key TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('launch', 'cancel', 'retire', 're-adopt')),
    request_digest TEXT NOT NULL CHECK (length(request_digest) = 64),
    state TEXT NOT NULL CHECK (state IN ('prepared', 'dispatching', 'acknowledged', 'ambiguous', 'completed', 'failed', 'rejected')),
    outcome TEXT CHECK (outcome IS NULL OR length(outcome) <= 256),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT`,
  ],
  [
    "index",
    "execution_operations_launch",
    `CREATE UNIQUE INDEX execution_operations_launch
    ON execution_operations(execution_generation_id) WHERE kind = 'launch'`,
  ],
] as const;

function normalizedSql(sql: string): string {
  return sql.trim().replace(/;$/u, "").replace(/\s+/gu, " ");
}

export function readAndValidateSchema(db: Database.Database): number {
  const version = db.pragma("user_version", { simple: true }) as number;
  if (version > EXECUTION_CUSTODY_SCHEMA_VERSION || version < 0)
    throw new Error(`Unsupported execution custody schema version: ${version}`);
  const integrity = db.pragma("quick_check", { simple: true });
  if (integrity !== "ok") throw new Error("Execution custody database integrity check failed");
  const actual = db
    .prepare(
      "SELECT type, name, sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY type, name",
    )
    .all() as { type: string; name: string; sql: string }[];
  if (version === 0) {
    if (actual.length !== 0) throw new Error("Unknown unversioned execution custody schema");
    return version;
  }
  const expected = [...schema].sort(([at, an], [bt, bn]) =>
    at === bt ? an.localeCompare(bn) : at.localeCompare(bt),
  );
  if (
    actual.length !== expected.length ||
    actual.some((entry, index) => {
      const item = expected[index];
      return (
        !item ||
        entry.type !== item[0] ||
        entry.name !== item[1] ||
        normalizedSql(entry.sql) !== normalizedSql(item[2])
      );
    })
  )
    throw new Error("Invalid execution custody schema");
  if ((db.pragma("foreign_key_check") as unknown[]).length !== 0)
    throw new Error("Execution custody foreign key check failed");
  const authority = db
    .prepare(`SELECT a.root_epoch FROM execution_authority a
    JOIN execution_epochs e ON e.root_epoch = a.root_epoch AND e.root_id = a.root_id
      AND e.authority_instance_id = a.authority_instance_id
      AND e.owner_generation = a.owner_generation AND e.writer_generation = a.writer_generation
    WHERE a.id = 1 AND a.root_epoch = (SELECT MAX(root_epoch) FROM execution_epochs)`)
    .get();
  if (!authority) throw new Error("Invalid execution custody authority journal");
  const inconsistent = db
    .prepare(`SELECT 1 FROM execution_operations o
    JOIN execution_claims c ON c.execution_generation_id = o.execution_generation_id
    WHERE o.scope_kind <> c.scope_kind OR o.scope_key <> c.scope_key
      OR (o.kind = 'launch' AND o.request_digest <> c.launch_digest) LIMIT 1`)
    .get();
  if (inconsistent) throw new Error("Inconsistent execution custody records");
  return version;
}

export function createSchema(db: Database.Database): void {
  for (const [, , sql] of schema) db.exec(sql);
  db.pragma(`user_version = ${EXECUTION_CUSTODY_SCHEMA_VERSION}`);
}

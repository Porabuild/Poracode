import type Database from "better-sqlite3";

// V2 adds executor evidence. V1 dispatch epochs remain unknown after migration.
// Authenticated v2 identities and retirement outcomes use existing fields and states.
// V3 preserves authenticated contradictions independently of successful inventory.
// V4 separates resolvable rejected-inventory constraints from permanent contradiction scopes.
// V4 validation checks existing evidence and constraints without changing the stored shape.
// V5 stores reconnect credentials and the pending lease for journaled re-adoption.
// V6 adds WSL wslexec-v2 claim identity beside the Windows job shape and the
// per-distro daemon witness used for host-restart recovery. All additions are
// nullable/append-only so V5 Windows rows stay valid unchanged.
export const EXECUTION_CUSTODY_SCHEMA_VERSION = 6;
export const LEGACY_UNVERIFIED_PREDISPATCH = "legacy-unverified-predispatch-v2";
export const RETIREMENT_OUTCOME = "retirement-proof-v1";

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

const additions = [
  [
    "table",
    "execution_sequence",
    `CREATE TABLE execution_sequence (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    highest_assigned INTEGER NOT NULL CHECK (highest_assigned >= 0)
  ) STRICT`,
  ],
  [
    "index",
    "execution_operations_sequence",
    `CREATE UNIQUE INDEX execution_operations_sequence
    ON execution_operations(operation_seq) WHERE operation_seq IS NOT NULL`,
  ],
  [
    "table",
    "executor_instances",
    `CREATE TABLE executor_instances (
    executor_instance_id TEXT PRIMARY KEY NOT NULL,
    root_id TEXT NOT NULL REFERENCES execution_authority(root_id),
    authority_instance_id TEXT NOT NULL,
    root_epoch INTEGER NOT NULL REFERENCES execution_epochs(root_epoch),
    highest_accepted_epoch INTEGER NOT NULL CHECK (highest_accepted_epoch >= 0),
    executor_store_id TEXT NOT NULL,
    highest_admitted_operation_seq INTEGER NOT NULL CHECK (highest_admitted_operation_seq >= 0),
    pid INTEGER NOT NULL CHECK (pid > 0),
    boot_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT`,
  ],
  [
    "table",
    "executor_instance_events",
    `CREATE TABLE executor_instance_events (
    id INTEGER PRIMARY KEY,
    executor_instance_id TEXT NOT NULL REFERENCES executor_instances(executor_instance_id),
    root_epoch INTEGER NOT NULL REFERENCES execution_epochs(root_epoch),
    authority_instance_id TEXT NOT NULL,
    highest_accepted_epoch INTEGER NOT NULL CHECK (highest_accepted_epoch >= 0),
    executor_store_id TEXT NOT NULL,
    highest_admitted_operation_seq INTEGER NOT NULL CHECK (highest_admitted_operation_seq >= 0),
    created_at INTEGER NOT NULL
  ) STRICT`,
  ],
  [
    "table",
    "executor_inventory",
    `CREATE TABLE executor_inventory (
    id INTEGER PRIMARY KEY,
    executor_instance_id TEXT NOT NULL REFERENCES executor_instances(executor_instance_id),
    root_id TEXT NOT NULL REFERENCES execution_authority(root_id),
    root_epoch INTEGER NOT NULL REFERENCES execution_epochs(root_epoch),
    authority_instance_id TEXT NOT NULL,
    highest_accepted_epoch INTEGER NOT NULL CHECK (highest_accepted_epoch >= 0),
    executor_store_id TEXT NOT NULL,
    highest_admitted_operation_seq INTEGER NOT NULL CHECK (highest_admitted_operation_seq >= 0),
    evidence TEXT NOT NULL,
    created_at INTEGER NOT NULL
  ) STRICT`,
  ],
  [
    "table",
    "executor_quarantined_scopes",
    `CREATE TABLE executor_quarantined_scopes (
    scope_key TEXT NOT NULL,
    execution_generation_id TEXT NOT NULL,
    inventory_id INTEGER NOT NULL REFERENCES executor_inventory(id),
    created_at INTEGER NOT NULL,
    PRIMARY KEY (scope_key, execution_generation_id)
  ) STRICT`,
  ],
] as const;

const schemaV2 = [
  ...schema.map(([type, name, sql]) => {
    if (name === "execution_claims")
      return [
        type,
        name,
        sql.replace(
          /\n  \) STRICT$/u,
          ", root_epoch INTEGER REFERENCES execution_epochs(root_epoch), job_name TEXT\n  ) STRICT",
        ),
      ] as const;
    if (name === "execution_operations")
      return [
        type,
        name,
        sql.replace(
          /\n  \) STRICT$/u,
          ", root_epoch INTEGER REFERENCES execution_epochs(root_epoch), operation_seq INTEGER CHECK (operation_seq > 0)\n  ) STRICT",
        ),
      ] as const;
    return [type, name, sql] as const;
  }),
  ...additions,
];

const contradictionAdditions = [
  [
    "table",
    "executor_contradictions",
    `CREATE TABLE executor_contradictions (
    id INTEGER PRIMARY KEY,
    executor_instance_id TEXT NOT NULL REFERENCES executor_instances(executor_instance_id),
    root_epoch INTEGER NOT NULL REFERENCES execution_epochs(root_epoch),
    global INTEGER NOT NULL CHECK (global IN (0, 1)),
    reason TEXT NOT NULL,
    evidence TEXT NOT NULL,
    created_at INTEGER NOT NULL
  ) STRICT`,
  ],
  [
    "table",
    "executor_contradiction_scopes",
    `CREATE TABLE executor_contradiction_scopes (
    contradiction_id INTEGER NOT NULL REFERENCES executor_contradictions(id),
    scope_key TEXT NOT NULL,
    execution_generation_id TEXT NOT NULL,
    PRIMARY KEY (contradiction_id, scope_key, execution_generation_id)
  ) STRICT`,
  ],
] as const;

const schemaV3 = [...schemaV2, ...contradictionAdditions];

const rejectedConstraintAdditions = [
  [
    "table",
    "executor_rejected_constraints",
    `CREATE TABLE executor_rejected_constraints (
    contradiction_id INTEGER NOT NULL REFERENCES executor_contradictions(id),
    scope_key TEXT NOT NULL,
    execution_generation_id TEXT NOT NULL,
    PRIMARY KEY (contradiction_id, scope_key, execution_generation_id)
  ) STRICT`,
  ],
] as const;

const schemaV4 = [...schemaV3, ...rejectedConstraintAdditions];

const provisioningAdditions = [
  [
    "table",
    "executor_provisions",
    `CREATE TABLE executor_provisions (
    executor_instance_id TEXT PRIMARY KEY NOT NULL,
    root_id TEXT NOT NULL REFERENCES execution_authority(root_id),
    pipe_endpoint TEXT NOT NULL,
    control_key TEXT NOT NULL CHECK (length(control_key) = 64 AND control_key NOT GLOB '*[^0-9a-f]*'),
    highest_minted_controller_incarnation INTEGER NOT NULL DEFAULT 0 CHECK (highest_minted_controller_incarnation >= 0)
  ) STRICT`,
  ],
] as const;

const schemaV5 = [
  ...schemaV4.map(([type, name, sql]) => {
    if (name === "executor_instances")
      return [
        type,
        name,
        sql.replace(
          /\n  \) STRICT$/u,
          ", pipe_endpoint TEXT, control_key TEXT CHECK (control_key IS NULL OR (length(control_key) = 64 AND control_key NOT GLOB '*[^0-9a-f]*')), highest_minted_controller_incarnation INTEGER NOT NULL DEFAULT 0 CHECK (highest_minted_controller_incarnation >= 0), process_creation_time TEXT\n  ) STRICT",
        ),
      ] as const;
    if (name === "execution_operations")
      return [
        type,
        name,
        sql.replace(
          /\n  \) STRICT$/u,
          ", lease_id TEXT, controller_incarnation INTEGER CHECK (controller_incarnation IS NULL OR controller_incarnation > 0)\n  ) STRICT",
        ),
      ] as const;
    return [type, name, sql] as const;
  }),
  ...provisioningAdditions,
];

const wslRecoveryAdditions = [
  [
    "table",
    "wsl_recovery_distros",
    `CREATE TABLE wsl_recovery_distros (
    root_id TEXT NOT NULL REFERENCES execution_authority(root_id),
    distro TEXT NOT NULL,
    daemon_instance_id TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (root_id, distro)
  ) STRICT`,
  ],
] as const;

// V6 is additive: existing Windows claims keep executor_kind NULL until a
// dispatch proves otherwise, and every WSL evidence column is nullable.
const schemaV6 = [
  ...schemaV5.map(([type, name, sql]) => {
    if (name === "execution_claims")
      return [
        type,
        name,
        sql.replace(
          /\n  \) STRICT$/u,
          ", executor_kind TEXT CHECK (executor_kind IS NULL OR executor_kind IN ('windows-execd','wslexec-v2')), wsl_distro TEXT, wsl_pid INTEGER, wsl_process_start TEXT, wsl_daemon_instance_id TEXT\n  ) STRICT",
        ),
      ] as const;
    return [type, name, sql] as const;
  }),
  ...wslRecoveryAdditions,
];

function normalizedSql(sql: string): string {
  return sql
    .trim()
    .replace(/;$/u, "")
    .replace(/\s+/gu, " ")
    .replace(/\s*([(),])\s*/gu, "$1");
}

type RejectedInventoryItem = {
  executionGenerationId: string;
  scopeKey: string;
  state: string;
  pid: number | null;
  creationTicks: string | null;
};

function validUuid(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(value)
  );
}

function validScope(value: unknown): value is string {
  return (
    typeof value === "string" && value.length > 0 && value.length <= 200 && !value.includes("\0")
  );
}

function validateContradictionEvidence(db: Database.Database, version: number): void {
  const contradictions = db
    .prepare(`SELECT c.id, c.global, c.reason, c.evidence, c.root_epoch AS rootEpoch,
    e.root_id AS rootId, e.authority_instance_id AS authorityInstanceId,
    i.root_id AS executorRootId, i.executor_store_id AS executorStoreId
    FROM executor_contradictions c JOIN execution_epochs e ON e.root_epoch = c.root_epoch
    JOIN executor_instances i ON i.executor_instance_id = c.executor_instance_id`)
    .all() as {
    id: number;
    global: number;
    reason: string;
    evidence: string;
    rootEpoch: number;
    rootId: string;
    authorityInstanceId: string;
    executorRootId: string;
    executorStoreId: string;
  }[];
  const inventories = new Map<number, { global: number; items: RejectedInventoryItem[] }>();
  const invalid: () => never = () => {
    throw new Error("Invalid execution custody contradiction evidence");
  };
  for (const row of contradictions) {
    let value: unknown;
    try {
      value = JSON.parse(row.evidence);
    } catch {
      invalid();
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) invalid();
    const evidence = value as Record<string, unknown>;
    if (!Object.hasOwn(evidence, "items")) {
      if (
        (row.reason.startsWith("Executor inventory ") &&
          row.reason !== "Executor inventory identity differs") ||
        (evidence.phase !== "service-ready" &&
          [
            "Executor high-water rolled back",
            "Executor store witness is missing or rolled back",
          ].includes(row.reason))
      )
        invalid();
      continue;
    }
    if (
      evidence.rootId !== row.rootId ||
      row.executorRootId !== row.rootId ||
      evidence.rootEpoch !== row.rootEpoch ||
      evidence.authorityInstanceId !== row.authorityInstanceId ||
      evidence.executorStoreId !== row.executorStoreId ||
      !validUuid(evidence.executorStoreId) ||
      typeof evidence.highestAcceptedEpoch !== "number" ||
      !Number.isSafeInteger(evidence.highestAcceptedEpoch) ||
      evidence.highestAcceptedEpoch < 0 ||
      evidence.highestAcceptedEpoch > row.rootEpoch ||
      typeof evidence.highestAdmittedOperationSeq !== "number" ||
      !Number.isSafeInteger(evidence.highestAdmittedOperationSeq) ||
      evidence.highestAdmittedOperationSeq < 0 ||
      !Array.isArray(evidence.items) ||
      evidence.items.length > 4096
    )
      invalid();
    const witness = evidence.highestAdmittedOperationSeq as number;
    const items: RejectedInventoryItem[] = [];
    for (const raw of evidence.items as unknown[]) {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) invalid();
      const item = raw as Record<string, unknown>;
      if (
        !validUuid(item.executionGenerationId) ||
        !validUuid(item.operationId) ||
        !validUuid(item.leaseId) ||
        typeof item.operationSeq !== "number" ||
        !Number.isSafeInteger(item.operationSeq) ||
        item.operationSeq <= 0 ||
        item.operationSeq > witness ||
        !validScope(item.scopeKey) ||
        typeof item.state !== "string" ||
        ![
          "starting",
          "running",
          "orphaned",
          "exited",
          "retiring",
          "retired",
          "unresolved",
          "not-admitted",
        ].includes(item.state) ||
        (item.pid !== null &&
          (typeof item.pid !== "number" ||
            !Number.isSafeInteger(item.pid) ||
            item.pid <= 0 ||
            item.pid > 0xffff_ffff)) ||
        (item.creationTicks !== null &&
          (typeof item.creationTicks !== "string" ||
            !/^[1-9][0-9]{0,19}$/u.test(item.creationTicks))) ||
        (item.jobName !== null &&
          (typeof item.jobName !== "string" ||
            item.jobName.length === 0 ||
            item.jobName.length > 512 ||
            item.jobName.includes("\0"))) ||
        (item.remainingLeaseMs !== undefined &&
          item.remainingLeaseMs !== null &&
          (typeof item.remainingLeaseMs !== "number" ||
            !Number.isSafeInteger(item.remainingLeaseMs) ||
            item.remainingLeaseMs < 0)) ||
        (item.state === "orphaned" &&
          (version < 5 ||
            item.pid === null ||
            item.creationTicks === null ||
            item.remainingLeaseMs == null))
      )
        invalid();
      if (item.proof !== null) {
        if (typeof item.proof !== "object" || item.proof === null || Array.isArray(item.proof))
          invalid();
        const proof = item.proof as Record<string, unknown>;
        if (
          ["executorConfirmed", "kernelEmpty", "resourcesJoined", "launchEffectsFenced"].some(
            (key) => typeof proof[key] !== "boolean",
          )
        )
          invalid();
      }
      items.push(item as RejectedInventoryItem);
    }
    inventories.set(row.id, { global: row.global, items });
  }
  if (version < 4) return;
  const constraints = db
    .prepare(
      "SELECT contradiction_id AS contradictionId, scope_key AS scopeKey, execution_generation_id AS generation FROM executor_rejected_constraints",
    )
    .all() as {
    contradictionId: number;
    scopeKey: string;
    generation: string;
  }[];
  const claimsForScope =
    db.prepare(`SELECT c.execution_generation_id AS generation, c.os_pid AS pid,
    c.os_creation_time AS creationTicks FROM execution_claims c JOIN execution_operations o
    ON o.execution_generation_id = c.execution_generation_id AND o.kind = 'launch'
    WHERE c.scope_key = ?`);
  for (const constraint of constraints) {
    if (!validUuid(constraint.generation) || !validScope(constraint.scopeKey)) invalid();
    const source = inventories.get(constraint.contradictionId);
    if (!source || source.global !== 0) invalid();
    const claims = claimsForScope.all(constraint.scopeKey) as {
      generation: string;
      pid: number | null;
      creationTicks: string | null;
    }[];
    const related = source.items.some(
      (item) =>
        item.executionGenerationId === constraint.generation &&
        item.state !== "not-admitted" &&
        (item.scopeKey === constraint.scopeKey ||
          claims.some(
            (claim) =>
              validUuid(claim.generation) &&
              item.pid !== null &&
              claim.pid === item.pid &&
              (claim.creationTicks === null || /^[1-9][0-9]{0,19}$/u.test(claim.creationTicks)) &&
              (item.creationTicks === null ||
                claim.creationTicks === null ||
                item.creationTicks === claim.creationTicks),
          )),
    );
    if (!related) invalid();
  }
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
  const expected = [
    ...(version === 1
      ? schema
      : version === 2
        ? schemaV2
        : version === 3
          ? schemaV3
          : version === 4
            ? schemaV4
            : version === 5
              ? schemaV5
              : schemaV6),
  ].sort(([at, an], [bt, bn]) => (at === bt ? an.localeCompare(bn) : at.localeCompare(bt)));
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
  if (version >= 2) {
    const invalidEpoch = db
      .prepare(`SELECT 1 FROM execution_claims c
      JOIN execution_operations o ON o.execution_generation_id = c.execution_generation_id
      WHERE o.kind = 'launch' AND o.root_epoch IS NOT c.root_epoch LIMIT 1`)
      .get();
    if (invalidEpoch) throw new Error("Inconsistent execution custody dispatch epoch");
    const sequence = db
      .prepare(`SELECT 1 FROM execution_sequence WHERE id = 1
      AND highest_assigned >= COALESCE((SELECT MAX(operation_seq) FROM execution_operations), 0)`)
      .get();
    if (!sequence) throw new Error("Invalid execution custody operation sequence");
  }
  if (version >= 3) validateContradictionEvidence(db, version);
  return version;
}

export function createSchema(db: Database.Database): void {
  for (const [, , sql] of schema) db.exec(sql);
  migrateV1Schema(db);
  migrateV2Schema(db);
  migrateV3Schema(db);
  migrateV4Schema(db);
  migrateV5Schema(db);
}

export function migrateV1Schema(db: Database.Database): void {
  // V1 completed retirements were written only after a confirmed retirement
  // proof. Preserve that provenance only while migrating the actual V1 schema.
  db.prepare(`UPDATE execution_operations SET outcome = ? WHERE kind = 'retire'
    AND state = 'completed' AND outcome IS NULL AND execution_generation_id IN
      (SELECT execution_generation_id FROM execution_claims
       WHERE state = 'retired' AND desired_state = 'retire' AND executor_instance_id IS NULL)`).run(
    RETIREMENT_OUTCOME,
  );
  db.exec(
    "ALTER TABLE execution_claims ADD COLUMN root_epoch INTEGER REFERENCES execution_epochs(root_epoch)",
  );
  db.exec("ALTER TABLE execution_claims ADD COLUMN job_name TEXT");
  db.exec(
    "ALTER TABLE execution_operations ADD COLUMN root_epoch INTEGER REFERENCES execution_epochs(root_epoch)",
  );
  db.exec(
    "ALTER TABLE execution_operations ADD COLUMN operation_seq INTEGER CHECK (operation_seq > 0)",
  );
  for (const [, , sql] of additions) db.exec(sql);
  db.exec("INSERT INTO execution_sequence VALUES (1, 0)");
  db.pragma("user_version = 2");
}

export function migrateV2Schema(db: Database.Database): void {
  for (const [, , sql] of contradictionAdditions) db.exec(sql);
  db.prepare(`UPDATE execution_operations SET outcome = ? WHERE kind = 'launch' AND state = 'rejected'
    AND operation_seq IS NULL AND execution_generation_id IN
      (SELECT execution_generation_id FROM execution_claims WHERE executor_instance_id IS NULL)
    AND EXISTS (SELECT 1 FROM executor_instances)`).run(LEGACY_UNVERIFIED_PREDISPATCH);
  db.pragma("user_version = 3");
}

export function migrateV3Schema(db: Database.Database): void {
  for (const [, , sql] of rejectedConstraintAdditions) db.exec(sql);
  db.pragma("user_version = 4");
}

export function migrateV4Schema(db: Database.Database): void {
  db.exec("ALTER TABLE executor_instances ADD COLUMN pipe_endpoint TEXT");
  db.exec(
    "ALTER TABLE executor_instances ADD COLUMN control_key TEXT CHECK (control_key IS NULL OR (length(control_key) = 64 AND control_key NOT GLOB '*[^0-9a-f]*'))",
  );
  db.exec(
    "ALTER TABLE executor_instances ADD COLUMN highest_minted_controller_incarnation INTEGER NOT NULL DEFAULT 0 CHECK (highest_minted_controller_incarnation >= 0)",
  );
  db.exec("ALTER TABLE executor_instances ADD COLUMN process_creation_time TEXT");
  db.exec("ALTER TABLE execution_operations ADD COLUMN lease_id TEXT");
  db.exec(
    "ALTER TABLE execution_operations ADD COLUMN controller_incarnation INTEGER CHECK (controller_incarnation IS NULL OR controller_incarnation > 0)",
  );
  db.exec(`UPDATE execution_operations SET lease_id = (SELECT lease_id FROM execution_claims c
    WHERE c.execution_generation_id = execution_operations.execution_generation_id) WHERE kind = 'launch'`);
  for (const [, , sql] of provisioningAdditions) db.exec(sql);
  db.pragma("user_version = 5");
}

export function migrateV5Schema(db: Database.Database): void {
  // V5 -> V6: WSL claim identity sits beside the Windows job shape. Existing
  // authenticated Windows claims are labeled from their executor evidence;
  // every other V5 claim remains unclassified until the host's recovery pass
  // resolves its thread location (never guessed here).
  db.exec(
    "ALTER TABLE execution_claims ADD COLUMN executor_kind TEXT CHECK (executor_kind IS NULL OR executor_kind IN ('windows-execd','wslexec-v2'))",
  );
  db.exec("ALTER TABLE execution_claims ADD COLUMN wsl_distro TEXT");
  db.exec("ALTER TABLE execution_claims ADD COLUMN wsl_pid INTEGER");
  db.exec("ALTER TABLE execution_claims ADD COLUMN wsl_process_start TEXT");
  db.exec("ALTER TABLE execution_claims ADD COLUMN wsl_daemon_instance_id TEXT");
  for (const [, , sql] of wslRecoveryAdditions) db.exec(sql);
  db.prepare(
    "UPDATE execution_claims SET executor_kind = 'windows-execd' WHERE executor_instance_id IS NOT NULL",
  ).run();
  db.pragma(`user_version = ${EXECUTION_CUSTODY_SCHEMA_VERSION}`);
}

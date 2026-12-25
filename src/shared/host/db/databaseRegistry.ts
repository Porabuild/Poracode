import { createHash } from "node:crypto";

/**
 * D4 rollback classification for one migration. `rollback-compatible` means the
 * previous release's code can still serve the migrated database (additive
 * tables/columns, index-only changes). `forward-only` means the migration
 * rewrites persisted meaning that older code cannot interpret, so swapping the
 * code symlink back is not a data rollback: the upgrader must capture a
 * consistent backup before the forward migration runs and must not silently
 * restore it over any accepted newer writes.
 *
 * Classification is metadata only; it never changes migration behavior.
 */
export type DatabaseMigrationRollbackClass = "rollback-compatible" | "forward-only";

export interface DatabaseMigrationMetadata {
  readonly version: number;
  readonly name: string;
  /** Defaults to `rollback-compatible`; see {@link DatabaseMigrationRollbackClass}. */
  readonly rollback?: DatabaseMigrationRollbackClass;
}

/**
 * Append-only database history. Never reuse or reorder a version: add the next
 * integer at the end, even when repairing a migration that shipped previously.
 */
export const DATABASE_REGISTRY = [
  { version: 2, name: "threads.done" },
  { version: 3, name: "threads.group_id" },
  { version: 4, name: "threads.group_name" },
  { version: 5, name: "projects.search_settings" },
  { version: 6, name: "threads.starred" },
  { version: 7, name: "normalize model context suffixes" },
  { version: 8, name: "thread presentation" },
  { version: 9, name: "thread runtime items" },
  { version: 10, name: "thread runtime parent item" },
  { version: 11, name: "thread turn timestamps" },
  { version: 12, name: "thread completed turns" },
  { version: 13, name: "projects.disabled" },
  { version: 14, name: "threads.done_at" },
  { version: 15, name: "thread context usage" },
  { version: 16, name: "project notes" },
  { version: 19, name: "usage events" },
  { version: 20, name: "thread status source" },
  { version: 21, name: "scheduled tasks" },
  { version: 22, name: "scheduled task runs" },
  { version: 23, name: "scheduled task project" },
  { version: 24, name: "project MCP servers" },
  { version: 25, name: "remote command receipts" },
  { version: 26, name: "thread parent" },
  { version: 27, name: "token usage ledger" },
  { version: 28, name: "pull request watches" },
  { version: 29, name: "project workspace" },
  { version: 30, name: "repair empty thread models" },
  { version: 31, name: "project worktree location" },
  { version: 32, name: "pr watch blocked reason" },
  { version: 33, name: "project GitHub account" },
  { version: 34, name: "projects.icon" },
  { version: 35, name: "threads.archived_at" },
  { version: 36, name: "runtime item stream chunks" },
  { version: 37, name: "threads.workspace_id" },
  { version: 38, name: "runtime item parent index" },
  { version: 39, name: "adopt Antigravity ACP provider" },
  { version: 40, name: "normalize Antigravity ACP model variants" },
  { version: 41, name: "repair Antigravity persisted model variants" },
  { version: 42, name: "main-created thread ownership" },
  { version: 43, name: "terminal scrollback" },
  { version: 44, name: "repair divergent schema 32 and 33" },
  { version: 45, name: "checkpoint revert operations journal" },
  { version: 46, name: "checkpoint revert provider anchor" },
  {
    version: 47,
    name: "remote command receipt principal and request digest",
    rollback: "forward-only",
  },
  { version: 48, name: "runtime durable canonical-gap evidence", rollback: "forward-only" },
  { version: 49, name: "runtime history notice acknowledgement", rollback: "forward-only" },
  {
    version: 50,
    name: "deduplicate project locations and repair divergent schema 42",
    rollback: "forward-only",
  },
  { version: 51, name: "fence unconfirmed relative checkpoint rollback", rollback: "forward-only" },
  { version: 52, name: "bounded terminal scrollback chunks", rollback: "forward-only" },
  { version: 53, name: "runtime growing head blocks", rollback: "forward-only" },
  { version: 54, name: "runtime payload origin custody", rollback: "forward-only" },
  { version: 55, name: "thread workspace grant custody", rollback: "forward-only" },
  { version: 56, name: "thread workspace owner fencing", rollback: "forward-only" },
  { version: 57, name: "model selection intent writer boundary", rollback: "forward-only" },
  { version: 58, name: "runtime latest goal index", rollback: "rollback-compatible" },
  { version: 59, name: "schedule automation policies and run inbox", rollback: "forward-only" },
  { version: 60, name: "remove unconfirmed runtime history notices", rollback: "forward-only" },
  {
    version: 61,
    name: "settle reasoning in completed runtime turns",
    rollback: "rollback-compatible",
  },
  { version: 62, name: "retain token categories and cost provenance", rollback: "forward-only" },
  { version: 63, name: "index saved conversation text", rollback: "forward-only" },
  {
    version: 64,
    name: "retain independent conversation fork lineage",
    rollback: "rollback-compatible",
  },
  { version: 65, name: "pin review watch source identity", rollback: "forward-only" },
  { version: 66, name: "index manual catalog ordering", rollback: "rollback-compatible" },
  {
    version: 67,
    name: "record per-thread token usage by crew member",
    rollback: "rollback-compatible",
  },
  { version: 68, name: "count streamed per-call usage growth", rollback: "rollback-compatible" },
  { version: 69, name: "project branch pins", rollback: "rollback-compatible" },
  {
    version: 70,
    name: "remember turns cut off before they finished",
    rollback: "rollback-compatible",
  },
  { version: 71, name: "project plugin overrides", rollback: "rollback-compatible" },
  { version: 72, name: "externalize inline runtime images", rollback: "forward-only" },
  { version: 73, name: "durable thread history cache revisions", rollback: "rollback-compatible" },
  { version: 74, name: "retain thread failure explanations", rollback: "rollback-compatible" },
  {
    version: 75,
    name: "clear Antigravity prompt-consumption context snapshots",
    rollback: "rollback-compatible",
  },
  { version: 76, name: "poracode memory", rollback: "rollback-compatible" },
  { version: 77, name: "memory cross-env sync", rollback: "rollback-compatible" },
  { version: 78, name: "guarded project notes", rollback: "forward-only" },
  { version: 79, name: "adopt OpenCode provider", rollback: "forward-only" },
  { version: 80, name: "terminal scrollback column history", rollback: "rollback-compatible" },
  { version: 81, name: "unify Grok Build runtime selections", rollback: "forward-only" },
  { version: 82, name: "cross-host thread read grants", rollback: "rollback-compatible" },
  { version: 83, name: "terminal generation boundaries", rollback: "rollback-compatible" },
  { version: 84, name: "terminal stream write-back ledger", rollback: "rollback-compatible" },
  { version: 85, name: "thread pull request links", rollback: "rollback-compatible" },
  { version: 86, name: "multi-repository projects", rollback: "rollback-compatible" },
] as const satisfies readonly DatabaseMigrationMetadata[];

// Worktree link reconciliation refreshes existing path/branch columns from Git;
// old rows remain valid and are repaired on observation, without a schema bump.
export const LATEST_SCHEMA_VERSION = DATABASE_REGISTRY[DATABASE_REGISTRY.length - 1]!.version;

/**
 * Phase-5 rehearsal registry digest, format 1.
 *
 * The canonical text is a compatibility boundary. Any future writer (Rust or
 * otherwise) must reproduce these exact bytes before it may serve writes:
 *
 * ```
 * poracode-database-registry/v1
 * formatVersion\t1
 * baseDdlSha256\t<64 lowercase hex>
 * latestSchemaVersion\t<integer>
 * migrations\t<count>
 * migration\t<version>\t<name>\t<rollback>
 * ...
 * ```
 *
 * The migration lines are in registry order, `rollback` is the resolved class
 * (`rollback-compatible` when a pre-floor migration omits it), and the text
 * ends with one LF. The digest is the lowercase SHA-256 of the UTF-8 bytes.
 *
 * `BASE_SCHEMA_DDL_SHA256` is the SHA-256 of `BASE_SCHEMA_DDL` in
 * `baseSchema.ts` after CRLF normalization and outer whitespace trimming.
 * `migrations.test.ts` hashes `BASE_SCHEMA_DDL` directly and verifies this
 * constant, so a base-DDL edit cannot silently leave the digest stale.
 */
export const DATABASE_REGISTRY_DIGEST_FORMAT_VERSION = 1 as const;
export const DATABASE_REGISTRY_DIGEST_MAGIC = "poracode-database-registry/v1";
export const BASE_SCHEMA_DDL_SHA256 =
  "978587803f0d615678ed5448c72585e7f74fa9d13e9f49f76e8ec1100fee0ffe";

export interface DatabaseRegistryDigestEntry {
  readonly version: number;
  readonly name: string;
  readonly rollback: DatabaseMigrationRollbackClass;
}

/**
 * Canonical digest input. Names are registry identifiers, so a tab/newline in
 * one cannot be represented unambiguously in the line format; refuse instead
 * of producing a digest another implementation would parse differently.
 */
export function databaseRegistryDigestText(
  migrations: readonly DatabaseMigrationMetadata[] = DATABASE_REGISTRY,
): string {
  assertMigrationRollbackClassifications(migrations);
  if (migrations.length === 0) throw new Error("Cannot digest an empty migration registry.");
  const lines = [
    DATABASE_REGISTRY_DIGEST_MAGIC,
    `formatVersion\t${DATABASE_REGISTRY_DIGEST_FORMAT_VERSION}`,
    `baseDdlSha256\t${BASE_SCHEMA_DDL_SHA256}`,
    `latestSchemaVersion\t${migrations[migrations.length - 1]!.version}`,
    `migrations\t${migrations.length}`,
  ];
  for (const migration of migrations) {
    if (!migration.name || /[\t\r\n]/u.test(migration.name)) {
      throw new Error(
        `Migration ${migration.version} has a name that cannot be represented in the registry digest.`,
      );
    }
    lines.push(
      `migration\t${migration.version}\t${migration.name}\t${
        migration.rollback ?? "rollback-compatible"
      }`,
    );
  }
  return `${lines.join("\n")}\n`;
}

export function computeDatabaseRegistryDigest(
  migrations: readonly DatabaseMigrationMetadata[] = DATABASE_REGISTRY,
): string {
  return createHash("sha256").update(databaseRegistryDigestText(migrations), "utf8").digest("hex");
}

export interface MigrationRollbackPolicyEntry {
  readonly version: number;
  readonly name: string;
  readonly rollback: DatabaseMigrationRollbackClass;
}

/**
 * Every migration at or above this version must declare its rollback class
 * explicitly. Versions 2–47 were reviewed when the classification landed
 * (47 is `forward-only`; the earlier migrations are additive and keep the
 * default). A new migration added without `rollback` would silently widen
 * automatic code rollback, so the runtime registry validation and the doctor
 * policy export refuse it instead of defaulting.
 */
export const MIGRATION_ROLLBACK_CLASSIFICATION_REQUIRED_FROM = 48;

export function assertMigrationRollbackClassifications(
  migrations: readonly DatabaseMigrationMetadata[] = DATABASE_REGISTRY,
): void {
  for (const migration of migrations) {
    if (
      migration.version >= MIGRATION_ROLLBACK_CLASSIFICATION_REQUIRED_FROM &&
      migration.rollback === undefined
    ) {
      throw new Error(
        `Migration ${migration.version} ("${migration.name}") does not declare its data ` +
          `compatibility: add rollback: "rollback-compatible" or "forward-only" ` +
          `(explicit classification is required from schema ` +
          `${MIGRATION_ROLLBACK_CLASSIFICATION_REQUIRED_FROM}).`,
      );
    }
  }
}

/**
 * D4: the rollback classification of every migration, in version order. This
 * is reported by `doctor --json` so an upgrader can classify the pending path
 * of the candidate it is about to install without importing the candidate's
 * code. Migrations below the review floor default to `rollback-compatible`;
 * marking one `forward-only` is a deliberate review decision recorded beside
 * it, and an unclassified migration at or above the floor is refused.
 */
export function describeMigrationRollbackPolicy(
  migrations: readonly DatabaseMigrationMetadata[] = DATABASE_REGISTRY,
): readonly MigrationRollbackPolicyEntry[] {
  assertMigrationRollbackClassifications(migrations);
  return migrations.map(({ version, name, rollback }) => ({
    version,
    name,
    rollback: rollback ?? "rollback-compatible",
  }));
}

export function validateMigrationRegistry(
  migrations: readonly DatabaseMigrationMetadata[] = DATABASE_REGISTRY,
): void {
  assertMigrationRollbackClassifications(migrations);
  let previousVersion = 0;
  const names = new Set<string>();
  for (const migration of migrations) {
    if (!Number.isInteger(migration.version) || migration.version <= previousVersion) {
      throw new Error(
        `Database migrations must have unique, strictly increasing integer versions; ` +
          `"${migration.name}" uses ${migration.version} after ${previousVersion}.`,
      );
    }
    if (names.has(migration.name)) {
      throw new Error(`Database migration name is duplicated: "${migration.name}".`);
    }
    names.add(migration.name);
    previousVersion = migration.version;
  }
}

export function assertSupportedDatabaseSchemaVersion(storedVersion: number): void {
  if (!Number.isInteger(storedVersion) || storedVersion < 0) {
    throw new Error(`Invalid database schema version: ${storedVersion}.`);
  }
  if (storedVersion > LATEST_SCHEMA_VERSION) {
    throw new Error(
      `Database schema ${storedVersion} is newer than supported schema ${LATEST_SCHEMA_VERSION}.`,
    );
  }
}

import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { BASE_SCHEMA_DDL } from "./baseSchema";
import {
  assertMigrationRollbackClassifications,
  BASE_SCHEMA_DDL_SHA256,
  computeDatabaseRegistryDigest,
  DATABASE_MIGRATIONS,
  DATABASE_REGISTRY,
  DATABASE_REGISTRY_DIGEST_FORMAT_VERSION,
  databaseRegistryDigestText,
  describeMigrationRollbackPolicy,
  LATEST_SCHEMA_VERSION,
  MIGRATION_ROLLBACK_CLASSIFICATION_REQUIRED_FROM,
  validateMigrationRegistry,
} from "./migrations";

describe("database migration registry", () => {
  it("matches all offline migration implementations to the shipped registry in order", () => {
    expect(
      DATABASE_MIGRATIONS.map(({ migrate, ...metadata }) => {
        expect(migrate).toBeTypeOf("function");
        return metadata;
      }),
    ).toEqual(DATABASE_REGISTRY);
  });

  it("keeps the published migration history append-only", () => {
    expect(DATABASE_MIGRATIONS.map(({ version, name }) => [version, name])).toEqual([
      [2, "threads.done"],
      [3, "threads.group_id"],
      [4, "threads.group_name"],
      [5, "projects.search_settings"],
      [6, "threads.starred"],
      [7, "normalize model context suffixes"],
      [8, "thread presentation"],
      [9, "thread runtime items"],
      [10, "thread runtime parent item"],
      [11, "thread turn timestamps"],
      [12, "thread completed turns"],
      [13, "projects.disabled"],
      [14, "threads.done_at"],
      [15, "thread context usage"],
      [16, "project notes"],
      [19, "usage events"],
      [20, "thread status source"],
      [21, "scheduled tasks"],
      [22, "scheduled task runs"],
      [23, "scheduled task project"],
      [24, "project MCP servers"],
      [25, "remote command receipts"],
      [26, "thread parent"],
      [27, "token usage ledger"],
      [28, "pull request watches"],
      [29, "project workspace"],
      [30, "repair empty thread models"],
      [31, "project worktree location"],
      [32, "pr watch blocked reason"],
      [33, "project GitHub account"],
      [34, "projects.icon"],
      [35, "threads.archived_at"],
      [36, "runtime item stream chunks"],
      [37, "threads.workspace_id"],
      [38, "runtime item parent index"],
      [39, "adopt Antigravity ACP provider"],
      [40, "normalize Antigravity ACP model variants"],
      [41, "repair Antigravity persisted model variants"],
      [42, "main-created thread ownership"],
      [43, "terminal scrollback"],
      [44, "repair divergent schema 32 and 33"],
      [45, "checkpoint revert operations journal"],
      [46, "checkpoint revert provider anchor"],
      [47, "remote command receipt principal and request digest"],
      [48, "runtime durable canonical-gap evidence"],
      [49, "runtime history notice acknowledgement"],
      [50, "deduplicate project locations and repair divergent schema 42"],
      [51, "fence unconfirmed relative checkpoint rollback"],
      [52, "bounded terminal scrollback chunks"],
      [53, "runtime growing head blocks"],
      [54, "runtime payload origin custody"],
      [55, "thread workspace grant custody"],
      [56, "thread workspace owner fencing"],
      [57, "model selection intent writer boundary"],
      [58, "runtime latest goal index"],
      [59, "schedule automation policies and run inbox"],
      [60, "remove unconfirmed runtime history notices"],
      [61, "settle reasoning in completed runtime turns"],
      [62, "retain token categories and cost provenance"],
      [63, "index saved conversation text"],
      [64, "retain independent conversation fork lineage"],
      [65, "pin review watch source identity"],
      [66, "index manual catalog ordering"],
      [67, "record per-thread token usage by crew member"],
      [68, "count streamed per-call usage growth"],
      [69, "project branch pins"],
      [70, "remember turns cut off before they finished"],
      [71, "project plugin overrides"],
      [72, "externalize inline runtime images"],
      [73, "durable thread history cache revisions"],
      [74, "retain thread failure explanations"],
      [75, "clear Antigravity prompt-consumption context snapshots"],
      [76, "poracode memory"],
      [77, "memory cross-env sync"],
      [78, "guarded project notes"],
      [79, "adopt OpenCode provider"],
      [80, "terminal scrollback column history"],
      [81, "unify Grok Build runtime selections"],
      [82, "cross-host thread read grants"],
      [83, "terminal generation boundaries"],
      [84, "terminal stream write-back ledger"],
    ]);
    expect(LATEST_SCHEMA_VERSION).toBe(84);
    expect(() => validateMigrationRegistry()).not.toThrow();
  });

  it("rejects duplicate, reordered, or non-integer versions", () => {
    expect(() =>
      validateMigrationRegistry([
        { version: 2, name: "first" },
        { version: 2, name: "duplicate" },
      ]),
    ).toThrow(/strictly increasing/i);
    expect(() =>
      validateMigrationRegistry([
        { version: 3, name: "first" },
        { version: 2, name: "reordered" },
      ]),
    ).toThrow(/strictly increasing/i);
    expect(() => validateMigrationRegistry([{ version: 1.5, name: "fractional" }])).toThrow(
      /integer/i,
    );
  });

  it("rejects duplicate migration names", () => {
    expect(() =>
      validateMigrationRegistry([
        { version: 2, name: "same operation" },
        { version: 3, name: "same operation" },
      ]),
    ).toThrow(/name is duplicated/i);
  });

  it("requires an explicit rollback classification from the reviewed floor (F10)", () => {
    // The floor is the first migration added after the D4 review (schema 47).
    // It never needs to advance: every migration at or above it must declare
    // its data compatibility, so a new unclassified migration fails closed
    // instead of silently defaulting to rollback-compatible.
    expect(MIGRATION_ROLLBACK_CLASSIFICATION_REQUIRED_FROM).toBe(48);
    expect(describeMigrationRollbackPolicy().at(-1)).toEqual({
      version: 84,
      name: "terminal stream write-back ledger",
      rollback: "rollback-compatible",
    });
    expect(describeMigrationRollbackPolicy().at(-2)).toEqual({
      version: 83,
      name: "terminal generation boundaries",
      rollback: "rollback-compatible",
    });
    expect(describeMigrationRollbackPolicy().at(-3)).toEqual({
      version: 82,
      name: "cross-host thread read grants",
      rollback: "rollback-compatible",
    });
    expect(describeMigrationRollbackPolicy().at(-4)).toEqual({
      version: 81,
      name: "unify Grok Build runtime selections",
      rollback: "forward-only",
    });
    // Migrations below the floor keep their reviewed defaults.
    expect(() =>
      assertMigrationRollbackClassifications([{ version: 47, name: "reviewed default" }]),
    ).not.toThrow();
    expect(() =>
      assertMigrationRollbackClassifications([{ version: 48, name: "unclassified" }]),
    ).toThrow(/does not declare/u);
    expect(() => validateMigrationRegistry([{ version: 48, name: "unclassified" }])).toThrow(
      /does not declare/u,
    );
    expect(() =>
      assertMigrationRollbackClassifications([
        { version: 48, name: "classified", rollback: "forward-only" },
      ]),
    ).not.toThrow();
  });

  it("pins the phase-5 registry digest and its canonical text", () => {
    expect(DATABASE_REGISTRY_DIGEST_FORMAT_VERSION).toBe(1);
    expect(() => validateMigrationRegistry()).not.toThrow();
    expect(databaseRegistryDigestText().split("\n").slice(0, 5)).toEqual([
      "poracode-database-registry/v1",
      "formatVersion\t1",
      `baseDdlSha256\t${BASE_SCHEMA_DDL_SHA256}`,
      "latestSchemaVersion\t84",
      "migrations\t81",
    ]);
    expect(
      databaseRegistryDigestText()
        .split("\n")
        .filter((line) => line.startsWith("migration\t")).length,
    ).toBe(DATABASE_MIGRATIONS.length);
    expect(computeDatabaseRegistryDigest()).toBe(
      "81c37286e54fe75fd6b94d5221da0fb9bf559d753b8b06b91c7e7f654f2fa096",
    );
  });

  it("verifies BASE_SCHEMA_DDL matches BASE_SCHEMA_DDL_SHA256", () => {
    const ddl = BASE_SCHEMA_DDL.replace(/\r\n/gu, "\n").trim();
    expect(createHash("sha256").update(ddl, "utf8").digest("hex")).toBe(BASE_SCHEMA_DDL_SHA256);
  });

  it("detects registry drift in the digest while append-only validation stays intact", () => {
    const original = DATABASE_MIGRATIONS.map((entry) => ({
      version: entry.version,
      name: entry.name,
      rollback: "rollback" in entry ? entry.rollback : ("rollback-compatible" as const),
    }));
    const originalDigest = computeDatabaseRegistryDigest(original);
    expect(() =>
      computeDatabaseRegistryDigest(
        original.map((entry) =>
          entry.version === 83 ? { ...entry, name: `${entry.name} (renamed)` } : entry,
        ),
      ),
    ).not.toThrow();
    expect(
      computeDatabaseRegistryDigest(
        original.map((entry) =>
          entry.version === 83 ? { ...entry, name: `${entry.name} (renamed)` } : entry,
        ),
      ),
    ).not.toBe(originalDigest);
    expect(() =>
      computeDatabaseRegistryDigest(
        original.map((entry) =>
          entry.version === 47 ? { ...entry, rollback: "rollback-compatible" as const } : entry,
        ),
      ),
    ).not.toThrow();
    expect(
      computeDatabaseRegistryDigest([
        ...original,
        { version: 84, name: "future migration", rollback: "rollback-compatible" },
      ]),
    ).not.toBe(originalDigest);
  });
});

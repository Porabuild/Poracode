import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { closeDatabase, initDatabase } from "@/host/db/connection";
import { computeDatabaseRegistryDigest, databaseRegistryDigestText } from "@/host/db/migrations";
import { nativeBindingEnv, sqliteAvailable } from "@/host/db/runtimeItems.testFixtures";
import { resetRuntimePersistenceForTests } from "@/host/db/runtimePersistenceRuntime";
import {
  readWriterProbeRegistry,
  resolveWriterProbeBinary,
  runWriterProbe,
} from "./rustWriterProbe";

// Shards supply a prebuilt probe. A focused local run may need a cold Cargo
// build, so resolve it during collection, outside the timed registry check.
resolveWriterProbeBinary();

let root: string;
const registryDigest = computeDatabaseRegistryDigest();
const releasedFixture = resolve("src/backend/ownership/fixtures/released-1.8.2/state.sqlite");

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function createFullProfile(schemaVersion = 84): string {
  const directory = mkdtempSync(join(root, "profile-"));
  const databasePath = join(directory, "state.sqlite");
  initDatabase(databasePath);
  closeDatabase();
  resetRuntimePersistenceForTests();
  if (schemaVersion !== 84) {
    const db = new Database(databasePath);
    try {
      db.prepare("UPDATE app_state SET value = ? WHERE key = 'schema_version'").run(
        String(schemaVersion),
      );
    } finally {
      db.close();
    }
  }
  return databasePath;
}

function copyForProbe(source: string, name: string): { database: string; fence: string } {
  const directory = mkdtempSync(join(root, `probe-${name}-`));
  const database = join(directory, "state.sqlite");
  copyFileSync(source, database);
  return { database, fence: join(directory, "state.host-data.sqlite") };
}

function probe(database: string, fence: string) {
  return runWriterProbe({ database, fence, schemaVersion: 84, registryDigest });
}

function expectNoSidecars(database: string): void {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    expect(existsSync(`${database}${suffix}`)).toBe(false);
  }
}

beforeAll(() => {
  if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
  mkdirSync(resolve("tmp"), { recursive: true });
  root = mkdtempSync(resolve("tmp/writer-probe-"));
});

afterEach(() => {
  closeDatabase();
  resetRuntimePersistenceForTests();
});

afterAll(() => {
  closeDatabase();
  resetRuntimePersistenceForTests();
  delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
  rmSync(root, { recursive: true, force: true });
});

describe("Rust writer probe registry", () => {
  it("reproduces the TypeScript registry text and digest byte-for-byte", () => {
    const rust = readWriterProbeRegistry();
    expect(rust.registryFormatVersion).toBe(1);
    expect(rust.latestSchemaVersion).toBe(84);
    expect(rust.registryDigest).toBe(registryDigest);
    expect(rust.canonicalText).toBe(databaseRegistryDigestText());
  });
});

describe.skipIf(!sqliteAvailable)("Rust writer probe refusal matrix", () => {
  it("accepts a full v84 profile copy and writes nothing", () => {
    const source = createFullProfile(84);
    const { database, fence } = copyForProbe(source, "real");
    const before = sha256(database);
    const result = probe(database, fence);
    expect(result).toMatchObject({
      kind: "ok",
      schemaVersion: 84,
      registryFormatVersion: 1,
      registryDigest,
      quickCheck: "ok",
    });
    expect(sha256(database)).toBe(before);
    expectNoSidecars(database);
  });

  it("refuses the released schema-42 fixture as an older schema", () => {
    const { database, fence } = copyForProbe(releasedFixture, "released-42");
    const before = sha256(database);
    expect(probe(database, fence)).toMatchObject({
      kind: "refused",
      code: "schema-version-mismatch",
    });
    expect(sha256(database)).toBe(before);
    expectNoSidecars(database);
  });

  it("refuses a pre-84 profile as an older schema", () => {
    const source = createFullProfile(83);
    const { database, fence } = copyForProbe(source, "pre-84");
    expect(probe(database, fence)).toMatchObject({
      kind: "refused",
      code: "schema-version-mismatch",
    });
    expectNoSidecars(database);
  });

  it("refuses a drifted v84 profile with a missing required object", () => {
    const source = createFullProfile(84);
    const drifted = new Database(source);
    try {
      drifted.exec("DROP TABLE memory_tombstones");
    } finally {
      drifted.close();
    }
    const { database, fence } = copyForProbe(source, "drifted");
    expect(probe(database, fence)).toMatchObject({
      kind: "refused",
      code: "required-object-missing",
    });
    expectNoSidecars(database);
  });

  it("refuses a future schema before any object or write work", () => {
    const source = createFullProfile(85);
    const { database, fence } = copyForProbe(source, "future");
    const before = sha256(database);
    expect(probe(database, fence)).toMatchObject({
      kind: "refused",
      code: "future-schema",
    });
    expect(sha256(database)).toBe(before);
    expectNoSidecars(database);
  });
});

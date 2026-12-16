import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { computeDatabaseRegistryDigest, LATEST_SCHEMA_VERSION } from "@/host/db/databaseRegistry";
import { readWriterProbeHello, resolveWriterProbeBinary, runWriterProbe } from "./rustWriterProbe";

// Shards supply a prebuilt binary. A focused local run may need a cold Cargo
// build, so resolve it during collection, outside the timed handshake check.
resolveWriterProbeBinary();

let root: string;
const registryDigest = computeDatabaseRegistryDigest();
const releasedFixture = resolve("src/backend/ownership/fixtures/released-1.8.2/state.sqlite");

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function createMigratedCopy(name: string): string {
  const directory = mkdtempSync(join(root, `profile-${name}-`));
  const databasePath = join(directory, "state.sqlite");
  writeFileSync(databasePath, Buffer.alloc(0));
  const result = runWriterProbe({
    database: databasePath,
    schemaVersion: LATEST_SCHEMA_VERSION,
    registryDigest,
  });
  expect(result.kind).toBe("ok");
  return databasePath;
}

function readSchemaVersion(databasePath: string): string | undefined {
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const row = db.prepare("SELECT value FROM app_state WHERE key = 'schema_version'").get() as
      | { value?: string }
      | undefined;
    return row?.value;
  } finally {
    db.close();
  }
}

function expectNoSidecars(database: string): void {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    expect(existsSync(`${database}${suffix}`)).toBe(false);
  }
}

beforeAll(() => {
  mkdirSync(resolve("tmp"), { recursive: true });
  root = mkdtempSync(resolve("tmp/writer-probe-"));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("Rust writer probe handshake", () => {
  it("reports the TypeScript latest schema version and registry digest from --hello", () => {
    const hello = readWriterProbeHello();
    expect(hello.helper).toBe("poracode-hostdb-writer");
    expect(hello.protocolVersion).toBe(1);
    expect(hello.latestSchemaVersion).toBe(LATEST_SCHEMA_VERSION);
    expect(hello.registryDigest).toBe(registryDigest);
  });
});

describe("Rust writer probe migration and refusal matrix", () => {
  it("migrates a fresh copy to the latest schema and leaves no sidecars", () => {
    const database = createMigratedCopy("fresh");
    expect(readSchemaVersion(database)).toBe(String(LATEST_SCHEMA_VERSION));
    expectNoSidecars(database);

    const before = sha256(database);
    const repeat = runWriterProbe({
      database,
      schemaVersion: LATEST_SCHEMA_VERSION,
      registryDigest,
    });
    expect(repeat).toMatchObject({
      kind: "ok",
      helper: "poracode-hostdb-writer",
      protocolVersion: 1,
      schemaVersion: LATEST_SCHEMA_VERSION,
      registryDigest,
    });
    expect(sha256(database)).toBe(before);
    expectNoSidecars(database);
  });

  it("migrates the released schema-42 fixture copy cleanly", () => {
    const directory = mkdtempSync(join(root, "probe-released-42-"));
    const database = join(directory, "state.sqlite");
    copyFileSync(releasedFixture, database);
    expect(readSchemaVersion(database)).toBe("42");

    const result = runWriterProbe({
      database,
      schemaVersion: LATEST_SCHEMA_VERSION,
      registryDigest,
    });
    expect(result).toMatchObject({
      kind: "ok",
      schemaVersion: LATEST_SCHEMA_VERSION,
      registryDigest,
    });
    expect(readSchemaVersion(database)).toBe(String(LATEST_SCHEMA_VERSION));

    // Released 1.8.2 fixture is WAL-mode; repeat migration stays idempotent.
    const repeat = runWriterProbe({
      database,
      schemaVersion: LATEST_SCHEMA_VERSION,
      registryDigest,
    });
    expect(repeat).toMatchObject({
      kind: "ok",
      schemaVersion: LATEST_SCHEMA_VERSION,
      registryDigest,
    });
  });

  it("refuses a mismatched schema version or registry digest without opening the copy", () => {
    const database = createMigratedCopy("mismatch");
    const before = sha256(database);

    expect(
      runWriterProbe({
        database,
        schemaVersion: LATEST_SCHEMA_VERSION + 1,
        registryDigest,
      }),
    ).toMatchObject({
      kind: "refused",
      code: "schema-version-mismatch",
    });

    expect(
      runWriterProbe({
        database,
        schemaVersion: LATEST_SCHEMA_VERSION,
        registryDigest: "0".repeat(64),
      }),
    ).toMatchObject({
      kind: "refused",
      code: "registry-digest-mismatch",
    });

    expect(sha256(database)).toBe(before);
    expectNoSidecars(database);
  });

  it("refuses a future schema without mutating the database", () => {
    const database = createMigratedCopy("future");
    const futureDb = new DatabaseSync(database);
    try {
      futureDb
        .prepare("UPDATE app_state SET value = ? WHERE key = 'schema_version'")
        .run(String(LATEST_SCHEMA_VERSION + 1));
    } finally {
      futureDb.close();
    }
    const before = sha256(database);

    const result = runWriterProbe({
      database,
      schemaVersion: LATEST_SCHEMA_VERSION,
      registryDigest,
    });
    expect(result).toMatchObject({
      kind: "refused",
      code: "migration-failed",
      detail: expect.stringContaining(`newer than supported schema ${LATEST_SCHEMA_VERSION}`),
    });
    expect(sha256(database)).toBe(before);
    expectNoSidecars(database);
  });
});

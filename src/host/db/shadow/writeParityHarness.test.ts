import Database from "better-sqlite3";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runDualWriteParity } from "./writeParityHarness";

const tempDirs: string[] = [];

function createSeedDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "poracode-write-parity-seed-"));
  tempDirs.push(dir);
  const db = new Database(join(dir, "state.sqlite"));
  db.exec(`
    CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO app_state (key, value) VALUES ('schema_version', '84');
    CREATE TABLE items (id TEXT PRIMARY KEY, label TEXT NOT NULL, count INTEGER NOT NULL);
    INSERT INTO items (id, label, count) VALUES ('a', 'alpha', 1);
  `);
  db.close();
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("runDualWriteParity", () => {
  it("passes when oracle and candidate produce identical logical state", () => {
    const seedDir = createSeedDir();
    const apply = (_dir: string, dbPath: string): void => {
      const db = new Database(dbPath);
      db.prepare("INSERT INTO items (id, label, count) VALUES (?, ?, ?)").run("b", "beta", 2);
      db.prepare("UPDATE items SET count = 10 WHERE id = 'a'").run();
      db.close();
    };

    const result = runDualWriteParity(seedDir, {
      applyOracle: apply,
      applyCandidate: apply,
    });

    expect(result.ok).toBe(true);
    expect(result.mismatches).toEqual([]);
    expect(result.oracleSchemaVersion).toBe(84);
    expect(result.candidateSchemaVersion).toBe(84);
    expect(result.tablesCompared).toEqual(["app_state", "items"]);
  });

  it("classifies divergent row values as row-values", () => {
    const seedDir = createSeedDir();
    const result = runDualWriteParity(seedDir, {
      applyOracle: (_dir, dbPath) => {
        const db = new Database(dbPath);
        db.prepare("UPDATE items SET label = 'oracle' WHERE id = 'a'").run();
        db.close();
      },
      applyCandidate: (_dir, dbPath) => {
        const db = new Database(dbPath);
        db.prepare("UPDATE items SET label = 'candidate' WHERE id = 'a'").run();
        db.close();
      },
    });

    expect(result.ok).toBe(false);
    expect(result.mismatches.map((m) => m.kind)).toEqual(["row-values"]);
    expect(result.mismatches[0]?.table).toBe("items");
  });

  it("classifies extra or missing rows as row-count", () => {
    const seedDir = createSeedDir();
    const result = runDualWriteParity(seedDir, {
      applyOracle: (_dir, dbPath) => {
        const db = new Database(dbPath);
        db.prepare("INSERT INTO items (id, label, count) VALUES ('b', 'beta', 2)").run();
        db.close();
      },
      applyCandidate: () => {
        // intentional no-op
      },
    });

    expect(result.ok).toBe(false);
    expect(result.mismatches.map((m) => m.kind)).toEqual(["row-count"]);
  });

  it("flags leftover SQLite sidecars as sidecar-residue", () => {
    const seedDir = createSeedDir();
    const result = runDualWriteParity(seedDir, {
      applyOracle: () => {},
      applyCandidate: (dir) => {
        writeFileSync(join(dir, "state.sqlite-wal"), "stale-wal");
      },
    });

    expect(result.ok).toBe(false);
    expect(result.mismatches.map((m) => m.kind)).toContain("sidecar-residue");
  });

  it("flags seed mutation if a runner touches the seed directory", () => {
    const seedDir = createSeedDir();
    const result = runDualWriteParity(seedDir, {
      applyOracle: () => {
        writeFileSync(join(seedDir, "stray.txt"), "mutated");
      },
      applyCandidate: () => {},
    });

    expect(result.ok).toBe(false);
    expect(result.mismatches.map((m) => m.kind)).toContain("seed-mutation");
  });
});

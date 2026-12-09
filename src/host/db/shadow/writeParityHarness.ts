/**
 * Dual-run write-parity harness (Slice 5b).
 *
 * Clones a seed snapshot directory into two isolated twin directories
 * (`oracle` and `candidate`), runs a write scenario on each twin, verifies the
 * seed was not mutated and neither twin left SQLite WAL/SHM/journal sidecars,
 * and compares every user table's schema and canonical row set across both
 * twins. Physical page layout, file size, and WAL bytes are intentionally not
 * compared.
 */
import Database from "better-sqlite3";
import { cpSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { sha256Bytes } from "./manifest";

export type WriteParityMismatchKind =
  | "seed-mutation"
  | "sidecar-residue"
  | "schema-version"
  | "table-set"
  | "row-count"
  | "row-values";

export interface WriteParityMismatch {
  readonly kind: WriteParityMismatchKind;
  readonly table?: string;
  readonly detail: string;
}

export interface WriteParityResult {
  readonly ok: boolean;
  readonly mismatches: readonly WriteParityMismatch[];
  readonly tablesCompared: readonly string[];
  readonly oracleSchemaVersion: number | null;
  readonly candidateSchemaVersion: number | null;
}

export interface WriteParityOptions {
  readonly applyOracle: (twinDir: string, dbPath: string) => void;
  readonly applyCandidate: (twinDir: string, dbPath: string) => void;
  /** Database file name inside the snapshot directory; defaults to `state.sqlite`. */
  readonly dbFileName?: string;
}

const SIDECAR_SUFFIXES = ["-wal", "-shm", "-journal"] as const;

function digestTree(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.isFile()) {
        out.set(relative(root, abs).split(sep).join("/"), sha256Bytes(readFileSync(abs)));
      }
    }
  };
  walk(root);
  return out;
}

function findSidecars(dir: string, dbFileName: string): string[] {
  const names = new Set(readdirSync(dir));
  return SIDECAR_SUFFIXES.map((suffix) => `${dbFileName}${suffix}`).filter((name) =>
    names.has(name),
  );
}

function canonicalValue(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (Buffer.isBuffer(value)) return `BLOB:${value.toString("hex")}`;
  if (typeof value === "number" || typeof value === "bigint") return `NUM:${String(value)}`;
  return `TEXT:${JSON.stringify(String(value))}`;
}

interface TableDump {
  readonly schemaVersion: number | null;
  readonly tables: ReadonlyMap<string, readonly string[]>;
}

function readSchemaVersion(db: InstanceType<typeof Database>): number | null {
  const hasAppState = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'app_state'")
    .get();
  if (!hasAppState) return null;
  const row = db.prepare("SELECT value FROM app_state WHERE key = 'schema_version'").get() as
    | { value?: string }
    | undefined;
  if (!row || typeof row.value !== "string") return null;
  const parsed = Number(row.value);
  return Number.isFinite(parsed) ? parsed : null;
}

function dumpLogicalDatabase(dbPath: string): TableDump {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const schemaVersion = readSchemaVersion(db);
    const tableRows = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as { name: string }[];
    const tables = new Map<string, readonly string[]>();
    for (const { name } of tableRows) {
      const escaped = `"${name.replaceAll('"', '""')}"`;
      const columns = (db.prepare(`PRAGMA table_info(${escaped})`).all() as { name: string }[]).map(
        (col) => col.name,
      );
      const rows = db.prepare(`SELECT * FROM ${escaped}`).all() as Record<string, unknown>[];
      const canonicalRows = rows
        .map((row) => columns.map((col) => `${col}=${canonicalValue(row[col])}`).join("\t"))
        .sort();
      tables.set(name, canonicalRows);
    }
    return { schemaVersion, tables };
  } finally {
    db.close();
  }
}

function mapsEqual(left: Map<string, string>, right: Map<string, string>): boolean {
  if (left.size !== right.size) return false;
  for (const [key, value] of left) {
    if (right.get(key) !== value) return false;
  }
  return true;
}

/**
 * Run a dual-run write-parity comparison on two isolated clones of `seedDir`.
 */
export function runDualWriteParity(
  seedDir: string,
  options: WriteParityOptions,
): WriteParityResult {
  const stat = lstatSync(seedDir);
  if (!stat.isDirectory()) throw new Error(`${seedDir} is not a directory`);

  const dbFileName = options.dbFileName ?? "state.sqlite";
  const seedBefore = digestTree(seedDir);
  const workRoot = mkdtempSync(join(tmpdir(), "poracode-write-parity-"));
  const oracleDir = join(workRoot, "oracle");
  const candidateDir = join(workRoot, "candidate");

  try {
    cpSync(seedDir, oracleDir, { recursive: true });
    cpSync(seedDir, candidateDir, { recursive: true });

    const oracleDbPath = join(oracleDir, dbFileName);
    const candidateDbPath = join(candidateDir, dbFileName);

    options.applyOracle(oracleDir, oracleDbPath);
    options.applyCandidate(candidateDir, candidateDbPath);

    const mismatches: WriteParityMismatch[] = [];
    const seedAfter = digestTree(seedDir);
    if (!mapsEqual(seedBefore, seedAfter)) {
      mismatches.push({
        kind: "seed-mutation",
        detail: "seed snapshot directory was mutated during dual-run write parity",
      });
    }

    const oracleSidecars = findSidecars(oracleDir, dbFileName);
    if (oracleSidecars.length > 0) {
      mismatches.push({
        kind: "sidecar-residue",
        detail: `oracle twin left SQLite sidecars: ${oracleSidecars.join(", ")}`,
      });
    }
    const candidateSidecars = findSidecars(candidateDir, dbFileName);
    if (candidateSidecars.length > 0) {
      mismatches.push({
        kind: "sidecar-residue",
        detail: `candidate twin left SQLite sidecars: ${candidateSidecars.join(", ")}`,
      });
    }

    const oracleDump = dumpLogicalDatabase(oracleDbPath);
    const candidateDump = dumpLogicalDatabase(candidateDbPath);

    if (oracleDump.schemaVersion !== candidateDump.schemaVersion) {
      mismatches.push({
        kind: "schema-version",
        detail: `schema_version differs: oracle=${String(oracleDump.schemaVersion)} candidate=${String(candidateDump.schemaVersion)}`,
      });
    }

    const oracleTables = [...oracleDump.tables.keys()];
    const candidateTables = [...candidateDump.tables.keys()];
    const missingTables = oracleTables.filter((t) => !candidateDump.tables.has(t));
    const extraTables = candidateTables.filter((t) => !oracleDump.tables.has(t));
    if (missingTables.length > 0 || extraTables.length > 0) {
      mismatches.push({
        kind: "table-set",
        detail: `table set differs: missing=${JSON.stringify(missingTables)} extra=${JSON.stringify(extraTables)}`,
      });
    }

    const commonTables = oracleTables.filter((t) => candidateDump.tables.has(t));
    for (const table of commonTables) {
      const oRows = oracleDump.tables.get(table)!;
      const cRows = candidateDump.tables.get(table)!;
      if (oRows.length !== cRows.length) {
        mismatches.push({
          kind: "row-count",
          table,
          detail: `table ${table} row count differs: oracle=${oRows.length} candidate=${cRows.length}`,
        });
        continue;
      }
      for (let i = 0; i < oRows.length; i += 1) {
        if (oRows[i] !== cRows[i]) {
          mismatches.push({
            kind: "row-values",
            table,
            detail: `table ${table} row ${i} differs:\n  oracle:    ${oRows[i]}\n  candidate: ${cRows[i]}`,
          });
          break;
        }
      }
    }

    return {
      ok: mismatches.length === 0,
      mismatches,
      tablesCompared: commonTables,
      oracleSchemaVersion: oracleDump.schemaVersion,
      candidateSchemaVersion: candidateDump.schemaVersion,
    };
  } finally {
    rmSync(workRoot, { recursive: true, force: true });
  }
}

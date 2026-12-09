/**
 * Exact snapshot validation for the TypeScript oracle.
 *
 * Mirrors `native/hostdb-shadow/src/snapshot.rs`: raw header checks, sidecar
 * refusal, `app_state` shape, canonical decimal schema version, and the exact
 * schema-83 ledger shape (which catches the additive
 * `repairSafeSchemaDrift` columns that appear without a version bump).
 */
import type Database from "better-sqlite3";
import { closeSync, lstatSync, openSync, readSync, statSync } from "node:fs";
import { refuse, type ShadowRefusalCode } from "./errors";
import type { ShadowManifestV1 } from "./manifest";
import {
  MAX_SAFE_SQLITE_INTEGER,
  sortLatestRows,
  sortLedgerRows,
  type ShadowLedgerProjection,
  type ShadowLedgerRow,
  type ShadowLatestRow,
} from "./canonicalFormat";

type SqliteDatabase = InstanceType<typeof Database>;

export const LEDGER_TABLE = "thread_terminal_stream_ledger";
export const LEDGER_SCOPE_INDEX = "idx_stream_ledger_scope";
export const LEDGER_AUTOINDEX = "sqlite_autoindex_thread_terminal_stream_ledger_1";
export const MIN_SCHEMA_WITH_LEDGER = 84;
const SQLITE_HEADER_BYTES = 100;
const SIDECAR_SUFFIXES = ["-wal", "-shm", "-journal"] as const;

/** Stored v83 DDL, lowercased with every ASCII whitespace removed. */
const LEDGER_TABLE_SQL_NORMALIZED =
  "createtablethread_terminal_stream_ledger(execution_generation_idtextnotnull," +
  "stream_generation_idtextnotnull,scope_keytextnotnull,root_idtextnotnull," +
  "committed_high_water_byteintegernotnullcheck(committed_high_water_byte>=0)," +
  "commit_seqintegernotnullcheck(commit_seq>0),committed_attextnotnull," +
  "primarykey(execution_generation_id,stream_generation_id))";
const LEDGER_SCOPE_INDEX_SQL_NORMALIZED =
  "createindexidx_stream_ledger_scopeonthread_terminal_stream_ledger(scope_key)";

interface TableColumn {
  readonly name: string;
  readonly type: string;
  readonly notnull: number;
  readonly dflt_value: string | null;
  readonly pk: number;
  readonly hidden: number;
}

interface SqliteMasterObject {
  readonly type: string;
  readonly name: string;
  readonly tbl_name: string;
  readonly sql: string | null;
}

export function sidecarPath(databasePath: string, suffix: string): string {
  return `${databasePath}${suffix}`;
}

/** Refuse when any `-wal`, `-shm`, or `-journal` sidecar exists. */
export function assertNoSidecars(
  databasePath: string,
  code: Extract<ShadowRefusalCode, "sidecar-present" | "snapshot-mutated">,
): void {
  for (const suffix of SIDECAR_SUFFIXES) {
    const path = sidecarPath(databasePath, suffix);
    let present = false;
    try {
      lstatSync(path);
      present = true;
    } catch (error) {
      if (!error || typeof error !== "object" || !("code" in error) || error.code !== "ENOENT")
        refuse("io", `checking sidecar ${path}: ${String(error)}`);
    }
    if (present) refuse(code, `${path} exists; the exporter must checkpoint and remove sidecars`);
  }
}

function headerError(detail: string): never {
  return refuse("header-invalid", detail);
}

/**
 * Validate the first 100 bytes before SQLite opens the file: magic, page
 * size, journal format versions, schema format, UTF-8 encoding, zero
 * `user_version`/`application_id`, and a positive page count matching size.
 */
export function validateSnapshotHeader(databasePath: string): void {
  const fileLength = statSync(databasePath).size;
  const header = Buffer.alloc(SQLITE_HEADER_BYTES);
  let read = 0;
  const descriptor = openSync(databasePath, "r");
  try {
    while (read < header.length) {
      const chunk = readSync(descriptor, header, read, header.length - read, read);
      if (chunk === 0) break;
      read += chunk;
    }
  } finally {
    closeSync(descriptor);
  }
  if (read < header.length) headerError("file is shorter than the 100-byte SQLite header");
  if (header.subarray(0, 16).toString("latin1") !== "SQLite format 3\u0000")
    headerError("bad SQLite magic");
  const rawPageSize = header.readUInt16BE(16);
  const pageSize = rawPageSize === 1 ? 65_536 : rawPageSize;
  if (pageSize < 512 || pageSize > 65_536 || (pageSize & (pageSize - 1)) !== 0)
    headerError(`invalid page size ${pageSize}`);
  const writeVersion = header[18]!;
  const readVersion = header[19]!;
  if (writeVersion !== readVersion || (writeVersion !== 1 && writeVersion !== 2))
    headerError(`unsupported journal format versions ${writeVersion}/${readVersion}`);
  const schemaFormat = header.readUInt32BE(44);
  if (schemaFormat !== 4) headerError(`unsupported SQLite schema format ${schemaFormat}`);
  const textEncoding = header.readUInt32BE(56);
  if (textEncoding !== 1) headerError(`text encoding ${textEncoding} is not UTF-8`);
  const userVersion = header.readUInt32BE(60);
  if (userVersion !== 0) headerError(`user_version ${userVersion} is not 0`);
  const applicationId = header.readUInt32BE(68);
  if (applicationId !== 0) headerError(`application_id ${applicationId.toString(16)} is not 0`);
  const pageCount = header.readUInt32BE(28);
  if (pageCount === 0) headerError("database header declares zero pages");
  const declaredLength = pageCount * pageSize;
  if (fileLength < declaredLength)
    headerError(`file is ${fileLength} bytes but the header declares ${declaredLength}`);
}

function schemaError(detail: string): never {
  return refuse("schema-invalid", detail);
}

function constraintError(detail: string): never {
  return refuse("constraint-violation", detail);
}

function tableXinfo(sqlite: SqliteDatabase, table: string): TableColumn[] {
  return sqlite.pragma(`table_xinfo(${table})`) as TableColumn[];
}

function queryOne<T>(sqlite: SqliteDatabase, sql: string, ...params: unknown[]): T | undefined {
  return sqlite.prepare(sql).get(...params) as T | undefined;
}

/** Read and validate `app_state.schema_version`, cross-checked with the manifest. */
export function readAndValidateSchemaVersion(
  sqlite: SqliteDatabase,
  manifest: ShadowManifestV1,
): number {
  const appStateTables = queryOne<{ count: number }>(
    sqlite,
    "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'app_state'",
  );
  if (appStateTables?.count !== 1) schemaError("app_state is not exactly one ordinary table");
  const columns = tableXinfo(sqlite, "app_state");
  const key = columns[0];
  const value = columns[1];
  if (
    columns.length !== 2 ||
    !key ||
    !value ||
    key.name !== "key" ||
    key.type !== "TEXT" ||
    key.pk !== 1 ||
    key.hidden !== 0 ||
    key.dflt_value !== null ||
    value.name !== "value" ||
    value.type !== "TEXT" ||
    value.notnull !== 1 ||
    value.pk !== 0 ||
    value.hidden !== 0 ||
    value.dflt_value !== null
  )
    schemaError("app_state is not the exact (key TEXT PRIMARY KEY, value TEXT NOT NULL) shape");

  const row = queryOne<{ t: string; v: Buffer | null }>(
    sqlite,
    "SELECT typeof(value) AS t, CAST(value AS BLOB) AS v FROM app_state WHERE key = 'schema_version'",
  );
  // rusqlite returns QueryReturnedNoRows here, which the Rust reader surfaces
  // as a generic `sqlite` refusal rather than `schema-invalid`.
  if (!row) refuse("sqlite", "app_state has no schema_version row");
  if (row.t !== "text" || !row.v)
    schemaError("app_state has no TEXT schema_version row (or it is NULL)");
  const stored = parseCanonicalDecimal(row.v);
  if (stored === undefined)
    schemaError(
      `app_state.schema_version is not a canonical decimal integer: ${JSON.stringify(
        row.v.toString("latin1"),
      )}`,
    );
  if (stored !== manifest.schemaVersion)
    schemaError(
      `app_state.schema_version ${stored} does not match manifest schemaVersion ` +
        `${manifest.schemaVersion}`,
    );
  if (stored === 0) schemaError("schema_version 0 is not an exported host snapshot");
  return stored;
}

/** Canonical decimal i64: `0` or no leading zero, no sign, at most 19 digits. */
export function parseCanonicalDecimal(bytes: Uint8Array): number | undefined {
  if (bytes.length === 0 || bytes.length > 19) return undefined;
  if (bytes.length > 1 && bytes[0] === 0x30) return undefined;
  for (const byte of bytes) if (byte < 0x30 || byte > 0x39) return undefined;
  const parsed = BigInt(Buffer.from(bytes).toString("latin1"));
  if (parsed > 9_223_372_036_854_775_807n) return undefined;
  // Projection prints this value as a decimal, so a value outside JavaScript's
  // exact-integer range is refused instead of silently emitting rounded bytes.
  if (parsed > MAX_SAFE_SQLITE_INTEGER) return undefined;
  return Number(parsed);
}

export function validateLedgerAbsent(sqlite: SqliteDatabase): void {
  const objects = sqlite
    .prepare(
      `SELECT type || ':' || name AS object FROM sqlite_master
       WHERE name IN (?, ?) OR tbl_name = ?`,
    )
    .all(LEDGER_TABLE, LEDGER_SCOPE_INDEX, LEDGER_TABLE) as Array<{ object: string }>;
  if (objects.length > 0)
    schemaError(
      `schema below ${MIN_SCHEMA_WITH_LEDGER} unexpectedly contains ledger objects: ` +
        objects.map((entry) => entry.object).join(", "),
    );
}

function asciiLowercase(value: string): string {
  let result = "";
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    result += code >= 0x41 && code <= 0x5a ? String.fromCharCode(code + 0x20) : value.charAt(index);
  }
  return result;
}

function normalizeLedgerSql(sql: string): string {
  return asciiLowercase(sql.replace(/[\t\n\v\f\r ]/g, ""));
}

function validateLedgerShape(sqlite: SqliteDatabase): void {
  const objects = sqlite
    .prepare(
      `SELECT type, name, tbl_name, sql FROM sqlite_master
       WHERE name IN (?, ?) OR tbl_name = ?
       ORDER BY type, name`,
    )
    .all(LEDGER_TABLE, LEDGER_SCOPE_INDEX, LEDGER_TABLE) as SqliteMasterObject[];
  let table: SqliteMasterObject | undefined;
  let scopeIndex: SqliteMasterObject | undefined;
  let autoindex: SqliteMasterObject | undefined;
  for (const object of objects) {
    const matches =
      (object.type === "table" &&
        object.name === LEDGER_TABLE &&
        object.tbl_name === LEDGER_TABLE &&
        !table) ||
      (object.type === "index" &&
        object.name === LEDGER_SCOPE_INDEX &&
        object.tbl_name === LEDGER_TABLE &&
        !scopeIndex) ||
      (object.type === "index" &&
        object.name === LEDGER_AUTOINDEX &&
        object.tbl_name === LEDGER_TABLE &&
        !autoindex);
    if (!matches)
      schemaError(
        `unexpected ledger schema object ${object.type}:${object.name} on ${object.tbl_name}`,
      );
    if (object.type === "table") table = object;
    else if (object.name === LEDGER_SCOPE_INDEX) scopeIndex = object;
    else autoindex = object;
  }
  if (!table) schemaError("ledger table is missing");
  if (!scopeIndex) schemaError("scope index is missing");
  if (!autoindex) schemaError("ledger primary-key autoindex is missing");
  if (autoindex.sql !== null)
    schemaError("ledger primary-key autoindex unexpectedly has stored SQL");
  if (table.sql === null) schemaError("ledger table has no stored SQL");
  if (normalizeLedgerSql(table.sql) !== LEDGER_TABLE_SQL_NORMALIZED)
    schemaError(`ledger table SQL differs from the v83 contract: ${JSON.stringify(table.sql)}`);
  if (scopeIndex.sql === null) schemaError("scope index has no stored SQL");
  if (normalizeLedgerSql(scopeIndex.sql) !== LEDGER_SCOPE_INDEX_SQL_NORMALIZED)
    schemaError(`scope index SQL differs from the v83 contract: ${JSON.stringify(scopeIndex.sql)}`);

  const columns = tableXinfo(sqlite, LEDGER_TABLE);
  const expected: ReadonlyArray<readonly [string, string, number, number]> = [
    ["execution_generation_id", "TEXT", 1, 1],
    ["stream_generation_id", "TEXT", 1, 2],
    ["scope_key", "TEXT", 1, 0],
    ["root_id", "TEXT", 1, 0],
    ["committed_high_water_byte", "INTEGER", 1, 0],
    ["commit_seq", "INTEGER", 1, 0],
    ["committed_at", "TEXT", 1, 0],
  ];
  if (columns.length !== expected.length)
    schemaError(`ledger has ${columns.length} columns; the v83 contract has ${expected.length}`);
  for (let index = 0; index < expected.length; index += 1) {
    const [name, type, notnull, pk] = expected[index]!;
    const column = columns[index]!;
    if (
      column.name !== name ||
      column.type !== type ||
      column.notnull !== notnull ||
      column.pk !== pk ||
      column.hidden !== 0 ||
      column.dflt_value !== null
    )
      schemaError(`ledger column ${name} is not the exact v83 declaration`);
  }

  const indexes = sqlite.pragma(`index_list(${LEDGER_TABLE})`) as Array<{
    name: string;
    unique: number;
    origin: string;
    partial: number;
  }>;
  if (
    indexes.length !== 2 ||
    !indexes.some(
      (entry) =>
        entry.name === LEDGER_SCOPE_INDEX &&
        entry.unique === 0 &&
        entry.origin === "c" &&
        entry.partial === 0,
    ) ||
    !indexes.some(
      (entry) =>
        entry.name === LEDGER_AUTOINDEX &&
        entry.unique === 1 &&
        entry.origin === "pk" &&
        entry.partial === 0,
    )
  )
    schemaError(`ledger indexes differ from the v83 contract: ${JSON.stringify(indexes)}`);

  const scopeColumns = sqlite.pragma(`index_info(${LEDGER_SCOPE_INDEX})`) as Array<{
    seqno: number;
    cid: number;
    name: string;
  }>;
  if (
    scopeColumns.length !== 1 ||
    scopeColumns[0]!.seqno !== 0 ||
    scopeColumns[0]!.name !== "scope_key"
  )
    schemaError(
      `scope index columns differ from the v83 contract: ${JSON.stringify(scopeColumns)}`,
    );

  const foreignKeys = sqlite.pragma(`foreign_key_list(${LEDGER_TABLE})`) as unknown[];
  if (foreignKeys.length !== 0) schemaError("ledger has foreign keys; the v83 contract has none");
  const triggers = queryOne<{ count: number }>(
    sqlite,
    "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?",
    LEDGER_TABLE,
  );
  if (triggers?.count !== 0) schemaError("ledger has triggers; the v83 contract has none");
}

const LEDGER_PROJECTION_QUERY = `
  SELECT rowid AS rowid,
    typeof(execution_generation_id) AS t0,
    CAST(execution_generation_id AS BLOB) AS v0,
    typeof(stream_generation_id) AS t1,
    CAST(stream_generation_id AS BLOB) AS v1,
    typeof(scope_key) AS t2,
    CAST(scope_key AS BLOB) AS v2,
    typeof(root_id) AS t3,
    CAST(root_id AS BLOB) AS v3,
    typeof(committed_high_water_byte) AS t4,
    committed_high_water_byte AS v4,
    typeof(commit_seq) AS t5,
    commit_seq AS v5,
    typeof(committed_at) AS t6,
    CAST(committed_at AS BLOB) AS v6
  FROM ${LEDGER_TABLE}
  ORDER BY rowid`;

interface LedgerSelectRow {
  rowid: bigint;
  t0: string;
  v0: Buffer | null;
  t1: string;
  v1: Buffer | null;
  t2: string;
  v2: Buffer | null;
  t3: string;
  v3: Buffer | null;
  t4: string;
  v4: bigint | null;
  t5: string;
  v5: bigint | null;
  t6: string;
  v6: Buffer | null;
}

function textValue(type: string, value: unknown, column: string): Buffer {
  if (type === "null") constraintError(`${column} is NULL`);
  if (type !== "text")
    constraintError(`${column} has SQLite storage class ${type.toUpperCase()} instead of TEXT`);
  if (!Buffer.isBuffer(value)) constraintError(`${column} is not stored TEXT`);
  return value;
}

function integerValue(type: string, value: unknown, column: string): bigint {
  if (type === "null") constraintError(`${column} is NULL`);
  if (type !== "integer")
    constraintError(`${column} has SQLite storage class ${type.toUpperCase()} instead of INTEGER`);
  if (typeof value !== "bigint") constraintError(`${column} is not stored INTEGER`);
  return value;
}

/**
 * Read the ledger exactly as the Rust reader does: `ORDER BY rowid`, keep the
 * last row per execution generation for `latest`, then sort by primary key.
 */
export function readLedgerProjection(sqlite: SqliteDatabase): ShadowLedgerProjection {
  validateLedgerShape(sqlite);
  const statement = sqlite.prepare(LEDGER_PROJECTION_QUERY);
  statement.safeIntegers(true);
  const selected = statement.all() as LedgerSelectRow[];
  const rows: ShadowLedgerRow[] = [];
  const latest = new Map<string, ShadowLatestRow>();
  const keys = new Set<string>();
  for (const selectedRow of selected) {
    const rowid = selectedRow.rowid;
    if (rowid <= 0n) constraintError(`ledger rowid ${rowid} is not positive`);
    const row: ShadowLedgerRow = {
      executionGenerationId: textValue(selectedRow.t0, selectedRow.v0, "execution_generation_id"),
      streamGenerationId: textValue(selectedRow.t1, selectedRow.v1, "stream_generation_id"),
      scopeKey: textValue(selectedRow.t2, selectedRow.v2, "scope_key"),
      rootId: textValue(selectedRow.t3, selectedRow.v3, "root_id"),
      committedHighWaterByte: integerValue(
        selectedRow.t4,
        selectedRow.v4,
        "committed_high_water_byte",
      ),
      commitSeq: integerValue(selectedRow.t5, selectedRow.v5, "commit_seq"),
      committedAt: textValue(selectedRow.t6, selectedRow.v6, "committed_at"),
    };
    if (row.committedHighWaterByte < 0n || row.committedHighWaterByte > MAX_SAFE_SQLITE_INTEGER)
      constraintError(
        `committed_high_water_byte ${row.committedHighWaterByte} is outside ` +
          `0..=${MAX_SAFE_SQLITE_INTEGER}`,
      );
    if (row.commitSeq < 1n || row.commitSeq > MAX_SAFE_SQLITE_INTEGER)
      constraintError(`commit_seq ${row.commitSeq} is outside 1..=${MAX_SAFE_SQLITE_INTEGER}`);
    const key =
      `${row.executionGenerationId.toString("hex")}:` + row.streamGenerationId.toString("hex");
    if (keys.has(key))
      constraintError(
        `duplicate primary key in ledger for execution ` +
          JSON.stringify(row.executionGenerationId.toString("utf8")),
      );
    keys.add(key);
    // Query order is rowid ascending, so the final write for an execution is
    // exactly the last element of the production `ORDER BY rowid` read.
    latest.set(row.executionGenerationId.toString("hex"), {
      executionGenerationId: row.executionGenerationId,
      streamGenerationId: row.streamGenerationId,
      committedHighWaterByte: row.committedHighWaterByte,
    });
    rows.push(row);
  }
  return {
    kind: "present",
    rows: sortLedgerRows(rows),
    latest: sortLatestRows([...latest.values()]),
  };
}

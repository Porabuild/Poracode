import type Database from "@/shared/sqliteCompat";
import { assertThreadWorkspaceGrantsSchema } from "./threadWorkspaceGrantsSchema";
import { assertRuntimeInlineImageSchema } from "./runtimeInlineImagesSchema";
import { assertRuntimePayloadOriginSchema } from "./runtimePayloadOriginsSchema";
import { assertHistoryCacheRevisionSchema } from "./historyCacheRevision";

type SqliteDatabase = InstanceType<typeof Database>;
export function columnNames(sqlite: SqliteDatabase, table: string): Set<string> {
  const rows = sqlite.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return new Set(rows.map((row) => row.name));
}

// Grant columns/journal/guards are deliberately NOT SAFE_COLUMN_REPAIRS:
// losing custody at schema 55/56 must refuse, not recreate an empty grant or journal.
import REQUIRED_COLUMNS from "../../../native/hostdb-writer/src/migrations/required_columns.json" with { type: "json" };

export function assertRequiredDatabaseSchema(sqlite: SqliteDatabase): void {
  const missing: string[] = [];
  for (const [table, requiredColumns] of Object.entries(REQUIRED_COLUMNS)) {
    const actualColumns = columnNames(sqlite, table);
    for (const column of requiredColumns) {
      if (!actualColumns.has(column)) {
        missing.push(`${table}.${column}`);
      }
    }
  }
  if (missing.length > 0) {
    throw new Error(`Database schema is incomplete; missing: ${missing.join(", ")}.`);
  }
  assertRuntimePayloadOriginSchema(sqlite);
  assertRuntimeInlineImageSchema(sqlite);
  assertThreadWorkspaceGrantsSchema(sqlite);
  assertHistoryCacheRevisionSchema(sqlite);
}

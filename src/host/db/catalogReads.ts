
import {
  CATALOG_JSON_BOUND_FACTOR,
  CATALOG_PAGE_MAX_LIMIT,
  CATALOG_ROW_ENVELOPE_BYTES,
  CatalogCursorError,
  decodeCatalogInventoryCursor,
  decodeCatalogProjectPaintCursor,
  escapedUnitsLowerBound,
  type CatalogPaintOrder,
  type CatalogReadMode,
} from "@/shared/remote/catalogReadContract";
import { getSqlite } from "./profileConnection";
import { prepareCachedRead } from "./readStatementCache";
import { rowToLocation, type ProjectRow } from "./rowMappers";
import type { HostProjectSummary } from "@/shared/contracts/hostProjects";

/**
 * B4 catalog reads: metadata-only phase 1 (SQL length accounting, no payload
 * text crosses into JS) and included-row phase 2 (fetch exactly the ids the
 * caller packed, in the caller's key order).
 *
 * All statements are plain committed reads; manual paint order uses composite
 * indexes and inventory uses primary keys. No transaction spans requests, and no
 * candidate window is larger than `limit + 1`.
 *
 * The phase-1 `bound_wire` expression is a sound upper bound of the serialized
 * UTF-8 bytes a row can occupy, not an estimate: raw string columns use
 * `json_quote` (exact JSON literal bytes) and stored JSON columns use
 * `6 × stored bytes` (see `CATALOG_JSON_BOUND_FACTOR` for the derivation), plus
 * the fixed envelope. Phase 2 re-measures exactly; the bound only drives
 * soft-target packing and a pre-fetch refusal for a row that cannot fit.
 *
 * The phase-1 `lower_wire`/`lower_units` expressions prove a row oversized
 * before its payload is fetched: they are the exact escaped size of the raw
 * string columns the wire schema emits verbatim (`rowToThread`/`rowToProject`
 * spread optional columns only when non-empty, which the SQL empty guard
 * mirrors). JSON columns are not part of the proof because schema projection
 * may drop keys (image projection and unknown-key stripping only shrink), so a
 * JSON-heavy row is always resolved by the exact phase-2 measurement.
 */

export interface DbCatalogPhase1Query {
  readonly mode: CatalogReadMode;
  /** Paint order; ignored for `mode=inventory`. */
  readonly order?: CatalogPaintOrder;
  readonly limit: number;
  readonly cursor?: string;
}

export interface CatalogPageRowMeta {
  readonly id: string;
  readonly sortOrder: number;
  readonly updatedAt: string;
  readonly createdAt: string;
  /** Conservative serialized wire bound including the per-row envelope. */
  readonly boundWireBytes: number;
  /** Sound lower bound of the serialized wire bytes: the exact escaped size of
   * the raw string columns the wire schema emits verbatim. Never exceeds the
   * actual row size. */
  readonly lowerBoundWireBytes: number;
  /** Sound lower bound of `2 × serialized.length` derived from the same
   * escaped literals (see `escapedUnitsLowerBound`). */
  readonly lowerBoundDecodeBytes: number;
}

export interface DbCatalogPhase1Page {
  /** At most `limit` candidates, in the requested key order. */
  readonly rows: readonly CatalogPageRowMeta[];
  /** True when a `limit + 1`th row exists in this key space. */
  readonly moreBeyondWindow: boolean;
  /** Inventory page 1 only: the `MAX(id)` frontier captured for this walk. */
  readonly frontier?: string;
}

interface CatalogPhase1SqlRow {
  id: string;
  sort_order: number;
  updated_at: string;
  created_at: string;
  bound_wire: number | null;
  lower_wire: number | null;
  lower_cps: number | null;
}

const PROJECT_PHASE1_RAW_COLUMNS = [
  "p.id",
  "p.name",
  "p.icon",
  "p.location_kind",
  "p.location_path",
  "p.location_distro",
  "p.location_linux_path",
  "p.location_unc_path",
  "p.worktree_base_branch",
  "p.workspace_id",
  "p.created_at",
] as const;

const PROJECT_PHASE1_JSON_COLUMNS = [
  "p.last_draft_config",
  "p.scripts",
  "p.search_settings",
  "p.worktree_location",
  "p.gh_account",
  "p.pinned_branches",
  "p.plugin_overrides",
] as const;

function jsonQuoteByteSum(columns: readonly string[]): string {
  return columns
    .map((column) => `length(CAST(json_quote(coalesce(${column}, '')) AS BLOB))`)
    .join(" + ");
}

function storedByteSum(columns: readonly string[]): string {
  return columns.map((column) => `length(CAST(coalesce(${column}, '') AS BLOB))`).join(" + ");
}

function boundWireExpression(
  rawColumns: readonly string[],
  jsonColumns: readonly string[],
): string {
  return `(${jsonQuoteByteSum(rawColumns)} + ${CATALOG_JSON_BOUND_FACTOR} * (${storedByteSum(jsonColumns)}))`;
}

/**
 * Exact escaped JSON-literal size of one column, or 0 when the column is
 * absent/empty. Mirrors the row mapper's truthy spread: an optional column is
 * only emitted when non-empty, so an empty column contributes nothing.
 */
function guardedEscapedBytes(column: string): string {
  return (
    `CASE WHEN ${column} IS NULL OR ${column} = '' THEN 0 ` +
    `ELSE length(CAST(json_quote(${column}) AS BLOB)) END`
  );
}

/** Escaped code points of one column, or 0 when absent/empty. */
function guardedEscapedCodePoints(column: string): string {
  return `CASE WHEN ${column} IS NULL OR ${column} = '' THEN 0 ELSE length(json_quote(${column})) END`;
}

function lowerWireExpression(expressions: readonly string[]): string {
  return expressions.length > 0 ? `(${expressions.join(" + ")})` : "0";
}

function lowerCodePointExpression(expressions: readonly string[]): string {
  return expressions.length > 0 ? `(${expressions.join(" + ")})` : "0";
}

/**
 * Project location fields are emitted only for the matching location kind
 * (`rowToLocation`), so the lower bound guards on `location_kind` exactly.
 */
const PROJECT_LOWER_BOUND_BYTES = [
  guardedEscapedBytes("p.id"),
  guardedEscapedBytes("p.name"),
  guardedEscapedBytes("p.icon"),
  guardedEscapedBytes("p.created_at"),
  guardedEscapedBytes("p.workspace_id"),
  `CASE WHEN p.location_kind = 'wsl' THEN 0 ELSE ${guardedEscapedBytes("p.location_path")} END`,
  `CASE WHEN p.location_kind = 'wsl' THEN ${guardedEscapedBytes("p.location_distro")} ELSE 0 END`,
  `CASE WHEN p.location_kind = 'wsl' THEN ${guardedEscapedBytes("p.location_linux_path")} ELSE 0 END`,
  `CASE WHEN p.location_kind = 'wsl' THEN ${guardedEscapedBytes("p.location_unc_path")} ELSE 0 END`,
];

const PROJECT_LOWER_BOUND_CODE_POINTS = [
  guardedEscapedCodePoints("p.id"),
  guardedEscapedCodePoints("p.name"),
  guardedEscapedCodePoints("p.icon"),
  guardedEscapedCodePoints("p.created_at"),
  guardedEscapedCodePoints("p.workspace_id"),
  `CASE WHEN p.location_kind = 'wsl' THEN 0 ELSE ${guardedEscapedCodePoints("p.location_path")} END`,
  `CASE WHEN p.location_kind = 'wsl' THEN ${guardedEscapedCodePoints("p.location_distro")} ELSE 0 END`,
  `CASE WHEN p.location_kind = 'wsl' THEN ${guardedEscapedCodePoints("p.location_linux_path")} ELSE 0 END`,
  `CASE WHEN p.location_kind = 'wsl' THEN ${guardedEscapedCodePoints("p.location_unc_path")} ELSE 0 END`,
];

function assertPageLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > CATALOG_PAGE_MAX_LIMIT) {
    throw new Error(
      `Catalog page limit must be an integer between 1 and ${CATALOG_PAGE_MAX_LIMIT}.`,
    );
  }
}

function toRowMeta(row: CatalogPhase1SqlRow): CatalogPageRowMeta {
  const lowerBoundWireBytes = Number(row.lower_wire ?? 0);
  const lowerBoundUnits = escapedUnitsLowerBound(Number(row.lower_cps ?? 0), lowerBoundWireBytes);
  return {
    id: row.id,
    sortOrder: row.sort_order,
    updatedAt: row.updated_at,
    createdAt: row.created_at,
    boundWireBytes: CATALOG_ROW_ENVELOPE_BYTES + (row.bound_wire ?? 0),
    lowerBoundWireBytes,
    lowerBoundDecodeBytes: lowerBoundUnits * 2,
  };
}

/** Phase 1 for the project catalog. `order` is always `(sort_order, id)`. */
export function dbReadCatalogProjectPhase1(query: DbCatalogPhase1Query): DbCatalogPhase1Page {
  assertPageLimit(query.limit);
  const conditions: string[] = [];
  const params: (string | number)[] = [];
  let orderBy: string;
  let frontier: string | undefined;

  if (query.mode === "inventory") {
    if (query.cursor !== undefined) {
      const decoded = decodeCatalogInventoryCursor(query.cursor, "project");
      conditions.push("p.id > ?", "p.id <= ?");
      params.push(decoded.id, decoded.frontier);
      frontier = decoded.frontier;
    } else {
      const maxRow = prepareCachedRead(
        getSqlite(),
        "SELECT MAX(id) AS max_id FROM projects",
      ).get() as { max_id: string | null } | undefined;
      const maxId = maxRow?.max_id ?? null;
      if (maxId === null) return { rows: [], moreBeyondWindow: false };
      frontier = maxId;
      conditions.push("p.id <= ?");
      params.push(maxId);
    }
    orderBy = "p.id ASC";
  } else {
    if (query.cursor !== undefined) {
      const decoded = decodeCatalogProjectPaintCursor(query.cursor);
      conditions.push("(p.sort_order, p.id) > (?, ?)");
      params.push(decoded.sortOrder, decoded.id);
    }
    orderBy = "p.sort_order ASC, p.id ASC";
  }

  const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const sql = `
    SELECT p.id, p.sort_order AS sort_order, p.created_at AS created_at,
           p.created_at AS updated_at,
           ${boundWireExpression(PROJECT_PHASE1_RAW_COLUMNS, PROJECT_PHASE1_JSON_COLUMNS)} AS bound_wire,
           ${lowerWireExpression(PROJECT_LOWER_BOUND_BYTES)} AS lower_wire,
           ${lowerCodePointExpression(PROJECT_LOWER_BOUND_CODE_POINTS)} AS lower_cps
    FROM projects p
    ${whereSql}
    ORDER BY ${orderBy}
    LIMIT ?
  `;
  const window = prepareCachedRead(getSqlite(), sql).all(
    ...params,
    query.limit + 1,
  ) as CatalogPhase1SqlRow[];
  return {
    rows: window.slice(0, query.limit).map(toRowMeta),
    moreBeyondWindow: window.length > query.limit,
    ...(frontier !== undefined ? { frontier } : {}),
  };
}

/** Local administration never materializes project scripts, settings or credentials. */
export function dbReadCatalogProjectSummaries(ids: readonly string[]): HostProjectSummary[] {
  if (ids.length === 0) return [];
  const rows = prepareCachedRead(
    getSqlite(),
    `SELECT id, name, location_kind, location_path,
    location_distro, location_linux_path, location_unc_path, disabled, created_at
    FROM projects WHERE id IN (${ids.map(() => "?").join(", ")})`,
  ).all(...ids) as Pick<
    ProjectRow,
    | "id"
    | "name"
    | "location_kind"
    | "location_path"
    | "location_distro"
    | "location_linux_path"
    | "location_unc_path"
    | "disabled"
    | "created_at"
  >[];
  const byId = new Map(
    rows.map((row) => [
      row.id,
      {
        id: row.id,
        name: row.name,
        location: rowToLocation(row),
        disabled: Boolean(row.disabled),
        createdAt: row.created_at,
      },
    ]),
  );
  return ids.flatMap((id) => {
    const row = byId.get(id);
    return row ? [row] : [];
  });
}

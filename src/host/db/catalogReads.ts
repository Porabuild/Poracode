import {
  CATALOG_PAGE_MAX_LIMIT,
  type CatalogPaintOrder,
  type CatalogReadMode,
} from "@/shared/remote/catalogReadContract";
import { readDatabaseAsync } from "./asyncReads";
import type { HostProjectSummary } from "@/shared/contracts/hostProjects";

/**
 * B4 catalog reads: metadata-only phase 1 (SQL length accounting, no payload
 * text crosses into JS) and bounded project summary reads, served by the
 * native Rust database owner (`poracode-hostd` / `poracode-hostdb-writer`).
 * Legacy direct-SQLite reference readers live in `catalogReads.testFixtures.ts`.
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

function assertPageLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > CATALOG_PAGE_MAX_LIMIT) {
    throw new Error(
      `Catalog page limit must be an integer between 1 and ${CATALOG_PAGE_MAX_LIMIT}.`,
    );
  }
}

/** Phase 1 for the project catalog. `order` is always `(sort_order, id)`. */
export async function dbReadCatalogProjectPhase1(
  query: DbCatalogPhase1Query,
): Promise<DbCatalogPhase1Page> {
  assertPageLimit(query.limit);
  return readDatabaseAsync("catalogProjectPhase1", [query]);
}

/** Local administration never materializes project scripts, settings or credentials. */
export async function dbReadCatalogProjectSummaries(
  ids: readonly string[],
): Promise<HostProjectSummary[]> {
  if (ids.length === 0) return [];
  return readDatabaseAsync("catalogProjectSummaries", [ids]);
}

import type Database from "@/shared/sqliteCompat";
import type { ThreadContextUsage } from "@/shared/contracts";
import type { ThreadTokenUsage } from "@/shared/contracts/threadTokenUsage";
import { safeParse } from "./rowMappers";

export function readThreadContextUsageInSqlite(
  sqlite: InstanceType<typeof Database>,
  threadId: string,
): ThreadContextUsage | null {
  const row = sqlite
    .prepare("SELECT usage FROM thread_context_usage WHERE thread_id = ?")
    .get(threadId) as { usage: string } | undefined;
  if (!row) return null;
  const parsed = safeParse(row.usage);
  return parsed && typeof parsed === "object" ? (parsed as ThreadContextUsage) : null;
}

/** Per-member token totals the usage ledger accumulated for one thread; null when none. */
export function readThreadTokenUsageInSqlite(
  sqlite: InstanceType<typeof Database>,
  threadId: string,
): ThreadTokenUsage | null {
  const rows = sqlite
    .prepare(
      `SELECT member, provider, model, input, output, cache_read, cache_write, total,
              cost_usd, priced_total
       FROM thread_token_usage WHERE thread_id = ? ORDER BY member, provider, model`,
    )
    .all(threadId) as Array<{
    member: string;
    provider: string;
    model: string;
    input: number;
    output: number;
    cache_read: number;
    cache_write: number;
    total: number;
    cost_usd: number;
    priced_total: number;
  }>;
  if (rows.length === 0) return null;
  return {
    version: 1,
    members: rows.map((row) => ({
      member: row.member,
      provider: row.provider,
      ...(row.model ? { model: row.model } : {}),
      tokens: {
        input: row.input,
        output: row.output,
        cacheRead: row.cache_read,
        cacheWrite: row.cache_write,
      },
      total: row.total,
      costUsd: row.cost_usd,
      pricedTotal: row.priced_total,
    })),
  };
}

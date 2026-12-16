import { emptyCostTotals } from "@/shared/profile/costTotals";
import { baseAgentKind } from "@/shared/contracts";
import type { UsageCostRecord } from "@/shared/contracts/costHistory";
import { localDayIndex } from "./heatmap";
import { modelKey } from "./labels";
import { addCostSample, costDetailsWithDatedEstimate } from "./costStats.testFixtures";
import {
  dbIterateTokenUsageScanRowsInRange,
  dbQueryUsageEventsBounds,
  parseUsageCostRecord,
  type TokenUsageScanRow,
} from "../db/usageEvents.testFixtures";
import type { TokenRollupSnapshot } from "./tokenStats.testFixtures";
type HistoricalTokenBucket = TokenRollupSnapshot["historicalBuckets"][number];
type RecentTokenSample = TokenRollupSnapshot["recentSamples"][number];
interface TokenRollupCache {
  offset: number;
  scanTodayIndex: number;
  firstRowId: number;
  lastRowId: number;
  firstExactTs: number | undefined;
  activityFirstTs: Map<string, number>;
  exactTokenProviders: Set<string>;
  bucketMap: Map<string, HistoricalTokenBucket>;
  recentSamples: RecentTokenSample[];
}

function bucketKeyFor(
  dayIndex: number,
  provider: string | null,
  tokenModelKey: string,
  costModelKey: string,
): string {
  return `${dayIndex}\0${provider ?? ""}\0${provider === null ? "0" : "1"}\0${tokenModelKey}\0${costModelKey}`;
}

function foldBucketSample(
  bucketMap: Map<string, HistoricalTokenBucket>,
  dayIndex: number,
  provider: string | null,
  tokenModelKey: string,
  costModelKey: string,
  value: number,
  costDetails: UsageCostRecord | undefined,
): void {
  const bucketKey = bucketKeyFor(dayIndex, provider, tokenModelKey, costModelKey);
  let bucket = bucketMap.get(bucketKey);
  if (!bucket) {
    bucket = {
      dayIndex,
      provider,
      tokenModelKey,
      costModelKey,
      totals: emptyCostTotals(),
      pricing: [],
    };
    bucketMap.set(bucketKey, bucket);
  }
  addCostSample(bucket.totals, value, costDetails);
  if (costDetails?.estimate) {
    const price = costDetails.estimate.pricing;
    const existingIndex = bucket.pricing.findIndex((entry) => entry.id === price.id);
    if (existingIndex >= 0) bucket.pricing[existingIndex] = price;
    else bucket.pricing.push(price);
  }
}

function applyTokenScanRows(cache: TokenRollupCache, rows: Iterable<TokenUsageScanRow>): void {
  for (const row of rows) {
    if (row.provider) {
      const base = baseAgentKind(row.provider);
      if (row.kind === "tokens_v2") {
        cache.exactTokenProviders.add(base);
        if (cache.firstExactTs === undefined || row.ts < cache.firstExactTs) {
          cache.firstExactTs = row.ts;
        }
      } else if (row.kind === "thread_started" || row.kind === "turn") {
        const prev = cache.activityFirstTs.get(base);
        if (prev === undefined || row.ts < prev) cache.activityFirstTs.set(base, row.ts);
      }
    }
    if ((row.kind !== "tokens" && row.kind !== "tokens_v2") || row.value < 0) {
      continue;
    }
    const storedCost = row.cost_details ? parseUsageCostRecord(row.cost_details) : undefined;
    const costDetails = costDetailsWithDatedEstimate(storedCost, row.ts, row.model);
    if (row.value === 0 && !costDetails?.observed) {
      continue;
    }

    const dayIndex = localDayIndex(row.ts, cache.offset);
    const tokenModelKey = row.model ? modelKey(row.provider, row.model) : "";
    const attributedModel = costDetails?.model || row.model;
    const costModelKey = attributedModel ? modelKey(row.provider, attributedModel) : "";

    // Any row on a local calendar day strictly before scanTodayIndex satisfies ts < nowMs
    // for all timestamps >= todayIndex's start, so historical days fold immediately
    // into compact per-(day, provider, model) buckets without retaining per-row objects.
    if (dayIndex < cache.scanTodayIndex) {
      foldBucketSample(
        cache.bucketMap,
        dayIndex,
        row.provider,
        tokenModelKey,
        costModelKey,
        row.value,
        costDetails,
      );
    } else {
      cache.recentSamples.push({
        ts: row.ts,
        dayIndex,
        provider: row.provider,
        tokenModelKey,
        costModelKey,
        value: row.value,
        ...(costDetails ? { costDetails } : {}),
      });
    }
  }
}

export function buildTokenRollupSnapshot(offset: number, todayIndex: number): TokenRollupSnapshot {
  const bounds = dbQueryUsageEventsBounds();
  const fresh: TokenRollupCache = {
    offset,
    scanTodayIndex: todayIndex,
    firstRowId: bounds.minId,
    lastRowId: bounds.maxId,
    firstExactTs: undefined,
    activityFirstTs: new Map(),
    exactTokenProviders: new Set(),
    bucketMap: new Map(),
    recentSamples: [],
  };
  if (bounds.maxId > 0) {
    applyTokenScanRows(fresh, dbIterateTokenUsageScanRowsInRange(0, bounds.maxId));
  }
  const rollup = fresh;
  return {
    offset: rollup.offset,
    scanTodayIndex: rollup.scanTodayIndex,
    firstRowId: rollup.firstRowId,
    lastRowId: rollup.lastRowId,
    firstExactTs: rollup.firstExactTs,
    activityFirstTs: [...rollup.activityFirstTs.entries()],
    exactTokenProviders: [...rollup.exactTokenProviders],
    historicalBuckets: [...rollup.bucketMap.values()],
    recentSamples: rollup.recentSamples,
  };
}

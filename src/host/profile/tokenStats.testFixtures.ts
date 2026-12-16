import {
  baseAgentKind,
  type ProfileBreakdownEntry,
  type ProfileRecentTokenActivity,
  type ProfileStatsRequest,
  type ProfileTokenPeriodSnapshot,
  type ProfileTokenProvider,
  type ProfileTokenStats,
} from "@/shared/contracts";
import type { ProfileCostTotals, UsageCostRecord } from "@/shared/contracts/costHistory";
import { getProfileDataGeneration } from "../db";
import {
  buildHeatmap,
  dayKeyFromIndex,
  HEATMAP_WINDOW_DAYS,
  localDayIndex,
  statsWindowDays,
  windowStartIndex,
} from "./heatmap";
import { type ProfileContext, resolveProfileDevice } from "./identity";
import { accountLabel, modelLabel, providerLabel } from "./labels";
import {
  aggregateProfileCosts,
  createProfileCostAggregator,
  type ProfileCostPricing,
} from "./costStats.testFixtures";

/**
 * Token usage from Poracode's own activity, read from the durable `usage_events`
 * log. Two row kinds feed the sums: kind="tokens_v2" (exact spend counted by the
 * main-process usage ledger from provider-reported counters) and kind="tokens"
 * (legacy per-turn deltas captured at the canonical-event layer — approximate
 * occupancy growth, kept for historical continuity). No external transcript
 * scanning, and no dependency on threads (survives delete/archive). Reported
 * both globally (folded to the base provider) and per account (each profile
 * separately).
 */

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

interface TokenPeriodAccumulator {
  startIndex: number;
  endIndex: number;
  tokens: number;
  estimatedUsd: number;
  observed: Map<string, number>;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  perProvider: Map<string, number>;
  perModel: Map<string, number>;
}

function createTokenPeriodAccumulator(
  startIndex: number,
  endIndex: number,
): TokenPeriodAccumulator {
  return {
    startIndex,
    endIndex,
    tokens: 0,
    estimatedUsd: 0,
    observed: new Map(),
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    perProvider: new Map(),
    perModel: new Map(),
  };
}

function addTokenTotalsToPeriod(
  acc: TokenPeriodAccumulator,
  dayIndex: number,
  provider: string | null,
  tokenModelKey: string,
  totals: ProfileCostTotals,
): void {
  if (dayIndex < acc.startIndex || dayIndex > acc.endIndex) return;
  if (totals.tokens > 0) {
    acc.tokens += totals.tokens;
    if (provider) {
      const base = baseAgentKind(provider);
      acc.perProvider.set(base, (acc.perProvider.get(base) ?? 0) + totals.tokens);
    }
    if (tokenModelKey) {
      acc.perModel.set(tokenModelKey, (acc.perModel.get(tokenModelKey) ?? 0) + totals.tokens);
    }
  }
  acc.estimatedUsd += totals.estimatedUsd;
  acc.inputTokens += totals.categories.input;
  acc.outputTokens += totals.categories.output;
  acc.cacheReadTokens += totals.categories.cacheRead;
  acc.cacheWriteTokens += totals.categories.cacheWrite;
  for (const money of totals.observed) {
    acc.observed.set(money.currency, (acc.observed.get(money.currency) ?? 0) + money.amount);
  }
}

function addTokenSampleToPeriod(acc: TokenPeriodAccumulator, sample: RecentTokenSample): void {
  if (sample.dayIndex < acc.startIndex || sample.dayIndex > acc.endIndex) return;
  if (sample.value > 0) {
    acc.tokens += sample.value;
    if (sample.provider) {
      const base = baseAgentKind(sample.provider);
      acc.perProvider.set(base, (acc.perProvider.get(base) ?? 0) + sample.value);
    }
    if (sample.tokenModelKey) {
      acc.perModel.set(
        sample.tokenModelKey,
        (acc.perModel.get(sample.tokenModelKey) ?? 0) + sample.value,
      );
    }
  }
  const details = sample.costDetails;
  if (details?.estimate) acc.estimatedUsd += details.estimate.amount;
  if (details?.tokens) {
    acc.inputTokens += details.tokens.input;
    acc.outputTokens += details.tokens.output;
    acc.cacheReadTokens += details.tokens.cacheRead;
    acc.cacheWriteTokens += details.tokens.cacheWrite;
  }
  if (details?.observed) {
    acc.observed.set(
      details.observed.currency,
      (acc.observed.get(details.observed.currency) ?? 0) + details.observed.amount,
    );
  }
}

function finalizeTokenPeriodSnapshot(acc: TokenPeriodAccumulator): ProfileTokenPeriodSnapshot {
  const providers: ProfileTokenProvider[] = [...acc.perProvider.entries()]
    .filter(([, tokens]) => tokens > 0)
    .map(([provider, tokens]) => ({
      provider,
      label: providerLabel(provider),
      tokens,
      percent: acc.tokens > 0 ? round1((tokens / acc.tokens) * 100) : 0,
    }))
    .sort((a, b) => b.tokens - a.tokens);

  const models: ProfileBreakdownEntry[] = [...acc.perModel.entries()]
    .map(([key, tokens]) => ({
      key,
      label: modelLabel(key),
      count: tokens,
      percent: acc.tokens > 0 ? round1((tokens / acc.tokens) * 100) : 0,
    }))
    .sort((a, b) => b.count - a.count);

  const observed = [...acc.observed.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, amount]) => ({ currency, amount }));

  return {
    tokens: acc.tokens,
    estimatedUsd: acc.estimatedUsd,
    observed,
    inputTokens: acc.inputTokens,
    outputTokens: acc.outputTokens,
    cacheReadTokens: acc.cacheReadTokens,
    cacheWriteTokens: acc.cacheWriteTokens,
    providers,
    models,
  };
}

function emptyTokenStats(
  device: ProfileTokenStats["device"],
  req: ProfileStatsRequest,
  nowMs: number,
  todayIndex: number,
): ProfileTokenStats {
  const windowDays = statsWindowDays(req.window) ?? HEATMAP_WINDOW_DAYS;
  const { heatmap } = buildHeatmap(new Map(), todayIndex, "tokens", windowDays);
  return {
    available: false,
    costs: aggregateProfileCosts([], req, todayIndex),
    scope: req.scope ?? "device",
    device,
    generatedAt: nowMs,
    timezoneOffsetMinutes: req.utcOffsetMinutes,
    windowDays,
    lifetimeTokens: 0,
    peakDayTokens: 0,
    providers: [],
    accounts: [],
    models: [],
    tokenHeatmap: heatmap,
    unavailableProviders: [],
  };
}

interface HistoricalTokenBucket {
  dayIndex: number;
  provider: string | null;
  tokenModelKey: string;
  costModelKey: string;
  totals: ProfileCostTotals;
  pricing: ProfileCostPricing[];
}

interface RecentTokenSample {
  ts: number;
  dayIndex: number;
  provider: string | null;
  tokenModelKey: string;
  costModelKey: string;
  value: number;
  costDetails?: UsageCostRecord;
}

export interface TokenRollupSnapshot {
  offset: number;
  scanTodayIndex: number;
  firstRowId: number;
  lastRowId: number;
  firstExactTs: number | undefined;
  activityFirstTs: Array<[string, number]>;
  exactTokenProviders: string[];
  historicalBuckets: HistoricalTokenBucket[];
  recentSamples: RecentTokenSample[];
}

let tokenCacheGeneration = -1;
const tokenCache = new Map<
  string,
  { generation: number; maxId: number; validUntil: number; result: ProfileTokenStats }
>();

function computeUnavailableProviders(
  firstExactTs: number | undefined,
  activityFirstTs: Map<string, number>,
  exactTokenProviders: Set<string>,
): string[] {
  if (firstExactTs === undefined) return [];
  return [...activityFirstTs]
    .filter(
      ([provider, firstActivityTs]) =>
        firstActivityTs >= firstExactTs && !exactTokenProviders.has(provider),
    )
    .map(([provider]) => provider)
    .sort();
}

function tokenResultKey(req: ProfileStatsRequest, todayIndex: number): string {
  return `${req.utcOffsetMinutes}|${todayIndex}|${req.scope ?? "device"}|${req.deviceId ?? "current"}|${req.provider ?? "all"}|${req.window ?? "all"}`;
}

export function getCachedProfileTokenStats(
  req: ProfileStatsRequest,
): ProfileTokenStats | undefined {
  const now = Date.now();
  const cached = tokenCache.get(tokenResultKey(req, localDayIndex(now, req.utcOffsetMinutes)));
  return cached?.generation === getProfileDataGeneration() &&
    now >= cached.result.generatedAt &&
    now < cached.validUntil
    ? cached.result
    : undefined;
}

export function computeProfileTokenStats(
  req: ProfileStatsRequest,
  profile: ProfileContext,
  rollup: TokenRollupSnapshot | undefined,
  generation: number,
): ProfileTokenStats {
  const existing = getCachedProfileTokenStats(req);
  if (existing) return existing;
  const offset = req.utcOffsetMinutes;
  const nowMs = Date.now();
  const todayIndex = localDayIndex(nowMs, offset);

  // Reuse totals until a write, day change or excluded future sample becomes current.
  if (tokenCacheGeneration !== generation) {
    tokenCache.clear();
    tokenCacheGeneration = generation;
  }
  const cacheKey = tokenResultKey(req, todayIndex);
  const currentDevice = profile.device;
  const targetDeviceId =
    req.scope === "all" ? currentDevice.id : (req.deviceId ?? currentDevice.id);
  if (targetDeviceId !== currentDevice.id) {
    const cached = tokenCache.get(cacheKey);
    if (cached && cached.generation === generation) return cached.result;
    const empty = emptyTokenStats(
      resolveProfileDevice(profile, targetDeviceId),
      req,
      nowMs,
      todayIndex,
    );
    tokenCache.set(cacheKey, { generation, maxId: 0, validUntil: Infinity, result: empty });
    return empty;
  }

  if (!rollup || rollup.offset !== offset || rollup.scanTodayIndex > todayIndex)
    throw new Error("Invalid native token rollup.");
  const perDay = new Map<string, number>();
  const perProvider = new Map<string, number>();
  const perAccount = new Map<string, number>();
  const perModel = new Map<string, number>();
  let lifetimeTokens = 0;
  let validUntil = Infinity;
  const windowDays = statsWindowDays(req.window);
  const startDayIndex = windowDays ? windowStartIndex(todayIndex, windowDays) : undefined;
  const costAggregator = createProfileCostAggregator(req, todayIndex);
  const recentCutoff = todayIndex - 59;
  const periodToday = createTokenPeriodAccumulator(todayIndex, todayIndex);
  const periodYesterday = createTokenPeriodAccumulator(todayIndex - 1, todayIndex - 1);
  const periodLast7d = createTokenPeriodAccumulator(todayIndex - 6, todayIndex);
  const periodPrev7d = createTokenPeriodAccumulator(todayIndex - 13, todayIndex - 7);
  const periodLast30d = createTokenPeriodAccumulator(todayIndex - 29, todayIndex);
  const periodPrev30d = createTokenPeriodAccumulator(todayIndex - 59, todayIndex - 30);
  const recentAccumulators = [
    periodToday,
    periodYesterday,
    periodLast7d,
    periodPrev7d,
    periodLast30d,
    periodPrev30d,
  ];

  const accumulatePositiveTokens = (
    dayIndex: number,
    provider: string | null,
    tokenModelKey: string,
    tokens: number,
  ): void => {
    lifetimeTokens += tokens;
    const day = dayKeyFromIndex(dayIndex);
    perDay.set(day, (perDay.get(day) ?? 0) + tokens);
    if (provider) {
      const base = baseAgentKind(provider);
      perProvider.set(base, (perProvider.get(base) ?? 0) + tokens);
      perAccount.set(provider, (perAccount.get(provider) ?? 0) + tokens);
    }
    if (tokenModelKey) {
      perModel.set(tokenModelKey, (perModel.get(tokenModelKey) ?? 0) + tokens);
    }
  };

  for (const bucket of rollup.historicalBuckets) {
    // Scope to the selected account (exact account-kind match) when filtering.
    if (req.provider && bucket.provider !== req.provider) continue;
    if (bucket.dayIndex >= recentCutoff && bucket.dayIndex <= todayIndex) {
      for (const acc of recentAccumulators) {
        addTokenTotalsToPeriod(
          acc,
          bucket.dayIndex,
          bucket.provider,
          bucket.tokenModelKey,
          bucket.totals,
        );
      }
    }
    if (
      startDayIndex !== undefined &&
      (bucket.dayIndex < startDayIndex || bucket.dayIndex > todayIndex)
    ) {
      continue;
    }
    costAggregator.addBucket(
      bucket.dayIndex,
      bucket.provider,
      bucket.costModelKey,
      bucket.totals,
      bucket.pricing,
    );
    if (bucket.totals.tokens > 0) {
      accumulatePositiveTokens(
        bucket.dayIndex,
        bucket.provider,
        bucket.tokenModelKey,
        bucket.totals.tokens,
      );
    }
  }

  for (const sample of rollup.recentSamples) {
    if (req.provider && sample.provider !== req.provider) continue;
    if (sample.ts > nowMs) {
      validUntil = Math.min(validUntil, sample.ts);
      continue;
    }
    if (sample.dayIndex >= recentCutoff && sample.dayIndex <= todayIndex) {
      for (const acc of recentAccumulators) {
        addTokenSampleToPeriod(acc, sample);
      }
    }
    if (
      startDayIndex !== undefined &&
      (sample.dayIndex < startDayIndex || sample.dayIndex > todayIndex)
    ) {
      continue;
    }
    costAggregator.addSample(
      sample.dayIndex,
      sample.provider,
      sample.costModelKey,
      sample.value,
      sample.costDetails,
    );
    if (sample.value > 0) {
      accumulatePositiveTokens(
        sample.dayIndex,
        sample.provider,
        sample.tokenModelKey,
        sample.value,
      );
    }
  }

  const { heatmap: tokenHeatmap } = buildHeatmap(perDay, todayIndex, "tokens", windowDays);

  let peakDay: string | undefined;
  let peakDayTokens = 0;
  for (const [day, tokens] of perDay) {
    if (tokens > peakDayTokens) {
      peakDayTokens = tokens;
      peakDay = day;
    }
  }

  const providers: ProfileTokenProvider[] = [...perProvider.entries()]
    .filter(([, tokens]) => tokens > 0)
    .map(([provider, tokens]) => ({
      provider,
      label: providerLabel(provider),
      tokens,
      percent: lifetimeTokens > 0 ? round1((tokens / lifetimeTokens) * 100) : 0,
    }))
    .sort((a, b) => b.tokens - a.tokens);

  const accounts: ProfileTokenProvider[] = [...perAccount.entries()]
    .filter(([, tokens]) => tokens > 0)
    .map(([account, tokens]) => ({
      provider: account,
      label: accountLabel(account),
      tokens,
      percent: lifetimeTokens > 0 ? round1((tokens / lifetimeTokens) * 100) : 0,
    }))
    .sort((a, b) => b.tokens - a.tokens);

  const models: ProfileBreakdownEntry[] = [...perModel.entries()]
    .map(([key, tokens]) => ({
      key,
      label: modelLabel(key),
      count: tokens,
      percent: lifetimeTokens > 0 ? round1((tokens / lifetimeTokens) * 100) : 0,
    }))
    .sort((a, b) => b.count - a.count);

  const recent: ProfileRecentTokenActivity = {
    today: finalizeTokenPeriodSnapshot(periodToday),
    yesterday: finalizeTokenPeriodSnapshot(periodYesterday),
    last7d: finalizeTokenPeriodSnapshot(periodLast7d),
    prev7d: finalizeTokenPeriodSnapshot(periodPrev7d),
    last30d: finalizeTokenPeriodSnapshot(periodLast30d),
    prev30d: finalizeTokenPeriodSnapshot(periodPrev30d),
  };

  const result: ProfileTokenStats = {
    costs: costAggregator.finish(),
    recent,
    available: lifetimeTokens > 0,
    scope: req.scope ?? "device",
    device: currentDevice,
    generatedAt: nowMs,
    timezoneOffsetMinutes: offset,
    windowDays: windowDays ?? HEATMAP_WINDOW_DAYS,
    lifetimeTokens,
    peakDayTokens,
    ...(peakDay ? { peakDay } : {}),
    providers,
    accounts,
    models,
    tokenHeatmap,
    unavailableProviders: computeUnavailableProviders(
      rollup.firstExactTs,
      new Map(rollup.activityFirstTs),
      new Set(rollup.exactTokenProviders),
    ),
  };
  tokenCache.set(cacheKey, { generation, maxId: rollup.lastRowId, validUntil, result });
  return result;
}

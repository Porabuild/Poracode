import type { ProfileCostStats } from "@/shared/contracts/costHistory";
import type { ProfileStatsRequest, ProfileTokenStats } from "@/shared/contracts";
import { StatsCache } from "./statsCache";
import { buildHeatmap, localDayIndex, statsWindowDays, HEATMAP_WINDOW_DAYS } from "./heatmap";
import { type ProfileContext, resolveProfileDevice } from "./identity";

/** Aggregates returned by the managed native profile reader. */
export type TokenStatsProjection = Omit<
  ProfileTokenStats,
  "scope" | "device" | "generatedAt" | "timezoneOffsetMinutes" | "costs" | "recent"
> & {
  costs: ProfileCostStats;
  recent: NonNullable<ProfileTokenStats["recent"]>;
  todayIndex: number;
  validUntil?: number;
};

const cache = new StatsCache<ProfileTokenStats>();

function emptyCosts(): ProfileCostStats {
  return {
    totals: {
      tokens: 0,
      unpricedTokens: 0,
      categorizedTokens: 0,
      observedTokens: 0,
      estimatedTokens: 0,
      observedSamples: 0,
      estimatedSamples: 0,
      observed: [],
      estimatedUsd: 0,
      categories: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    },
    days: [],
    providers: [],
    models: [],
    accounts: [],
    pricing: [],
    dayProviders: [],
    dayModels: [],
  };
}

function emptyStats(
  req: ProfileStatsRequest,
  profile: ProfileContext,
  generatedAt: number,
  today: number,
): ProfileTokenStats {
  const windowDays = statsWindowDays(req.window) ?? HEATMAP_WINDOW_DAYS;
  const { heatmap } = buildHeatmap(new Map(), today, "tokens", windowDays);
  return {
    costs: emptyCosts(),
    recent: {
      today: emptyPeriod(),
      yesterday: emptyPeriod(),
      last7d: emptyPeriod(),
      prev7d: emptyPeriod(),
      last30d: emptyPeriod(),
      prev30d: emptyPeriod(),
    },
    available: false,
    scope: req.scope ?? "device",
    device: resolveProfileDevice(profile, req.deviceId ?? profile.device.id),
    generatedAt,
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

function emptyPeriod() {
  return {
    tokens: 0,
    estimatedUsd: 0,
    observed: [] as Array<{ amount: number; currency: string }>,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    providers: [],
    models: [],
  };
}

export function getCachedProfileTokenStats(
  req: ProfileStatsRequest,
  now = Date.now(),
): ProfileTokenStats | undefined {
  return cache.get(req, localDayIndex(now, req.utcOffsetMinutes), now);
}

/** Attach runtime-owned device and request metadata to the native projection. */
export function computeNativeProfileTokenStats(
  req: ProfileStatsRequest,
  profile: ProfileContext,
  projection: TokenStatsProjection | undefined,
  generation: number,
  generatedAt = Date.now(),
): ProfileTokenStats {
  const today = localDayIndex(generatedAt, req.utcOffsetMinutes);
  const targetId = req.scope === "all" ? profile.device.id : (req.deviceId ?? profile.device.id);
  if (targetId !== profile.device.id) return emptyStats(req, profile, generatedAt, today);
  if (!projection || projection.todayIndex !== today) {
    throw new Error("Invalid native token stats projection.");
  }
  const result: ProfileTokenStats = {
    costs: projection.costs,
    ...(projection.recent ? { recent: projection.recent } : {}),
    available: projection.available,
    scope: req.scope ?? "device",
    device: profile.device,
    generatedAt,
    timezoneOffsetMinutes: req.utcOffsetMinutes,
    windowDays: projection.windowDays,
    lifetimeTokens: projection.lifetimeTokens,
    peakDayTokens: projection.peakDayTokens,
    ...(projection.peakDay ? { peakDay: projection.peakDay } : {}),
    providers: projection.providers,
    accounts: projection.accounts,
    models: projection.models,
    tokenHeatmap: projection.tokenHeatmap,
    unavailableProviders: projection.unavailableProviders,
  };
  return cache.put(req, today, generation, result, projection.validUntil ?? generatedAt + 60_000);
}

import { localDayIndex } from "./heatmap";
import { getProfileDataGeneration } from "../db";
import { buildCoreRollupSnapshot } from "./coreRollup.testFixtures";
import { buildTokenRollupSnapshot } from "./tokenRollup.testFixtures";
import type { ProfileContext } from "./identity";
import type { ProfileStatsRequest } from "@/shared/contracts";
import { computeProfileCoreStats as core } from "./coreStats.testFixtures";
import { computeProfileTokenStats as tokens } from "./tokenStats.testFixtures";

const device = { id: "current", label: "Test", platform: "darwin", isCurrent: true };
const profile: ProfileContext = {
  device,
  devices: [device],
  identity: { name: "Test", handle: "test", avatarColor: "blue", plan: "Local" },
};
export const computeProfileCoreStats = (req: ProfileStatsRequest) =>
  core(req, profile, buildCoreRollupSnapshot(req.utcOffsetMinutes), getProfileDataGeneration());
export const buildCoreStatsProjection = (
  offset: number,
  todayIndex: number,
  windowDays?: number,
  provider?: string,
) => {
  const stats = computeProfileCoreStats({
    utcOffsetMinutes: offset,
    ...(windowDays === 7 ? { window: "7d" as const } : {}),
    ...(windowDays === 30 ? { window: "30d" as const } : {}),
    ...(provider ? { provider } : {}),
  });
  const {
    totals,
    promptHeatmap,
    insights,
    providers: providerMix,
    accounts,
    models,
    modes,
    skills,
    mcps,
    aiActions,
    availableAccounts,
    recent,
  } = stats;
  return {
    todayIndex,
    totals,
    promptHeatmap,
    insights,
    providers: providerMix,
    accounts,
    models,
    modes,
    skills,
    mcps,
    aiActions,
    availableAccounts,
    ...(recent ? { recent } : {}),
  };
};
export const computeProfileTokenStats = (req: ProfileStatsRequest) =>
  tokens(
    req,
    profile,
    buildTokenRollupSnapshot(req.utcOffsetMinutes, localDayIndex(Date.now(), req.utcOffsetMinutes)),
    getProfileDataGeneration(),
  );

export const buildTokenStatsProjection = (
  offset: number,
  todayIndex: number,
  windowDays?: number,
  provider?: string,
  nowMs = Date.now(),
) => {
  const stats = computeProfileTokenStats({
    utcOffsetMinutes: offset,
    ...(windowDays === 7 ? { window: "7d" as const } : {}),
    ...(windowDays === 30 ? { window: "30d" as const } : {}),
    ...(provider ? { provider } : {}),
  });
  const {
    scope: _scope,
    device: _device,
    generatedAt: _generatedAt,
    timezoneOffsetMinutes: _timezoneOffsetMinutes,
    costs,
    recent,
    ...projection
  } = stats;
  return { ...projection, costs: costs!, recent: recent!, todayIndex, validUntil: nowMs + 60_000 };
};

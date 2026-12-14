import type {
  ProfileCoreStats,
  ProfileDevice,
  ProfileSkillUsage,
  ProfileStatsRequest,
  ProfileTotals,
} from "@/shared/contracts";
import { StatsCache } from "./statsCache";
import { buildHeatmap, localDayIndex, statsWindowDays } from "./heatmap";
import { type ProfileContext, resolveProfileDevice } from "./identity";
import { mcpServerLabel } from "./labels";

/** Native aggregation returned by the managed database reader. */
export type CoreStatsProjection = Pick<
  ProfileCoreStats,
  | "totals"
  | "promptHeatmap"
  | "insights"
  | "providers"
  | "accounts"
  | "models"
  | "modes"
  | "skills"
  | "mcps"
  | "aiActions"
  | "availableAccounts"
  | "recent"
> & { todayIndex: number };

const cache = new StatsCache<ProfileCoreStats>();

function emptyTotals(): ProfileTotals {
  return {
    totalThreads: 0,
    totalPrompts: 0,
    messagesSent: 0,
    goalsSet: 0,
    longestTaskMs: 0,
    currentStreakDays: 0,
    longestStreakDays: 0,
    activeDays: 0,
  };
}

function emptyStats(
  device: ProfileDevice,
  req: ProfileStatsRequest,
  generatedAt: number,
  todayIndex: number,
  identity: ProfileContext["identity"],
): ProfileCoreStats {
  const { heatmap } = buildHeatmap(new Map(), todayIndex, "prompts", statsWindowDays(req.window));
  return {
    scope: req.scope ?? "device",
    device,
    generatedAt,
    timezoneOffsetMinutes: req.utcOffsetMinutes,
    identity,
    totals: emptyTotals(),
    promptHeatmap: heatmap,
    insights: {
      fastModePercent: 0,
      skillsExplored: 0,
      totalSkillsUsed: 0,
      workflowRuns: 0,
      subagentRuns: 0,
      mcpToolCalls: 0,
    },
    modes: [],
    providers: [],
    accounts: [],
    models: [],
    skills: [],
    mcps: [],
    aiActions: [],
    availableAccounts: [],
  };
}

export function getCachedProfileCoreStats(
  req: ProfileStatsRequest,
  now = Date.now(),
): ProfileCoreStats | undefined {
  return cache.get(req, localDayIndex(now, req.utcOffsetMinutes), now);
}

/** Attach runtime profile identity and labels to the native aggregate. MCP labels
 * are resolved here because presentation adapters belong to the active runtime. */
export function computeNativeProfileCoreStats(
  req: ProfileStatsRequest,
  profile: ProfileContext,
  projection: CoreStatsProjection | undefined,
  generation: number,
  generatedAt = Date.now(),
): ProfileCoreStats {
  const todayIndex = localDayIndex(generatedAt, req.utcOffsetMinutes);
  const currentDevice = profile.device;
  const targetId = req.scope === "all" ? currentDevice.id : (req.deviceId ?? currentDevice.id);
  if (targetId !== currentDevice.id) {
    const result = emptyStats(
      resolveProfileDevice(profile, targetId),
      req,
      generatedAt,
      todayIndex,
      profile.identity,
    );
    return cache.put(req, todayIndex, generation, result);
  }
  if (!projection || projection.todayIndex !== todayIndex) {
    throw new Error("Invalid native core stats projection.");
  }
  const mapMcps = (items: ProfileSkillUsage[]) =>
    items.map((item) => ({ ...item, displayName: mcpServerLabel(item.name) }));
  const recent = projection.recent
    ? {
        ...projection.recent,
        today: { ...projection.recent.today, mcps: mapMcps(projection.recent.today.mcps) },
        yesterday: {
          ...projection.recent.yesterday,
          mcps: mapMcps(projection.recent.yesterday.mcps),
        },
        last7d: { ...projection.recent.last7d, mcps: mapMcps(projection.recent.last7d.mcps) },
        prev7d: { ...projection.recent.prev7d, mcps: mapMcps(projection.recent.prev7d.mcps) },
        last30d: { ...projection.recent.last30d, mcps: mapMcps(projection.recent.last30d.mcps) },
        prev30d: { ...projection.recent.prev30d, mcps: mapMcps(projection.recent.prev30d.mcps) },
      }
    : undefined;
  const result: ProfileCoreStats = {
    scope: req.scope ?? "device",
    device: currentDevice,
    generatedAt,
    timezoneOffsetMinutes: req.utcOffsetMinutes,
    identity: profile.identity,
    totals: projection.totals,
    promptHeatmap: projection.promptHeatmap,
    insights: projection.insights,
    providers: projection.providers,
    accounts: projection.accounts,
    models: projection.models,
    modes: projection.modes,
    skills: projection.skills,
    mcps: mapMcps(projection.mcps),
    aiActions: projection.aiActions,
    availableAccounts: projection.availableAccounts,
    ...(recent ? { recent } : {}),
  };
  return cache.put(req, todayIndex, generation, result);
}

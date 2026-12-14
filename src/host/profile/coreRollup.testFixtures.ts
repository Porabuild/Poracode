import type { AiActionType } from "@/shared/contracts";
import type { CoreRollupSnapshot } from "./coreStats.testFixtures";
import { localDayIndex, localHour } from "./heatmap";
import { modelKey, mcpServerLabel } from "./labels";
import {
  dbIterateCoreUsageEventsInRange,
  dbQueryUsageAccountCountsUpTo,
  dbQueryUsageEventsBounds,
  type CoreUsageEventRow,
} from "../db/usageEvents.testFixtures";
type CoreDailyProviderBucket = CoreRollupSnapshot["buckets"][number];
type AiActionAccumulator = CoreDailyProviderBucket["aiActions"];
function addCount<K>(map: Map<K, number>, key: K, delta: number): void {
  map.set(key, (map.get(key) ?? 0) + delta);
}

function accumulateAiActionRow(byType: AiActionAccumulator, row: CoreUsageEventRow): void {
  if (!row.kind.startsWith("ai_")) return;
  const type = row.kind.slice(3) as AiActionType;
  if (type !== "commit" && type !== "pr" && type !== "conflict") return;
  let entry = byType.get(type);
  if (!entry) {
    entry = { count: 0, providers: new Map(), models: new Map() };
    byType.set(type, entry);
  }
  entry.count += 1;
  if (row.provider) addCount(entry.providers, row.provider, 1);
  if (row.model) addCount(entry.models, row.model, 1);
}

function isGenericMcpName(name: string): boolean {
  const normalized = name
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "");
  return normalized === "mcp" || normalized === "mcptoolcall";
}

function emptyDailyBucket(dayIndex: number, provider: string | null): CoreDailyProviderBucket {
  return {
    dayIndex,
    provider,
    totalThreads: 0,
    modeCounts: new Map(),
    messagesSent: 0,
    goalsSet: 0,
    totalTurns: 0,
    longestTaskMs: 0,
    totalTurnMs: 0,
    hourCounts: new Map(),
    modelCounts: new Map(),
    fastTurns: 0,
    effortTurns: 0,
    effortCounts: new Map(),
    skillCounts: new Map(),
    totalSkillsUsed: 0,
    workflowRuns: 0,
    subagentRuns: 0,
    mcpToolCalls: 0,
    mcpCounts: new Map(),
    aiActions: new Map(),
  };
}

function applyCoreEventRows(
  buckets: Map<string, CoreDailyProviderBucket>,
  rows: Iterable<CoreUsageEventRow>,
  offset: number,
): void {
  for (const row of rows) {
    const dayIndex = localDayIndex(row.ts, offset);
    const key = `${dayIndex}\0${row.provider ?? ""}\0${row.provider === null ? "0" : "1"}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = emptyDailyBucket(dayIndex, row.provider);
      buckets.set(key, bucket);
    }

    switch (row.kind) {
      case "thread_started": {
        bucket.totalThreads++;
        const mode = row.mode === "chat" ? "chat" : "cli";
        addCount(bucket.modeCounts, mode, 1);
        break;
      }
      case "message": {
        bucket.messagesSent++;
        break;
      }
      case "goal": {
        bucket.goalsSet++;
        break;
      }
      case "turn": {
        bucket.totalTurns++;
        const turnMs = Math.max(0, row.value);
        if (turnMs > bucket.longestTaskMs) bucket.longestTaskMs = turnMs;
        bucket.totalTurnMs += turnMs;
        addCount(bucket.hourCounts, localHour(row.ts, offset), 1);
        if (row.model) {
          addCount(bucket.modelCounts, modelKey(row.provider, row.model), 1);
        }
        if (row.fast) bucket.fastTurns++;
        if (row.effort) {
          bucket.effortTurns++;
          addCount(bucket.effortCounts, row.effort, 1);
        }
        break;
      }
      case "skill": {
        const name = row.name?.trim();
        if (!name || name.toLowerCase() === "skill") break;
        addCount(bucket.skillCounts, name, 1);
        bucket.totalSkillsUsed++;
        break;
      }
      case "workflow": {
        bucket.workflowRuns++;
        break;
      }
      case "subagent": {
        if ((row.name ?? "").trim().toLowerCase() === "workflow") bucket.workflowRuns++;
        else bucket.subagentRuns++;
        break;
      }
      case "mcp": {
        const name = row.name?.trim();
        if (!name || isGenericMcpName(name) || isGenericMcpName(mcpServerLabel(name))) break;
        bucket.mcpToolCalls++;
        if (name.toLowerCase() === "codex_apps") break;
        addCount(bucket.mcpCounts, name, 1);
        break;
      }
      default: {
        accumulateAiActionRow(bucket.aiActions, row);
        break;
      }
    }
  }
}

export function buildCoreRollupSnapshot(offset: number): CoreRollupSnapshot {
  const { minId, maxId } = dbQueryUsageEventsBounds();
  const buckets = new Map<string, CoreDailyProviderBucket>();
  applyCoreEventRows(buckets, dbIterateCoreUsageEventsInRange(0, maxId), offset);
  return {
    offset,
    firstRowId: minId,
    lastRowId: maxId,
    accountStats: dbQueryUsageAccountCountsUpTo(maxId).map((row) => [
      row.provider,
      { count: row.count, firstId: row.firstId },
    ]),
    buckets: [...buckets.values()],
  };
}

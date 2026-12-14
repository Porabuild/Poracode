import type { ProfileStatsRequest } from "@/shared/contracts";
import { getProfileDataGeneration } from "../db";

// Keys include client-supplied provider and device filters. Bound the number
// of retained heatmaps even on a quiet host with no new usage events.
const MAX_ENTRIES = 32;
export class StatsCache<T extends { generatedAt: number }> {
  private generation = -1;
  private readonly entries = new Map<string, { result: T; validUntil: number }>();

  private key(req: ProfileStatsRequest, day: number) {
    return JSON.stringify([
      day,
      req.utcOffsetMinutes,
      req.scope ?? "device",
      req.deviceId,
      req.provider,
      req.window ?? "all",
    ]);
  }

  get(req: ProfileStatsRequest, day: number, now: number): T | undefined {
    if (this.generation !== getProfileDataGeneration()) return;
    const key = this.key(req, day);
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    if (now < entry.result.generatedAt || now >= entry.validUntil) return;
    this.entries.set(key, entry);
    return entry.result;
  }

  put(
    req: ProfileStatsRequest,
    day: number,
    generation: number,
    result: T,
    validUntil = Infinity,
  ): T {
    if (generation !== getProfileDataGeneration()) return result;
    if (this.generation !== generation) {
      this.entries.clear();
      this.generation = generation;
    }
    const key = this.key(req, day);
    this.entries.delete(key);
    this.entries.set(key, { result, validUntil });
    if (this.entries.size > MAX_ENTRIES) {
      const oldest = this.entries.keys().next();
      if (!oldest.done) this.entries.delete(oldest.value);
    }
    return result;
  }
}

import type {
  ProfileCoreStats,
  ProfileDevicesResponse,
  ProfileIdentityResponse,
  ProfileStatsRequest,
  ProfileTokenStats,
} from "@/shared/contracts";
import { readDatabaseAsync } from "../db/asyncReads";
import {
  computeNativeProfileCoreStats,
  getCachedProfileCoreStats,
  type CoreStatsProjection,
} from "./coreStats";
import { localDayIndex, statsWindowDays } from "./heatmap";
import { readProfile, setProfileIdentity } from "./identity";
import { bindNativeStorage } from "../db/nativeStorage";
import { getProfileDataGeneration } from "../db";
import {
  computeNativeProfileTokenStats,
  getCachedProfileTokenStats,
  type TokenStatsProjection,
} from "./tokenStats";

/** A generation and database owner identify one immutable snapshot. The
 * native reader handles incremental folding. Share requests across filters
 * without allowing a late response to populate a reopened profile. */
function sharedSnapshot<T>() {
  const snapshots = new WeakMap<object, { key: string; promise: Promise<T> }>();
  return (owner: object, key: string, build: () => Promise<T>) => {
    const last = snapshots.get(owner);
    if (last?.key === key) return last.promise;
    const promise = build().catch((error: unknown) => {
      if (snapshots.get(owner)?.promise === promise) snapshots.delete(owner);
      throw error;
    });
    snapshots.set(owner, { key, promise });
    return promise;
  };
}

/** Share the same native read among overlapping callers, then release it so
 * token projections are refreshed when their earliest future sample arrives. */
function concurrentSnapshot<T>() {
  const snapshots = new WeakMap<object, Map<string, Promise<T>>>();
  return (owner: object, key: string, build: () => Promise<T>) => {
    let byKey = snapshots.get(owner);
    if (!byKey) {
      byKey = new Map();
      snapshots.set(owner, byKey);
    }
    const current = byKey.get(key);
    if (current) return current;
    const promise = build();
    byKey.set(key, promise);
    const release = () => {
      if (byKey?.get(key) === promise) byKey.delete(key);
      if (byKey?.size === 0) snapshots.delete(owner);
    };
    void promise.then(release, release);
    return promise;
  };
}

const coreSnapshot = sharedSnapshot<CoreStatsProjection>();
const tokenSnapshot = concurrentSnapshot<TokenStatsProjection>();

async function profileStats<T, R>(
  req: ProfileStatsRequest,
  nowMs: number,
  read: (owner: object, generation: number) => Promise<T>,
  compute: (
    req: ProfileStatsRequest,
    profile: Awaited<ReturnType<typeof readProfile>>,
    snapshot: T | undefined,
    generation: number,
    generatedAt: number,
  ) => R,
) {
  const owner = bindNativeStorage();
  const generation = getProfileDataGeneration();
  const profile = await readProfile(true);
  const current = owner.assertOwner();
  const local = req.scope === "all" || !req.deviceId || req.deviceId === profile.device.id;
  const snapshot = local ? await read(current, generation) : undefined;
  owner.assertOwner();
  const latest = generation === getProfileDataGeneration() ? profile : await readProfile(true);
  owner.assertOwner();
  return compute(req, latest, snapshot, generation, nowMs);
}

export async function getProfileCoreStats(req: ProfileStatsRequest): Promise<ProfileCoreStats> {
  const offset = req.utcOffsetMinutes;
  const nowMs = Date.now();
  const todayIndex = localDayIndex(nowMs, offset);
  const windowDays = statsWindowDays(req.window);
  return (
    getCachedProfileCoreStats(req, nowMs) ??
    profileStats(
      req,
      nowMs,
      (owner, generation) =>
        coreSnapshot(
          owner,
          JSON.stringify([generation, offset, todayIndex, windowDays, req.provider]),
          () =>
            readDatabaseAsync("profileCoreStats", [offset, todayIndex, windowDays, req.provider]),
        ),
      computeNativeProfileCoreStats,
    )
  );
}

export async function getProfileTokenStats(req: ProfileStatsRequest): Promise<ProfileTokenStats> {
  const offset = req.utcOffsetMinutes;
  const nowMs = Date.now();
  const today = localDayIndex(nowMs, offset);
  const windowDays = statsWindowDays(req.window);
  return (
    getCachedProfileTokenStats(req, nowMs) ??
    profileStats(
      req,
      nowMs,
      (owner, generation) =>
        tokenSnapshot(
          owner,
          JSON.stringify([generation, offset, today, windowDays, req.provider]),
          () =>
            readDatabaseAsync("profileTokenStats", [
              offset,
              today,
              windowDays,
              req.provider,
              nowMs,
            ]),
        ),
      computeNativeProfileTokenStats,
    )
  );
}

export async function getProfileDevicesResponse(): Promise<ProfileDevicesResponse> {
  const { devices, device } = await readProfile();
  return { devices, currentDeviceId: device.id };
}

export async function getProfileIdentityResponse(): Promise<ProfileIdentityResponse> {
  const { identity, device } = await readProfile();
  return { identity, device };
}
export { setProfileIdentity as setProfileIdentityResponse };

import { afterEach, describe, expect, it, vi } from "vitest";
import { readDatabaseAsync } from "../db/asyncReads";
import { computeNativeProfileCoreStats } from "./coreStats";
import { computeNativeProfileTokenStats } from "./tokenStats";
import { getProfileCoreStats, getProfileTokenStats } from "./index";

vi.mock("../db/asyncReads", () => ({ readDatabaseAsync: vi.fn<typeof readDatabaseAsync>() }));
vi.mock("../db", () => ({ getProfileDataGeneration: () => 0 }));
vi.mock("../db/nativeStorage", () => {
  const owner = {};
  return { bindNativeStorage: () => ({ assertOwner: () => owner }) };
});
vi.mock("./identity", () => ({
  readProfile: async () => ({ device: { id: "local" } }),
  setProfileIdentity: vi.fn<typeof import("./identity").setProfileIdentity>(),
}));
vi.mock("./coreStats", () => ({
  getCachedProfileCoreStats: () => undefined,
  computeNativeProfileCoreStats:
    vi.fn<typeof import("./coreStats").computeNativeProfileCoreStats>(),
}));
vi.mock("./tokenStats", () => ({
  getCachedProfileTokenStats: () => undefined,
  computeNativeProfileTokenStats:
    vi.fn<typeof import("./tokenStats").computeNativeProfileTokenStats>(),
}));

afterEach(() => vi.clearAllMocks());

describe.each([
  {
    name: "core",
    load: getProfileCoreStats,
    compute: computeNativeProfileCoreStats,
    snapshot: { offset: 0, firstRowId: 0, lastRowId: 0, accountStats: [], buckets: [] },
  },
  {
    name: "tokens",
    load: getProfileTokenStats,
    compute: computeNativeProfileTokenStats,
    snapshot: {} as import("./tokenStats").TokenStatsProjection,
  },
])("profile $name worker failures", ({ load, compute, snapshot }) => {
  it("shares a refusal without scanning on the owner and permits a later retry", async () => {
    const pending = Promise.withResolvers<never>();
    vi.mocked(readDatabaseAsync).mockReturnValueOnce(pending.promise);
    const requests = [load({ utcOffsetMinutes: 0 }), load({ utcOffsetMinutes: 0 })];
    const error = new Error("database read deadline exceeded");
    const results = Promise.allSettled(requests);
    pending.reject(error);
    expect(await results).toEqual([
      { status: "rejected", reason: error },
      { status: "rejected", reason: error },
    ]);
    expect(readDatabaseAsync).toHaveBeenCalledTimes(1);
    expect(compute).not.toHaveBeenCalled();

    vi.mocked(readDatabaseAsync).mockResolvedValueOnce(snapshot as never);
    await load({ utcOffsetMinutes: 0 });
    expect(readDatabaseAsync).toHaveBeenCalledTimes(2);
    expect(compute).toHaveBeenCalledTimes(1);
  });
});

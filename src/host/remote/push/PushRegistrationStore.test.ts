import { useNativeRemoteProfile } from "../nativeRemoteProfile.testFixtures";
import { readFileSync, writeFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import {
  PUSH_REGISTRATIONS_FILE_FORMAT_VERSION,
  PushRegistrationStore,
  pushRegistrationsFilePath,
} from "./PushRegistrationStore";

const routeA = {
  version: 1 as const,
  clientConnectionId: "11111111-1111-4111-8111-111111111111",
  desktopId: "shared-desktop",
};

const routeB = {
  ...routeA,
  clientConnectionId: "22222222-2222-4222-8222-222222222222",
};

describe("PushRegistrationStore", () => {
  const profileDir = useNativeRemoteProfile();
  let dir: string;
  beforeEach(() => {
    dir = profileDir();
  });
  async function openStore() {
    const store = new PushRegistrationStore(dir);
    await store.initialize();
    return Object.assign(store, {
      get: (id: string, route?: typeof routeA) =>
        store
          .list()
          .find(
            (row) =>
              row.deviceId === id && row.routing?.clientConnectionId === route?.clientConnectionId,
          ),
    });
  }

  it("merges partial upserts, preserving absent token fields", async () => {
    const store = await openStore();
    await store.upsert({ deviceId: "device-1234", platform: "ios", deviceToken: "dev-a" });
    await store.upsert({ deviceId: "device-1234", platform: "ios", pushToStartToken: "pts-b" });
    await store.upsert({
      deviceId: "device-1234",
      platform: "ios",
      activityTokens: { act1: "tok1" },
    });

    const record = store.get("device-1234");
    expect(record).toMatchObject({
      deviceId: "device-1234",
      deviceToken: "dev-a",
      pushToStartToken: "pts-b",
      activityTokens: { act1: "tok1" },
    });
  });

  it("merges activityTokens per-activity without dropping others", async () => {
    const store = await openStore();
    await store.upsert({ deviceId: "device-1234", platform: "ios", activityTokens: { a: "1" } });
    await store.upsert({ deviceId: "device-1234", platform: "ios", activityTokens: { b: "2" } });
    expect(store.get("device-1234")?.activityTokens).toEqual({ a: "1", b: "2" });
  });

  it("removeToken prunes a single token and drops empty records", async () => {
    const store = await openStore();
    await store.upsert({
      deviceId: "device-1234",
      platform: "ios",
      deviceToken: "dev-a",
      activityTokens: { a: "1" },
    });
    await store.removeToken(store.get("device-1234")!, { kind: "activity", activityId: "a" });
    expect(store.get("device-1234")?.activityTokens).toEqual({});
    expect(store.get("device-1234")?.deviceToken).toBe("dev-a");

    await store.removeToken(store.get("device-1234")!, { kind: "device" });
    // No tokens left -> record removed entirely.
    expect(store.get("device-1234")).toBeUndefined();
  });

  it("persists across instances (round-trip)", async () => {
    const store = await openStore();
    await store.upsert({
      deviceId: "device-1234",
      platform: "ios",
      deviceToken: "dev-a",
      appVersion: "1.2.3",
    });

    const reopened = await openStore();
    const record = reopened.get("device-1234");
    expect(record).toMatchObject({
      deviceId: "device-1234",
      deviceToken: "dev-a",
      appVersion: "1.2.3",
      activityTokens: {},
      updatedAt: expect.any(Number),
    });
  });

  it("remove deletes the whole device record", async () => {
    const store = await openStore();
    await store.upsert({ deviceId: "device-1234", platform: "ios", deviceToken: "dev-a" });
    await store.remove("device-1234");
    expect(store.list()).toEqual([]);
  });

  it("persists and prunes a web Push API subscription", async () => {
    const store = await openStore();
    const webPushSubscription = {
      endpoint: "https://web.push.apple.com/subscription-1",
      expirationTime: null,
      keys: { p256dh: "key-1", auth: "auth-1" },
    };
    await store.upsert({
      deviceId: "browser-1234",
      platform: "web",
      webPushSubscription,
      webAppBasePath: "/app",
    });

    expect((await openStore()).get("browser-1234")).toMatchObject({
      platform: "web",
      webPushSubscription,
      webAppBasePath: "/app",
    });
    await store.removeToken(store.get("browser-1234")!, { kind: "web" });
    expect(store.get("browser-1234")).toBeUndefined();
  });

  it("does not preserve native credentials across a platform change", async () => {
    const store = await openStore();
    await store.upsert({ deviceId: "device-1234", platform: "ios", deviceToken: "apns-token" });
    await store.upsert({
      deviceId: "device-1234",
      platform: "web",
      webPushSubscription: {
        endpoint: "https://web.push.apple.com/subscription-1",
        expirationTime: null,
        keys: { p256dh: "key-1", auth: "auth-1" },
      },
      webAppBasePath: "/",
    });

    expect(store.get("device-1234")).not.toHaveProperty("deviceToken");
  });

  it("stores two routed hosts independently even when device/desktop ids match", async () => {
    const store = await openStore();
    await store.upsert({
      deviceId: "device-1234",
      platform: "android",
      deviceToken: "token-a",
      routing: routeA,
    });
    await store.upsert({
      deviceId: "device-1234",
      platform: "android",
      deviceToken: "token-b",
      routing: routeB,
    });

    expect(store.list()).toHaveLength(2);
    expect(store.get("device-1234", routeA)?.deviceToken).toBe("token-a");
    expect(store.get("device-1234", routeB)?.deviceToken).toBe("token-b");

    await store.remove("device-1234", routeA);
    expect(store.get("device-1234", routeA)).toBeUndefined();
    expect(store.get("device-1234", routeB)?.deviceToken).toBe("token-b");
  });

  it("migrates a legacy unversioned file and writes the current format", async () => {
    writeFileSync(
      pushRegistrationsFilePath(dir),
      JSON.stringify({
        registrations: [
          {
            deviceId: "device-legacy",
            platform: "ios",
            deviceToken: "legacy-token",
            activityTokens: {},
            updatedAt: 7,
          },
        ],
      }),
      { mode: 0o600 },
    );
    const store = await openStore();
    expect(store.get("device-legacy")?.deviceToken).toBe("legacy-token");

    await store.upsert({ deviceId: "device-new", platform: "ios", deviceToken: "new-token" });
    const persisted = JSON.parse(readFileSync(pushRegistrationsFilePath(dir), "utf8")) as {
      formatVersion: number;
      registrations: unknown[];
    };
    expect(persisted.formatVersion).toBe(PUSH_REGISTRATIONS_FILE_FORMAT_VERSION);
    expect(persisted.registrations).toHaveLength(2);
  });

  it("migrates format v1 and persists native alert preferences in format v2", async () => {
    writeFileSync(
      pushRegistrationsFilePath(dir),
      JSON.stringify({
        formatVersion: 1,
        registrations: [
          {
            deviceId: "device-legacy",
            platform: "ios",
            deviceToken: "legacy-token",
            activityTokens: {},
            routing: routeA,
            updatedAt: 7,
          },
        ],
      }),
      { mode: 0o600 },
    );
    const store = await openStore();
    expect(store.get("device-legacy", routeA)?.deviceToken).toBe("legacy-token");

    const alertPreferences = {
      sound: false,
      statuses: { done: false, needsAttention: true, error: true },
    };
    await store.upsert({
      deviceId: "device-legacy",
      platform: "ios",
      routing: routeA,
      alertPreferences,
    });
    expect((await openStore()).get("device-legacy", routeA)?.alertPreferences).toEqual(
      alertPreferences,
    );
    const persisted = JSON.parse(readFileSync(pushRegistrationsFilePath(dir), "utf8")) as {
      formatVersion: number;
    };
    expect(persisted.formatVersion).toBe(2);
  });

  it("does not overwrite a future registration-file format", async () => {
    const path = pushRegistrationsFilePath(dir);
    const future = '{"formatVersion":99,"registrations":[{"secret":"keep"}]}\n';
    writeFileSync(path, future, { mode: 0o600 });
    const store = await openStore();

    await expect(
      store.upsert({ deviceId: "device-1234", platform: "ios", deviceToken: "token" }),
    ).rejects.toThrow(/newer format/);
    expect(readFileSync(path, "utf8")).toBe(future);
  });

  it("upgrading a legacy install to routed identity avoids duplicate delivery", async () => {
    const store = await openStore();
    await store.upsert({ deviceId: "device-1234", platform: "ios", deviceToken: "legacy-token" });
    await store.upsert({
      deviceId: "device-1234",
      platform: "ios",
      deviceToken: "routed-token",
      routing: routeA,
    });

    expect(store.list()).toHaveLength(1);
    expect(store.get("device-1234", routeA)?.deviceToken).toBe("routed-token");
  });

  it("getExact returns only the identical routed identity, with no fallback", async () => {
    const store = await openStore();
    await store.upsert({
      deviceId: "device-1234",
      platform: "ios",
      deviceToken: "token-a",
      routing: routeA,
    });

    const sent = store.list()[0]!;
    expect(store.getExact(sent)).toMatchObject({ deviceToken: "token-a" });
    // Same clientConnectionId storage key, different desktop: identity mismatch.
    expect(
      store.getExact({ ...sent, routing: { ...routeA, desktopId: "other-desktop" } }),
    ).toBeUndefined();
    // An unrouted snapshot must not fall through to the routed entry.
    const { routing: _routing, ...unroutedSent } = sent;
    expect(store.getExact(unroutedSent)).toBeUndefined();
  });

  it("preserves a malformed registrations file on failed upsert", async () => {
    const path = pushRegistrationsFilePath(dir);
    writeFileSync(path, "{ truncated", { mode: 0o600 });
    const store = await openStore();

    expect(store.list()).toEqual([]);
    await expect(
      store.upsert({ deviceId: "device-1234", platform: "ios", deviceToken: "token" }),
    ).rejects.toThrow(/malformed/);
    expect(readFileSync(path, "utf8")).toBe("{ truncated");
  });
});

import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CURSOR_API_KEY_EXCHANGE_ENDPOINT,
  CURSOR_PERIOD_USAGE_ENDPOINT,
  CURSOR_PLAN_INFO_ENDPOINT,
  type HostPort,
  type OAuthToken,
  type UsageSnapshot,
} from "@poracode/agents-usage";
import type { SupervisorEvent } from "@/shared/ipc";
import type { SharedSettings } from "@/shared/settings";
import { grokProfileHomePath } from "../agents/grok/profile";
import { createGrokUsageProfileSource } from "../agents/grok/usageProfiles";
import { createMuseUsageProfileSource } from "../agents/muse/usageProfiles";
import type { LocalUsageCollector } from "./localUsageCollectors";
import type { UsageProfileSource } from "./usageProfileTypes";
import { createUsageProfileSourceReader } from "./usageProfileRegistry";
import { UsageService } from "./usageService";
import { createNodeHttpClient } from "./usageHttpClient";

const NOW = 1_700_000_000_000;

/**
 * Stub the supervisor-local collectors so unit tests never touch disk or spawn a
 * process (opencode reads SQLite, antigravity invokes `agy -p /usage`). Each
 * returns auth-missing.
 */
function stubLocalCollectors(): LocalUsageCollector[] {
  const stub = (id: string): LocalUsageCollector => ({
    id,
    collect: (nowMs): Promise<UsageSnapshot> =>
      Promise.resolve({ providerId: id, status: "auth-missing", windows: [], fetchedAt: nowMs }),
  });
  return [stub("opencode"), stub("antigravity"), stub("fx")];
}

const CLAUDE_BODY = JSON.stringify({
  five_hour: { utilization: 0.4, resets_at: "2026-05-29T12:00:00Z" },
  seven_day: { utilization: 0.1 },
});

/**
 * Provider-owned sources are real by default, but Muse's reads the installed
 * CLI. Generic service tests must never spawn it, so its runner is stubbed
 * here while every other provider keeps its production registration.
 */
function stubProfileSources(): (
  settings: SharedSettings,
  host: HostPort,
) => readonly UsageProfileSource[] {
  const reader = createUsageProfileSourceReader({ activeWslDistros: () => [] });
  const stubMuse = createMuseUsageProfileSource({
    activeWslDistros: () => [],
    deps: {
      resolveNativeExecutable: async () => undefined,
      activeWslDistros: () => [],
      resolveWslExecutable: async () => undefined,
      readCliAccountIdentity: async () => "{}",
      readWslAccountIdentity: async () => "{}",
      run: async () => ({ ok: false, stdout: "", stderr: "" }),
    },
  });
  return (settings, host) => [
    ...reader(settings, host).filter(
      (source) => !source.collectors.some((collector) => collector.providerId === "muse"),
    ),
    stubMuse,
  ];
}

function makeHost(tokens: Record<string, OAuthToken | undefined>): HostPort {
  return {
    now: () => NOW,
    credentials: {
      getOAuthToken: (id) => Promise.resolve(tokens[id]),
      getSecret: () => Promise.resolve(undefined),
    },
    http: {
      request: () => Promise.resolve({ status: 200, headers: {}, body: CLAUDE_BODY }),
    },
  };
}

const cachePaths: string[] = [];
function tempCachePath(): string {
  const path = join(tmpdir(), `poracode-usage-test-${process.pid}-${cachePaths.length}.json`);
  cachePaths.push(path);
  return path;
}

afterEach(() => {
  for (const path of cachePaths.splice(0)) {
    try {
      rmSync(path, { force: true, recursive: true });
    } catch {
      // ignore
    }
  }
});

describe("UsageService", () => {
  it("aborts an in-flight local collection on stop and commits no late result", async () => {
    let seenSignal: AbortSignal | undefined;
    let finish!: (snapshot: UsageSnapshot) => void;
    const collect = vi.fn<LocalUsageCollector["collect"]>(
      (nowMs, _host, signal) =>
        new Promise<UsageSnapshot>((resolve) => {
          seenSignal = signal;
          finish = resolve;
          signal?.addEventListener(
            "abort",
            () =>
              resolve({
                providerId: "antigravity",
                status: "app-not-running",
                windows: [],
                fetchedAt: nowMs,
              }),
            { once: true },
          );
        }),
    );
    const service = new UsageService({
      emit: () => {},
      cachePath: tempCachePath(),
      providerIds: ["antigravity"],
      profileSources: () => [],
      localCollectors: [{ id: "antigravity", collect }],
    });

    try {
      const refresh = service.refreshProviderUsage({ providerIds: ["antigravity"] });
      await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce());
      service.stop();
      finish({
        providerId: "antigravity",
        status: "ok",
        windows: [{ id: "antigravity:gemini:weekly", label: "Gemini · Weekly", usedPercent: 1 }],
        fetchedAt: NOW,
      });

      await expect(refresh).resolves.toEqual({ snapshots: [], fromCache: false });
      expect(seenSignal?.aborted).toBe(true);
      expect((await service.getProviderUsage({})).snapshots).toEqual([]);
    } finally {
      service.stop();
    }
  });

  it("publishes successful startup usage after a transient connection failure", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError("fetch failed", { cause: { code: "ECONNRESET" } }))
      .mockResolvedValueOnce(new Response(CLAUDE_BODY, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const events: SupervisorEvent[] = [];
    let collected!: () => void;
    const ready = new Promise<void>((resolve) => {
      collected = resolve;
    });
    const service = new UsageService({
      emit: (event) => {
        events.push(event);
        if (event.type === "provider-usage-all") collected();
      },
      cachePath: tempCachePath(),
      host: { ...makeHost({ claude: { accessToken: "fixture" } }), http: createNodeHttpClient() },
      providerIds: ["claude"],
      profileSources: () => [],
      localCollectors: [],
    });
    try {
      expect(await service.getProviderUsage({})).toEqual({ snapshots: [], fromCache: false });
      await ready;
      const result = await service.getProviderUsage({});
      expect(result.snapshots).toMatchObject([{ providerId: "claude", status: "ok" }]);
      expect(result.snapshots[0]?.windows).toHaveLength(2);
      expect(events.filter((event) => event.type === "provider-usage")).toMatchObject([
        { snapshot: { providerId: "claude", status: "ok" } },
      ]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      service.stop();
      vi.unstubAllGlobals();
    }
  });

  it.each([4, 6, 7, 8, 9, 10, 11, 12, 14, 15, 18])(
    "discards snapshots from obsolete collector cache version %i",
    async (version) => {
      const cachePath = tempCachePath();
      writeFileSync(
        cachePath,
        JSON.stringify({
          version,
          snapshots: [
            {
              providerId: "cursor",
              status: "ok",
              windows: [{ id: "cursor-auto", label: "Auto + Composer", usedPercent: 34 }],
              fetchedAt: NOW,
            },
          ],
        }),
      );
      const service = new UsageService({
        emit: () => {},
        cachePath,
        host: makeHost({}),
        localCollectors: stubLocalCollectors(),
        profileSources: stubProfileSources(),
      });

      const result = await service.getProviderUsage({ providerIds: ["cursor"] });
      expect(result.fromCache).toBe(false);
      expect(result.snapshots).toEqual([]);
    },
  );

  it("discards pre-upgrade Antigravity cloud quota when no live source is available", async () => {
    const cachePath = tempCachePath();
    writeFileSync(
      cachePath,
      JSON.stringify({
        version: 19,
        snapshots: [
          {
            providerId: "antigravity",
            status: "ok",
            windows: [
              { id: "antigravity:gemini:weekly", label: "Gemini · Weekly", usedPercent: 34 },
            ],
            fetchedAt: NOW,
          },
        ],
      }),
    );
    const local: UsageSnapshot = {
      providerId: "antigravity",
      status: "app-not-running",
      windows: [],
      fetchedAt: NOW,
    };
    const service = new UsageService({
      emit: () => {},
      cachePath,
      host: makeHost({}),
      providerIds: ["antigravity"],
      localCollectors: [{ id: "antigravity", collect: async () => local }],
      profileSources: () => [],
    });
    try {
      expect(await service.getProviderUsage({ providerIds: ["antigravity"] })).toEqual({
        snapshots: [],
        fromCache: false,
      });
      const refreshed = await service.refreshProviderUsage({
        providerIds: ["antigravity"],
        force: true,
      });
      expect(refreshed.snapshots).toEqual([local]);
      expect(JSON.parse(readFileSync(cachePath, "utf8"))).toMatchObject({
        version: 20,
        snapshots: [local],
      });
    } finally {
      service.stop();
    }
  });

  it.each([12, 13, 14])("recollects windows instead of serving a v%s snapshot", async (version) => {
    const cachePath = tempCachePath();
    writeFileSync(
      cachePath,
      JSON.stringify({
        version,
        snapshots: [{ providerId: "fixture", status: "ok", windows: [], fetchedAt: NOW }],
      }),
    );
    const fresh: UsageSnapshot = {
      providerId: "fixture",
      status: "ok",
      windows: [{ id: "weekly", label: "Weekly", usedPercent: 0 }],
      fetchedAt: NOW,
    };
    const service = new UsageService({
      emit: () => {},
      cachePath,
      host: makeHost({}),
      providerIds: ["fixture"],
      localCollectors: [{ id: "fixture", collect: async () => fresh }],
    });
    expect(await service.getProviderUsage({})).toEqual({ snapshots: [], fromCache: false });
    expect((await service.refreshProviderUsage({ force: true })).snapshots).toEqual([fresh]);
    expect(JSON.parse(readFileSync(cachePath, "utf8"))).toMatchObject({
      version: 20,
      snapshots: [fresh],
    });
    service.stop();
  });

  it("recollects a v15 balance-only Devin snapshot with an exhausted weekly quota", async () => {
    const cachePath = tempCachePath();
    writeFileSync(
      cachePath,
      JSON.stringify({
        version: 15,
        snapshots: [
          {
            providerId: "devin",
            status: "ok",
            plan: "Max",
            windows: [],
            credits: { balance: -0.238996, currency: "USD" },
            fetchedAt: NOW,
          },
        ],
      }),
    );
    const service = new UsageService({
      emit: () => {},
      cachePath,
      host: {
        ...makeHost({ devin: { accessToken: "fixture" } }),
        http: {
          request: async () => ({
            status: 200,
            headers: {},
            body: JSON.stringify({
              userStatus: {
                planStatus: {
                  planInfo: { planName: "Max", hideDailyQuota: true },
                  weeklyQuotaResetAtUnix: "1800000000",
                  overageBalanceMicros: "-238996",
                },
              },
            }),
          }),
        },
      },
      providerIds: ["devin"],
      profileSources: () => [],
      localCollectors: [],
    });
    try {
      expect(await service.getProviderUsage({ providerIds: ["devin"] })).toEqual({
        snapshots: [],
        fromCache: false,
      });
      const refreshed = await service.refreshProviderUsage({ providerIds: ["devin"], force: true });
      expect(refreshed.snapshots).toMatchObject([
        {
          providerId: "devin",
          windows: [{ id: "weekly", usedPercent: 100, resetsAt: 1800000000000 }],
          credits: { balance: -0.238996, currency: "USD" },
        },
      ]);
      expect(refreshed.ringLayouts).toEqual({ devin: { outerWindowId: "weekly" } });
    } finally {
      service.stop();
    }
  });

  it("refresh defaults to Claude and Codex only, emits per-provider then a terminal event", async () => {
    const events: SupervisorEvent[] = [];
    const service = new UsageService({
      emit: (event) => events.push(event),
      cachePath: tempCachePath(),
      host: makeHost({ claude: { accessToken: "tok" } }),
      localCollectors: stubLocalCollectors(),
    });

    const result = await service.refreshProviderUsage({});
    expect(result.fromCache).toBe(false);
    expect(result.snapshots.map((s) => s.providerId).sort()).toEqual(["claude", "codex"]);

    const claude = result.snapshots.find((s) => s.providerId === "claude");
    expect(claude?.status).toBe("ok");
    expect(claude?.windows.find((w) => w.id === "session-5h")?.usedPercent).toBe(0.4);
    // No token → auth-missing, no endpoint hit.
    expect(result.snapshots.find((s) => s.providerId === "codex")?.status).toBe("auth-missing");

    const perProvider = events.filter((e) => e.type === "provider-usage");
    const terminal = events.filter((e) => e.type === "provider-usage-all");
    expect(perProvider).toHaveLength(result.snapshots.length);
    expect(terminal).toHaveLength(1);
  });

  it("keeps all providers enabled for existing settings with no usage opt-outs", async () => {
    const settingsPath = tempCachePath();
    writeFileSync(settingsPath, JSON.stringify({ usage: { autoRefresh: true } }), "utf8");
    const service = new UsageService({
      emit: () => {},
      cachePath: tempCachePath(),
      settingsPath,
      host: makeHost({ claude: { accessToken: "tok" } }),
      localCollectors: stubLocalCollectors(),
    });

    const result = await service.refreshProviderUsage({});

    expect(result.snapshots.map((s) => s.providerId).sort()).toEqual([
      "antigravity",
      "claude",
      "codex",
      "commandcode",
      "copilot",
      "cursor",
      "devin",
      "factory",
      "fx",
      "gemini",
      "grok",
      "kimi",
      "muse",
      "opencode",
      "qoder",
      "qwen",
      "zai",
    ]);
  });

  it("getProviderUsage returns cached snapshots after a refresh", async () => {
    const service = new UsageService({
      emit: () => {},
      cachePath: tempCachePath(),
      host: makeHost({ claude: { accessToken: "tok" } }),
      localCollectors: stubLocalCollectors(),
    });
    await service.refreshProviderUsage({});
    const cached = await service.getProviderUsage({ providerIds: ["claude"] });
    expect(cached.snapshots).toHaveLength(1);
    expect(cached.snapshots[0]?.providerId).toBe("claude");
  });

  it("hides estimated local cost unless the setting is enabled", async () => {
    const settingsPath = tempCachePath();
    writeFileSync(settingsPath, JSON.stringify({ usage: { showEstimatedCost: false } }), "utf8");
    const localCollectors: LocalUsageCollector[] = [
      {
        id: "antigravity",
        collect: async (nowMs) => ({
          providerId: "antigravity",
          status: "ok",
          windows: [],
          cost: { currency: "USD", amount: 1, period: "30d", estimated: true },
          tokens: { total: 100, input: 90, output: 10, period: "30d" },
          fetchedAt: nowMs,
        }),
      },
    ];
    const service = new UsageService({
      emit: () => {},
      cachePath: tempCachePath(),
      settingsPath,
      host: makeHost({}),
      providerIds: ["antigravity"],
      localCollectors,
    });

    const hidden = await service.refreshProviderUsage({});
    expect(hidden.snapshots[0]?.cost).toBeUndefined();
    expect(hidden.snapshots[0]?.tokens?.total).toBe(100);

    writeFileSync(settingsPath, JSON.stringify({ usage: { showEstimatedCost: true } }), "utf8");
    const visible = await service.refreshProviderUsage({});
    expect(visible.snapshots[0]?.cost?.amount).toBe(1);

    // Toggling visibility takes effect immediately from the in-memory cache.
    writeFileSync(settingsPath, JSON.stringify({ usage: { showEstimatedCost: false } }), "utf8");
    const cached = await service.getProviderUsage({ providerIds: ["antigravity"] });
    expect(cached.snapshots).toHaveLength(1);
    expect(cached.snapshots[0]?.cost).toBeUndefined();

    writeFileSync(settingsPath, JSON.stringify({ usage: { showEstimatedCost: true } }), "utf8");
    const reenabled = await service.getProviderUsage({ providerIds: ["antigravity"] });
    expect(reenabled.snapshots[0]?.cost?.amount).toBe(1);
  });

  it("does not trigger cache-read refreshes inside the 2-minute rate-limit floor", async () => {
    let now = NOW;
    let calls = 0;
    const host: HostPort = {
      now: () => now,
      credentials: {
        getOAuthToken: (id) =>
          Promise.resolve(id === "claude" ? { accessToken: "tok" } : undefined),
        getSecret: () => Promise.resolve(undefined),
      },
      http: {
        request: () => {
          calls += 1;
          return Promise.resolve({ status: 200, headers: {}, body: CLAUDE_BODY });
        },
      },
    };
    const service = new UsageService({
      emit: () => {},
      cachePath: tempCachePath(),
      host,
      profileSources: stubProfileSources(),
    });
    await service.refreshProviderUsage({ providerIds: ["claude"] });
    const afterRefresh = calls;

    now += 119_999;
    await service.getProviderUsage({ providerIds: ["claude"] });
    expect(calls).toBe(afterRefresh);

    now += 1;
    await service.getProviderUsage({ providerIds: ["claude"] });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toBe(afterRefresh);
    // The host default is five minutes, not the two-minute rate-limit floor.
    now += 3 * 60_000;
    await service.getProviderUsage({ providerIds: ["claude"] });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toBeGreaterThan(afterRefresh);
  });

  it("emits all cached snapshots after a targeted refresh", async () => {
    const events: SupervisorEvent[] = [];
    const service = new UsageService({
      emit: (event) => events.push(event),
      cachePath: tempCachePath(),
      host: makeHost({
        claude: { accessToken: "claude-token" },
        codex: { accessToken: "codex-token" },
      }),
    });

    await service.refreshProviderUsage({ providerIds: ["claude"] });
    await service.refreshProviderUsage({ providerIds: ["codex"] });

    const terminalEvents = events.filter((e) => e.type === "provider-usage-all");
    expect(
      terminalEvents
        .at(-1)
        ?.snapshots.map((s) => s.providerId)
        .sort(),
    ).toEqual(["claude", "codex"]);
  });

  it("re-fetches on every refresh (does not pin the first result)", async () => {
    let calls = 0;
    const host: HostPort = {
      now: () => NOW,
      credentials: {
        getOAuthToken: (id) =>
          Promise.resolve(id === "claude" ? { accessToken: "tok" } : undefined),
        getSecret: () => Promise.resolve(undefined),
      },
      http: {
        request: () => {
          calls += 1;
          return Promise.resolve({ status: 200, headers: {}, body: CLAUDE_BODY });
        },
      },
    };
    const service = new UsageService({
      emit: () => {},
      cachePath: tempCachePath(),
      host,
      localCollectors: stubLocalCollectors(),
      profileSources: stubProfileSources(),
    });
    await service.refreshProviderUsage({});
    const afterFirst = calls;
    expect(afterFirst).toBeGreaterThan(0);
    await service.refreshProviderUsage({});
    expect(calls).toBeGreaterThan(afterFirst);
  });

  it("ignores unknown provider ids", async () => {
    const service = new UsageService({
      emit: () => {},
      cachePath: tempCachePath(),
      host: makeHost({}),
      profileSources: stubProfileSources(),
    });
    const result = await service.refreshProviderUsage({ providerIds: ["ghost"] });
    expect(result.snapshots).toHaveLength(0);
  });

  it("force refresh drains an in-flight collection then recollects with new credentials", async () => {
    let secret: string | undefined;
    let releaseFirst: (() => void) | undefined;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let collectCalls = 0;
    const localCollectors: LocalUsageCollector[] = [
      {
        id: "opencode",
        collect: async (nowMs) => {
          collectCalls += 1;
          // First collection started before the key was stored; hold it open so
          // a concurrent force refresh must wait rather than join its result.
          if (collectCalls === 1) {
            await firstGate;
            // Snapshot the credential at the start of the first collect so a
            // mid-flight key paste is not retroactively applied.
            return {
              providerId: "opencode",
              status: "auth-missing",
              windows: [],
              fetchedAt: nowMs,
            };
          }
          return secret
            ? {
                providerId: "opencode",
                status: "ok",
                plan: "Go",
                windows: [{ id: "weekly", label: "Weekly", usedPercent: 10, resetsAt: nowMs + 1 }],
                fetchedAt: nowMs,
              }
            : {
                providerId: "opencode",
                status: "auth-missing",
                windows: [],
                fetchedAt: nowMs,
              };
        },
      },
    ];
    const service = new UsageService({
      emit: () => {},
      cachePath: tempCachePath(),
      host: makeHost({}),
      providerIds: ["opencode"],
      localCollectors,
    });

    const stale = service.refreshProviderUsage({ providerIds: ["opencode"] });
    // Let the stale collection reach the credential gate.
    await new Promise((resolve) => setTimeout(resolve, 0));
    secret = "sk-live";
    const forced = service.refreshProviderUsage({ providerIds: ["opencode"], force: true });
    releaseFirst?.();

    const staleResult = await stale;
    const forcedResult = await forced;
    expect(staleResult.snapshots[0]?.status).toBe("auth-missing");
    expect(forcedResult.snapshots[0]?.status).toBe("ok");
    expect(collectCalls).toBe(2);
  });

  it("auto-refreshes each provider on its own per-provider cadence", async () => {
    let now = NOW;
    const settingsPath = tempCachePath();
    writeFileSync(
      settingsPath,
      JSON.stringify({
        usage: {
          autoRefresh: true,
          refreshIntervalMinutes: 10,
          providerRefreshIntervals: { claude: 2 },
        },
      }),
      "utf8",
    );
    const host: HostPort = {
      now: () => now,
      credentials: {
        getOAuthToken: (id) =>
          Promise.resolve(
            id === "claude" || id === "codex" ? { accessToken: `${id}-tok` } : undefined,
          ),
        getSecret: () => Promise.resolve(undefined),
      },
      http: {
        request: () => Promise.resolve({ status: 200, headers: {}, body: CLAUDE_BODY }),
      },
    };
    const service = new UsageService({
      emit: () => {},
      cachePath: tempCachePath(),
      settingsPath,
      host,
      providerIds: ["claude", "codex"],
    });

    // Seed both snapshots at NOW.
    await service.refreshProviderUsage({});

    // +2min: only Claude (2-min override) is due; Codex (10-min default) is not.
    now = NOW + 2 * 60_000;
    expect(await service.refreshDueProviders()).toEqual(["claude"]);

    // +10min: both are due — Claude again on its faster clock, Codex for the first time.
    now = NOW + 10 * 60_000;
    expect((await service.refreshDueProviders()).sort()).toEqual(["claude", "codex"]);
  });

  it("auto-refresh respects the global off switch even with per-provider intervals", async () => {
    const settingsPath = tempCachePath();
    writeFileSync(
      settingsPath,
      JSON.stringify({
        usage: { autoRefresh: false, providerRefreshIntervals: { claude: 2 } },
      }),
      "utf8",
    );
    const service = new UsageService({
      emit: () => {},
      cachePath: tempCachePath(),
      settingsPath,
      host: makeHost({ claude: { accessToken: "tok" } }),
      providerIds: ["claude", "codex"],
    });
    expect(await service.refreshDueProviders()).toEqual([]);
    await service.getProviderUsage({});
    expect(await service.refreshDueProviders()).toEqual([]);
  });

  it("manual-only stale reads never collect, while an explicit force refresh remains authorized", async () => {
    const settingsPath = tempCachePath();
    writeFileSync(
      settingsPath,
      JSON.stringify({ usage: { autoRefresh: false, providerRefreshIntervals: { fixture: 2 } } }),
    );
    const collect = vi.fn<LocalUsageCollector["collect"]>(
      async (now: number): Promise<UsageSnapshot> => ({
        providerId: "fixture",
        status: "ok",
        windows: [],
        fetchedAt: now,
      }),
    );
    const cachePath = tempCachePath();
    writeFileSync(
      cachePath,
      JSON.stringify({
        version: 20,
        snapshots: [{ providerId: "fixture", status: "ok", windows: [], fetchedAt: NOW - 600_000 }],
      }),
    );
    const service = new UsageService({
      emit: () => {},
      cachePath,
      settingsPath,
      host: makeHost({}),
      providerIds: ["fixture"],
      localCollectors: [{ id: "fixture", collect }],
    });
    expect((await service.getProviderUsage({})).snapshots[0]?.fetchedAt).toBe(NOW - 600_000);
    await service.getProviderUsage({ providerIds: ["fixture"] });
    expect(await service.refreshDueProviders()).toEqual([]);
    expect(collect).not.toHaveBeenCalled();
    await service.refreshProviderUsage({ providerIds: ["fixture"], force: true });
    expect(collect).toHaveBeenCalledOnce();
  });

  it("cache reads share per-provider due clocks and respect disabled overrides", async () => {
    let now = NOW;
    const calls: string[] = [];
    const refreshed: string[] = [];
    const settingsPath = tempCachePath();
    writeFileSync(
      settingsPath,
      JSON.stringify({
        usage: {
          autoRefresh: true,
          providerRefreshIntervals: { fast: 2, slow: 10, disabled: 2 },
          disabledProviders: ["disabled", "manual"],
        },
      }),
    );
    const ids = ["fast", "slow", "manual", "disabled"];
    const service = new UsageService({
      emit: (event) => {
        if (event.type === "provider-usage") refreshed.push(event.snapshot.providerId);
      },
      cachePath: tempCachePath(),
      settingsPath,
      host: { ...makeHost({}), now: () => now },
      providerIds: ids,
      localCollectors: ids.map((id) => ({
        id,
        collect: async (at: number) => {
          calls.push(id);
          return { providerId: id, status: "ok" as const, windows: [], fetchedAt: at };
        },
      })),
    });
    await service.refreshProviderUsage({ providerIds: ids, force: true });
    calls.length = 0;
    refreshed.length = 0;
    now += 120_000;
    await service.getProviderUsage({ providerIds: ids });
    // Await publication of the background collection, without starting another.
    await vi.waitFor(() => expect(refreshed).toEqual(["fast"]));
    expect(calls).toEqual(["fast"]);
    calls.length = 0;
    now += 480_000;
    expect((await service.refreshDueProviders()).sort()).toEqual(["fast", "slow"]);
    expect(calls.sort()).toEqual(["fast", "slow"]);
  });

  it("collects Claude profile usage from the profile config directory", async () => {
    const profileDir = join(tmpdir(), `poracode-usage-claude-profile-${process.pid}`);
    cachePaths.push(profileDir);
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(
      join(profileDir, ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "profile-token",
          subscriptionType: "team",
        },
      }),
      "utf8",
    );

    const settingsPath = tempCachePath();
    writeFileSync(
      settingsPath,
      JSON.stringify({
        agentInstances: {
          home: {
            id: "home",
            driver: "claude",
            displayName: "Home",
            config: { configDir: profileDir },
          },
        },
      }),
      "utf8",
    );

    let authorization: string | undefined;
    const host: HostPort = {
      now: () => NOW,
      credentials: {
        getOAuthToken: () => Promise.resolve(undefined),
        getSecret: () => Promise.resolve(undefined),
      },
      http: {
        request: (request) => {
          authorization = request.headers?.Authorization;
          return Promise.resolve({ status: 200, headers: {}, body: CLAUDE_BODY });
        },
      },
    };
    const service = new UsageService({
      emit: () => {},
      cachePath: tempCachePath(),
      settingsPath,
      host,
      localCollectors: stubLocalCollectors(),
      profileSources: stubProfileSources(),
    });

    const result = await service.refreshProviderUsage({ providerIds: ["claude:home"] });

    expect(authorization).toBe("Bearer profile-token");
    expect(result.snapshots).toHaveLength(1);
    expect(result.snapshots[0]).toMatchObject({
      providerId: "claude:home",
      status: "ok",
      plan: "Team Subscription",
    });
    expect(result.snapshots[0]?.windows.find((w) => w.id === "session-5h")?.usedPercent).toBe(0.4);
  });

  it("collects Grok Build SDK profile usage from the isolated profile API key", async () => {
    const settingsPath = tempCachePath();
    writeFileSync(
      settingsPath,
      JSON.stringify({
        agentInstances: {
          work: {
            id: "work",
            driver: "cursor",
            displayName: "Work",
            environment: { CURSOR_API_KEY: { value: "crsr_work", sensitive: true } },
          },
        },
      }),
      "utf8",
    );

    const urls: string[] = [];
    const authorizations: Array<string | undefined> = [];
    const host: HostPort = {
      now: () => NOW,
      env: { GROK_BUILD_API_KEY: "crsr_other_account" },
      credentials: {
        getOAuthToken: () => Promise.resolve(undefined),
        getSecret: () => Promise.resolve(undefined),
      },
      http: {
        request: (request) => {
          urls.push(request.url);
          authorizations.push(request.headers?.Authorization);
          if (request.url === CURSOR_API_KEY_EXCHANGE_ENDPOINT) {
            return Promise.resolve({
              status: 200,
              headers: {},
              body: JSON.stringify({ accessToken: "session-jwt" }),
            });
          }
          if (request.url === CURSOR_PERIOD_USAGE_ENDPOINT) {
            return Promise.resolve({
              status: 200,
              headers: {},
              body: JSON.stringify({
                planUsage: {
                  totalSpend: 2000,
                  limit: 2000,
                  autoPercentUsed: 10,
                  apiPercentUsed: 40,
                },
              }),
            });
          }
          if (request.url === CURSOR_PLAN_INFO_ENDPOINT) {
            return Promise.resolve({
              status: 200,
              headers: {},
              body: JSON.stringify({ planInfo: { planName: "pro" } }),
            });
          }
          return Promise.resolve({ status: 404, headers: {}, body: "" });
        },
      },
    };
    const service = new UsageService({
      emit: () => {},
      cachePath: tempCachePath(),
      settingsPath,
      host,
      localCollectors: stubLocalCollectors(),
      profileSources: stubProfileSources(),
    });

    const result = await service.refreshProviderUsage({ providerIds: ["cursor:work"] });

    expect(urls[0]).toBe(CURSOR_API_KEY_EXCHANGE_ENDPOINT);
    expect(authorizations[0]).toBe("Bearer crsr_work");
    expect(result.snapshots).toHaveLength(1);
    expect(result.snapshots[0]).toMatchObject({
      providerId: "cursor:work",
      status: "ok",
      plan: "Grok Build Pro",
    });
    expect(result.snapshots[0]?.windows.find((w) => w.id === "cursor-auto")?.usedPercent).toBe(10);
  });

  it.each([
    ["saved SDK key", "crsr_saved", { GROK_BUILD_API_KEY: "crsr_other" }, "crsr_saved"],
    [
      "current environment key",
      undefined,
      { GROK_BUILD_API_KEY: " crsr_env ", CURSOR_API_KEY: "crsr_other" },
      "crsr_env",
    ],
    [
      "compatible environment alias",
      undefined,
      { CURSOR_API_KEY: " crsr_legacy_env " },
      "crsr_legacy_env",
    ],
  ] as const)("uses the %s for the main SDK usage account", async (_source, saved, env, key) => {
    const settingsPath = tempCachePath();
    writeFileSync(
      settingsPath,
      JSON.stringify({ agentSettings: { grok: { sdkApiKey: saved } } }),
      "utf8",
    );

    const urls: string[] = [];
    const authorizations: Array<string | undefined> = [];
    const cliToken = vi.fn<HostPort["credentials"]["getOAuthToken"]>(async () => ({
      accessToken: "cli-enterprise-session",
    }));
    const host: HostPort = {
      now: () => NOW,
      env,
      credentials: {
        getOAuthToken: cliToken,
        getSecret: () => Promise.resolve(undefined),
      },
      http: {
        request: (request) => {
          urls.push(request.url);
          if (request.url === CURSOR_API_KEY_EXCHANGE_ENDPOINT) {
            authorizations.push(request.headers?.Authorization);
            return Promise.resolve({
              status: 200,
              headers: {},
              body: JSON.stringify({
                accessToken: "header.eyJlbWFpbCI6InBlcnNvbmFsQGV4YW1wbGUuY29tIn0.sig",
              }),
            });
          }
          if (request.url === CURSOR_PERIOD_USAGE_ENDPOINT) {
            return Promise.resolve({
              status: 200,
              headers: {},
              body: JSON.stringify({
                planUsage: {
                  totalSpend: 1200,
                  limit: 2000,
                  autoPercentUsed: 6,
                  apiPercentUsed: 12,
                },
              }),
            });
          }
          if (request.url === CURSOR_PLAN_INFO_ENDPOINT) {
            return Promise.resolve({
              status: 200,
              headers: {},
              body: JSON.stringify({ planInfo: { planName: "pro" } }),
            });
          }
          return Promise.resolve({
            status: 200,
            headers: {},
            body: JSON.stringify({ membershipType: "enterprise" }),
          });
        },
      },
    };
    const service = new UsageService({
      emit: () => {},
      cachePath: tempCachePath(),
      settingsPath,
      host,
      localCollectors: stubLocalCollectors(),
      profileSources: stubProfileSources(),
    });

    const result = await service.refreshProviderUsage({ providerIds: ["cursor"] });

    expect(cliToken).not.toHaveBeenCalled();
    expect(authorizations).toEqual([`Bearer ${key}`]);
    expect(urls).toEqual([
      CURSOR_API_KEY_EXCHANGE_ENDPOINT,
      CURSOR_PERIOD_USAGE_ENDPOINT,
      CURSOR_PLAN_INFO_ENDPOINT,
    ]);
    expect(result.snapshots).toHaveLength(1);
    expect(result.snapshots[0]).toMatchObject({
      providerId: "cursor",
      status: "ok",
      plan: "Grok Build Pro",
      authenticatedAs: "personal@example.com",
    });
    expect(result.snapshots[0]?.windows.find((w) => w.id === "cursor-auto")?.usedPercent).toBe(6);
  });

  it("reports auth missing on the target host even if a retired CLI session or ambient SDK key exists", async () => {
    vi.stubEnv("GROK_BUILD_API_KEY", "crsr_ambient_wrong_host");
    const cliToken = vi.fn<HostPort["credentials"]["getOAuthToken"]>(async () => ({
      accessToken: "retired-cli",
    }));
    const request = vi.fn<HostPort["http"]["request"]>();
    const service = new UsageService({
      emit: () => {},
      cachePath: tempCachePath(),
      host: {
        now: () => NOW,
        env: { GROK_BUILD_API_KEY: " ", CURSOR_API_KEY: "" },
        credentials: { getOAuthToken: cliToken, getSecret: async () => undefined },
        http: { request },
      },
      localCollectors: [],
    });
    try {
      expect(
        (await service.refreshProviderUsage({ providerIds: ["cursor"] })).snapshots,
      ).toMatchObject([{ providerId: "cursor", status: "auth-missing", windows: [] }]);
      expect(cliToken).not.toHaveBeenCalled();
      expect(request).not.toHaveBeenCalled();
    } finally {
      service.stop();
      vi.unstubAllEnvs();
    }
  });

  it("retires v20 legacy CLI usage and rejects the persisted SDK quota after a key change", async () => {
    const cachePath = tempCachePath();
    const settingsPath = tempCachePath();
    writeFileSync(settingsPath, JSON.stringify({ usage: { autoRefresh: false } }));
    const cached = {
      providerId: "cursor",
      status: "ok",
      authenticatedAs: "old-cli@example.com",
      fetchedAt: NOW,
      windows: [{ id: "cursor-auto", label: "Cursor Models", usedPercent: 23 }],
    };
    writeFileSync(
      cachePath,
      JSON.stringify({
        version: 20,
        snapshots: [cached, { ...cached, providerId: "claude" }],
      }),
    );
    const keys: string[] = [];
    const make = (key: string) =>
      new UsageService({
        emit: () => {},
        cachePath,
        settingsPath,
        host: {
          ...makeHost({ cursor: { accessToken: "retired-cli" } }),
          env: { GROK_BUILD_API_KEY: key },
          http: {
            request: async (request) => {
              if (request.url === CURSOR_API_KEY_EXCHANGE_ENDPOINT) {
                keys.push(request.headers?.Authorization ?? "");
                return {
                  status: 200,
                  headers: {},
                  body: JSON.stringify({ accessToken: "sdk-jwt" }),
                };
              }
              return {
                status: 200,
                headers: {},
                body: JSON.stringify({ planUsage: { autoPercentUsed: 42 } }),
              };
            },
          },
        },
        localCollectors: [],
        profileSources: stubProfileSources(),
      });
    const first = make("crsr_first");
    const services = [first];
    try {
      expect(
        (await first.getProviderUsage({ providerIds: ["claude", "cursor"] })).snapshots.map(
          (snapshot) => snapshot.providerId,
        ),
      ).toEqual(["claude"]);
      expect(
        (await first.refreshProviderUsage({ providerIds: ["cursor"] })).snapshots,
      ).toMatchObject([{ providerId: "cursor", status: "ok" }]);
      const same = make("crsr_first");
      services.push(same);
      expect((await same.getProviderUsage({ providerIds: ["cursor"] })).fromCache).toBe(true);
      const changed = make("crsr_second");
      services.push(changed);
      expect((await changed.getProviderUsage({ providerIds: ["cursor"] })).snapshots).toEqual([]);
      expect(keys).toEqual(["Bearer crsr_first"]);
      expect(readFileSync(cachePath, "utf8")).not.toContain("crsr_first");
    } finally {
      services.forEach((service) => service.stop());
    }
  });

  it("isolates simultaneous Work and Personal usage for both CLI/ACP and SDK", async () => {
    const home = tempCachePath();
    const settingsPath = tempCachePath();
    const env = { PORACODE_DATA_DIR: join(home, "host-data"), GROK_BUILD_API_KEY: "crsr_machine" };
    const profiles = [
      {
        id: "work",
        displayName: "Work",
        sdk: "crsr_work",
        grok: "cli-work",
        cliUsage: 14,
        sdkUsage: 37,
      },
      {
        id: "personal",
        displayName: "Personal",
        sdk: "crsr_personal",
        grok: "cli-personal",
        cliUsage: 51,
        sdkUsage: 72,
      },
    ];
    for (const profile of profiles) {
      const ownedHome = join(home, grokProfileHomePath(profile.id, env).slice(2));
      mkdirSync(ownedHome, { recursive: true });
      writeFileSync(join(ownedHome, "auth.json"), JSON.stringify({ access_token: profile.grok }));
    }
    writeFileSync(
      settingsPath,
      JSON.stringify({
        agentInstances: Object.fromEntries([
          ...profiles.map(({ id, displayName, sdk }) => [
            id,
            {
              id,
              driver: "grok",
              displayName,
              environment: { CURSOR_API_KEY: { value: sdk, sensitive: true } },
            },
          ]),
          ["signed-out", { id: "signed-out", driver: "grok" }],
        ]),
      }),
    );
    const machineToken = vi.fn<HostPort["credentials"]["getOAuthToken"]>(async () => ({
      accessToken: "wrong-machine-cli",
    }));
    const machineCookie = vi.fn<HostPort["credentials"]["getSecret"]>(
      async () => "wrong-machine-cookie",
    );
    const resultFor = (data: unknown) => ({ status: 200, headers: {}, body: JSON.stringify(data) });
    const unexpected: Array<string | undefined> = [];
    const service = new UsageService({
      emit: () => {},
      cachePath: tempCachePath(),
      settingsPath,
      host: {
        now: () => NOW,
        env,
        homeDirectory: () => home,
        credentials: { getOAuthToken: machineToken, getSecret: machineCookie },
        http: {
          request: async (request) => {
            const bearer = request.headers?.Authorization;
            if (request.url === CURSOR_API_KEY_EXCHANGE_ENDPOINT) {
              const profile = profiles.find((entry) => bearer === `Bearer ${entry.sdk}`);
              if (profile) return resultFor({ accessToken: `sdk-${profile.id}` });
            }
            if (request.url === CURSOR_PERIOD_USAGE_ENDPOINT) {
              const profile = profiles.find((entry) => bearer === `Bearer sdk-${entry.id}`);
              if (profile) return resultFor({ planUsage: { autoPercentUsed: profile.sdkUsage } });
            }
            if (request.url === CURSOR_PLAN_INFO_ENDPOINT)
              return resultFor({ planInfo: { planName: "pro" } });
            const profile = profiles.find((entry) => bearer === `Bearer ${entry.grok}`);
            if (profile) {
              return request.url.endsWith("/settings")
                ? resultFor({ subscription_tier_display: profile.displayName })
                : resultFor({ config: { creditUsagePercent: profile.cliUsage } });
            }
            unexpected.push(bearer);
            return { status: 403, headers: {}, body: "" };
          },
        },
      },
      localCollectors: [],
      profileSources: (settings, host) => [
        ...stubProfileSources()(settings, host).filter(
          (source) =>
            !source.collectors.some((collector) => collector.providerId.startsWith("grok:")),
        ),
        createGrokUsageProfileSource(settings, host, { platform: "linux" }),
      ],
    });
    try {
      const response = await service.refreshProviderUsage({
        providerIds: [
          "grok:work",
          "grok:personal",
          "cursor:work",
          "cursor:personal",
          "grok:signed-out",
          "cursor:signed-out",
        ],
      });
      const snapshots = Object.fromEntries(
        response.snapshots.map((snapshot) => [snapshot.providerId, snapshot]),
      );
      expect(
        Object.fromEntries(
          Object.entries(snapshots).map(([id, snapshot]) => [id, snapshot.windows[0]?.usedPercent]),
        ),
      ).toEqual({
        "grok:work": 14,
        "grok:personal": 51,
        "cursor:work": 37,
        "cursor:personal": 72,
        "grok:signed-out": undefined,
      });
      expect(snapshots["grok:signed-out"]?.status).toBe("auth-missing");
      expect(machineToken).not.toHaveBeenCalled();
      expect(machineCookie).not.toHaveBeenCalled();
      expect(unexpected).toEqual([]);
    } finally {
      service.stop();
    }
  });

  it("retires ambiguous Grok profile usage and isolates Windows and WSL logout and distro changes", async () => {
    const home = tempCachePath();
    const settingsPath = tempCachePath();
    const cachePath = tempCachePath();
    const env = { PORACODE_DATA_DIR: join(home, "host-data") };
    const credentials = [
      { id: "work", scope: "native", usedPercent: 12 },
      { id: "personal", scope: "native", usedPercent: 25 },
      { id: "work", scope: "Ubuntu", usedPercent: 63 },
      { id: "personal", scope: "Ubuntu", usedPercent: 91 },
      { id: "work", scope: "Debian", usedPercent: 38 },
    ];
    const authPath = (id: string, scope: string) => {
      const ownedHome = join(
        scope === "native" ? home : join(home, scope),
        grokProfileHomePath(id, env).slice(2),
      );
      mkdirSync(ownedHome, { recursive: true });
      return join(ownedHome, "auth.json");
    };
    for (const { id, scope } of credentials) {
      writeFileSync(authPath(id, scope), JSON.stringify({ access_token: `${scope}-${id}` }));
    }
    writeFileSync(
      settingsPath,
      JSON.stringify({
        agentInstances: {
          work: { id: "work", driver: "grok" },
          personal: { id: "personal", driver: "grok" },
        },
        usage: { autoRefresh: false },
      }),
    );
    writeFileSync(
      cachePath,
      JSON.stringify({
        version: 20,
        profileIdentities: { "grok:work": "legacy-native-only-identity" },
        snapshots: [
          {
            providerId: "grok:work",
            status: "ok",
            fetchedAt: NOW,
            windows: [{ id: "weekly", label: "Legacy", usedPercent: 99 }],
          },
        ],
      }),
    );
    let distros = ["Ubuntu"];
    const readWsl = vi.fn<(distro: string, authFile: string) => Promise<string>>(
      async (distro, authFile) => join(home, distro, authFile.slice(2)),
    );
    const machineToken = vi.fn<HostPort["credentials"]["getOAuthToken"]>(async () => ({
      accessToken: "wrong-machine",
    }));
    const machineCookie = vi.fn<HostPort["credentials"]["getSecret"]>(async () => "wrong-cookie");
    const events: SupervisorEvent[] = [];
    const service = new UsageService({
      emit: (event) => events.push(event),
      cachePath,
      settingsPath,
      localCollectors: [],
      host: {
        now: () => NOW,
        env,
        homeDirectory: () => home,
        credentials: { getOAuthToken: machineToken, getSecret: machineCookie },
        http: {
          request: async (request) => {
            const account = credentials.find(
              ({ id, scope }) => request.headers?.Authorization === `Bearer ${scope}-${id}`,
            );
            if (!account) throw new Error("Unscoped credential");
            const data = request.url.endsWith("/settings")
              ? { subscription_tier_display: "Grok Build" }
              : { config: { creditUsagePercent: account.usedPercent } };
            return { status: 200, headers: {}, body: JSON.stringify(data) };
          },
        },
      },
      profileSources: (settings, host) => [
        createGrokUsageProfileSource(settings, host, {
          platform: "win32",
          activeWslDistros: () => distros,
          resolveWslAuthPath: readWsl,
        }),
      ],
    });
    try {
      expect((await service.getProviderUsage({ providerIds: ["grok:work"] })).snapshots).toEqual(
        [],
      );
      const ubuntu = ["grok:work@wsl:Ubuntu", "grok:personal@wsl:Ubuntu"];
      const native = ["grok:work@native", "grok:personal@native"];
      const providerIds = ["grok:work", ...native, ...ubuntu];
      const first = await service.refreshProviderUsage({ providerIds });
      expect(
        Object.fromEntries(
          first.snapshots.map((row) => [row.providerId, row.windows[0]?.usedPercent]),
        ),
      ).toEqual({
        "grok:work": undefined,
        "grok:work@native": 12,
        "grok:personal@native": 25,
        "grok:work@wsl:Ubuntu": 63,
        "grok:personal@wsl:Ubuntu": 91,
      });
      expect(first.snapshots.find((row) => row.providerId === "grok:work")?.status).toBe(
        "unsupported",
      );
      expect(readWsl).toHaveBeenCalledWith(
        "Ubuntu",
        `${grokProfileHomePath("work", env)}/auth.json`,
      );
      expect(readWsl).not.toHaveBeenCalledWith("Debian", expect.any(String));
      rmSync(authPath("work", "Ubuntu"));
      const loggedOut = await service.getProviderUsage({ providerIds });
      expect(loggedOut.snapshots.map((row) => row.providerId)).toEqual([
        "grok:work",
        ...native,
        "grok:personal@wsl:Ubuntu",
      ]);
      const repolled = await service.refreshProviderUsage({ providerIds: ubuntu });
      expect(repolled.snapshots.find((row) => row.providerId === ubuntu[0])).toMatchObject({
        status: "auth-missing",
        windows: [],
      });
      distros = ["Debian"];
      await service.reconcileProfileSources();
      const last = events.at(-1);
      expect(last?.type).toBe("provider-usage-all");
      const remaining = last?.type === "provider-usage-all" ? last.snapshots : [];
      expect(remaining.some((row) => ubuntu.includes(row.providerId))).toBe(false);
      const switched = await service.refreshProviderUsage({
        providerIds: [ubuntu[0]!, "grok:work@wsl:Debian", native[0]!],
      });
      expect(
        switched.snapshots.map((row) => [row.providerId, row.windows[0]?.usedPercent]),
      ).toEqual([
        ["grok:work@wsl:Debian", 38],
        ["grok:work@native", 12],
      ]);
      const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as SharedSettings;
      writeFileSync(
        settingsPath,
        JSON.stringify({
          ...settings,
          usage: { autoRefresh: false, disabledProviders: ["grok:work"] },
        }),
      );
      const enabled = await service.getProviderUsage({});
      expect(enabled.snapshots.map((row) => row.providerId)).toEqual(["grok:personal@native"]);
      expect(machineToken).not.toHaveBeenCalled();
      expect(machineCookie).not.toHaveBeenCalled();
    } finally {
      service.stop();
    }
  });

  it("does not re-poll a rate-limited provider until its Retry-After backoff clears", async () => {
    let now = NOW;
    let calls = 0;
    const host: HostPort = {
      now: () => now,
      credentials: {
        getOAuthToken: (id) =>
          Promise.resolve(id === "claude" ? { accessToken: "tok" } : undefined),
        getSecret: () => Promise.resolve(undefined),
      },
      http: {
        request: () => {
          calls += 1;
          // 30-minute Retry-After, far beyond the 2-minute refresh floor.
          return Promise.resolve({
            status: 429,
            headers: { "retry-after": "1800" },
            body: "{}",
          });
        },
      },
    };
    const service = new UsageService({
      emit: () => {},
      cachePath: tempCachePath(),
      host,
      profileSources: stubProfileSources(),
    });

    await service.refreshProviderUsage({ providerIds: ["claude"] });
    expect(calls).toBe(1);

    // +5 min: past the 2-min floor but inside the 30-min backoff — no re-poll.
    now = NOW + 5 * 60_000;
    await service.getProviderUsage({ providerIds: ["claude"] });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toBe(1);

    // +31 min: the backoff has cleared, so a cache read kicks off a refresh.
    now = NOW + 31 * 60_000;
    await service.getProviderUsage({ providerIds: ["claude"] });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toBeGreaterThan(1);
  });

  it("preserves last-good windows on a 429 while still carrying the backoff", async () => {
    let now = NOW;
    let status = 200;
    const host: HostPort = {
      now: () => now,
      credentials: {
        getOAuthToken: (id) =>
          Promise.resolve(id === "claude" ? { accessToken: "tok" } : undefined),
        getSecret: () => Promise.resolve(undefined),
      },
      http: {
        request: () =>
          Promise.resolve(
            status === 200
              ? { status: 200, headers: {}, body: CLAUDE_BODY }
              : { status: 429, headers: { "retry-after": "1800" }, body: "{}" },
          ),
      },
    };
    const service = new UsageService({
      emit: () => {},
      cachePath: tempCachePath(),
      host,
      profileSources: stubProfileSources(),
    });

    await service.refreshProviderUsage({ providerIds: ["claude"] });
    status = 429;
    now = NOW + 3 * 60_000;
    await service.refreshProviderUsage({ providerIds: ["claude"] });

    const cached = await service.getProviderUsage({ providerIds: ["claude"] });
    const snap = cached.snapshots.find((s) => s.providerId === "claude");
    // Last good windows survive the transient 429...
    expect(snap?.status).toBe("rate-limited");
    expect(snap?.fetchedAt).toBe(NOW);
    expect(snap?.windows.find((w) => w.id === "session-5h")?.usedPercent).toBe(0.4);
    // ...and the new backoff deadline is carried so polling stays gated.
    expect(snap?.rateLimitedUntil).toBe(NOW + 3 * 60_000 + 1800 * 1000);
  });

  it("keeps last-good Claude usage when an idle auth probe reports missing auth", async () => {
    let now = NOW;
    let token: OAuthToken | undefined = { accessToken: "tok" };
    const host: HostPort = {
      now: () => now,
      credentials: {
        getOAuthToken: (id) => Promise.resolve(id === "claude" ? token : undefined),
        getSecret: () => Promise.resolve(undefined),
      },
      http: {
        request: () => Promise.resolve({ status: 200, headers: {}, body: CLAUDE_BODY }),
      },
    };
    const service = new UsageService({
      emit: () => {},
      cachePath: tempCachePath(),
      host,
      profileSources: stubProfileSources(),
    });

    await service.refreshProviderUsage({ providerIds: ["claude"] });
    token = undefined;
    now = NOW + 3 * 60_000;
    const refreshed = await service.refreshProviderUsage({ providerIds: ["claude"] });
    const snap = refreshed.snapshots.find((s) => s.providerId === "claude");

    expect(snap?.status).toBe("auth-missing");
    expect(snap?.fetchedAt).toBe(NOW);
    expect(snap?.windows.find((w) => w.id === "session-5h")?.usedPercent).toBe(0.4);
  });

  it("retains current cached readings with failure diagnostics until a successful refresh", async () => {
    const cachePath = tempCachePath();
    const settingsPath = tempCachePath();
    writeFileSync(settingsPath, JSON.stringify({ usage: { autoRefresh: false } }));
    const previous: UsageSnapshot = {
      providerId: "fixture",
      status: "ok",
      windows: [{ id: "weekly", label: "Weekly", usedPercent: 42 }],
      credits: { balance: 20 },
      fetchedAt: NOW - 6 * 60 * 60_000,
    };
    writeFileSync(cachePath, JSON.stringify({ version: 20, snapshots: [previous] }));
    let failed = true;
    const options = {
      emit: () => {},
      cachePath,
      settingsPath,
      host: makeHost({}),
      providerIds: ["fixture"],
      localCollectors: [
        {
          id: "fixture",
          collect: async (nowMs: number): Promise<UsageSnapshot> =>
            failed
              ? {
                  providerId: "fixture",
                  status: "error",
                  windows: [],
                  fetchedAt: nowMs,
                  error: "HTTP 503",
                }
              : { ...previous, fetchedAt: nowMs },
        },
      ],
    };
    const service = new UsageService(options);

    const failure = await service.refreshProviderUsage({});
    expect(failure.snapshots).toEqual([{ ...previous, status: "error", error: "HTTP 503" }]);

    const restarted = new UsageService(options);
    expect((await restarted.getProviderUsage({})).snapshots).toEqual(failure.snapshots);

    failed = false;
    const recovered = await restarted.refreshProviderUsage({});
    expect(recovered.snapshots).toEqual([{ ...previous, fetchedAt: NOW }]);
  });

  it("still reports first-time Claude auth-missing when there is no last-good usage", async () => {
    const service = new UsageService({
      emit: () => {},
      cachePath: tempCachePath(),
      host: makeHost({}),
      profileSources: stubProfileSources(),
    });

    const refreshed = await service.refreshProviderUsage({ providerIds: ["claude"] });

    expect(refreshed.snapshots[0]).toMatchObject({
      providerId: "claude",
      status: "auth-missing",
      windows: [],
    });
  });

  it("does not preserve auth-missing for non-Claude providers", async () => {
    let authenticated = true;
    const service = new UsageService({
      emit: () => {},
      cachePath: tempCachePath(),
      host: makeHost({}),
      localCollectors: [
        {
          id: "opencode",
          collect: (nowMs): Promise<UsageSnapshot> =>
            Promise.resolve(
              authenticated
                ? {
                    providerId: "opencode",
                    status: "ok",
                    windows: [
                      {
                        id: "monthly",
                        label: "Monthly",
                        usedPercent: 42,
                        unit: "percent",
                      },
                    ],
                    fetchedAt: nowMs,
                  }
                : {
                    providerId: "opencode",
                    status: "auth-missing",
                    windows: [],
                    fetchedAt: nowMs,
                  },
            ),
        },
      ],
    });

    await service.refreshProviderUsage({ providerIds: ["opencode"] });
    authenticated = false;
    const refreshed = await service.refreshProviderUsage({ providerIds: ["opencode"] });

    expect(refreshed.snapshots[0]).toMatchObject({
      providerId: "opencode",
      status: "auth-missing",
      windows: [],
    });
  });

  it("applies the default cooldown when preserving a bare rate-limited snapshot", async () => {
    let now = NOW;
    let calls = 0;
    let rateLimited = false;
    const settingsPath = tempCachePath();
    writeFileSync(settingsPath, JSON.stringify({ usage: { disabledProviders: [] } }));
    const service = new UsageService({
      settingsPath,
      emit: () => {},
      cachePath: tempCachePath(),
      host: {
        now: () => now,
        credentials: {
          getOAuthToken: () => Promise.resolve(undefined),
          getSecret: () => Promise.resolve(undefined),
        },
        http: {
          request: () => Promise.resolve({ status: 200, headers: {}, body: "{}" }),
        },
      },
      localCollectors: [
        {
          id: "opencode",
          collect: (nowMs): Promise<UsageSnapshot> => {
            calls += 1;
            return Promise.resolve(
              rateLimited
                ? { providerId: "opencode", status: "rate-limited", windows: [], fetchedAt: nowMs }
                : {
                    providerId: "opencode",
                    status: "ok",
                    windows: [
                      {
                        id: "monthly",
                        label: "Monthly",
                        usedPercent: 42,
                        unit: "percent",
                      },
                    ],
                    fetchedAt: nowMs,
                  },
            );
          },
        },
      ],
    });

    await service.refreshProviderUsage({ providerIds: ["opencode"] });
    rateLimited = true;
    now = NOW + 3 * 60_000;
    await service.refreshProviderUsage({ providerIds: ["opencode"] });
    expect(calls).toBe(2);

    now = NOW + 7 * 60_000;
    await service.getProviderUsage({ providerIds: ["opencode"] });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toBe(2);

    now = NOW + 9 * 60_000;
    await service.getProviderUsage({ providerIds: ["opencode"] });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toBeGreaterThan(2);
  });

  it("discards stale v16 cache entries when booting with v17", async () => {
    const cachePath = tempCachePath();
    writeFileSync(
      cachePath,
      JSON.stringify({
        version: 16,
        snapshots: [
          {
            providerId: "gemini",
            status: "auth-missing",
            windows: [],
            fetchedAt: NOW,
          },
        ],
      }),
    );
    const service = new UsageService({
      emit: () => {},
      cachePath,
      host: makeHost({}),
      providerIds: ["gemini"],
      localCollectors: [
        {
          id: "gemini",
          collect: async (nowMs) => ({
            providerId: "gemini",
            status: "ok",
            windows: [],
            fetchedAt: nowMs,
          }),
        },
      ],
    });
    try {
      const res = await service.getProviderUsage({ providerIds: ["gemini"] });
      expect(res.fromCache).toBe(false);
      expect(res.snapshots).toEqual([]);
    } finally {
      service.stop();
    }
  });

  it("discards stale v18 Cursor cache entries", async () => {
    const cachePath = tempCachePath();
    writeFileSync(
      cachePath,
      JSON.stringify({
        version: 18,
        snapshots: [
          {
            providerId: "cursor:work",
            status: "ok",
            plan: "Cursor Team",
            windows: [
              { id: "cursor-auto", label: "Cursor Models", usedPercent: 67.41, unit: "percent" },
              {
                id: "cursor-api",
                label: "API",
                usedPercent: 100,
                unit: "percent",
                currency: "USD",
                used: 908.14,
                limit: 20,
              },
            ],
            fetchedAt: NOW,
          },
        ],
      }),
    );
    const service = new UsageService({
      emit: () => {},
      cachePath,
      host: makeHost({}),
      providerIds: ["cursor:work"],
      localCollectors: [
        {
          id: "cursor:work",
          collect: async (nowMs) => ({
            providerId: "cursor:work",
            status: "ok",
            windows: [],
            fetchedAt: nowMs,
          }),
        },
      ],
    });
    try {
      const res = await service.getProviderUsage({ providerIds: ["cursor:work"] });
      expect(res.fromCache).toBe(false);
      expect(res.snapshots).toEqual([]);
    } finally {
      service.stop();
    }
  });
});

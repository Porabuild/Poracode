import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostPort, UsageSnapshot } from "@poracode/agents-usage";
import { UsageService } from "../../runtime/usageService";
import type { MuseUsageDeps } from "./usage";
import { createMuseUsageProfileSource } from "./usageProfiles";

const NOW = 1_700_000_000_000;
const CLI_DOC = JSON.stringify({
  schemaVersion: 1,
  allowance: {
    tier: "Muse Code Power Usage",
    window: { usedPercent: 2, resetsAtMs: NOW + 86_400_000 },
    weekly: { usedPercent: 94, resetsAtMs: NOW + 2 * 86_400_000 },
    asOfMs: NOW,
    source: "mint",
  },
  reason: null,
  hint: null,
});
const SPEND = {
  metric: "usage_billable_cost",
  series: [{ type: "TOTAL", data_points: [{ value: 142000000 }] }],
};

const directories: string[] = [];
const services: UsageService[] = [];

afterEach(() => {
  for (const service of services.splice(0)) service.stop();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

interface FixtureOptions {
  cookie?: string;
  previousVersion?: number;
  previousIdentity?: string;
  activeWsl?: string[];
}

function fixture(options: FixtureOptions = {}) {
  const directory = mkdtempSync(join(tmpdir(), "muse-usage-"));
  directories.push(directory);
  const cachePath = join(directory, "usage.json");
  const settingsPath = join(directory, "settings.json");
  writeFileSync(settingsPath, JSON.stringify({ usage: { autoRefresh: false } }));
  if (options.previousVersion !== undefined) {
    writeFileSync(
      cachePath,
      JSON.stringify({
        version: options.previousVersion,
        snapshots: [
          {
            providerId: "muse",
            status: "ok",
            windows: [{ id: "weekly", label: "Weekly", usedPercent: 30, unit: "percent" }],
            cost: { currency: "USD", amount: 9.99, period: "30d", estimated: false },
            fetchedAt: NOW,
          },
        ],
        ...(options.previousIdentity
          ? { profileIdentities: { muse: options.previousIdentity } }
          : {}),
      }),
    );
  }
  const secrets: Record<string, string> = {
    teamId: "team-1",
    ...(options.cookie ? { cookie: options.cookie } : {}),
  };
  let cliAccount =
    '{"userEmail":"me@example.com","mechanism":"oauth","storage":"keychain","obtainedVia":"device_code"}';
  let spendStatus = 200;
  let spendRetryAfter: string | undefined = "300";
  let usageDoc = CLI_DOC;
  let usageResult: { ok: boolean; stdout: string; stderr: string } | undefined;
  let versionResult: { ok: boolean; stdout: string; stderr: string } | undefined;
  let onBeforeUsage: (() => void) | undefined;
  let now = NOW;
  const cliCalls: string[] = [];
  const request = vi.fn<HostPort["http"]["request"]>(async (req) => {
    // The optional browser source must never read portal quota or account.
    if (/subscription-quota|\/auth\/me/.test(req.url)) {
      throw new Error(`unexpected optional-source request: ${req.url}`);
    }
    const isTeams = req.url.endsWith("/portal/teams");
    const status = isTeams ? 200 : spendStatus;
    return {
      status,
      headers: status === 429 && spendRetryAfter ? { "retry-after": spendRetryAfter } : {},
      body: JSON.stringify(
        isTeams ? { teams: [{ team_id: "team-1" }] } : status === 200 ? SPEND : {},
      ),
    };
  });
  const host: HostPort = {
    now: () => now,
    credentials: {
      getOAuthToken: async () => {
        throw new Error("Muse usage must not resolve CLI credentials directly");
      },
      getSecret: async (id, key) => (id === "muse" ? secrets[key] : undefined),
    },
    http: { request },
  };
  const deps: MuseUsageDeps = {
    resolveNativeExecutable: async () => "/bin/muse",
    activeWslDistros: () => options.activeWsl ?? [],
    resolveWslExecutable: async () => undefined,
    readCliAccountIdentity: async () => cliAccount,
    readWslAccountIdentity: async () => cliAccount,
    run: async (_target, args) => {
      cliCalls.push(args.join(" "));
      if (args[0] === "--version") {
        return (
          versionResult ?? { ok: true, stdout: "Muse Code 1.4.25 (1.4.25-R9361.1)", stderr: "" }
        );
      }
      onBeforeUsage?.();
      return usageResult ?? { ok: true, stdout: usageDoc, stderr: "" };
    },
  };
  // One source per service lifetime, exactly like the production reader: the
  // optional-spend cooldown must survive settings re-reads and refreshes.
  const profileSource = createMuseUsageProfileSource({
    activeWslDistros: () => options.activeWsl ?? [],
    deps,
  });
  const serviceOptions = {
    cachePath,
    settingsPath,
    emit: () => {},
    host,
    providerIds: ["muse"],
    localCollectors: [],
    profileSources: () => [profileSource] as const,
  };
  let service = new UsageService(serviceOptions);
  services.push(service);
  return {
    get service() {
      return service;
    },
    cachePath,
    secrets,
    request,
    cliCalls,
    advance(minutes: number) {
      now += minutes * 60_000;
    },
    setSpendStatus(status: number) {
      spendStatus = status;
    },
    setSpendRetryAfter(value: string | undefined) {
      spendRetryAfter = value;
    },
    setUsageDoc(doc: string) {
      usageDoc = doc;
    },
    setUsageResult(result: { ok: boolean; stdout: string; stderr: string }) {
      usageResult = result;
    },
    setVersionResult(result: { ok: boolean; stdout: string; stderr: string }) {
      versionResult = result;
    },
    onBeforeUsage(run: () => void) {
      onBeforeUsage = run;
    },
    setCliAccount(identity: string) {
      cliAccount = identity;
    },
    restart() {
      service.stop();
      service = new UsageService(serviceOptions);
      services.push(service);
    },
    refresh: () => service.refreshProviderUsage({ providerIds: ["muse"], force: true }),
    read: () => service.getProviderUsage({ providerIds: ["muse"] }),
  };
}

function snapshotsOf(result: { snapshots: UsageSnapshot[] }): UsageSnapshot | undefined {
  return result.snapshots.find((snapshot) => snapshot.providerId === "muse");
}

describe("Muse usage source custody", () => {
  it("uses CLI quota as the only meter source and adds linked-team billed spend", async () => {
    const f = fixture({ cookie: "llm_sess=test" });
    const refreshed = await f.refresh();
    expect(snapshotsOf(refreshed)).toEqual({
      providerId: "muse",
      status: "ok",
      windows: [
        {
          id: "session-5h",
          label: "Session (5h)",
          usedPercent: 2,
          unit: "percent",
          resetsAt: NOW + 86_400_000,
        },
        {
          id: "weekly",
          label: "Weekly",
          usedPercent: 94,
          unit: "percent",
          resetsAt: NOW + 2 * 86_400_000,
        },
      ],
      plan: "Muse Code Power Usage",
      cost: { currency: "USD", amount: 1.42, period: "30d", estimated: false },
      fetchedAt: NOW,
    });
    expect(f.request).toHaveBeenCalledTimes(1);
    expect(f.request.mock.calls[0]?.[0].url).toMatch(/\/portal\/teams\/team-1\/usage\?/);
    expect(JSON.parse(readFileSync(f.cachePath, "utf8"))).toMatchObject({ version: 20 });
    expect(readFileSync(f.cachePath, "utf8")).not.toContain("llm_sess=test");
  });

  it.each([false, true])(
    "shows CLI meters without any browser session (cookie stored=%s)",
    async (hasCookie) => {
      const f = fixture(hasCookie ? { cookie: "llm_sess=test" } : {});
      if (hasCookie) f.setSpendStatus(500);
      const snapshot = snapshotsOf(await f.refresh());
      expect(snapshot?.status).toBe("ok");
      expect(snapshot?.windows).toHaveLength(2);
      expect(snapshot?.cost).toBeUndefined();
      expect(f.request.mock.calls.map(([req]) => req.url)).not.toContain(
        expect.stringContaining("subscription-quota"),
      );
    },
  );

  it("does not call the portal at all when no browser session is stored", async () => {
    const f = fixture();
    await f.refresh();
    expect(f.request).not.toHaveBeenCalled();
  });

  it.each(["auth-missing", "rate-limited", "error"])(
    "keeps CLI meters when optional billing fails with %s",
    async (failure) => {
      const f = fixture({ cookie: "llm_sess=test" });
      f.setSpendStatus(failure === "auth-missing" ? 401 : failure === "rate-limited" ? 429 : 500);
      const snapshot = snapshotsOf(await f.refresh());
      expect(snapshot).toMatchObject({ status: "ok", plan: "Muse Code Power Usage" });
      expect(snapshot?.windows).toHaveLength(2);
      expect(snapshot?.cost).toBeUndefined();
    },
  );

  it("scopes an optional-spend Retry-After to its cookie/team without suppressing the CLI", async () => {
    const f = fixture({ cookie: "llm_sess=test" });
    f.setSpendStatus(429);
    f.setSpendRetryAfter("600");
    const first = snapshotsOf(await f.refresh());
    expect(first).toMatchObject({ status: "ok" });
    expect(first?.windows).toHaveLength(2);
    // The cooldown is the billing source's own; it never becomes a snapshot field
    // that the service would treat as a provider-wide rate limit.
    expect(first?.rateLimitedUntil).toBeUndefined();
    const spendCalls = () =>
      f.request.mock.calls.filter(([req]) => !req.url.endsWith("/portal/teams")).length;
    expect(spendCalls()).toBe(1);
    f.advance(1);
    await f.refresh();
    // Inside the Retry-After window the optional source is not hit again.
    expect(spendCalls()).toBe(1);
    expect(f.cliCalls.filter((call) => call.startsWith("usage"))).toHaveLength(2);
    f.advance(10);
    await f.refresh();
    expect(spendCalls()).toBe(2);
  });

  it("resets the billed-spend cooldown when the linked team changes", async () => {
    const f = fixture({ cookie: "llm_sess=test" });
    f.setSpendStatus(429);
    f.setSpendRetryAfter("600");
    await f.refresh();
    const spendCalls = () =>
      f.request.mock.calls.filter(([req]) => !req.url.endsWith("/portal/teams")).length;
    expect(spendCalls()).toBe(1);
    f.secrets.teamId = "team-2";
    f.setSpendStatus(200);
    const snapshot = snapshotsOf(await f.refresh());
    // A different linked team is a different source: it is read immediately.
    expect(spendCalls()).toBe(2);
    expect(snapshot?.cost?.amount).toBe(1.42);
  });

  it("shows signed-out CLI quota as auth-missing while retaining no stale spend", async () => {
    const f = fixture({ cookie: "llm_sess=test" });
    f.setUsageResult({ ok: false, stdout: "", stderr: "Error: not logged in" });
    expect(snapshotsOf(await f.refresh())?.status).toBe("auth-missing");
  });

  it("reports an unsupported CLI and still attaches a linked team's billed spend", async () => {
    const f = fixture({ cookie: "llm_sess=test" });
    f.setVersionResult({ ok: true, stdout: "Muse Code 1.4.12", stderr: "" });
    const snapshot = snapshotsOf(await f.refresh());
    expect(snapshot).toMatchObject({ status: "unsupported", windows: [] });
    // Only the optional spend request runs; quota never uses the portal.
    expect(f.request.mock.calls.map(([req]) => req.url)).toEqual([
      expect.stringMatching(/\/portal\/teams\/team-1\/usage\?/),
    ]);
    expect(snapshot?.cost?.amount).toBe(1.42);
  });

  it("keeps cache version 20 and retires only the old Muse row via its source fingerprint", async () => {
    const f = fixture({ cookie: "llm_sess=test", previousVersion: 20 });
    expect(await f.read()).toEqual({ snapshots: [], fromCache: false });
    const refreshed = await f.refresh();
    expect(snapshotsOf(refreshed)?.plan).toBe("Muse Code Power Usage");
    const cache = JSON.parse(readFileSync(f.cachePath, "utf8"));
    expect(cache.version).toBe(20);
    expect(typeof cache.profileIdentities.muse).toBe("string");
    // The browser cookie survives: the sealed secret store is never touched.
    expect(f.secrets.cookie).toBe("llm_sess=test");
  });

  it("keeps another provider's v20 row while retiring the Muse row", async () => {
    const f = fixture({ cookie: "llm_sess=test", previousVersion: 20 });
    const cache = JSON.parse(readFileSync(f.cachePath, "utf8"));
    cache.snapshots.push({
      providerId: "cursor",
      status: "ok",
      windows: [{ id: "weekly", label: "Weekly", usedPercent: 12, unit: "percent" }],
      fetchedAt: NOW,
    });
    writeFileSync(f.cachePath, JSON.stringify(cache));
    f.restart();
    // The Muse row is retired by its new fingerprint, while the unrelated
    // provider's v20 row survives into the next persisted cache.
    expect(await f.read()).toEqual({ snapshots: [], fromCache: false });
    await f.refresh();
    const persisted = JSON.parse(readFileSync(f.cachePath, "utf8"));
    expect(persisted.version).toBe(20);
    expect(
      persisted.snapshots.map((snapshot: { providerId: string }) => snapshot.providerId).sort(),
    ).toEqual(["cursor", "muse"]);
    expect(
      persisted.snapshots.find(
        (snapshot: { providerId: string }) => snapshot.providerId === "cursor",
      ),
    ).toMatchObject({ status: "ok" });
  });

  it("retires an old v20 Muse fingerprint even when cookie and team are unchanged", async () => {
    const f = fixture({
      cookie: "llm_sess=test",
      previousVersion: 20,
      previousIdentity: "legacy-browser-only-identity",
    });
    expect(await f.read()).toEqual({ snapshots: [], fromCache: false });
  });

  it.each(["cookie", "teamId"])("retires cached spend when the linked %s changes", async (key) => {
    const f = fixture({ cookie: "llm_sess=test" });
    const first = snapshotsOf(await f.refresh());
    expect(first?.cost?.amount).toBe(1.42);
    f.secrets[key] = "replacement";
    expect(await f.read()).toEqual({ snapshots: [], fromCache: false });
  });

  it("rejects a raced refresh whose browser team changed mid-collection", async () => {
    const f = fixture({ cookie: "llm_sess=test" });
    const first = snapshotsOf(await f.refresh());
    expect(first?.cost?.amount).toBe(1.42);
    // The team is relinked while the next CLI read is already running; the
    // result was captured for the retired link and must not be committed.
    f.onBeforeUsage(() => {
      f.secrets.teamId = "team-2";
    });
    const raced = await f.refresh();
    expect(raced.snapshots).toEqual([]);
    f.onBeforeUsage(() => undefined);
    // The next (new-link) refresh is admitted normally.
    expect(snapshotsOf(await f.refresh())?.status).toBe("ok");
  });

  it("retires cached CLI quota when the nonsecret CLI account metadata changes", async () => {
    const f = fixture({ cookie: "llm_sess=test" });
    expect(snapshotsOf(await f.refresh())?.plan).toBe("Muse Code Power Usage");
    f.setCliAccount(
      '{"userEmail":"other@example.com","mechanism":"oauth","storage":"keychain","obtainedVia":"device_code"}',
    );
    expect(await f.read()).toEqual({ snapshots: [], fromCache: false });
  });

  it("rejects an in-flight CLI read when the account changes mid-collection", async () => {
    const f = fixture({ cookie: "llm_sess=test" });
    await f.refresh();
    f.onBeforeUsage(() => {
      f.setCliAccount('{"userEmail":"other@example.com"}');
    });
    expect((await f.refresh()).snapshots).toEqual([]);
  });

  it("never reads portal teams or spends without an explicitly linked team", async () => {
    const f = fixture({ cookie: "llm_sess=test" });
    delete f.secrets.teamId;
    const snapshot = snapshotsOf(await f.refresh());
    expect(snapshot).toMatchObject({ status: "ok", plan: "Muse Code Power Usage" });
    expect(snapshot?.windows).toHaveLength(2);
    expect(snapshot?.cost).toBeUndefined();
    // No quota, account, or team-discovery request at all for an unlinked link.
    expect(f.request).not.toHaveBeenCalled();
  });

  it("attaches billed spend to an auth-missing CLI when the team is linked", async () => {
    const f = fixture({ cookie: "llm_sess=test" });
    f.setUsageResult({ ok: false, stdout: "", stderr: "muse usage: not logged in" });
    const snapshot = snapshotsOf(await f.refresh());
    // The CLI is signed out, but the independently linked team still has a bill.
    expect(snapshot).toEqual({
      providerId: "muse",
      status: "auth-missing",
      windows: [],
      fetchedAt: NOW,
      cost: { currency: "USD", amount: 1.42, period: "30d", estimated: false },
    });
    expect(f.request).toHaveBeenCalledTimes(1);
  });

  it("backs off a bare optional-spend 429 for the default window, not the CLI", async () => {
    const f = fixture({ cookie: "llm_sess=test" });
    f.setSpendStatus(429);
    f.setSpendRetryAfter(undefined);
    expect(snapshotsOf(await f.refresh())).toMatchObject({ status: "ok" });
    const spendCalls = () =>
      f.request.mock.calls.filter(([req]) => !req.url.endsWith("/portal/teams")).length;
    expect(spendCalls()).toBe(1);
    f.advance(14);
    await f.refresh();
    expect(spendCalls()).toBe(1);
    expect(f.cliCalls.filter((call) => call.startsWith("usage"))).toHaveLength(2);
    f.advance(1);
    await f.refresh();
    expect(spendCalls()).toBe(2);
  });

  it("tolerates a partially malformed allowance without losing the other window", async () => {
    const f = fixture();
    f.setUsageDoc(
      JSON.stringify({
        schemaVersion: 1,
        allowance: { tier: "Muse Code Everyday Usage", weekly: { usedPercent: 60 } },
      }),
    );
    const snapshot = snapshotsOf(await f.refresh());
    expect(snapshot?.windows).toEqual([
      { id: "weekly", label: "Weekly", usedPercent: 60, unit: "percent" },
    ]);
  });
});

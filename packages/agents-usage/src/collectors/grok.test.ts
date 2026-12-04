import { describe, expect, it } from "vitest";
import type { HttpRequest } from "../host";
import { createFakeHost, FAKE_NOW_MS } from "../testHost";
import {
  collectGrok,
  GROK_BILLING_ENDPOINT,
  GROK_CREDITS_ENDPOINT,
  GROK_OAUTH_TOKEN_ENDPOINT,
  GROK_SETTINGS_ENDPOINT,
  parseGrokRefreshResponse,
  parseGrokUsage,
  refreshGrokOAuthToken,
} from "./grok";
import { GROK_GRPC_EMPTY_FRAME_BASE64, GROK_GRPC_ENDPOINT } from "./grokGrpc";

const NOW = 1_717_000_000_000;

function varint(value: number): number[] {
  const out: number[] = [];
  let next = value >>> 0;
  while (next >= 0x80) {
    out.push((next & 0x7f) | 0x80);
    next >>>= 7;
  }
  out.push(next);
  return out;
}

function frame(message: Uint8Array, flags = 0): Uint8Array {
  const header = Buffer.alloc(5);
  header[0] = flags;
  header.writeUInt32BE(message.length, 1);
  return Uint8Array.from(Buffer.concat([header, message]));
}

function creditsPayload(usedPercent: number, resetEpoch: number): Uint8Array {
  const percent = Buffer.alloc(4);
  percent.writeFloatLE(usedPercent, 0);
  return Uint8Array.from([0x0d, ...percent, 0x10, ...varint(resetEpoch)]);
}

const LIVE_GRPC_BODY = frame(creditsPayload(42.5, 1_800_000_000));

describe("parseGrokUsage", () => {
  it("a monthly credit allowance and plan", () => {
    const billing = {
      config: {
        monthlyLimit: { val: 60_000 },
        used: { val: 4277 },
        onDemandCap: { val: 0 },
        billingPeriodStart: "2026-05-01T00:00:00+00:00",
        billingPeriodEnd: "2026-06-01T00:00:00+00:00",
      },
    };
    const settings = { subscription_tier_display: "SuperGrok" };
    const snap = parseGrokUsage(billing, settings, NOW);

    expect(snap).toEqual({
      providerId: "grok",
      status: "ok",
      fetchedAt: 1717000000000,
      plan: "SuperGrok",
      windows: [
        {
          id: "monthly",
          label: "Monthly credits",
          unit: "credits",
          used: 4277,
          limit: 60000,
          usedPercent: 7.128333333333334,
          resetsAt: 1780272000000,
        },
      ],
    });
  });

  it("a weekly unified credit percentage", () => {
    const snap = parseGrokUsage(
      {
        config: {
          currentPeriod: {
            start: "2026-08-06T12:11:31.068747-07:00",
            end: "2026-08-13T12:11:31.068747-07:00",
          },
          creditUsagePercent: 63,
          monthlyLimit: { val: 0 },
          used: { val: 0 },
        },
      },
      undefined,
      NOW,
    );

    expect(snap).toEqual({
      providerId: "grok",
      status: "ok",
      fetchedAt: 1717000000000,
      windows: [
        {
          id: "monthly",
          label: "Weekly credits",
          unit: "credits",
          usedPercent: 63,
          resetsAt: 1786648291068,
        },
      ],
    });
  });

  it("a missing billing config", () => {
    const snap = parseGrokUsage({}, undefined, NOW);
    expect(snap).toEqual({
      providerId: "grok",
      status: "ok",
      fetchedAt: 1717000000000,
      windows: [
        {
          id: "monthly",
          label: "Credits",
          unit: "credits",
          usedPercent: 0,
        },
      ],
    });
  });
});

describe("collectGrok cookie session", () => {
  // LIVE_GRPC_BODY's reset sits far beyond a plausible billing cycle, so the
  // window keeps the bare label and there is no plan without a CLI token.
  const grpcCreditsSnapshot = {
    providerId: "grok",
    status: "ok",
    fetchedAt: FAKE_NOW_MS,
    windows: [
      {
        id: "monthly",
        label: "Credits",
        unit: "credits",
        usedPercent: 42.5,
        resetsAt: 1_800_000_000_000,
      },
    ],
  };

  it("collects credits usage from a captured browser cookie", async () => {
    const seen: HttpRequest[] = [];
    const host = createFakeHost({
      secrets: { grok: { cookie: "sso=abc" } },
      routes: { [GROK_GRPC_ENDPOINT]: { bodyBytes: LIVE_GRPC_BODY } },
      onRequest: (req) => seen.push(req),
    });

    const snap = await collectGrok(host);

    expect(snap).toEqual(grpcCreditsSnapshot);
    expect(seen).toEqual([
      {
        method: "POST",
        url: GROK_GRPC_ENDPOINT,
        headers: {
          Cookie: "sso=abc",
          Origin: "https://grok.com",
          Referer: "https://grok.com/?_s=usage",
          Accept: "*/*",
          "Content-Type": "application/grpc-web-text",
          "x-grpc-web": "1",
          "x-user-agent": "connect-es/2.1.1",
          "User-Agent": "Poracode",
        },
        body: GROK_GRPC_EMPTY_FRAME_BASE64,
        timeoutMs: 15_000,
      },
    ]);
  });

  it("labels the window monthly when the reset is further out than a weekly cycle", async () => {
    const resetEpoch = FAKE_NOW_MS / 1000 + 20 * 86_400;
    const host = createFakeHost({
      secrets: { grok: { cookie: "sso=abc" } },
      routes: { [GROK_GRPC_ENDPOINT]: { bodyBytes: frame(creditsPayload(16, resetEpoch)) } },
    });

    const snap = await collectGrok(host);

    expect(snap).toEqual({
      providerId: "grok",
      status: "ok",
      fetchedAt: FAKE_NOW_MS,
      windows: [
        {
          id: "monthly",
          label: "Monthly credits",
          unit: "credits",
          usedPercent: 16,
          resetsAt: resetEpoch * 1000,
        },
      ],
    });
  });

  it("borrows the plan for cookie usage when the token path fails", async () => {
    const host = createFakeHost({
      secrets: { grok: { cookie: "sso=abc" } },
      tokens: { grok: { accessToken: "cli-token" } },
      routes: {
        [GROK_BILLING_ENDPOINT]: { status: 500 },
        [GROK_GRPC_ENDPOINT]: { bodyBytes: LIVE_GRPC_BODY },
        [GROK_SETTINGS_ENDPOINT]: {
          body: JSON.stringify({ subscription_tier_display: "SuperGrok Heavy" }),
        },
      },
    });

    const snap = await collectGrok(host);

    // Cookie stays the usage source; the token only supplies the tier.
    expect(snap).toEqual({ ...grpcCreditsSnapshot, plan: "SuperGrok Heavy" });
  });

  it("keeps cookie usage when the plan lookup fails", async () => {
    const host = createFakeHost({
      secrets: { grok: { cookie: "sso=abc" } },
      tokens: { grok: { accessToken: "cli-token" } },
      routes: {
        [GROK_BILLING_ENDPOINT]: { status: 500 },
        [GROK_GRPC_ENDPOINT]: { bodyBytes: LIVE_GRPC_BODY },
        [GROK_SETTINGS_ENDPOINT]: { status: 500 },
      },
    });

    const snap = await collectGrok(host);

    expect(snap).toEqual(grpcCreditsSnapshot);
  });

  it("keeps the stored session on a transient failure (no token to fall back to)", async () => {
    // A stored grok.com cookie whose check 5xx's, with no CLI token. This must
    // not read as signed out: report a preserved `error`, not auth-missing, so a
    // blip (e.g. a not-yet-ready network at startup) never forces a re-login.
    const host = createFakeHost({
      secrets: { grok: { cookie: "sso=abc" } },
      routes: { [GROK_GRPC_ENDPOINT]: { status: 500 } },
    });
    const snap = await collectGrok(host);
    expect(snap).toEqual({
      providerId: "grok",
      status: "error",
      windows: [],
      fetchedAt: FAKE_NOW_MS,
      error: "grok.com session check failed (HTTP 500)",
    });
  });

  it("surfaces the gRPC status in the error when the edge rejects the request shape", async () => {
    // The regression that broke the card: HTTP 200 with a non-zero gRPC status in
    // the headers, which is how grok.com answers a request encoding it will not
    // accept. The reason has to reach the card, or the failure is undiagnosable.
    const host = createFakeHost({
      secrets: { grok: { cookie: "sso=abc" } },
      routes: {
        [GROK_GRPC_ENDPOINT]: {
          headers: { "grpc-status": "13", "grpc-message": "Missing%20request%20message." },
        },
      },
    });

    const snap = await collectGrok(host);

    expect(snap).toEqual({
      providerId: "grok",
      status: "error",
      windows: [],
      fetchedAt: FAKE_NOW_MS,
      error: "grok.com session check failed (grpc 13: Missing request message.)",
    });
  });

  it("reports auth-missing when the cookie is hard-rejected and there is no token", async () => {
    const host = createFakeHost({
      secrets: { grok: { cookie: "sso=expired" } },
      routes: { [GROK_GRPC_ENDPOINT]: { status: 401 } },
    });
    const snap = await collectGrok(host);
    expect(snap).toEqual({
      providerId: "grok",
      status: "auth-missing",
      windows: [],
      fetchedAt: FAKE_NOW_MS,
    });
  });
});

const BILLING_BODY = JSON.stringify({
  config: {
    monthlyLimit: { val: 60_000 },
    used: { val: 9600 },
    billingPeriodStart: "2024-05-01T00:00:00Z",
    billingPeriodEnd: "2024-06-01T00:00:00Z",
  },
});

describe("collectGrok token path", () => {
  const billingSnapshot = {
    providerId: "grok",
    status: "ok",
    fetchedAt: NOW,
    windows: [
      {
        id: "monthly",
        label: "Monthly credits",
        unit: "credits",
        used: 9600,
        limit: 60_000,
        usedPercent: 16,
        resetsAt: Date.parse("2024-06-01T00:00:00Z"),
      },
    ],
  };

  it("prefers the unified credits percentage over the legacy 0/0 placeholder", async () => {
    const urls: string[] = [];
    const host = createFakeHost({
      nowMs: NOW,
      tokens: { grok: { accessToken: "cli-token" } },
      routes: {
        [GROK_CREDITS_ENDPOINT]: {
          body: JSON.stringify({
            config: {
              creditUsagePercent: 63,
              billingPeriodStart: "2026-08-06T12:11:31.068747-07:00",
              billingPeriodEnd: "2026-08-13T12:11:31.068747-07:00",
            },
          }),
        },
        [GROK_BILLING_ENDPOINT]: {
          body: JSON.stringify({
            config: { monthlyLimit: { val: 0 }, used: { val: 0 } },
          }),
        },
        [GROK_SETTINGS_ENDPOINT]: { body: "{}" },
      },
      onRequest: (req) => urls.push(req.url),
    });

    const snap = await collectGrok(host);

    expect(snap).toEqual({
      providerId: "grok",
      status: "ok",
      fetchedAt: NOW,
      windows: [
        {
          id: "monthly",
          label: "Weekly credits",
          unit: "credits",
          usedPercent: 63,
          resetsAt: Date.parse("2026-08-13T12:11:31.068747-07:00"),
        },
      ],
    });
    expect(urls).toEqual([GROK_CREDITS_ENDPOINT, GROK_SETTINGS_ENDPOINT]);
  });

  it("prefers the CLI proxy over the cookie and reports plan plus credit amounts", async () => {
    const urls: string[] = [];
    const host = createFakeHost({
      nowMs: NOW,
      tokens: { grok: { accessToken: "cli-token" } },
      secrets: { grok: { cookie: "sso=abc" } },
      routes: {
        [GROK_BILLING_ENDPOINT]: { body: BILLING_BODY },
        // The field the live proxy returns, verbatim.
        [GROK_SETTINGS_ENDPOINT]: {
          body: JSON.stringify({ allow_access: true, subscription_tier_display: "X Premium+" }),
        },
      },
      onRequest: (req) => urls.push(req.url),
    });

    const snap = await collectGrok(host);

    expect(snap).toEqual({ ...billingSnapshot, plan: "X Premium+" });
    // The cookie path is never touched when the token path answers.
    expect(urls).toEqual([GROK_CREDITS_ENDPOINT, GROK_BILLING_ENDPOINT, GROK_SETTINGS_ENDPOINT]);
  });

  it("refreshes a rejected token through the host and retries once", async () => {
    const seen: string[] = [];
    const host = createFakeHost({
      nowMs: NOW,
      tokens: { grok: { accessToken: "stale", refreshToken: "r1" } },
      routes: {
        [GROK_BILLING_ENDPOINT]: { status: 401 },
        [GROK_SETTINGS_ENDPOINT]: { body: "{}" },
      },
      refreshOAuthToken: (providerId, token) => {
        seen.push(`${providerId}:${token.accessToken}`);
        return Promise.resolve({ accessToken: "fresh" });
      },
    });
    // Serve billing only to the refreshed token.
    const inner = host.http.request;
    host.http.request = (req) =>
      req.url === GROK_BILLING_ENDPOINT && req.headers?.Authorization === "Bearer fresh"
        ? Promise.resolve({ status: 200, headers: {}, body: BILLING_BODY })
        : inner(req);

    const snap = await collectGrok(host);

    expect(snap).toEqual(billingSnapshot);
    expect(seen).toEqual(["grok:stale"]);
  });

  it("reports auth-missing when no refreshed token is available", async () => {
    const host = createFakeHost({
      nowMs: NOW,
      tokens: { grok: { accessToken: "stale" } },
      routes: { [GROK_BILLING_ENDPOINT]: { status: 401 } },
    });

    const snap = await collectGrok(host);

    expect(snap).toEqual({
      providerId: "grok",
      status: "auth-missing",
      windows: [],
      fetchedAt: NOW,
      error: "token rejected (401)",
    });
  });

  it("falls back to the cookie when billing carries no credit fields", async () => {
    // The proxy's on-demand view: real billing dates, no allowance. Verbatim
    // shape from the live `?format=credits` response — it must not read as 0%.
    const host = createFakeHost({
      nowMs: NOW,
      tokens: { grok: { accessToken: "cli-token" } },
      secrets: { grok: { cookie: "sso=abc" } },
      routes: {
        [GROK_BILLING_ENDPOINT]: {
          body: JSON.stringify({
            config: {
              currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY" },
              onDemandCap: { val: 0 },
              onDemandUsed: { val: 0 },
              billingPeriodStart: "2026-07-23T19:11:31Z",
              billingPeriodEnd: "2026-07-30T19:11:31Z",
            },
          }),
        },
        [GROK_GRPC_ENDPOINT]: { bodyBytes: LIVE_GRPC_BODY },
      },
    });

    const snap = await collectGrok(host);

    expect(snap).toEqual({
      providerId: "grok",
      status: "ok",
      fetchedAt: NOW,
      windows: [
        {
          id: "monthly",
          label: "Credits",
          unit: "credits",
          usedPercent: 42.5,
          resetsAt: 1_800_000_000_000,
        },
      ],
    });
  });

  it("surfaces the billing failure when there is no cookie to fall back to", async () => {
    const host = createFakeHost({
      nowMs: NOW,
      tokens: { grok: { accessToken: "cli-token" } },
      routes: { [GROK_BILLING_ENDPOINT]: { status: 503 } },
    });

    const snap = await collectGrok(host);

    expect(snap).toEqual({
      providerId: "grok",
      status: "error",
      windows: [],
      fetchedAt: NOW,
      error: "grok billing check failed (HTTP 503)",
    });
  });

  it("reports auth-missing with neither credential", async () => {
    const snap = await collectGrok(createFakeHost({ nowMs: NOW }));
    expect(snap).toEqual({
      providerId: "grok",
      status: "auth-missing",
      windows: [],
      fetchedAt: NOW,
    });
  });
});

describe("Grok unified zero-usage periods", () => {
  const now = Date.parse("2026-10-26T05:12:00Z");
  const period = {
    start: "2026-10-26T01:59:39.567Z",
    end: "2026-11-02T01:59:39.567Z",
  };
  // Sanitized shape observed after the CLI's weekly pool reset to 0%.
  // Both endpoints returned HTTP 200; the credits view omitted its zero scalar
  // and legacy billing only carried a 0/0 placeholder.
  const zeroConfig = { isUnifiedBillingUser: true, currentPeriod: period };

  const weeklyWindow = {
    id: "monthly",
    label: "Weekly credits",
    unit: "credits",
    usedPercent: 0,
    resetsAt: Date.parse(period.end),
  };
  const zeroSnapshot = {
    providerId: "grok",
    status: "ok",
    fetchedAt: now,
    plan: "SuperGrok Lite",
    windows: [weeklyWindow],
  };
  const cookieSnapshot = {
    ...zeroSnapshot,
    windows: [
      {
        id: "monthly",
        label: "Credits",
        unit: "credits",
        usedPercent: 42.5,
        resetsAt: 1_800_000_000_000,
      },
    ],
  };

  function hostFor(config: Record<string, unknown>, cookie = true) {
    const requested: string[] = [];
    const routes = {
      [GROK_CREDITS_ENDPOINT]: { body: JSON.stringify({ config }) },
      [GROK_BILLING_ENDPOINT]: {
        body: JSON.stringify({ config: { monthlyLimit: { val: 0 }, used: { val: 0 } } }),
      },
      [GROK_SETTINGS_ENDPOINT]: {
        body: JSON.stringify({ subscription_tier_display: "SuperGrok Lite" }),
      },
      [GROK_GRPC_ENDPOINT]: { bodyBytes: LIVE_GRPC_BODY },
    };
    const host = createFakeHost({
      nowMs: now,
      tokens: { grok: { accessToken: "cli-token" } },
      ...(cookie ? { secrets: { grok: { cookie: "sso=fixture" } } } : {}),
      routes,
      onRequest: (request) => requested.push(request.url),
    });
    return { host, routes, requested };
  }

  it.each([false, true])(
    "reads omitted zero without a fallback (cookie available: %s)",
    async (cookie) => {
      const { host, requested } = hostFor(zeroConfig, cookie);
      const snapshot = await collectGrok(host);

      expect(snapshot).toEqual(zeroSnapshot);
      expect(requested).toEqual([GROK_CREDITS_ENDPOINT, GROK_SETTINGS_ENDPOINT]);
    },
  );

  it("refreshes a previous cycle's 72% reading to the new cycle's omitted zero", async () => {
    const previousPeriod = { start: "2026-10-19T01:59:39.567Z", end: period.start };
    const { host, routes } = hostFor({
      ...zeroConfig,
      currentPeriod: previousPeriod,
      creditUsagePercent: 72,
    });
    host.now = () => Date.parse("2026-10-26T01:57:53Z");
    const previous = await collectGrok(host);
    expect(previous).toEqual({
      ...zeroSnapshot,
      fetchedAt: Date.parse("2026-10-26T01:57:53Z"),
      windows: [{ ...weeklyWindow, usedPercent: 72, resetsAt: Date.parse(period.start) }],
    });

    routes[GROK_CREDITS_ENDPOINT] = { body: JSON.stringify({ config: zeroConfig }) };
    host.now = () => now;
    const refreshed = await collectGrok(host);
    expect(refreshed).toEqual(zeroSnapshot);
  });

  const malformedPeriods = [
    { label: "object start", currentPeriod: { ...period, start: {} } },
    { label: "array start", currentPeriod: { ...period, start: [] } },
    { label: "boolean start", currentPeriod: { ...period, start: true } },
    { label: "object end", currentPeriod: { ...period, end: {} } },
    { label: "array end", currentPeriod: { ...period, end: [] } },
    { label: "boolean end", currentPeriod: { ...period, end: false } },
  ];

  it.each(malformedPeriods)("uses valid legacy billing for $label", async ({ currentPeriod }) => {
    const { host, routes, requested } = hostFor({ ...zeroConfig, currentPeriod });
    routes[GROK_BILLING_ENDPOINT] = {
      body: JSON.stringify({
        config: {
          monthlyLimit: { val: 100 },
          used: { val: 42 },
          billingPeriodStart: period.start,
          billingPeriodEnd: period.end,
        },
      }),
    };

    const snapshot = await collectGrok(host);

    expect(snapshot).toEqual({
      ...zeroSnapshot,
      windows: [{ ...weeklyWindow, usedPercent: 42, used: 42, limit: 100 }],
    });
    expect(requested).toEqual([
      GROK_CREDITS_ENDPOINT,
      GROK_BILLING_ENDPOINT,
      GROK_SETTINGS_ENDPOINT,
    ]);
  });

  it.each(malformedPeriods)(
    "uses the cookie when both billing responses have $label",
    async ({ currentPeriod }) => {
      const { host, routes, requested } = hostFor({ ...zeroConfig, currentPeriod });
      routes[GROK_BILLING_ENDPOINT] = routes[GROK_CREDITS_ENDPOINT];

      const snapshot = await collectGrok(host);

      expect(snapshot).toEqual(cookieSnapshot);
      expect(requested).toEqual([
        GROK_CREDITS_ENDPOINT,
        GROK_BILLING_ENDPOINT,
        GROK_GRPC_ENDPOINT,
        GROK_SETTINGS_ENDPOINT,
      ]);
    },
  );

  it.each([1, 1000])("preserves numeric period bounds at epoch scale %s", async (scale) => {
    const { host, requested } = hostFor({
      ...zeroConfig,
      currentPeriod: {
        start: Date.parse(period.start) / scale,
        end: Date.parse(period.end) / scale,
      },
    });

    const snapshot = await collectGrok(host);

    expect(snapshot).toEqual(zeroSnapshot);
    expect(requested).toEqual([GROK_CREDITS_ENDPOINT, GROK_SETTINGS_ENDPOINT]);
  });

  it.each([
    ["missing unified marker", { currentPeriod: period }],
    ["false unified marker", { ...zeroConfig, isUnifiedBillingUser: false }],
    ["non-boolean marker", { ...zeroConfig, isUnifiedBillingUser: "true" }],
    ["missing period", { isUnifiedBillingUser: true }],
    ["missing start", { ...zeroConfig, currentPeriod: { end: period.end } }],
    ["missing end", { ...zeroConfig, currentPeriod: { start: period.start } }],
    ["invalid start", { ...zeroConfig, currentPeriod: { ...period, start: "invalid" } }],
    ["invalid end", { ...zeroConfig, currentPeriod: { ...period, end: "invalid" } }],
    ["reversed period", { ...zeroConfig, currentPeriod: { start: period.end, end: period.start } }],
    [
      "expired period",
      { ...zeroConfig, currentPeriod: { start: "2026-10-19T01:59:39Z", end: period.start } },
    ],
    [
      "future period",
      { ...zeroConfig, currentPeriod: { start: period.end, end: "2026-11-09T01:59:39Z" } },
    ],
    ["empty period", { ...zeroConfig, currentPeriod: { start: period.start, end: period.start } }],
    ["null percentage", { ...zeroConfig, creditUsagePercent: null }],
    ["string percentage", { ...zeroConfig, creditUsagePercent: "0" }],
    ["negative percentage", { ...zeroConfig, creditUsagePercent: -1 }],
    ["out-of-range percentage", { ...zeroConfig, creditUsagePercent: 101 }],
  ])("keeps the existing cookie fallback for %s", async (_label, config) => {
    const { host, requested } = hostFor(config);
    const snapshot = await collectGrok(host);
    expect(snapshot).toEqual(cookieSnapshot);
    expect(requested).toEqual([
      GROK_CREDITS_ENDPOINT,
      GROK_BILLING_ENDPOINT,
      GROK_GRPC_ENDPOINT,
      GROK_SETTINGS_ENDPOINT,
    ]);
  });
});

describe("parseGrokRefreshResponse", () => {
  it("a response without a new refresh token", () => {
    expect(parseGrokRefreshResponse({ access_token: "a", expires_in: 3600 }, NOW, "keep")).toEqual({
      accessToken: "a",
      refreshToken: "keep",
      expiresAt: NOW + 3_600_000,
    });
  });

  it("a response with a new refresh token", () => {
    expect(
      parseGrokRefreshResponse({ access_token: "a", refresh_token: "b", expires_in: 60 }, NOW, "r"),
    ).toEqual({ accessToken: "a", refreshToken: "b", expiresAt: NOW + 60_000 });
  });

  it("a missing access token", () => {
    expect(parseGrokRefreshResponse({ expires_in: 3600 }, NOW, "r")).toBeUndefined();
  });

  it("a missing lifetime", () => {
    expect(parseGrokRefreshResponse({ access_token: "a" }, NOW, "r")).toBeUndefined();
  });

  it("a zero lifetime", () => {
    expect(
      parseGrokRefreshResponse({ access_token: "a", expires_in: 0 }, NOW, "r"),
    ).toBeUndefined();
  });

  it("a string response", () => {
    expect(parseGrokRefreshResponse("nope", NOW, "r")).toBeUndefined();
  });
});

describe("grok OAuth refresh", () => {
  it("posts the refresh_token grant with the creds file's client id", async () => {
    const seen: HttpRequest[] = [];
    const host = createFakeHost({
      nowMs: NOW,
      routes: {
        [GROK_OAUTH_TOKEN_ENDPOINT]: {
          body: JSON.stringify({ access_token: "fresh", expires_in: 7200 }),
        },
      },
      onRequest: (req) => seen.push(req),
    });

    const refreshed = await refreshGrokOAuthToken(
      host.http,
      { refreshToken: "r1", clientId: "cli-client" },
      NOW,
    );

    expect(refreshed).toEqual({
      accessToken: "fresh",
      refreshToken: "r1",
      expiresAt: NOW + 7_200_000,
    });
    expect(seen).toEqual([
      {
        method: "POST",
        url: GROK_OAUTH_TOKEN_ENDPOINT,
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
          "User-Agent": "Poracode",
        },
        body: "grant_type=refresh_token&client_id=cli-client&refresh_token=r1",
        timeoutMs: 15_000,
      },
    ]);
  });

  it("returns undefined on a rejected refresh", async () => {
    const host = createFakeHost({
      routes: { [GROK_OAUTH_TOKEN_ENDPOINT]: { status: 400 } },
    });
    expect(
      await refreshGrokOAuthToken(host.http, { refreshToken: "r", clientId: "c" }, NOW),
    ).toBeUndefined();
  });

  it("returns undefined on an unparseable refresh", async () => {
    const host = createFakeHost({
      routes: { [GROK_OAUTH_TOKEN_ENDPOINT]: { body: "<html>" } },
    });
    expect(
      await refreshGrokOAuthToken(host.http, { refreshToken: "r", clientId: "c" }, NOW),
    ).toBeUndefined();
  });
});

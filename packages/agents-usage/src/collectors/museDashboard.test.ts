import { describe, expect, it, vi } from "vitest";
import type { HostPort, HttpRequest } from "../host";
import { createFakeHost, FAKE_NOW_MS } from "../testHost";
import { collectMuseBilling, museSpendWindow, parseMuseSpend } from "./museDashboard";

const TEAM = "team-123";
const PORTAL = "https://dev.meta.ai/api/portal";
const span = museSpendWindow(FAKE_NOW_MS);
const SPEND_URL = `${PORTAL}/teams/${TEAM}/usage?metric=USAGE_BILLABLE_COST&start_date=${span.start}&end_date=${span.end}&timezone=UTC`;
const SECRETS = { muse: { cookie: "llm_sess=test", teamId: TEAM } };
const SPEND = {
  metric: "usage_billable_cost",
  series: [
    {
      type: "PER_MODEL",
      identifier: "model-a",
      data_points: [{ date: "2026-09-01", value: 101000000 }],
    },
    {
      type: "PER_MODEL",
      identifier: "model-b",
      data_points: [{ date: "2026-09-01", value: 40000000 }],
    },
  ],
};
const json = (payload: unknown) => ({ status: 200, body: JSON.stringify(payload) });

describe("Muse billed-spend parsers", () => {
  it("uses an inclusive trailing 30-day UTC window", () => {
    expect(museSpendWindow(Date.UTC(2026, 8, 4))).toEqual({
      start: "2026-08-06",
      end: "2026-09-04",
    });
  });

  it("sums billable model series in 1e-8 USD units", () => {
    expect(parseMuseSpend(SPEND)).toBe(1.41);
  });

  it("prefers TOTAL to prevent double counting model series", () => {
    expect(
      parseMuseSpend({
        ...SPEND,
        series: [...SPEND.series, { type: "TOTAL", data_points: [{ value: 141000000 }] }],
      }),
    ).toBe(1.41);
  });

  it("supports the dashboard's formatted and raw money objects", () => {
    expect(
      parseMuseSpend({
        ...SPEND,
        series: [
          {
            type: "TOTAL",
            data_points: [
              { value: { formatted_amount: "$1.01" } },
              { value: { amount: "30000000" } },
              { value: { value: 10000000 } },
            ],
          },
        ],
      }),
    ).toBe(1.41);
  });

  it("keeps an explicit zero bill but rejects missing, malformed or negative spend", () => {
    expect(parseMuseSpend({ metric: "usage_billable_cost", series: [] })).toBe(0);
    expect(
      parseMuseSpend({ metric: "usage_billable_cost", series: [{ data_points: [{ value: 0 }] }] }),
    ).toBe(0);
    for (const value of [
      {},
      null,
      { ...SPEND, metric: "output_tokens" },
      { ...SPEND, series: [{}] },
      { ...SPEND, series: [{ data_points: [{ value: "bad" }] }] },
      {
        metric: "usage_billable_cost",
        series: [{ data_points: [{ value: -100000000 }] }],
      },
    ]) {
      expect(parseMuseSpend(value)).toBeUndefined();
    }
  });
});

describe("collectMuseBilling", () => {
  it("reads only the linked team's billed spend", async () => {
    const requests: HttpRequest[] = [];
    const host = createFakeHost({
      secrets: SECRETS,
      onRequest: (req) => requests.push(req),
      routes: { [SPEND_URL]: json(SPEND) },
    });
    expect(await collectMuseBilling(host, "llm_sess=test", TEAM, FAKE_NOW_MS)).toEqual({
      status: "ok",
      cost: { currency: "USD", amount: 1.41, period: "30d", estimated: false },
    });
    expect(requests.map((req) => req.url)).toEqual([SPEND_URL]);
    for (const req of requests) {
      expect(req.headers).toMatchObject({ Cookie: "llm_sess=test", Accept: "application/json" });
      expect(req.method ?? "GET").toBe("GET");
      expect(req.timeoutMs).toBe(15000);
    }
  });

  it("requires an explicit linked team: no cookie+team link makes no HTTP call", async () => {
    const requests: HttpRequest[] = [];
    const host = createFakeHost({
      secrets: { muse: { cookie: "llm_sess=test" } },
      onRequest: (req) => requests.push(req),
      routes: { [`${PORTAL}/teams`]: json({ teams: [{ team_id: TEAM }] }) },
    });
    expect(await collectMuseBilling(host, "llm_sess=test", "", FAKE_NOW_MS)).toEqual({
      status: "auth-missing",
    });
    expect(await collectMuseBilling(host, "", TEAM, FAKE_NOW_MS)).toEqual({
      status: "auth-missing",
    });
    // Legacy single-team auto-resolution is gone: the teams endpoint is not read.
    expect(requests).toEqual([]);
  });

  it("never looks up or guesses a team for an older cookie-only session", async () => {
    const requests: HttpRequest[] = [];
    const host = createFakeHost({
      secrets: { muse: { cookie: "llm_sess=test" } },
      onRequest: (req) => requests.push(req),
      routes: { [SPEND_URL]: json(SPEND) },
    });
    expect((await collectMuseBilling(host, "llm_sess=test", "", FAKE_NOW_MS)).status).toBe(
      "auth-missing",
    );
    expect(requests).toEqual([]);
  });

  it("uses the supplied team without reading stored secrets", async () => {
    const getSecret = vi.fn<HostPort["credentials"]["getSecret"]>(async () => "stored-team");
    const host = createFakeHost({ routes: { [SPEND_URL]: json(SPEND) } });
    host.credentials.getSecret = getSecret;
    expect((await collectMuseBilling(host, "llm_sess=test", TEAM, FAKE_NOW_MS)).status).toBe("ok");
    expect(getSecret).not.toHaveBeenCalled();
  });

  it.each([401, 403, 429, 500])("classifies billed-spend HTTP %i", async (status) => {
    const host = createFakeHost({ secrets: SECRETS, routes: { [SPEND_URL]: { status } } });
    expect((await collectMuseBilling(host, "llm_sess=test", TEAM, FAKE_NOW_MS)).status).toBe(
      status === 429 ? "rate-limited" : status === 500 ? "error" : "auth-missing",
    );
  });

  it.each([401, 403])(
    "reports a rejected session so the UI can offer a reconnect",
    async (status) => {
      const host = createFakeHost({ secrets: SECRETS, routes: { [SPEND_URL]: { status } } });
      expect(await collectMuseBilling(host, "llm_sess=test", TEAM, FAKE_NOW_MS)).toEqual({
        status: "auth-missing",
      });
    },
  );

  it("scopes a rate limit to the linked team with the server's Retry-After", async () => {
    const host = createFakeHost({
      secrets: SECRETS,
      routes: { [SPEND_URL]: { status: 429, headers: { "retry-after": "300" } } },
    });
    expect(await collectMuseBilling(host, "llm_sess=test", TEAM, FAKE_NOW_MS)).toEqual({
      status: "rate-limited",
      rateLimitedUntil: FAKE_NOW_MS + 300000,
    });
  });

  it("treats malformed or failed responses as a failed optional read", async () => {
    for (const body of ["<html>login</html>", "{}", '{"error":"unavailable"}']) {
      const host = createFakeHost({ secrets: SECRETS, routes: { [SPEND_URL]: { body } } });
      expect((await collectMuseBilling(host, "llm_sess=test", TEAM, FAKE_NOW_MS)).status).not.toBe(
        "ok",
      );
    }
    const offline = createFakeHost({ secrets: SECRETS });
    offline.http.request = async () => {
      throw new Error("offline");
    };
    expect(await collectMuseBilling(offline, "llm_sess=test", TEAM, FAKE_NOW_MS)).toEqual({
      status: "error",
    });
  });

  it("encodes the saved team as one path segment", async () => {
    const requests: HttpRequest[] = [];
    await collectMuseBilling(
      createFakeHost({
        secrets: { muse: { cookie: "llm_sess=test", teamId: "team/with?chars" } },
        onRequest: (req) => requests.push(req),
      }),
      "llm_sess=test",
      "team/with?chars",
      FAKE_NOW_MS,
    );
    expect(
      requests.every((req) => req.url.startsWith(`${PORTAL}/teams/team%2Fwith%3Fchars/`)),
    ).toBe(true);
  });
});

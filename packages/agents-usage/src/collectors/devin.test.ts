import type { HttpRequest } from "../host";
import { describe, expect, it, vi } from "vitest";
import { createFakeHost } from "../testHost";
import { collectDevin, parseDevinUsage } from "./devin";

const endpoint =
  "https://server.codeium.com/exa.seat_management_pb.SeatManagementService/GetUserStatus";
const quota = {
  planInfo: { planName: "Pro" },
  dailyQuotaRemainingPercent: 80,
  weeklyQuotaRemainingPercent: 50,
  dailyQuotaResetAtUnix: "1800000000",
};
const response = (planStatus: unknown) => ({ userStatus: { planStatus } });
const pro = response(quota);

describe("Devin quota collector", () => {
  it("maps daily and weekly remaining percentages and reset seconds", () => {
    expect(parseDevinUsage(pro, 1)).toMatchObject({
      status: "ok",
      plan: "Pro",
      windows: [
        { id: "daily", usedPercent: 20, resetsAt: 1800000000000 },
        { id: "weekly", usedPercent: 50 },
      ],
    });
  });
  it("hides the daily quota for weekly-only plans and keeps overage as balance", () => {
    const result = parseDevinUsage(
      response({ ...quota, planInfo: { hideDailyQuota: true }, overageBalanceMicros: "2000000" }),
      1,
    );
    expect(result.windows.map((w) => w.id)).toEqual(["weekly"]);
    expect(result.credits).toEqual({ balance: 2, currency: "USD" });
  });
  it("treats an omitted weekly percentage with a reset as exhausted", () => {
    expect(
      parseDevinUsage(
        response({
          planInfo: { planName: "Max", hideDailyQuota: true },
          dailyQuotaRemainingPercent: 100,
          dailyQuotaResetAtUnix: "1794297600",
          weeklyQuotaResetAtUnix: "1794729600",
          overageBalanceMicros: "-238996",
        }),
        1,
      ),
    ).toMatchObject({
      status: "ok",
      plan: "Max",
      windows: [{ id: "weekly", usedPercent: 100, resetsAt: 1794729600000 }],
      credits: { balance: -0.238996, currency: "USD" },
    });
  });
  it("treats an omitted daily percentage with a reset as exhausted", () => {
    expect(
      parseDevinUsage(
        response({
          planInfo: { planName: "Pro" },
          dailyQuotaResetAtUnix: "1800000000",
          weeklyQuotaRemainingPercent: 50,
        }),
        1,
      ).windows,
    ).toMatchObject([
      { id: "daily", usedPercent: 100, resetsAt: 1800000000000 },
      { id: "weekly", usedPercent: 50 },
    ]);
  });
  it("does not invent a window for an omitted percentage with a zero reset", () => {
    expect(
      parseDevinUsage(response({ planInfo: { planName: "Pro" }, weeklyQuotaResetAtUnix: "0" }), 1)
        .windows,
    ).toEqual([]);
  });
  it.each([
    { name: "rejects a null quota body", body: null },
    {
      name: "daily pct above 100: rejected",
      body: response({ ...quota, dailyQuotaRemainingPercent: 101 }),
    },
    {
      name: "string weekly pct: rejected",
      body: response({ ...quota, weeklyQuotaRemainingPercent: "50" }),
    },
  ])("$name", ({ body }) => {
    expect(parseDevinUsage(body, 1).status).toBe("error");
  });
  it("reports unsupported when the account has no quota windows", () => {
    expect(parseDevinUsage(response({ planInfo: { planName: "Enterprise" } }), 1).status).toBe(
      "unsupported",
    );
    expect(parseDevinUsage({}, 1).status).toBe("error");
  });
  it.each([
    { name: "retains numeric zero overage balance", balance: 0 },
    { name: "retains string zero overage balance", balance: "0" },
  ])("$name", ({ balance }) => {
    expect(
      parseDevinUsage(response({ ...quota, overageBalanceMicros: balance }), 1).credits,
    ).toEqual({
      balance: 0,
      currency: "USD",
    });
  });
  it("retains a balance-only account without inventing quota windows", () => {
    expect(
      parseDevinUsage(
        response({ planInfo: { planName: "Pro" }, overageBalanceMicros: "2000000" }),
        1,
      ),
    ).toMatchObject({
      status: "ok",
      windows: [],
      plan: "Pro",
      credits: { balance: 2, currency: "USD" },
    });
  });
  it("keeps the snapshot when the overage balance is negative", () => {
    expect(
      parseDevinUsage(
        response({
          planInfo: { planName: "Max", hideDailyQuota: true },
          weeklyQuotaRemainingPercent: 99,
          weeklyQuotaResetAtUnix: "1794729600",
          overageBalanceMicros: "-238996",
        }),
        1,
      ),
    ).toMatchObject({
      status: "ok",
      plan: "Max",
      windows: [{ id: "weekly", usedPercent: 1, resetsAt: 1794729600000 }],
      credits: { balance: -0.238996, currency: "USD" },
    });
  });
  it("accepts a numeric negative balance", () => {
    expect(
      parseDevinUsage(response({ ...quota, overageBalanceMicros: -5000000 }), 1).credits,
    ).toEqual({ balance: -5, currency: "USD" });
  });
  it.each(["abc", "1.5"])(
    "drops a malformed balance %s without failing the snapshot",
    (balance) => {
      const result = parseDevinUsage(response({ ...quota, overageBalanceMicros: balance }), 1);
      expect(result.status).toBe("ok");
      expect(result.windows.map((w) => w.id)).toEqual(["daily", "weekly"]);
      expect(result.credits).toBeUndefined();
    },
  );
  it("does not make requests without credentials", async () => {
    const onRequest = vi.fn<(request: HttpRequest) => void>();
    expect((await collectDevin(createFakeHost({ onRequest }))).status).toBe("auth-missing");
    expect(onRequest).not.toHaveBeenCalled();
  });
  it.each([
    [401, "auth-missing"],
    [403, "auth-missing"],
    [429, "rate-limited"],
    [500, "error"],
  ] as const)("handles HTTP %s", async (status, expected) => {
    const result = await collectDevin(
      createFakeHost({
        tokens: { devin: { accessToken: "example" } },
        routes: { [endpoint]: { status } },
      }),
    );
    expect(result.status).toBe(expected);
  });
  it("posts credentials only to the configured HTTPS origin and forbids redirects", async () => {
    const onRequest = vi.fn<(request: HttpRequest) => void>();
    await collectDevin(
      createFakeHost({
        tokens: {
          devin: { accessToken: "example", raw: { baseUrl: "https://enterprise.example" } },
        },
        onRequest,
      }),
    );
    expect(onRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        url: endpoint.replace("server.codeium.com", "enterprise.example"),
        redirect: "error",
        body: JSON.stringify({
          metadata: {
            apiKey: "example",
            ideName: "devin",
            ideVersion: "1.108.2",
            extensionName: "devin",
            extensionVersion: "1.108.2",
            locale: "en",
          },
        }),
      }),
    );
  });
  it.each([
    { name: "refuses an insecure HTTP endpoint", baseUrl: "http://insecure.example" },
    { name: "embedded credentials: refused", baseUrl: "https://user:password@example.com" },
    { name: "refuses a non-URL endpoint", baseUrl: "not a URL" },
  ])("$name", async ({ baseUrl }) => {
    const onRequest = vi.fn<(request: HttpRequest) => void>();
    expect(
      (
        await collectDevin(
          createFakeHost({
            tokens: { devin: { accessToken: "example", raw: { baseUrl } } },
            onRequest,
          }),
        )
      ).status,
    ).toBe("error");
    expect(onRequest).not.toHaveBeenCalled();
  });
  it("does not expose response bodies in errors", async () => {
    const result = await collectDevin(
      createFakeHost({
        tokens: { devin: { accessToken: "example" } },
        routes: { [endpoint]: { body: "private invalid body" } },
      }),
    );
    expect(result.status).toBe("error");
    expect(JSON.stringify(result)).not.toContain("private");
  });
});

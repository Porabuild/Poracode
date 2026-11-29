import { parseRetryAfter } from "../formatters";
import type { HostPort } from "../host";
import type { UsageSnapshot } from "../types";

/**
 * Optional Muse billed spend for one explicitly linked dashboard team.
 *
 * Quota and plan come from the CLI (`muse usage --json`); this source adds only
 * the 30-day billed-spend figure that requires the stored browser session. A
 * missing, rejected, or failing session must therefore never remove healthy CLI
 * meters — the caller composes the two and treats this as enrichment.
 */

export const MUSE_PROVIDER_ID = "muse" as const;
export const MUSE_DASHBOARD_URL = "https://dev.meta.ai/usage";
const MUSE_API_URL = "https://dev.meta.ai/api";
const REQUEST_TIMEOUT_MS = 15_000;
const SPEND_WINDOW_DAYS = 30;

/** UTC dates matching the dashboard's inclusive trailing spend window. */
export function museSpendWindow(nowMs: number): { start: string; end: string } {
  const isoDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  return { start: isoDate(nowMs - (SPEND_WINDOW_DAYS - 1) * 86_400_000), end: isoDate(nowMs) };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function numberFrom(value: unknown): number | undefined {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return undefined;
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

/** Matches the dashboard's usageMetricValue: raw billable cost is 1e-8 USD. */
function billableCost(value: unknown): number | undefined {
  const money = record(value);
  if (money?.formatted_amount != null) {
    return numberFrom(String(money.formatted_amount).replace(/[^0-9.-]/g, ""));
  }
  const raw = numberFrom(money ? (money.amount ?? money.value) : value);
  return raw === undefined ? undefined : raw / 1e8;
}

/** Prefer TOTAL when present, otherwise sum model series without double counting. */
export function parseMuseSpend(payload: unknown): number | undefined {
  const data = record(payload);
  if (data?.metric !== "usage_billable_cost" || !Array.isArray(data.series)) return undefined;
  const total = data.series.find((entry) => record(entry)?.type === "TOTAL");
  const series = total ? [total] : data.series;
  let sum = 0;
  for (const entry of series) {
    const points = record(entry)?.data_points;
    if (!Array.isArray(points)) return undefined;
    for (const point of points) {
      const amount = billableCost(record(point)?.value);
      if (amount === undefined) return undefined;
      sum += amount;
    }
  }
  // Zero is real data: an account with no bill in the window reports 0.
  return Number.isFinite(sum) && sum >= 0 ? Math.round(sum * 100) / 100 : undefined;
}

export type MuseBillingResult =
  | { status: "ok"; cost: NonNullable<UsageSnapshot["cost"]> }
  | { status: "auth-missing" }
  | { status: "rate-limited"; rateLimitedUntil?: number }
  | { status: "error" };

type PortalResult =
  | { status: "ok"; payload: unknown }
  | { status: "auth-missing" | "error" }
  | { status: "rate-limited"; rateLimitedUntil?: number };

async function fetchMuseApi(host: HostPort, cookie: string, path: string): Promise<PortalResult> {
  const response = await host.http
    .request({
      url: `${MUSE_API_URL}${path}`,
      headers: { Cookie: cookie, Accept: "application/json", Referer: MUSE_DASHBOARD_URL },
      timeoutMs: REQUEST_TIMEOUT_MS,
    })
    .catch(() => undefined);
  if (!response) return { status: "error" };
  if (response.status === 401 || response.status === 403) return { status: "auth-missing" };
  if (response.status === 429) {
    const retryAt = parseRetryAfter(response.headers["retry-after"], host.now());
    return {
      status: "rate-limited",
      ...(retryAt !== undefined ? { rateLimitedUntil: retryAt } : {}),
    };
  }
  if (response.status < 200 || response.status >= 300) return { status: "error" };
  try {
    return { status: "ok", payload: JSON.parse(response.body) as unknown };
  } catch {
    return { status: "error" };
  }
}

/**
 * Read 30-day billed spend for one explicitly linked team; quota and account
 * are not read. The caller supplies the stored cookie and team, so a missing
 * link does no HTTP at all — an older cookie-only session reconnects through
 * the optional sign-in flow to capture its team rather than guessing one.
 */
export async function collectMuseBilling(
  host: HostPort,
  cookie: string,
  teamId: string,
  nowMs: number,
): Promise<MuseBillingResult> {
  const team = teamId.trim();
  if (!cookie.trim() || !team) return { status: "auth-missing" };
  const span = museSpendWindow(nowMs);
  const query = new URLSearchParams({
    metric: "USAGE_BILLABLE_COST",
    start_date: span.start,
    end_date: span.end,
    timezone: "UTC",
  });
  const usage = await fetchMuseApi(
    host,
    cookie,
    `/portal/teams/${encodeURIComponent(team)}/usage?${query}`,
  );
  if (usage.status !== "ok") return usage;
  const amount = parseMuseSpend(usage.payload);
  if (amount === undefined) return { status: "error" };
  return {
    status: "ok",
    cost: { currency: "USD", amount, period: "30d", estimated: false },
  };
}

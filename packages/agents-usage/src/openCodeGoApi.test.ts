import { describe, expect, it } from "vitest";
import type { HttpClient, HttpRequest, HttpResponse } from "./host";
import { fetchOpenCodeGoApiUsage, parseOpenCodeGoApiWindows } from "./openCodeGoApi";

function stubHttp(responder: (req: HttpRequest) => HttpResponse): {
  http: HttpClient;
  calls: HttpRequest[];
} {
  const calls: HttpRequest[] = [];
  return {
    calls,
    http: {
      request(req: HttpRequest): Promise<HttpResponse> {
        calls.push(req);
        return Promise.resolve(responder(req));
      },
    },
  };
}

const ok = (body: string): HttpResponse => ({ status: 200, headers: {}, body });

const USAGE_BODY = JSON.stringify({
  usage: {
    rolling: { status: "ok", percent: 9, resetsAt: "2026-09-20T10:00:00.000Z" },
    weekly: { status: "ok", percent: 12, resetsAt: "2026-09-22T00:00:00.000Z" },
    monthly: { status: "ok", percent: 3, resetsAt: "2026-10-01T00:00:00.000Z" },
  },
});

describe("parseOpenCodeGoApiWindows", () => {
  it("maps rolling/weekly/monthly to the canonical window ids with resetsAt", () => {
    expect(parseOpenCodeGoApiWindows(USAGE_BODY)).toEqual([
      {
        id: "session-5h",
        label: "Rolling",
        usedPercent: 9,
        unit: "percent",
        resetsAt: Date.parse("2026-09-20T10:00:00.000Z"),
      },
      {
        id: "weekly",
        label: "Weekly",
        usedPercent: 12,
        unit: "percent",
        resetsAt: Date.parse("2026-09-22T00:00:00.000Z"),
      },
      {
        id: "monthly",
        label: "Monthly",
        usedPercent: 3,
        unit: "percent",
        resetsAt: Date.parse("2026-10-01T00:00:00.000Z"),
      },
    ]);
  });

  it("omits resetsAt when absent or unparseable and clamps percent to 0-100", () => {
    const body = JSON.stringify({
      usage: {
        rolling: { status: "ok", percent: 140, resetsAt: "not-a-date" },
        weekly: { status: "ok", percent: -5 },
      },
    });
    expect(parseOpenCodeGoApiWindows(body)).toEqual([
      { id: "session-5h", label: "Rolling", usedPercent: 100, unit: "percent" },
      { id: "weekly", label: "Weekly", usedPercent: 0, unit: "percent" },
    ]);
  });

  it("returns [] when both core windows are missing", () => {
    expect(
      parseOpenCodeGoApiWindows(JSON.stringify({ usage: { monthly: { percent: 3 } } })),
    ).toEqual([]);
  });

  it("returns [] when the rolling percent is non-numeric", () => {
    expect(
      parseOpenCodeGoApiWindows(
        JSON.stringify({ usage: { rolling: { percent: "9" }, weekly: { percent: 12 } } }),
      ),
    ).toEqual([]);
  });

  it("returns [] for a non-JSON body", () => {
    expect(parseOpenCodeGoApiWindows("<html>login</html>")).toEqual([]);
  });

  it("returns [] for a missing usage envelope", () => {
    expect(parseOpenCodeGoApiWindows("{}")).toEqual([]);
  });

  it("returns [] for a data envelope instead of usage", () => {
    expect(
      parseOpenCodeGoApiWindows(JSON.stringify({ data: { rolling: { percent: 1 } } })),
    ).toEqual([]);
  });

  it("keeps the core windows when the optional monthly window is invalid", () => {
    expect(
      parseOpenCodeGoApiWindows(
        JSON.stringify({
          usage: { rolling: { percent: 9 }, weekly: { percent: 12 }, monthly: { percent: "bad" } },
        }),
      ),
    ).toEqual([
      { id: "session-5h", label: "Rolling", usedPercent: 9, unit: "percent" },
      { id: "weekly", label: "Weekly", usedPercent: 12, unit: "percent" },
    ]);
  });

  it("omits resetsAt when it is not a string", () => {
    expect(
      parseOpenCodeGoApiWindows(
        JSON.stringify({
          usage: { rolling: { percent: 9, resetsAt: 12345 }, weekly: { percent: 12 } },
        }),
      ),
    ).toEqual([
      { id: "session-5h", label: "Rolling", usedPercent: 9, unit: "percent" },
      { id: "weekly", label: "Weekly", usedPercent: 12, unit: "percent" },
    ]);
  });

  it("returns [] when the rolling core window is missing", () => {
    expect(
      parseOpenCodeGoApiWindows(
        JSON.stringify({ usage: { weekly: { percent: 12 }, monthly: { percent: 3 } } }),
      ),
    ).toEqual([]);
  });

  it("returns [] when the weekly core window is missing", () => {
    expect(
      parseOpenCodeGoApiWindows(
        JSON.stringify({ usage: { rolling: { percent: 9 }, monthly: { percent: 3 } } }),
      ),
    ).toEqual([]);
  });

  it("returns [] for a non-object usage envelope", () => {
    expect(parseOpenCodeGoApiWindows(JSON.stringify({ usage: "oops" }))).toEqual([]);
  });

  it("returns [] for a usage array envelope", () => {
    expect(parseOpenCodeGoApiWindows(JSON.stringify({ usage: [] }))).toEqual([]);
  });

  it("returns [] when a core percent is non-finite", () => {
    expect(
      parseOpenCodeGoApiWindows('{"usage":{"rolling":{"percent":1e999},"weekly":{"percent":12}}}'),
    ).toEqual([]);
  });

  it("returns [] for an empty body", () => {
    expect(parseOpenCodeGoApiWindows("")).toEqual([]);
  });
});

describe("fetchOpenCodeGoApiUsage", () => {
  it("sends the key as a Bearer credential to the fixed usage endpoint", async () => {
    const { http, calls } = stubHttp(() => ok(USAGE_BODY));
    const windows = await fetchOpenCodeGoApiUsage(http, "  tok123  ");
    expect(calls).toHaveLength(1);
    // Exact whole request keeps every original fact (GET, endpoint, Bearer,
    // Accept) plus the literal endpoint and the 5000ms timeout.
    expect(calls[0]).toEqual({
      method: "GET",
      url: "https://opencode.ai/zen/go/v1/usage",
      headers: { Authorization: "Bearer tok123", Accept: "application/json" },
      timeoutMs: 5000,
    });
    expect(windows).toEqual([
      {
        id: "session-5h",
        label: "Rolling",
        usedPercent: 9,
        unit: "percent",
        resetsAt: Date.parse("2026-09-20T10:00:00.000Z"),
      },
      {
        id: "weekly",
        label: "Weekly",
        usedPercent: 12,
        unit: "percent",
        resetsAt: Date.parse("2026-09-22T00:00:00.000Z"),
      },
      {
        id: "monthly",
        label: "Monthly",
        usedPercent: 3,
        unit: "percent",
        resetsAt: Date.parse("2026-10-01T00:00:00.000Z"),
      },
    ]);
  });

  it("returns undefined for a blank key without making a request", async () => {
    const { http, calls } = stubHttp(() => ok(USAGE_BODY));
    expect(await fetchOpenCodeGoApiUsage(http, "   ")).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it("returns undefined on a 401 stale key", async () => {
    const { http } = stubHttp(() => ({ status: 401, headers: {}, body: "" }));
    expect(await fetchOpenCodeGoApiUsage(http, "tok")).toBeUndefined();
  });

  it("returns undefined on a 403 forbidden key", async () => {
    const { http } = stubHttp(() => ({ status: 403, headers: {}, body: "" }));
    expect(await fetchOpenCodeGoApiUsage(http, "tok")).toBeUndefined();
  });

  it("returns undefined on a 429 throttled response", async () => {
    const { http } = stubHttp(() => ({ status: 429, headers: {}, body: "" }));
    expect(await fetchOpenCodeGoApiUsage(http, "tok")).toBeUndefined();
  });

  it("returns undefined on a 500 response", async () => {
    const { http } = stubHttp(() => ({ status: 500, headers: {}, body: "" }));
    expect(await fetchOpenCodeGoApiUsage(http, "tok")).toBeUndefined();
  });

  it("returns undefined for a 200 body that is invalid JSON", async () => {
    const { http } = stubHttp(() => ok("{not json"));
    expect(await fetchOpenCodeGoApiUsage(http, "tok")).toBeUndefined();
  });

  it("returns undefined for an unparseable 200 body", async () => {
    const { http } = stubHttp(() => ok("{}"));
    expect(await fetchOpenCodeGoApiUsage(http, "tok")).toBeUndefined();
  });

  it("returns undefined on network errors", async () => {
    const http: HttpClient = { request: () => Promise.reject(new Error("offline")) };
    expect(await fetchOpenCodeGoApiUsage(http, "tok")).toBeUndefined();
  });
});

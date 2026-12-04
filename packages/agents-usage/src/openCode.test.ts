import { describe, expect, it } from "vitest";
import { aggregateOpenCodeUsage } from "./openCode";

// Fri 2026-05-15 12:00 UTC. The UTC week starts Mon 2026-05-11.
const NOW = Date.UTC(2026, 4, 15, 12, 0, 0);
const HOUR = 60 * 60 * 1000;

describe("aggregateOpenCodeUsage", () => {
  it("buckets costs into rolling 5h, weekly, and monthly percent windows", () => {
    const rows = [
      { createdMs: NOW - 1 * HOUR, cost: 2 }, // session + week + month
      { createdMs: NOW - 10 * HOUR, cost: 3 }, // week + month
      { createdMs: Date.UTC(2026, 4, 12), cost: 1 }, // week + month
      { createdMs: Date.UTC(2026, 4, 2), cost: 5 }, // month only
      { createdMs: Date.UTC(2026, 2, 20), cost: 100 }, // outside all
    ];
    // Complete window outputs: the whole-object equality also keeps the
    // original unit === "percent" and absent used/limit/currency checks.
    expect(aggregateOpenCodeUsage(rows, NOW)).toEqual([
      { id: "session-5h", label: "5h limit", usedPercent: (2 / 12) * 100, unit: "percent" },
      {
        id: "weekly",
        label: "Weekly limit",
        usedPercent: (6 / 30) * 100,
        unit: "percent",
        resetsAt: Date.UTC(2026, 4, 18),
      },
      {
        id: "monthly",
        label: "Monthly limit",
        usedPercent: (11 / 60) * 100,
        unit: "percent",
        resetsAt: Date.UTC(2026, 4, 20),
      },
    ]);
  });

  it("returns zeroed windows for no rows", () => {
    expect(aggregateOpenCodeUsage([], NOW)).toEqual([
      { id: "session-5h", label: "5h limit", usedPercent: 0, unit: "percent" },
      {
        id: "weekly",
        label: "Weekly limit",
        usedPercent: 0,
        unit: "percent",
        resetsAt: Date.UTC(2026, 4, 18),
      },
      {
        id: "monthly",
        label: "Monthly limit",
        usedPercent: 0,
        unit: "percent",
        resetsAt: Date.UTC(2026, 5, 1),
      },
    ]);
  });

  it("anchors monthly usage to the earliest local Go usage timestamp", () => {
    expect(
      aggregateOpenCodeUsage(
        [
          { createdMs: Date.UTC(2026, 1, 25, 7, 53, 16), cost: 1 },
          { createdMs: Date.UTC(2026, 2, 1), cost: 100 },
          { createdMs: Date.UTC(2026, 2, 25, 7, 53, 16), cost: 2 },
          { createdMs: Date.UTC(2026, 2, 26), cost: 3 },
        ],
        Date.UTC(2026, 2, 28),
      ),
    ).toEqual([
      { id: "session-5h", label: "5h limit", usedPercent: 0, unit: "percent" },
      {
        id: "weekly",
        label: "Weekly limit",
        usedPercent: (5 / 30) * 100,
        unit: "percent",
        resetsAt: Date.UTC(2026, 2, 30),
      },
      {
        id: "monthly",
        label: "Monthly limit",
        usedPercent: (5 / 60) * 100,
        unit: "percent",
        resetsAt: Date.UTC(2026, 3, 25, 7, 53, 16),
      },
    ]);
  });

  it("includes a row exactly five hours old in the session window", () => {
    const rows = [
      { createdMs: Date.UTC(2026, 4, 1), cost: 0 },
      { createdMs: NOW - 5 * HOUR, cost: 6 },
    ];
    expect(aggregateOpenCodeUsage(rows, NOW)).toEqual([
      { id: "session-5h", label: "5h limit", usedPercent: 50, unit: "percent" },
      {
        id: "weekly",
        label: "Weekly limit",
        usedPercent: 20,
        unit: "percent",
        resetsAt: Date.UTC(2026, 4, 18),
      },
      {
        id: "monthly",
        label: "Monthly limit",
        usedPercent: 10,
        unit: "percent",
        resetsAt: Date.UTC(2026, 5, 1),
      },
    ]);
  });

  it("excludes a row one millisecond older than five hours from the session window", () => {
    const rows = [
      { createdMs: Date.UTC(2026, 4, 1), cost: 0 },
      { createdMs: NOW - 5 * HOUR - 1, cost: 6 },
    ];
    expect(aggregateOpenCodeUsage(rows, NOW)).toEqual([
      { id: "session-5h", label: "5h limit", usedPercent: 0, unit: "percent" },
      {
        id: "weekly",
        label: "Weekly limit",
        usedPercent: 20,
        unit: "percent",
        resetsAt: Date.UTC(2026, 4, 18),
      },
      {
        id: "monthly",
        label: "Monthly limit",
        usedPercent: 10,
        unit: "percent",
        resetsAt: Date.UTC(2026, 5, 1),
      },
    ]);
  });

  it("counts a row comfortably inside the five-hour window", () => {
    expect(aggregateOpenCodeUsage([{ createdMs: NOW - HOUR, cost: 2 }], NOW)).toEqual([
      { id: "session-5h", label: "5h limit", usedPercent: (2 / 12) * 100, unit: "percent" },
      {
        id: "weekly",
        label: "Weekly limit",
        usedPercent: (2 / 30) * 100,
        unit: "percent",
        resetsAt: Date.UTC(2026, 4, 18),
      },
      {
        id: "monthly",
        label: "Monthly limit",
        usedPercent: (2 / 60) * 100,
        unit: "percent",
        resetsAt: Date.UTC(2026, 5, 15, 11),
      },
    ]);
  });

  it("includes a row dated exactly now", () => {
    expect(aggregateOpenCodeUsage([{ createdMs: NOW, cost: 6 }], NOW)).toEqual([
      { id: "session-5h", label: "5h limit", usedPercent: 50, unit: "percent" },
      {
        id: "weekly",
        label: "Weekly limit",
        usedPercent: 20,
        unit: "percent",
        resetsAt: Date.UTC(2026, 4, 18),
      },
      {
        id: "monthly",
        label: "Monthly limit",
        usedPercent: 10,
        unit: "percent",
        resetsAt: Date.UTC(2026, 5, 15, 12),
      },
    ]);
  });

  it("excludes a row dated one millisecond after now", () => {
    expect(aggregateOpenCodeUsage([{ createdMs: NOW + 1, cost: 6 }], NOW)).toEqual([
      { id: "session-5h", label: "5h limit", usedPercent: 0, unit: "percent" },
      {
        id: "weekly",
        label: "Weekly limit",
        usedPercent: 0,
        unit: "percent",
        resetsAt: Date.UTC(2026, 4, 18),
      },
      {
        id: "monthly",
        label: "Monthly limit",
        usedPercent: 0,
        unit: "percent",
        resetsAt: Date.UTC(2026, 4, 15, 12, 0, 0, 1),
      },
    ]);
  });

  it("crosses the Monday UTC week boundary", () => {
    const weekStart = Date.UTC(2026, 4, 11, 0, 0, 0);
    const mondayNow = Date.UTC(2026, 4, 11, 12, 0, 0);
    const rows = [
      { createdMs: Date.UTC(2026, 4, 1), cost: 0 },
      { createdMs: weekStart - 1, cost: 1 }, // Sun, outside the UTC week
      { createdMs: weekStart, cost: 2 }, // exactly the Monday 00:00 boundary
      { createdMs: weekStart + HOUR, cost: 3 }, // inside the week
    ];
    expect(aggregateOpenCodeUsage(rows, mondayNow)).toEqual([
      { id: "session-5h", label: "5h limit", usedPercent: 0, unit: "percent" },
      {
        id: "weekly",
        label: "Weekly limit",
        usedPercent: (5 / 30) * 100,
        unit: "percent",
        resetsAt: Date.UTC(2026, 4, 18),
      },
      {
        id: "monthly",
        label: "Monthly limit",
        usedPercent: 10,
        unit: "percent",
        resetsAt: Date.UTC(2026, 5, 1),
      },
    ]);
  });

  it("clamps an anchored month-end day to the shorter following month", () => {
    // Jan 31 anchor + now in early March. Math.min(31, Feb's 28) keeps the
    // window start at Feb 28 08:00, so the March 1 row is counted. Without the
    // clamp Feb 31 would roll to March 3 08:00 and the monthly sum would be 0.
    const rows = [
      { createdMs: Date.UTC(2026, 0, 31, 8, 0, 0), cost: 1 }, // Jan 31 anchor
      { createdMs: Date.UTC(2026, 2, 1), cost: 5 }, // March 1 row, inside the clamped window
    ];
    expect(aggregateOpenCodeUsage(rows, Date.UTC(2026, 2, 4))).toEqual([
      { id: "session-5h", label: "5h limit", usedPercent: 0, unit: "percent" },
      {
        id: "weekly",
        label: "Weekly limit",
        usedPercent: 0,
        unit: "percent",
        resetsAt: Date.UTC(2026, 2, 9),
      },
      {
        id: "monthly",
        label: "Monthly limit",
        usedPercent: (5 / 60) * 100,
        unit: "percent",
        resetsAt: Date.UTC(2026, 2, 31, 8, 0, 0),
      },
    ]);
  });

  it("returns zeroed windows when no row has a usable created timestamp", () => {
    expect(aggregateOpenCodeUsage([{ createdMs: Number.NaN, cost: 5 }], NOW)).toEqual([
      { id: "session-5h", label: "5h limit", usedPercent: 0, unit: "percent" },
      {
        id: "weekly",
        label: "Weekly limit",
        usedPercent: 0,
        unit: "percent",
        resetsAt: Date.UTC(2026, 4, 18),
      },
      {
        id: "monthly",
        label: "Monthly limit",
        usedPercent: 0,
        unit: "percent",
        resetsAt: Date.UTC(2026, 5, 1),
      },
    ]);
  });

  it("skips nonfinite spend but still anchors the month", () => {
    const rows = [
      { createdMs: NOW - HOUR, cost: Number.NaN },
      { createdMs: NOW - HOUR, cost: Number.POSITIVE_INFINITY },
    ];
    expect(aggregateOpenCodeUsage(rows, NOW)).toEqual([
      { id: "session-5h", label: "5h limit", usedPercent: 0, unit: "percent" },
      {
        id: "weekly",
        label: "Weekly limit",
        usedPercent: 0,
        unit: "percent",
        resetsAt: Date.UTC(2026, 4, 18),
      },
      {
        id: "monthly",
        label: "Monthly limit",
        usedPercent: 0,
        unit: "percent",
        resetsAt: Date.UTC(2026, 5, 15, 11),
      },
    ]);
  });

  it("clamps negative spend to zero percent", () => {
    expect(aggregateOpenCodeUsage([{ createdMs: NOW - HOUR, cost: -50 }], NOW)).toEqual([
      { id: "session-5h", label: "5h limit", usedPercent: 0, unit: "percent" },
      {
        id: "weekly",
        label: "Weekly limit",
        usedPercent: 0,
        unit: "percent",
        resetsAt: Date.UTC(2026, 4, 18),
      },
      {
        id: "monthly",
        label: "Monthly limit",
        usedPercent: 0,
        unit: "percent",
        resetsAt: Date.UTC(2026, 5, 15, 11),
      },
    ]);
  });

  it("clamps spend above the plan limit to 100 percent", () => {
    expect(aggregateOpenCodeUsage([{ createdMs: NOW - HOUR, cost: 1000 }], NOW)).toEqual([
      { id: "session-5h", label: "5h limit", usedPercent: 100, unit: "percent" },
      {
        id: "weekly",
        label: "Weekly limit",
        usedPercent: 100,
        unit: "percent",
        resetsAt: Date.UTC(2026, 4, 18),
      },
      {
        id: "monthly",
        label: "Monthly limit",
        usedPercent: 100,
        unit: "percent",
        resetsAt: Date.UTC(2026, 5, 15, 11),
      },
    ]);
  });

  it("excludes a row dated after now", () => {
    expect(aggregateOpenCodeUsage([{ createdMs: NOW + HOUR, cost: 100 }], NOW)).toEqual([
      { id: "session-5h", label: "5h limit", usedPercent: 0, unit: "percent" },
      {
        id: "weekly",
        label: "Weekly limit",
        usedPercent: 0,
        unit: "percent",
        resetsAt: Date.UTC(2026, 4, 18),
      },
      {
        id: "monthly",
        label: "Monthly limit",
        usedPercent: 0,
        unit: "percent",
        resetsAt: Date.UTC(2026, 4, 15, 13),
      },
    ]);
  });
});

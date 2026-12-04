import { describe, expect, it } from "vitest";
import {
  formatResetCountdown,
  normalizePercent,
  parseRetryAfter,
  projectWindowUsage,
  toEpochMs,
  usageTone,
  usageWindowDisplayLabel,
  usedPercentFromRemaining,
  windowDurationMs,
} from "./formatters";
import type { UsageWindow } from "./types";

const now = 1_700_000_000_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

describe("usageWindowDisplayLabel", () => {
  it("uses the canonical Monthly label for a monthly window", () => {
    const monthly: UsageWindow = { id: "monthly", label: "Monthly", usedPercent: 0 };
    expect(usageWindowDisplayLabel(monthly)).toBe("Monthly");
  });

  it("uses Session (5h) for a session-5h window", () => {
    expect(usageWindowDisplayLabel({ id: "session-5h", label: "x", usedPercent: 0 })).toBe(
      "Session (5h)",
    );
  });

  it("uses Weekly · Fable for a weekly-fable window", () => {
    expect(usageWindowDisplayLabel({ id: "weekly-fable", label: "x", usedPercent: 0 })).toBe(
      "Weekly · Fable",
    );
  });

  it("uses Cursor Models for a cursor-auto window", () => {
    expect(usageWindowDisplayLabel({ id: "cursor-auto", label: "x", usedPercent: 0 })).toBe(
      "Grok Build Models",
    );
  });

  it("uses API for a cursor-api window", () => {
    expect(usageWindowDisplayLabel({ id: "cursor-api", label: "x", usedPercent: 0 })).toBe("API");
  });

  it("honors a collector's custom monthly label (e.g. z.ai 'MCP')", () => {
    const mcp: UsageWindow = { id: "monthly", label: "MCP", usedPercent: 1.6 };
    expect(usageWindowDisplayLabel(mcp)).toBe("MCP");
  });

  it("keeps a collector's label for a dollar window with a limit", () => {
    expect(
      usageWindowDisplayLabel({
        id: "extra-usage",
        label: "Extra spend",
        usedPercent: 0,
        unit: "usd",
        limit: 100,
      }),
    ).toBe("Extra spend");
  });

  it("uses the canonical label for a dollar window without a limit", () => {
    expect(usageWindowDisplayLabel({ id: "weekly", label: "X", usedPercent: 0, unit: "usd" })).toBe(
      "Weekly",
    );
  });

  it("keeps a collector's label for a monthly requests window", () => {
    expect(
      usageWindowDisplayLabel({
        id: "monthly",
        label: "Requests",
        usedPercent: 0,
        unit: "requests",
      }),
    ).toBe("Requests");
  });

  it("falls back to the collector's label for an unlisted id", () => {
    expect(
      usageWindowDisplayLabel({ id: "gemini:unlisted-model", label: "Custom", usedPercent: 0 }),
    ).toBe("Custom");
  });

  it("uses Daily for a daily window", () => {
    expect(usageWindowDisplayLabel({ id: "daily", label: "x", usedPercent: 0 })).toBe("Daily");
  });

  it("uses Weekly for a weekly window", () => {
    expect(usageWindowDisplayLabel({ id: "weekly", label: "x", usedPercent: 0 })).toBe("Weekly");
  });

  it("uses Weekly · Opus for a weekly-opus window", () => {
    expect(usageWindowDisplayLabel({ id: "weekly-opus", label: "x", usedPercent: 0 })).toBe(
      "Weekly · Opus",
    );
  });

  it("uses Weekly · Sonnet for a weekly-sonnet window", () => {
    expect(usageWindowDisplayLabel({ id: "weekly-sonnet", label: "x", usedPercent: 0 })).toBe(
      "Weekly · Sonnet",
    );
  });

  it("uses Extra usage for an extra-usage window", () => {
    expect(usageWindowDisplayLabel({ id: "extra-usage", label: "x", usedPercent: 0 })).toBe(
      "Extra usage",
    );
  });
});

describe("usageTone", () => {
  it("10% is normal", () => {
    expect(usageTone(10)).toBe("normal");
  });

  it("69.9% is normal", () => {
    expect(usageTone(69.9)).toBe("normal");
  });

  it("70% is warning", () => {
    expect(usageTone(70)).toBe("warning");
  });

  it("89% is warning", () => {
    expect(usageTone(89)).toBe("warning");
  });

  it("90% is danger", () => {
    expect(usageTone(90)).toBe("danger");
  });

  it("69.999% just below 70 is normal", () => {
    expect(usageTone(69.999)).toBe("normal");
  });

  it("70.001% just above 70 is warning", () => {
    expect(usageTone(70.001)).toBe("warning");
  });

  it("89.999% just below 90 is warning", () => {
    expect(usageTone(89.999)).toBe("warning");
  });

  it("90.001% just above 90 is danger", () => {
    expect(usageTone(90.001)).toBe("danger");
  });

  it("undefined is unknown", () => {
    expect(usageTone(undefined)).toBe("unknown");
  });

  it("a NaN percent is unknown", () => {
    expect(usageTone(Number.NaN)).toBe("unknown");
  });

  it("an infinite percent is unknown", () => {
    expect(usageTone(Number.POSITIVE_INFINITY)).toBe("unknown");
    expect(usageTone(Number.NEGATIVE_INFINITY)).toBe("unknown");
  });
});

describe("normalizePercent", () => {
  it("0.57 is read as a fraction and becomes 57", () => {
    expect(normalizePercent(0.57)).toBe(57);
  });

  it("1 becomes 100", () => {
    expect(normalizePercent(1)).toBe(100);
  });

  it("0.999 just below the fraction crossover becomes 99.9", () => {
    expect(normalizePercent(0.999)).toBe(99.9);
  });

  it("1.001 just above the fraction crossover stays 1", () => {
    expect(normalizePercent(1.001)).toBe(1);
  });

  it("99.9 just below the clamp stays 99.9", () => {
    expect(normalizePercent(99.9)).toBe(99.9);
  });

  it("100 at the clamp stays 100", () => {
    expect(normalizePercent(100)).toBe(100);
  });

  it("57 is already a percentage", () => {
    expect(normalizePercent(57)).toBe(57);
  });

  it("150 is clamped to 100", () => {
    expect(normalizePercent(150)).toBe(100);
  });

  it("-1 is rejected", () => {
    expect(normalizePercent(-1)).toBeUndefined();
  });

  it("undefined is rejected", () => {
    expect(normalizePercent(undefined)).toBeUndefined();
  });

  it("zero stays zero", () => {
    expect(normalizePercent(0)).toBe(0);
  });

  it("rounds to one decimal place", () => {
    expect(normalizePercent(0.5757)).toBe(57.6);
  });

  it("NaN is rejected", () => {
    expect(normalizePercent(Number.NaN)).toBeUndefined();
  });

  it("Infinity is rejected", () => {
    expect(normalizePercent(Number.POSITIVE_INFINITY)).toBeUndefined();
  });

  it("100.1 is clamped to 100", () => {
    expect(normalizePercent(100.1)).toBe(100);
  });
});

describe("usedPercentFromRemaining", () => {
  it("zero remaining is 100 used", () => {
    expect(usedPercentFromRemaining(0)).toBe(100);
  });

  it("a quarter remaining is 75 used", () => {
    expect(usedPercentFromRemaining(0.25)).toBe(75);
  });

  it("full remaining is 0 used", () => {
    expect(usedPercentFromRemaining(1)).toBe(0);
  });

  it("below the lower clamp reads as 100 used", () => {
    expect(usedPercentFromRemaining(-0.5)).toBe(100);
  });

  it("above the upper clamp reads as 0 used", () => {
    expect(usedPercentFromRemaining(1.5)).toBe(0);
  });

  it("rounds to one decimal place", () => {
    expect(usedPercentFromRemaining(0.3333)).toBe(66.7);
  });

  it("a NaN remaining fraction stays NaN", () => {
    expect(usedPercentFromRemaining(Number.NaN)).toBeNaN();
  });
});

describe("formatResetCountdown", () => {
  it("formats two days and three hours", () => {
    expect(formatResetCountdown(now + 2 * DAY + 3 * HOUR, now)).toBe("2d 3h");
  });

  it("formats two hours and fourteen minutes", () => {
    expect(formatResetCountdown(now + 2 * HOUR + 14 * 60_000, now)).toBe("2h 14m");
  });

  it("formats eight minutes", () => {
    expect(formatResetCountdown(now + 8 * 60_000, now)).toBe("8m");
  });

  it("a past reset reads now", () => {
    expect(formatResetCountdown(now - 1000, now)).toBe("now");
  });

  it("an absent reset is undefined", () => {
    expect(formatResetCountdown(undefined, now)).toBeUndefined();
  });

  it("a reset exactly now reads now", () => {
    expect(formatResetCountdown(now, now)).toBe("now");
  });

  it("exactly one day is 1d 0h", () => {
    expect(formatResetCountdown(now + DAY, now)).toBe("1d 0h");
  });

  it("one millisecond short of a day is 23h 59m", () => {
    expect(formatResetCountdown(now + DAY - 1, now)).toBe("23h 59m");
  });

  it("exactly one hour is 1h 0m", () => {
    expect(formatResetCountdown(now + HOUR, now)).toBe("1h 0m");
  });

  it("one millisecond short of an hour is 59m", () => {
    expect(formatResetCountdown(now + HOUR - 1, now)).toBe("59m");
  });

  it("exactly one minute is 1m", () => {
    expect(formatResetCountdown(now + 60_000, now)).toBe("1m");
  });

  it("one millisecond short of a minute is 0m", () => {
    expect(formatResetCountdown(now + 59_999, now)).toBe("0m");
  });

  it("a NaN reset is undefined", () => {
    expect(formatResetCountdown(Number.NaN, now)).toBeUndefined();
  });

  it("an infinite reset is undefined", () => {
    expect(formatResetCountdown(Number.POSITIVE_INFINITY, now)).toBeUndefined();
  });
});

describe("toEpochMs", () => {
  it("an ISO string parses to its epoch ms", () => {
    expect(toEpochMs("2026-05-29T12:00:00Z")).toBe(Date.parse("2026-05-29T12:00:00Z"));
  });

  it("epoch seconds become milliseconds", () => {
    expect(toEpochMs(1_700_000_000)).toBe(1_700_000_000_000);
  });

  it("epoch milliseconds stay unchanged", () => {
    expect(toEpochMs(1_700_000_000_000)).toBe(1_700_000_000_000);
  });

  it("null is undefined", () => {
    expect(toEpochMs(null)).toBeUndefined();
  });

  it("undefined is undefined", () => {
    expect(toEpochMs(undefined)).toBeUndefined();
  });

  it("an all-digit millisecond string is an epoch", () => {
    expect(toEpochMs("1700000000000")).toBe(1_700_000_000_000);
  });

  it("an all-digit seconds string is an epoch", () => {
    expect(toEpochMs("1700000000")).toBe(1_700_000_000_000);
  });

  it("an all-digit string with surrounding whitespace is an epoch", () => {
    expect(toEpochMs("  1700000000000  ")).toBe(1_700_000_000_000);
  });

  it("one below the 1e12 crossover is seconds", () => {
    expect(toEpochMs(1e12 - 1)).toBe(999_999_999_999_000);
  });

  it("exactly 1e12 is milliseconds", () => {
    expect(toEpochMs(1e12)).toBe(1_000_000_000_000);
  });

  it("an all-digit string just below 1e12 is seconds", () => {
    expect(toEpochMs("999999999999")).toBe(999_999_999_999_000);
  });

  it("an all-digit string exactly at 1e12 is milliseconds", () => {
    expect(toEpochMs("1000000000000")).toBe(1_000_000_000_000);
  });

  it("one above the 1e12 crossover is milliseconds", () => {
    expect(toEpochMs(1e12 + 1)).toBe(1_000_000_000_001);
  });

  it("an all-digit string just above 1e12 is milliseconds", () => {
    expect(toEpochMs("1000000000001")).toBe(1_000_000_000_001);
  });

  it("a negative number is undefined", () => {
    expect(toEpochMs(-1)).toBeUndefined();
  });

  it("NaN is undefined", () => {
    expect(toEpochMs(Number.NaN)).toBeUndefined();
  });

  it("Infinity is undefined", () => {
    expect(toEpochMs(Number.POSITIVE_INFINITY)).toBeUndefined();
  });

  it("a wholly unparseable ISO literal is undefined", () => {
    expect(toEpochMs("not-a-date")).toBeUndefined();
  });
});

describe("parseRetryAfter", () => {
  it("zero delta-seconds is now", () => {
    expect(parseRetryAfter("0", now)).toBe(now);
  });

  it("1800 delta-seconds are added to now", () => {
    expect(parseRetryAfter("1800", now)).toBe(now + 1800 * 1000);
  });

  it("a padded 120 delta-seconds is trimmed", () => {
    expect(parseRetryAfter("  120  ", now)).toBe(now + 120 * 1000);
  });

  it("parses an absolute HTTP-date", () => {
    const when = "Wed, 21 Oct 2026 07:28:00 GMT";
    expect(parseRetryAfter(when, now)).toBe(Date.parse(when));
  });

  it("undefined is undefined", () => {
    expect(parseRetryAfter(undefined, now)).toBeUndefined();
  });

  it("null is undefined", () => {
    expect(parseRetryAfter(null, now)).toBeUndefined();
  });

  it("an empty string is undefined", () => {
    expect(parseRetryAfter("", now)).toBeUndefined();
  });

  it("a wholly unparseable value is undefined", () => {
    expect(parseRetryAfter("soon", now)).toBeUndefined();
  });

  it("a delta-seconds value too large for a finite number is undefined", () => {
    expect(parseRetryAfter("9".repeat(400), now)).toBeUndefined();
  });
});

describe("windowDurationMs", () => {
  it("session-5h is five hours", () => {
    expect(windowDurationMs("session-5h", 0)).toBe(5 * HOUR);
  });

  it("weekly is seven days", () => {
    expect(windowDurationMs("weekly", 0)).toBe(7 * DAY);
  });

  it("weekly-opus is seven days", () => {
    expect(windowDurationMs("weekly-opus", 0)).toBe(7 * DAY);
  });

  it("weekly-fable is seven days", () => {
    expect(windowDurationMs("weekly-fable", 0)).toBe(7 * DAY);
  });

  it("a codex session-5h limit is five hours", () => {
    expect(windowDurationMs("codex:gpt-5:session-5h", 0)).toBe(5 * HOUR);
  });

  it("a codex weekly limit is seven days", () => {
    expect(windowDurationMs("codex:gpt-5:weekly", 0)).toBe(7 * DAY);
  });

  it("a factory weekly limit is seven days", () => {
    expect(windowDurationMs("factory:core:weekly", 0)).toBe(7 * DAY);
  });

  it("a gemini window is one day", () => {
    expect(windowDurationMs("gemini:gemini-2.5-pro", 0)).toBe(DAY);
  });

  it("an antigravity session-5h limit is five hours", () => {
    expect(windowDurationMs("antigravity:gemini:session-5h", 0)).toBe(5 * HOUR);
  });

  it("an antigravity weekly limit is seven days", () => {
    expect(windowDurationMs("antigravity:claude:weekly", 0)).toBe(7 * DAY);
  });

  it("daily is one day", () => {
    expect(windowDurationMs("daily", 0)).toBe(DAY);
  });

  it("an antigravity daily limit is one day", () => {
    expect(windowDurationMs("antigravity:gemini:daily", 0)).toBe(DAY);
  });

  it("a 30m duration suffix is thirty minutes", () => {
    expect(windowDurationMs("antigravity:gemini-4-argon:30m", 0)).toBe(30 * 60_000);
  });

  it("a 1h duration suffix is one hour", () => {
    expect(windowDurationMs("antigravity:gemini-4-argon:1h", 0)).toBe(HOUR);
  });

  it("a 2d duration suffix is two days", () => {
    expect(windowDurationMs("antigravity:gemini-4-argon:2d", 0)).toBe(2 * DAY);
  });

  it("a 2w duration suffix is fourteen days", () => {
    expect(windowDurationMs("antigravity:gemini-4-argon:2w", 0)).toBe(14 * DAY);
  });

  it("a monthly window is measured back from its actual reset date, not a fixed 30d", () => {
    // Feb is short, so a Mar 15 reset spans ~28d, never 30d. Allow a DST hour of
    // slack since the lookback is calendar-aligned in local time.
    const ms = windowDurationMs("monthly", Date.parse("2026-03-15T00:00:00Z"));
    expect(ms).toBeDefined();
    expect(ms).toBeGreaterThanOrEqual(27.5 * DAY);
    expect(ms).toBeLessThan(29 * DAY);
  });

  it("a factory premium window is measured back from its actual reset date", () => {
    const factoryPremiumMs = windowDurationMs(
      "factory:premium",
      Date.parse("2026-03-15T00:00:00Z"),
    );
    expect(factoryPremiumMs).toBeDefined();
    expect(factoryPremiumMs).toBeGreaterThanOrEqual(27.5 * DAY);
    expect(factoryPremiumMs).toBeLessThan(29 * DAY);
  });

  it("an antigravity pro pool has no inferable cadence", () => {
    expect(windowDurationMs("antigravity:pro", 0)).toBeUndefined();
  });

  it("an extra-usage window has no inferable cadence", () => {
    expect(windowDurationMs("extra-usage", 0)).toBeUndefined();
  });

  it("weekly-sonnet is seven days", () => {
    expect(windowDurationMs("weekly-sonnet", 0)).toBe(7 * DAY);
  });

  // A calendar-stable (UTC, May->June, no DST transition) reset lets the exact
  // 31-day month width be pinned instead of the DST-tolerant bound above.
  it("a calendar-stable monthly window spans its preceding calendar month", () => {
    expect(windowDurationMs("monthly", Date.UTC(2026, 5, 15))).toBe(31 * DAY);
  });

  it("cursor-auto is calendar-month aligned", () => {
    expect(windowDurationMs("cursor-auto", Date.UTC(2026, 5, 15))).toBe(31 * DAY);
  });

  it("cursor-api is calendar-month aligned", () => {
    expect(windowDurationMs("cursor-api", Date.UTC(2026, 5, 15))).toBe(31 * DAY);
  });

  it("a namespaced monthly suffix is calendar-month aligned", () => {
    expect(windowDurationMs("codex:limit:monthly", Date.UTC(2026, 5, 15))).toBe(31 * DAY);
  });

  it("a zero duration suffix is undefined", () => {
    expect(windowDurationMs("antigravity:x:0d", 0)).toBeUndefined();
  });

  it("an unknown cadence suffix is undefined", () => {
    expect(windowDurationMs("codex:x:quarterly", 0)).toBeUndefined();
  });
});

describe("projectWindowUsage", () => {
  it("projects a slow weekly burn as lasting to reset (codexbar parity)", () => {
    // 3% used with 3d20h left of a 7d window => ~45% elapsed, ~-42% pace.
    const resetsAt = now + 3 * DAY + 20 * HOUR;
    const p = projectWindowUsage({ id: "weekly", usedPercent: 3, resetsAt }, now);
    expect(p).toEqual({
      elapsedFraction: expect.closeTo(0.452, 2),
      projectedPercent: expect.closeTo(6.63, 1),
      paceDelta: expect.closeTo(-42.2, 1),
      lastsToReset: true,
      runsOutAt: undefined,
    });
  });

  it("flags an over-pace session and reports when it runs out before reset", () => {
    // Halfway through a 5h session at 80% used => projected 160%, out early.
    const resetsAt = now + 2.5 * HOUR;
    const p = projectWindowUsage({ id: "session-5h", usedPercent: 80, resetsAt }, now);
    expect(p).toEqual({
      elapsedFraction: expect.closeTo(0.5, 5),
      projectedPercent: expect.closeTo(160, 5),
      paceDelta: expect.closeTo(30, 5),
      lastsToReset: false,
      // burn rate hits 100% 37.5 min from now, well before the 2.5h reset.
      runsOutAt: now + 2_250_000,
    });
  });

  it("declines to project before enough of the window has elapsed", () => {
    // Only 10 min into a 5h session: too little signal.
    const resetsAt = now + (5 * HOUR - 10 * 60_000);
    expect(projectWindowUsage({ id: "session-5h", usedPercent: 4, resetsAt }, now)).toBeUndefined();
  });

  it("declines below 1% used (too little signal, would read as ≈0%)", () => {
    const resetsAt = now + 3 * DAY;
    expect(projectWindowUsage({ id: "weekly", usedPercent: 0.4, resetsAt }, now)).toBeUndefined();
  });

  it("skips a window without a reset", () => {
    expect(projectWindowUsage({ id: "weekly", usedPercent: 50 }, now)).toBeUndefined();
  });

  it("skips a window with an unknown cadence", () => {
    expect(
      projectWindowUsage({ id: "antigravity:pro", usedPercent: 50, resetsAt: now + DAY }, now),
    ).toBeUndefined();
  });

  it("skips a dollar-denominated window", () => {
    expect(
      projectWindowUsage(
        { id: "monthly", usedPercent: 50, resetsAt: now + 5 * DAY, unit: "usd" },
        now,
      ),
    ).toBeUndefined();
  });

  it("skips a nonfinite reset", () => {
    expect(
      projectWindowUsage({ id: "weekly", usedPercent: 50, resetsAt: Number.NaN }, now),
    ).toBeUndefined();
  });

  it("clamps usedPercent above 100 before projecting", () => {
    expect(
      projectWindowUsage({ id: "weekly", usedPercent: 150, resetsAt: now + 3 * DAY }, now),
    ).toEqual({
      elapsedFraction: 0.5714285714285714,
      projectedPercent: 175,
      paceDelta: 42.85714285714286,
      lastsToReset: false,
      runsOutAt: 1_700_000_000_000,
    });
  });

  it("clamps negative usedPercent to zero and declines", () => {
    expect(
      projectWindowUsage({ id: "weekly", usedPercent: -5, resetsAt: now + 3 * DAY }, now),
    ).toBeUndefined();
  });

  it("declines a fully elapsed window", () => {
    expect(
      projectWindowUsage({ id: "weekly", usedPercent: 50, resetsAt: now - 1 }, now),
    ).toBeUndefined();
  });

  it("a projection that exactly reaches 100% lasts to reset", () => {
    expect(
      projectWindowUsage({ id: "weekly", usedPercent: 50, resetsAt: now + 3.5 * DAY }, now),
    ).toEqual({
      elapsedFraction: 0.5,
      projectedPercent: 100,
      paceDelta: 0,
      lastsToReset: true,
    });
  });
});

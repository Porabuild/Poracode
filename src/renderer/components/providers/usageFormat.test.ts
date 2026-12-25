// @vitest-environment node

import { describe, expect, it } from "vitest";
import type { UsageSnapshot, UsageWindow } from "@poracode/agents-usage";
import {
  formatCreditBalance,
  formatPaceSummary,
  formatWindowPace,
  formatWindowSecondaryValue,
  formatWindowValue,
  hasDisplayableCredits,
  usageDisplayPercent,
  usageStatusText,
} from "./usageFormat";

function authMissingSnapshot(providerId: string): UsageSnapshot {
  return {
    providerId,
    status: "auth-missing",
    windows: [],
    fetchedAt: 1_700_000_000_000,
  };
}

describe("usageStatusText", () => {
  it("offers sign-in for a legacy browser balance status", () => {
    expect(
      usageStatusText(
        { ...authMissingSnapshot("gemini"), status: "unsupported" },
        "Gemini",
        "gemini",
      ),
    ).toBe("Not signed in");
  });
  it("does not show Claude usage auth misses as signed out", () => {
    expect(usageStatusText(authMissingSnapshot("claude"), "Claude Code", "claude")).toBe(
      "No data yet",
    );
    expect(usageStatusText(authMissingSnapshot("claude:work"), "Claude Work", "claude:work")).toBe(
      "No data yet",
    );
  });

  it("keeps signed-out copy for other usage providers", () => {
    expect(usageStatusText(authMissingSnapshot("codex"), "Codex", "codex")).toBe("Not signed in");
  });

  it("formats Codex credit balances as credits instead of currency", () => {
    const snapshot: UsageSnapshot = {
      providerId: "codex",
      status: "ok",
      windows: [],
      fetchedAt: 1_700_000_000_000,
      credits: { balance: 796.9 },
    };
    expect(formatCreditBalance({ balance: 796.9 })).toBe("796");
    expect(usageStatusText(snapshot, "Codex", "codex")).toBe("Credits: 796");
  });

  it("shows an empty Codex credit balance when no subscription windows are reported", () => {
    const snapshot: UsageSnapshot = {
      providerId: "codex",
      status: "ok",
      windows: [],
      fetchedAt: 1_700_000_000_000,
      credits: { balance: 0 },
    };
    expect(usageStatusText(snapshot, "Codex", "codex")).toBe("Credits: 0");
  });

  it("hides empty credits only while subscription capacity remains", () => {
    const credits = { balance: 0 };
    expect(
      hasDisplayableCredits(credits, [{ id: "weekly", label: "Weekly", usedPercent: 84 }]),
    ).toBe(false);
    expect(hasDisplayableCredits(credits, [])).toBe(true);
    expect(
      hasDisplayableCredits(credits, [{ id: "five-hour", label: "5-hour", usedPercent: 100 }]),
    ).toBe(true);
  });

  it("keeps currency-denominated credit balances as money", () => {
    expect(formatCreditBalance({ balance: 24.5, currency: "USD" })).toBe("$24.50");
  });
});

describe("formatWindowValue / formatWindowSecondaryValue", () => {
  const usdWindow: UsageWindow = {
    id: "session-5h",
    label: "5-hour limit",
    usedPercent: 100,
    unit: "usd",
    currency: "USD",
    used: 3.08,
    limit: 3,
  };

  it("shows percent as the primary value for USD windows", () => {
    expect(formatWindowValue(usdWindow)).toBe("100%");
    expect(formatWindowValue({ ...usdWindow, usedPercent: 56.8 })).toBe("57%");
  });

  it("puts the dollar spend in the muted secondary label", () => {
    expect(formatWindowSecondaryValue(usdWindow)).toBe("$3.08 / $3.00");
    expect(
      formatWindowSecondaryValue({
        id: "monthly",
        label: "Monthly credits",
        usedPercent: 38,
        unit: "usd",
        currency: "USD",
        used: 3.83,
        limit: 10,
      }),
    ).toBe("$3.83 / $10.00");
  });

  it("omits secondary when there is no spend amount", () => {
    expect(
      formatWindowSecondaryValue({
        id: "weekly",
        label: "Weekly",
        usedPercent: 12,
      }),
    ).toBeUndefined();
  });

  it("keeps percent primary for credit windows", () => {
    expect(
      formatWindowValue({
        id: "monthly",
        label: "Credits",
        usedPercent: 12.8,
        unit: "credits",
        used: 766,
        limit: 6000,
      }),
    ).toBe("13%");
  });

  it("puts credit counts in the muted secondary label", () => {
    expect(
      formatWindowSecondaryValue({
        id: "monthly",
        label: "Credits",
        usedPercent: 12.8,
        unit: "credits",
        used: 766,
        limit: 6000,
      }),
    ).toBe("766 / 6,000");
    expect(
      formatWindowSecondaryValue({
        id: "monthly",
        label: "Credits",
        usedPercent: 5,
        unit: "credits",
        used: 300,
      }),
    ).toBe("300");
  });
});

describe("formatWindowValue request counts", () => {
  it.each([
    ["used and limit", { usedPercent: 25, used: 250, limit: 1000 }, "25% · 250 / 1,000"],
    ["used without limit", { usedPercent: 25, used: 250 }, "25% · 250"],
    ["limit without used", { usedPercent: 25, limit: 1000 }, "25%"],
    ["zero counts", { usedPercent: 0, used: 0, limit: 0 }, "0% · 0 / 0"],
  ])("%s", (_name, counts, expected) => {
    const window: UsageWindow = { id: "monthly", label: "Requests", unit: "requests", ...counts };
    expect(formatWindowValue(window)).toEqual(expected);
  });
});

describe("formatWindowSecondaryValue additional amounts", () => {
  it.each([
    ["money without limit", { unit: "usd", used: 3.08 }, "$3.08"],
    ["currency on a percent window", { currency: "USD", used: 2, limit: 10 }, "$2.00 / $10.00"],
    ["credit limit without used", { unit: "credits", limit: 6000 }, undefined],
    ["zero credits", { unit: "credits", used: 0, limit: 0 }, "0 / 0"],
    ["request counts", { unit: "requests", used: 250, limit: 1000 }, undefined],
  ] as const)("%s", (_name, amounts, expected) => {
    const window: UsageWindow = { id: "monthly", label: "Usage", usedPercent: 25, ...amounts };
    expect(formatWindowSecondaryValue(window)).toEqual(expected);
  });
});

describe("hasDisplayableCredits mixed quotas", () => {
  it.each([
    ["missing credits", undefined, [100, 50], false],
    ["nonzero balance with remaining quotas", { balance: 1 }, [99, 50], true],
    ["unlimited balance with remaining quotas", { balance: 0, unlimited: true }, [99, 50], true],
    ["zero balance with both quotas remaining", { balance: 0 }, [99, 50], false],
    ["zero balance with first quota exhausted", { balance: 0 }, [100, 50], true],
    ["zero balance with second quota exhausted", { balance: 0 }, [50, 100], true],
    ["zero balance with an overused quota", { balance: 0 }, [50, 101], true],
  ] as const)("%s", (_name, credits, percentages, expected) => {
    const windows = percentages.map((usedPercent, index) => ({
      id: String(index),
      label: "Quota",
      usedPercent,
    }));
    expect(hasDisplayableCredits(credits, windows)).toEqual(expected);
  });
});

describe("usageDisplayMode remaining formatting", () => {
  it("computes remaining display percent clamped to [0, 100]", () => {
    expect(usageDisplayPercent(0, "used")).toBe(0);
    expect(usageDisplayPercent(21, "used")).toBe(21);
    expect(usageDisplayPercent(0, "remaining")).toBe(100);
    expect(usageDisplayPercent(21, "remaining")).toBe(79);
    expect(usageDisplayPercent(100, "remaining")).toBe(0);
    expect(usageDisplayPercent(120, "remaining")).toBe(0);
    expect(usageDisplayPercent(-5, "remaining")).toBe(100);
    for (const nonFinite of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(usageDisplayPercent(nonFinite, "used")).toBe(0);
      expect(usageDisplayPercent(nonFinite, "remaining")).toBe(0);
      expect(
        formatWindowValue({ id: "session", label: "Session", usedPercent: nonFinite }, "used"),
      ).toBe("0%");
      expect(
        formatWindowValue({ id: "session", label: "Session", usedPercent: nonFinite }, "remaining"),
      ).toBe("0%");
    }
  });

  it("formats remaining window primary and secondary values when limit is known", () => {
    expect(formatWindowValue({ id: "weekly", label: "Weekly", usedPercent: 21 }, "remaining")).toBe(
      "79%",
    );
    expect(
      formatWindowValue(
        {
          id: "monthly",
          label: "Requests",
          unit: "requests",
          usedPercent: 25,
          used: 250,
          limit: 1000,
        },
        "remaining",
      ),
    ).toBe("75% · 750 / 1,000");
    expect(
      formatWindowValue(
        { id: "monthly", label: "Requests", unit: "requests", usedPercent: 25, used: 250 },
        "remaining",
      ),
    ).toBe("75% · 250");
    expect(
      formatWindowSecondaryValue(
        {
          id: "extra-usage",
          label: "Extra usage",
          usedPercent: 20,
          unit: "usd",
          currency: "USD",
          used: 200,
          limit: 1000,
        },
        "remaining",
      ),
    ).toBe("$800.00 / $1,000.00");
    expect(
      formatWindowSecondaryValue(
        {
          id: "monthly",
          label: "Credits",
          unit: "credits",
          usedPercent: 25,
          used: 1500,
          limit: 6000,
        },
        "remaining",
      ),
    ).toBe("4,500 / 6,000");
    expect(
      formatWindowSecondaryValue(
        {
          id: "monthly",
          label: "Usage",
          usedPercent: 15,
          unit: "usd",
          currency: "USD",
          used: 3.08,
        },
        "remaining",
      ),
    ).toBe("$3.08");
  });

  it("formats pace summary for remaining mode when lasting to reset and keeps run-out warnings", () => {
    const now = 1_700_000_000_000;
    const resetsAt = now + 3.5 * 86_400_000;
    const lastingPace = formatWindowPace(
      { id: "weekly", label: "Weekly", usedPercent: 20, resetsAt },
      now,
      "remaining",
    );
    expect(lastingPace?.text).toBe("≈60% left by reset");

    const usedLastingPace = formatWindowPace(
      { id: "weekly", label: "Weekly", usedPercent: 20, resetsAt },
      now,
      "used",
    );
    expect(usedLastingPace?.text).toBe("≈40% by reset");

    const exhaustedPace = formatPaceSummary(
      {
        elapsedFraction: 0.5,
        projectedPercent: 140,
        paceDelta: 20,
        lastsToReset: false,
        runsOutAt: now + 600_000,
      },
      resetsAt,
      now,
      "remaining",
    );
    expect(exhaustedPace.text).toBe("Runs out in 10m");
  });
});

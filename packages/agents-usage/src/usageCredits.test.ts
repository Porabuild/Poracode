import { describe, expect, it } from "vitest";
import { usageCreditsSchema } from "./types";

describe("usage credit balances", () => {
  it("accepts previously persisted single balances", () => {
    const old = { balance: 12, currency: "USD" };
    expect(usageCreditsSchema.parse(old)).toEqual(old);
  });

  it("preserves independent zero balances and capture time", () => {
    const balances = {
      balance: 0,
      currency: "USD",
      additional: [{ balance: 35.1, currency: "USD", label: "GCP" }],
      capturedAt: 123456,
    };
    expect(usageCreditsSchema.parse(balances)).toEqual(balances);
    expect(usageCreditsSchema.safeParse({ ...balances, capturedAt: -1 }).success).toBe(false);
  });
});

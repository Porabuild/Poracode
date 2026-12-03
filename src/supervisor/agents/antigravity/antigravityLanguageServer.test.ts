import { describe, expect, it } from "vitest";
import {
  emailFromUserStatus,
  modelsFromBody,
  planFromUserStatus,
} from "./antigravityLanguageServer";

describe("modelsFromBody", () => {
  it("collects model labels + remaining fractions from nested clientModelConfigs", () => {
    const body = {
      result: {
        clientModelConfigs: [
          {
            label: "Gemini 3 Pro",
            quotaInfo: { remainingFraction: 0.5, resetTime: "2026-01-01T00:00:00Z" },
          },
          { label: "Claude Opus", quotaInfo: { remainingFraction: 0.2 } },
          { label: "no quota here" },
        ],
      },
    };
    const models = modelsFromBody(body);
    expect(models).toEqual([
      {
        label: "Gemini 3 Pro",
        remainingFraction: 0.5,
        resetsAt: Date.parse("2026-01-01T00:00:00Z"),
      },
      { label: "Claude Opus", remainingFraction: 0.2, resetsAt: undefined },
    ]);
  });

  describe("returns [] for a body with no quota-bearing objects", () => {
    it("object with anything", () => {
      expect(modelsFromBody({ anything: [1, "two", null] })).toEqual([]);
    });

    it("undefined", () => {
      expect(modelsFromBody(undefined)).toEqual([]);
    });
  });
});

describe("planFromUserStatus", () => {
  it("prefers userTier.name over the legacy planInfo.planName", () => {
    expect(
      planFromUserStatus({
        userStatus: {
          userTier: { name: "Pro" },
          planStatus: { planInfo: { planName: "Legacy" } },
        },
      }),
    ).toBe("Pro");
  });

  it("falls back to planInfo.planName when there is no userTier", () => {
    expect(
      planFromUserStatus({ userStatus: { planStatus: { planInfo: { planName: "Free" } } } }),
    ).toBe("Free");
  });

  describe("returns undefined when neither is present", () => {
    it("object with userStatus", () => {
      expect(planFromUserStatus({ userStatus: {} })).toBeUndefined();
    });

    it("null", () => {
      expect(planFromUserStatus(null)).toBeUndefined();
    });
  });
});

describe("emailFromUserStatus", () => {
  it("reads the trimmed account email from userStatus", () => {
    expect(emailFromUserStatus({ userStatus: { email: "  user@example.com " } })).toBe(
      "user@example.com",
    );
  });

  describe("returns undefined when email is missing, blank, or the body is malformed", () => {
    it("blank email", () => {
      expect(emailFromUserStatus({ userStatus: { email: "" } })).toBeUndefined();
    });

    it("non-string email", () => {
      expect(emailFromUserStatus({ userStatus: { email: 42 } })).toBeUndefined();
    });

    it("missing email", () => {
      expect(emailFromUserStatus({ userStatus: {} })).toBeUndefined();
    });

    it("undefined body", () => {
      expect(emailFromUserStatus(undefined)).toBeUndefined();
    });

    it("null body", () => {
      expect(emailFromUserStatus(null)).toBeUndefined();
    });
  });
});

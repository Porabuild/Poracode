import { describe, expect, it } from "vitest";
import {
  MUSE_CONTRIBUTOR_MODE_ENV,
  museContributorModeEnv,
  museContributorModeOptedIn,
  museContributorAttemptCandidate,
  museContributorSupport,
  museEffectiveContributorMode,
  museEffectiveModelId,
  museLaunchRequiresRestart,
  museStandardBaseModelId,
  museStandardModeEnv,
} from "./contributorMode";

const optedIn = { allowModelTraining: true };

describe("museContributorModeOptedIn", () => {
  it("accepts only a literal true", () => {
    expect(museContributorModeOptedIn(optedIn)).toBe(true);
    expect(museContributorModeOptedIn({ allowModelTraining: false })).toBe(false);
    expect(museContributorModeOptedIn({ allowModelTraining: "true" })).toBe(false);
    expect(museContributorModeOptedIn({ allowModelTraining: "1" })).toBe(false);
    expect(museContributorModeOptedIn({})).toBe(false);
    expect(museContributorModeOptedIn(undefined)).toBe(false);
  });
});

describe("museStandardBaseModelId", () => {
  it("strips only the contributor alias suffix", () => {
    expect(museStandardBaseModelId("muse-spark-1.3-contributor")).toBe("muse-spark-1.3");
    expect(museStandardBaseModelId("muse-wonder-full-1.0-contributor")).toBe(
      "muse-wonder-full-1.0",
    );
    expect(museStandardBaseModelId("muse-spark-1.3")).toBe("muse-spark-1.3");
    expect(museStandardBaseModelId("muse-ember-1.0")).toBe("muse-ember-1.0");
  });

  it("leaves non-Muse model names untouched", () => {
    // A third-party model may legitimately end in "-contributor"; only Muse
    // publishes that suffix as an alias.
    expect(museStandardBaseModelId("acme-coder-contributor")).toBe("acme-coder-contributor");
    expect(museStandardBaseModelId("spark-contributor")).toBe("spark-contributor");
  });
});

describe("museContributorSupport", () => {
  it.each([
    ["muse-spark-1.3", true],
    ["muse-spark-1.2", true],
    ["muse-wonder-1.0", true],
    ["muse-wonder-full-1.0", true],
    ["muse-spark-1.3-contributor", true],
    ["muse-ember-1.0", false],
    ["muse-spark-1.1", false],
    ["muse-unknown-9.9", undefined],
    ["acme-coder-contributor", false],
  ])("declares %s support as %s", (model, expected) => {
    expect(museContributorSupport(model)).toBe(expected);
  });
});

describe("museContributorAttemptCandidate", () => {
  it("probes only an opted-in unknown official id", () => {
    expect(museContributorAttemptCandidate("muse-unknown-9.9", optedIn)).toBe(true);
    expect(museContributorAttemptCandidate("muse-unknown-9.9", {})).toBe(false);
    expect(museContributorAttemptCandidate("muse-ember-1.0", optedIn)).toBe(false);
    expect(museContributorAttemptCandidate("muse-spark-1.3", optedIn)).toBe(false);
  });
});

describe("museEffectiveContributorMode", () => {
  it.each([
    ["muse-spark-1.3", true],
    ["muse-spark-1.2", true],
    ["muse-wonder-1.0", true],
    ["muse-wonder-full-1.0", true],
    ["muse-spark-1.3-contributor", true],
    ["muse-wonder-full-1.0-contributor", true],
    ["muse-ember-1.0", false],
    ["muse-spark-1.1", false],
    ["muse-unknown-9.9", false],
  ])("resolves %s to %s when opted in", (model, expected) => {
    expect(museEffectiveContributorMode(model, optedIn)).toBe(expected);
  });

  it("is off for every compatible model without the opt-in key", () => {
    for (const model of ["muse-spark-1.3", "muse-wonder-1.0", "muse-spark-1.2-contributor"]) {
      expect(museEffectiveContributorMode(model, {})).toBe(false);
      expect(museEffectiveContributorMode(model, undefined)).toBe(false);
      expect(museEffectiveContributorMode(model, { allowModelTraining: "true" })).toBe(false);
    }
  });

  it("lets only the retry-capable lane attempt an unknown official id", () => {
    // Terminal and utility lanes never set attemptUnknown: unknown stays Standard.
    expect(museEffectiveContributorMode("muse-spark-1.9", optedIn)).toBe(false);
    // The GUI lane may try it on a real request and fall back on rejection.
    expect(museEffectiveContributorMode("muse-spark-1.9", optedIn, true)).toBe(true);
    // It never overrides a documented Standard-only id or a missing opt-in.
    expect(museEffectiveContributorMode("muse-ember-1.0", optedIn, true)).toBe(false);
    expect(museEffectiveContributorMode("muse-spark-1.9", {}, true)).toBe(false);
  });
});

describe("museEffectiveModelId", () => {
  it("downgrades a saved alias when the effective mode is off", () => {
    expect(museEffectiveModelId("muse-spark-1.3-contributor", {})).toBe("muse-spark-1.3");
    expect(museEffectiveModelId("muse-spark-1.3-contributor", undefined)).toBe("muse-spark-1.3");
    expect(museEffectiveModelId("muse-spark-1.3-contributor", { allowModelTraining: false })).toBe(
      "muse-spark-1.3",
    );
  });

  it("keeps the alias when the user opted in and the model is compatible", () => {
    expect(museEffectiveModelId("muse-spark-1.3-contributor", optedIn)).toBe(
      "muse-spark-1.3-contributor",
    );
    expect(museEffectiveModelId("muse-wonder-1.0", optedIn)).toBe("muse-wonder-1.0");
  });

  it("downgrades aliases of unsupported models even when opted in", () => {
    expect(museEffectiveModelId("muse-ember-1.0", optedIn)).toBe("muse-ember-1.0");
    expect(museEffectiveModelId("muse-spark-1.1-contributor", optedIn)).toBe("muse-spark-1.1");
  });

  it("keeps an unknown alias only on the retry-capable lane", () => {
    expect(museEffectiveModelId("muse-spark-1.9-contributor", optedIn, true)).toBe(
      "muse-spark-1.9-contributor",
    );
    // The terminal lane downgrades the same selection.
    expect(museEffectiveModelId("muse-spark-1.9-contributor", optedIn)).toBe("muse-spark-1.9");
  });
});

describe("museContributorModeEnv", () => {
  it("overrides an inherited 1 to 0 for old settings without the key", () => {
    expect(museContributorModeEnv("muse-spark-1.3", {}, { MUSE_CONTRIBUTOR_MODE: "1" })).toEqual({
      MUSE_CONTRIBUTOR_MODE: "0",
    });
  });

  it("sets 1 only for an opted-in compatible model", () => {
    expect(museContributorModeEnv("muse-wonder-1.0", optedIn, { KEEP: "kept" })).toEqual({
      KEEP: "kept",
      MUSE_CONTRIBUTOR_MODE: "1",
    });
    expect(museContributorModeEnv("muse-spark-1.3-contributor", optedIn)).toEqual({
      MUSE_CONTRIBUTOR_MODE: "1",
    });
  });

  it("forces 0 for Ember even when opted in and an ambient 1 is inherited", () => {
    expect(
      museContributorModeEnv("muse-ember-1.0", optedIn, { MUSE_CONTRIBUTOR_MODE: "1" }),
    ).toEqual({ MUSE_CONTRIBUTOR_MODE: "0" });
  });

  it("lets the retry-capable lane attempt an unknown model, Standard elsewhere", () => {
    expect(museContributorModeEnv("muse-spark-1.9", optedIn, undefined, true)).toEqual({
      MUSE_CONTRIBUTOR_MODE: "1",
    });
    expect(museContributorModeEnv("muse-spark-1.9", optedIn, undefined)).toEqual({
      MUSE_CONTRIBUTOR_MODE: "0",
    });
  });

  it("forces Standard mode for observer/utility lanes", () => {
    expect(museStandardModeEnv({ MUSE_CONTRIBUTOR_MODE: "1", KEEP: "kept" })).toEqual({
      MUSE_CONTRIBUTOR_MODE: "0",
      KEEP: "kept",
    });
    expect(MUSE_CONTRIBUTOR_MODE_ENV).toBe("MUSE_CONTRIBUTOR_MODE");
  });
});

describe("museLaunchRequiresRestart", () => {
  const standardLaunch = {
    baseModelId: "muse-spark-1.3",
    optedIn: false,
    contributorMode: false,
  };

  it("keeps a live session when the requested mode matches the actual launch", () => {
    expect(museLaunchRequiresRestart(standardLaunch, "muse-spark-1.3", {})).toBe(false);
    expect(museLaunchRequiresRestart(standardLaunch, "muse-wonder-1.0", {})).toBe(false);
  });

  it("restarts when the opt-in raises the requested mode above the launch", () => {
    expect(museLaunchRequiresRestart(standardLaunch, "muse-spark-1.3", optedIn)).toBe(true);
    // Ember → a supported model after opting in must restart: the launch was
    // Standard and the request is Contributor.
    expect(
      museLaunchRequiresRestart(
        { baseModelId: "muse-ember-1.0", optedIn: false, contributorMode: false },
        "muse-spark-1.3",
        optedIn,
      ),
    ).toBe(true);
  });

  it("restarts when the opt-in drops the requested mode below the launch", () => {
    expect(
      museLaunchRequiresRestart(
        { baseModelId: "muse-spark-1.3", optedIn: true, contributorMode: true },
        "muse-spark-1.3",
        {},
      ),
    ).toBe(true);
  });

  it("keeps only the fallback model pinned, and only that model", () => {
    const pinned = {
      baseModelId: "muse-ember-2.0",
      optedIn: true,
      contributorMode: false,
      forcedStandardModelId: "muse-ember-2.0",
    };
    expect(museLaunchRequiresRestart(pinned, "muse-ember-2.0", optedIn)).toBe(false);
    // Any other model still compares against the real launch mode (Standard),
    // so an opted-in supported model needs a fresh process.
    expect(museLaunchRequiresRestart(pinned, "muse-spark-1.3", optedIn)).toBe(true);
  });

  it("restarts to reach another unknown model or a verified one", () => {
    expect(museLaunchRequiresRestart(standardLaunch, "muse-ember-2.0", optedIn)).toBe(true);
    expect(museLaunchRequiresRestart(standardLaunch, "muse-spark-1.3", optedIn)).toBe(true);
  });
});

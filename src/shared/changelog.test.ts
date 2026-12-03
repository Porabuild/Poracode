import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  changelogDocumentSchema,
  compareVersions,
  hasUnseenChangelog,
  latestChangelogVersion,
  parseChangelogDocument,
  releasesSince,
} from "./changelog";
import { isDiscoverableFeatureId } from "./featureDiscovery";

// The single source of truth lives in the website (served at /changelog.json).
const rawDocument = JSON.parse(readFileSync("website/public/changelog.json", "utf8")) as unknown;
const releases = parseChangelogDocument(rawDocument) ?? [];

// Distinct content makes ordering and filtering assertions cover the whole release.
const firstRelease = {
  version: "1.0.0",
  date: "2026-01-01",
  title: "First",
  tagline: "First Steps",
  summary: "The first release.",
  changes: [{ kind: "added" as const, label: "Start", text: "Start here." }],
};
const secondRelease = {
  version: "1.1.0",
  date: "2026-02-01",
  title: "Second",
  tagline: "Next Steps",
  summary: "The second release.",
  changes: [{ kind: "improved" as const, label: "Middle", text: "Continue here." }],
};
const thirdRelease = {
  version: "1.2.0",
  date: "2026-03-01",
  title: "Third",
  tagline: "More Steps",
  summary: "The third release.",
  changes: [{ kind: "fixed" as const, label: "Finish", text: "Finish here." }],
};
const futureRelease = {
  version: "1.3.0",
  date: "2026-04-01",
  title: "Fourth",
  tagline: "Future Steps",
  summary: "The future release.",
  changes: [{ kind: "added" as const, label: "Future", text: "Coming later." }],
};
const fixedReleases = [futureRelease, thirdRelease, secondRelease, firstRelease];

describe("native client changelog parity fixture", () => {
  const fixture = JSON.parse(
    readFileSync("protocol/remote/v3/fixtures/client-changelog.json", "utf8"),
  ) as {
    formatVersion: number;
    document: unknown;
    legacyDocument: unknown;
    expectedVersions: string[];
    expectedGroupKinds: string[];
    compareCases: [string, string, number][];
  };

  it("pins the same release ordering, content and legacy shape for native clients", () => {
    expect(fixture.formatVersion).toBe(1);
    const parsed = parseChangelogDocument(fixture.document);
    expect(parsed?.map((release) => release.version)).toEqual(fixture.expectedVersions);
    const kinds = new Set(parsed?.[0]?.changes.map((change) => change.kind));
    const kindOrder = ["added", "improved", "fixed"] as const;
    expect(kindOrder.filter((kind) => kinds.has(kind))).toEqual(fixture.expectedGroupKinds);
    expect(parseChangelogDocument(fixture.legacyDocument)).not.toBeNull();
    expect(parsed?.[0]?.changes[0]?.text).toContain("東京 / notes.md");
  });

  it("pins numeric version comparison without inventing native ordering", () => {
    for (const [first, second, expected] of fixture.compareCases) {
      expect(compareVersions(first, second)).toBe(expected);
    }
  });
});

describe("compareVersions", () => {
  describe("orders by major, minor, then patch", () => {
    it("1.3.0 ranks after 1.2.9 by minor", () => {
      expect(compareVersions("1.3.0", "1.2.9")).toBe(1);
    });

    it("2.0.0 ranks after 1.9.9 by major", () => {
      expect(compareVersions("2.0.0", "1.9.9")).toBe(1);
    });

    it("1.2.3 ranks before 1.2.4 by patch", () => {
      expect(compareVersions("1.2.3", "1.2.4")).toBe(-1);
    });
  });

  describe("treats missing segments and a leading v as zero / ignorable", () => {
    it("string (3 chars), string (5 chars)", () => {
      expect(compareVersions("1.3", "1.3.0")).toBe(0);
    });

    it("string (6 chars), string (5 chars)", () => {
      expect(compareVersions("v1.3.0", "1.3.0")).toBe(0);
    });
  });

  it("ignores pre-release suffixes when comparing the core version", () => {
    expect(compareVersions("1.3.0-nightly.4", "1.3.0")).toBe(0);
  });
});

describe("parseChangelogDocument", () => {
  describe("rejects malformed payloads", () => {
    it("null", () => {
      expect(parseChangelogDocument(null)).toBeNull();
    });

    it("object with releases", () => {
      expect(parseChangelogDocument({ releases: [{ version: 1 }] })).toBeNull();
    });

    it("empty object", () => {
      expect(parseChangelogDocument({})).toBeNull();
    });
  });

  it("preserves release taglines while accepting older cached documents without them", () => {
    const legacy = { version: "1.0.0", date: "2026-01-01", title: "a", summary: "s", changes: [] };
    expect(parseChangelogDocument({ releases: [legacy] })).toEqual([legacy]);
    const release = { ...legacy, tagline: "First Stable" };
    expect(parseChangelogDocument({ releases: [release] })).toEqual([release]);
    for (const tagline of ["", "One", "Too Many Words", " First Stable", 42]) {
      expect(parseChangelogDocument({ releases: [{ ...legacy, tagline }] })).toBeNull();
    }
  });

  it("returns releases sorted newest-first regardless of input order", () => {
    expect(
      parseChangelogDocument({
        releases: structuredClone([secondRelease, futureRelease, firstRelease, thirdRelease]),
      }),
    ).toEqual([futureRelease, thirdRelease, secondRelease, firstRelease]);
  });
});

describe("latestChangelogVersion", () => {
  it("returns the first version or null for an empty list", () => {
    expect(latestChangelogVersion(fixedReleases)).toBe("1.3.0");
    expect(latestChangelogVersion([])).toBeNull();
  });
});

describe("releasesSince", () => {
  it("returns nothing for a fresh install (no last-seen version)", () => {
    expect(releasesSince(fixedReleases, null)).toEqual([]);
  });

  it("returns only releases strictly newer than the given version", () => {
    expect(releasesSince(structuredClone(fixedReleases), "1.1.0")).toEqual([
      futureRelease,
      thirdRelease,
    ]);
  });

  it("returns an empty list when already on the newest version", () => {
    expect(releasesSince(fixedReleases, "1.3.0")).toEqual([]);
  });
});

describe("hasUnseenChangelog", () => {
  it("never fires on a not-yet-initialized profile", () => {
    expect(hasUnseenChangelog(fixedReleases, "1.2.0", null, null)).toBe(false);
    expect(hasUnseenChangelog(fixedReleases, "1.2.0", "1.2.0", null)).toBe(false);
    expect(hasUnseenChangelog(fixedReleases, "1.2.0", null, "1.2.0")).toBe(false);
  });

  it("fires when the current version moved past the acknowledged version", () => {
    expect(hasUnseenChangelog(fixedReleases, "1.2.0", "1.1.0", "1.1.0")).toBe(true);
  });

  it("fires on a version bump even when no changelog entry for it has landed yet", () => {
    expect(hasUnseenChangelog([secondRelease, firstRelease], "1.2.0", "1.1.0", "1.1.0")).toBe(true);
  });

  it("does not fire when the user is caught up to the current version", () => {
    expect(hasUnseenChangelog(fixedReleases, "1.3.0", "1.3.0", "1.3.0")).toBe(false);
  });

  it("re-fires when notes land after the version was already acknowledged", () => {
    expect(hasUnseenChangelog(fixedReleases, "1.2.0", "1.1.0", "1.2.0")).toBe(true);
  });

  it("ignores notes for versions newer than the running version", () => {
    expect(hasUnseenChangelog(fixedReleases, "1.2.0", "1.2.0", "1.2.0")).toBe(false);
  });
});

describe("changelog.json data integrity", () => {
  it("matches the schema and is non-empty", () => {
    expect(changelogDocumentSchema.safeParse(rawDocument).success).toBe(true);
    expect(releases.length).toBeGreaterThan(0);
  });

  it("has unique versions and every required field", () => {
    const versions = new Set<string>();
    for (const release of releases) {
      expect(versions.has(release.version)).toBe(false);
      versions.add(release.version);
      expect(release.title.length).toBeGreaterThan(0);
      expect(release.tagline).toMatch(/^\S+ \S+$/u);
      expect(release.summary.length).toBeGreaterThan(0);
      expect(release.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(release.changes.length).toBeGreaterThan(0);
    }
  });
});

describe("website/public/changelog.json news line fields", () => {
  const changes = releases.flatMap((release) =>
    release.changes.map((change) => ({ version: release.version, change })),
  );

  it("names only discovery features the app knows", () => {
    for (const { version, change } of changes) {
      if (change.feature === undefined) continue;
      expect(isDiscoverableFeatureId(change.feature), `${version}: ${change.feature}`).toBe(true);
    }
  });

  it("keeps headlines to one short line", () => {
    for (const { version, change } of changes) {
      if (change.headline === undefined) continue;
      expect(change.headline.length, `${version}: ${change.headline}`).toBeLessThanOrEqual(70);
      expect(change.headline.trim()).toBe(change.headline);
    }
  });
});

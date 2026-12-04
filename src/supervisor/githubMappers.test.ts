import { describe, expect, it } from "vitest";
import { mapPrData, mapPrsByHeadBranch, selectLatestPr } from "./githubMappers";

describe("mapPrsByHeadBranch", () => {
  it("keeps the latest PR per branch", () => {
    expect(
      mapPrsByHeadBranch([
        {
          number: 10,
          headRefName: "feature/x",
          url: "u",
          state: "CLOSED",
          title: "old",
          baseRefName: "main",
          isDraft: false,
          updatedAt: "2026-04-01T10:00:00Z",
        },
        {
          number: 12,
          headRefName: "feature/x",
          url: "u",
          state: "OPEN",
          title: "new",
          baseRefName: "main",
          isDraft: false,
          updatedAt: "2026-04-02T10:00:00Z",
        },
      ]),
    ).toEqual({
      "feature/x": {
        number: 12,
        url: "u",
        state: "open",
        title: "new",
        baseBranch: "main",
        isDraft: false,
        updatedAt: "2026-04-02T10:00:00Z",
      },
    });
  });

  it("returns an empty map when no PRs exist", () => {
    expect(mapPrsByHeadBranch([])).toEqual({});
  });

  it("returns an empty map for non-array data", () => {
    expect(mapPrsByHeadBranch({ pullRequests: [] })).toEqual({});
  });

  it("skips rows that are invalid, null, empty, or missing a branch", () => {
    expect(
      mapPrsByHeadBranch([
        null,
        "not-a-pr",
        { number: 1 },
        { number: 2, headRefName: "" },
        {
          number: 3,
          headRefName: "feature/ok",
          url: "u3",
          state: "OPEN",
          title: "kept",
          baseRefName: "main",
          isDraft: false,
          updatedAt: "2026-04-03T10:00:00Z",
        },
      ]),
    ).toEqual({
      "feature/ok": {
        number: 3,
        url: "u3",
        state: "open",
        title: "kept",
        baseBranch: "main",
        isDraft: false,
        updatedAt: "2026-04-03T10:00:00Z",
      },
    });
  });

  it("keeps the first row when PR numbers are equal", () => {
    expect(
      mapPrsByHeadBranch([
        {
          number: 7,
          headRefName: "feature/tie",
          url: "u",
          state: "OPEN",
          title: "first",
          baseRefName: "main",
          isDraft: false,
          updatedAt: "2026-04-01T10:00:00Z",
        },
        {
          number: 7,
          headRefName: "feature/tie",
          url: "u",
          state: "OPEN",
          title: "second",
          baseRefName: "main",
          isDraft: false,
          updatedAt: "2026-04-02T10:00:00Z",
        },
      ]),
    ).toEqual({
      "feature/tie": {
        number: 7,
        url: "u",
        state: "open",
        title: "first",
        baseBranch: "main",
        isDraft: false,
        updatedAt: "2026-04-01T10:00:00Z",
      },
    });
  });

  it("omits branches whose PR numbers are zero or nonnumeric", () => {
    expect(
      mapPrsByHeadBranch([
        {
          number: 0,
          headRefName: "feature/zero",
          url: "u",
          state: "OPEN",
          title: "zero",
          baseRefName: "main",
          isDraft: false,
          updatedAt: "2026-04-01T10:00:00Z",
        },
        {
          number: "many",
          headRefName: "feature/text",
          url: "u",
          state: "OPEN",
          title: "text",
          baseRefName: "main",
          isDraft: false,
          updatedAt: "2026-04-01T10:00:00Z",
        },
        {
          number: 5,
          headRefName: "feature/ok",
          url: "u",
          state: "OPEN",
          title: "ok",
          baseRefName: "main",
          isDraft: false,
          updatedAt: "2026-04-01T10:00:00Z",
        },
      ]),
    ).toEqual({
      "feature/ok": {
        number: 5,
        url: "u",
        state: "open",
        title: "ok",
        baseBranch: "main",
        isDraft: false,
        updatedAt: "2026-04-01T10:00:00Z",
      },
    });
  });
});

describe("selectLatestPr", () => {
  it("returns the latest PR when multiple PRs match a branch", () => {
    expect(
      selectLatestPr([
        {
          number: 42,
          url: "https://github.com/owner/repo/pull/42",
          state: "MERGED",
          title: "Old PR",
          baseRefName: "main",
          isDraft: false,
          updatedAt: "2026-04-03T10:00:00Z",
        },
        {
          number: 45,
          url: "https://github.com/owner/repo/pull/45",
          state: "CLOSED",
          title: "Latest PR",
          baseRefName: "main",
          isDraft: false,
          updatedAt: "2026-04-02T10:00:00Z",
        },
      ]),
    ).toEqual({
      number: 45,
      url: "https://github.com/owner/repo/pull/45",
      state: "CLOSED",
      title: "Latest PR",
      baseRefName: "main",
      isDraft: false,
      updatedAt: "2026-04-02T10:00:00Z",
    });
  });
});

describe("mapPrData", () => {
  it("maps the selected closed PR", () => {
    expect(
      mapPrData({
        number: 45,
        url: "https://github.com/owner/repo/pull/45",
        state: "CLOSED",
        title: "Latest PR",
        baseRefName: "main",
        isDraft: false,
        updatedAt: "2026-04-02T10:00:00Z",
      }),
    ).toEqual({
      number: 45,
      url: "https://github.com/owner/repo/pull/45",
      state: "closed",
      title: "Latest PR",
      baseBranch: "main",
      isDraft: false,
      updatedAt: "2026-04-02T10:00:00Z",
    });
  });

  it("maps draft PRs to draft state", () => {
    expect(
      mapPrData({
        number: 43,
        url: "https://github.com/owner/repo/pull/43",
        state: "OPEN",
        title: "WIP",
        baseRefName: "main",
        isDraft: true,
        updatedAt: "2026-04-03T10:00:00Z",
      }),
    ).toEqual({
      number: 43,
      url: "https://github.com/owner/repo/pull/43",
      state: "draft",
      title: "WIP",
      baseBranch: "main",
      isDraft: true,
      updatedAt: "2026-04-03T10:00:00Z",
    });
  });

  it("maps a closed PR that kept its draft flag to closed", () => {
    expect(
      mapPrData({
        number: 45,
        url: "https://github.com/owner/repo/pull/45",
        state: "CLOSED",
        title: "Abandoned",
        baseRefName: "main",
        isDraft: true,
        updatedAt: "2026-04-03T10:00:00Z",
      }),
    ).toEqual({
      number: 45,
      url: "https://github.com/owner/repo/pull/45",
      state: "closed",
      title: "Abandoned",
      baseBranch: "main",
      isDraft: true,
      updatedAt: "2026-04-03T10:00:00Z",
    });
  });

  it("maps merged PRs to merged state", () => {
    expect(
      mapPrData({
        number: 44,
        url: "https://github.com/owner/repo/pull/44",
        state: "MERGED",
        title: "Done",
        baseRefName: "main",
        isDraft: false,
        updatedAt: "2026-04-03T10:00:00Z",
      }),
    ).toEqual({
      number: 44,
      url: "https://github.com/owner/repo/pull/44",
      state: "merged",
      title: "Done",
      baseBranch: "main",
      isDraft: false,
      updatedAt: "2026-04-03T10:00:00Z",
    });
  });

  it("aggregates statusCheckRollup to FAILURE when any check failed", () => {
    expect(
      mapPrData({
        number: 609,
        url: "https://github.com/owner/repo/pull/609",
        state: "OPEN",
        title: "PR with failing E2E",
        baseRefName: "main",
        isDraft: false,
        updatedAt: "2026-04-30T16:27:32Z",
        statusCheckRollup: [
          { name: "lint", status: "COMPLETED", conclusion: "SUCCESS" },
          { name: "Unit Tests", status: "COMPLETED", conclusion: "SUCCESS" },
          { name: "E2E Tests", status: "COMPLETED", conclusion: "FAILURE" },
          { name: "typecheck", status: "COMPLETED", conclusion: "SUCCESS" },
          { name: "Coverage Report", status: "COMPLETED", conclusion: "SUCCESS" },
        ],
      }),
    ).toEqual({
      number: 609,
      url: "https://github.com/owner/repo/pull/609",
      state: "open",
      title: "PR with failing E2E",
      baseBranch: "main",
      isDraft: false,
      updatedAt: "2026-04-30T16:27:32Z",
      checksStatus: "FAILURE",
    });
  });
});

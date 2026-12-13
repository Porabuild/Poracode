// @vitest-environment node

import { describe, expect, it } from "vitest";
import type { PrReviewSummary } from "@/shared/contracts";
import { applyReviewerChange, buildReviewerRows, latestReviewByLogin } from "./reviewerModel";

describe("latestReviewByLogin", () => {
  it("takes each person's latest submitted review and ignores pending drafts", () => {
    const approved: PrReviewSummary = {
      id: "1",
      author: { login: "Ann" },
      state: "APPROVED",
      body: "",
      submittedAt: "2026-01-02",
    };
    const changes: PrReviewSummary = {
      id: "2",
      author: { login: "ann" },
      state: "CHANGES_REQUESTED",
      body: "",
      submittedAt: "2026-01-03",
    };
    const pending: PrReviewSummary = {
      id: "3",
      author: { login: "ann" },
      state: "PENDING",
      body: "",
      submittedAt: "2026-01-04",
    };
    expect(latestReviewByLogin([approved, changes, pending])).toEqual(new Map([["ann", changes]]));
  });
});

describe("buildReviewerRows", () => {
  it("lists requested reviewers, then other reviewers, never the author", () => {
    expect(
      buildReviewerRows({
        requested: [{ id: "u1", login: "alice" }],
        reviews: [
          { id: "1", author: { login: "bob" }, state: "COMMENTED", body: "x" },
          { id: "2", author: { login: "Author" }, state: "COMMENTED", body: "x" },
        ],
        authorLogin: "author",
      }),
    ).toEqual([
      { login: "alice", author: { login: "alice" }, requested: { id: "u1", login: "alice" } },
      { login: "bob", author: { login: "bob" }, state: "COMMENTED" },
    ]);
  });
});

describe("applyReviewerChange", () => {
  it("withdraws by request id and appends a new request once", () => {
    const alice = { id: "u-alice", login: "alice" };
    const bob = { id: "u-bob", login: "bob" };
    expect(applyReviewerChange([alice, bob], [bob], [alice])).toEqual([bob]);
    expect(applyReviewerChange([alice], [alice], [])).toEqual([alice]);
  });
});

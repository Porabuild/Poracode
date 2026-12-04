// @vitest-environment node

import { describe, expect, it } from "vitest";
import type { PrDetails, PrReaction } from "@/shared/contracts";
import { withReaction, withSubjectReactions } from "./reactionModel";

describe("withReaction", () => {
  it("adds a first reaction when the subject has none", () => {
    expect(withReaction(undefined, "+1", true)).toEqual([
      { content: "+1", count: 1, viewerReacted: true },
    ]);
  });

  it("increments an existing reaction the viewer has not joined", () => {
    expect(withReaction([{ content: "+1", count: 2, viewerReacted: false }], "+1", true)).toEqual([
      { content: "+1", count: 3, viewerReacted: true },
    ]);
  });

  it("returns the same reactions when the viewer already reacted", () => {
    expect(withReaction([{ content: "+1", count: 1, viewerReacted: true }], "+1", true)).toEqual([
      { content: "+1", count: 1, viewerReacted: true },
    ]);
  });

  it("decrements the viewer's own reaction and keeps other chips", () => {
    expect(
      withReaction(
        [
          { content: "+1", count: 3, viewerReacted: true },
          { content: "eyes", count: 1, viewerReacted: true },
        ],
        "+1",
        false,
      ),
    ).toEqual([
      { content: "+1", count: 2, viewerReacted: false },
      { content: "eyes", count: 1, viewerReacted: true },
    ]);
  });

  it("drops the chip when the viewer's reaction was its last count", () => {
    expect(
      withReaction([{ content: "eyes", count: 1, viewerReacted: true }], "eyes", false),
    ).toEqual([]);
  });

  it("leaves the reactions unchanged when removing one the viewer does not have", () => {
    expect(
      withReaction([{ content: "eyes", count: 1, viewerReacted: false }], "eyes", false),
    ).toEqual([{ content: "eyes", count: 1, viewerReacted: false }]);
  });
});

describe("withSubjectReactions", () => {
  const details: PrDetails = {
    source: {
      forge: "github",
      host: "https://github.com",
      repository: "owner/repo",
      remote: "origin",
      account: { forge: "github", host: "https://github.com", login: "viewer" },
      capabilities: {
        mergeMethods: ["merge", "squash", "rebase"],
        reviewDecisions: ["approve", "request-changes", "comment"],
        draft: true,
        reopen: true,
        updateBranch: true,
        rebaseBranch: true,
        edit: true,
        checks: true,
        reviewThreads: true,
        expectedHeadMerge: true,
        autoMerge: true,
        autoFix: true,
        adminMerge: true,
        labels: true,
        reviewRequests: true,
        convertToDraft: true,
        commitDiffs: true,
        reactions: ["+1", "-1", "laugh", "hooray", "confused", "heart", "rocket", "eyes"],
        reviewDrafts: true,
      },
    },
    number: 42,
    title: "Improve the overlay",
    body: "",
    author: { login: "author" },
    baseBranch: "main",
    headBranch: "feature/test",
    additions: 0,
    deletions: 0,
    changedFiles: 0,
    mergedAt: null,
    mergedBy: null,
    closedAt: null,
    commits: [],
    comments: [{ id: "c1", author: { login: "a" }, body: "", createdAt: "" }],
    reviews: [],
    checks: [],
    reviewThreads: [
      {
        id: "t1",
        isResolved: false,
        isOutdated: false,
        comments: [{ id: "tc1", author: { login: "a" }, body: "", createdAt: "" }],
      },
    ],
  };
  const heart = (reactions: readonly PrReaction[] | undefined) =>
    withReaction(reactions, "heart", true);
  const heartChip = [{ content: "heart", count: 1, viewerReacted: true }];

  it("changes the description when no subject is given", () => {
    expect(withSubjectReactions(details, undefined, heart)).toEqual({
      ...details,
      reactions: heartChip,
    });
  });

  it("finds a conversation comment by id", () => {
    expect(withSubjectReactions(details, "c1", heart)).toEqual({
      ...details,
      comments: [
        {
          id: "c1",
          author: { login: "a" },
          body: "",
          createdAt: "",
          reactions: heartChip,
        },
      ],
    });
  });

  it("finds an inline comment by id", () => {
    expect(withSubjectReactions(details, "tc1", heart)).toEqual({
      ...details,
      reviewThreads: [
        {
          id: "t1",
          isResolved: false,
          isOutdated: false,
          comments: [
            {
              id: "tc1",
              author: { login: "a" },
              body: "",
              createdAt: "",
              reactions: heartChip,
            },
          ],
        },
      ],
    });
  });
});

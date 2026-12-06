import { describe, expect, it } from "vitest";
import type { GitStatusResult } from "../contracts";
import { toRemoteThreadGitSummary } from "./gitSummaries";
import { remoteThreadGitSummarySchema } from "./protocol/core";

const baseStatus: Pick<
  GitStatusResult,
  | "isRepo"
  | "branch"
  | "totalInsertions"
  | "totalDeletions"
  | "ahead"
  | "behind"
  | "remoteFetchProblem"
> = {
  isRepo: true,
  branch: "main",
  totalInsertions: 3,
  totalDeletions: 1,
  ahead: 2,
  behind: 0,
};

describe("toRemoteThreadGitSummary", () => {
  it("copies remoteFetchProblem when present and the wire schema accepts it", () => {
    const problem = {
      remote: "origin",
      message: "fatal: unable to access",
      failedAt: "2026-12-06T10:00:00.000Z",
    };
    const summary = toRemoteThreadGitSummary({ ...baseStatus, remoteFetchProblem: problem }, null);
    expect(summary.remoteFetchProblem).toEqual(problem);
    expect(remoteThreadGitSummarySchema.parse(summary).remoteFetchProblem).toEqual(problem);
  });

  it("omits the key when the status has no problem", () => {
    const summary = toRemoteThreadGitSummary(baseStatus, null);
    expect(summary).not.toHaveProperty("remoteFetchProblem");
    expect(Object.keys(remoteThreadGitSummarySchema.parse(summary))).not.toContain(
      "remoteFetchProblem",
    );
  });
});

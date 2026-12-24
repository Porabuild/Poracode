import { describe, expect, it } from "vitest";
import { resolveGitPanelStep, type GitPanelStepInput } from "./gitPanelStep";

const pushed: GitPanelStepInput = {
  hasAnyChanges: false,
  hasRemote: true,
  hasTracking: true,
  ahead: 0,
  behind: 0,
  commitsAhead: 2,
  prEligible: true,
  hasActivePr: false,
};

describe("resolveGitPanelStep", () => {
  it.each([
    ["uncommitted changes", { hasAnyChanges: true, hasActivePr: true }, "commit"],
    ["unpushed commits", { ahead: 1 }, "push-pr"],
    ["a branch never pushed", { hasTracking: false }, "push-pr"],
    ["unpushed commits on an open PR", { ahead: 1, prEligible: false, hasActivePr: true }, "push"],
    ["a diverged branch", { ahead: 1, behind: 1 }, "sync"],
    ["a pushed branch", {}, "create-pr"],
    ["an open PR", { prEligible: false, hasActivePr: true }, "pull-request"],
    [
      "an open PR behind its remote",
      { behind: 1, prEligible: false, hasActivePr: true },
      "pull-request",
    ],
    ["remote commits only", { behind: 1, commitsAhead: 0 }, "sync"],
    ["nothing to publish", { commitsAhead: 0 }, null],
    ["a fresh local branch", { hasTracking: false, commitsAhead: 0 }, null],
    ["no remote", { hasRemote: false }, null],
  ] as const)("picks the step for %s", (_name, overrides, step) => {
    expect(resolveGitPanelStep({ ...pushed, ...overrides })).toBe(step);
  });
});

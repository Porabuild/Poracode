import { describe, expect, it } from "vitest";
import type { GitHubActionsJob, GitHubActionsRun } from "@/shared/contracts";
import {
  distinctBranches,
  filterRuns,
  formatIntervalDuration,
  formatRunDuration,
  formatWorkflowPath,
  summarizeJobs,
  summarizeRuns,
} from "./gitHubActionsFormat";

function makeRun(overrides: Partial<GitHubActionsRun> = {}): GitHubActionsRun {
  return {
    id: 1,
    workflowId: 10,
    workflowName: "CI",
    name: "CI",
    number: 100,
    attempt: 1,
    title: "Build and test",
    event: "push",
    headBranch: "master",
    headSha: "7d1a749abcdef",
    status: "completed",
    conclusion: "success",
    createdAt: "2026-12-25T10:00:00.000Z",
    startedAt: "2026-12-25T10:00:05.000Z",
    updatedAt: "2026-12-25T10:02:15.000Z",
    url: "https://github.com/owner/repo/actions/runs/1",
    jobs: [],
    ...overrides,
  };
}

describe("formatWorkflowPath", () => {
  it("strips the standard .github/workflows/ prefix", () => {
    expect(formatWorkflowPath(".github/workflows/release-nightly.yml")).toBe("release-nightly.yml");
  });

  it("preserves dynamic and non-standard workflow paths", () => {
    expect(formatWorkflowPath("dynamic/agents/copilot-pull-request-review")).toBe(
      "dynamic/agents/copilot-pull-request-review",
    );
  });
});

describe("duration formatting", () => {
  it("formats intervals cleanly and handles sub-second spans", () => {
    expect(formatIntervalDuration("2026-12-25T10:00:00.000Z", "2026-12-25T10:02:05.000Z")).toBe(
      "2m 05s",
    );
    expect(formatIntervalDuration("2026-12-25T10:00:00.000Z", "2026-12-25T10:00:00.200Z")).toBe(
      "<1s",
    );
    expect(
      formatIntervalDuration("2026-12-25T10:05:00.000Z", "2026-12-25T10:00:00.000Z"),
    ).toBeNull();
  });

  it("prefers loaded non-skipped job bounds for completed run durations", () => {
    const run = makeRun({
      startedAt: "2026-12-25T10:00:00.000Z",
      updatedAt: "2026-12-25T10:20:00.000Z",
      jobs: [
        {
          id: 1,
          name: "build",
          status: "completed",
          conclusion: "success",
          startedAt: "2026-12-25T10:00:10.000Z",
          completedAt: "2026-12-25T10:01:40.000Z",
          steps: [],
        },
        {
          id: 2,
          name: "skipped",
          status: "completed",
          conclusion: "skipped",
          startedAt: "2026-12-25T10:15:00.000Z",
          completedAt: "2026-12-25T10:16:00.000Z",
          steps: [],
        },
      ],
    });
    expect(formatRunDuration(run)).toBe("1m 30s");
    expect(formatRunDuration(makeRun({ status: "in_progress", conclusion: "" }))).toBeNull();
  });
});

describe("run and job summaries and filtering", () => {
  const runs = [
    makeRun({
      id: 1,
      number: 315,
      title: "Release nightly",
      headBranch: "master",
      conclusion: "success",
    }),
    makeRun({
      id: 2,
      number: 314,
      title: "Fix parser",
      headBranch: "feat/parser",
      conclusion: "failure",
      headSha: "deadbeef1234",
    }),
    makeRun({
      id: 3,
      number: 313,
      title: "Running check",
      headBranch: "master",
      status: "in_progress",
      conclusion: "",
    }),
  ];

  it("summarizes run counts by status", () => {
    expect(summarizeRuns(runs)).toEqual({ total: 3, failed: 1, active: 1, succeeded: 1 });
  });

  it("extracts distinct branches in first-seen order", () => {
    expect(distinctBranches(runs)).toEqual(["master", "feat/parser"]);
  });

  it("filters runs by status, branch, text, SHA, and #number", () => {
    expect(filterRuns(runs, { status: "failed", branch: "", query: "" }).map((r) => r.id)).toEqual([
      2,
    ]);
    expect(
      filterRuns(runs, { status: "all", branch: "feat/parser", query: "" }).map((r) => r.id),
    ).toEqual([2]);
    expect(filterRuns(runs, { status: "all", branch: "", query: "#315" }).map((r) => r.id)).toEqual(
      [1],
    );
    expect(
      filterRuns(runs, { status: "all", branch: "", query: "deadbee" }).map((r) => r.id),
    ).toEqual([2]);
  });

  it("summarizes jobs cleanly", () => {
    const jobs: GitHubActionsJob[] = [
      { id: 1, name: "a", status: "completed", conclusion: "success", steps: [] },
      { id: 2, name: "b", status: "completed", conclusion: "failure", steps: [] },
      { id: 3, name: "c", status: "in_progress", conclusion: "", steps: [] },
      { id: 4, name: "d", status: "completed", conclusion: "skipped", steps: [] },
    ];
    expect(summarizeJobs(jobs)).toEqual({ total: 4, passed: 1, failed: 1, active: 1 });
  });

  it("falls back to createdAt when startedAt is a Go zero timestamp", () => {
    const run = makeRun({
      startedAt: "0001-01-01T00:00:00Z",
      createdAt: "2026-12-25T10:00:00.000Z",
      updatedAt: "2026-12-25T10:03:00.000Z",
    });
    expect(formatRunDuration(run)).toBe("3m 00s");
  });

  it("does not count an active run with a stale conclusion as failed or succeeded in filterRuns", () => {
    const weirdActive = makeRun({ id: 9, status: "in_progress", conclusion: "failure" });
    expect(summarizeRuns([weirdActive])).toEqual({ total: 1, failed: 0, active: 1, succeeded: 0 });
    expect(filterRuns([weirdActive], { status: "failed", branch: "", query: "" })).toEqual([]);
    expect(filterRuns([weirdActive], { status: "active", branch: "", query: "" })).toEqual([
      weirdActive,
    ]);
  });
});

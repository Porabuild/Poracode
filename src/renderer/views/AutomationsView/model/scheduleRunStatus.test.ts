import { describe, expect, it } from "vitest";
import { DEFAULT_SCHEDULE_AUTOMATION, type ScheduledTaskRun } from "@/shared/contracts";
import { runPreview } from "./scheduleRunStatus";

const run: ScheduledTaskRun = {
  id: "11111111-1111-4111-8111-111111111111",
  scheduleId: "22222222-2222-4222-8222-222222222222",
  threadId: "thread",
  startedAt: "2026-12-25T09:00:00.000Z",
  completedAt: "2026-12-25T09:01:00.000Z",
  status: "succeeded",
  summary: null,
  error: null,
};

describe("runPreview", () => {
  it("drops Markdown syntax from a summary", () => {
    expect(runPreview({ ...run, summary: "Two issues.\n\n- **#412** is a `crash`" })).toBe(
      "Two issues. #412 is a crash",
    );
  });

  it("prefers the error and keeps it verbatim", () => {
    expect(runPreview({ ...run, summary: "Done", error: "exit **1**" })).toBe("exit **1**");
  });

  it("shows the last line a command printed", () => {
    const automationSnapshot = { ...DEFAULT_SCHEDULE_AUTOMATION, action: "shell" as const };
    expect(runPreview({ ...run, automationSnapshot, summary: "building\n# **ok**\n" })).toBe(
      "# **ok**",
    );
    expect(runPreview({ ...run, automationSnapshot, summary: "" })).toBeNull();
  });

  it("is null without a summary", () => {
    expect(runPreview(run)).toBeNull();
  });
});

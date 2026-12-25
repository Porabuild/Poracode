import { describe, expect, it } from "vitest";
import { DEFAULT_SCHEDULE_AUTOMATION, type ScheduledTask } from "@/shared/contracts";
import { automationGroupId, groupAutomations } from "./automationGroups";

const base: ScheduledTask = {
  id: "d2ac39e9-14ac-4776-9279-37a1e455a5db",
  name: "Daily brief",
  prompt: "Summarize my priorities.",
  agentKind: "claude",
  config: { model: "model" },
  recurrence: { kind: "weekly", days: [1], time: "08:00" },
  enabled: true,
  nextRunAt: "2026-07-13T15:00:00.000Z",
  lastRunAt: null,
  lastCompletedAt: null,
  lastStatus: "never",
  lastResult: null,
  lastError: null,
  createdAt: "2026-07-10T12:00:00.000Z",
  updatedAt: "2026-07-10T12:00:00.000Z",
};
const once = { kind: "once", runAt: "2026-07-13T15:00:00.000Z" } as const;

describe("automationGroupId", () => {
  it("separates a finished one-time automation from a paused one", () => {
    const stopped = { ...base, enabled: false, nextRunAt: null, recurrence: once };
    expect(automationGroupId(stopped)).toBe("paused");
    expect(
      automationGroupId({
        ...stopped,
        lastRunAt: "2026-07-13T15:00:01.000Z",
        lastStatus: "succeeded",
      }),
    ).toBe("finished");
    // A manual run before the scheduled time does not finish it.
    expect(automationGroupId({ ...stopped, lastRunAt: "2026-07-12T15:00:00.000Z" })).toBe("paused");
  });

  it("groups an ended automation whose time zone this client does not know", () => {
    const unknown = {
      ...base,
      enabled: false,
      recurrence: { kind: "cron", expression: "0 9 * * *", timeZone: "Mars/Base" } as const,
    };
    const ending = (endsAt: string) => ({
      ...unknown,
      automation: { ...DEFAULT_SCHEDULE_AUTOMATION, endsAt },
    });
    expect(automationGroupId(ending("2020-01-01T00:00:00.000Z"))).toBe("finished");
    expect(automationGroupId(ending("2999-01-01T00:00:00.000Z"))).toBe("paused");
  });

  it("keeps a running one-time automation active after the host disables it", () => {
    expect(
      automationGroupId({ ...base, enabled: false, recurrence: once, lastStatus: "running" }),
    ).toBe("active");
  });

  it("finishes an automation whose end date leaves no run", () => {
    const stopped = (endsAt: string) => ({
      ...base,
      enabled: false,
      automation: { ...DEFAULT_SCHEDULE_AUTOMATION, endsAt },
    });
    expect(automationGroupId(stopped("2026-07-14T00:00:00.000Z"))).toBe("finished");
    expect(automationGroupId(stopped("2999-01-01T00:00:00.000Z"))).toBe("paused");
  });

  it("finishes an automation that used all of its iterations", () => {
    const automation = { ...DEFAULT_SCHEDULE_AUTOMATION, maxIterations: 3 };
    expect(automationGroupId({ ...base, enabled: false, automation, iterationCount: 3 })).toBe(
      "finished",
    );
    expect(automationGroupId({ ...base, enabled: false, automation, iterationCount: 2 })).toBe(
      "paused",
    );
  });

  it.each(["failed", "interrupted", "waiting-for-approval"] as const)(
    "puts %s runs first, even when disabled",
    (lastStatus) => {
      expect(automationGroupId({ ...base, enabled: false, lastStatus })).toBe("attention");
    },
  );
});

describe("groupAutomations", () => {
  it("orders each group by next run and omits empty groups", () => {
    const later = { ...base, id: "later", nextRunAt: "2026-07-14T15:00:00.000Z" };
    const paused = { ...base, id: "paused", enabled: false, nextRunAt: null };
    expect(
      groupAutomations([later, paused, base]).map((group) => [
        group.id,
        group.tasks.map((task) => task.id),
      ]),
    ).toEqual([
      ["active", [base.id, "later"]],
      ["paused", ["paused"]],
    ]);
  });

  it("matches the name or the instructions", () => {
    expect(groupAutomations([base], "PRIORITIES")).toHaveLength(1);
    expect(groupAutomations([base], "missing")).toEqual([]);
  });
});

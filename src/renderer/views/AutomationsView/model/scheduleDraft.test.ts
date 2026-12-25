// @vitest-environment node
import { DEFAULT_SCHEDULE_AUTOMATION } from "@/shared/contracts";
import {
  deviceTimeZone,
  scheduleDraftCommandIsValid,
  scheduleDraftEndsAt,
  scheduleDraftEndsTooSoon,
  scheduleDraftWithAction,
  scheduleDraftPreview,
  scheduleDraftIsValid,
  scheduleDraftAutomation,
  scheduleDraftAutomationIsValid,
  newScheduleDraft,
  scheduleDraftInput,
  taskScheduleDraft,
} from "./scheduleDraft";
import { describe, expect, it } from "vitest";
import type { AgentStatus, ScheduledTask } from "@/shared/contracts";

const baseTask: ScheduledTask = {
  id: "d2ac39e9-14ac-4776-9279-37a1e455a5db",
  name: "Daily brief",
  prompt: "Summarize my priorities.",
  agentKind: "claude:home",
  config: { model: "claude-fable-5", effort: "high" },
  recurrence: { kind: "weekly", days: [1, 2, 3, 4, 5], time: "08:00" },
  enabled: true,
  nextRunAt: null,
  lastRunAt: null,
  lastCompletedAt: null,
  lastStatus: "never",
  lastResult: null,
  lastError: null,
  createdAt: "2026-07-10T12:00:00.000Z",
  updatedAt: "2026-07-10T12:00:00.000Z",
};

/** Current clients always send both fields, so the host never has to guess. */
const agentWithoutEnd = { action: "agent", endsAt: null } as const;

describe("scheduleDraft projectId", () => {
  it("defaults new schedules to the provider's declared effort", () => {
    const agent = {
      kind: "test",
      capabilities: {
        models: [{ id: "model-a", label: "Model A" }],
        efforts: ["low", "high"],
        modelEfforts: { "model-a": ["low", "high", "max"] },
        defaultEffort: "low",
      },
    } as unknown as AgentStatus;
    expect(newScheduleDraft(agent).effort).toBe("low");
  });

  it("defaults new drafts to the Home scope (null)", () => {
    expect(newScheduleDraft(undefined).projectId).toBeNull();
    expect(scheduleDraftInput(newScheduleDraft(undefined)).projectId).toBeNull();
  });

  it("round-trips a task's projectId through the draft", () => {
    const projectId = "22222222-2222-4222-8222-222222222222";
    const draft = taskScheduleDraft({ ...baseTask, projectId });
    expect(draft.projectId).toBe(projectId);
    expect(scheduleDraftInput(draft).projectId).toBe(projectId);
  });

  it("treats a task without a projectId as Home", () => {
    const draft = taskScheduleDraft(baseTask);
    expect(draft.projectId).toBeNull();
    expect(scheduleDraftInput(draft).projectId).toBeNull();
  });
});

describe("scheduleDraft recurrence", () => {
  it("adds the current time zone to new wall-clock schedules", () => {
    const draft = newScheduleDraft(undefined);
    expect(draft.timeZone).toBe(deviceTimeZone());
    expect(scheduleDraftInput(draft).recurrence).toEqual({
      kind: "weekly",
      days: [1, 2, 3, 4, 5],
      time: "08:00",
      timeZone: deviceTimeZone(),
    });
  });

  it("preserves legacy desktop-local weekly schedules", () => {
    const draft = taskScheduleDraft({
      ...baseTask,
      nextRunAt: "2026-07-13T15:00:00.000Z",
    });

    expect(draft).toMatchObject({
      timeZone: "device-local",
    });
    expect(scheduleDraftInput(draft).recurrence).toEqual(baseTask.recurrence);
    expect(scheduleDraftPreview(draft, Date.parse("2026-07-10T12:00:00.000Z")).nextRunAt).toBe(
      "2026-07-13T15:00:00.000Z",
    );
    expect(
      scheduleDraftPreview({ ...draft, time: "09:00" }, Date.parse("2026-07-10T12:00:00.000Z"))
        .nextRunAt,
    ).toBeNull();
    expect(scheduleDraftPreview({ ...draft, time: "09:00" }).nextRunIsDesktopCalculated).toBe(true);
    expect(scheduleDraftInput({ ...draft, repeatMode: "cron" }).recurrence).toEqual({
      kind: "cron",
      expression: "0 9 * * 1-5",
      timeZone: deviceTimeZone(),
    });
    expect(scheduleDraftInput({ ...draft, repeatMode: "weekdays" }).recurrence).toEqual(
      baseTask.recurrence,
    );
    expect(
      scheduleDraftPreview(
        { ...draft, repeatMode: "interval", intervalEvery: "30" },
        Date.parse("2026-07-10T12:00:00.000Z"),
      ).nextRunAt,
    ).toBe("2026-07-10T12:30:00.000Z");
    expect(
      scheduleDraftPreview({ ...draft, repeatMode: "once", runAt: "" }).nextRunIsDesktopCalculated,
    ).toBe(false);
    expect(
      scheduleDraftInput({
        ...draft,
        timeZone: "UTC",
      }).recurrence,
    ).toEqual({ ...baseTask.recurrence, timeZone: "UTC" });
  });

  it("round-trips interval schedules", () => {
    const draft = taskScheduleDraft({
      ...baseTask,
      recurrence: { kind: "interval", every: 6, unit: "hours" },
    });

    expect(draft).toMatchObject({
      repeatMode: "interval",
      intervalEvery: "6",
      intervalUnit: "hours",
    });
    expect(scheduleDraftInput(draft).recurrence).toEqual({
      kind: "interval",
      every: 6,
      unit: "hours",
    });
  });

  it("previews an existing interval from its stored cadence", () => {
    const draft = taskScheduleDraft({
      ...baseTask,
      recurrence: { kind: "interval", every: 30, unit: "minutes" },
      nextRunAt: "2026-07-10T12:30:00.000Z",
    });

    expect(scheduleDraftPreview(draft, Date.parse("2026-07-10T12:10:00.000Z")).nextRunAt).toBe(
      "2026-07-10T12:30:00.000Z",
    );
    expect(scheduleDraftPreview(draft, Date.parse("2026-07-10T12:47:00.000Z")).nextRunAt).toBe(
      "2026-07-10T13:00:00.000Z",
    );
  });

  it("round-trips cron schedules with their time zone", () => {
    const draft = taskScheduleDraft({
      ...baseTask,
      recurrence: {
        kind: "cron",
        expression: "0 9 * * 1-5",
        timeZone: "America/New_York",
      },
    });

    expect(draft).toMatchObject({
      repeatMode: "cron",
      cronExpression: "0 9 * * 1-5",
      timeZone: "America/New_York",
    });
    expect(scheduleDraftInput(draft).recurrence).toEqual({
      kind: "cron",
      expression: "0 9 * * 1-5",
      timeZone: "America/New_York",
    });
  });

  it("rejects invalid interval and cron values", () => {
    const draft = {
      ...taskScheduleDraft(baseTask),
      repeatMode: "interval" as const,
      intervalEvery: "0",
    };
    expect(scheduleDraftIsValid(draft)).toBe(false);
    expect(
      scheduleDraftIsValid({
        ...draft,
        repeatMode: "cron",
        cronExpression: "not a cron expression",
      }),
    ).toBe(false);

    const longCron = `${Array.from({ length: 60 }, (_, minute) => minute).join(",")} * * * *`;
    expect(scheduleDraftIsValid({ ...draft, repeatMode: "cron", cronExpression: longCron })).toBe(
      false,
    );
    expect(
      scheduleDraftIsValid({
        ...newScheduleDraft(undefined),
        name: "Daily brief",
        prompt: "Summarize priorities",
        agentKind: "codex",
        model: "gpt-5.6",
        cronExpression: longCron,
      }),
    ).toBe(true);
  });
});

describe("scheduleDraft automation", () => {
  it("adds safe single-pass defaults to new and legacy schedules", () => {
    const fresh = newScheduleDraft(undefined);
    expect(fresh).toMatchObject({
      automationMode: "new-thread",
      maxRuntimeMinutes: "60",
      misfirePolicy: "coalesce",
      retryKind: "none",
      completionKind: "none",
    });
    expect(scheduleDraftAutomation(fresh)).toEqual({
      ...DEFAULT_SCHEDULE_AUTOMATION,
      ...agentWithoutEnd,
    });

    const legacy = taskScheduleDraft(baseTask);
    expect(scheduleDraftInput(legacy).automation).toEqual({
      ...DEFAULT_SCHEDULE_AUTOMATION,
      ...agentWithoutEnd,
    });
  });

  it("round-trips heartbeat guardrails, retries, and an AI stop condition", () => {
    const automation = {
      version: 1 as const,
      mode: { kind: "heartbeat" as const, targetThreadId: "thread-1" },
      maxRuntimeSeconds: 2_700,
      maxIterations: 12,
      stopOnError: true,
      misfirePolicy: "run-latest" as const,
      retryPolicy: {
        kind: "exponential" as const,
        maxAttempts: 4,
        initialDelaySeconds: 15,
        maxDelaySeconds: 240,
      },
      completionPolicy: {
        kind: "ai-evaluated" as const,
        stopWhen: "The release is ready to ship.",
        confidenceThreshold: 0.85,
      },
    };
    const draft = taskScheduleDraft({ ...baseTask, automation });

    expect(draft).toMatchObject({
      automationMode: "heartbeat",
      heartbeatTargetThreadId: "thread-1",
      maxRuntimeMinutes: "45",
      maxIterations: "12",
      stopOnError: true,
      misfirePolicy: "run-latest",
      retryKind: "exponential",
      retryMaxAttempts: "4",
      retryInitialDelaySeconds: "15",
      retryMaxDelaySeconds: "240",
      completionKind: "ai-evaluated",
      stopWhen: "The release is ready to ship.",
      completionConfidencePercent: "85",
    });
    expect(scheduleDraftInput(draft).automation).toEqual({ ...automation, ...agentWithoutEnd });
    expect(scheduleDraftAutomationIsValid(draft)).toBe(true);
  });

  it("preserves an unlimited heartbeat iteration count", () => {
    const automation = {
      ...DEFAULT_SCHEDULE_AUTOMATION,
      mode: { kind: "heartbeat" as const, targetThreadId: "thread-1" },
    };
    const draft = taskScheduleDraft({ ...baseTask, automation });

    expect(draft.maxIterations).toBe("");
    expect(scheduleDraftAutomation(draft).maxIterations).toBeNull();
  });

  it("preserves common limits while removing heartbeat-only completion in single-pass mode", () => {
    const draft = {
      ...taskScheduleDraft(baseTask),
      automationMode: "new-thread" as const,
      maxRuntimeMinutes: "1.5",
      maxIterations: "25",
      retryKind: "fixed" as const,
      retryMaxAttempts: "3",
      retryDelaySeconds: "20",
      completionKind: "ai-evaluated" as const,
      stopWhen: "Done",
    };

    expect(scheduleDraftAutomation(draft)).toEqual({
      ...agentWithoutEnd,
      version: 1,
      mode: { kind: "new-thread" },
      maxRuntimeSeconds: 90,
      maxIterations: 25,
      stopOnError: false,
      misfirePolicy: "coalesce",
      retryPolicy: { kind: "fixed", maxAttempts: 3, delaySeconds: 20 },
      completionPolicy: { kind: "none" },
    });
  });

  it("rejects invalid heartbeat targets, limits, retries, and completion policies", () => {
    const heartbeat = {
      ...taskScheduleDraft(baseTask),
      automationMode: "heartbeat" as const,
      heartbeatTargetThreadId: "thread-1",
      maxIterations: "10",
    };

    expect(scheduleDraftAutomationIsValid({ ...heartbeat, heartbeatTargetThreadId: "" })).toBe(
      false,
    );
    expect(scheduleDraftAutomationIsValid({ ...heartbeat, maxRuntimeMinutes: "0" })).toBe(false);
    expect(scheduleDraftAutomationIsValid({ ...heartbeat, maxIterations: "101" })).toBe(false);
    expect(
      scheduleDraftAutomationIsValid({
        ...heartbeat,
        retryKind: "fixed",
        retryMaxAttempts: "1",
      }),
    ).toBe(false);
    expect(
      scheduleDraftAutomationIsValid({
        ...heartbeat,
        retryKind: "exponential",
        retryMaxAttempts: "3",
        retryInitialDelaySeconds: "60",
        retryMaxDelaySeconds: "30",
      }),
    ).toBe(false);
    expect(
      scheduleDraftAutomationIsValid({
        ...heartbeat,
        completionKind: "ai-evaluated",
        stopWhen: "",
      }),
    ).toBe(false);
    expect(
      scheduleDraftAutomationIsValid({
        ...heartbeat,
        completionKind: "ai-evaluated",
        stopWhen: "Done",
        completionConfidencePercent: "101",
      }),
    ).toBe(false);
  });
});

describe("scheduleDraft shell action", () => {
  const shellTask: ScheduledTask = {
    ...baseTask,
    prompt: "bun run test",
    agentKind: "shell",
    config: { model: "shell" },
    automation: { ...DEFAULT_SCHEDULE_AUTOMATION, action: "shell" },
  };

  it("round-trips a saved command", () => {
    const draft = taskScheduleDraft(shellTask);
    expect(draft).toMatchObject({ action: "shell", command: "bun run test", prompt: "" });
    expect(scheduleDraftInput(draft)).toMatchObject({
      prompt: "bun run test",
      agentKind: "shell",
      config: { model: "shell" },
      automation: { action: "shell", mode: { kind: "new-thread" } },
    });
  });

  it("never carries instructions over as a command", () => {
    const draft = scheduleDraftWithAction(taskScheduleDraft(baseTask), "shell", undefined);
    expect(draft.command).toBe("");
    expect(scheduleDraftIsValid(draft)).toBe(false);
    expect(scheduleDraftIsValid({ ...draft, command: "ls" })).toBe(true);
  });

  it("chooses a real agent when a command becomes instructions", () => {
    const agent = {
      kind: "test",
      capabilities: {
        models: [{ id: "model-a", label: "Model A" }],
        efforts: [],
        modelEfforts: {},
      },
    } as unknown as AgentStatus;
    const draft = scheduleDraftWithAction(taskScheduleDraft(shellTask), "agent", agent);
    expect(draft).toMatchObject({ agentKind: "test", model: "model-a", prompt: "" });
    expect(scheduleDraftInput({ ...draft, prompt: "Check" }).automation?.action).toBe("agent");
  });

  it("drops a heartbeat while the command is selected", () => {
    const draft = {
      ...taskScheduleDraft(shellTask),
      automationMode: "heartbeat" as const,
      heartbeatTargetThreadId: "thread",
    };
    expect(scheduleDraftAutomation(draft).mode).toEqual({ kind: "new-thread" });
  });

  it("requires something to run", () => {
    const draft = taskScheduleDraft(shellTask);
    expect(scheduleDraftCommandIsValid({ ...draft, command: "# later\n\n" })).toBe(false);
    expect(scheduleDraftCommandIsValid({ ...draft, command: "# note\nls" })).toBe(true);
    expect(scheduleDraftCommandIsValid({ ...draft, command: "a".repeat(8_001) })).toBe(false);
  });
});

describe("scheduleDraft end date", () => {
  it("sends null when there is no end, so an earlier one is cleared", () => {
    expect(scheduleDraftAutomation(newScheduleDraft(undefined)).endsAt).toBeNull();
  });

  it("includes the whole chosen local day", () => {
    const draft = { ...newScheduleDraft(undefined), endsOn: "2099-03-04" };
    expect(scheduleDraftEndsAt(draft)).toBe(new Date(2099, 2, 4, 23, 59, 59, 999).toISOString());
    expect(scheduleDraftEndsAt({ ...draft, repeatMode: "once" })).toBeNull();
  });

  it("keeps an exact saved time until the day changes", () => {
    const endsAt = new Date(2099, 2, 4, 10, 30).toISOString();
    const draft = taskScheduleDraft({
      ...baseTask,
      automation: { ...DEFAULT_SCHEDULE_AUTOMATION, endsAt },
    });
    expect(draft.endsOn).toBe("2099-03-04");
    expect(scheduleDraftEndsAt(draft)).toBe(endsAt);
    expect(scheduleDraftEndsAt({ ...draft, endsOn: "2099-03-05" })).toBe(
      new Date(2099, 2, 5, 23, 59, 59, 999).toISOString(),
    );
  });

  it("rejects an end before the next run unless the automation is paused", () => {
    const now = new Date(2026, 6, 10, 9).getTime();
    const draft = {
      ...newScheduleDraft(undefined),
      repeatMode: "daily" as const,
      time: "08:00",
      endsOn: "2026-07-10",
    };
    expect(scheduleDraftEndsTooSoon(draft, now)).toBe(true);
    expect(scheduleDraftEndsTooSoon({ ...draft, endsOn: "2026-07-11" }, now)).toBe(false);
    expect(scheduleDraftEndsTooSoon({ ...draft, enabled: false }, now)).toBe(false);
  });
});

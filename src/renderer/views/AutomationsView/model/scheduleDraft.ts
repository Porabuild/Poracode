import { normalizeProviderModelConfig } from "@/renderer/components/providers/modelConfig";
import { resolveReasoningSelection } from "@/shared/agentSelection";
import {
  isShellAutomation,
  resolveScheduleAutomation,
  SCHEDULE_SHELL_AGENT_KIND,
  SCHEDULE_SHELL_COMMAND_MAX_LENGTH,
  scheduleAutomationSchema,
  scheduleRecurrenceSchema,
  type AgentStatus,
  type ScheduleAction,
  type ScheduleAutomation,
  type ScheduleCompletionPolicy,
  type ScheduleMisfirePolicy,
  type ScheduleRetryPolicy,
  type ScheduledTask,
  type ScheduledTaskInput,
  type ScheduledTaskConfig,
  type ScheduleRecurrence,
  type Thread,
} from "@/shared/contracts";
import { advanceScheduleRunAt, nextScheduleRunAt } from "@/shared/schedules";
import { HOME_PROJECT_ID } from "@/shared/homeScope";

export type RepeatMode =
  | "hourly"
  | "interval"
  | "daily"
  | "weekdays"
  | "weekly"
  | "custom"
  | "cron"
  | "once";
export type IntervalUnit = "minutes" | "hours" | "days";
export type ScheduleAutomationMode = ScheduleAutomation["mode"]["kind"];
export type ScheduleRetryKind = ScheduleRetryPolicy["kind"];
export type ScheduleCompletionKind = ScheduleCompletionPolicy["kind"];
export const DEVICE_LOCAL_TIME_ZONE = "device-local";

export interface ScheduleDraft {
  id?: string;
  originalConfig: ScheduledTaskConfig | null;
  originalAgentKind: string | null;
  name: string;
  action: ScheduleAction;
  prompt: string;
  /** The shell command; kept apart so switching the action never runs instructions. */
  command: string;
  /** Empty until an agent is chosen, for example on a saved shell automation. */
  agentKind: string;
  model: string;
  effort: string;
  fast: boolean;
  enabled: boolean;
  /** Target project for the run's thread; `null` = the built-in "Home" scope. */
  projectId: string | null;
  repeatMode: RepeatMode;
  days: number[];
  time: string;
  timeZone: string;
  intervalEvery: string;
  intervalUnit: IntervalUnit;
  cronExpression: string;
  runAt: string;
  originalRecurrence: ScheduleRecurrence | null;
  currentNextRunAt: string | null;
  /** The last local day it may run (YYYY-MM-DD); empty means no end. */
  endsOn: string;
  originalEndsAt: string | null;
  automationMode: ScheduleAutomationMode;
  heartbeatTargetThreadId: string;
  maxRuntimeMinutes: string;
  maxIterations: string;
  stopOnError: boolean;
  misfirePolicy: ScheduleMisfirePolicy;
  retryKind: ScheduleRetryKind;
  retryMaxAttempts: string;
  retryDelaySeconds: string;
  retryInitialDelaySeconds: string;
  retryMaxDelaySeconds: string;
  completionKind: ScheduleCompletionKind;
  stopWhen: string;
  completionConfidencePercent: string;
}

export function deviceTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function localDateTimeInputValue(date: Date): string {
  const offset = date.getTimezoneOffset() * 60_000;
  return new Date(date.getTime() - offset).toISOString().slice(0, 16);
}

function localDateInputValue(iso: string): string {
  return localDateTimeInputValue(new Date(iso)).slice(0, 10);
}

/** Thirty days from now, as a starting point for the end date. */
export function defaultScheduleEndDay(): string {
  return localDateInputValue(new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString());
}

/**
 * Localized short weekday names indexed by JS day-of-week (0 = Sunday). Builds
 * one formatter and reuses it across all seven days; 2026-01-04 is a Sunday, so
 * day 0..6 maps to Sun..Sat.
 */
export function weekdayShortNames(locale: string): string[] {
  const formatter = new Intl.DateTimeFormat(locale, { weekday: "short" });
  return Array.from({ length: 7 }, (_, day) => formatter.format(new Date(2026, 0, 4 + day)));
}

function automationDraftFields(automation: ScheduleAutomation) {
  return {
    automationMode: automation.mode.kind,
    heartbeatTargetThreadId:
      automation.mode.kind === "heartbeat" ? automation.mode.targetThreadId : "",
    maxRuntimeMinutes: String(automation.maxRuntimeSeconds / 60),
    maxIterations: automation.maxIterations === null ? "" : String(automation.maxIterations),
    stopOnError: automation.stopOnError,
    misfirePolicy: automation.misfirePolicy,
    retryKind: automation.retryPolicy.kind,
    retryMaxAttempts:
      automation.retryPolicy.kind === "none" ? "3" : String(automation.retryPolicy.maxAttempts),
    retryDelaySeconds:
      automation.retryPolicy.kind === "fixed" ? String(automation.retryPolicy.delaySeconds) : "60",
    retryInitialDelaySeconds:
      automation.retryPolicy.kind === "exponential"
        ? String(automation.retryPolicy.initialDelaySeconds)
        : "30",
    retryMaxDelaySeconds:
      automation.retryPolicy.kind === "exponential"
        ? String(automation.retryPolicy.maxDelaySeconds)
        : "300",
    completionKind: automation.completionPolicy.kind,
    stopWhen:
      automation.completionPolicy.kind === "ai-evaluated"
        ? automation.completionPolicy.stopWhen
        : "",
    completionConfidencePercent:
      automation.completionPolicy.kind === "ai-evaluated"
        ? String(automation.completionPolicy.confidenceThreshold * 100)
        : "80",
  };
}

export function newScheduleDraft(agent: AgentStatus | undefined): ScheduleDraft {
  const model = agent?.capabilities.models[0]?.id ?? "";
  const automation = automationDraftFields(resolveScheduleAutomation(undefined));
  return {
    originalConfig: null,
    originalAgentKind: null,
    name: "",
    action: "agent",
    prompt: "",
    command: "",
    agentKind: agent?.kind ?? "",
    model,
    effort: agent ? resolveReasoningSelection(agent.capabilities, model) : "",
    fast: false,
    enabled: true,
    projectId: null,
    repeatMode: "weekdays",
    days: [1, 2, 3, 4, 5],
    time: "08:00",
    timeZone: deviceTimeZone(),
    intervalEvery: "30",
    intervalUnit: "minutes",
    cronExpression: "0 9 * * 1-5",
    runAt: localDateTimeInputValue(new Date(Date.now() + 60 * 60 * 1000)),
    originalRecurrence: null,
    currentNextRunAt: null,
    endsOn: "",
    originalEndsAt: null,
    ...automation,
  };
}

/** Switches what a run does, choosing an agent if the draft has none yet. */
export function scheduleDraftWithAction(
  draft: ScheduleDraft,
  action: ScheduleAction,
  agent: AgentStatus | undefined,
): ScheduleDraft {
  if (action === "shell" || draft.agentKind) return { ...draft, action };
  const { agentKind, model, effort, fast } = newScheduleDraft(agent);
  return { ...draft, action, agentKind, model, effort, fast };
}

export function taskScheduleDraft(task: ScheduledTask): ScheduleDraft {
  const shell = isShellAutomation(task);
  const endsAt = task.automation?.endsAt ?? null;
  // Preserve the saved id until a catalog can confirm an available replacement.
  const config = normalizeProviderModelConfig(task.agentKind, task.config, []);
  const automation = automationDraftFields(resolveScheduleAutomation(task.automation));
  const repeatMode =
    task.recurrence.kind === "hourly"
      ? "hourly"
      : task.recurrence.kind === "interval"
        ? "interval"
        : task.recurrence.kind === "cron"
          ? "cron"
          : task.recurrence.kind === "once"
            ? "once"
            : task.recurrence.days.length === 7
              ? "daily"
              : task.recurrence.days.join(",") === "1,2,3,4,5"
                ? "weekdays"
                : task.recurrence.days.length === 1
                  ? "weekly"
                  : "custom";
  return {
    id: task.id,
    originalConfig: shell ? null : task.config,
    originalAgentKind: shell ? null : task.agentKind,
    name: task.name,
    action: shell ? "shell" : "agent",
    prompt: shell ? "" : task.prompt,
    command: shell ? task.prompt : "",
    agentKind: shell ? "" : task.agentKind,
    model: shell ? "" : config.model,
    effort: task.config.effort ?? "",
    fast: config.fast ?? false,
    enabled: task.enabled,
    projectId: task.projectId ?? null,
    repeatMode,
    days: task.recurrence.kind === "weekly" ? task.recurrence.days : [1, 2, 3, 4, 5],
    time:
      task.recurrence.kind === "weekly"
        ? task.recurrence.time
        : task.recurrence.kind === "hourly"
          ? `00:${String(task.recurrence.minute).padStart(2, "0")}`
          : "08:00",
    timeZone:
      task.recurrence.kind === "weekly" || task.recurrence.kind === "cron"
        ? (task.recurrence.timeZone ?? DEVICE_LOCAL_TIME_ZONE)
        : deviceTimeZone(),
    intervalEvery: task.recurrence.kind === "interval" ? String(task.recurrence.every) : "30",
    intervalUnit: task.recurrence.kind === "interval" ? task.recurrence.unit : "minutes",
    cronExpression: task.recurrence.kind === "cron" ? task.recurrence.expression : "0 9 * * 1-5",
    runAt:
      task.recurrence.kind === "once"
        ? localDateTimeInputValue(new Date(task.recurrence.runAt))
        : localDateTimeInputValue(new Date(Date.now() + 60 * 60 * 1000)),
    originalRecurrence: task.recurrence,
    currentNextRunAt: task.nextRunAt,
    endsOn: endsAt ? localDateInputValue(endsAt) : "",
    originalEndsAt: endsAt,
    ...automation,
  };
}

function daysForMode(draft: ScheduleDraft): number[] {
  if (draft.repeatMode === "daily") return [0, 1, 2, 3, 4, 5, 6];
  if (draft.repeatMode === "weekdays") return [1, 2, 3, 4, 5];
  if (draft.repeatMode === "weekly") return [draft.days[0] ?? 1];
  return draft.days;
}

export function scheduleDraftRecurrence(draft: ScheduleDraft): ScheduleRecurrence {
  if (draft.repeatMode === "once") {
    return { kind: "once", runAt: new Date(draft.runAt).toISOString() };
  }
  if (draft.repeatMode === "hourly") {
    return { kind: "hourly", minute: Number(draft.time.slice(3, 5)) };
  }
  if (draft.repeatMode === "interval") {
    return {
      kind: "interval",
      every: Number(draft.intervalEvery),
      unit: draft.intervalUnit,
    };
  }
  if (draft.repeatMode === "cron") {
    return {
      kind: "cron",
      expression: draft.cronExpression.trim(),
      timeZone: draft.timeZone === DEVICE_LOCAL_TIME_ZONE ? deviceTimeZone() : draft.timeZone,
    };
  }
  return {
    kind: "weekly",
    days: daysForMode(draft),
    time: draft.time,
    ...(draft.timeZone === DEVICE_LOCAL_TIME_ZONE ? {} : { timeZone: draft.timeZone }),
  };
}

/** The saved end: the last moment of the chosen local day, or null. */
export function scheduleDraftEndsAt(draft: ScheduleDraft): string | null {
  // A one-time automation already ends with its only run.
  if (!draft.endsOn || draft.repeatMode === "once") return null;
  // An agent can save an exact time; keep it unless the day was changed.
  if (draft.originalEndsAt && localDateInputValue(draft.originalEndsAt) === draft.endsOn)
    return draft.originalEndsAt;
  const end = new Date(`${draft.endsOn}T23:59:59.999`);
  return Number.isNaN(end.getTime()) ? null : end.toISOString();
}

export function scheduleDraftInput(draft: ScheduleDraft): ScheduledTaskInput {
  const shared = {
    name: draft.name.trim(),
    projectId: draft.projectId,
    recurrence: scheduleDraftRecurrence(draft),
    automation: scheduleDraftAutomation(draft),
    enabled: draft.enabled,
  };
  if (draft.action === "shell")
    return {
      ...shared,
      prompt: draft.command.trim(),
      agentKind: SCHEDULE_SHELL_AGENT_KIND,
      config: { model: SCHEDULE_SHELL_AGENT_KIND },
    };
  return {
    ...shared,
    prompt: draft.prompt.trim(),
    agentKind: draft.agentKind,
    config: {
      ...(draft.originalConfig &&
      draft.originalAgentKind === draft.agentKind &&
      draft.originalConfig.model === draft.model &&
      (draft.originalConfig.effort ?? "") === draft.effort &&
      (draft.originalConfig.fast ?? false) === draft.fast
        ? draft.originalConfig
        : {}),
      model: draft.model,
      ...(draft.effort ? { effort: draft.effort } : {}),
      ...(draft.fast ? { fast: true } : {}),
    },
  };
}

/** Only an agent can continue a conversation. */
export function isHeartbeatDraft(draft: ScheduleDraft): boolean {
  return draft.action === "agent" && draft.automationMode === "heartbeat";
}

export function scheduleDraftAutomation(draft: ScheduleDraft): ScheduleAutomation {
  const retryPolicy: ScheduleRetryPolicy =
    draft.retryKind === "fixed"
      ? {
          kind: "fixed",
          maxAttempts: Number(draft.retryMaxAttempts),
          delaySeconds: Number(draft.retryDelaySeconds),
        }
      : draft.retryKind === "exponential"
        ? {
            kind: "exponential",
            maxAttempts: Number(draft.retryMaxAttempts),
            initialDelaySeconds: Number(draft.retryInitialDelaySeconds),
            maxDelaySeconds: Number(draft.retryMaxDelaySeconds),
          }
        : { kind: "none" };
  const heartbeat = isHeartbeatDraft(draft);

  return {
    version: 1,
    action: draft.action,
    endsAt: scheduleDraftEndsAt(draft),
    mode: heartbeat
      ? { kind: "heartbeat", targetThreadId: draft.heartbeatTargetThreadId }
      : { kind: "new-thread" },
    maxRuntimeSeconds: Number(draft.maxRuntimeMinutes) * 60,
    maxIterations: draft.maxIterations !== "" ? Number(draft.maxIterations) : null,
    stopOnError: draft.stopOnError,
    misfirePolicy: draft.misfirePolicy,
    retryPolicy,
    completionPolicy:
      heartbeat && draft.completionKind === "ai-evaluated"
        ? {
            kind: "ai-evaluated",
            stopWhen: draft.stopWhen.trim(),
            confidenceThreshold: Number(draft.completionConfidencePercent) / 100,
          }
        : { kind: "none" },
  };
}

export function scheduleDraftAutomationIssue(
  draft: ScheduleDraft,
): "time-limit" | "iterations" | "target" | "retry-ceiling" | "retry" | "completion" | null {
  const parsed = scheduleAutomationSchema.safeParse(scheduleDraftAutomation(draft));
  if (parsed.success) return null;
  const path = parsed.error.issues[0]?.path ?? [];
  if (path[0] === "maxRuntimeSeconds") return "time-limit";
  if (path[0] === "maxIterations") return "iterations";
  if (path[0] === "mode") return "target";
  if (path[0] === "retryPolicy")
    return path[1] === "maxDelaySeconds" &&
      draft.retryKind === "exponential" &&
      Number(draft.retryMaxDelaySeconds) < Number(draft.retryInitialDelaySeconds)
      ? "retry-ceiling"
      : "retry";
  return "completion";
}

export function scheduleDraftAutomationIsValid(draft: ScheduleDraft): boolean {
  return scheduleAutomationSchema.safeParse(scheduleDraftAutomation(draft)).success;
}

export function scheduleDraftRecurrenceIsValid(draft: ScheduleDraft): boolean {
  return scheduleDraftPreview(draft).recurrenceIsValid;
}

/** A thread is a valid heartbeat target when it lives in the draft's project as
 * an active GUI conversation for the same agent. */
export function isHeartbeatTargetThread(thread: Thread, draft: ScheduleDraft): boolean {
  return (
    thread.projectId === (draft.projectId ?? HOME_PROJECT_ID) &&
    thread.agentKind === draft.agentKind &&
    thread.presentationMode === "gui" &&
    !thread.archived
  );
}

export function scheduleDraftPreview(draft: ScheduleDraft, afterMs = Date.now()) {
  const invalid = {
    recurrenceIsValid: false,
    nextRunAt: null,
    nextRunIsDesktopCalculated: false,
  } as const;
  if (draft.repeatMode === "cron" && draft.cronExpression.length > 120) return invalid;

  try {
    const recurrence = scheduleDraftRecurrence(draft);
    if (!scheduleRecurrenceSchema.safeParse(recurrence).success) return invalid;

    if (
      draft.timeZone === DEVICE_LOCAL_TIME_ZONE &&
      draft.originalRecurrence?.kind === "weekly" &&
      recurrence.kind === "weekly"
    ) {
      const unchanged = legacyWeeklyRecurrenceIsUnchanged(draft, recurrence);
      return {
        recurrenceIsValid: true,
        nextRunAt: unchanged ? draft.currentNextRunAt : null,
        nextRunIsDesktopCalculated: !unchanged,
      } as const;
    }

    if (
      recurrence.kind === "interval" &&
      draft.originalRecurrence?.kind === "interval" &&
      recurrence.every === draft.originalRecurrence.every &&
      recurrence.unit === draft.originalRecurrence.unit &&
      draft.currentNextRunAt
    ) {
      const scheduledAt = Date.parse(draft.currentNextRunAt);
      return {
        recurrenceIsValid: true,
        nextRunAt:
          scheduledAt > afterMs
            ? draft.currentNextRunAt
            : advanceScheduleRunAt(recurrence, scheduledAt, afterMs),
        nextRunIsDesktopCalculated: false,
      } as const;
    }

    return {
      recurrenceIsValid: true,
      nextRunAt: nextScheduleRunAt(recurrence, afterMs),
      nextRunIsDesktopCalculated: false,
    } as const;
  } catch {
    return invalid;
  }
}

function legacyWeeklyRecurrenceIsUnchanged(
  draft: ScheduleDraft,
  recurrence: Extract<ScheduleRecurrence, { kind: "weekly" }>,
): boolean {
  const original = draft.originalRecurrence;
  return (
    original?.kind === "weekly" &&
    recurrence.time === original.time &&
    recurrence.days.length === original.days.length &&
    recurrence.days.every((day, index) => day === original.days[index])
  );
}

/** Whether an active draft would never run because its end comes first. */
export function scheduleDraftEndsTooSoon(draft: ScheduleDraft, afterMs = Date.now()): boolean {
  const endsAt = scheduleDraftEndsAt(draft);
  if (!draft.enabled || endsAt === null) return false;
  const { nextRunAt } = scheduleDraftPreview(draft, afterMs);
  return Date.parse(endsAt) < (nextRunAt ? Date.parse(nextRunAt) : afterMs);
}

/** A command needs one line that is not blank or a comment, as on the host. */
export function scheduleDraftCommandIsValid(draft: ScheduleDraft): boolean {
  const command = draft.command.trim();
  return (
    command.length <= SCHEDULE_SHELL_COMMAND_MAX_LENGTH &&
    command.split("\n").some((line) => line.trim() !== "" && !line.trim().startsWith("#"))
  );
}

export function scheduleDraftIsValid(
  draft: ScheduleDraft,
  recurrenceIsValid = scheduleDraftRecurrenceIsValid(draft),
): boolean {
  return Boolean(
    draft.name.trim() &&
    (draft.action === "shell"
      ? scheduleDraftCommandIsValid(draft)
      : draft.prompt.trim() && draft.agentKind && draft.model) &&
    recurrenceIsValid &&
    !scheduleDraftEndsTooSoon(draft) &&
    scheduleDraftAutomationIsValid(draft),
  );
}

export function schedulePresetDraft(
  agent: AgentStatus | undefined,
  input: Pick<ScheduleDraft, "name" | "prompt" | "repeatMode" | "days" | "time">,
): ScheduleDraft {
  return { ...newScheduleDraft(agent), ...input };
}

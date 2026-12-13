/**
 * Live Antigravity 3.8 Flash background-launch vs wait/poll tool-call shapes.
 *
 * The harness backgrounds a command with `WaitMsBeforeAsync` plus a
 * running-in-background `toolAction`/`toolSummary`. Wait/sleep polls use the
 * same delay field but an action/summary of "waiting for … task". Parsing
 * stays in this provider module so shared ACP code never sees those fields.
 */

import { antigravityRunTitleFor, antigravityRunningTitleFor } from "./acpSubagents";
import { asRecord, readNonEmptyString } from "./acpSubagentTranscripts";

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const TASK_NUM_RE = /task-\d+/i;
const CONTIGUOUS_TASK_ID_RE =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/task-\d+/i;
const WAIT_FOR_TASK_RE = /\bwait(?:ing)?\s+for\b/i;
const BACKGROUND_WORD_RE = /\bbackground\b/i;
/** Producer signal that a command launched or runs as a background task. */
export const BACKGROUND_TASK_SIGNAL_RE = /\bbackground\s+task\b/i;
/** Maximum length permitted by `backgroundTaskSchema.command`. */
export const MAX_BACKGROUND_COMMAND_CHARS = 16_384;
const NATIVE_OUTPUT_KEYS = ["combinedOutput", "formatted_output", "output"] as const;
const SCHEDULE_RUN_TITLE = antigravityRunTitleFor("schedule").toLowerCase();
const SCHEDULE_TOOL_TITLES = new Set([
  "schedule",
  SCHEDULE_RUN_TITLE,
  `${SCHEDULE_RUN_TITLE}?`,
  antigravityRunningTitleFor("schedule").toLowerCase(),
]);
const MAX_SCHEDULE_DESCRIPTION_LEN = 200;

export interface AntigravityLaunchFields {
  waitMsBeforeAsync?: number;
  isDaemon?: boolean;
  action: string;
  summary: string;
  commandLine: string;
}

export type AntigravityCommandLaunchKind = "wait" | "daemon" | "flash" | "async" | "none";

/** Trim and cap a background command to `MAX_BACKGROUND_COMMAND_CHARS` without splitting surrogates. */
export function boundBackgroundCommand(command: string): string | undefined {
  const trimmed = command.trim();
  if (!trimmed) return undefined;
  let bounded = trimmed.slice(0, MAX_BACKGROUND_COMMAND_CHARS);
  const lastUnit = bounded.charCodeAt(bounded.length - 1);
  if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) {
    bounded = bounded.slice(0, -1);
  }
  return bounded.length > 0 ? bounded : undefined;
}

export function readFlashLaunchFields(rawInput: unknown): AntigravityLaunchFields {
  const record = asRecord(rawInput);
  if (!record) {
    return { action: "", summary: "", commandLine: "" };
  }
  const waitMsBeforeAsync =
    typeof record.WaitMsBeforeAsync === "number" && Number.isFinite(record.WaitMsBeforeAsync)
      ? record.WaitMsBeforeAsync
      : undefined;
  return {
    ...(waitMsBeforeAsync !== undefined ? { waitMsBeforeAsync } : {}),
    ...(typeof record.IsDaemon === "boolean" ? { isDaemon: record.IsDaemon } : {}),
    action: typeof record.toolAction === "string" ? record.toolAction : "",
    summary: typeof record.toolSummary === "string" ? record.toolSummary : "",
    commandLine: typeof record.CommandLine === "string" ? record.CommandLine : "",
  };
}

/** Single-pass classification of Antigravity `run_command` launch metadata. */
export function classifyAntigravityCommandLaunch(rawInput: unknown): {
  kind: AntigravityCommandLaunchKind;
  fields: AntigravityLaunchFields;
} {
  const fields = readFlashLaunchFields(rawInput);
  if (fields.isDaemon === true) {
    return { kind: "daemon", fields };
  }
  const meta = `${fields.action} ${fields.summary}`;
  if (WAIT_FOR_TASK_RE.test(meta)) {
    return { kind: "wait", fields };
  }
  if (fields.waitMsBeforeAsync !== undefined) {
    if (BACKGROUND_WORD_RE.test(meta)) {
      return { kind: "flash", fields };
    }
    if (fields.waitMsBeforeAsync >= 0) {
      return { kind: "async", fields };
    }
  }
  return { kind: "none", fields };
}

/** Sleep/poll tool whose only job is to wait on already-backgrounded work. */
export function isWaitingForBackgroundTask(rawInput: unknown): boolean {
  return classifyAntigravityCommandLaunch(rawInput).kind === "wait";
}

/**
 * Harness launched this command as background work. Requires both the async
 * delay field and a running-in-background action/summary — not every
 * `WaitMsBeforeAsync` value (wait/sleep polls also set it).
 */
export function isFlashBackgroundLaunch(rawInput: unknown): boolean {
  return classifyAntigravityCommandLaunch(rawInput).kind === "flash";
}

/** Daemon command (`run_command` with `IsDaemon: true`) intended to stay running in background. */
export function isAntigravityDaemonLaunch(rawInput: unknown): boolean {
  return classifyAntigravityCommandLaunch(rawInput).kind === "daemon";
}

/**
 * Async-capable `run_command` (`WaitMsBeforeAsync` without `IsDaemon` or explicit
 * Flash background summary). Buffered while `in_progress` and promoted once the
 * command overflows into background work.
 */
export function isAntigravityAsyncCommandLaunch(rawInput: unknown): boolean {
  return classifyAntigravityCommandLaunch(rawInput).kind === "async";
}

function formatScheduleDuration(seconds: number): string {
  const whole = Math.max(1, Math.round(seconds));
  const hours = Math.floor(whole / 3600);
  const mins = Math.floor((whole % 3600) / 60);
  const secs = whole % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (mins > 0) parts.push(`${mins}m`);
  if (secs > 0 || parts.length === 0) parts.push(`${secs}s`);
  return parts.join(" ");
}

function normalizeSingleLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function capDescription(text: string): string {
  return text.length > MAX_SCHEDULE_DESCRIPTION_LEN
    ? `${text.slice(0, MAX_SCHEDULE_DESCRIPTION_LEN - 1)}…`
    : text;
}

/**
 * Detect Antigravity's `schedule` tool calls (`DurationSeconds`, `CronExpression`, `Prompt`)
 * and build a concise description for the Background tasks dock (`category: "monitor"`).
 */
export function readAntigravityScheduleLaunch(
  payload: Record<string, unknown>,
  rawInput: unknown,
): { description: string } | undefined {
  const record = asRecord(rawInput);
  if (!record) return undefined;
  const candidates = [payload.name, payload.title]
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.trim().toLowerCase());
  if (!candidates.some((name) => SCHEDULE_TOOL_TITLES.has(name))) return undefined;

  const durationSeconds =
    typeof record.DurationSeconds === "number" &&
    Number.isFinite(record.DurationSeconds) &&
    record.DurationSeconds > 0
      ? record.DurationSeconds
      : undefined;
  const rawCron = readNonEmptyString(record, "CronExpression");
  const cronExpression = rawCron ? normalizeSingleLine(rawCron) : undefined;
  const rawPrompt = readNonEmptyString(record, "Prompt");
  const prompt = rawPrompt ? normalizeSingleLine(rawPrompt) : undefined;

  let description: string;
  if (durationSeconds !== undefined) {
    const label = `Timer (${formatScheduleDuration(durationSeconds)})`;
    description = prompt ? `${label}: ${prompt}` : label;
  } else if (cronExpression !== undefined) {
    const label = `Cron (${cronExpression})`;
    description = prompt ? `${label}: ${prompt}` : label;
  } else if (prompt !== undefined) {
    description = prompt;
  } else {
    return undefined;
  }

  return { description: capDescription(description) };
}

/** Extract text strings from string, `{ output | combinedOutput | formatted_output }`, or ACP content blocks. */
export function collectBackgroundTextSources(source: unknown): string[] {
  if (typeof source === "string") return source.length > 0 ? [source] : [];
  if (Array.isArray(source)) {
    const out: string[] = [];
    for (const block of source) {
      const rec = asRecord(block);
      if (!rec) continue;
      if (rec.type === "text" && typeof rec.text === "string" && rec.text.length > 0) {
        out.push(rec.text);
      } else if (rec.type === "content") {
        const inner = asRecord(rec.content);
        if (
          inner &&
          inner.type === "text" &&
          typeof inner.text === "string" &&
          inner.text.length > 0
        ) {
          out.push(inner.text);
        }
      }
    }
    return out;
  }
  const record = asRecord(source);
  if (!record) return [];
  const out: string[] = [];
  for (const key of NATIVE_OUTPUT_KEYS) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) out.push(value);
  }
  return out;
}

/**
 * Pull `uuid/task-N` (or a bare `task-N`) from a tool-call update: locations
 * log path, rawInput, content, or a contiguous id string.
 */
export function extractFlashBackgroundTaskId(source: unknown): string | undefined {
  const texts = collectStrings(source);
  for (const text of texts) {
    const contiguous = text.match(CONTIGUOUS_TASK_ID_RE);
    if (contiguous) return contiguous[0];
  }
  for (const text of texts) {
    const uuid = text.match(UUID_RE);
    const task = text.match(TASK_NUM_RE);
    if (uuid && task) return `${uuid[0]}/${task[0]}`;
  }
  for (const text of texts) {
    const task = text.match(TASK_NUM_RE);
    if (task) return task[0];
  }
  return undefined;
}

/** True when ACP completed the tool with real command output, not a launch receipt. */
export function hasFlashNativeCommandOutput(rawOutput: unknown): boolean {
  if (typeof rawOutput === "string") {
    return rawOutput.trim().length > 0 && !BACKGROUND_TASK_SIGNAL_RE.test(rawOutput);
  }
  const record = asRecord(rawOutput);
  if (!record) return false;
  let hasReceiptText = false;
  for (const key of NATIVE_OUTPUT_KEYS) {
    const value = record[key];
    if (typeof value !== "string" || value.trim().length === 0) continue;
    if (BACKGROUND_TASK_SIGNAL_RE.test(value)) {
      hasReceiptText = true;
    } else {
      return true;
    }
  }
  if (hasReceiptText) return false;
  return typeof record.exitCode === "number" || typeof record.exit_code === "number";
}

function collectStrings(source: unknown): string[] {
  if (typeof source === "string") return [source];
  if (!source || typeof source !== "object") return [];
  const out: string[] = [];
  const visit = (value: unknown): void => {
    if (typeof value === "string") {
      out.push(value);
      return;
    }
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry);
      return;
    }
    for (const entry of Object.values(value as Record<string, unknown>)) visit(entry);
  };
  visit(source);
  return out;
}

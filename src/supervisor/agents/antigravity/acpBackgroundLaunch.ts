/**
 * Live Antigravity 3.8 Flash background-launch vs wait/poll tool-call shapes.
 *
 * The harness backgrounds a command with `WaitMsBeforeAsync` plus a
 * running-in-background `toolAction`/`toolSummary`. Wait/sleep polls use the
 * same delay field but an action/summary of "waiting for … task". Parsing
 * stays in this provider module so shared ACP code never sees those fields.
 */

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const TASK_NUM_RE = /task-\d+/i;
const CONTIGUOUS_TASK_ID_RE =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/task-\d+/i;
const WAIT_FOR_TASK_RE = /\bwait(?:ing)?\s+for\b/i;
const BACKGROUND_WORD_RE = /\bbackground\b/i;
const BACKGROUND_LAUNCH_RECEIPT_RE = /\bbackground\s+task\b/i;
const NATIVE_OUTPUT_KEYS = ["combinedOutput", "formatted_output", "output"] as const;
const SCHEDULE_TOOL_TITLES = new Set(["schedule", "run schedule", "running schedule"]);
const MAX_SCHEDULE_DESCRIPTION_LEN = 200;

export function readFlashLaunchFields(rawInput: unknown): {
  waitMsBeforeAsync?: number;
  isDaemon?: boolean;
  action: string;
  summary: string;
  commandLine: string;
} {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
    return { action: "", summary: "", commandLine: "" };
  }
  const record = rawInput as Record<string, unknown>;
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

/** Sleep/poll tool whose only job is to wait on already-backgrounded work. */
export function isWaitingForBackgroundTask(rawInput: unknown): boolean {
  const fields = readFlashLaunchFields(rawInput);
  return WAIT_FOR_TASK_RE.test(`${fields.action} ${fields.summary}`);
}

/**
 * Harness launched this command as background work. Requires both the async
 * delay field and a running-in-background action/summary — not every
 * `WaitMsBeforeAsync` value (wait/sleep polls also set it).
 */
export function isFlashBackgroundLaunch(rawInput: unknown): boolean {
  if (isWaitingForBackgroundTask(rawInput)) return false;
  const fields = readFlashLaunchFields(rawInput);
  if (fields.waitMsBeforeAsync === undefined) return false;
  return BACKGROUND_WORD_RE.test(`${fields.action} ${fields.summary}`);
}

/** Daemon command (`run_command` with `IsDaemon: true`) intended to stay running in background. */
export function isAntigravityDaemonLaunch(rawInput: unknown): boolean {
  if (isWaitingForBackgroundTask(rawInput)) return false;
  return readFlashLaunchFields(rawInput).isDaemon === true;
}

/**
 * Async-capable `run_command` (`WaitMsBeforeAsync` without `IsDaemon` or explicit
 * Flash background summary). Buffered while `in_progress` and promoted once the
 * command overflows into background work.
 */
export function isAntigravityAsyncCommandLaunch(rawInput: unknown): boolean {
  if (isWaitingForBackgroundTask(rawInput)) return false;
  const fields = readFlashLaunchFields(rawInput);
  if (fields.waitMsBeforeAsync === undefined || fields.waitMsBeforeAsync < 0) return false;
  if (fields.isDaemon === true) return false;
  return !isFlashBackgroundLaunch(rawInput);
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
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return undefined;
  const candidates = [payload.name, payload.title]
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.trim().toLowerCase());
  if (!candidates.some((name) => SCHEDULE_TOOL_TITLES.has(name))) return undefined;

  const record = rawInput as Record<string, unknown>;
  const durationSeconds =
    typeof record.DurationSeconds === "number" &&
    Number.isFinite(record.DurationSeconds) &&
    record.DurationSeconds > 0
      ? record.DurationSeconds
      : undefined;
  const cronExpression =
    typeof record.CronExpression === "string" && record.CronExpression.trim().length > 0
      ? normalizeSingleLine(record.CronExpression)
      : undefined;
  const prompt =
    typeof record.Prompt === "string" && record.Prompt.trim().length > 0
      ? normalizeSingleLine(record.Prompt)
      : undefined;

  if (durationSeconds === undefined && cronExpression === undefined && prompt === undefined) {
    return undefined;
  }

  let description: string;
  if (durationSeconds !== undefined) {
    const label = `Timer (${formatScheduleDuration(durationSeconds)})`;
    description = prompt ? `${label}: ${prompt}` : label;
  } else if (cronExpression !== undefined) {
    const label = `Cron (${cronExpression})`;
    description = prompt ? `${label}: ${prompt}` : label;
  } else {
    description = prompt ?? "Scheduled task";
  }

  return { description: capDescription(description) };
}

/** Extract text strings from string, `{ output | combinedOutput | formatted_output }`, or ACP content blocks. */
export function collectBackgroundTextSources(source: unknown): string[] {
  if (typeof source === "string") return source.length > 0 ? [source] : [];
  if (!source || typeof source !== "object") return [];
  if (Array.isArray(source)) {
    const out: string[] = [];
    for (const block of source) {
      if (!block || typeof block !== "object" || Array.isArray(block)) continue;
      const rec = block as Record<string, unknown>;
      if (rec.type === "text" && typeof rec.text === "string" && rec.text.length > 0) {
        out.push(rec.text);
      } else if (
        rec.type === "content" &&
        rec.content &&
        typeof rec.content === "object" &&
        !Array.isArray(rec.content)
      ) {
        const inner = rec.content as Record<string, unknown>;
        if (inner.type === "text" && typeof inner.text === "string" && inner.text.length > 0) {
          out.push(inner.text);
        }
      }
    }
    return out;
  }
  const record = source as Record<string, unknown>;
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
    return rawOutput.trim().length > 0 && !BACKGROUND_WORD_RE.test(rawOutput);
  }
  if (!rawOutput || typeof rawOutput !== "object" || Array.isArray(rawOutput)) return false;
  const record = rawOutput as Record<string, unknown>;
  for (const key of NATIVE_OUTPUT_KEYS) {
    const value = record[key];
    if (
      typeof value === "string" &&
      value.trim().length > 0 &&
      !BACKGROUND_LAUNCH_RECEIPT_RE.test(value)
    ) {
      return true;
    }
  }
  return false;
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

/**
 * Antigravity ACP task notification extension.
 *
 * Plugged into the shared ACP mapper as an `AcpTextStreamExtension`
 * (`createAntigravityTaskNotificationExtension`) so none of this format
 * knowledge lives in provider-agnostic code.
 *
 * Antigravity (and Google's localharness) executes commands asynchronously
 * when they run in the background. When completed, the harness emits:
 *
 * Classic XML:
 * ```xml
 * <task_notification>
 * Task <id> completed with exit code <code | 0>.
 * Output:
 * <output>
 * </task_notification>
 * ```
 *
 * Or Antigravity system message:
 * ```
 * The following is a <SYSTEM_MESSAGE> not actually sent by the user...
 * <SYSTEM_MESSAGE>
 * [Message] ... content=Task id "<id>" finished with result:
 * The command exited with code 0.
 * Output:
 * ...
 * </SYSTEM_MESSAGE>
 * ```
 *
 * Or markdown `# Background Task Update` with `<task_metadata>`: a heading
 * carrying the task id, optional fenced command output, then a metadata block
 * with `task_id`, `status`, and `exit_code`.
 *
 * Or the current `**Background task started|update|completed:**` report
 * (command, task id, exit/duration, fenced output).
 *
 * Or a `<received_message>` wrapper around a classic
 * `Task <id> finished with the following output:` dump (unfenced cargo/test
 * output). Both of those shapes used to stream as assistant prose.
 *
 * Live 3.8 Flash also launches background work on the tool call itself:
 * `WaitMsBeforeAsync` plus a running-in-background `toolAction`/`toolSummary`,
 * and later completes that same toolCallId with native command output (no
 * markdown dump). Wait/sleep polls reuse `WaitMsBeforeAsync` with a
 * "waiting for … task" action and must not take over the dock.
 *
 * This module extracts and maps these notifications into canonical
 * `command_execution` events (either updating an already-tracked command
 * or emitting a standalone command accordion), reports live work through
 * `background_tasks.changed` so it appears in the Background tasks dock,
 * and cleans up XML/system tags so they do not leak into assistant message
 * streams as unformatted text.
 */

import type { SessionNotification } from "@agentclientprotocol/sdk/unstable";
import type { BackgroundTask, CanonicalItemType, RuntimeEvent } from "@/shared/contracts";
import {
  BACKGROUND_TASK_COMPLETED_HEADING,
  BACKGROUND_TASK_STARTED_HEADING,
  BACKGROUND_TASK_UPDATE_HEADING,
  BACKGROUND_TASK_UPDATE_REPORT_HEADING,
  CLOSE_RECEIVED_MESSAGE_TAG,
  CLOSE_TASK_METADATA_TAG,
  extractBackgroundTaskReportBlock,
  findBackgroundTaskReportStart,
  looksLikeClassicTaskReport,
  OPEN_RECEIVED_MESSAGE_TAG,
  OPEN_TASK_METADATA_TAG,
  parseBackgroundTaskUpdateBlock,
  parseTaskNotificationBody,
  type ParsedTaskNotificationBody,
  type TaskNotificationPhase,
} from "@/shared/taskNotificationText";
import { msg } from "@/shared/messages";
import type { AcpMapperState } from "../acp/canonicalMapping/state";
import {
  newItemId,
  closeAllOpenContentItems,
  getContentItemState,
} from "../acp/canonicalMapping/state";
import {
  getExtensionStore,
  type AcpAgentTextInput,
  type AcpAgentTextResult,
  type AcpExtensionToolCallInput,
  type AcpExtensionToolCallSource,
  type AcpTextStreamExtension,
} from "../acp/canonicalMapping/textStreamExtension";
import {
  BACKGROUND_TASK_SIGNAL_RE,
  boundBackgroundCommand,
  classifyAntigravityCommandLaunch,
  collectBackgroundTextSources,
  extractFlashBackgroundTaskId,
  hasFlashNativeCommandOutput,
  isFlashBackgroundLaunch,
  readAntigravityScheduleLaunch,
} from "./acpBackgroundLaunch";
import { asRecord, readNonEmptyString } from "./acpSubagentTranscripts";
import { isSubAgentActivity } from "./acpReadCompletion";

const EXTENSION_ID = "antigravity.taskNotifications";

interface TrackedBackgroundTaskEntry {
  toolCallId: string;
  itemId: string;
  kind: BackgroundTask["kind"];
  category: NonNullable<BackgroundTask["category"]>;
  description: string;
  command?: string;
  startedAt: number;
  payload: Record<string, unknown>;
}

interface PendingAsyncCommandEntry {
  toolCallId: string;
  itemId: string;
  command: string;
  description: string;
  startedAt: number;
  payload: Record<string, unknown>;
}

interface AntigravityTaskNotificationStore {
  /**
   * Tracked background tasks (Antigravity task id -> live command or monitor item).
   * Persisted across turn boundaries so asynchronous task completions can
   * update the original row and drain the Background tasks dock.
   */
  backgroundTasks: Map<string, TrackedBackgroundTaskEntry>;
  /**
   * Async-capable `run_command` (`WaitMsBeforeAsync`) calls buffered while
   * `in_progress` and promoted once the model resumes or the turn enters
   * background-wait hold, preventing flicker on fast synchronous commands.
   */
  pendingAsyncCommands: Map<string, PendingAsyncCommandEntry>;
  /** Fingerprint of the last emitted `background_tasks.changed` payload. */
  lastReportedBackgroundTasksKey?: string;
  /**
   * Partial `<task_notification>` text still streaming across
   * `agent_message_chunk` boundaries, pinned to the parent tool call whose
   * transcript the notification belongs to.
   */
  buffer?: { parentToolCallId: string | undefined; text: string; suppressOutput?: boolean };
}

/**
 * This extension's private slot on the mapper state. Exported for tests that
 * assert buffering and background-task correlation; the shared mapper never
 * reads it.
 */
export function readAntigravityTaskNotificationState(
  state: AcpMapperState,
): AntigravityTaskNotificationStore {
  return store(state);
}

function store(state: AcpMapperState): AntigravityTaskNotificationStore {
  return getExtensionStore<AntigravityTaskNotificationStore>(state, EXTENSION_ID, () => ({
    backgroundTasks: new Map(),
    pendingAsyncCommands: new Map(),
  }));
}

function findTrackedTaskByToolCallId(
  s: AntigravityTaskNotificationStore,
  toolCallId: string,
): { taskId: string; entry: TrackedBackgroundTaskEntry } | undefined {
  for (const [taskId, entry] of s.backgroundTasks) {
    if (entry.toolCallId === toolCallId) {
      return { taskId, entry };
    }
  }
  return undefined;
}

function upsertTrackedBackgroundTask(
  s: AntigravityTaskNotificationStore,
  toolCallId: string,
  explicitTaskId: string | undefined,
  buildEntry: (previous: TrackedBackgroundTaskEntry | undefined) => TrackedBackgroundTaskEntry,
): boolean {
  const existingByToolCall = findTrackedTaskByToolCallId(s, toolCallId);
  const targetTaskId = explicitTaskId ?? existingByToolCall?.taskId ?? toolCallId;
  const existingAtTarget = s.backgroundTasks.get(targetTaskId);
  if (
    existingAtTarget &&
    existingAtTarget.toolCallId !== toolCallId &&
    !existingAtTarget.toolCallId.startsWith("bg:")
  ) {
    return false;
  }
  if (existingByToolCall && existingByToolCall.taskId !== targetTaskId) {
    s.backgroundTasks.delete(existingByToolCall.taskId);
  }
  const previous = existingAtTarget ?? existingByToolCall?.entry;
  s.backgroundTasks.set(targetTaskId, buildEntry(previous));
  return true;
}

function clearTrackedToolCall(state: AcpMapperState, toolCallId: string): RuntimeEvent[] {
  store(state).pendingAsyncCommands.delete(toolCallId);
  return drainBackgroundCommandIfTracked(state, toolCallId);
}

function promotePendingAsyncCommands(state: AcpMapperState, onlyDetached = false): RuntimeEvent[] {
  const s = store(state);
  if (s.pendingAsyncCommands.size === 0) return [];
  let promoted = false;
  for (const [toolCallId, entry] of [...s.pendingAsyncCommands.entries()]) {
    const live = state.toolCallItems.get(toolCallId);
    if (onlyDetached && live?.detached !== true) continue;
    s.pendingAsyncCommands.delete(toolCallId);
    if (live) live.detached = true;
    upsertTrackedBackgroundTask(s, toolCallId, undefined, (existing) => ({
      toolCallId,
      itemId: entry.itemId,
      kind: "command",
      category: "command",
      description: entry.description || existing?.description || entry.command,
      ...(entry.command ? { command: entry.command } : {}),
      startedAt: existing?.startedAt ?? entry.startedAt,
      payload: entry.payload,
    }));
    promoted = true;
  }
  return promoted ? backgroundTasksChangedEvents(state) : [];
}

/**
 * Wire Antigravity's background-task reporting into the shared ACP mapper.
 * Every other ACP provider streams assistant text untouched.
 */
export function createAntigravityTaskNotificationExtension(): AcpTextStreamExtension {
  return {
    id: EXTENSION_ID,
    handleAgentText(input: AcpAgentTextInput): AcpAgentTextResult {
      const handled = handleTaskNotificationText(
        input.text,
        input.state,
        input.parentToolCallId,
        input.suppressOutput,
      );
      const events = handled.notifications.flatMap((notification) =>
        emitTaskNotificationEvents(notification, input.state),
      );
      if (!input.parentToolCallId && !input.suppressOutput && handled.text.trim().length > 0) {
        events.push(...promotePendingAsyncCommands(input.state, false));
      }
      return { events, text: handled.text };
    },
    observeSessionUpdate({ state, update }): RuntimeEvent[] {
      if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
        if (update.status === "completed" || update.status === "failed") {
          return clearTrackedToolCall(state, update.toolCallId);
        }
        return [];
      }
      if (isSubAgentActivity(update)) return [];
      if (update.sessionUpdate === "agent_thought_chunk") {
        if (update.content.type !== "text" || update.content.text.trim().length > 0) {
          return promotePendingAsyncCommands(state, false);
        }
        return [];
      }
      if (update.sessionUpdate === "agent_message_chunk" && update.content.type !== "text") {
        return promotePendingAsyncCommands(state, false);
      }
      return [];
    },
    trackToolCall(input: AcpExtensionToolCallInput): RuntimeEvent[] {
      if (
        input.payload.isSubAgent === true ||
        isSubAgentActivity(input.toolCall as { _meta?: unknown })
      ) {
        return [];
      }
      const status = input.toolCall.status;
      if (status === "pending") return [];
      if (status === "completed" || status === "failed") {
        return clearTrackedToolCall(input.state, input.toolCall.toolCallId);
      }
      trackBackgroundCommandFromToolCall(
        input.state,
        input.itemType,
        input.itemId,
        input.payload,
        input.toolCall,
      );
      return backgroundTasksChangedEvents(input.state);
    },
    flushTurnBoundary(state: AcpMapperState) {
      return [...flushTaskNotificationBuffer(state), ...promotePendingAsyncCommands(state, true)];
    },
    resetForTurnEnd(state: AcpMapperState) {
      const s = store(state);
      delete s.buffer;
      s.pendingAsyncCommands.clear();
    },
  };
}

export interface ParsedTaskNotification {
  raw: string;
  taskId: string;
  exitCode?: number;
  output: string;
  command?: string;
  durationMs?: number;
  phase: TaskNotificationPhase;
}

const OPEN_TASK_TAG = "<task_notification>";
const CLOSE_TASK_TAG = "</task_notification>";
const OPEN_SYSTEM_TAG = "<SYSTEM_MESSAGE>";
const CLOSE_SYSTEM_TAG = "</SYSTEM_MESSAGE>";

const SYSTEM_MESSAGE_PREAMBLE_PREFIX =
  "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.";

/**
 * The preamble sentence quotes `<SYSTEM_MESSAGE>` inline (`The following is a
 * <SYSTEM_MESSAGE> not actually sent by the user…`), so the first open tag in a
 * chunk is that quoted one and the words in front of it belong to the
 * notification, not to assistant prose. Anchor the block at the sentence start
 * so nothing of it reaches the chat stream.
 */
const SYSTEM_MESSAGE_PREAMBLE_LEAD = SYSTEM_MESSAGE_PREAMBLE_PREFIX.slice(
  0,
  SYSTEM_MESSAGE_PREAMBLE_PREFIX.indexOf(OPEN_SYSTEM_TAG),
);

const BACKGROUND_TASK_UPDATE_PREFIX = `# ${BACKGROUND_TASK_UPDATE_HEADING}`;
/** Hold a trailing heading fragment only once it is unique (`# Bac…`).
 *  `# ` / `# B` are ordinary markdown and must still stream. */
const BACKGROUND_TASK_UPDATE_PREFIX_MIN = 5;

/** Shape a truncated `<task_notification>` or `<SYSTEM_MESSAGE>` body must have to be completed
 *  leniently at a turn boundary instead of streaming as plain text. */
const TRUNCATED_BODY_SHAPE_RE =
  /completed with|failed with|Output:|exited with code|finished with result|finished with the following output|content=Task id/i;
const TRUNCATED_BACKGROUND_UPDATE_SHAPE_RE = /The task exited|task_id:|exit_code:|<task_metadata>/i;

/**
 * Pull complete `<task_notification>`, `<SYSTEM_MESSAGE>`, markdown
 * `# Background Task Update` + `<task_metadata>`,
 * `**Background task started|update|completed:**`, or `<received_message>`
 * task-report blocks out of streamed agent text, mapping each to a parsed
 * notification. `cleanText` is the input with the blocks surgically removed —
 * every other byte (including boundary whitespace) is preserved, because
 * callers concatenate the returned text into streaming assistant deltas. An
 * unterminated tail stays in `cleanText`.
 */
export function extractTaskNotifications(text: string): {
  notifications: ParsedTaskNotification[];
  cleanText: string;
} {
  const scanned = scanTaskNotificationBlocks(text);
  return {
    notifications: scanned.notifications,
    cleanText: scanned.cleanText + (scanned.unclosed ?? ""),
  };
}

function toParsedTaskNotification(
  raw: string,
  parsed: ParsedTaskNotificationBody,
): ParsedTaskNotification {
  const phase = parsed.phase ?? "finish";
  return {
    raw: raw.trim(),
    taskId: parsed.taskId ?? "unknown",
    output: parsed.output,
    phase,
    ...(parsed.command ? { command: parsed.command } : {}),
    ...(parsed.durationMs !== undefined ? { durationMs: parsed.durationMs } : {}),
    ...(phase === "finish" || parsed.exitCode !== undefined
      ? { exitCode: parsed.exitCode ?? (parsed.failed ? 1 : 0) }
      : {}),
  };
}

type NotificationBlockKind =
  | "task"
  | "system"
  | "received"
  | "backgroundUpdate"
  | "completedReport";

function indexOfIgnoreCase(haystack: string, needle: string, from: number): number {
  return haystack.toLowerCase().indexOf(needle.toLowerCase(), from);
}

/** Line-start `# Background Task Update:` heading, or -1. */
function findBackgroundTaskUpdateHeading(text: string, from: number): number {
  const needle = BACKGROUND_TASK_UPDATE_HEADING.toLowerCase();
  const lower = text.toLowerCase();
  let searchFrom = from;
  while (searchFrom < text.length) {
    const idx = lower.indexOf(needle, searchFrom);
    if (idx === -1) return -1;
    let lineStart = idx;
    while (lineStart > from && text[lineStart - 1] !== "\n") {
      lineStart--;
    }
    const prefix = text.slice(lineStart, idx);
    if (/^#{1,6}\s*$/.test(prefix)) return lineStart;
    searchFrom = idx + needle.length;
  }
  return -1;
}

function findBackgroundTaskUpdateStart(text: string, from: number): number {
  const heading = findBackgroundTaskUpdateHeading(text, from);
  if (heading !== -1) return heading;
  const meta = indexOfIgnoreCase(text, OPEN_TASK_METADATA_TAG, from);
  if (meta === -1) return -1;
  // A lone `<task_metadata>` example in assistant prose is not a notification.
  // If the heading was lost, recover from the "The task exited…" line that
  // still sits before metadata in this chunk (the command output is between).
  const before = text.slice(from, meta);
  const exitedMatch = before.match(/(?:^|\n)(The task exited with the following message:)/i);
  if (exitedMatch && exitedMatch.index !== undefined) {
    const exitedStart =
      before[exitedMatch.index] === "\n" ? exitedMatch.index + 1 : exitedMatch.index;
    return from + exitedStart;
  }
  return -1;
}

function isPartialBackgroundTaskUpdateHeading(lastLine: string): boolean {
  const match = lastLine.match(/^(#{1,6})\s+(.*)$/);
  if (!match) return false;
  const rest = match[2] ?? "";
  if (rest.length < BACKGROUND_TASK_UPDATE_PREFIX_MIN - 2) return false;
  return BACKGROUND_TASK_UPDATE_HEADING.toLowerCase().startsWith(rest.toLowerCase());
}

const NOTIFICATION_PREFIXES: Array<{ value: string; min: number; ignoreCase: boolean }> = [
  { value: OPEN_TASK_TAG, min: 2, ignoreCase: false },
  { value: OPEN_SYSTEM_TAG, min: 2, ignoreCase: false },
  { value: OPEN_RECEIVED_MESSAGE_TAG, min: 2, ignoreCase: false },
  { value: SYSTEM_MESSAGE_PREAMBLE_PREFIX, min: 2, ignoreCase: false },
  { value: OPEN_TASK_METADATA_TAG, min: 2, ignoreCase: true },
  {
    value: BACKGROUND_TASK_UPDATE_PREFIX,
    min: BACKGROUND_TASK_UPDATE_PREFIX_MIN,
    ignoreCase: true,
  },
  { value: `**${BACKGROUND_TASK_COMPLETED_HEADING}`, min: 6, ignoreCase: true },
  { value: BACKGROUND_TASK_COMPLETED_HEADING, min: 18, ignoreCase: true },
  { value: `**${BACKGROUND_TASK_STARTED_HEADING}`, min: 6, ignoreCase: true },
  { value: BACKGROUND_TASK_STARTED_HEADING, min: 18, ignoreCase: true },
  { value: `**${BACKGROUND_TASK_UPDATE_REPORT_HEADING}`, min: 6, ignoreCase: true },
  { value: BACKGROUND_TASK_UPDATE_REPORT_HEADING, min: 18, ignoreCase: true },
];

function matchTrailingNotificationPrefix(
  text: string,
): { start: number; fragment: string } | undefined {
  let best: { start: number; fragment: string } | undefined;
  for (const prefix of NOTIFICATION_PREFIXES) {
    const maxFragment = Math.min(text.length, prefix.value.length - 1);
    for (let len = maxFragment; len >= prefix.min; len--) {
      const fragment = text.slice(text.length - len);
      const matches = prefix.ignoreCase
        ? prefix.value.toLowerCase().startsWith(fragment.toLowerCase())
        : prefix.value.startsWith(fragment);
      if (matches) {
        const start = text.length - len;
        if (!best || start < best.start) best = { start, fragment };
        break;
      }
    }
  }
  const lastNl = text.lastIndexOf("\n");
  const lastLine = lastNl === -1 ? text : text.slice(lastNl + 1);
  if (isPartialBackgroundTaskUpdateHeading(lastLine)) {
    const start = lastNl === -1 ? 0 : lastNl + 1;
    if (!best || start < best.start) best = { start, fragment: lastLine };
  }
  return best;
}

function containsTaskNotificationMarker(text: string): boolean {
  return (
    text.includes("<task") ||
    text.includes("<SYSTEM_MESSAGE") ||
    text.includes("<received") ||
    text.includes("The following is a <SYSTEM_MESSAGE>") ||
    /Background Task Update/i.test(text) ||
    /Background task (?:started|updated?|completed)/i.test(text) ||
    text.includes("<task_metadata") ||
    matchTrailingNotificationPrefix(text) !== undefined
  );
}

function scanTaskNotificationBlocks(text: string): {
  notifications: ParsedTaskNotification[];
  cleanText: string;
  unclosed: string | undefined;
} {
  const notifications: ParsedTaskNotification[] = [];
  if (!containsTaskNotificationMarker(text)) {
    return { notifications, cleanText: text, unclosed: undefined };
  }

  let cleanText = "";
  let cursor = 0;

  while (cursor < text.length) {
    const nextTaskIdx = text.indexOf(OPEN_TASK_TAG, cursor);
    const nextSysIdx = text.indexOf(OPEN_SYSTEM_TAG, cursor);
    const nextReceivedIdx = text.indexOf(OPEN_RECEIVED_MESSAGE_TAG, cursor);
    let preambleStart = -1;

    if (
      nextSysIdx !== -1 &&
      text.slice(cursor, nextSysIdx).endsWith(SYSTEM_MESSAGE_PREAMBLE_LEAD)
    ) {
      preambleStart = nextSysIdx - SYSTEM_MESSAGE_PREAMBLE_LEAD.length;
    }

    const effectiveSysStart = preambleStart !== -1 ? preambleStart : nextSysIdx;
    const nextBgIdx = findBackgroundTaskUpdateStart(text, cursor);
    const nextCompletedIdx = findBackgroundTaskReportStart(text, cursor);

    let chosenType: NotificationBlockKind | undefined;
    let blockStart = -1;
    let openTagEnd = -1;
    let closeTag = "";

    const candidates: Array<{
      kind: NotificationBlockKind;
      start: number;
      openTagEnd: number;
      closeTag: string;
    }> = [];
    if (nextTaskIdx !== -1) {
      candidates.push({
        kind: "task",
        start: nextTaskIdx,
        openTagEnd: nextTaskIdx + OPEN_TASK_TAG.length,
        closeTag: CLOSE_TASK_TAG,
      });
    }
    if (effectiveSysStart !== -1) {
      candidates.push({
        kind: "system",
        start: effectiveSysStart,
        openTagEnd: nextSysIdx + OPEN_SYSTEM_TAG.length,
        closeTag: CLOSE_SYSTEM_TAG,
      });
    }
    if (nextReceivedIdx !== -1) {
      candidates.push({
        kind: "received",
        start: nextReceivedIdx,
        openTagEnd: nextReceivedIdx + OPEN_RECEIVED_MESSAGE_TAG.length,
        closeTag: CLOSE_RECEIVED_MESSAGE_TAG,
      });
    }
    if (nextBgIdx !== -1) {
      candidates.push({
        kind: "backgroundUpdate",
        start: nextBgIdx,
        openTagEnd: nextBgIdx,
        closeTag: CLOSE_TASK_METADATA_TAG,
      });
    }
    if (nextCompletedIdx !== -1) {
      candidates.push({
        kind: "completedReport",
        start: nextCompletedIdx,
        openTagEnd: nextCompletedIdx,
        closeTag: "",
      });
    }
    candidates.sort((a, b) => a.start - b.start);
    const chosen = candidates[0];
    if (chosen) {
      chosenType = chosen.kind;
      blockStart = chosen.start;
      openTagEnd = chosen.openTagEnd;
      closeTag = chosen.closeTag;
    }

    if (!chosenType || blockStart === -1) {
      break;
    }

    if (chosenType === "completedReport") {
      const extracted = extractBackgroundTaskReportBlock(text.slice(blockStart));
      if (!extracted.complete) {
        cleanText += text.slice(cursor, blockStart);
        return { notifications, cleanText, unclosed: text.slice(blockStart) };
      }
      cleanText += text.slice(cursor, blockStart);
      const raw = text.slice(blockStart, blockStart + extracted.end);
      if (extracted.parsed.taskId) {
        notifications.push(toParsedTaskNotification(raw, extracted.parsed));
      } else {
        cleanText += raw;
      }
      cursor = blockStart + extracted.end;
      continue;
    }

    const closeIdx =
      chosenType === "backgroundUpdate"
        ? indexOfIgnoreCase(text, closeTag, Math.max(openTagEnd, blockStart))
        : text.indexOf(closeTag, openTagEnd);
    if (closeIdx === -1) {
      cleanText += text.slice(cursor, blockStart);
      return { notifications, cleanText, unclosed: text.slice(blockStart) };
    }

    cleanText += text.slice(cursor, blockStart);
    const raw = text.slice(blockStart, closeIdx + closeTag.length);
    if (chosenType === "backgroundUpdate") {
      const parsed = parseBackgroundTaskUpdateBlock(raw);
      if (parsed.taskId) {
        notifications.push(toParsedTaskNotification(raw, parsed));
      } else {
        cleanText += raw;
      }
    } else if (chosenType === "received") {
      const body = text.slice(openTagEnd, closeIdx);
      const parsed = parseTaskNotificationBody(body);
      if (looksLikeClassicTaskReport(body) && parsed.taskId) {
        notifications.push(toParsedTaskNotification(raw, parsed));
      } else {
        cleanText += raw;
      }
    } else {
      const body = text.slice(openTagEnd, closeIdx);
      const parsed = parseTaskNotificationBody(body);
      if (parsed.taskId) {
        notifications.push(toParsedTaskNotification(raw, parsed));
      }
    }
    cursor = closeIdx + closeTag.length;
  }

  cleanText += text.slice(cursor);
  return { notifications, cleanText, unclosed: undefined };
}

/**
 * Split a streamed agent-text chunk into assistant text plus completed task
 * notifications. Text from an unterminated notification (or a trailing partial
 * opening tag split across chunks) is buffered on `state` under `parentToolCallId`
 * so the next chunk resumes seamlessly; the buffer is left untouched when the
 * chunk is unrelated. Emits nothing on its own — the caller maps returned
 * notifications to runtime events.
 */
export function handleTaskNotificationText(
  text: string,
  state: AcpMapperState,
  parentToolCallId: string | undefined,
  suppressOutput = false,
): { notifications: ParsedTaskNotification[]; text: string } {
  if (store(state).buffer === undefined && !containsTaskNotificationMarker(text)) {
    return { notifications: [], text };
  }

  const buffered = store(state).buffer;
  const combined = buffered ? buffered.text + text : text;
  const scanned = scanTaskNotificationBlocks(combined);
  const notifications = scanned.notifications;

  if (scanned.unclosed) {
    store(state).buffer = {
      parentToolCallId,
      text: scanned.unclosed,
      ...(suppressOutput || buffered?.suppressOutput ? { suppressOutput: true } : {}),
    };
    return { notifications, text: scanned.cleanText };
  }

  const clean = scanned.cleanText;
  delete store(state).buffer;

  const trailing = matchTrailingNotificationPrefix(clean);
  if (trailing) {
    store(state).buffer = {
      parentToolCallId,
      text: trailing.fragment,
      ...(suppressOutput || buffered?.suppressOutput ? { suppressOutput: true } : {}),
    };
    return { notifications, text: clean.slice(0, trailing.start) };
  }

  return { notifications, text: clean };
}

/**
 * Try extracting an Antigravity background task id from tool output / result.
 * e.g. "Tool is running as a background task with task id: 1bc6d974.../task-304"
 */
export function extractBackgroundTaskId(output: unknown): string | undefined {
  if (typeof output === "string") {
    const match = output.match(/task id(?:\s*:\s*|\s+is\s+|\s+)["']?([^"'\s\r\n]+)["']?/i);
    return match?.[1];
  }
  if (output && typeof output === "object") {
    const obj = output as Record<string, unknown>;
    if (typeof obj.taskId === "string") return obj.taskId;
    if (typeof obj.task_id === "string") return obj.task_id;
    for (const text of collectBackgroundTextSources(output)) {
      const extracted = extractBackgroundTaskId(text);
      if (extracted) return extracted;
    }
    const str = JSON.stringify(output);
    const match = str.match(/task id[:"\s]+([a-zA-Z0-9_./-]+)/i);
    return match?.[1];
  }
  return undefined;
}

function extractSignaledBackgroundTaskId(source: unknown): string | undefined {
  const rec = asRecord(source);
  if (rec) {
    const direct = readNonEmptyString(rec, "taskId") ?? readNonEmptyString(rec, "task_id");
    if (direct) return direct;
  }
  const texts = collectBackgroundTextSources(source);
  if (!texts.some((text) => BACKGROUND_TASK_SIGNAL_RE.test(text))) return undefined;
  for (const text of texts) {
    const extracted = extractBackgroundTaskId(text);
    if (extracted) return extracted;
  }
  return undefined;
}

function findSignaledTaskIdInOutputs(
  payload: Record<string, unknown>,
  toolCall: Pick<AcpExtensionToolCallSource, "rawOutput" | "content">,
): string | undefined {
  for (const source of [payload.result, toolCall.rawOutput, toolCall.content] as const) {
    const taskId = extractSignaledBackgroundTaskId(source);
    if (taskId) return taskId;
  }
  return undefined;
}

/**
 * Register a command-execution or scheduled monitor item for Background tasks
 * dock tracking and `<task_notification>` correlation.
 *
 * Explicit background signals (text receipt, Flash summary, `IsDaemon`, and
 * `schedule` monitors) enter the dock immediately; generic `WaitMsBeforeAsync`
 * commands are buffered until the model resumes or the turn yields.
 */
export function trackBackgroundCommandFromToolCall(
  state: AcpMapperState,
  itemType: CanonicalItemType,
  itemId: string,
  payload: Record<string, unknown>,
  toolCall: AcpExtensionToolCallSource,
): void {
  if (payload.isSubAgent === true || isSubAgentActivity(toolCall as { _meta?: unknown })) return;
  const s = store(state);
  const effectiveRawInput = toolCall.rawInput !== undefined ? toolCall.rawInput : payload.args;
  const outputTaskIdSource = {
    locations: toolCall.locations,
    rawOutput: toolCall.rawOutput,
    content: toolCall.content,
  };

  const schedule =
    itemType === "tool_call" || itemType === "command_execution"
      ? readAntigravityScheduleLaunch(payload, effectiveRawInput)
      : undefined;
  if (schedule) {
    const explicitTaskId =
      findSignaledTaskIdInOutputs(payload, toolCall) ??
      extractFlashBackgroundTaskId(outputTaskIdSource);
    const updated = upsertTrackedBackgroundTask(
      s,
      toolCall.toolCallId,
      explicitTaskId,
      (existing) => ({
        toolCallId: toolCall.toolCallId,
        itemId,
        kind: "other",
        category: "monitor",
        description: schedule.description,
        startedAt: existing?.startedAt ?? Date.now(),
        payload,
      }),
    );
    if (updated) {
      const liveItem = state.toolCallItems.get(toolCall.toolCallId);
      if (liveItem) liveItem.detached = true;
    }
    return;
  }

  if (itemType !== "command_execution") return;
  const launch = classifyAntigravityCommandLaunch(effectiveRawInput);
  if (launch.kind === "wait") return;

  let explicitTaskId = findSignaledTaskIdInOutputs(payload, toolCall);
  const isImmediateLaunch = launch.kind === "flash" || launch.kind === "daemon";
  if (!explicitTaskId && isImmediateLaunch) {
    explicitTaskId = extractFlashBackgroundTaskId(outputTaskIdSource);
  }

  const command = resolveCommand(payload, effectiveRawInput);
  const summary = launch.fields.summary.trim();

  if (explicitTaskId || isImmediateLaunch) {
    s.pendingAsyncCommands.delete(toolCall.toolCallId);
    const updated = upsertTrackedBackgroundTask(
      s,
      toolCall.toolCallId,
      explicitTaskId,
      (existing) => {
        const resolvedCommand = command || existing?.command || "";
        // Preserve exact command string as description for receipt/Flash rows so
        // existing UI & correlation tests remain unchanged; daemons prefer toolSummary.
        const description =
          launch.kind === "daemon"
            ? summary || existing?.description || resolvedCommand || ""
            : launch.kind === "async"
              ? existing?.description || resolvedCommand || summary
              : resolvedCommand || existing?.description || summary;
        return {
          toolCallId: toolCall.toolCallId,
          itemId,
          kind: "command",
          category: "command",
          description,
          ...(resolvedCommand ? { command: resolvedCommand } : {}),
          startedAt: existing?.startedAt ?? Date.now(),
          payload,
        };
      },
    );
    if (updated && isImmediateLaunch) {
      const liveItem = state.toolCallItems.get(toolCall.toolCallId);
      if (liveItem) liveItem.detached = true;
    }
    return;
  }

  if (launch.kind === "async") {
    const existingPending = s.pendingAsyncCommands.get(toolCall.toolCallId);
    const existingLive = findTrackedTaskByToolCallId(s, toolCall.toolCallId)?.entry;
    const resolvedCommand = command || existingPending?.command || existingLive?.command || "";
    const description =
      summary || existingPending?.description || existingLive?.description || resolvedCommand;
    if (existingLive) {
      existingLive.description = description;
      if (resolvedCommand) existingLive.command = resolvedCommand;
      existingLive.payload = payload;
      return;
    }
    s.pendingAsyncCommands.set(toolCall.toolCallId, {
      toolCallId: toolCall.toolCallId,
      itemId,
      command: resolvedCommand,
      description,
      startedAt: existingPending?.startedAt ?? Date.now(),
      payload,
    });
  }
}

function drainBackgroundCommandIfTracked(
  state: AcpMapperState,
  toolCallId: string,
): RuntimeEvent[] {
  const tasks = store(state).backgroundTasks;
  let removed = false;
  for (const [taskId, tracked] of [...tasks.entries()]) {
    if (tracked.toolCallId !== toolCallId) continue;
    tasks.delete(taskId);
    removed = true;
  }
  if (!removed) return [];
  return backgroundTasksChangedEvents(state);
}

function reportedBackgroundTasks(state: AcpMapperState): BackgroundTask[] {
  return [...store(state).backgroundTasks.entries()].map(([taskId, tracked]) => {
    const command = tracked.command ? boundBackgroundCommand(tracked.command) : undefined;
    return {
      taskId,
      kind: tracked.kind,
      category: tracked.category,
      description: tracked.description,
      ...(command ? { command } : {}),
      startedAt: tracked.startedAt,
    };
  });
}

function backgroundTasksKey(tasks: readonly BackgroundTask[]): string {
  return tasks
    .map(
      (task) =>
        `${task.taskId}\u0000${task.kind}\u0000${task.category ?? ""}\u0000${task.description}\u0000${task.command ?? ""}`,
    )
    .join("\n");
}

function backgroundTasksChangedEvents(state: AcpMapperState): RuntimeEvent[] {
  const tasks = reportedBackgroundTasks(state);
  const key = backgroundTasksKey(tasks);
  if ((store(state).lastReportedBackgroundTasksKey ?? "") === key) return [];
  store(state).lastReportedBackgroundTasksKey = key;
  return [{ type: "background_tasks.changed", threadId: state.threadId, tasks }];
}

function resolveCommand(payload: Record<string, unknown>, rawInput: unknown): string {
  const fromPayload = readNonEmptyString(payload, "command");
  if (fromPayload) return fromPayload;
  const rec = asRecord(rawInput);
  if (!rec) return "";
  return readNonEmptyString(rec, "CommandLine") ?? readNonEmptyString(rec, "command") ?? "";
}

/**
 * Keep a command row open when ACP reports it "completed" only because the
 * harness backgrounded it. Finish reports own the real close.
 */
export function transformAntigravityBackgroundToolCall(
  notification: SessionNotification,
): SessionNotification {
  const update = notification.update as Record<string, unknown>;
  if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
    return notification;
  }
  if (update.status !== "completed" && update.status !== "failed") return notification;
  if (hasFlashNativeCommandOutput(update.rawOutput)) return notification;
  const backgrounded = [update.rawOutput, update.content].some(
    (source) => extractSignaledBackgroundTaskId(source) !== undefined,
  );
  const flashLaunch = update.status === "completed" && isFlashBackgroundLaunch(update.rawInput);
  if (!backgrounded && !flashLaunch) return notification;
  return {
    ...notification,
    update: { ...update, status: "in_progress" } as SessionNotification["update"],
  };
}

function mergeCommandOutput(previous: unknown, next: string): string {
  const prev = typeof previous === "string" ? previous : "";
  if (!next) return prev;
  if (!prev) return next;
  if (next.startsWith(prev)) return next;
  if (prev.endsWith(next)) return prev;
  return `${prev}${prev.endsWith("\n") ? "" : "\n"}${next}`;
}

function commandLabel(notification: ParsedTaskNotification, fallback = ""): string {
  return notification.command || fallback;
}

/**
 * Emit canonical runtime events for a task notification.
 * Start/progress keep the command row running and the Background tasks dock
 * populated; finish seals the row and drains the dock entry.
 */
export function emitTaskNotificationEvents(
  notification: ParsedTaskNotification,
  state: AcpMapperState,
): RuntimeEvent[] {
  if (notification.phase === "start" || notification.phase === "progress") {
    return emitLiveTaskNotificationEvents(notification, state);
  }
  return emitFinishedTaskNotificationEvents(notification, state);
}

function emitLiveTaskNotificationEvents(
  notification: ParsedTaskNotification,
  state: AcpMapperState,
): RuntimeEvent[] {
  const events: RuntimeEvent[] = [];
  const threadId = state.threadId;
  const tracked = store(state).backgroundTasks.get(notification.taskId);
  if (tracked) {
    const live = state.toolCallItems.get(tracked.toolCallId);
    const command = tracked.command || commandLabel(notification);
    const result = mergeCommandOutput(
      live?.payload.result ?? tracked.payload.result,
      notification.output,
    );
    const updatedPayload: Record<string, unknown> = {
      ...(live ? live.payload : tracked.payload),
      command,
      result,
      status: "running",
    };
    if (live) live.payload = updatedPayload;
    if (command) {
      tracked.command = command;
      if (!tracked.description) tracked.description = command;
    }
    tracked.payload = updatedPayload;
    if (notification.output) {
      events.push({
        type: "content.delta",
        threadId,
        itemId: tracked.itemId,
        stream: "command_output",
        delta: notification.output,
      });
    }
    events.push({
      type: "item.updated",
      threadId,
      itemId: tracked.itemId,
      payload: updatedPayload,
    });
    events.push(...backgroundTasksChangedEvents(state));
    return events;
  }

  events.push(...closeAllOpenContentItems(state));
  const itemId = newItemId("tool");
  const command = commandLabel(
    notification,
    msg("acp.taskNotification.task", { id: notification.taskId }),
  );
  const payload: Record<string, unknown> = {
    name: command,
    command,
    result: notification.output,
    status: "running",
  };
  store(state).backgroundTasks.set(notification.taskId, {
    toolCallId: `bg:${notification.taskId}`,
    itemId,
    kind: "command",
    category: "command",
    description: command,
    ...(command ? { command } : {}),
    startedAt: Date.now(),
    payload,
  });
  events.push({
    type: "item.started",
    threadId,
    itemId,
    itemType: "command_execution",
    payload,
  });
  if (notification.output) {
    events.push({
      type: "content.delta",
      threadId,
      itemId,
      stream: "command_output",
      delta: notification.output,
    });
  }
  events.push(...backgroundTasksChangedEvents(state));
  return events;
}

function emitFinishedTaskNotificationEvents(
  notification: ParsedTaskNotification,
  state: AcpMapperState,
): RuntimeEvent[] {
  const events: RuntimeEvent[] = [];
  const threadId = state.threadId;
  const status = notification.exitCode === 0 ? "success" : "error";

  const tracked = store(state).backgroundTasks.get(notification.taskId);
  if (tracked) {
    store(state).backgroundTasks.delete(notification.taskId);
    // Seal the live tool-call entry so no later turn-boundary close can
    // re-complete the row with the stale pre-notification payload.
    const live = state.toolCallItems.get(tracked.toolCallId);
    if (live) {
      live.payload = {
        ...live.payload,
        command: tracked.command ?? "",
        result: notification.output,
        exitCode: notification.exitCode,
        status,
      };
      state.toolCallItems.delete(tracked.toolCallId);
    }
    const updatedPayload: Record<string, unknown> = {
      ...(live ? live.payload : tracked.payload),
      command: tracked.command || notification.command || "",
      result: notification.output,
      exitCode: notification.exitCode,
      status,
      ...(notification.durationMs !== undefined ? { durationMs: notification.durationMs } : {}),
    };
    if (notification.output) {
      events.push({
        type: "content.delta",
        threadId,
        itemId: tracked.itemId,
        stream: "command_output",
        delta: notification.output,
      });
    }
    events.push({
      type: "item.updated",
      threadId,
      itemId: tracked.itemId,
      payload: updatedPayload,
    });
    events.push({
      type: "item.completed",
      threadId,
      itemId: tracked.itemId,
      payload: updatedPayload,
    });
    events.push(...backgroundTasksChangedEvents(state));
    return events;
  }

  // Fallback: emit a standalone command_execution item
  events.push(...closeAllOpenContentItems(state));
  const itemId = newItemId("tool");
  const fallbackCommand =
    notification.command ?? msg("acp.taskNotification.task", { id: notification.taskId });
  const payload: Record<string, unknown> = {
    name: fallbackCommand,
    command: fallbackCommand,
    result: notification.output,
    exitCode: notification.exitCode,
    status,
    ...(notification.durationMs !== undefined ? { durationMs: notification.durationMs } : {}),
  };
  events.push({
    type: "item.started",
    threadId,
    itemId,
    itemType: "command_execution",
    payload,
  });
  if (notification.output) {
    events.push({
      type: "content.delta",
      threadId,
      itemId,
      stream: "command_output",
      delta: notification.output,
    });
  }
  events.push({
    type: "item.completed",
    threadId,
    itemId,
    payload,
  });
  return events;
}

/**
 * Flush any buffered partial task notification at a turn boundary. A buffer
 * that still holds an unterminated notification is completed leniently when
 * its body has the notification shape; anything else streams as plain text
 * under the buffer's original parent, apart from standalone opener fragments.
 */
export function flushTaskNotificationBuffer(state: AcpMapperState): RuntimeEvent[] {
  const buffer = store(state).buffer;
  if (!buffer) return [];
  delete store(state).buffer;

  const events: RuntimeEvent[] = [];
  let text = buffer.text;
  const isTaskOpen = text.startsWith(OPEN_TASK_TAG);
  const isReceivedOpen = text.startsWith(OPEN_RECEIVED_MESSAGE_TAG);
  const sysOpenIdx = text.indexOf(OPEN_SYSTEM_TAG);
  const isSysOpen =
    sysOpenIdx !== -1 &&
    (text.startsWith(OPEN_SYSTEM_TAG) || text.startsWith("The following is a <SYSTEM_MESSAGE>"));
  const bgHeading = findBackgroundTaskUpdateHeading(text, 0);
  const isBgOpen =
    bgHeading === 0 ||
    indexOfIgnoreCase(text.trimStart(), OPEN_TASK_METADATA_TAG, 0) === 0 ||
    /^The task exited with the following message:/i.test(text.trimStart());
  const completedStart = findBackgroundTaskReportStart(text, 0);
  const isCompletedOpen =
    completedStart === 0 || (completedStart !== -1 && text.slice(0, completedStart).trim() === "");

  if (isReceivedOpen) {
    const body = text.slice(OPEN_RECEIVED_MESSAGE_TAG.length);
    if (looksLikeClassicTaskReport(body)) {
      const parsed = parseTaskNotificationBody(body);
      if (parsed.taskId) {
        events.push(...emitTaskNotificationEvents(toParsedTaskNotification(text, parsed), state));
        text = "";
      }
    }
  } else if (isTaskOpen || isSysOpen) {
    const openTagLen = isTaskOpen ? OPEN_TASK_TAG.length : sysOpenIdx + OPEN_SYSTEM_TAG.length;
    const body = text.slice(openTagLen);
    if (TRUNCATED_BODY_SHAPE_RE.test(body)) {
      const parsed = parseTaskNotificationBody(body);
      if (parsed.taskId) {
        events.push(...emitTaskNotificationEvents(toParsedTaskNotification(text, parsed), state));
        text = "";
      } else {
        text = "";
      }
    } else {
      text = isTaskOpen ? body : "";
    }
  } else if (isCompletedOpen) {
    const raw = text.slice(completedStart);
    const extracted = extractBackgroundTaskReportBlock(raw);
    if (extracted.parsed.taskId) {
      const reportRaw = extracted.complete ? raw.slice(0, extracted.end) : raw;
      events.push(
        ...emitTaskNotificationEvents(toParsedTaskNotification(reportRaw, extracted.parsed), state),
      );
      text = extracted.complete
        ? text.slice(0, completedStart) + raw.slice(extracted.end)
        : text.slice(0, completedStart);
    }
  } else if (isBgOpen) {
    const parsed = parseBackgroundTaskUpdateBlock(text);
    if (
      parsed.taskId &&
      (indexOfIgnoreCase(text, CLOSE_TASK_METADATA_TAG, 0) !== -1 ||
        TRUNCATED_BACKGROUND_UPDATE_SHAPE_RE.test(text))
    ) {
      events.push(...emitTaskNotificationEvents(toParsedTaskNotification(text, parsed), state));
      text = "";
    }
  } else {
    const extracted = extractTaskNotifications(text);
    for (const notif of extracted.notifications) {
      events.push(...emitTaskNotificationEvents(notif, state));
    }
    text = extracted.cleanText;
  }

  if (text.trim().length === 0 || buffer.suppressOutput) return events;
  const trailingOpener = matchTrailingNotificationPrefix(text);
  const isProtocolOpener =
    text.startsWith("<") ||
    isPartialBackgroundTaskUpdateHeading(text) ||
    /^\*{0,2}Background task (?:started|updated?|completed)/i.test(text);
  const isDistinctPreamble =
    text.startsWith("The following is a ") && SYSTEM_MESSAGE_PREAMBLE_PREFIX.startsWith(text);
  if (trailingOpener?.start === 0 && (isProtocolOpener || isDistinctPreamble)) {
    return events;
  }
  const parentToolCallId = buffer.parentToolCallId;
  const contentState = getContentItemState(state, parentToolCallId);
  if (!contentState.openAssistantItemId) {
    contentState.openAssistantItemId = newItemId("asst");
    events.push({
      type: "item.started",
      threadId: state.threadId,
      itemId: contentState.openAssistantItemId,
      itemType: "assistant_message",
    });
  }
  events.push({
    type: "content.delta",
    threadId: state.threadId,
    itemId: contentState.openAssistantItemId,
    stream: "assistant_text",
    delta: text,
  });
  return events;
}

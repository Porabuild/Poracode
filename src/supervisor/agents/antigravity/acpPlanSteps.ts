import type { SessionNotification } from "@agentclientprotocol/sdk/unstable";
import { isAntigravityUpdateStepsTitle } from "./acpSubagents";
import { asRecord, readNonEmptyString } from "./acpSubagentTranscripts";

type AcpTodoStatus = "pending" | "in_progress" | "completed";

interface UpdateStepsToolUpdate {
  sessionUpdate?: string;
  toolCallId?: string;
  status?: string | null;
  name?: string | null;
  title?: string | null;
  rawInput?: unknown;
}

const MAX_TRACKED_UPDATE_STEPS_IDS = 256;

function isUpdateStepsToolCall(update: UpdateStepsToolUpdate): boolean {
  const name = typeof update.name === "string" ? update.name.trim().toLowerCase() : "";
  if (name === "update_steps") return true;
  return isAntigravityUpdateStepsTitle(update.title);
}

function isTerminalToolStatus(status: unknown): boolean {
  if (typeof status !== "string") return false;
  const normalized = status.trim().toLowerCase();
  return normalized === "completed" || normalized === "failed";
}

function mapStepStatus(raw: unknown): AcpTodoStatus {
  if (typeof raw !== "string") return "pending";
  switch (raw.trim().toLowerCase()) {
    case "done":
    case "completed":
    case "skipped":
      return "completed";
    case "in_progress":
    case "in-progress":
    case "inprogress":
      return "in_progress";
    default:
      return "pending";
  }
}

function readStepsArray(rawSteps: unknown): unknown[] | undefined {
  if (Array.isArray(rawSteps)) return rawSteps;
  if (typeof rawSteps !== "string") return undefined;
  const trimmed = rawSteps.trim();
  if (!trimmed.startsWith("[")) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function extractSteps(payload: unknown): Array<{ content: string; status: AcpTodoStatus }> {
  const record = asRecord(payload);
  const rawSteps = record ? readStepsArray(record.steps) : undefined;
  if (!rawSteps) return [];
  const entries: Array<{ content: string; status: AcpTodoStatus }> = [];
  for (const rawStep of rawSteps) {
    const step = asRecord(rawStep);
    if (!step) continue;
    const content =
      readNonEmptyString(step, "title") ??
      readNonEmptyString(step, "content") ??
      readNonEmptyString(step, "step");
    if (!content) continue;
    entries.push({
      content,
      status: mapStepStatus(step.status),
    });
  }
  return entries;
}

/**
 * Create a per-session transformer that normalizes `agy acp`'s `update_steps`
 * tool notifications into canonical `todo_write` updates so the shared ACP
 * mapper suppresses the raw tool row and updates the live plan checklist even
 * when follow-up `tool_call_update` frames omit `name` and `title`.
 */
export function createAntigravityPlanToolCallTransform(): (
  notification: SessionNotification,
) => SessionNotification {
  const activeToolCallKeys = new Set<string>();

  return (notification: SessionNotification): SessionNotification => {
    const update = notification.update as UpdateStepsToolUpdate | undefined;
    if (
      !update ||
      (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update")
    ) {
      return notification;
    }

    const toolCallId =
      typeof update.toolCallId === "string" && update.toolCallId.length > 0
        ? update.toolCallId
        : undefined;
    const trackingKey = toolCallId ? `${notification.sessionId}\0${toolCallId}` : undefined;
    const matchesByMetadata = isUpdateStepsToolCall(update);
    const matchesByTracking = trackingKey !== undefined && activeToolCallKeys.has(trackingKey);

    if (!matchesByMetadata && !matchesByTracking) {
      return notification;
    }

    if (trackingKey) {
      if (isTerminalToolStatus(update.status)) {
        activeToolCallKeys.delete(trackingKey);
      } else {
        if (
          !activeToolCallKeys.has(trackingKey) &&
          activeToolCallKeys.size >= MAX_TRACKED_UPDATE_STEPS_IDS
        ) {
          const oldestKey = activeToolCallKeys.values().next().value;
          if (oldestKey !== undefined) {
            activeToolCallKeys.delete(oldestKey);
          }
        }
        activeToolCallKeys.add(trackingKey);
      }
    }

    const todos = extractSteps(update.rawInput);
    return {
      ...notification,
      update: {
        ...notification.update,
        name: "todo_write",
        title: "todo_write",
        rawInput: { todos },
      } as SessionNotification["update"],
    };
  };
}

/**
 * Translate built-in `agy acp` `update_steps` tool calls into canonical
 * `todo_write` updates for single-notification callers and unit tests.
 */
export const transformAntigravityPlanToolCall = createAntigravityPlanToolCallTransform();

/**
 * Antigravity `/goal` support for built-in `agy acp`.
 *
 * Antigravity accepts `/goal <objective>` as a regular prompt and instructs the
 * agent via its stop hook to emit `<!-- GOAL_COMPLETE -->` or
 * `<!-- GOAL_CANCELLED -->` when the goal finishes or aborts. This module
 * translates `/goal ...` prompts and streamed markers into canonical Poracode
 * `goal` items while stripping the hidden marker comments from assistant text.
 */

import type { GoalItemPayload, RuntimeEvent, ThreadTitleCommand } from "@/shared/contracts";
import { startGoalItemEvents, updateGoalItemEvents } from "../goalRuntime";
import {
  closeOpenContentItems,
  getContentItemState,
  newItemId,
  type AcpMapperState,
} from "../acp/canonicalMapping/state";
import {
  getExtensionStore,
  type AcpAgentTextInput,
  type AcpAgentTextResult,
  type AcpTextStreamExtension,
} from "../acp/canonicalMapping/textStreamExtension";
import { isSubAgentActivity } from "./acpReadCompletion";

const EXTENSION_ID = "antigravity.goalMarkers";
const GOAL_COMPLETE_MARKER = "<!-- GOAL_COMPLETE -->";
const GOAL_CANCELLED_MARKER = "<!-- GOAL_CANCELLED -->";
const GOAL_MARKERS = [GOAL_COMPLETE_MARKER, GOAL_CANCELLED_MARKER] as const;
const MAX_GOAL_MARKER_LEN = Math.max(...GOAL_MARKERS.map((marker) => marker.length));
const FLUSH_BEFORE_UPDATE_TYPES = new Set([
  "agent_thought_chunk",
  "tool_call",
  "plan",
  "plan_update",
  "user_message_chunk",
]);

/** `/goal <objective>` titles a thread from the objective; control verbs stay out of titles. */
export const ANTIGRAVITY_GOAL_THREAD_TITLE_COMMAND = {
  command: "goal",
  controlArguments: ["cancel", "clear", "stop", "status"],
} as const satisfies ThreadTitleCommand;

interface AntigravityGoalStore {
  goalItemId?: string;
  objective?: string;
  status?: NonNullable<GoalItemPayload["status"]>;
  /** Trailing fragment outside code spans that could start a split goal marker. */
  pendingTail: string;
  inFence: "" | "```" | "~~~";
  inInlineCode: boolean;
  atLineStart: boolean;
  prevNewline: boolean;
}

function goalStore(state: AcpMapperState): AntigravityGoalStore {
  return getExtensionStore<AntigravityGoalStore>(state, EXTENSION_ID, () => ({
    pendingTail: "",
    inFence: "",
    inInlineCode: false,
    atLineStart: true,
    prevNewline: false,
  }));
}

function clearGoalState(store: AntigravityGoalStore): void {
  delete store.goalItemId;
  delete store.objective;
  delete store.status;
}

function resetStreamParser(store: AntigravityGoalStore): void {
  store.pendingTail = "";
  store.inFence = "";
  store.inInlineCode = false;
  store.atLineStart = true;
  store.prevNewline = false;
}

function countLeadingIndentSpaces(text: string, index: number): number {
  let indent = 0;
  while (indent < 3 && text[index + indent] === " ") {
    indent += 1;
  }
  return indent;
}

function countRun(text: string, index: number, ch: string): number {
  let len = 0;
  while (text[index + len] === ch) {
    len += 1;
  }
  return len;
}

/**
 * Map an Antigravity `/goal ...` user prompt into canonical Poracode goal
 * events. Supports `/goal <objective>` as well as `/goal cancel`, `/goal stop`,
 * `/goal status`, and `/goal clear`.
 */
export function mapAntigravityGoalSlashCommand(
  prompt: string,
  state: AcpMapperState,
): RuntimeEvent[] {
  const match = /^\/goal(?:\s+([\s\S]*))?$/iu.exec(prompt.trim());
  if (!match) return [];
  const args = match[1]?.trim() ?? "";
  if (!args) return [];

  const store = goalStore(state);
  const lower = args.toLowerCase();
  if (lower === "clear") {
    const itemId = store.goalItemId ?? newItemId("goal");
    const hadGoal = Boolean(store.goalItemId);
    const payload: GoalItemPayload = { action: "cleared", availableActions: [] };
    clearGoalState(store);
    return hadGoal
      ? updateGoalItemEvents(state.threadId, itemId, payload)
      : startGoalItemEvents(state.threadId, itemId, payload);
  }

  if (lower === "cancel" || lower === "stop") {
    return emitGoalTerminalStatus(state, "cancelled");
  }

  if (lower === "status") {
    if (!store.goalItemId || !store.objective) return [];
    return updateGoalItemEvents(state.threadId, store.goalItemId, {
      action: "viewed",
      objective: store.objective,
      status: store.status ?? "active",
      availableActions: [],
    });
  }

  const itemId = newItemId("goal");
  store.goalItemId = itemId;
  store.objective = args;
  store.status = "active";
  return startGoalItemEvents(state.threadId, itemId, {
    action: "set",
    objective: args,
    status: "active",
    availableActions: [],
  });
}

function emitGoalTerminalStatus(
  state: AcpMapperState,
  status: "complete" | "cancelled",
): RuntimeEvent[] {
  const store = goalStore(state);
  const itemId = store.goalItemId;
  if (!itemId) return [];
  const payload: GoalItemPayload = {
    action: "updated",
    status,
    ...(store.objective ? { objective: store.objective } : {}),
    availableActions: [],
  };
  clearGoalState(store);
  return updateGoalItemEvents(state.threadId, itemId, payload);
}

function flushPendingTail(state: AcpMapperState, store: AntigravityGoalStore): RuntimeEvent[] {
  if (!store.pendingTail) return [];
  const delta = store.pendingTail;
  store.pendingTail = "";
  const events: RuntimeEvent[] = [];
  const contentState = getContentItemState(state, undefined);
  if (!contentState.openAssistantItemId) {
    events.push(...closeOpenContentItems(state));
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
    delta,
  });
  return events;
}

/**
 * Strip Antigravity's `<!-- GOAL_COMPLETE -->` / `<!-- GOAL_CANCELLED -->`
 * markers from root streamed assistant text outside code spans/fences and
 * advance the canonical goal item to its terminal status.
 */
export function createAntigravityGoalExtension(): AcpTextStreamExtension {
  return {
    id: EXTENSION_ID,
    handleAgentText(input: AcpAgentTextInput): AcpAgentTextResult {
      if (input.parentToolCallId !== undefined) {
        return { events: [], text: input.text };
      }
      const store = goalStore(input.state);
      if (input.suppressOutput) {
        resetStreamParser(store);
        return { events: [], text: "" };
      }

      const combined = store.pendingTail + input.text;
      store.pendingTail = "";

      const events: RuntimeEvent[] = [];
      const out: string[] = [];
      let i = 0;

      while (i < combined.length) {
        const ch = combined[i]!;

        if (ch === "\r") {
          out.push(ch);
          i += 1;
          continue;
        }
        if (ch === "\n") {
          if (!store.inFence && store.inInlineCode && store.prevNewline) {
            store.inInlineCode = false;
          }
          store.atLineStart = true;
          store.prevNewline = true;
          out.push(ch);
          i += 1;
          continue;
        }

        if (store.atLineStart) {
          const indent = countLeadingIndentSpaces(combined, i);
          const pos = i + indent;
          const fenceStart = combined[pos];
          if (store.inFence) {
            const fenceChar = store.inFence[0]!;
            if (fenceStart === fenceChar && combined.startsWith(store.inFence, pos)) {
              const runLen = countRun(combined, pos, fenceChar);
              const lineEnd = combined.indexOf("\n", pos + runLen);
              const restOfLine =
                lineEnd === -1
                  ? combined.slice(pos + runLen)
                  : combined.slice(pos + runLen, lineEnd);
              if (/^[ \t\r]*$/.test(restOfLine)) {
                store.inFence = "";
                out.push(combined.slice(i, pos + runLen));
                i = pos + runLen;
                store.atLineStart = false;
                store.prevNewline = false;
                continue;
              }
            }
          } else if (!store.inInlineCode && (fenceStart === "`" || fenceStart === "~")) {
            const runLen = countRun(combined, pos, fenceStart);
            if (runLen >= 3) {
              const lineEnd = combined.indexOf("\n", pos + runLen);
              const restOfLine =
                lineEnd === -1
                  ? combined.slice(pos + runLen)
                  : combined.slice(pos + runLen, lineEnd);
              if (fenceStart === "~" || !restOfLine.includes("`")) {
                store.inFence = fenceStart === "`" ? "```" : "~~~";
                out.push(combined.slice(i, pos + runLen));
                i = pos + runLen;
                store.atLineStart = false;
                store.prevNewline = false;
                continue;
              }
            }
          }
        }

        if (!store.inFence) {
          if (ch === "`") {
            const runLen = countRun(combined, i, "`");
            store.inInlineCode = !store.inInlineCode;
            out.push(combined.slice(i, i + runLen));
            i += runLen;
            store.atLineStart = false;
            store.prevNewline = false;
            continue;
          }

          if (!store.inInlineCode && ch === "<") {
            if (combined.startsWith(GOAL_COMPLETE_MARKER, i)) {
              events.push(...emitGoalTerminalStatus(input.state, "complete"));
              i += GOAL_COMPLETE_MARKER.length;
              store.prevNewline = false;
              continue;
            }
            if (combined.startsWith(GOAL_CANCELLED_MARKER, i)) {
              events.push(...emitGoalTerminalStatus(input.state, "cancelled"));
              i += GOAL_CANCELLED_MARKER.length;
              store.prevNewline = false;
              continue;
            }
            const remaining = combined.slice(i);
            if (
              remaining.length < MAX_GOAL_MARKER_LEN &&
              GOAL_MARKERS.some((marker) => marker.startsWith(remaining))
            ) {
              store.pendingTail = remaining;
              break;
            }
          }
        }

        out.push(ch);
        i += 1;
        store.atLineStart = false;
        store.prevNewline = false;
      }

      return { events, text: out.join("") };
    },
    observeSessionUpdate({ state, update }): RuntimeEvent[] {
      const store = goalStore(state);
      if (!store.pendingTail || isSubAgentActivity(update)) return [];
      return FLUSH_BEFORE_UPDATE_TYPES.has(update.sessionUpdate)
        ? flushPendingTail(state, store)
        : [];
    },
    flushTurnBoundary(state: AcpMapperState): RuntimeEvent[] {
      return flushPendingTail(state, goalStore(state));
    },
    resetForTurnEnd(state: AcpMapperState): void {
      resetStreamParser(goalStore(state));
    },
  };
}

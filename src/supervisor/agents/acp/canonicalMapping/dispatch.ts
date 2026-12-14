/**
 * Dispatch an ACP `SessionNotification` to zero-or-more canonical events.
 */

import type {
  ContentBlock,
  SessionNotification,
  SessionUpdate,
} from "@agentclientprotocol/sdk/unstable";
import type { CanonicalContentBlock, RuntimeEvent } from "@/shared/contracts";
import { isChatVideoSource } from "@/shared/chatVideo";
import {
  createContextUsageEvent,
  readNonNegativeInteger,
  usageFromTokenCounts,
} from "../../contextUsage";
import { parseAcpAgentMessageApiError } from "../acpUserVisibleErrors";
import { acpUsageBreakdownForUsedTokens } from "./usageMeta";
import {
  classifyToolCallItemType,
  extractAcpTodoWriteSteps,
  isAcpTodoWriteTool,
  parsePlanMarkdownSteps,
} from "./contentExtraction";
import {
  applyTerminalToolCallName,
  buildAcpToolCallPayload,
  buildAcpToolCallUpdatePayload,
  finalizeToolCallPayload,
  findTerminalIdInContent,
  mergeProgressForEmission,
  mergeToolPayload,
  readAcpToolName,
} from "./toolCallPayloads";
import { isAcpAskUserQuestionToolCall } from "../acpQuestionPermissions";
import { mapAcpTextStreamSnapshot } from "./textStreamSnapshots";
import {
  buildSubAgentProgress,
  buildSubAgentProgressEvents,
  extractTaskCompleteSummary,
  getActiveSubAgentForNotification,
  isAcpSubAgentToolCall,
  isTaskCompleteSummary,
  isUpdateTopicTool,
  PORACODE_ACP_DETACHED_SUBAGENT_ACTIVITY_META_KEY,
  PORACODE_ACP_DETACHED_SUBAGENT_META_KEY,
  PORACODE_ACP_NEW_ASSISTANT_ITEM_META_KEY,
  PORACODE_ACP_PARENT_TOOL_CALL_ID_META_KEY,
  PORACODE_ACP_SYNTHESIZE_SUBAGENT_RESULT_META_KEY,
  readAcpSubAgentProgressMeta,
  readAcpSubAgentStatusMeta,
  removeActiveSubAgent,
  selectActiveSubAgentForToolCall,
  tagSubAgentChildStarts,
} from "./subagents";
import {
  closeAllOpenContentItems,
  closeOpenContentItems,
  getContentItemState,
  hasOpenContentItems,
  newItemId,
} from "./state";
import type {
  ActiveAcpSubAgent,
  AcpMapperState,
  AcpContentItemState,
  AcpPlanStep,
  AcpToolCallItemState,
} from "./state";
import {
  mapAcpCanonicalGoalUpdate as mapAcpCommandGoalUpdate,
  readAcpCanonicalGoalUpdate,
} from "./goal";
import { mapAcpCanonicalGoalUpdate } from "./goals";
import {
  applyAgentTextExtension,
  observeSessionUpdateExtension,
  trackToolCallExtension,
} from "./textStreamExtension";

function acpContentBlockToCanonical(block: ContentBlock): CanonicalContentBlock | undefined {
  if (block.type === "text") {
    return { kind: "text", text: block.text };
  }
  if (block.type === "image") {
    return {
      kind: "image",
      mimeType: block.mimeType ?? "application/octet-stream",
      dataUrl: `data:${block.mimeType ?? "application/octet-stream"};base64,${block.data}`,
    };
  }
  if (block.type === "resource_link") {
    return {
      kind: "file",
      path: isChatVideoSource(block.uri, block.mimeType ?? undefined)
        ? block.uri
        : block.uri.replace(/^file:\/\//, ""),
      name: block.name,
      ...(block.mimeType ? { mimeType: block.mimeType } : {}),
    };
  }
  return undefined;
}

const THINKING_OPEN_TAGS = ["<thinking>", "<think>", "<antThinking>"] as const;
const THINKING_CLOSE_TAGS = ["</thinking>", "</think>", "</antThinking>"] as const;

export const BACKGROUND_TASK_WAIT_RE =
  /^\s*(?:<\/?(?:thinking|think|antThinking)>\s*)*(?:waiting for (?:the\s+)?.*?(?:background task|task)\s+to\s+(?:finish|complete)|I will wait for (?:the\s+)?.+?\s+task\s+to\s+(?:finish|complete))\.?\s*(?:<\/?(?:thinking|think|antThinking)>\s*)*$/i;

export function isBackgroundTaskWaitText(text: string): boolean {
  return BACKGROUND_TASK_WAIT_RE.test(text);
}

function readToolResultErrorText(result: unknown): string | undefined {
  if (typeof result === "string" && result.trim().length > 0) return result;
  if (!result || typeof result !== "object" || Array.isArray(result)) return undefined;
  const record = result as Record<string, unknown>;
  for (const key of ["message", "error", "text", "content"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return undefined;
}

interface TextSegment {
  type: "reasoning" | "assistant";
  text: string;
  closedReasoning?: boolean;
}

export function parseThinkingSegments(
  text: string,
  contentState: AcpContentItemState,
): TextSegment[] {
  const segments: TextSegment[] = [];
  let cursor = 0;

  while (cursor < text.length) {
    if (contentState.inThinkingBlock) {
      let earliestCloseIdx = -1;
      let matchingCloseTag = "";
      for (const closeTag of THINKING_CLOSE_TAGS) {
        const idx = text.indexOf(closeTag, cursor);
        if (idx !== -1 && (earliestCloseIdx === -1 || idx < earliestCloseIdx)) {
          earliestCloseIdx = idx;
          matchingCloseTag = closeTag;
        }
      }

      if (earliestCloseIdx === -1) {
        const chunk = text.slice(cursor);
        if (chunk.length > 0) {
          segments.push({ type: "reasoning", text: chunk });
        }
        break;
      } else {
        const chunk = text.slice(cursor, earliestCloseIdx);
        segments.push({ type: "reasoning", text: chunk, closedReasoning: true });
        contentState.inThinkingBlock = false;
        cursor = earliestCloseIdx + matchingCloseTag.length;
      }
    } else {
      let earliestOpenIdx = -1;
      let matchingOpenTag = "";
      for (const openTag of THINKING_OPEN_TAGS) {
        const idx = text.indexOf(openTag, cursor);
        if (idx !== -1 && (earliestOpenIdx === -1 || idx < earliestOpenIdx)) {
          earliestOpenIdx = idx;
          matchingOpenTag = openTag;
        }
      }

      if (earliestOpenIdx === -1) {
        const chunk = text.slice(cursor);
        if (chunk.length > 0) {
          segments.push({ type: "assistant", text: chunk });
        }
        break;
      } else {
        const chunk = text.slice(cursor, earliestOpenIdx);
        if (chunk.length > 0) {
          segments.push({ type: "assistant", text: chunk });
        }
        contentState.inThinkingBlock = true;
        cursor = earliestOpenIdx + matchingOpenTag.length;
      }
    }
  }

  return segments;
}

/**
 * Map a single ACP `SessionNotification` to zero-or-more canonical events.
 * Mutates `state` to track open items.
 */
export function mapAcpSessionUpdate(
  notification: SessionNotification,
  state: AcpMapperState,
  options?: { suppressAgentOutput?: boolean },
): RuntimeEvent[] {
  const update: SessionUpdate = notification.update;
  const events: RuntimeEvent[] = [];
  const { threadId } = state;
  events.push(...mapAcpCanonicalGoalUpdate(update, state));
  events.push(...observeSessionUpdateExtension(state, update));
  let activeSubAgent = getActiveSubAgentForNotification(state, update);
  let pendingSubAgent: ActiveAcpSubAgent | undefined;

  switch (update.sessionUpdate) {
    case "agent_message_chunk": {
      const parentToolCallId = activeSubAgent?.toolCallId;
      // A provider-annotated stream snapshot owns this chunk outright: it is
      // plain assistant/reasoning text and never re-enters the ordinary path.
      const snapshotEvents = mapAcpTextStreamSnapshot(
        notification,
        state,
        parentToolCallId,
        options?.suppressAgentOutput === true,
      );
      if (snapshotEvents) {
        events.push(...snapshotEvents);
        break;
      }
      const contentState = getContentItemState(state, parentToolCallId);
      const messageMeta =
        update._meta && typeof update._meta === "object" && !Array.isArray(update._meta)
          ? (update._meta as Record<string, unknown>)
          : undefined;
      if (messageMeta?.[PORACODE_ACP_NEW_ASSISTANT_ITEM_META_KEY] === true) {
        events.push(...closeAllOpenContentItems(state));
      } else if (messageMeta?.[PORACODE_ACP_NEW_ASSISTANT_ITEM_META_KEY] === "owner") {
        events.push(...closeOpenContentItems(state, parentToolCallId));
      }
      const content = (update as { content?: ContentBlock }).content;

      let textToProcess: string | undefined;
      if (content?.type === "text") {
        const handled = applyAgentTextExtension({
          text: content.text,
          state,
          parentToolCallId,
          suppressOutput: options?.suppressAgentOutput === true,
        });
        events.push(...handled.events);
        textToProcess = handled.text;
      }
      if (options?.suppressAgentOutput) break;

      // Drop transient waiting heartbeats so they do not open assistant message
      // items, break tool group accordions, or bloat chat length.
      if (
        textToProcess !== undefined &&
        isBackgroundTaskWaitText(textToProcess) &&
        !contentState.openAssistantItemId
      ) {
        break;
      }

      // Some ACP agents emit a blank text chunk after every tool call — empty
      // for most, newline-only for Factory Droid on DeepSeek models. It is only
      // a stream boundary, not an assistant message; opening an item for it
      // leaves a completed blank row between the tool and the next thought.
      if (textToProcess !== undefined && textToProcess.trim().length === 0) {
        if (
          textToProcess.length === 0 ||
          (!contentState.openAssistantItemId && !contentState.inThinkingBlock)
        ) {
          break;
        }
      }
      // Gemini echoes `[MODE_UPDATE] <mode>` as an agent text chunk whenever the
      // session is launched (or switched) into a specific approval mode. The
      // user already chose the mode in the launcher; surfacing the echo as
      // chat noise on every turn is just clutter. Drop it before we open an
      // assistant item so the chat stays clean.
      if (
        !contentState.openAssistantItemId &&
        !contentState.inThinkingBlock &&
        textToProcess !== undefined &&
        /^\[MODE_UPDATE\]/.test(textToProcess)
      ) {
        break;
      }
      if (textToProcess !== undefined) {
        const apiError = parseAcpAgentMessageApiError(textToProcess);
        if (apiError) {
          events.push(...closeOpenContentItems(state, parentToolCallId));
          events.push({ type: "error", threadId, message: apiError });
          break;
        }
      }

      if (textToProcess !== undefined) {
        const segments = parseThinkingSegments(textToProcess, contentState);
        for (const segment of segments) {
          if (segment.type === "reasoning") {
            if (isBackgroundTaskWaitText(segment.text)) {
              if (segment.closedReasoning && contentState.openReasoningItemId) {
                events.push({
                  type: "item.completed",
                  threadId,
                  itemId: contentState.openReasoningItemId,
                });
                delete contentState.openReasoningItemId;
              }
              continue;
            }
            if (segment.text.length > 0) {
              if (!contentState.openReasoningItemId) {
                if (contentState.openAssistantItemId) {
                  events.push({
                    type: "item.completed",
                    threadId,
                    itemId: contentState.openAssistantItemId,
                  });
                  delete contentState.openAssistantItemId;
                }
                contentState.openReasoningItemId = newItemId("reason");
                events.push({
                  type: "item.started",
                  threadId,
                  itemId: contentState.openReasoningItemId,
                  itemType: "reasoning",
                });
              }
              events.push({
                type: "content.delta",
                threadId,
                itemId: contentState.openReasoningItemId,
                stream: "reasoning_text",
                delta: segment.text,
              });
            }
            if (segment.closedReasoning && contentState.openReasoningItemId) {
              events.push({
                type: "item.completed",
                threadId,
                itemId: contentState.openReasoningItemId,
              });
              delete contentState.openReasoningItemId;
            }
          } else {
            if (isBackgroundTaskWaitText(segment.text) && !contentState.openAssistantItemId) {
              continue;
            }
            if (segment.text.trim().length === 0 && !contentState.openAssistantItemId) {
              continue;
            }
            if (!contentState.openAssistantItemId) {
              events.push(...closeOpenContentItems(state, parentToolCallId));
              contentState.openAssistantItemId = newItemId("asst");
              events.push({
                type: "item.started",
                threadId,
                itemId: contentState.openAssistantItemId,
                itemType: "assistant_message",
              });
            }
            events.push({
              type: "content.delta",
              threadId,
              itemId: contentState.openAssistantItemId,
              stream: "assistant_text",
              delta: segment.text,
            });
          }
        }
      } else if (content) {
        if (!contentState.openAssistantItemId) {
          events.push(...closeOpenContentItems(state, parentToolCallId));
          contentState.openAssistantItemId = newItemId("asst");
          events.push({
            type: "item.started",
            threadId,
            itemId: contentState.openAssistantItemId,
            itemType: "assistant_message",
          });
        }
        const block = acpContentBlockToCanonical(content);
        if (block) {
          events.push({
            type: "item.updated",
            threadId,
            itemId: contentState.openAssistantItemId,
            payload: { content: [block] },
          });
        }
      }
      break;
    }

    case "agent_thought_chunk": {
      // Same snapshot seam as `agent_message_chunk` above, for reasoning text.
      const snapshotEvents = mapAcpTextStreamSnapshot(
        notification,
        state,
        activeSubAgent?.toolCallId,
        options?.suppressAgentOutput === true,
      );
      if (snapshotEvents) {
        events.push(...snapshotEvents);
        break;
      }
      if (options?.suppressAgentOutput) break;
      const parentToolCallId = activeSubAgent?.toolCallId;
      const contentState = getContentItemState(state, parentToolCallId);
      const thoughtMeta =
        update._meta && typeof update._meta === "object" && !Array.isArray(update._meta)
          ? (update._meta as Record<string, unknown>)
          : undefined;
      if (thoughtMeta?.[PORACODE_ACP_NEW_ASSISTANT_ITEM_META_KEY] === true) {
        events.push(...closeAllOpenContentItems(state));
      } else if (thoughtMeta?.[PORACODE_ACP_NEW_ASSISTANT_ITEM_META_KEY] === "owner") {
        events.push(...closeOpenContentItems(state, parentToolCallId));
      }
      if (!contentState.openReasoningItemId) {
        // Close any prior assistant — reasoning bracket starts.
        if (contentState.openAssistantItemId) {
          events.push({
            type: "item.completed",
            threadId,
            itemId: contentState.openAssistantItemId,
          });
          delete contentState.openAssistantItemId;
        }
        contentState.openReasoningItemId = newItemId("reason");
        events.push({
          type: "item.started",
          threadId,
          itemId: contentState.openReasoningItemId,
          itemType: "reasoning",
        });
      }
      const content = (update as { content?: ContentBlock }).content;
      if (content && content.type === "text") {
        if (isBackgroundTaskWaitText(content.text)) {
          break;
        }
        events.push({
          type: "content.delta",
          threadId,
          itemId: contentState.openReasoningItemId,
          stream: "reasoning_text",
          delta: content.text,
        });
      }
      break;
    }

    case "user_message_chunk": {
      // Intentional skip. The supervisor (or the renderer's optimistic push)
      // already emits a `user_message` item with a stable id at the start of
      // every turn we initiate via `startTurn`. Some ACP servers — Copilot
      // notably — echo the user's prompt back as `user_message_chunk`
      // updates, which the mapper would otherwise turn into a second
      // user_message item with a fresh id (no dedupe target). Dropping the
      // echo keeps the chat free of duplicates without losing data, since
      // the content is identical to what we already painted.
      break;
    }

    case "tool_call": {
      // First seal any open assistant/reasoning so the tool-call surfaces in order.
      events.push(...closeOpenContentItems(state, activeSubAgent?.toolCallId));
      const toolCall = update as {
        toolCallId: string;
        title?: string | null;
        kind?: string | null;
        /** ACP SDK ≥1.3 programmatic tool name (UNSTABLE). */
        name?: string | null;
        status?: "pending" | "in_progress" | "completed" | "failed";
        rawInput?: unknown;
        rawOutput?: unknown;
        _meta?: unknown;
        content?: unknown;
        locations?: Array<{ path?: string | null; line?: number | null }> | null;
      };
      if (isAcpAskUserQuestionToolCall(toolCall)) {
        state.suppressedToolCallIds.add(toolCall.toolCallId);
        break;
      }
      // Some ACP agents (Antigravity) resend `tool_call` snapshots for an
      // in-flight id instead of `tool_call_update`. Minting a second item
      // leaves the original row `started` forever after the turn ends.
      const existingToolCall =
        state.toolCallItems.get(toolCall.toolCallId) ??
        state.settledToolCallItems.get(toolCall.toolCallId);
      if (existingToolCall) {
        events.push(
          ...mapAcpSessionUpdate(
            {
              ...notification,
              update: { ...update, sessionUpdate: "tool_call_update" },
            } as SessionNotification,
            state,
          ),
        );
        break;
      }
      // Gemini's `update_topic` is a meta-tool that re-titles the current
      // conversation topic — emitted on nearly every user turn as the model's
      // first action. It's noise in the chat stream (a "thinking" tool that
      // produces no user-facing artifact), so drop it entirely along with its
      // matching `tool_call_update`.
      if (isUpdateTopicTool(toolCall.title, toolCall.kind)) {
        state.suppressedToolCallIds.add(toolCall.toolCallId);
        break;
      }
      // Copilot's `task_complete` is the end-of-turn summary, not a real tool —
      // surface it as an assistant_message so it renders inline with the rest
      // of the response instead of as a collapsed accordion.
      if (isTaskCompleteSummary(toolCall.title, toolCall.kind)) {
        const text = extractTaskCompleteSummary(toolCall.rawInput);
        state.suppressedToolCallIds.add(toolCall.toolCallId);
        if (text) {
          const asstId = newItemId("asst");
          events.push({
            type: "item.started",
            threadId,
            itemId: asstId,
            itemType: "assistant_message",
          });
          events.push({
            type: "content.delta",
            threadId,
            itemId: asstId,
            stream: "assistant_text",
            delta: text,
          });
          events.push({ type: "item.completed", threadId, itemId: asstId });
        }
        break;
      }
      const goalUpdate = readAcpCanonicalGoalUpdate(toolCall.rawInput);
      if (goalUpdate) {
        state.suppressedToolCallIds.add(toolCall.toolCallId);
        events.push(...mapAcpCommandGoalUpdate(state, goalUpdate));
        break;
      }
      // `todo_write` / `todowrite` tool calls carry the same plan data that
      // Claude and OpenCode surface through their plan aggregators. Some ACP
      // agents (Kimi Code) emit these tool calls without a matching `plan`
      // session update, so we extract the steps here to keep the plan dock
      // in sync. The tool row itself is suppressed — the plan item is the
      // visible surface.
      if (isAcpTodoWriteTool(toolCall.title, toolCall.kind, toolCall.name)) {
        state.suppressedToolCallIds.add(toolCall.toolCallId);
        state.suppressedTodoWriteIds.add(toolCall.toolCallId);
        const steps = extractAcpTodoWriteSteps(toolCall.rawInput);
        if (steps.length > 0) {
          const previousSteps =
            state.suppressedTodoWriteSteps.get(toolCall.toolCallId) ??
            state.todoWritePlanSnapshots.get(toolCall.toolCallId);
          rememberTodoWritePlanSnapshot(state, toolCall.toolCallId, steps);
          if (!areAcpPlanStepsEqual(previousSteps, steps)) {
            state.suppressedTodoWriteSteps.set(toolCall.toolCallId, steps);
            events.push(...emitAcpPlanSteps(state, steps, activeSubAgent?.toolCallId));
          }
        }
        break;
      }
      const itemId = newItemId("tool");
      const status =
        toolCall.status === "completed"
          ? "success"
          : toolCall.status === "failed"
            ? "error"
            : "running";
      const canonicalToolName = readAcpToolName(toolCall._meta);
      const itemType = classifyToolCallItemType(
        toolCall.kind,
        toolCall.title,
        toolCall.locations,
        canonicalToolName,
      );
      const isSubAgent = isAcpSubAgentToolCall(toolCall);
      if (!isSubAgent) {
        activeSubAgent = selectActiveSubAgentForToolCall(state, toolCall);
      }
      const rawInput =
        toolCall.rawInput &&
        typeof toolCall.rawInput === "object" &&
        !Array.isArray(toolCall.rawInput)
          ? (toolCall.rawInput as Record<string, unknown>)
          : undefined;
      const meta =
        toolCall._meta && typeof toolCall._meta === "object" && !Array.isArray(toolCall._meta)
          ? (toolCall._meta as Record<string, unknown>)
          : undefined;
      const parentToolCallId =
        typeof meta?.[PORACODE_ACP_PARENT_TOOL_CALL_ID_META_KEY] === "string"
          ? meta[PORACODE_ACP_PARENT_TOOL_CALL_ID_META_KEY]
          : typeof meta?.[PORACODE_ACP_DETACHED_SUBAGENT_ACTIVITY_META_KEY] === "string"
            ? meta[PORACODE_ACP_DETACHED_SUBAGENT_ACTIVITY_META_KEY]
            : undefined;
      const parentItem =
        parentToolCallId !== undefined ? state.toolCallItems.get(parentToolCallId) : undefined;
      const detached =
        (isSubAgent &&
          (rawInput?.background === true ||
            rawInput?.run_in_background === true ||
            meta?.[PORACODE_ACP_DETACHED_SUBAGENT_META_KEY] === true)) ||
        parentItem?.detached === true;
      const payload = buildAcpToolCallPayload(
        itemType,
        toolCall,
        status,
        isSubAgent,
        state.resolveTerminalOutput,
        state.resolveTerminalOutputByCommand,
        state.resolveLocalImage,
      );
      const hasCanonicalName = canonicalToolName !== undefined;
      const terminalId = findTerminalIdInContent((toolCall as { content?: unknown }).content);
      const trackedItem = {
        itemId,
        itemType,
        payload,
        isSubAgent,
        detached,
        ...(parentToolCallId !== undefined ? { parentToolCallId } : {}),
        ...(hasCanonicalName ? { hasCanonicalName: true as const } : {}),
        ...(terminalId ? { terminalId } : {}),
      };
      state.toolCallItems.set(toolCall.toolCallId, trackedItem);
      events.push({
        type: "item.started",
        threadId,
        itemId,
        itemType,
        payload,
      });
      if (toolCall.status === "completed" || toolCall.status === "failed") {
        const finalized = finalizeToolCallPayload(state, trackedItem);
        events.push({
          type: "item.completed",
          threadId,
          itemId,
          payload: finalized,
        });
        state.toolCallItems.delete(toolCall.toolCallId);
        if (finalized.result === undefined) {
          retainSettledToolCall(state, toolCall.toolCallId, {
            ...trackedItem,
            payload: finalized,
          });
        }
      }
      events.push(...trackToolCallExtension({ state, itemType, itemId, payload, toolCall }));
      if (isSubAgent && toolCall.status !== "completed" && toolCall.status !== "failed") {
        pendingSubAgent = { toolCallId: toolCall.toolCallId, itemId, hasChildActivity: false };
      }
      break;
    }

    case "tool_call_update": {
      const toolCall = update as {
        toolCallId: string;
        title?: string | null;
        kind?: string | null;
        /** ACP SDK ≥1.3 programmatic tool name (UNSTABLE). */
        name?: string | null;
        status?: "pending" | "in_progress" | "completed" | "failed";
        rawInput?: unknown;
        rawOutput?: unknown;
        content?: unknown;
        _meta?: unknown;
        locations?: Array<{ path?: string | null; line?: number | null }> | null;
      };
      if (state.suppressedToolCallIds.has(toolCall.toolCallId)) {
        // `todo_write` tool calls may carry a more complete `rawInput` on the
        // update notification (e.g. after the tool finishes executing). Re-
        // extract plan steps so the dock reflects the final state, skipping
        // identical follow-up snapshots so all-completed plans don't duplicate.
        if (state.suppressedTodoWriteIds.has(toolCall.toolCallId)) {
          const steps = extractAcpTodoWriteSteps(toolCall.rawInput);
          if (steps.length > 0) {
            const previousSteps = state.suppressedTodoWriteSteps.get(toolCall.toolCallId);
            if (!areAcpPlanStepsEqual(previousSteps, steps)) {
              state.suppressedTodoWriteSteps.set(toolCall.toolCallId, steps);
              events.push(...emitAcpPlanSteps(state, steps, activeSubAgent?.toolCallId));
            }
            rememberTodoWritePlanSnapshot(state, toolCall.toolCallId, steps);
          }
        }
        if (toolCall.status === "completed" || toolCall.status === "failed") {
          state.suppressedToolCallIds.delete(toolCall.toolCallId);
          state.suppressedTodoWriteIds.delete(toolCall.toolCallId);
          state.suppressedTodoWriteSteps.delete(toolCall.toolCallId);
        }
        break;
      }
      const activeItem = state.toolCallItems.get(toolCall.toolCallId);
      const settledItem = activeItem
        ? undefined
        : state.settledToolCallItems.get(toolCall.toolCallId);
      const item = activeItem ?? settledItem;
      if (!item) {
        if (isAcpTodoWriteTool(toolCall.title, toolCall.kind, toolCall.name)) {
          const isTerminal = toolCall.status === "completed" || toolCall.status === "failed";
          const steps = extractAcpTodoWriteSteps(toolCall.rawInput);
          if (
            steps.length > 0 &&
            areAcpPlanStepsEqual(state.todoWritePlanSnapshots.get(toolCall.toolCallId), steps)
          ) {
            break;
          }
          if (!isTerminal) {
            state.suppressedToolCallIds.add(toolCall.toolCallId);
            state.suppressedTodoWriteIds.add(toolCall.toolCallId);
          }
          if (steps.length > 0) {
            if (!isTerminal) {
              state.suppressedTodoWriteSteps.set(toolCall.toolCallId, steps);
            }
            rememberTodoWritePlanSnapshot(state, toolCall.toolCallId, steps);
            if (!state.openPlanItemId || !areAcpPlanStepsEqual(state.openPlanSteps, steps)) {
              events.push(...emitAcpPlanSteps(state, steps, activeSubAgent?.toolCallId));
            }
          }
        }
        break;
      }
      const isSettledUpdate = settledItem !== undefined;
      const updateMeta =
        toolCall._meta && typeof toolCall._meta === "object" && !Array.isArray(toolCall._meta)
          ? (toolCall._meta as Record<string, unknown>)
          : undefined;
      const updateRawInput =
        toolCall.rawInput &&
        typeof toolCall.rawInput === "object" &&
        !Array.isArray(toolCall.rawInput)
          ? (toolCall.rawInput as Record<string, unknown>)
          : undefined;
      if (
        updateRawInput?.background === true ||
        updateRawInput?.run_in_background === true ||
        updateMeta?.[PORACODE_ACP_DETACHED_SUBAGENT_META_KEY] === true
      ) {
        item.detached = true;
      }
      const hasUpdateResult =
        (toolCall.rawOutput !== undefined && toolCall.rawOutput !== null) ||
        (Array.isArray(toolCall.content) && toolCall.content.length > 0);
      const isTerminal =
        toolCall.status === "completed" ||
        toolCall.status === "failed" ||
        (isSettledUpdate && hasUpdateResult);
      const hasTopLevelDetachedReply =
        updateMeta?.[PORACODE_ACP_DETACHED_SUBAGENT_ACTIVITY_META_KEY] === toolCall.toolCallId &&
        hasOpenContentItems(state);
      const status =
        toolCall.status === "completed"
          ? "success"
          : toolCall.status === "failed"
            ? "error"
            : isSettledUpdate
              ? hasUpdateResult
                ? "success"
                : readSettledPayloadStatus(item.payload)
              : "running";
      const updateTerminalId = findTerminalIdInContent((toolCall as { content?: unknown }).content);
      if (updateTerminalId) item.terminalId = updateTerminalId;
      if (readAcpToolName(toolCall._meta) !== undefined) item.hasCanonicalName = true;
      const payload = buildAcpToolCallUpdatePayload(
        item,
        toolCall,
        status,
        state.resolveTerminalOutput,
        state.resolveTerminalOutputByCommand,
        state.resolveLocalImage,
      );
      const hasOpenSubAgentContent =
        item.isSubAgent &&
        isTerminal &&
        updateMeta?.[PORACODE_ACP_SYNTHESIZE_SUBAGENT_RESULT_META_KEY] !== true &&
        (hasOpenContentItems(state, activeSubAgent?.toolCallId) || hasTopLevelDetachedReply);
      const subAgentProgress =
        item.isSubAgent && !hasOpenSubAgentContent
          ? buildSubAgentProgress(toolCall, payload, status)
          : undefined;
      const reportedProgress = item.isSubAgent
        ? readAcpSubAgentProgressMeta(toolCall._meta)
        : undefined;
      const progress = {
        ...reportedProgress,
        ...(subAgentProgress?.label
          ? {
              description: subAgentProgress.label,
              ...(subAgentProgress.summary ? { summary: subAgentProgress.summary } : {}),
            }
          : {}),
      };
      const reportedStatus = item.isSubAgent
        ? readAcpSubAgentStatusMeta(toolCall._meta)
        : undefined;
      const metadataPayload = {
        ...(Object.keys(progress).length > 0 ? { progress } : {}),
        ...(reportedStatus ? { subAgentStatus: reportedStatus } : {}),
      };
      const nextPayload =
        Object.keys(metadataPayload).length > 0
          ? mergeToolPayload(payload, metadataPayload)
          : payload;
      if (toolCall.rawInput !== undefined) nextPayload.args = toolCall.rawInput;
      const mergedRaw = mergeToolPayload(item.payload, nextPayload);
      const emittedRaw = mergeProgressForEmission(nextPayload, mergedRaw);
      // On completion, guarantee a name so a bare tool call can't finish hidden.
      const { merged: mergedPayload, emitted: emittedPayload } = isTerminal
        ? applyTerminalToolCallName(mergedRaw, emittedRaw)
        : { merged: mergedRaw, emitted: emittedRaw };
      item.payload = mergedPayload;
      if (isTerminal && item.isSubAgent) {
        if (hasTopLevelDetachedReply) events.push(...closeOpenContentItems(state));
        events.push(...closeOpenContentItems(state, activeSubAgent?.toolCallId));
        events.push(...closeChildToolCallItems(state, toolCall.toolCallId));
      }
      const parentEvent: RuntimeEvent = {
        type: isTerminal && !isSettledUpdate ? "item.completed" : "item.updated",
        threadId,
        itemId: item.itemId,
        payload: emittedPayload,
      };
      if (toolCall.status === "failed") {
        const resultText = readToolResultErrorText(emittedPayload.result ?? item.payload.result);
        const apiError = resultText ? parseAcpAgentMessageApiError(resultText) : undefined;
        if (apiError) events.push({ type: "error", threadId, message: apiError });
      }
      const progressEvents = subAgentProgress?.text
        ? buildSubAgentProgressEvents(state, item, subAgentProgress.text, isTerminal)
        : isTerminal && item.subAgentProgressItemId
          ? [
              {
                type: "item.completed" as const,
                threadId,
                itemId: item.subAgentProgressItemId,
              },
            ]
          : [];
      // Child transcript events must precede the terminal parent event. The
      // runtime router drains buffered children when the parent completes.
      if (isTerminal) {
        events.push(...progressEvents, parentEvent);
      } else {
        events.push(parentEvent, ...progressEvents);
      }
      events.push(
        ...trackToolCallExtension({
          state,
          itemType: item.itemType,
          itemId: item.itemId,
          payload: item.payload,
          toolCall,
        }),
      );
      if (isTerminal) {
        if (isSettledUpdate) {
          if (item.payload.result === undefined) {
            state.settledToolCallItems.set(toolCall.toolCallId, item);
          } else {
            state.settledToolCallItems.delete(toolCall.toolCallId);
          }
        } else {
          state.toolCallItems.delete(toolCall.toolCallId);
          if (item.payload.result === undefined) {
            retainSettledToolCall(state, toolCall.toolCallId, item);
          }
        }
        if (item.isSubAgent) {
          removeActiveSubAgent(state, toolCall.toolCallId);
        }
      }
      break;
    }

    case "plan": {
      const plan = update as {
        entries?: Array<{ content: string; status: "pending" | "in_progress" | "completed" }>;
        content?: {
          entries?: Array<{ content: string; status: "pending" | "in_progress" | "completed" }>;
        };
      };
      const rawEntries = plan.entries ?? plan.content?.entries ?? [];
      const steps = rawEntries.map((entry) => ({ step: entry.content, status: entry.status }));
      events.push(...emitAcpPlanSteps(state, steps, activeSubAgent?.toolCallId));
      break;
    }

    // --- UNSTABLE / experimental plan variants (ACP SDK ≥1.2) ---

    case "plan_update": {
      const planUpdate = update as {
        plan?:
          | {
              type: "items";
              planId?: string;
              entries?: Array<{
                content: string;
                status: "pending" | "in_progress" | "completed";
              }>;
            }
          | { type: "file"; planId?: string; uri?: string }
          | { type: "markdown"; planId?: string; content?: string };
      };
      const content = planUpdate.plan;
      if (!content) break;
      if (content.type === "items") {
        const rawEntries = content.entries ?? [];
        const steps = rawEntries.map((entry) => ({
          step: entry.content,
          status: entry.status,
        }));
        events.push(...emitAcpPlanSteps(state, steps, activeSubAgent?.toolCallId));
      } else if (content.type === "markdown" && typeof content.content === "string") {
        const steps = parsePlanMarkdownSteps(content.content);
        if (steps.length > 0) {
          events.push(...emitAcpPlanSteps(state, steps, activeSubAgent?.toolCallId));
        }
      }
      // `file` variant: the plan lives in a file referenced by URI. The pure
      // mapper has no filesystem access; the session layer would need to
      // resolve the URI and re-emit as `items`. Skipped until a provider
      // actually uses this variant.
      break;
    }

    case "plan_removed": {
      // Complete and clear the open plan item, if any.
      if (state.openPlanItemId) {
        events.push({
          type: "item.completed",
          threadId,
          itemId: state.openPlanItemId,
        });
        delete state.openPlanItemId;
        delete state.openPlanSteps;
      }
      break;
    }

    case "current_mode_update": {
      const modeUpdate = update as { currentModeId?: string };
      if (modeUpdate.currentModeId) {
        events.push({
          type: "warning",
          threadId,
          message: `Mode changed to ${modeUpdate.currentModeId}`,
        });
      }
      break;
    }

    case "usage_update": {
      const usageUpdate = update as { used?: unknown; size?: unknown; _meta?: unknown };
      const usedTokens = readNonNegativeInteger(usageUpdate.used);
      // A provider-annotated breakdown only decorates the existing occupancy
      // event; it never alters `usedTokens`/`maxTokens`.
      const breakdown = acpUsageBreakdownForUsedTokens(usageUpdate._meta, usedTokens);
      const event = createContextUsageEvent(
        threadId,
        usageFromTokenCounts({
          usedTokens,
          maxTokens: readNonNegativeInteger(usageUpdate.size),
          inputTokens: breakdown?.inputTokens,
          outputTokens: breakdown?.outputTokens,
        }),
      );
      if (event) events.push(event);
      break;
    }

    default:
      // `session_info_update`, `config_option_update`, and
      // `available_commands_update` don't produce chat items — they flow
      // through the session layer's status/config/slash-command channels.
      break;
  }

  // Consecutive sub-agent starts are ambiguous in ACP: the protocol carries no
  // parent id. Treat them as parallel siblings until the active agent has
  // emitted real child activity; only then is a later launch safely nested.
  if (activeSubAgent && (!pendingSubAgent || activeSubAgent.hasChildActivity)) {
    tagSubAgentChildStarts(events, activeSubAgent, state);
  }
  if (pendingSubAgent) {
    state.activeSubAgents.push(pendingSubAgent);
  }
  return events;
}

const MAX_SETTLED_TOOL_CALL_ITEMS = 256;
const MAX_TODO_WRITE_PLAN_SNAPSHOTS = 64;

function retainSettledToolCall(
  state: AcpMapperState,
  toolCallId: string,
  item: AcpToolCallItemState,
): void {
  state.settledToolCallItems.delete(toolCallId);
  state.settledToolCallItems.set(toolCallId, item);
  while (state.settledToolCallItems.size > MAX_SETTLED_TOOL_CALL_ITEMS) {
    const oldest = state.settledToolCallItems.keys().next().value;
    if (oldest === undefined) break;
    state.settledToolCallItems.delete(oldest);
  }
}

function rememberTodoWritePlanSnapshot(
  state: AcpMapperState,
  toolCallId: string,
  steps: AcpPlanStep[],
): void {
  state.todoWritePlanSnapshots.delete(toolCallId);
  state.todoWritePlanSnapshots.set(toolCallId, steps);
  while (state.todoWritePlanSnapshots.size > MAX_TODO_WRITE_PLAN_SNAPSHOTS) {
    const oldest = state.todoWritePlanSnapshots.keys().next().value;
    if (oldest === undefined) break;
    state.todoWritePlanSnapshots.delete(oldest);
  }
}

function readSettledPayloadStatus(
  payload: Record<string, unknown>,
): "success" | "error" | "running" {
  if (payload.status === "success") return "success";
  if (payload.status === "error") return "error";
  return "running";
}

function closeChildToolCallItems(state: AcpMapperState, parentToolCallId: string): RuntimeEvent[] {
  const events: RuntimeEvent[] = [];
  const activeChildren = [...state.toolCallItems.entries()].filter(
    ([, child]) => child.parentToolCallId === parentToolCallId,
  );
  for (const [toolCallId, child] of activeChildren) {
    if (child.isSubAgent && child.detached) continue;
    events.push(...closeChildToolCallItems(state, toolCallId));
    events.push(...closeOpenContentItems(state, toolCallId));
    events.push({
      type: "item.completed",
      threadId: state.threadId,
      itemId: child.itemId,
      payload: finalizeToolCallPayload(state, child),
    });
    state.toolCallItems.delete(toolCallId);
    removeActiveSubAgent(state, toolCallId);
  }
  for (const [toolCallId, child] of state.settledToolCallItems) {
    if (child.parentToolCallId === parentToolCallId && !(child.isSubAgent && child.detached)) {
      state.settledToolCallItems.delete(toolCallId);
    }
  }
  return events;
}

function areAcpPlanStepsEqual(
  a: readonly AcpPlanStep[] | undefined,
  b: readonly AcpPlanStep[],
): boolean {
  if (!a || a.length !== b.length) return false;
  return a.every((step, index) => {
    const other = b[index];
    return other !== undefined && step.step === other.step && step.status === other.status;
  });
}

/**
 * Create or update the open plan item from a set of steps. Shared between the
 * ACP `plan` session-update handler and the `todo_write` tool-call handler so
 * both paths produce identical plan lifecycle events.
 */
function emitAcpPlanSteps(
  state: AcpMapperState,
  steps: AcpPlanStep[],
  parentToolCallId?: string,
): RuntimeEvent[] {
  const events: RuntimeEvent[] = [];
  const { threadId } = state;
  state.openPlanSteps = steps;
  if (!state.openPlanItemId) {
    events.push(...closeOpenContentItems(state, parentToolCallId));
    state.openPlanItemId = newItemId("plan");
    events.push({
      type: "item.started",
      threadId,
      itemId: state.openPlanItemId,
      itemType: "plan",
      payload: { steps },
    });
  } else {
    events.push({
      type: "item.updated",
      threadId,
      itemId: state.openPlanItemId,
      payload: { steps },
    });
  }
  if (steps.length > 0 && steps.every((s) => s.status === "completed")) {
    events.push({
      type: "item.completed",
      threadId,
      itemId: state.openPlanItemId,
      payload: { steps },
    });
    delete state.openPlanItemId;
    delete state.openPlanSteps;
  }
  return events;
}

import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { readMcpAppResource } from "@/shared/mcpAppResources";
import { readToolVideoSources } from "@/shared/chatVideo";
import { isUserAttachmentImageReadPayload } from "@/shared/inlineImagePayload";
import type { RuntimeEvent, ToolCallProgress, TurnState } from "@/shared/contracts";
import { readFileChangePath, readStringField } from "../../fileChangeSummary";
import type { ClaudeMapperState } from "../sdkCanonicalMappingState";
import {
  accumulateActiveGoalAssistantSpend,
  applyActiveGoalMessage,
  completeActiveGoalEvents,
  isActiveGoalMessage,
} from "./goal";
import {
  extractCompletedStringFields,
  extractText,
  extractToolResultImages,
  fileChangeMetadataFromToolResult,
  inputFingerprint,
  newItemId,
  readClaudeAssistantMessageId,
  tryParseJsonRecord,
} from "./helpers";
import { applyPlanAggregatorInput, bindTaskCreateResult } from "./planMapping";
import { ASK_USER_QUESTION_TOOL_NAME } from "./questions";
import {
  contextUsageFromCompactionMetadata,
  extractResultErrorMessage,
  mapResultState,
} from "./result";
import {
  applyTaskLifecycle,
  applyTaskNotification,
  applyTaskUpdated,
  forgetSubAgentParentAlias,
  isAsyncSubAgentLaunchResult,
  mapPermissionDenied,
  registerSubAgentTaskIfNeeded,
  resolveSubAgentParentToolUseId,
} from "./taskLifecycle";
import { completeTextItem, ensureTextItem, closeClaudeOpenItems } from "./textItems";
import {
  createToolItemState,
  hasToolCallPayload,
  isSubAgentParentTool,
} from "./toolClassification";
import { startToolItem, syncSubAgentModelProgress } from "./toolItems";
import {
  applyBackgroundTasksChanged,
  classifyBackgroundTaskLaunch,
  forgetBackgroundTask,
  readBackgroundTaskResultId,
  recordBackgroundTaskToolMetadata,
} from "./backgroundTasks";
import { bashEditDiffEvents } from "./bashEditDiff";
import { toolPayload } from "./toolPayload";
import { createClaudeUsageSpentEvent, readClaudeAssistantSpendTokens } from "./usageSpent";
import { workflowFromToolUseResult } from "./workflowOutput";

export function readParentToolUseId(message: SDKMessage): string | undefined {
  const value = (message as { parent_tool_use_id?: unknown }).parent_tool_use_id;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function tagParent(
  events: RuntimeEvent[],
  parentItemId: string | undefined,
  state: ClaudeMapperState,
): RuntimeEvent[] {
  if (!parentItemId) return events;
  const parentScopedEvents = events.filter((event) => event.type !== "context.updated");
  let taggedStarts = 0;
  for (let i = 0; i < parentScopedEvents.length; i += 1) {
    const event = parentScopedEvents[i]!;
    if (event.type !== "item.started") continue;
    if ("parentItemId" in event && typeof event.parentItemId === "string") continue;
    parentScopedEvents[i] = { ...event, parentItemId };
    taggedStarts += 1;
  }
  if (taggedStarts === 0) return parentScopedEvents;
  // Bump the sub-agent parent's step counter and emit an `item.updated` on the
  // parent so a closed overlay (which gates child events off IPC for perf)
  // still sees the count tick on the pill.
  const parent = state.toolItemsById.get(parentItemId);
  if (!parent) return parentScopedEvents;
  const prevCount = parent.progress?.stepCount ?? 0;
  const nextProgress: ToolCallProgress = {
    ...(parent.progress ?? {}),
    stepCount: prevCount + taggedStarts,
  };
  parent.progress = nextProgress;
  // A settled missing-report row may still receive forwarded child metadata,
  // but its completed error payload must never be revived as "running".
  if (parent.awaitingTaskReport === true) return parentScopedEvents;
  parentScopedEvents.push({
    type: "item.updated",
    threadId: state.threadId,
    itemId: parent.itemId,
    payload: toolPayload(parent, "running"),
  });
  return parentScopedEvents;
}

interface ClaudeSdkMessageMappingOptions {
  resultState?: TurnState;
}

export function mapClaudeSdkMessage(
  message: SDKMessage,
  state: ClaudeMapperState,
  options?: ClaudeSdkMessageMappingOptions,
): RuntimeEvent[] {
  const events = mapClaudeSdkMessageInner(message, state, options);
  return tagParent(events, readSubAgentParentItemId(message, state), state);
}

/**
 * The parent row a forwarded sub-agent message belongs to. A resumed agent's
 * children still name the tool that originally launched it, so route through
 * the alias to whichever row currently owns the run.
 */
function readSubAgentParentItemId(
  message: SDKMessage,
  state: ClaudeMapperState,
): string | undefined {
  return resolveSubAgentParentToolUseId(state, readParentToolUseId(message));
}

/**
 * Render a sub-agent's forwarded whole `assistant` message as self-contained,
 * already-complete child items. Unlike the main-thread path this never reads or
 * writes `assistantTextItems` / `reasoningItems` / `toolItemsByIndex` (the
 * shared per-index lanes), so a sub-agent block at index 0 can't clobber the
 * main thread's live stream. Tool calls ARE recorded in `toolItemsById` (keyed
 * by their globally-unique tool_use id) so the sub-agent's own tool_result can
 * complete them. The outer `tagParent` stamps `parentItemId` on the emitted
 * `item.started` events and bumps the parent sub-agent's step counter.
 */
function flushSubAgentAssistantMessage(
  message: SDKMessage,
  state: ClaudeMapperState,
): RuntimeEvent[] {
  const events: RuntimeEvent[] = [...syncSubAgentModelFromChildAssistant(message, state)];
  const parentItemId = readSubAgentParentItemId(message, state);
  const content = (message as { message?: { content?: unknown } }).message?.content;
  if (!Array.isArray(content)) return events;
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const obj = block as Record<string, unknown>;
    if (obj.type === "text" && typeof obj.text === "string" && obj.text.length > 0) {
      const itemId = newItemId("asst");
      events.push({
        type: "item.started",
        threadId: state.threadId,
        itemId,
        itemType: "assistant_message",
      });
      events.push({
        type: "content.delta",
        threadId: state.threadId,
        itemId,
        stream: "assistant_text",
        delta: obj.text,
      });
      events.push({ type: "item.completed", threadId: state.threadId, itemId });
      continue;
    }
    if (obj.type === "thinking") {
      const text = extractText(obj);
      if (text.length === 0) continue;
      const itemId = newItemId("reason");
      events.push({
        type: "item.started",
        threadId: state.threadId,
        itemId,
        itemType: "reasoning",
      });
      events.push({
        type: "content.delta",
        threadId: state.threadId,
        itemId,
        stream: "reasoning_text",
        delta: text,
      });
      events.push({ type: "item.completed", threadId: state.threadId, itemId });
      continue;
    }
    if (obj.type === "tool_use" || obj.type === "server_tool_use" || obj.type === "mcp_tool_use") {
      const toolName = typeof obj.name === "string" ? obj.name : "Tool";
      if (toolName === ASK_USER_QUESTION_TOOL_NAME) continue;
      const input =
        obj.input && typeof obj.input === "object" && !Array.isArray(obj.input)
          ? (obj.input as Record<string, unknown>)
          : {};
      const itemId = typeof obj.id === "string" ? obj.id : newItemId("tool");
      const tool = createToolItemState({ itemId, toolName, input });
      // Plan-aggregator tools inside a sub-agent would pollute the main plan
      // item; skip them (their result is dropped too — they're child-scoped).
      if (tool.planAggregatorRole) continue;
      if (!state.toolItemsById.has(itemId)) {
        // Only a NEW child records its owning parent row. A duplicate forwarded
        // block must not re-home a child already tracked under another run.
        if (parentItemId) tool.subAgentParentItemId = parentItemId;
        state.toolItemsById.set(itemId, tool);
      }
      (state.subAgentChildToolItemIds ??= new Set<string>()).add(itemId);
      events.push({
        type: "item.started",
        threadId: state.threadId,
        itemId: tool.itemId,
        itemType: tool.itemType,
        payload: toolPayload(tool, "running"),
      });
    }
  }
  return events;
}

/**
 * A Task/Agent launch usually omits `model` from its input — the agent
 * definition behind `subagent_type` supplies it — so the collapsed pill can't
 * tell the user which model the subagent runs on. The forwarded child
 * assistant messages carry the resolved model id; fold the first observed one
 * onto the parent tool's progress (an explicit `model` input keeps
 * precedence) so the row shows `Model · tokens` like MCP subagent tiles.
 */
function syncSubAgentModelFromChildAssistant(
  message: SDKMessage,
  state: ClaudeMapperState,
): RuntimeEvent[] {
  const parentToolUseId = readSubAgentParentItemId(message, state);
  if (!parentToolUseId) return [];
  const tool = state.toolItemsById.get(parentToolUseId);
  if (!tool || !isSubAgentParentTool(tool)) return [];
  if (tool.progress?.model) return [];
  const inner = (message as { message?: unknown }).message;
  if (!inner || typeof inner !== "object") return [];
  const model = readStringField(inner as Record<string, unknown>, "model");
  if (!model) return [];
  tool.progress = { ...tool.progress, model };
  // Enrich the retained row's metadata, but never emit a running payload for a
  // parent already settled with the missing-report error.
  if (tool.awaitingTaskReport === true) return [];
  return [
    {
      type: "item.updated",
      threadId: state.threadId,
      itemId: tool.itemId,
      payload: toolPayload(tool, "running"),
    },
  ];
}

function mapClaudeSdkMessageInner(
  message: SDKMessage,
  state: ClaudeMapperState,
  options?: ClaudeSdkMessageMappingOptions,
): RuntimeEvent[] {
  const events: RuntimeEvent[] = [];
  // Native /goal Stop-hook verdicts. Typed outside the SDKMessage union but
  // yielded on the same stream.
  if (isActiveGoalMessage(message)) {
    return applyActiveGoalMessage(state, message);
  }
  if (message.type === "stream_event") {
    // Sub-agent partial streams (parent_tool_use_id set) interleave with the
    // main-thread stream but share the same per-block-index lane maps. Their
    // `message_start` would clear the main lane mid-stream and their deltas
    // would append to main-thread items at the same index. Drop them — the
    // sub-agent's forwarded whole assistant/user messages render its child
    // items (see flushSubAgentAssistantMessage), so nothing is lost.
    if (readParentToolUseId(message)) return events;
    const event = message.event as unknown as Record<string, unknown>;
    const type = event.type;
    const index = typeof event.index === "number" ? event.index : 0;

    if (type === "message_start") {
      const nextMessageId = readClaudeAssistantMessageId(event.message);
      // Each new assistant message gets its own per-block-index frame because
      // the SDK reuses indexes from zero. A same-id message_start is a replay,
      // though: preserve that frame so replayed blocks remain deduplicated and
      // the final snapshot can still update the original streamed items.
      const isReplay =
        nextMessageId !== undefined && nextMessageId === state.currentAssistantMessageId;
      if (!isReplay) {
        state.assistantTextItems.clear();
        state.reasoningItems.clear();
        state.toolItemsByIndex.clear();
      }
      if (nextMessageId) state.currentAssistantMessageId = nextMessageId;
      else delete state.currentAssistantMessageId;
      return events;
    }

    if (type === "content_block_start") {
      const block = event.content_block as Record<string, unknown> | undefined;
      if (block?.type === "text") {
        const item = ensureTextItem(
          state,
          state.assistantTextItems,
          index,
          "assistant_message",
          events,
        );
        if (!item) return events;
        const text = typeof block.text === "string" ? block.text : "";
        if (text.length > 0) item.fallbackText = text;
        return events;
      }
      if (block?.type === "thinking") {
        ensureTextItem(state, state.reasoningItems, index, "reasoning", events);
        return events;
      }
      if (
        block?.type === "tool_use" ||
        block?.type === "server_tool_use" ||
        block?.type === "mcp_tool_use"
      ) {
        const toolName = typeof block.name === "string" ? block.name : "Tool";
        if (toolName === ASK_USER_QUESTION_TOOL_NAME) return events;
        const input =
          block.input && typeof block.input === "object" && !Array.isArray(block.input)
            ? (block.input as Record<string, unknown>)
            : {};
        const itemId = typeof block.id === "string" ? block.id : newItemId("tool");
        startToolItem(
          state,
          { ...createToolItemState({ itemId, toolName, input }), inputStreaming: true },
          index,
          events,
        );
        return events;
      }
      return events;
    }

    if (type === "content_block_delta") {
      const delta = event.delta as Record<string, unknown> | undefined;
      if (delta?.type === "text_delta") {
        const text = typeof delta.text === "string" ? delta.text : "";
        if (!text) return events;
        const item = ensureTextItem(
          state,
          state.assistantTextItems,
          index,
          "assistant_message",
          events,
        );
        if (!item) return events;
        item.emittedText = true;
        item.streamedText += text;
        if (item.messageId) state.streamedAssistantMessageIds.add(item.messageId);
        events.push({
          type: "content.delta",
          threadId: state.threadId,
          itemId: item.itemId,
          stream: "assistant_text",
          delta: text,
        });
        return events;
      }
      if (delta?.type === "thinking_delta") {
        const text = typeof delta.thinking === "string" ? delta.thinking : "";
        if (!text) return events;
        const item = ensureTextItem(state, state.reasoningItems, index, "reasoning", events);
        if (!item) return events;
        item.emittedText = true;
        events.push({
          type: "content.delta",
          threadId: state.threadId,
          itemId: item.itemId,
          stream: "reasoning_text",
          delta: text,
        });
        return events;
      }
      if (delta?.type === "input_json_delta") {
        const tool = state.toolItemsByIndex.get(index);
        const partial = typeof delta.partial_json === "string" ? delta.partial_json : "";
        if (!tool || !partial) return events;
        tool.partialInputJson += partial;
        const parsed = tryParseJsonRecord(tool.partialInputJson);
        // Plan/sub-agent inputs nest path-like keys inside arrays, so partial
        // top-level extraction would catch the wrong values. Wait for full parse.
        const allowPartial =
          tool.itemType !== "plan" && tool.itemType !== "tool_call" && !tool.planAggregatorRole;
        const partialFields =
          !parsed && allowPartial ? extractCompletedStringFields(tool.partialInputJson) : undefined;
        const nextInput = parsed
          ? parsed
          : partialFields && Object.keys(partialFields).length > 0
            ? { ...tool.input, ...partialFields }
            : undefined;
        if (!nextInput) return events;
        const fingerprint = inputFingerprint(nextInput);
        if (!fingerprint || fingerprint === tool.lastInputFingerprint) return events;
        tool.input = nextInput;
        tool.lastInputFingerprint = fingerprint;
        syncSubAgentModelProgress(tool);
        if (tool.planAggregatorRole) {
          events.push(...applyPlanAggregatorInput(state, tool));
          return events;
        }
        events.push({
          type: "item.updated",
          threadId: state.threadId,
          itemId: tool.itemId,
          payload: toolPayload(tool, "running"),
        });
        return events;
      }
      return events;
    }

    if (type === "content_block_stop") {
      const tool = state.toolItemsByIndex.get(index);
      if (tool) delete tool.inputStreaming;
      const assistant = state.assistantTextItems.get(index);
      if (assistant) completeTextItem(state, assistant, "assistant_text", events);
      const reasoning = state.reasoningItems.get(index);
      if (reasoning) completeTextItem(state, reasoning, "reasoning_text", events);
      return events;
    }
  }

  if (message.type === "assistant") {
    // Per-call spend for EVERY assistant API message — main-thread and
    // sub-agent (parent-attributed) alike — emitted here, exactly once, before
    // either rendering path. Never emitted from task_progress/task_notification
    // or result.usage: those would double-count sidechain calls.
    const usageSpentEvent =
      state.usageScope && readClaudeAssistantSpendTokens(message) !== undefined
        ? createClaudeUsageSpentEvent(state.threadId, message, state.usageScope.sample())
        : undefined;
    // The active goal's running total shares the exact same per-call spend —
    // accumulated here so goal tokens and Profile tokens can never diverge.
    const goalSpendEvent = accumulateActiveGoalAssistantSpend(state, message);
    // Sub-agent (parent-attributed) whole messages must not touch the shared
    // main-lane per-index maps — index 0 of a sub-agent message would collide
    // with the main thread's streaming block at index 0. Emit self-contained,
    // already-complete child items instead (tagParent attaches parentItemId).
    if (readParentToolUseId(message)) {
      const subAgentEvents = flushSubAgentAssistantMessage(message, state);
      return [usageSpentEvent, goalSpendEvent, ...subAgentEvents].filter(
        (event): event is RuntimeEvent => event !== undefined,
      );
    }
    if (usageSpentEvent) events.push(usageSpentEvent);
    if (goalSpendEvent) events.push(goalSpendEvent);
    const messageId = readClaudeAssistantMessageId(message.message);
    const skipTextSnapshot = messageId ? state.streamedAssistantMessageIds.has(messageId) : false;
    // Snapshot indexes can shift when non-text blocks are omitted, so correlate
    // text lanes by their order within Claude's stable assistant message id.
    const streamedTextItems = skipTextSnapshot
      ? [...state.assistantTextItems.entries()]
          .filter(([, item]) => item.messageId === messageId)
          .sort(([leftIndex], [rightIndex]) => leftIndex - rightIndex)
          .map(([, item]) => item)
      : [];
    let streamedTextItemIndex = 0;
    const content = (message.message as { content?: unknown }).content;
    if (Array.isArray(content)) {
      for (let blockIndex = 0; blockIndex < content.length; blockIndex += 1) {
        const block = content[blockIndex];
        if (!block || typeof block !== "object") continue;
        const obj = block as Record<string, unknown>;
        if (obj.type === "text" && typeof obj.text === "string") {
          if (skipTextSnapshot) {
            const streamedItem = streamedTextItems[streamedTextItemIndex];
            streamedTextItemIndex += 1;
            // A snapshot block without a streamed counterpart cannot occur —
            // the CLI's completed-message rewrite preserves text block count —
            // and a late snapshot re-delivered after a newer message reset the
            // frame keeps deduplicating to nothing.
            if (!streamedItem) continue;
            // An untransformed snapshot (no MessageDisplay hook) carries the
            // exact text that already streamed. Emitting it would persist
            // every ordinary Claude turn's full text twice (payload alongside
            // streams) and mark payloads authoritative that nothing rewrote.
            if (streamedItem.streamedText === obj.text) continue;
            // `displayAuthoritative` tells renderer-side readers this payload
            // (possibly rewritten by a MessageDisplay hook, possibly empty)
            // replaces the streamed text once the item completes.
            events.push({
              type: "item.updated",
              threadId: state.threadId,
              itemId: streamedItem.itemId,
              payload: {
                content: [{ kind: "text", text: obj.text }],
                displayAuthoritative: true,
              },
            });
            continue;
          }
          if (obj.text.length === 0) continue;
          const existing = state.assistantTextItems.get(blockIndex);
          if (existing?.completed) continue;
          const item = ensureTextItem(
            state,
            state.assistantTextItems,
            blockIndex,
            "assistant_message",
            events,
          );
          if (!item) continue;
          if (!item.emittedText) item.fallbackText = obj.text;
          completeTextItem(state, item, "assistant_text", events);
          continue;
        }
        if (obj.type === "thinking") {
          const text = extractText(obj);
          if (text.length === 0) continue;
          const existing = state.reasoningItems.get(blockIndex);
          if (existing?.completed) continue;
          const item = ensureTextItem(state, state.reasoningItems, blockIndex, "reasoning", events);
          if (!item) continue;
          if (!item.emittedText) item.fallbackText = text;
          completeTextItem(state, item, "reasoning_text", events);
          continue;
        }
        if (
          obj.type === "tool_use" ||
          obj.type === "server_tool_use" ||
          obj.type === "mcp_tool_use"
        ) {
          const toolName = typeof obj.name === "string" ? obj.name : "Tool";
          if (toolName === ASK_USER_QUESTION_TOOL_NAME) continue;
          const input =
            obj.input && typeof obj.input === "object" && !Array.isArray(obj.input)
              ? (obj.input as Record<string, unknown>)
              : {};
          const itemId = typeof obj.id === "string" ? obj.id : newItemId("tool");
          const existingTool = state.toolItemsById.get(itemId);
          if (existingTool) delete existingTool.inputStreaming;
          startToolItem(
            state,
            createToolItemState({ itemId, toolName, input }),
            blockIndex,
            events,
          );
        }
      }
    }
    return events;
  }

  if (message.type === "user") {
    const content = (message.message as { content?: unknown }).content;
    if (!Array.isArray(content)) return events;
    const toolResultCount = content.filter(
      (block) => (block as { type?: unknown } | null)?.type === "tool_result",
    ).length;
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const obj = block as Record<string, unknown>;
      if (obj.type !== "tool_result") continue;
      const toolUseId = typeof obj.tool_use_id === "string" ? obj.tool_use_id : undefined;
      if (!toolUseId) continue;
      const tool = state.toolItemsById.get(toolUseId);
      if (!tool) continue;
      const text = extractText(obj.content);
      const images = isUserAttachmentImageReadPayload({
        name: tool.toolName,
        args: tool.input,
      })
        ? []
        : extractToolResultImages(obj.content);
      const mcpResult = (message as { tool_use_result?: unknown }).tool_use_result;
      // The launch command/task category may only be provable here (a Bash
      // `backgroundTaskId` or a Monitor `taskId` in the typed result), while
      // the tool row still exists — do it before any completion path removes it.
      const resultTaskId = readBackgroundTaskResultId(tool, mcpResult);
      if (resultTaskId) {
        events.push(...recordBackgroundTaskToolMetadata(state, resultTaskId, tool));
      }
      const resourceResult =
        readMcpAppResource(mcpResult) || readToolVideoSources(mcpResult).length > 0
          ? mcpResult
          : readToolVideoSources({ content: obj.content }).length > 0
            ? { content: obj.content }
            : text;
      if (tool.toolName === "Workflow") {
        const workflow = workflowFromToolUseResult(
          (message as { tool_use_result?: unknown }).tool_use_result,
        );
        if (workflow) tool.workflow = workflow;
      }
      if (tool.planAggregatorRole) {
        if (tool.planAggregatorRole === "TaskCreate" && text.length > 0) {
          bindTaskCreateResult(state, tool, text);
        }
        // Aggregated tools don't emit per-call lifecycle events. Drop the
        // tracking entry so the index map stays small.
        state.toolItemsById.delete(toolUseId);
        for (const [idx, value] of state.toolItemsByIndex) {
          if (value.itemId === toolUseId) state.toolItemsByIndex.delete(idx);
        }
        continue;
      }
      // A background subagent's launch tool_result ("Async agent launched…")
      // arrives immediately while the subagent keeps running. Keep the parent
      // tool_call alive (running) instead of completing/deleting it — the
      // authoritative `task_notification` closes it later (applyTaskNotification).
      // A foreground launch (`is_backgrounded: false`) is different: its result
      // is its natural close, unless the structured AgentOutput says the tool
      // actually moved the run to the background before task_updated landed.
      const registeredTaskId = state.activeSubAgentToolToTask?.get(toolUseId);
      if (
        registeredTaskId &&
        tool.subAgentForeground === true &&
        isAsyncSubAgentLaunchResult(mcpResult)
      ) {
        delete tool.subAgentForeground;
      }
      if (registeredTaskId && tool.subAgentForeground === true) {
        state.activeSubAgentTaskToTool?.delete(registeredTaskId);
        state.activeSubAgentToolToTask?.delete(toolUseId);
        forgetSubAgentParentAlias(state, registeredTaskId);
      }
      if (registeredTaskId && tool.subAgentForeground !== true) {
        events.push({
          type: "item.updated",
          threadId: state.threadId,
          itemId: tool.itemId,
          payload: toolPayload(tool, "running"),
        });
        continue;
      }
      const isError = obj.is_error === true;
      if (tool.itemType === "file_change" && !isError) {
        const metadata = fileChangeMetadataFromToolResult(
          (message as { tool_use_result?: unknown }).tool_use_result,
          readFileChangePath(tool.input),
        );
        if (metadata) tool.fileChangeMetadata = metadata;
      }
      const stream =
        tool.itemType === "command_execution"
          ? "command_output"
          : tool.itemType === "file_change"
            ? "file_change_output"
            : undefined;
      if (stream && text.length > 0) {
        events.push({
          type: "content.delta",
          threadId: state.threadId,
          itemId: tool.itemId,
          stream,
          delta: text,
        });
      }
      events.push({
        type: "item.updated",
        threadId: state.threadId,
        itemId: tool.itemId,
        payload:
          hasToolCallPayload(tool.itemType) || tool.itemType === "file_change"
            ? toolPayload(tool, isError ? "error" : "success", resourceResult, images)
            : toolPayload(tool, isError ? "error" : "success"),
      });
      events.push({ type: "item.completed", threadId: state.threadId, itemId: tool.itemId });
      // `tool_use_result` is per message, so it only identifies a lone result.
      if (tool.itemType === "command_execution" && toolResultCount === 1) {
        events.push(
          ...bashEditDiffEvents(
            state,
            tool,
            mcpResult,
            (message as { tool_result_meta?: unknown }).tool_result_meta,
          ),
        );
      }
      state.toolItemsById.delete(toolUseId);
      state.subAgentChildToolItemIds?.delete(toolUseId);
      for (const [idx, value] of state.toolItemsByIndex) {
        if (value.itemId === toolUseId) state.toolItemsByIndex.delete(idx);
      }
    }
    return events;
  }

  if (message.type === "result") {
    const stateValue = options?.resultState ?? mapResultState(message);
    events.push(...closeClaudeOpenItems(state));
    if (stateValue === "failed") {
      const msg = extractResultErrorMessage(message) ?? "Claude turn failed.";
      events.push({ type: "error", threadId: state.threadId, message: msg });
    }
    events.push(...completeActiveGoalEvents(state, stateValue));
    if (state.currentTurnId) {
      events.push({
        type: "turn.completed",
        threadId: state.threadId,
        turnId: state.currentTurnId,
        state: stateValue,
      });
      delete state.currentTurnId;
    }
    return events;
  }

  if (message.type === "system" && message.subtype === "session_writes_lost") {
    const transcript = message.lost.includes("transcript");
    const globalConfig = message.lost.includes("global_config");
    if (transcript || globalConfig) {
      const data =
        transcript && globalConfig
          ? "session transcript and global configuration"
          : transcript
            ? "session transcript"
            : "global configuration";
      events.push({
        type: "warning",
        threadId: state.threadId,
        message: `Claude could not save its ${data} because the disk or disk quota is full. Free space before resuming.`,
        presentation: "notice",
      });
    }
    return events;
  }

  if (message.type === "system" && message.subtype === "task_started") {
    if (message.ambient === true) return [];
    events.push(...registerSubAgentTaskIfNeeded(message, state));
    events.push(...applyTaskLifecycle(message, state));
    events.push(...classifyBackgroundTaskLaunch(message, state));
    return events;
  }

  if (message.type === "system" && message.subtype === "task_progress") {
    events.push(...applyTaskLifecycle(message, state));
    return events;
  }

  if (message.type === "system" && message.subtype === "task_updated") {
    events.push(...applyTaskUpdated(message, state));
    return events;
  }

  if (message.type === "system" && message.subtype === "task_notification") {
    events.push(...applyTaskNotification(message, state));
    events.push(...forgetBackgroundTask(state, message.task_id));
    return events;
  }

  if (message.type === "system" && message.subtype === "background_tasks_changed") {
    return applyBackgroundTasksChanged(message, state);
  }

  if (message.type === "system" && message.subtype === "permission_denied") {
    return mapPermissionDenied(message, state);
  }

  if (message.type === "system" && message.subtype === "compact_boundary") {
    const existingItemId = state.currentCompactionItemId;
    const itemId = existingItemId ?? newItemId("compact");
    delete state.currentCompactionItemId;
    const metadata = (message as { compact_metadata?: unknown }).compact_metadata;
    const payload = {
      name: "ContextCompaction",
      status: "success" as const,
      ...(metadata && typeof metadata === "object" ? { args: metadata } : {}),
    };
    if (!existingItemId) {
      events.push({
        type: "item.started",
        threadId: state.threadId,
        itemId,
        itemType: "tool_call",
        payload,
      });
    }
    events.push({
      type: "item.completed",
      threadId: state.threadId,
      itemId,
      payload,
    });
    const contextUsage = contextUsageFromCompactionMetadata(state.threadId, metadata);
    if (contextUsage) events.push(contextUsage);
    return events;
  }

  if (message.type === "system" && message.subtype === "local_command_output") {
    const itemId = newItemId("asst");
    events.push({
      type: "item.started",
      threadId: state.threadId,
      itemId,
      itemType: "assistant_message",
    });
    events.push({
      type: "content.delta",
      threadId: state.threadId,
      itemId,
      stream: "assistant_text",
      delta: message.content,
    });
    events.push({ type: "item.completed", threadId: state.threadId, itemId });
  }

  return events;
}

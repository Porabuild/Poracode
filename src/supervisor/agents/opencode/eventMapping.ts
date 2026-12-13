import { OpenCodeOperations } from "./operations";
/**
 * OpenCode (V2 HTTP API) → canonical RuntimeEvent mapper.
 *
 * Translates the shared SSE stream of the `opencode serve` sidecar into
 * Poracode's canonical chat events. Mirrors the role of OpenCode 1's
 * `sdkCanonicalMapping` for the V2 event vocabulary, which streams per-part
 * lifecycle events (`session.text.started/delta/ended`, `session.reasoning.*`,
 * `session.tool.*`) instead of V1's full part snapshots.
 *
 * Reconciliation note: V2 restarts `ordinal` per assistant message, so stream
 * state is keyed by `(assistantMessageID, ordinal)` on a per-message record
 * instead of one flat map. The beta server can also deliver events out of
 * order (an `ended` without a `started`, a result for a call that never
 * streamed input); every handler tolerates that by lazily creating the state
 * it needs or dropping what can't be represented — never by throwing.
 *
 * The mapper is fed by the session (`mapOpenCodeEvent`); it does not
 * subscribe to anything itself.
 */

import { OpenCodeCompaction } from "./compaction";
import { OPENCODE_NATIVE_GOAL_CHANGED_EVENT, OpenCodeGoals } from "./goals";
import type { PromptSegment, RuntimeEvent } from "@/shared/contracts";
import { buildPromptContentBlocks } from "@/shared/promptContent";
import {
  createContextUsageEvent,
  newItemId,
  readNonNegativeInteger,
  usageFromTokenCounts,
} from "../contextUsage";
import type { V2Event } from "./clientTypes";
import {
  applyOpenCodeToolContent,
  applyOpenCodeToolMetadata,
  createOpenCodeToolItem,
  openCodeToolPayload,
  readOpenCodeToolProgress,
  type OpenCodeToolItemState,
} from "./toolPayload";
import {
  classifyOpenCodePermissionType,
  openCodeFormPayload,
  openCodeFormRequestId,
  openCodePermissionPayload,
  openCodePermissionRequestId,
} from "./requestPayloads";
import { parseOpenCodeJsonRecord, readOpenCodeRecord } from "./readers";

/** Session id carried by an event's `data` payload (or a form/job's nested payload). */
export function readOpenCodeEventSessionID(event: V2Event): string | undefined {
  const data = event.data as
    | { sessionID?: unknown; form?: { sessionID?: unknown }; info?: { sessionID?: unknown } }
    | undefined;
  if (data === undefined || data === null) return undefined;
  if (typeof data.sessionID === "string" && data.sessionID.length > 0) return data.sessionID;
  const form = data.form;
  if (
    form &&
    typeof form === "object" &&
    typeof form.sessionID === "string" &&
    form.sessionID.length > 0
  ) {
    return form.sessionID;
  }
  const info = data.info;
  if (
    info &&
    typeof info === "object" &&
    typeof info.sessionID === "string" &&
    info.sessionID.length > 0
  ) {
    return info.sessionID;
  }
  return undefined;
}

interface OpenCodeStreamItemState {
  itemId: string;
  /** True once the row's `item.started` has been emitted. */
  announced: boolean;
  completed?: boolean;
  /** Text already forwarded as canonical content deltas. */
  emitted: string;
}

/** Live mapping state for one assistant message (one V2 step). */
export interface OpenCodeAssistantMessageState {
  /** Canonical assistant_message row; minted on the message's first text. */
  assistantItemId: string | undefined;
  /** Server-attributed model identifier from `session.step.started`, when present. */
  model: string | undefined;
  /** V2 restarts `ordinal` per message — hence per-message stream maps. */
  text: Map<number, OpenCodeStreamItemState>;
  reasoning: Map<number, OpenCodeStreamItemState>;
  /** Keyed by the V2 tool call id (stable across input/call/result events). */
  tools: Map<string, OpenCodeToolItemState>;
}

export interface OpenCodeMapperState {
  threadId: string;
  compaction: OpenCodeCompaction;
  operations: OpenCodeOperations;
  goals: OpenCodeGoals;
  /** Provider session this mapper filters events for. Set once by the session. */
  sessionID: string | null;
  /** AssistantMessageID → live message state. */
  messages: Map<string, OpenCodeAssistantMessageState>;
  completedMessages: Set<string>;
  /**
   * User-message item ids the chat pane has already painted (the runtime's
   * optimistic `startTurn` paint, or this session's own steer paint). The
   * matching `session.inbox.enqueued` consumes the head so the server echo
   * never opens a duplicate user row.
   */
  pendingUserMessageItemIds: string[];
  /** Inbox id → canonical user item id, for bookkeeping after the echo. */
  userItems: Map<string, string>;
  /** True between an accepted prompt and the turn's terminal execution event. */
  turnActive: boolean;
  turnCount: number;
  /** Canonical turn id of the open turn; mirrors `turnActive`. */
  turnId: string | undefined;
  /**
   * Context window (`limit.context`) of the session's current model, in tokens.
   * V2 reports token counts but never the window they fill, so the session
   * supplies it from the catalog and every usage sample carries its own window.
   */
  contextWindowTokens: number | undefined;
  /** True when the mapped session was freshly created (usage baseline 0). */
  usageScopeFresh: boolean;
  /** True once a `usage.spent` sample marked the scope as no longer fresh. */
  usageScopeSampled: boolean;
  /** Assistant message ids that already emitted `usage.spent` (exact-once). */
  usageSpentMessages: Set<string>;
  /** Message of the last error row, so one failure never paints twice. */
  lastEmittedErrorMessage: string | undefined;
}

export function createOpenCodeMapperState(threadId: string): OpenCodeMapperState {
  return {
    threadId,
    compaction: new OpenCodeCompaction(threadId),
    operations: new OpenCodeOperations(threadId),
    goals: new OpenCodeGoals(threadId),
    sessionID: null,
    messages: new Map(),
    completedMessages: new Set(),
    pendingUserMessageItemIds: [],
    userItems: new Map(),
    turnActive: false,
    turnCount: 0,
    turnId: undefined,
    contextWindowTokens: undefined,
    usageScopeFresh: false,
    usageScopeSampled: false,
    usageSpentMessages: new Set(),
    lastEmittedErrorMessage: undefined,
  };
}

/**
 * Record the provider session id once `openThread` has resolved. `fresh`
 * marks a session created new (vs resumed) — its first token sample counts in
 * full instead of establishing a baseline.
 */
export function setOpenCodeSessionId(
  state: OpenCodeMapperState,
  sessionID: string,
  options?: { fresh?: boolean },
): void {
  state.sessionID = sessionID;
  state.usageScopeFresh = options?.fresh === true;
  state.usageScopeSampled = false;
}

/**
 * Publish the session model's context window.
 *
 * Emits a window-only `context.updated` when the value changes. The renderer
 * prefers a reported window over the configured one, so announcing the model's
 * own value is how a thread that arrived from another provider stops showing the
 * window that provider reported (a handoff never clears that row). Per-step
 * samples carry the value from then on. Passing `undefined` only forgets the
 * in-memory value — the merge-sticky usage row keeps the last reported window
 * until a later announcement replaces it.
 */
export function setOpenCodeContextWindowTokens(
  state: OpenCodeMapperState,
  tokens: number | undefined,
): RuntimeEvent[] {
  if (tokens === state.contextWindowTokens) return [];
  state.contextWindowTokens = tokens;
  if (tokens === undefined) return [];
  const event = createContextUsageEvent(state.threadId, { maxTokens: tokens });
  return event ? [event] : [];
}

/** True when the session may hand the event to this mapper. */
export function isOpenCodeEventForSession(event: V2Event, state: OpenCodeMapperState): boolean {
  const sessionID = readOpenCodeEventSessionID(event);
  return sessionID !== undefined && sessionID === state.sessionID;
}

// ── Lifecycle ─────────────────────────────────────────────────────────

/**
 * Close every open item and settle the open turn as `interrupted`. Used by
 * `forceCompleteTurn` and disposal — the same invariants as OpenCode 1's
 * `closeOpenItems`, so a disposed session can never leave a row stuck on
 * "running".
 */
export function closeOpenCodeItems(state: OpenCodeMapperState): RuntimeEvent[] {
  const events = [
    ...state.operations.close(),
    ...state.compaction.close(),
    ...closeOpenCodeMessages(state),
  ];
  if (state.turnActive) events.push(...settleOpenCodeTurn(state, "interrupted"));
  state.pendingUserMessageItemIds.length = 0;
  return events;
}

/** Close and forget every tracked assistant message. */
function closeOpenCodeMessages(state: OpenCodeMapperState): RuntimeEvent[] {
  const events: RuntimeEvent[] = [];
  for (const [id, message] of state.messages) {
    state.completedMessages.add(id);
    events.push(...closeOpenCodeMessage(state, message));
  }
  state.messages.clear();
  return events;
}

/**
 * Defensive settle for a turn whose terminal execution event never arrived
 * (beta tolerance). The session calls it when the server reports the session
 * idle while the mapper still shows a turn open.
 */
export function settleOpenCodeTurnIfActive(
  state: OpenCodeMapperState,
  outcome: "completed" | "failed" | "interrupted" = "completed",
): RuntimeEvent[] {
  if (!state.turnActive) return [];
  return [
    ...state.compaction.close(),
    ...closeOpenCodeMessages(state),
    ...settleOpenCodeTurn(state, outcome),
  ];
}

/** Close a message's open content rows and emit the events that close them. */
function closeOpenCodeMessage(
  state: OpenCodeMapperState,
  message: OpenCodeAssistantMessageState,
): RuntimeEvent[] {
  const events: RuntimeEvent[] = [];
  for (const [, stream] of message.reasoning) {
    if (!stream.completed)
      events.push({ type: "item.completed", threadId: state.threadId, itemId: stream.itemId });
  }
  message.reasoning.clear();
  for (const [, tool] of message.tools) {
    if (tool.status !== "running") continue;
    tool.status = "error";
    tool.errorMessage = "Tool execution ended without a result.";
    events.push({
      type: "item.completed",
      threadId: state.threadId,
      itemId: tool.itemId,
      payload: openCodeToolPayload(tool),
    });
  }
  if (message.assistantItemId) {
    events.push({
      type: "item.completed",
      threadId: state.threadId,
      itemId: message.assistantItemId,
    });
    message.assistantItemId = undefined;
  }
  message.text.clear();
  return events;
}

function settleOpenCodeTurn(
  state: OpenCodeMapperState,
  outcome: "completed" | "failed" | "interrupted",
): RuntimeEvent[] {
  state.turnActive = false;
  const turnId = state.turnId ?? `opencode-${state.sessionID ?? "unknown"}`;
  state.turnId = undefined;
  // A settled turn releases the error dedup key: an identical message in the
  // NEXT turn is a new failure, not a replay of this one.
  state.lastEmittedErrorMessage = undefined;
  return [{ type: "turn.completed", threadId: state.threadId, turnId, state: outcome }];
}

// ── Steer paint ───────────────────────────────────────────────────────

/**
 * Paint the user's steer message onto a turn that is already in flight.
 *
 * Emits no `turn.started` and resets no mapper state: the running turn keeps
 * its lifecycle and its streamed items, and the V2 server merges the message
 * into the live execution itself (see the session's `steerTurn`).
 */
export function steerOpenCodeTurn(
  state: OpenCodeMapperState,
  prompt: string,
  segments: PromptSegment[] | undefined,
  userMessageItemId?: string,
): RuntimeEvent[] {
  const itemId = userMessageItemId ?? newItemId("user");
  return [
    {
      type: "item.started",
      threadId: state.threadId,
      itemId,
      itemType: "user_message",
      payload: { content: buildPromptContentBlocks(prompt, segments) },
    },
    { type: "item.completed", threadId: state.threadId, itemId },
  ];
}

// ── Dispatcher ────────────────────────────────────────────────────────

/**
 * Map a single OpenCode SSE event to canonical RuntimeEvents. Returns an
 * empty array for events with no chat-row equivalent; unknown event types
 * (the beta stream grows freely) fall through without error.
 */
export function mapOpenCodeEvent(event: V2Event, state: OpenCodeMapperState): RuntimeEvent[] {
  if (!isOpenCodeEventForSession(event, state)) return [];
  const messageID = (event.data as { assistantMessageID?: string }).assistantMessageID;
  if (messageID && state.completedMessages.has(messageID)) {
    return event.type === "session.step.ended"
      ? openCodeContextUsageEvents(state, event.data.tokens)
      : [];
  }
  const operation = state.operations.map(event);
  if (operation) return operation;
  const compactionEvents = state.compaction.map(event);
  if (compactionEvents) return compactionEvents;

  // The built-in goal plugin publishes every goal write on the shared stream.
  if (event.type === OPENCODE_NATIVE_GOAL_CHANGED_EVENT) {
    const data = readOpenCodeRecord(event.data);
    if (!data || !Object.hasOwn(data, "goal")) return [];
    return state.goals.mapNative(data.goal, readOpenCodeEventSessionID(event) ?? "");
  }

  switch (event.type) {
    // ── Turn lifecycle ──────────────────────────────────────────────────
    case "session.execution.started": {
      state.turnCount += 1;
      state.turnId = `opencode-${state.sessionID}-${state.turnCount}`;
      state.turnActive = true;
      state.lastEmittedErrorMessage = undefined;
      return [{ type: "turn.started", threadId: state.threadId, turnId: state.turnId }];
    }
    case "session.execution.succeeded":
      return settleTurn(state, "completed");
    case "session.execution.failed": {
      // Dedup against the turn's earlier rows BEFORE settling: the settle
      // releases the turn's error key for the next turn.
      const errorEvents = openCodeErrorEvents(state, readSessionError(event.data.error));
      return [...settleTurn(state, "failed"), ...errorEvents];
    }
    case "session.execution.interrupted":
      return settleTurn(state, "interrupted");

    // ── Steps (assistant messages) ──────────────────────────────────────
    case "session.step.started": {
      const message = ensureOpenCodeMessageState(state, event.data.assistantMessageID);
      const stepModel = readOpenCodeStepModel((event.data as { model?: unknown }).model);
      if (stepModel) message.model = stepModel;
      return [];
    }
    case "session.step.ended":
      return closeOpenCodeStep(
        state,
        event.data.assistantMessageID,
        event.data.tokens,
        event.data.cost,
      );
    case "session.step.failed": {
      const events = closeOpenCodeStep(state, event.data.assistantMessageID);
      // An aborted step was cut short on purpose (the user's Stop, a declined
      // tool call) — a normal stop, not a fault. The execution-level event
      // that follows owns the turn's outcome, so no error row is painted.
      if (isOpenCodeAbortError(event.data.error)) return events;
      return [...events, ...openCodeErrorEvents(state, readSessionError(event.data.error))];
    }

    // ── Assistant text ──────────────────────────────────────────────────
    case "session.text.started":
      ensureOpenCodeStream(state, event.data.assistantMessageID, "text", event.data.ordinal);
      return [];
    case "session.text.delta":
      return appendOpenCodeStreamDelta(
        state,
        event.data.assistantMessageID,
        "text",
        event.data.ordinal,
        event.data.delta,
      );
    case "session.text.ended":
      return settleOpenCodeStream(
        state,
        event.data.assistantMessageID,
        "text",
        event.data.ordinal,
        event.data.text,
      );

    // ── Reasoning ───────────────────────────────────────────────────────
    case "session.reasoning.started":
      ensureOpenCodeStream(state, event.data.assistantMessageID, "reasoning", event.data.ordinal);
      return [];
    case "session.reasoning.delta":
      return appendOpenCodeStreamDelta(
        state,
        event.data.assistantMessageID,
        "reasoning",
        event.data.ordinal,
        event.data.delta,
      );
    case "session.reasoning.ended": {
      const events = settleOpenCodeStream(
        state,
        event.data.assistantMessageID,
        "reasoning",
        event.data.ordinal,
        event.data.text,
      );
      // A finished reasoning block must not stay in the renderer's "Thinking"
      // state — the stream's terminal event is also its close.
      const message = state.messages.get(event.data.assistantMessageID);
      const stream = message?.reasoning.get(event.data.ordinal);
      if (message && stream) {
        if (!stream.completed)
          events.push({ type: "item.completed", threadId: state.threadId, itemId: stream.itemId });
        stream.completed = true;
      }
      return events;
    }

    // ── Tools ───────────────────────────────────────────────────────────
    case "session.tool.input.started": {
      const message = ensureOpenCodeMessageState(state, event.data.assistantMessageID);
      const tool = ensureOpenCodeToolItem(message, event.data.id, event.data.name);
      return tool.announced ? [] : [openCodeToolItemStarted(state, tool)];
    }
    case "session.tool.input.delta": {
      const tool = findOpenCodeTool(state, event.data.assistantMessageID, event.data.id);
      if (!tool) return [];
      tool.inputText += event.data.delta;
      return [];
    }
    case "session.tool.input.ended": {
      const message = ensureOpenCodeMessageState(state, event.data.assistantMessageID);
      const tool = ensureOpenCodeToolItem(message, event.data.id);
      tool.inputText = event.data.text;
      tool.input = parseOpenCodeJsonRecord(event.data.text) ?? tool.input;
      return [openCodeToolItemUpdate(state, tool)];
    }
    case "session.tool.called": {
      const message = ensureOpenCodeMessageState(state, event.data.assistantMessageID);
      const tool = ensureOpenCodeToolItem(message, event.data.id);
      tool.input = readOpenCodeRecord(event.data.input) ?? tool.input;
      return [openCodeToolItemUpdate(state, tool)];
    }
    case "session.tool.progress": {
      const tool = findOpenCodeTool(state, event.data.assistantMessageID, event.data.id);
      const progress = readOpenCodeToolProgress(event.data.metadata);
      if (!tool || !progress) return [];
      tool.progress = { ...tool.progress, ...progress };
      return [openCodeToolItemUpdate(state, tool)];
    }
    case "session.tool.success": {
      const message = ensureOpenCodeMessageState(state, event.data.assistantMessageID);
      const tool = ensureOpenCodeToolItem(message, event.data.id);
      // A subagent launch row keeps the outcome of the run it tracked. Stream
      // recovery replays the call's own success, which must not overwrite it.
      if (tool.subAgentStatus === undefined) {
        tool.status = "success";
        applyOpenCodeToolContent(tool, event.data.content);
        applyOpenCodeToolMetadata(tool, event.data.metadata);
      }
      return [
        openCodeToolItemUpdate(state, tool),
        openCodeToolItemCompleted(state, tool),
        ...state.goals.toolResult(tool.name, tool.result, event.data.sessionID),
      ];
    }
    case "session.tool.failed": {
      const message = ensureOpenCodeMessageState(state, event.data.assistantMessageID);
      const tool = ensureOpenCodeToolItem(message, event.data.id);
      tool.status = "error";
      tool.errorMessage = readSessionError(event.data.error);
      applyOpenCodeToolContent(tool, event.data.content);
      applyOpenCodeToolMetadata(tool, event.data.metadata);
      return [openCodeToolItemUpdate(state, tool), openCodeToolItemCompleted(state, tool)];
    }

    // ── Usage ───────────────────────────────────────────────────────────
    case "session.usage.updated":
      // These are cumulative session totals, not the current context window.
      // Per-step samples below include the prompt/cache/output for one request.
      return [];

    // ── User messages ───────────────────────────────────────────────────
    case "session.inbox.enqueued": {
      const item = event.data.item;
      if (item.type !== "user") return [];
      const optimistic = state.pendingUserMessageItemIds.shift();
      if (optimistic) {
        // The renderer already painted this prompt (startTurn's optimistic
        // paint or a steer paint) — keep the id pairing, emit nothing.
        state.userItems.set(event.data.inboxID, optimistic);
        return [];
      }
      const itemId = newItemId("user");
      state.userItems.set(event.data.inboxID, itemId);
      return [
        {
          type: "item.started",
          threadId: state.threadId,
          itemId,
          itemType: "user_message",
          payload: { content: buildPromptContentBlocks(item.payload.text) },
        },
        { type: "item.completed", threadId: state.threadId, itemId },
      ];
    }

    // ── Server requests ─────────────────────────────────────────────────
    case "permission.asked":
      return [
        {
          type: "request.opened",
          threadId: state.threadId,
          requestId: openCodePermissionRequestId(event.data.id),
          requestType: classifyOpenCodePermissionType(event.data.action),
          payload: openCodePermissionPayload(event.data),
        },
      ];
    case "permission.replied":
      return [
        {
          type: "request.resolved",
          threadId: state.threadId,
          requestId: openCodePermissionRequestId(event.data.requestID),
          outcome: event.data.reply === "reject" ? "declined" : "accepted",
        },
      ];
    case "form.created":
      return [
        {
          type: "request.opened",
          threadId: state.threadId,
          requestId: openCodeFormRequestId(event.data.form.id),
          requestType: "tool_user_input",
          payload: openCodeFormPayload(event.data.form),
        },
      ];
    case "form.replied":
      return [
        {
          type: "request.resolved",
          threadId: state.threadId,
          requestId: openCodeFormRequestId(event.data.id),
          outcome: "answered",
        },
      ];
    case "form.cancelled":
      return [
        {
          type: "request.resolved",
          threadId: state.threadId,
          requestId: openCodeFormRequestId(event.data.id),
          outcome: "cancelled",
        },
      ];

    // ── Retries / provider errors ───────────────────────────────────────
    case "session.retry.scheduled":
      // A scheduled retry is still active work. It must not create an error
      // row or consume the dedup key for a later final failure of the same cause.
      return [
        { type: "warning", threadId: state.threadId, message: readSessionError(event.data.error) },
      ];

    // Intentionally not surfaced (no chat-row equivalent; covered elsewhere):
    // - session.created/renamed/deleted/idle/status/viewed (session chrome;
    //   thread status is driven by the session class),
    // - session.model.selected / session.agent.selected (config is applied by
    //   the session, never read back),
    // - session.instructions.updated / session.step.streamed (transport
    //   progress markers),
    // - session.revert.* / session.synthetic (provider context bookkeeping),
    // - session.execution.failed / session.step.failed error text rides the
    //   same failure row emitted above (one crash, one row),
    // - catalog/config/command/skill/agent/plugin/mcp/vcs/pty/shell/worktree/
    //   project/filesystem/credential/installation/websearch/tui/rpc/
    //   server.connected (provider and environment chrome, not chat).
    default:
      return [];
  }
}

/** Close a turn's rows, then settle the turn lifecycle itself. */
function settleTurn(
  state: OpenCodeMapperState,
  outcome: "completed" | "failed" | "interrupted",
): RuntimeEvent[] {
  return [
    ...state.compaction.close(),
    ...closeOpenCodeMessages(state),
    ...settleOpenCodeTurn(state, outcome),
  ];
}

// ── Stream helpers (assistant text / reasoning) ───────────────────────

function createOpenCodeMessageState(): OpenCodeAssistantMessageState {
  return {
    assistantItemId: undefined,
    model: undefined,
    text: new Map(),
    reasoning: new Map(),
    tools: new Map(),
  };
}

function readOpenCodeStepModel(value: unknown): string | undefined {
  const record = readOpenCodeRecord(value);
  const id =
    typeof record?.id === "string" && record.id.trim().length > 0 ? record.id.trim() : undefined;
  if (!id) return undefined;
  const providerID =
    typeof record?.providerID === "string" && record.providerID.trim().length > 0
      ? record.providerID.trim()
      : undefined;
  return providerID ? `${providerID}/${id}` : id;
}

function ensureOpenCodeMessageState(
  state: OpenCodeMapperState,
  messageID: string,
): OpenCodeAssistantMessageState {
  const existing = state.messages.get(messageID);
  if (existing) return existing;
  const created = createOpenCodeMessageState();
  state.messages.set(messageID, created);
  return created;
}

/**
 * Mint the message's assistant row on its first text. Rows are announced
 * lazily so steps that only run tools never open an empty assistant bubble.
 */
function ensureOpenCodeAssistantItem(message: OpenCodeAssistantMessageState): {
  itemId: string;
  announce: boolean;
} {
  if (message.assistantItemId) return { itemId: message.assistantItemId, announce: false };
  const itemId = newItemId("asst");
  message.assistantItemId = itemId;
  return { itemId, announce: true };
}

type OpenCodeStreamKind = "text" | "reasoning";

function ensureOpenCodeStream(
  state: OpenCodeMapperState,
  messageID: string,
  kind: OpenCodeStreamKind,
  ordinal: number,
): OpenCodeStreamItemState {
  const message = ensureOpenCodeMessageState(state, messageID);
  const streams = kind === "text" ? message.text : message.reasoning;
  const existing = streams.get(ordinal);
  if (existing) return existing;
  const stream: OpenCodeStreamItemState = {
    itemId: newItemId(kind === "text" ? "asst" : "reason"),
    announced: false,
    emitted: "",
  };
  streams.set(ordinal, stream);
  return stream;
}

function findOpenCodeStream(
  state: OpenCodeMapperState,
  messageID: string,
  kind: OpenCodeStreamKind,
  ordinal: number,
): { message: OpenCodeAssistantMessageState; stream: OpenCodeStreamItemState } | undefined {
  const message = state.messages.get(messageID);
  const stream = message?.[kind].get(ordinal);
  return message && stream ? { message, stream } : undefined;
}

/**
 * Append an incremental delta. A delta that outpaces its `started` event
 * (beta reordering) still opens the rows it feeds, so text is never dropped.
 */
function appendOpenCodeStreamDelta(
  state: OpenCodeMapperState,
  messageID: string,
  kind: OpenCodeStreamKind,
  ordinal: number,
  delta: string,
): RuntimeEvent[] {
  if (delta.length === 0) return [];
  const message = ensureOpenCodeMessageState(state, messageID);
  const stream = ensureOpenCodeStream(state, messageID, kind, ordinal);
  stream.emitted += delta;
  return openCodeStreamDeltaEvents(state, message, kind, stream, delta);
}

/**
 * Reconcile a stream's final text with what we already streamed. `ended`
 * carries the authoritative full text; when it diverges from the accumulated
 * deltas we emit the missing tail (or nothing when they agree).
 */
function settleOpenCodeStream(
  state: OpenCodeMapperState,
  messageID: string,
  kind: OpenCodeStreamKind,
  ordinal: number,
  text: string,
): RuntimeEvent[] {
  const known = findOpenCodeStream(state, messageID, kind, ordinal);
  const message = known?.message ?? ensureOpenCodeMessageState(state, messageID);
  const stream = known?.stream ?? ensureOpenCodeStream(state, messageID, kind, ordinal);
  if (!text.startsWith(stream.emitted)) {
    stream.emitted = text;
    const opening = openCodeStreamDeltaEvents(state, message, kind, stream, "");
    const content =
      kind === "text"
        ? [...message.text.entries()]
            .sort(([a], [b]) => a - b)
            .map(([, part]) => part.emitted)
            .join("")
        : text;
    return [
      ...opening,
      {
        type: "content.delta",
        threadId: state.threadId,
        itemId: kind === "text" ? message.assistantItemId! : stream.itemId,
        stream: kind === "text" ? "assistant_text" : "reasoning_text",
        delta: content,
        replace: true,
      },
    ];
  }
  const tail = text.slice(stream.emitted.length);
  if (!tail) return [];
  stream.emitted = text;
  return openCodeStreamDeltaEvents(state, message, kind, stream, tail);
}

/**
 * Emit a content delta, opening the row it feeds when that row has never been
 * announced (an assistant message's row is shared by all its text ordinals,
 * so only the first text touch announces it).
 */
function openCodeStreamDeltaEvents(
  state: OpenCodeMapperState,
  message: OpenCodeAssistantMessageState,
  kind: OpenCodeStreamKind,
  stream: OpenCodeStreamItemState,
  delta: string,
): RuntimeEvent[] {
  if (kind === "reasoning") {
    const events: RuntimeEvent[] = [];
    if (!stream.announced) {
      stream.announced = true;
      events.push({
        type: "item.started",
        threadId: state.threadId,
        itemId: stream.itemId,
        itemType: "reasoning",
      });
    }
    events.push({
      type: "content.delta",
      threadId: state.threadId,
      itemId: stream.itemId,
      stream: "reasoning_text",
      delta,
    });
    return events;
  }
  const item = ensureOpenCodeAssistantItem(message);
  return [
    ...(item.announce
      ? [
          {
            type: "item.started" as const,
            threadId: state.threadId,
            itemId: item.itemId,
            itemType: "assistant_message" as const,
          },
        ]
      : []),
    {
      type: "content.delta",
      threadId: state.threadId,
      itemId: item.itemId,
      stream: "assistant_text",
      delta,
    },
  ];
}

// ── Tool helpers ──────────────────────────────────────────────────────

function findOpenCodeTool(
  state: OpenCodeMapperState,
  messageID: string,
  toolID: string,
): OpenCodeToolItemState | undefined {
  return state.messages.get(messageID)?.tools.get(toolID);
}

function ensureOpenCodeToolItem(
  message: OpenCodeAssistantMessageState,
  toolID: string,
  name?: string,
): OpenCodeToolItemState {
  const existing = message.tools.get(toolID);
  if (existing) {
    if (name && existing.name !== name) existing.name = name;
    return existing;
  }
  const created = createOpenCodeToolItem(newItemId("tool"), name ?? "tool");
  message.tools.set(toolID, created);
  return created;
}

function openCodeToolItemStarted(
  state: OpenCodeMapperState,
  tool: OpenCodeToolItemState,
): RuntimeEvent {
  tool.announced = true;
  return {
    type: "item.started",
    threadId: state.threadId,
    itemId: tool.itemId,
    itemType: tool.itemType,
    payload: openCodeToolPayload(tool),
  };
}

function openCodeToolItemUpdate(
  state: OpenCodeMapperState,
  tool: OpenCodeToolItemState,
): RuntimeEvent {
  // Late events for a call that never streamed input still need a row.
  if (!tool.announced) return openCodeToolItemStarted(state, tool);
  return {
    type: "item.updated",
    threadId: state.threadId,
    itemId: tool.itemId,
    payload: openCodeToolPayload(tool),
  };
}

function openCodeToolItemCompleted(
  state: OpenCodeMapperState,
  tool: OpenCodeToolItemState,
): RuntimeEvent {
  if (!tool.announced) {
    // Keep first sight of the row atomic: the renderer learns the item type
    // from `item.started`, so a late result may not skip straight to closing.
    return openCodeToolItemStarted(state, tool);
  }
  return {
    type: "item.completed",
    threadId: state.threadId,
    itemId: tool.itemId,
    payload: openCodeToolPayload(tool),
  };
}

// ── Usage helpers ─────────────────────────────────────────────────────

function openCodeContextUsageEvents(state: OpenCodeMapperState, tokens: unknown): RuntimeEvent[] {
  const usage = usageFromTokenCounts({
    inputTokens: readOpenCodeTokenField(tokens, "input"),
    outputTokens: readOpenCodeTokenField(tokens, "output"),
    thoughtTokens: readOpenCodeTokenField(tokens, "reasoning"),
    cachedReadTokens: readOpenCodeCacheField(tokens, "read"),
    cachedWriteTokens: readOpenCodeCacheField(tokens, "write"),
    ...(state.contextWindowTokens !== undefined ? { maxTokens: state.contextWindowTokens } : {}),
  });
  const event = createContextUsageEvent(state.threadId, usage);
  return event ? [event] : [];
}

function readOpenCodeTokenField(tokens: unknown, key: string): number | undefined {
  return readNonNegativeInteger(readOpenCodeRecord(tokens)?.[key]);
}

function readOpenCodeCacheField(tokens: unknown, key: string): number | undefined {
  return readNonNegativeInteger(readOpenCodeRecord(readOpenCodeRecord(tokens)?.cache)?.[key]);
}

/**
 * Per-call `usage.spent` for a finished step, keyed by the assistant message
 * id so replays stay exact-once. The context dock is fed separately by
 * {@link openCodeContextUsageEvents}.
 */
function openCodeUsageSpentEvents(
  state: OpenCodeMapperState,
  messageID: string,
  tokens: unknown,
  cost: number | undefined,
  model?: string,
): RuntimeEvent[] {
  if (state.usageSpentMessages.has(messageID)) return [];
  const buckets = [
    readOpenCodeTokenField(tokens, "input"),
    readOpenCodeTokenField(tokens, "output"),
    readOpenCodeTokenField(tokens, "reasoning"),
    readOpenCodeCacheField(tokens, "read"),
    readOpenCodeCacheField(tokens, "write"),
  ];
  if (buckets.every((bucket) => bucket === undefined)) return [];
  const counter = buckets.reduce<number>((total, bucket) => total + (bucket ?? 0), 0);
  state.usageSpentMessages.add(messageID);
  state.usageScopeSampled = true;
  return [
    {
      type: "usage.spent",
      threadId: state.threadId,
      usage: {
        counterKind: "per-call",
        counter,
        ...(model ? { model } : {}),
        ...(cost !== undefined && Number.isFinite(cost) && cost >= 0
          ? { cost: { amount: cost, currency: "USD" } }
          : {}),
        ...(buckets.every((bucket) => bucket !== undefined)
          ? {
              tokens: {
                input: buckets[0]!,
                output: buckets[1]! + buckets[2]!,
                cacheRead: buckets[3]!,
                cacheWrite: buckets[4]!,
              },
            }
          : {}),
        scopeId: state.sessionID ?? "unknown",
        epoch: 0,
        ...(state.usageScopeFresh ? { fresh: true } : {}),
        sampleId: messageID,
      },
    },
  ];
}

/** Close one step: settle its rows and report the step's final token usage. */
function closeOpenCodeStep(
  state: OpenCodeMapperState,
  messageID: string,
  tokens?: unknown,
  cost?: number,
): RuntimeEvent[] {
  const message = state.messages.get(messageID);
  const model = message?.model;
  const events = message ? closeOpenCodeMessage(state, message) : [];
  if (message) state.messages.delete(messageID);
  state.completedMessages.add(messageID);
  if (tokens !== undefined && tokens !== null) {
    events.push(...openCodeContextUsageEvents(state, tokens));
    events.push(...openCodeUsageSpentEvents(state, messageID, tokens, cost, model));
  }
  return events;
}

// ── Error helpers ─────────────────────────────────────────────────────

export function readSessionError(error: unknown): string {
  if (typeof error === "string" && error.length > 0) return error;
  const record = readOpenCodeRecord(error);
  if (!record) return "OpenCode session error";
  const message = record.message;
  if (typeof message === "string" && message.length > 0) return message;
  const type = record.type;
  if (typeof type === "string" && type.length > 0) return type;
  return "OpenCode session error";
}

/**
 * True for the server's aborted-step marker: `session.step.failed` carries
 * the structured `type: "aborted"` only when the step was cut short (the
 * user's Stop, a declined tool call, another interrupt), never for a provider
 * fault. The same type also appears on tool and execution failures — do not
 * reuse this predicate for those events.
 */
function isOpenCodeAbortError(error: unknown): boolean {
  return readOpenCodeRecord(error)?.type === "aborted";
}

/**
 * Emit a final error row unless the same message was just reported. The
 * beta stream can carry one failure through several channels (step failure,
 * execution failure, provider error) — the message-keyed dedup
 * keeps a single crash from painting more than one row per turn.
 */
function openCodeErrorEvents(state: OpenCodeMapperState, message: string): RuntimeEvent[] {
  if (state.lastEmittedErrorMessage === message) return [];
  state.lastEmittedErrorMessage = message;
  return [{ type: "error", threadId: state.threadId, message }];
}

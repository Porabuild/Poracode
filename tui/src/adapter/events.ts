import { createRuntimeReplay } from "./runtimeReplay";
import { assistantItemText, reasoningItemText, authoritativeText, summaryText } from "./itemText";
import { ascending } from "@opencode/schema/identifier";
import type {
  LocationRef,
  OpenCodeEvent,
  FormInfo1,
  PermissionReply,
  PromptFileAttachment,
  SessionInboxUser,
  SessionMessageInfo,
  SessionStructuredError,
  TokenUsageInfo,
} from "@opencode/client";
import {
  messageItemPayloadSchema,
  reasoningItemPayloadSchema,
  runtimeEventSchema,
  type RuntimeEvent,
} from "@/shared/contracts/runtimeEvent";
import { z } from "zod";
import type { PersistedRuntimeItem } from "@/shared/ipc/schemas";
import { formId, messageId, permissionId, sessionId, subSessionId } from "./ids";
import {
  bounded,
  mapToolItem,
  mergePayload,
  record,
  stringValue,
  type ToolDefinition,
} from "./toolMapping";
import { emptyFormElicitation, formInfoForRequest, formUnavailableMessage } from "./forms";
import { permissionInfoForRequest } from "./permissions";

type EventType = OpenCodeEvent["type"];
type EventMap = { [Event in OpenCodeEvent as Event["type"]]: Event };
type EventOf<Type extends keyof EventMap> = EventMap[Type];
type EventOptions<Type extends EventType> = Pick<
  EventOf<Type>,
  Extract<keyof EventOf<Type>, "durable" | "location">
>;
export type ThreadEventContext = {
  agent: string;
  providerID: string;
  model: string;
  location: LocationRef;
};
type StreamPart<Kind extends "text" | "reasoning"> = {
  kind: Kind;
  ordinal: number;
  text: string;
  ended: boolean;
  resumedEmpty?: boolean;
};
type TextPart = StreamPart<"text"> | StreamPart<"reasoning">;
type ToolPart = {
  kind: "tool";
  id: string;
  itemType: string;
  /** The item's payload with every update merged in, as the desktop reducer keeps it. */
  payload: unknown;
  definition: ToolDefinition;
  lastProgressAt: number;
};
type Part = TextPart | ToolPart;
type Run = {
  assistantMessageID: string;
  context: ThreadEventContext;
  /**
   * Per-kind ordinals: the host resolves `text:N` / `reasoning:N` as the N-th
   * part of that type, so a shared counter would shift every later text into
   * an earlier slot. Tool parts never consume an ordinal.
   */
  ordinals: { text: number; reasoning: number };
  parts: Map<string, Part>;
};
type SessionState = {
  run?: Run;
  lastError?: SessionStructuredError;
  permissions: Map<string, string>;
  forms: Map<string, string>;
  lastCost: number;
  /** Items already materialized in this session — replays never duplicate parts. */
  seenItemIds: Set<string>;
  /** An open runtime turn (turn.started, not yet turn.completed). */
  turnOpen?: boolean;
  pendingReasoning?: Set<string>;
};

const remoteEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("thread-runtime-event"),
    threadId: z.string(),
    event: runtimeEventSchema,
  }),
  z.object({
    type: z.literal("thread-runtime-events"),
    threadId: z.string(),
    events: z.array(runtimeEventSchema),
  }),
  z.object({
    type: z.literal("thread-runtime-events-multi"),
    batches: z.array(z.object({ threadId: z.string(), events: z.array(runtimeEventSchema) })),
  }),
]);
// Match the client's 4096-event queue and charge large chunks by byte length.
const BACKLOG_BYTES = 4 * 1024 * 1024;
const streamStrategy = {
  highWaterMark: BACKLOG_BYTES,
  size: (chunk?: Uint8Array) => Math.max(1024, chunk?.byteLength ?? 0),
};

export class EventStreamHub {
  private readonly controllers = new Map<
    ReadableStreamDefaultController<Uint8Array>,
    ReturnType<typeof setInterval>
  >();
  private readonly sequences = new Map<string, number>();
  private readonly encoder = new TextEncoder();

  constructor(private readonly debug?: (event: string) => void) {}

  nextDurableSequence(sessionID: string) {
    const next = (this.sequences.get(sessionID) ?? 0) + 1;
    this.sequences.set(sessionID, next);
    return next;
  }

  subscribe() {
    this.debug?.("subscribe");
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    const stream = new ReadableStream<Uint8Array>(
      {
        start: (value) => {
          controller = value;
          const connected = openCodeEvent("server.connected", {}, {});
          this.debug?.(`emit:${connected.type}`);
          value.enqueue(this.encode(connected));
          this.debug?.(`write:${connected.type}`);
          this.controllers.set(
            value,
            setInterval(() => {
              try {
                if ((value.desiredSize ?? 0) === BACKLOG_BYTES)
                  value.enqueue(this.encoder.encode(": keepalive\n\n"));
              } catch {
                this.remove(value);
              }
            }, 15_000),
          );
        },
        cancel: () => {
          if (controller) this.remove(controller);
        },
      },
      streamStrategy,
    );
    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      },
    });
  }

  emit(event: OpenCodeEvent) {
    this.debug?.(`emit:${event.type}`);
    if (!this.controllers.size) return;
    const chunk = this.encode(event);
    const size = streamStrategy.size(chunk);
    for (const controller of this.controllers.keys()) {
      try {
        // A failed reader reconnects and reloads authoritative history. Never
        // discard individual deltas and leave a silently incomplete transcript.
        // An empty queue can accept one oversized event, including a direct read.
        const desired = controller.desiredSize ?? 0;
        if (desired < BACKLOG_BYTES && desired < size) {
          controller.error(new Error("Event stream backlog exceeded"));
          this.remove(controller);
          continue;
        }
        controller.enqueue(chunk);
        this.debug?.(`write:${event.type}`);
      } catch {
        this.remove(controller);
      }
    }
  }

  resync() {
    this.debug?.("resync");
    for (const controller of this.controllers.keys()) {
      try {
        controller.close();
      } catch {}
      this.remove(controller);
    }
  }

  dispose() {
    this.resync();
  }

  private encode(event: OpenCodeEvent) {
    return this.encoder.encode(`data: ${JSON.stringify(event)}\n\n`);
  }

  private remove(controller: ReadableStreamDefaultController<Uint8Array>) {
    const timer = this.controllers.get(controller);
    if (timer) clearInterval(timer);
    if (this.controllers.delete(controller)) this.debug?.("close");
  }
}

export function openCodeEvent<Type extends EventType>(
  type: Type,
  data: EventOf<Type>["data"],
  options: EventOptions<Type>,
): OpenCodeEvent {
  const created = type === "server.connected" ? {} : { created: Date.now() };
  // TypeScript cannot correlate a generic discriminant with its member's payload
  // (microsoft/TypeScript#30581); the signature checks each call site against that exact member.
  return { id: `evt_${ascending()}`, ...created, type, data, ...options } as OpenCodeEvent;
}

export function createEventTranslator(
  contexts: ReadonlyMap<string, ThreadEventContext>,
  nextSequence: (sessionID: string) => number,
) {
  const sessions = new Map<string, SessionState>();
  const permissionReplies = new Map<string, PermissionReply>();
  // Item parentage per thread, learned from item.started events. Child items
  // route to the virtual subsession of their root subagent task ancestor —
  // the same grouping history uses (items nested via parentItemId).
  const itemParents = new Map<string, Map<string, string>>();
  const itemParentsFor = (threadId: string) => {
    let parents = itemParents.get(threadId);
    if (!parents) {
      parents = new Map();
      itemParents.set(threadId, parents);
    }
    return parents;
  };
  const rootAncestorItem = (parents: ReadonlyMap<string, string>, itemId: string) => {
    let current = itemId;
    for (let depth = 0; depth < 50 && parents.has(current); depth += 1)
      current = parents.get(current)!;
    return current;
  };
  const stateFor = (sessionKey: string) => {
    const previous = sessions.get(sessionKey);
    if (previous) return previous;
    const state: SessionState = {
      permissions: new Map(),
      forms: new Map(),
      lastCost: 0,
      seenItemIds: new Set(),
    };
    sessions.set(sessionKey, state);
    return state;
  };
  const durable = (sessionID: string) =>
    ({
      aggregateID: sessionID,
      seq: nextSequence(sessionID),
      version: 1,
    }) satisfies EventOf<"session.execution.started">["durable"];
  const durableTool = (sessionID: string) =>
    ({
      aggregateID: sessionID,
      seq: nextSequence(sessionID),
      version: 2,
    }) satisfies EventOf<"session.tool.success">["durable"];
  const location = (context: ThreadEventContext | undefined) =>
    context ? { location: context.location } : {};
  const toast = (
    message: string,
    variant: "info" | "success" | "warning" | "error",
    context?: ThreadEventContext,
  ) => openCodeEvent("tui.toast.show", { message, variant }, location(context));

  const closeRun = (
    sessionID: string,
    state: SessionState,
    finish: "stop" | "error" | "unknown",
  ) => {
    const run = state.run;
    if (!run) return [];
    const output: OpenCodeEvent[] = [];
    for (const part of run.parts.values()) {
      if (part.kind === "text" && !part.ended) {
        output.push(
          openCodeEvent(
            "session.text.ended",
            {
              sessionID,
              assistantMessageID: run.assistantMessageID,
              ordinal: part.ordinal,
              text: part.text,
            },
            { durable: durable(sessionID), location: run.context.location },
          ),
        );
      }
      if (part.kind === "reasoning" && !part.ended) {
        output.push(
          openCodeEvent(
            "session.reasoning.ended",
            {
              sessionID,
              assistantMessageID: run.assistantMessageID,
              ordinal: part.ordinal,
              text: part.text,
            },
            { durable: durable(sessionID), location: run.context.location },
          ),
        );
      }
      if (part.kind === "tool") {
        output.push(
          failedToolEvent(
            sessionID,
            run,
            part,
            "Tool ended before a result was received",
            durableTool,
          ),
        );
      }
    }
    output.push(
      openCodeEvent(
        "session.step.ended",
        {
          sessionID,
          assistantMessageID: run.assistantMessageID,
          finish,
          cost: 0,
          tokens: emptyTokens(),
        },
        { durable: durable(sessionID), location: run.context.location },
      ),
    );
    state.run = undefined;
    return output;
  };

  const translateRuntime = (
    threadId: string,
    event: z.infer<typeof runtimeEventSchema>,
  ): OpenCodeEvent[] => {
    // Child items (a subagent's own turns) route to the virtual subsession of
    // their root task item, never into the parent's parts.
    const parents = itemParentsFor(threadId);
    let sessionID = sessionId(threadId);
    if ("itemId" in event && typeof event.itemId === "string") {
      if (event.type === "item.started" && typeof event.parentItemId === "string")
        parents.set(event.itemId, event.parentItemId);
      const root = rootAncestorItem(parents, event.itemId);
      if (root !== event.itemId) sessionID = subSessionId(threadId, root);
    }
    const state = stateFor(sessionID);
    const context = contexts.get(threadId);
    if (event.type === "session.exited") return [];
    if (event.type === "turn.started") {
      if (state.turnOpen) return []; // duplicate turn.started — already running
      state.turnOpen = true;
      return [
        openCodeEvent(
          "session.execution.started",
          { sessionID },
          { durable: durable(sessionID), ...location(context) },
        ),
      ];
    }
    if (event.type === "turn.completed") {
      state.turnOpen = false;
      state.pendingReasoning?.clear();
      const finish =
        event.state === "failed" ? "error" : event.state === "completed" ? "stop" : "unknown";
      const output = closeRun(sessionID, state, finish);
      if (event.state === "failed") {
        output.push(
          openCodeEvent(
            "session.execution.failed",
            {
              sessionID,
              error: state.lastError ?? {
                type: "provider_error",
                message: "Poracode provider failed",
              },
            },
            { durable: durable(sessionID), ...location(context) },
          ),
        );
      } else if (event.state === "interrupted" || event.state === "cancelled") {
        output.push(
          openCodeEvent(
            "session.execution.interrupted",
            { sessionID, reason: "user" },
            { durable: durable(sessionID), ...location(context) },
          ),
        );
      } else {
        output.push(
          openCodeEvent(
            "session.execution.succeeded",
            { sessionID },
            { durable: durable(sessionID), ...location(context) },
          ),
        );
      }
      state.lastError = undefined;
      return output;
    }
    if (event.type === "error") {
      state.lastError = { type: "provider_error", message: event.message };
      return state.run ? [] : [toast(event.message, "error", context)];
    }
    if (event.type === "warning") {
      return event.presentation === "notice" ? [toast(event.message, "warning", context)] : [];
    }
    if (event.type === "usage.spent") {
      // Crew helper usage is forwarded into the lead's thread for the ledger;
      // the session's usage line describes the lead alone.
      if (event.usage.helper) return [];
      const categories = event.usage.tokens;
      state.lastCost = event.usage.cost?.amount ?? 0;
      return [
        openCodeEvent(
          "session.usage.updated",
          {
            sessionID,
            cost: state.lastCost,
            tokens: {
              input: categories?.input ?? 0,
              output: categories?.output ?? 0,
              reasoning: 0,
              cache: {
                read: categories?.cacheRead ?? 0,
                write: categories?.cacheWrite ?? 0,
              },
            },
          },
          location(context),
        ),
      ];
    }
    if (event.type === "context.updated") {
      // `context.updated` carries window occupancy for the dock; put it in the
      // dominant bucket so the total matches the host's occupancy figure.
      return [
        openCodeEvent(
          "session.usage.updated",
          {
            sessionID,
            cost: state.lastCost,
            tokens: {
              input: event.usage.usedTokens ?? 0,
              output: 0,
              reasoning: 0,
              cache: { read: 0, write: 0 },
            },
          },
          location(context),
        ),
      ];
    }
    if (event.type === "request.opened") {
      if (event.requestType === "tool_user_input" && !emptyFormElicitation(event)) {
        const form = formInfoForRequest(event);
        if (!form) return [toast(formUnavailableMessage(), "error", context)];
        state.forms.set(event.requestId, form.id);
        return [
          openCodeEvent("form.created", { form: form as unknown as FormInfo1 }, location(context)),
        ];
      }
      const info = permissionInfoForRequest(sessionID, event);
      state.permissions.set(event.requestId, info.id);
      return [openCodeEvent("permission.asked", info, location(context))];
    }
    if (event.type === "request.resolved") {
      const formID = state.forms.get(event.requestId);
      if (formID) {
        state.forms.delete(event.requestId);
        return [openCodeEvent("form.cancelled", { id: formID, sessionID }, location(context))];
      }
      const permissionID = state.permissions.get(event.requestId);
      if (!permissionID) return [];
      state.permissions.delete(event.requestId);
      const key = `${threadId}\0${event.requestId}`;
      const reply = permissionReplies.get(key);
      permissionReplies.delete(key);
      return [
        openCodeEvent(
          "permission.replied",
          {
            sessionID,
            requestID: permissionID,
            reply:
              reply ??
              (event.outcome === "accepted" || event.outcome === "answered" ? "once" : "reject"),
          },
          location(context),
        ),
      ];
    }
    if (event.type === "item.started") {
      // Replays (the subagent buffer drains on subscribe) must not re-add parts.
      state.pendingReasoning?.delete(event.itemId);
      if (state.seenItemIds.has(event.itemId)) return [];
      state.seenItemIds.add(event.itemId);
      if (event.itemType === "user_message") {
        const output = closeRun(sessionID, state, "stop");
        // A prompt the app sent on the user's behalf still ends the previous run above,
        // but it is not shown as something the user typed.
        const parsed = messageItemPayloadSchema.safeParse(event.payload);
        if (parsed.success && parsed.data.automatic) return output;
        output.push(...inboxEvents(event.itemId, event.payload, sessionID, context, durable));
        return output;
      }
      if (!context) return [];
      let run = state.run;
      const first = run === undefined;
      if (!run) {
        run = {
          assistantMessageID: messageId(event.itemId),
          context,
          ordinals: { text: 0, reasoning: 0 },
          parts: new Map(),
        };
        state.run = run;
      }
      const output: OpenCodeEvent[] = [];
      if (first) {
        output.push(
          openCodeEvent(
            "session.step.started",
            {
              sessionID,
              assistantMessageID: run.assistantMessageID,
              agent: context.agent,
              model: { id: context.model, providerID: context.providerID },
              started: Date.now(),
            },
            { durable: durable(sessionID), location: context.location },
          ),
        );
      }
      if (event.itemType === "assistant_message") {
        const part: TextPart = {
          kind: "text",
          ordinal: run.ordinals.text++,
          text: "",
          ended: false,
        };
        run.parts.set(event.itemId, part);
        output.push(
          openCodeEvent(
            "session.text.started",
            {
              sessionID,
              assistantMessageID: run.assistantMessageID,
              ordinal: part.ordinal,
            },
            { durable: durable(sessionID), location: run.context.location },
          ),
        );
        return output;
      }
      if (event.itemType === "reasoning") {
        const parsed = reasoningItemPayloadSchema.safeParse(event.payload);
        const part: TextPart = {
          kind: "reasoning",
          ordinal: run.ordinals.reasoning++,
          text: parsed.success ? (parsed.data.summary ?? "") : "",
          ended: false,
        };
        run.parts.set(event.itemId, part);
        output.push(
          openCodeEvent(
            "session.reasoning.started",
            {
              sessionID,
              assistantMessageID: run.assistantMessageID,
              ordinal: part.ordinal,
            },
            { durable: durable(sessionID), location: run.context.location },
          ),
        );
        return output;
      }
      const tool = mapToolItem(event.itemType, event.payload, {
        threadId,
        itemId: event.itemId,
      });
      if (!tool) return output;
      const part: ToolPart = {
        kind: "tool",
        id: event.itemId,
        itemType: event.itemType,
        payload: event.payload,
        definition: tool,
        lastProgressAt: 0,
      };
      run.parts.set(event.itemId, part);
      output.push(
        openCodeEvent(
          "session.tool.input.started",
          {
            sessionID,
            assistantMessageID: run.assistantMessageID,
            id: part.id,
            name: part.definition.name,
          },
          { durable: durable(sessionID), location: run.context.location },
        ),
        openCodeEvent(
          "session.tool.input.ended",
          {
            sessionID,
            assistantMessageID: run.assistantMessageID,
            id: part.id,
            text: JSON.stringify(part.definition.input),
          },
          { durable: durable(sessionID), location: run.context.location },
        ),
        openCodeEvent(
          "session.tool.called",
          {
            sessionID,
            assistantMessageID: run.assistantMessageID,
            id: part.id,
            input: part.definition.input,
            executed: true,
          },
          { durable: durable(sessionID), location: run.context.location },
        ),
      );
      return output;
    }
    if (event.type === "item.updated") {
      const run = state.run;
      const part = run?.parts.get(event.itemId);
      if (!run || !part || part.kind !== "tool") return [];
      const item = { threadId, itemId: event.itemId };
      const output = mapToolItem(part.itemType, event.payload, item)?.output ?? "";
      part.payload = mergePayload(part.payload, event.payload);
      const update = mapToolItem(part.itemType, part.payload, item);
      if (update) part.definition = { ...update, output: bounded(part.definition.output + output) };
      return progress(sessionID, run, part);
    }
    if (event.type === "content.delta") {
      // A blank reasoning row has no history representation. Materialize
      // its step and ordinal lazily, just as a fresh item.started would.
      if (event.stream === "reasoning_text" && state.pendingReasoning?.delete(event.itemId)) {
        return [
          ...translateRuntime(threadId, {
            type: "item.started",
            threadId,
            itemId: event.itemId,
            itemType: "reasoning",
          }),
          ...translateRuntime(threadId, event),
        ];
      }
      const run = state.run;
      const part = run?.parts.get(event.itemId);
      if (!run || !part) return [];
      if (part.kind === "text" && event.stream === "assistant_text") {
        part.text = event.replace ? event.delta : part.text + event.delta;
        // OpenCode ignores append deltas on an empty reloaded part until
        // it sees a full value. Supply that first value as a snapshot.
        if (event.replace || part.resumedEmpty) {
          part.resumedEmpty = !part.text;
          part.ended = true;
          return [
            openCodeEvent(
              "session.text.ended",
              {
                sessionID,
                assistantMessageID: run.assistantMessageID,
                ordinal: part.ordinal,
                text: part.text,
              },
              { durable: durable(sessionID), location: run.context.location },
            ),
          ];
        }
        part.ended = false;
        return [
          openCodeEvent(
            "session.text.delta",
            {
              sessionID,
              assistantMessageID: run.assistantMessageID,
              ordinal: part.ordinal,
              delta: event.delta,
            },
            { location: run.context.location },
          ),
        ];
      }
      if (part.kind === "reasoning" && event.stream === "reasoning_text") {
        part.text = event.replace ? event.delta : part.text + event.delta;
        part.ended = false;
        return [
          openCodeEvent(
            "session.reasoning.delta",
            {
              sessionID,
              assistantMessageID: run.assistantMessageID,
              ordinal: part.ordinal,
              delta: event.delta,
            },
            {
              location: run.context.location,
              ...(event.replace ? { metadata: { replace: true } } : {}),
            },
          ),
        ];
      }
      if (part.kind === "tool" && isToolOutputStream(event.stream)) {
        part.definition.output = bounded(
          event.replace ? event.delta : part.definition.output + event.delta,
        );
        return progress(sessionID, run, part);
      }
      return [];
    }
    if (event.type === "item.completed") {
      if (state.pendingReasoning?.delete(event.itemId)) {
        if (!summaryText(event.payload)) return [];
        return [
          ...translateRuntime(threadId, {
            type: "item.started",
            threadId,
            itemId: event.itemId,
            itemType: "reasoning",
          }),
          ...translateRuntime(threadId, event),
        ];
      }
      const run = state.run;
      const part = run?.parts.get(event.itemId);
      if (!run || !part) return [];
      run.parts.delete(event.itemId);
      if (part.kind === "text") {
        const fullText = authoritativeText(event.payload) ?? part.text;
        return [
          openCodeEvent(
            "session.text.ended",
            {
              sessionID,
              assistantMessageID: run.assistantMessageID,
              ordinal: part.ordinal,
              text: fullText,
            },
            { durable: durable(sessionID), location: run.context.location },
          ),
        ];
      }
      if (part.kind === "reasoning") {
        const fullText = summaryText(event.payload) || part.text;
        return [
          openCodeEvent(
            "session.reasoning.ended",
            {
              sessionID,
              assistantMessageID: run.assistantMessageID,
              ordinal: part.ordinal,
              text: fullText,
            },
            { durable: durable(sessionID), location: run.context.location },
          ),
        ];
      }
      if (event.payload !== undefined) {
        // The final payload carries exit codes, diff summaries, and results.
        part.payload = mergePayload(part.payload, event.payload);
        const update = mapToolItem(part.itemType, part.payload, {
          threadId,
          itemId: event.itemId,
        });
        if (update) part.definition = { ...update, output: part.definition.output };
      }
      return toolCompletion(sessionID, run, part, event.payload, durableTool);
    }
    return [];
  };

  const replay = createRuntimeReplay(translateRuntime);
  const translate = (value: unknown): OpenCodeEvent[] => {
    const envelope = remoteEventSchema.safeParse(value);
    if (!envelope.success) return [];
    if (envelope.data.type === "thread-runtime-event") {
      return replay.receive(envelope.data.threadId, envelope.data.event);
    }
    if (envelope.data.type === "thread-runtime-events") {
      const threadId = envelope.data.threadId;
      return envelope.data.events.flatMap((event) => replay.receive(threadId, event));
    }
    return envelope.data.batches.flatMap((batch) =>
      batch.events.flatMap((event) => replay.receive(batch.threadId, event)),
    );
  };

  const recordPermissionReply = (threadId: string, requestId: string, reply: PermissionReply) => {
    permissionReplies.set(`${threadId}\0${requestId}`, reply);
  };
  const recordFormRequest = (threadId: string, requestId: string) => {
    const id = formId(threadId, requestId);
    stateFor(sessionId(threadId)).forms.set(requestId, id);
    return id;
  };
  const forgetFormRequest = (threadId: string, requestId: string) => {
    sessions.get(sessionId(threadId))?.forms.delete(requestId);
  };

  // The host sends only subsequent deltas when attaching mid-turn. Bind
  // them to the IDs, content and per-kind ordinals already in the read.
  const resumeTurn = (
    threadId: string,
    items: readonly PersistedRuntimeItem[],
    messages: readonly SessionMessageInfo[],
    active: boolean,
    settled?: Extract<RuntimeEvent, { type: "turn.completed" }>,
  ) => {
    const sessionID = sessionId(threadId);
    const context = contexts.get(threadId);
    const state = stateFor(sessionID);
    // Solid replaces the transcript during sync, even for the same step
    // ID. Rebuild only the parts that survived that projection.
    state.run = undefined;
    state.pendingReasoning?.clear();
    if (!active) {
      state.turnOpen = false;
      if (!settled) return [];
      // Retire the busy indicator without adding another idle row when
      // history already supplied it. Solid derives the row ID from the event.
      const idle = messages[0];
      const events = translateRuntime(threadId, settled);
      return idle?.type === "idle"
        ? events.map((event) => ({ ...event, id: idle.id.replace(/^msg_/, "evt_") }))
        : events;
    }
    if (!context) return [];
    const output: OpenCodeEvent[] = [];
    if (!state.turnOpen) {
      state.turnOpen = true;
      output.push(
        openCodeEvent(
          "session.execution.started",
          { sessionID },
          { durable: durable(sessionID), ...location(context) },
        ),
      );
    }
    const assistant = messages[0];
    const lastUser = items.findLastIndex((item) => item.type === "user_message");
    for (let i = lastUser + 1; i < items.length; i++) {
      const item = items[i]!;
      if (item.type === "reasoning" && item.state !== "completed" && !reasoningItemText(item)) {
        state.seenItemIds.delete(item.id);
        (state.pendingReasoning ??= new Set()).add(item.id);
      }
    }
    if (assistant?.type !== "assistant" || assistant.time.completed !== undefined) return output;
    const start = items.findIndex((item) => messageId(item.id) === assistant.id);
    if (start < 0) return output;
    const run: Run = {
      assistantMessageID: assistant.id,
      context,
      parts: new Map(),
      ordinals: { text: 0, reasoning: 0 },
    };
    state.run = run;
    for (const item of items.slice(start)) {
      if (state.pendingReasoning?.has(item.id)) continue;
      state.seenItemIds.add(item.id);
      if (item.type === "assistant_message" || item.type === "reasoning") {
        const kind = item.type === "assistant_message" ? "text" : "reasoning";
        const projected = kind === "text" ? assistantItemText(item) : reasoningItemText(item);
        if (projected === undefined && item.state === "completed") continue;
        const text = projected ?? "";
        const ordinal = run.ordinals[kind]++;
        if (item.state !== "completed")
          run.parts.set(item.id, { kind, text, ordinal, ended: false, resumedEmpty: !text });
      } else if (item.state !== "completed") {
        const definition = mapToolItem(item.type, item.payload, { threadId, itemId: item.id });
        if (definition)
          run.parts.set(item.id, {
            kind: "tool",
            id: item.id,
            itemType: item.type,
            payload: item.payload,
            definition: {
              ...definition,
              output: bounded(
                item.streams.command_output || item.streams.file_change_output || definition.output,
              ),
            },
            lastProgressAt: 0,
          });
      }
    }
    return output;
  };

  return {
    resumeTurn,
    beginHistory: replay.begin,
    resetRuntime() {
      replay.clear();
      sessions.clear();
      itemParents.clear();
      permissionReplies.clear();
    },
    translate,
    recordPermissionReply,
    recordPermissionRequest(threadId: string, requestId: string) {
      stateFor(sessionId(threadId)).permissions.set(requestId, permissionId(requestId));
    },
    forgetPermissionRequest(threadId: string, requestId: string) {
      sessions.get(sessionId(threadId))?.permissions.delete(requestId);
      permissionReplies.delete(`${threadId}\0${requestId}`);
    },
    recordFormRequest,
    forgetFormRequest,
    resetThread(threadId: string) {
      replay.reset(threadId);
      const sessionKey = sessionId(threadId);
      sessions.delete(sessionKey);
      for (const key of sessions.keys()) {
        if (key.startsWith(`${sessionKey}__`)) sessions.delete(key);
      }
      itemParents.delete(threadId);
      for (const key of permissionReplies.keys()) {
        if (key.startsWith(`${threadId}\0`)) permissionReplies.delete(key);
      }
    },
    // Whether a run is open for this session — the ground truth the adapter's
    // wait/interrupt routes need, since thread-state events can lag or be
    // dropped while turn.started/turn.completed always arrive on the runtime
    // stream.
    hasActiveRun(sessionID: string) {
      const state = sessions.get(sessionID);
      return state !== undefined && (state.turnOpen === true || state.run !== undefined);
    },
  };
}

function progress(sessionID: string, run: Run, part: ToolPart) {
  const now = Date.now();
  if (now - part.lastProgressAt < 100) return [];
  part.lastProgressAt = now;
  return [
    openCodeEvent(
      "session.tool.progress",
      {
        sessionID,
        assistantMessageID: run.assistantMessageID,
        id: part.id,
        metadata: { ...part.definition.metadata, output: bounded(part.definition.output) },
      },
      { location: run.context.location },
    ),
  ];
}

function toolCompletion(
  sessionID: string,
  run: Run,
  part: ToolPart,
  payload: unknown,
  durableTool: (sessionID: string) => EventOf<"session.tool.success">["durable"],
) {
  const result = record(payload);
  const errorMessage = stringValue(result.errorMessage ?? record(result.error).message);
  if (result.status === "error" || errorMessage) {
    return [failedToolEvent(sessionID, run, part, errorMessage || "Tool failed", durableTool)];
  }
  const output = bounded(part.definition.output || stringValue(result.result) || "Completed");
  return [
    openCodeEvent(
      "session.tool.success",
      {
        sessionID,
        assistantMessageID: run.assistantMessageID,
        id: part.id,
        content: [{ type: "text", text: output }],
        metadata: { ...part.definition.metadata, output },
        executed: true,
      },
      { durable: durableTool(sessionID), location: run.context.location },
    ),
  ];
}

function failedToolEvent(
  sessionID: string,
  run: Run,
  part: ToolPart,
  message: string,
  durableTool: (sessionID: string) => EventOf<"session.tool.success">["durable"],
) {
  const error: SessionStructuredError = { type: "tool_error", message };
  return openCodeEvent(
    "session.tool.failed",
    {
      sessionID,
      assistantMessageID: run.assistantMessageID,
      id: part.id,
      error,
      content: [{ type: "text", text: bounded(part.definition.output || message) }],
      metadata: { ...part.definition.metadata, output: bounded(part.definition.output) },
      executed: true,
    },
    { durable: durableTool(sessionID), location: run.context.location },
  );
}

function inboxEvents(
  itemID: string,
  payload: unknown,
  sessionID: string,
  context: ThreadEventContext | undefined,
  durable: (sessionID: string) => EventOf<"session.execution.started">["durable"],
) {
  const parsed = messageItemPayloadSchema.safeParse(payload);
  const blocks = parsed.success ? parsed.data.content : [];
  const text = blocks.flatMap((block) => (block.kind === "text" ? [block.text] : [])).join("");
  const files = blocks.flatMap((block): PromptFileAttachment[] => {
    if (block.kind === "file") {
      return [
        {
          data: "",
          mime: block.mimeType ?? "application/octet-stream",
          ...(block.name ? { name: block.name } : {}),
          source: { type: "uri", uri: block.path },
        },
      ];
    }
    if (block.kind === "image") {
      return [
        {
          data: block.dataUrl.split(",").at(-1) ?? "",
          mime: block.mimeType,
          ...(block.name ? { name: block.name } : {}),
          source: { type: "inline" },
        },
      ];
    }
    return [];
  });
  const inboxID = messageId(itemID);
  const item: SessionInboxUser = {
    id: inboxID,
    sessionID,
    time: { created: Date.now() },
    type: "user",
    payload: { text, ...(files.length > 0 ? { files } : {}) },
    delivery: "steer",
  };
  const location = context ? { location: context.location } : {};
  return [
    openCodeEvent(
      "session.inbox.enqueued",
      { sessionID, inboxID, item },
      { durable: durable(sessionID), ...location },
    ),
    openCodeEvent(
      "session.inbox.delivered",
      { sessionID, inboxID },
      { durable: durable(sessionID), ...location },
    ),
  ];
}

function isToolOutputStream(stream: string) {
  return stream === "command_output" || stream === "file_change_output" || stream === "plan_text";
}

function emptyTokens(): TokenUsageInfo {
  return { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
}

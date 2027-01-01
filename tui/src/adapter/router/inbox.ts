import { RemoteClientError } from "@/shared/remote/clientErrors";
import { failure, json } from "./helpers";
import { sessionId, threadId } from "../ids";
import type { SessionInboxListOutput, SessionInboxUser } from "@opencode/client";
import { z } from "zod";
import { pendingSteerStateSchema, type PendingSteerState } from "@/shared/contracts";
import { openCodeEvent } from "../events";
import type { RouteArgs, RouterContext } from "./context";

export function createInbox(ctx: RouterContext) {
  const inboxEntry = (rawThreadId: string) => {
    let entry = ctx.inbox.get(rawThreadId);
    if (!entry) {
      entry = { steer: null, queue: [], paused: false, seeded: false };
      ctx.inbox.set(rawThreadId, entry);
    }
    return entry;
  };
  const inboxUserItem = (
    rawThreadId: string,
    value: PendingSteerState,
    delivery: "steer" | "queue",
  ): SessionInboxUser => ({
    id: value.id,
    sessionID: sessionId(rawThreadId),
    time: { created: value.stagedAt },
    type: "user",
    payload: {
      text: value.prompt,
      ...(value.segments?.length
        ? {
            files: value.segments
              .filter((segment) => segment.kind === "attachment" || segment.kind === "file")
              .map((segment) => ({
                data: "",
                mime:
                  "mimeType" in segment && segment.mimeType
                    ? segment.mimeType
                    : "application/octet-stream",
                source: { type: "uri" as const, uri: segment.path },
              })),
          }
        : {}),
    },
    delivery,
  });
  const emitInboxEvent = (
    rawThreadId: string,
    type: "session.inbox.enqueued" | "session.inbox.cancelled",
    value: PendingSteerState,
    delivery: "steer" | "queue",
  ) => {
    const sessionID = sessionId(rawThreadId);
    const durable = {
      aggregateID: sessionID,
      seq: ctx.input.events.nextDurableSequence(sessionID),
      version: 1 as const,
    };
    if (type === "session.inbox.enqueued") {
      const item = inboxUserItem(rawThreadId, value, delivery);
      ctx.input.events.emit(
        openCodeEvent(
          type,
          { sessionID, inboxID: value.id, item },
          { durable, location: { directory: ctx.input.bootstrap.directory } },
        ),
      );
      return;
    }
    ctx.input.events.emit(
      openCodeEvent(
        type,
        { sessionID, inboxID: value.id },
        { durable, location: { directory: ctx.input.bootstrap.directory } },
      ),
    );
  };
  const dropInboxItem = (
    rawThreadId: string,
    value: PendingSteerState,
    delivery: "steer" | "queue",
  ) => {
    // The host creates a new user item on delivery. Retire the staging
    // row in every client instead of promoting it to a second message.
    emitInboxEvent(rawThreadId, "session.inbox.cancelled", value, delivery);
  };
  const updateInboxSteer = (rawThreadId: string, value: unknown) => {
    const entry = inboxEntry(rawThreadId);
    const next = pendingSteerStateSchema.safeParse(value).data ?? null;
    const prev = entry.steer;
    if (prev && (!next || next.id !== prev.id)) dropInboxItem(rawThreadId, prev, "steer");
    if (next && (!prev || prev.id !== next.id)) {
      entry.steer = next;
      emitInboxEvent(rawThreadId, "session.inbox.enqueued", next, "steer");
      return;
    }
    entry.steer = next;
  };
  const updateInboxQueue = (rawThreadId: string, value: unknown) => {
    const entry = inboxEntry(rawThreadId);
    const parsed = z
      .object({ items: z.array(pendingSteerStateSchema), paused: z.boolean().default(false) })
      .nullable()
      .safeParse(value);
    if (!parsed.success) return;
    const next = parsed.data?.items ?? [];
    const nextIds = new Set(next.map((item) => item.id));
    const previous = entry.queue.filter((item) => !nextIds.has(item.id));
    for (const item of previous) dropInboxItem(rawThreadId, item, "queue");
    const previousIds = new Set(entry.queue.map((item) => item.id));
    for (const item of next)
      if (!previousIds.has(item.id))
        emitInboxEvent(rawThreadId, "session.inbox.enqueued", item, "queue");
    entry.queue = next;
    entry.seeded = true;
    entry.paused = parsed.data?.paused ?? false;
  };
  // Seed the queue once per thread on session load; a host that predates the
  // follow-up procedures answers with an error, which stays an empty queue.
  const seedInbox = async (rawThreadId: string) => {
    const entry = inboxEntry(rawThreadId);
    if (entry.seeded) return;
    entry.seeded = true;
    const previous = entry.queue;
    try {
      const queue = await ctx.input.client.callRemoteProcedure("getThreadFollowUpQueue", {
        threadId: rawThreadId,
      });
      if (ctx.inbox.get(rawThreadId) === entry && entry.queue === previous)
        updateInboxQueue(rawThreadId, queue);
    } catch (error) {
      if (entry.queue === previous)
        entry.seeded =
          error instanceof RemoteClientError && (error.status === 404 || error.status === 501);
    }
  };
  return {
    inboxEntry,
    inboxUserItem,
    emitInboxEvent,
    dropInboxItem,
    updateInboxSteer,
    updateInboxQueue,
    seedInbox,
  };
}

/** Session inbox routes: GET list, DELETE + PATCH item. */
export async function handleInboxRoutes({
  ctx,
  method,
  path,
  readBody,
}: RouteArgs): Promise<Response | undefined> {
  const { input, sessions, inboxEntry, inboxUserItem, seedInbox, cachedThreadById } = ctx;

  const inboxMatch = path.match(/^\/api\/session\/([^/]+)\/inbox$/u);
  if (inboxMatch && method === "GET") {
    const rawThreadId = threadId(decodeURIComponent(inboxMatch[1]!));
    await seedInbox(rawThreadId);
    const entry = inboxEntry(rawThreadId);
    const data: SessionInboxListOutput = [
      ...(entry.steer ? [inboxUserItem(rawThreadId, entry.steer, "steer")] : []),
      ...entry.queue.map((item) => inboxUserItem(rawThreadId, item, "queue")),
    ];
    return json({ data });
  }
  const inboxItemMatch = path.match(/^\/api\/session\/([^/]+)\/inbox\/([^/]+)$/u);
  if (inboxItemMatch && method === "DELETE") {
    const rawThreadId = threadId(decodeURIComponent(inboxItemMatch[1]!));
    const inboxID = decodeURIComponent(inboxItemMatch[2]!);
    const entry = inboxEntry(rawThreadId);
    const steer = entry.steer?.id === inboxID ? entry.steer : null;
    const queued = entry.queue.find((item) => item.id === inboxID);
    if (!steer && !queued)
      return failure({ code: "conflict", message: "This follow-up is no longer pending." }, 409);
    // Only a successful host acknowledgement permits Ctrl+U to restore
    // the composer. The socket may already have removed this exact item.
    if (steer) {
      await input.client.clearPendingSteer(rawThreadId);
      if (entry.steer === steer) ctx.updateInboxSteer(rawThreadId, null);
    } else {
      await input.client.callRemoteProcedure("removeQueuedThreadFollowUp", {
        threadId: rawThreadId,
        id: inboxID,
      });
      const index = entry.queue.findIndex((item) => item.id === inboxID);
      if (index >= 0) {
        const [removed] = entry.queue.splice(index, 1);
        if (!entry.queue.length) entry.paused = false;
        ctx.dropInboxItem(rawThreadId, removed, "queue");
      }
    }
    return new Response(null, { status: 204 });
  }
  if (inboxItemMatch && method === "PATCH") {
    // session.inbox.update: change a pending item's delivery mode.
    const rawThreadId = threadId(decodeURIComponent(inboxItemMatch[1]!));
    const inboxID = decodeURIComponent(inboxItemMatch[2]!);
    const body = await readBody();
    const delivery =
      body.delivery === "steer" || body.delivery === "queue" ? body.delivery : undefined;
    if (!delivery)
      return failure({ code: "invalid_request", message: "delivery must be steer or queue" }, 400);
    const entry = inboxEntry(rawThreadId);
    const sessionID = sessionId(rawThreadId);
    if (delivery === "steer" && entry.queue.some((item) => item.id === inboxID)) {
      await input.client.callRemoteProcedure("steerQueuedThreadFollowUp", {
        threadId: rawThreadId,
        id: inboxID,
      });
      input.events.emit(
        openCodeEvent(
          "session.inbox.delivery.changed",
          { sessionID, inboxID, delivery: "steer" },
          {
            durable: {
              aggregateID: sessionID,
              seq: input.events.nextDurableSequence(sessionID),
              version: 1 as const,
            },
            location: { directory: input.bootstrap.directory },
          },
        ),
      );
    } else if (delivery === "queue" && entry.steer?.id === inboxID) {
      const item = entry.steer;
      const remoteThread = await cachedThreadById(rawThreadId);
      await input.client.clearPendingSteer(rawThreadId);
      await input.client.callRemoteProcedure("queueThreadFollowUp", {
        threadId: rawThreadId,
        prompt: item.prompt,
        ...(item.segments ? { segments: item.segments } : {}),
        config: remoteThread?.config ?? {
          model: sessions.get(sessionID)?.model ?? "",
          mode: "agent" as const,
        },
      });
      if (entry.steer === item) ctx.updateInboxSteer(rawThreadId, null);
      input.events.emit(
        openCodeEvent(
          "session.inbox.delivery.changed",
          { sessionID, inboxID, delivery: "queue" },
          {
            durable: {
              aggregateID: sessionID,
              seq: input.events.nextDurableSequence(sessionID),
              version: 1 as const,
            },
            location: { directory: input.bootstrap.directory },
          },
        ),
      );
    }
    // Same delivery or unknown item: no-op per openapi.
    return new Response(null, { status: 204 });
  }
  return undefined;
}

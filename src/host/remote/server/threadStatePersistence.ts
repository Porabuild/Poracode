import type { Thread } from "@/shared/contracts";
import { isThreadTurnActive } from "@/shared/contracts";
import type { SupervisorEvent } from "@/shared/ipc";
import * as hostDb from "@/host/db";
import { commitRuntimeThreadPrefixSync } from "@/host/db/runtimePersistenceRuntime";

type ThreadStateEvent = Extract<SupervisorEvent, { type: "thread-state" }>;

/**
 * Read the thread's catalog slot through the barrel. A partial test mock can
 * reject even reading an absent export, so the lookup itself is guarded.
 */
function readThreadSortOrder(threadId: string): number {
  try {
    return typeof hostDb.dbGetThreadSortOrder === "function"
      ? hostDb.dbGetThreadSortOrder(threadId)
      : 0;
  } catch {
    return 0;
  }
}

export function deriveThreadTurnTiming(
  thread: Thread,
  nextStatus: Thread["status"],
  nowIso: string,
): Pick<Thread, "activeTurnStartedAt" | "lastTurnStartedAt" | "lastTurnEndedAt"> {
  const wasLive = isThreadTurnActive(thread.status);
  const willBeLive = isThreadTurnActive(nextStatus);

  if (willBeLive) {
    return {
      activeTurnStartedAt: wasLive ? (thread.activeTurnStartedAt ?? thread.updatedAt) : nowIso,
      lastTurnStartedAt: thread.lastTurnStartedAt,
      lastTurnEndedAt: thread.lastTurnEndedAt,
    };
  }

  if (wasLive) {
    return {
      activeTurnStartedAt: undefined,
      lastTurnStartedAt: thread.activeTurnStartedAt ?? thread.updatedAt ?? nowIso,
      lastTurnEndedAt: nowIso,
    };
  }

  return {
    activeTurnStartedAt: thread.activeTurnStartedAt,
    lastTurnStartedAt: thread.lastTurnStartedAt,
    lastTurnEndedAt: thread.lastTurnEndedAt,
  };
}

/**
 * Mirrors supervisor thread-state transitions into the durable DB for both
 * desktop main and the headless remote host.
 */
export function persistThreadStateEvent(event: ThreadStateEvent): void {
  const thread = hostDb.dbGetThread(event.threadId);
  if (!thread) return;

  // A thread switched to another provider in place still receives one last
  // state from the session it left, describing that session's model, commands
  // and ref. Persisting any of it would leave the durable row naming the new
  // provider while carrying the old one's config, and the thread would hydrate
  // after a restart with a model its agent does not offer.
  if (event.agentKind !== undefined && event.agentKind !== thread.agentKind) return;

  // Every supervisor status event is authoritative, and status sources can
  // legitimately change (for example terminal_parse -> cli_hook). Never drop a
  // transition on a source mismatch or the durable row can freeze at a stale
  // "working"/"launching" state.
  const nowIso = new Date().toISOString();
  const turnTiming = deriveThreadTurnTiming(thread, event.status, nowIso);
  if (isThreadTurnActive(thread.status) && !isThreadTurnActive(event.status)) {
    // The state control queue can run ahead of the buffered canonical writes.
    // Commit the reply before choosing the completed turn's durable anchor.
    commitRuntimeThreadPrefixSync(event.threadId);
  }
  const nextSessionRef =
    event.sessionRef &&
    (thread.sessionRef?.providerSessionId !== event.sessionRef.providerSessionId ||
      thread.sessionRef?.executionIdentity !== event.sessionRef.executionIdentity)
      ? event.sessionRef
      : thread.sessionRef;

  // A starting turn retires the marker even when the emitter never stated it:
  // a session spawned straight into `working` after a restart has no prior
  // state of its own to clear.
  const interruptedTurn = event.turnStopRequested
    ? isThreadTurnActive(event.status)
      ? "stopped"
      : null
    : event.interruptedTurn !== undefined
      ? event.interruptedTurn
      : event.status === "working" && thread.status !== "working"
        ? null
        : undefined;
  const nextUpdatedAt =
    event.updatedAt !== undefined && event.updatedAt > thread.updatedAt
      ? event.updatedAt
      : event.status === "working" && thread.status !== "working" && nowIso > thread.updatedAt
        ? nowIso
        : thread.updatedAt;
  hostDb.dbUpsertThread(
    {
      ...thread,
      status: event.status,
      attention: event.attention,
      canResumeWithConfig: event.canResumeWithConfig,
      ...(event.config ? { config: event.config } : {}),
      ...(nextSessionRef ? { sessionRef: nextSessionRef } : {}),
      ...(event.threadStatusSource !== undefined
        ? { threadStatusSource: event.threadStatusSource }
        : {}),
      ...(event.errorMessage !== undefined ? { errorMessage: event.errorMessage } : {}),
      ...(event.slashCommands !== undefined ? { slashCommands: event.slashCommands } : {}),
      updatedAt: nextUpdatedAt,
      ...turnTiming,
    },
    // HTTP fixtures mock the `@/host/db` barrel without a SQLite owner. Treat a
    // missing sort-order reader as the default slot instead of failing the
    // whole thread-state write; production always provides it.
    readThreadSortOrder(event.threadId),
    undefined,
    interruptedTurn,
  );
  appendCompletedTurnIfClosed(event.threadId, thread, turnTiming);
}

function appendCompletedTurnIfClosed(
  threadId: string,
  prevThread: Thread,
  nextTurnTiming: Pick<Thread, "activeTurnStartedAt" | "lastTurnStartedAt" | "lastTurnEndedAt">,
): void {
  const wasLive = isThreadTurnActive(prevThread.status);
  const willBeLive = nextTurnTiming.activeTurnStartedAt !== undefined;
  if (!wasLive || willBeLive) return;

  const startedAt = parseTurnIso(nextTurnTiming.lastTurnStartedAt);
  const endedAt = parseTurnIso(nextTurnTiming.lastTurnEndedAt);
  if (startedAt === null || endedAt === null) return;
  if (
    prevThread.lastTurnStartedAt === nextTurnTiming.lastTurnStartedAt &&
    prevThread.lastTurnEndedAt === nextTurnTiming.lastTurnEndedAt
  ) {
    return;
  }

  const startedAtIso = new Date(startedAt).toISOString();
  const endedAtIso = new Date(endedAt).toISOString();
  const existing = hostDb.dbGetThreadCompletedTurns(threadId);
  if (existing.some((turn) => turn.startedAt === startedAtIso && turn.endedAt === endedAtIso)) {
    return;
  }
  const anchorItemId = hostDb.dbGetLatestThreadRuntimeAnchorItemId(threadId);
  if (anchorItemId !== null && existing.some((turn) => turn.anchorItemId === anchorItemId)) {
    return;
  }

  const record: hostDb.PersistedCompletedTurn = {
    startedAt: startedAtIso,
    endedAt: endedAtIso,
    anchorItemId,
  };
  hostDb.dbAppendThreadCompletedTurn(threadId, record);
}

function parseTurnIso(iso: string | undefined): number | null {
  if (!iso) return null;
  const ms = new Date(iso).getTime();
  return Number.isFinite(ms) ? ms : null;
}

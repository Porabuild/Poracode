import { dbGetThread, dbGetThreads, dbMarkLiveThreadsInactive } from "@/host/db";
import { EXECUTION_CUSTODY_ERROR } from "@/host/db/projectsThreads";
import { isThreadTurnActive, type Thread } from "@/shared/contracts";
import type { SupervisorEvent } from "@/shared/ipc";
import {
  pendingThreadStopRequested,
  pendingThreadActivity,
  pendingThreadErrorMessage,
  pendingInterruptedTurn,
  projectPendingThreadState,
} from "@/host/remote/server/pendingInterruptedTurns";
import type { ExecutionCustodyChangedScopes } from "./executionCustody/ExecutionCustodyJournal";

function admittedBlockedStates(threads: Thread[]) {
  return threads.flatMap((thread) => {
    const pending = pendingThreadActivity(thread);
    return pending
      ? [
          {
            id: thread.id,
            agentKind: thread.agentKind,
            status: pending.status,
            canResumeWithConfig: pending.canResumeWithConfig ?? thread.canResumeWithConfig,
          },
        ]
      : [];
  });
}

/** Commit supervisor-reset state once and describe each publication group.
 * Callers retain custody of their distinct event destinations.
 */
export function inactivateLiveThreads(
  isCustodyBlocked: (threadId: string) => boolean = () => false,
): {
  queueEvents: SupervisorEvent[];
  inactiveEvents: SupervisorEvent[];
  blockedEvents: SupervisorEvent[];
} {
  const threads = dbGetThreads();
  const blocked = threads.filter((thread) => isCustodyBlocked(thread.id));
  const priorBlocked = new Map(
    blocked.map((thread) => [
      thread.id,
      {
        activity: pendingThreadActivity(thread),
        error: pendingThreadErrorMessage(thread),
        interruptedTurn: pendingInterruptedTurn(thread),
      },
    ]),
  );
  const blockedIds = new Set(blocked.map((thread) => thread.id));
  dbMarkLiveThreadsInactive(
    threads.filter(pendingThreadStopRequested).map((thread) => thread.id),
    [...blockedIds],
    undefined,
    admittedBlockedStates(blocked),
  );
  // Preserve admitted session metadata while fencing its stale status.
  for (const thread of blocked) {
    const current = dbGetThread(thread.id);
    if (current) projectPendingThreadState(current);
  }
  return {
    queueEvents: threads
      .filter((thread) => !blockedIds.has(thread.id))
      .map((thread) => ({
        type: "thread-follow-up-queue",
        threadId: thread.id,
        queue: null,
      })),
    inactiveEvents: threads
      .filter(
        (thread) =>
          !blockedIds.has(thread.id) &&
          (isThreadTurnActive(thread.status) ||
            (thread.status === "error" && dbGetThread(thread.id)?.status === "inactive")),
      )
      .map((thread) => ({
        type: "thread-state",
        threadId: thread.id,
        status: "inactive",
        attention: "none",
        canResumeWithConfig: thread.canResumeWithConfig,
        // Matches the row `dbMarkLiveThreadsInactive` just wrote.
        interruptedTurn: dbGetThread(thread.id)?.interruptedTurn ?? null,
      })),
    blockedEvents: blocked.flatMap((thread) => {
      const current = dbGetThread(thread.id);
      if (!current) return [];
      const prior = priorBlocked.get(thread.id)!;
      if (
        (prior.activity?.status ?? thread.status) === "error" &&
        (prior.activity?.attention ?? thread.attention) === "error" &&
        (prior.error === undefined ? thread.errorMessage : prior.error) ===
          EXECUTION_CUSTODY_ERROR &&
        (prior.activity?.canResumeWithConfig ?? thread.canResumeWithConfig) ===
          current.canResumeWithConfig &&
        ((prior.interruptedTurn === undefined ? thread.interruptedTurn : prior.interruptedTurn) ??
          null) === (current.interruptedTurn ?? null)
      )
        return [];
      return [
        {
          type: "thread-state",
          threadId: thread.id,
          agentKind: thread.agentKind,
          status: "error",
          attention: "error",
          canResumeWithConfig: current.canResumeWithConfig,
          ...(current.errorMessage ? { errorMessage: current.errorMessage } : {}),
          interruptedTurn: current.interruptedTurn ?? null,
        },
      ];
    }),
  };
}

export function refreshExecutionCustody(
  isCustodyBlocked: (threadId: string) => boolean,
  scopes: ExecutionCustodyChangedScopes = null,
): SupervisorEvent[] {
  const blocked: Thread[] = [];
  const released: Thread[] = [];
  const threads = scopes === null ? dbGetThreads() : scopes.flatMap((id) => dbGetThread(id) ?? []);
  for (const thread of threads) {
    const hasCustodyError =
      thread.status === "error" && thread.errorMessage === EXECUTION_CUSTODY_ERROR;
    if (isCustodyBlocked(thread.id)) {
      if (!hasCustodyError) blocked.push(thread);
    } else if (hasCustodyError) released.push(thread);
  }
  if (blocked.length === 0 && released.length === 0) return [];
  const affected = [...blocked, ...released];
  dbMarkLiveThreadsInactive(
    affected.filter(pendingThreadStopRequested).map((thread) => thread.id),
    blocked.map((thread) => thread.id),
    released.map((thread) => thread.id),
    admittedBlockedStates(affected),
  );
  return affected.flatMap((thread) => {
    const current = dbGetThread(thread.id);
    if (!current) return [];
    projectPendingThreadState(current);
    return [
      {
        type: "thread-state" as const,
        threadId: current.id,
        agentKind: current.agentKind,
        status: current.status,
        attention: current.attention,
        canResumeWithConfig: current.canResumeWithConfig,
        errorMessage: current.errorMessage ?? "",
        interruptedTurn: current.interruptedTurn ?? null,
      },
    ];
  });
}

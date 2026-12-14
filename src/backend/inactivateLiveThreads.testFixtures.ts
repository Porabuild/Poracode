import type { dbRecoverLiveThreads } from "@/host/db";
import { dbGetThread, dbGetThreads } from "@/host/db/projectsThreads.testFixtures";
import { EXECUTION_CUSTODY_ERROR } from "@/host/db/projectsThreads.testFixtures";
import { isThreadTurnActive, type Thread } from "@/shared/contracts";
import type { SupervisorEvent } from "@/shared/ipc";
import {
  pendingThreadStopRequested,
  pendingThreadActivity,
  pendingThreadErrorMessage,
  pendingInterruptedTurn,
  projectPendingThreadState,
} from "@/host/remote/server/pendingInterruptedTurns";
import { runtimePersistenceController } from "@/host/db/runtimePersistenceRuntime";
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

interface RecoveryEvents {
  queueEvents: SupervisorEvent[];
  inactiveEvents: SupervisorEvent[];
  blockedEvents: SupervisorEvent[];
}

function prepareRecovery(isCustodyBlocked: (threadId: string) => boolean) {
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
  const args: Parameters<typeof dbRecoverLiveThreads> = [
    threads.filter(pendingThreadStopRequested).map((thread) => thread.id),
    [...blockedIds],
    undefined,
    admittedBlockedStates(blocked),
  ];
  function events(): RecoveryEvents {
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
          // Matches the row `dbRecoverLiveThreads` just wrote.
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
  return { args, events };
}

interface CustodyTarget {
  blocked: boolean;
}

function prepareCustodyChange(
  isCustodyBlocked: (threadId: string) => boolean,
  scopes: ExecutionCustodyChangedScopes,
  pending?: ReadonlyMap<string, CustodyTarget>,
) {
  const blocked: Thread[] = [];
  const released: Thread[] = [];
  const threads = scopes === null ? dbGetThreads() : scopes.flatMap((id) => dbGetThread(id) ?? []);
  for (const thread of threads) {
    const hasCustodyError =
      pending?.get(thread.id)?.blocked ??
      (thread.status === "error" && thread.errorMessage === EXECUTION_CUSTODY_ERROR);
    if (isCustodyBlocked(thread.id)) {
      if (!hasCustodyError) blocked.push(thread);
    } else if (hasCustodyError) released.push(thread);
  }
  if (blocked.length === 0 && released.length === 0) return;
  const affected = [...blocked, ...released];
  const snapshots = affected.map((thread) => ({ thread, activity: pendingThreadActivity(thread) }));
  const args: Parameters<typeof dbRecoverLiveThreads> = [
    affected.filter(pendingThreadStopRequested).map((thread) => thread.id),
    blocked.map((thread) => thread.id),
    released.map((thread) => thread.id),
    admittedBlockedStates(affected),
  ];
  function events(superseded?: ReadonlySet<string>): SupervisorEvent[] {
    return snapshots.flatMap(({ thread, activity }) => {
      if (superseded?.has(thread.id)) return [];
      const current = dbGetThread(thread.id);
      if (!current || current.agentKind !== thread.agentKind) return [];
      // A state admitted during this transaction is queued after it. Do not
      // replace the new session's state with this earlier generation.
      const latest = pendingThreadActivity(current);
      if (latest && latest !== activity) return [];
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
  return { args, events, blocked, released };
}

import { dbMarkLiveThreadsInactive } from "@/host/db/liveThreads.testFixtures";

/** Direct opens are synchronous, including offline repair and test fixtures. */
export function inactivateLiveThreads(
  isCustodyBlocked: (threadId: string) => boolean = () => false,
) {
  const recovery = prepareRecovery(isCustodyBlocked);
  dbMarkLiveThreadsInactive(...recovery.args);
  return recovery.events();
}

export function refreshExecutionCustody(
  isCustodyBlocked: (threadId: string) => boolean,
  scopes: ExecutionCustodyChangedScopes = null,
): SupervisorEvent[] {
  const change = prepareCustodyChange(isCustodyBlocked, scopes);
  if (!change) return [];
  dbMarkLiveThreadsInactive(...change.args);
  return change.events();
}

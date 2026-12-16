import { dbProjectRecovery } from "@/host/db";
import type { SupervisorEvent } from "@/shared/ipc";
import type { ExecutionCustodyChangedScopes } from "./executionCustody/ExecutionCustodyJournal";
import { runtimePersistenceController } from "@/host/db/runtimePersistenceRuntime";
import {
  pendingThreadActivity,
  projectPendingThreadState,
  snapshotPendingInterruptedTurns,
  snapshotPendingThreadActivities,
} from "@/host/remote/server/pendingInterruptedTurns";

function capturePending(scopes: ExecutionCustodyChangedScopes) {
  const activities = snapshotPendingThreadActivities();
  const stops = snapshotPendingInterruptedTurns();
  const ids = scopes ?? new Set([...Object.keys(activities), ...Object.keys(stops)]);
  // Preserve the token identity for comparison with later admissions. Only
  // the values that affect recovery cross the native boundary.
  const pending = Object.fromEntries(
    Array.from(ids).flatMap((id) => {
      const activity = Object.hasOwn(activities, id) ? activities[id] : undefined;
      const stop = Object.hasOwn(stops, id) ? stops[id] : undefined;
      if (!activity && !stop?.turnStopRequested) return [];
      return [
        [
          id,
          {
            agentKind: activity?.agentKind,
            status: activity?.status,
            canResumeWithConfig: activity?.canResumeWithConfig,
            stoppedBy: stop?.turnStopRequested ? stop.agentKind : undefined,
          },
        ],
      ];
    }),
  );
  return { activities, pending };
}

type Receipt = Awaited<ReturnType<typeof dbProjectRecovery>>;
type Update = Receipt["updates"][number];

function stateEvent(thread: Update, reset: boolean): SupervisorEvent {
  return {
    type: "thread-state",
    threadId: thread.id,
    ...(!reset || thread.status === "error" ? { agentKind: thread.agentKind } : {}),
    status: thread.status,
    attention: thread.attention,
    canResumeWithConfig: thread.canResumeWithConfig,
    ...(!reset || thread.errorMessage ? { errorMessage: thread.errorMessage ?? "" } : {}),
    interruptedTurn: thread.interruptedTurn ?? null,
  };
}

export async function recoverLiveThreads(blocked: readonly string[]) {
  const { activities, pending } = capturePending(null);
  const { queue, updates } = await dbProjectRecovery({ projection: "reset", blocked, pending });
  const queueEvents: SupervisorEvent[] = queue.map((threadId) => ({
    type: "thread-follow-up-queue",
    threadId,
    queue: null,
  }));
  const inactiveEvents: SupervisorEvent[] = [];
  const blockedEvents: SupervisorEvent[] = [];
  for (const row of updates) {
    const latest = pendingThreadActivity(row);
    if (latest && latest !== activities[row.id]) continue;
    if (row.status === "error") {
      projectPendingThreadState(row);
      blockedEvents.push(stateEvent(row, true));
    } else inactiveEvents.push(stateEvent(row, true));
  }
  return { queueEvents, inactiveEvents, blockedEvents };
}

/** Journal admission stays synchronous. Serialize the snapshot against
 * earlier/later state writes, including a global change with unknown ids. */
export class NativeCustodyProjection {
  constructor(
    private readonly isBlocked: (id: string) => boolean,
    private readonly blockedIds: () => Promise<readonly string[]>,
    private readonly publish: (event: SupervisorEvent) => void,
    private readonly assertOwner: () => void,
  ) {}

  refresh(scopes: ExecutionCustodyChangedScopes): void {
    if (scopes?.length === 0) return;
    const scoped = scopes?.filter(this.isBlocked);
    const { activities, pending } = capturePending(scopes);
    let receipt: Receipt | undefined;
    const accepted = runtimePersistenceController.enqueueControlOperation({
      describe: "execution custody projection",
      ...(scopes === null
        ? { separatesThreadStates: true }
        : { separatesKeys: new Set(scopes.map((id) => "thread-state:" + id)) }),
      run: async () => {
        this.assertOwner();
        const blocked = scoped ?? (await this.blockedIds());
        this.assertOwner();
        receipt = await dbProjectRecovery({ projection: "custody", blocked, scopes, pending });
      },
      onCompleted: (result) => {
        if (!result.ok || !receipt) return;
        this.assertOwner();
        for (const row of receipt.updates) {
          // A later retirement or launch can supersede an in-flight receipt.
          if (this.isBlocked(row.id) !== (row.status === "error")) continue;
          const latest = pendingThreadActivity(row);
          if (latest && latest !== activities[row.id]) continue;
          projectPendingThreadState(row);
          this.publish(stateEvent(row, false));
        }
      },
    });
    if (accepted === "refused") throw new Error("Execution custody projection was refused.");
  }
}

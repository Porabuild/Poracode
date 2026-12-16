import type { Thread } from "@/shared/contracts";
import { isThreadTurnActive } from "@/shared/contracts";
export function deriveThreadTurnTiming(
  thread: Pick<
    Thread,
    "status" | "activeTurnStartedAt" | "updatedAt" | "lastTurnStartedAt" | "lastTurnEndedAt"
  >,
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

import type { RemoteBoundedTurnsPage } from "@/shared/remote/client";
import type { Thread } from "@/shared/contracts";
import { HISTORY_COMPLETED_TURNS_MAX_LIMIT } from "@/shared/remote/historyReadContract";
import { openCodeEvent } from "../events";
import { sessionId } from "../ids";
import type { RouterContext } from "./context";

// Match RemoteDesktopClient.threadCompletedTurns without fetching its first page twice.
const MAX_TURN_PAGES = 4;

async function historyMetadata(ctx: RouterContext, threadId: string) {
  const { client } = ctx.input;
  if (typeof client.boundedThreadHistory !== "function") {
    const [completedTurns, contextUsage] = await Promise.all([
      client.threadCompletedTurns(threadId).catch(() => undefined),
      client.threadContextUsage?.(threadId)?.catch(() => null),
      ctx.seedGoal(threadId),
    ]);
    return { completedTurns, contextUsage };
  }

  const first = await client
    .boundedThreadHistory(threadId, {
      completedTurnsLimit: HISTORY_COMPLETED_TURNS_MAX_LIMIT,
      omitScrollback: true,
    })
    .catch(() => null);
  if (!first) return { completedTurns: undefined, contextUsage: null };
  const { contextUsage, runtimeItems, completedTurns } = first.page;
  const goal = runtimeItems.findLast((item) => item.type === "goal");
  if (goal) ctx.recordGoal(threadId, goal.payload);
  let cursor = first.negotiation === "bounded" ? first.page.completedTurnsNextCursor : null;
  if (!cursor) return { contextUsage, completedTurns };
  const pages = [completedTurns];
  while (cursor && pages.length < MAX_TURN_PAGES) {
    const page: RemoteBoundedTurnsPage | null = await client
      .boundedThreadTurns({ threadId, cursor, limit: HISTORY_COMPLETED_TURNS_MAX_LIMIT })
      .catch(() => null);
    if (!page) break;
    pages.push(page.turns);
    cursor = page.completedTurnsNextCursor;
  }
  // An incomplete walk must never be treated as authoritative by checkpoint reconciliation.
  return { contextUsage, completedTurns: cursor ? undefined : pages.reverse().flat() };
}

export async function sessionHistoryTurns(
  ctx: RouterContext,
  thread: Thread,
  cursor: string | undefined,
) {
  const { input, directoryOf, resolveProject } = ctx;
  if (cursor !== undefined) {
    const previous = ctx.historyContinuation;
    if (previous?.threadId === thread.id && previous.cursor === cursor) return previous.turns;
    return input.client.threadCompletedTurns(thread.id).catch(() => undefined);
  }

  await input.setThreadInterests([thread.id]);
  const [{ completedTurns, contextUsage }] = await Promise.all([
    historyMetadata(ctx, thread.id),
    ctx.seedInbox(thread.id),
    ctx.seedBackgroundTasks(thread.id),
  ]);
  void ctx.reconcileCheckpoints(thread.id, completedTurns);
  if (contextUsage?.usedTokens) {
    input.events.emit(
      openCodeEvent(
        "session.usage.updated",
        {
          sessionID: sessionId(thread.id),
          cost: 0,
          tokens: {
            input: contextUsage.usedTokens,
            output: 0,
            reasoning: 0,
            cache: { read: 0, write: 0 },
          },
        },
        {
          location: {
            directory: thread.worktreePath ?? directoryOf((await resolveProject()).location),
          },
        },
      ),
    );
  }
  ctx.activeProviderID = thread.agentKind;
  return completedTurns;
}

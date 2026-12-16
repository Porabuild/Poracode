import { readDatabaseAsync } from "@/host/db/asyncReads";
import { getAsyncDatabaseWrites } from "@/host/db/asyncWrites";
import type { ThreadStatus } from "@/shared/contracts";
import { dbTouchThreadUpdatedAt } from "@/host/db";
import { isDatabaseInitialized } from "@/host/db/profileConnection";
import type { RemoteServerContext } from "./context";
import { notePendingThreadUpdatedAt, pendingThreadActivity } from "./pendingInterruptedTurns";

interface BeforeActivitySnapshot {
  readonly status: ThreadStatus;
  readonly presentationMode: "terminal" | "gui";
}

async function readThreadSnapshot(
  ctx: RemoteServerContext,
  threadId: string,
): Promise<BeforeActivitySnapshot | undefined> {
  const thread = await readDatabaseAsync("thread", [threadId]);
  if (!thread) return undefined;
  const status =
    pendingThreadActivity(thread)?.status ??
    ctx.threadLiveReadState.runtimeThreadFor(thread)?.status ??
    thread.status;
  return {
    status,
    presentationMode: thread.presentationMode ?? "terminal",
  };
}

/**
 * Persists user-driven thread activity (`updated_at`) on the host after a
 * supervisor input/request/steer/queue call succeeds. When the call itself
 * starts a new GUI turn, the resulting `thread-state` (`working`) event already
 * carries the host timestamp to live clients; otherwise (working steers, queued
 * follow-ups, terminal input without an immediate `working` transition) a
 * membership notification keeps remote clients and the managed catalog aligned.
 */
export async function beginHostThreadActivityTouch(
  ctx: RemoteServerContext,
  threadId: string,
  options: { readonly forceBroadcast?: boolean } = {},
): Promise<() => Promise<void>> {
  const owner = getAsyncDatabaseWrites();
  if (!isDatabaseInitialized()) return () => Promise.resolve();
  const before = await readThreadSnapshot(ctx, threadId);
  if (!before) return () => Promise.resolve();
  return async () => {
    if (!isDatabaseInitialized() || owner !== getAsyncDatabaseWrites()) return;
    const after = await readThreadSnapshot(ctx, threadId);
    if (!after || owner !== getAsyncDatabaseWrites()) return;
    const transitionedIntoWorking = before.status !== "working" && after.status === "working";
    if (transitionedIntoWorking) return;

    const nowIso = new Date().toISOString();
    const touched = await dbTouchThreadUpdatedAt(threadId, nowIso);
    notePendingThreadUpdatedAt(threadId, nowIso);
    if (!touched) return;

    const expectsWorkingStateEvent =
      before.presentationMode === "gui" &&
      before.status !== "working" &&
      options.forceBroadcast !== true;
    if (!expectsWorkingStateEvent) {
      ctx.publishThreadsChanged([threadId]);
    }
  };
}

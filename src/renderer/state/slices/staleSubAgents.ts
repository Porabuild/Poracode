import type { RuntimeEvent, ToolCallPayload } from "@/shared/contracts";
import { msg } from "@/shared/messages";
import {
  interruptDelegatedAgentToolPayload,
  isDelegatedAgentTool,
} from "@/shared/toolCallClassification";
import type { RuntimeChatItem } from "./runtimeEventSlice";

/**
 * Crossagent runs are owned by the supervisor process, not by the parent
 * session: a parent error, an idle session, and renderer item eviction do not
 * stop them. An explicit parent Stop cancels every live run for that thread
 * (foreground, background and in-flight continuations) without evicting its
 * receipts; close cancels and evicts every run via `cancelAllForThread`, any
 * thread restart tears the runs down with it, and the supervisor process
 * exiting kills the rest. A run tile that streamed live in this renderer
 * session therefore may still be tracked by the same supervisor session, so
 * reconciliation must never paint it as failed — the authoritative settle tile
 * (completed/failed/cancelled) eventually arrives and ends the row.
 *
 * Remembering ids for the renderer session lifetime is what makes the check
 * precise: an app restart clears the set, and tiles hydrated from the DB then
 * belong to runs that died with the previous supervisor, so they are still
 * terminated as orphaned. Backend supervisor resets and remote host teardowns
 * clear their entries explicitly (see `pruneLiveObservedCrossagentItems`).
 */
const liveObservedCrossagentItems = new Set<string>();

export interface StaleSubAgentReconcileOptions {
  preserveObservedLive?: boolean;
  force?: boolean;
  preserveCrossagent?: boolean;
  /**
   * The thread's agent session is known to be gone (it exited, or its status
   * turned inactive). The background agent rows that session settled are
   * orphans from here on, so a fallback may terminate them too.
   */
  sessionEnded?: boolean;
}

function liveObservedKey(threadId: string, itemId: string): string {
  return `${threadId}\u0000${itemId}`;
}

/**
 * Record Crossagent run tiles from live runtime events so stale reconciliation
 * keeps them running. Called on the live-event ingestion path only — DB
 * hydration and snapshot replays must not mark items (their runs may belong
 * to a dead supervisor session).
 *
 * A live `item.started` proves the tile began under the currently attached
 * supervisor; a live `item.updated` proves the supervisor still tracks the run
 * (mid-run attaches never see the start again — the first frame they observe
 * is a progress update). Marking a settled row is inert: reconciliation only
 * ever touches rows that still read as running.
 */
export function markLiveCrossagentItems(threadId: string, events: readonly RuntimeEvent[]): void {
  for (const event of events) {
    if (event.type !== "item.started" && event.type !== "item.updated") continue;
    if (event.type === "item.started" && event.itemType !== "tool_call") continue;
    const payload = event.payload as ToolCallPayload | undefined;
    if (payload?.isCrossagent === true) {
      liveObservedCrossagentItems.add(liveObservedKey(threadId, event.itemId));
    }
  }
}

function isLiveObservedCrossagentItem(threadId: string, itemId: string): boolean {
  return liveObservedCrossagentItems.has(liveObservedKey(threadId, itemId));
}

/** Drop all live-observation records (app-session reset, tests). */
export function clearLiveObservedCrossagentItems(): void {
  liveObservedCrossagentItems.clear();
}

/**
 * Drop live-observation records for the threads `matches` selects. Used when
 * the owning host sessions die — remote host teardown/restart prunes that
 * host's thread prefix (`remote:<id>:thread:`), a local backend supervisor
 * reset prunes everything except remote threads (their hosts did not reset).
 * Surviving entries would preserve their tiles as "running" forever.
 */
export function pruneLiveObservedCrossagentItems(matches: (threadId: string) => boolean): void {
  for (const key of liveObservedCrossagentItems) {
    const threadId = key.slice(0, key.indexOf("\u0000"));
    if (matches(threadId)) liveObservedCrossagentItems.delete(key);
  }
}

/**
 * A delegated-agent row (native sub-agent or Crossagents run) that still reads
 * as running. Once the session that owned it is gone — exited, or replaced by
 * another provider in place — nothing will ever complete it.
 */
export function isStaleSubAgentItem(item: RuntimeChatItem): boolean {
  if (item.type !== "tool_call") return false;
  const payload = item.payload as ToolCallPayload | undefined;
  if (!isDelegatedAgentTool(payload)) return false;
  return item.state !== "completed" || payload?.status === "running";
}

export function terminateSubAgentItem(item: RuntimeChatItem): RuntimeChatItem {
  const payload: ToolCallPayload = (item.payload as ToolCallPayload | undefined) ?? {
    name: "Task",
    status: "error",
  };
  return {
    ...item,
    state: "completed",
    payload: interruptDelegatedAgentToolPayload(payload, msg("runtime.delegatedAgentInterrupted")),
  };
}

/**
 * Terminate every stale delegated-agent row in a thread's item map. Returns the
 * replacement map, or undefined when nothing needed terminating so callers can
 * skip the state write. `preserveObservedLive` keeps rows this renderer saw
 * stream live, for reconciles that run while the session may still be up.
 *
 * Live-observed Crossagent rows are kept unless `force` is set: the supervisor
 * session that started them is still alive in this app session (parent errors,
 * idle states, and item eviction do not stop Crossagent runs), so their
 * authoritative settle tile will arrive. `force` is for paths where the
 * supervisor has already cancelled the runs — provider switch tears the thread
 * down through `closeThread`, which runs `cancelAllForThread`. Rows hydrated
 * from the DB were never observed live; their runs died with the previous
 * supervisor session and they always terminate — UNLESS `preserveCrossagent`
 * is set, for data sources whose host settles orphaned Crossagent rows itself
 * (boot and supervisor-reset sweeps), which makes a hydrated running row a
 * live run of the currently attached supervisor.
 */
export function terminateStaleSubAgentItems(
  threadId: string,
  items: Readonly<Record<string, RuntimeChatItem>>,
  options?: StaleSubAgentReconcileOptions,
): Record<string, RuntimeChatItem> | undefined {
  let nextItems: Record<string, RuntimeChatItem> | undefined;
  for (const [id, item] of Object.entries(items)) {
    if (options?.preserveObservedLive === true && item.observedLive === true) continue;
    if (!isStaleSubAgentItem(item)) continue;
    const payload = item.payload as ToolCallPayload | undefined;
    // A background agent row (`subAgentBackground`) belongs to a session that
    // outlives the turn which launched it: the host settles the row itself
    // when the agent's work ends, at session teardown, and in the boot and
    // supervisor reset sweeps. A client that reads such a row back from
    // storage cannot tell a live run from a leftover by the thread's status,
    // so a reconcile that only suspects an orphan leaves it running. Only one
    // that knows better — `sessionEnded`, or `force` for a session already
    // torn down — terminates it as a fallback.
    if (
      options?.sessionEnded !== true &&
      options?.force !== true &&
      payload?.subAgentBackground === true
    )
      continue;
    if (
      options?.force !== true &&
      payload?.isCrossagent === true &&
      (options?.preserveCrossagent === true || isLiveObservedCrossagentItem(threadId, id))
    )
      continue;
    nextItems ??= { ...items };
    nextItems[id] = terminateSubAgentItem(item);
  }
  return nextItems;
}

import { tuiThreadModel } from "./modelRuntime";
import type { Thread, ProjectLocation, AgentStatus } from "@/shared/contracts";
import type { RemoteProject } from "@/shared/remote";
import type { SessionInfo } from "@opencode/client";
import type { PersistedRuntimeItem } from "@/shared/ipc/schemas";
import { toolCallPayloadSchema } from "@/shared/contracts/runtimeEvent";
import { record } from "./helpers";
import { logAdapterDebug } from "../diagnostics";
import { parseSubSessionId, sessionId, subSessionId, threadId } from "../ids";
import { REMOTE_BOUNDED_READS_CAPABILITY } from "@/shared/remote/clientBoundedReads";
import type { RouterContext, ThreadContinuation } from "./context";

const THREAD_LIST_SCAN_MAX_PAGES = 10;

/** Thread projection helpers: sessions, sub-sessions, paging, and cursors. */
export function createThreads(ctx: RouterContext) {
  const projectLocation = (value: RemoteProject): ProjectLocation => value.location;
  const directoryOf = (value: ProjectLocation) =>
    value.kind === "wsl" ? value.uncPath : value.path;

  const toSession = (value: Thread, currentProject: RemoteProject): SessionInfo => {
    const sessionDirectory = value.worktreePath ?? ctx.directoryOf(currentProject.location);
    const output = {
      id: sessionId(value.id),
      projectID: currentProject.id,
      agent: value.config.mode === "plan" ? "plan" : "build",
      model: ctx.crewSessionModel(sessionId(value.id)) ?? tuiThreadModel(value),
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: Date.parse(value.createdAt), updated: Date.parse(value.updatedAt) },
      title: value.title,
      // poracode: child threads (isSubAgent) surface as subsessions.
      ...(value.parentThreadId ? { parentID: sessionId(value.parentThreadId) } : {}),
      ...(ctx.pendingReverts.has(sessionId(value.id))
        ? { revert: { messageID: ctx.pendingReverts.get(sessionId(value.id))!.messageID } }
        : {}),
      location: { directory: sessionDirectory },
    } satisfies SessionInfo;
    return output;
  };

  // Virtual read-only subsessions for subagent task items: the canonical
  // tool_call payload carries no child-thread reference, so each subagent item
  // becomes a `ses_<thread>__<item>` session whose messages are the parent's
  // items nested under it via `parentItemId`.
  const listThreadItems = async (rawThreadId: string) => {
    // Pages arrive newest-first (each beforePosition step goes one page
    // older), so reverse page order to get a chronological array.
    const pages: PersistedRuntimeItem[][] = [];
    let beforePosition: number | undefined;
    for (;;) {
      const page = await ctx.input.client.threadRuntimeItemsPage({
        threadId: rawThreadId,
        ...(beforePosition !== undefined ? { beforePosition } : {}),
        limit: 500,
      });
      pages.push(page.items);
      if (page.nextCursor == null) break;
      beforePosition = page.nextCursor;
      if (pages.length >= 200) {
        if (ctx.debug)
          void logAdapterDebug(ctx.input.bootstrap.home, {
            source: "items.page-cap",
            threadId: rawThreadId,
            pages: pages.length,
          });
        break;
      }
    }
    return pages.reverse().flat();
  };

  const isSubAgentItem = (item: PersistedRuntimeItem) =>
    item.type === "tool_call" &&
    toolCallPayloadSchema.safeParse(item.payload).data?.isSubAgent === true;

  // A `ses_<thread>__<item>` id is a live subsession only when no real thread
  // resolves to the same id — real thread ids always win.
  // poracode: desktop terminal-mode threads are hidden in the TUI. A thread's
  // presentation resolves like the renderer model picker: the thread's own
  // field first, then its provider's capability, defaulting to "terminal".
  const presentationOf = (value: Thread, statusList: AgentStatus[]) =>
    value.presentationMode ??
    statusList.find((status) => status.kind === value.agentKind)?.capabilities.presentationMode ??
    "terminal";
  const isGuiThread = (value: Thread, statusList: AgentStatus[]) =>
    presentationOf(value, statusList) === "gui";
  const guiThreads = async () => {
    const threads = await listThreads();
    const statusList =
      typeof ctx.input.client.agentStatuses === "function" ? await ctx.agentStatuses() : [];
    return threads.filter((value) => ctx.isGuiThread(value, statusList));
  };
  // The visibility gates resolve the thread from the cache (kept current by
  // listThreads + refreshChangedThreads) and only fetch on a miss, so hot
  // routes (prompt/interrupt) do not add a host round-trip.
  const cachedThreadById = async (rawId: string) => {
    let hit = ctx.threadCache.get(rawId);
    if (!hit && typeof ctx.input.client.boundedThreadListPage === "function")
      hit = await ctx.findThreadById(rawId);
    return hit;
  };
  // Modules under adapter/router/ reach helpers still declared here through
  // the shared context until their own extraction; bridge at the source.
  const statusListNow = async () =>
    typeof ctx.input.client.agentStatuses === "function" ? await ctx.agentStatuses() : [];
  const isHiddenThread = async (rawId: string) => {
    const hit = await cachedThreadById(rawId);
    return hit !== undefined && !ctx.isGuiThread(hit, await statusListNow());
  };
  const visibleThread = async (rawId: string) => {
    const hit = await cachedThreadById(rawId);
    return hit !== undefined && ctx.isGuiThread(hit, await statusListNow()) ? hit : undefined;
  };

  const isLiveSubSession = async (session: string) => {
    if (!parseSubSessionId(session)) return false;
    const { parent, itemId } = await resolveSessionThread(session);
    return (
      !!parent &&
      (await listThreadItems(parent.id)).some(
        (value) => value.id === itemId && ctx.isSubAgentItem(value),
      )
    );
  };

  const toSubSession = (
    parent: Thread,
    item: PersistedRuntimeItem,
    currentProject: RemoteProject,
  ): SessionInfo => {
    const payload = toolCallPayloadSchema.safeParse(item.payload);
    return {
      id: subSessionId(parent.id, item.id),
      projectID: currentProject.id,
      agent: parent.config.mode === "plan" ? "plan" : "build",
      model: tuiThreadModel(parent),
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: Date.parse(parent.createdAt), updated: Date.parse(parent.updatedAt) },
      title:
        (payload.success ? (payload.data.title ?? payload.data.name) : undefined) ??
        "Subagent session",
      parentID: sessionId(parent.id),
      location: { directory: ctx.directoryOf(currentProject.location) },
    } satisfies SessionInfo;
  };

  const collectThreads = (page: { threads: Thread[] }) => {
    for (const value of page.threads) {
      ctx.threadCache.set(value.id, value);
      const model = tuiThreadModel(value);
      ctx.input.registerThreadContext(value.id, {
        agent: value.config.mode === "plan" ? "plan" : "build",
        providerID: model.providerID,
        model: model.id,
        location: { directory: value.worktreePath ?? ctx.input.bootstrap.directory },
      });
    }
  };
  const threadListPage: RouterContext["threadListPage"] = async (continuation) => {
    const options = { mode: "page", order: "updated", limit: 100 } as const;
    const result = await ctx.input.client.boundedThreadListPage(
      continuation ? { ...options, ...continuation } : options,
    );
    collectThreads(result.page);
    const cursor = result.page.nextCursor;
    const after = result.negotiation === "bounded" ? { reads: result.page.reads } : undefined;
    return {
      threads: result.page.threads,
      hasMore: !!cursor,
      ...(cursor && after ? { next: { cursor, after } } : {}),
    };
  };
  const listThreads = async () => (await threadListPage()).threads;

  // Return true only at the actual end. A capped or unproven walk can't establish deletion.
  const walkThreadPages: RouterContext["walkThreadPages"] = async (visit) => {
    let next: ThreadContinuation | undefined;
    for (let page = 0; page < THREAD_LIST_SCAN_MAX_PAGES; page++) {
      const result = await threadListPage(next);
      if (visit(result.threads) || !result.next) return !result.hasMore;
      next = result.next;
    }
    return false;
  };
  const findThreadsById: RouterContext["findThreadsById"] = async (ids, stopWhen) => {
    const wanted = new Set(ids);
    const matches = new Map<string, Thread>();
    const exhausted = await walkThreadPages((threads) => {
      for (const thread of threads) {
        if (!wanted.delete(thread.id)) continue;
        matches.set(thread.id, thread);
        if (!wanted.size || stopWhen?.(thread)) return true;
      }
      return false;
    });
    return { matches, exhausted };
  };
  const findThreadById = async (rawId: string) =>
    (await findThreadsById([rawId])).matches.get(rawId);
  const readThread = async (rawId: string) => {
    const hit = await findThreadById(rawId);
    return hit && isGuiThread(hit, await statusListNow()) ? hit : undefined;
  };
  // A virtual parent may precede a real session with the same encoded ID.
  const resolveSessionThread: RouterContext["resolveSessionThread"] = async (session) => {
    const rawId = threadId(session);
    const sub = parseSubSessionId(session);
    if (!sub) {
      const remoteThread = await readThread(rawId);
      return remoteThread ? { remoteThread } : {};
    }
    const statuses = await statusListNow();
    const { matches } = await findThreadsById(
      [rawId, sub.threadId],
      (thread) => thread.id === rawId && isGuiThread(thread, statuses),
    );
    const direct = matches.get(rawId);
    if (direct && isGuiThread(direct, statuses)) return { remoteThread: direct };
    const parent = matches.get(sub.threadId);
    return parent && isGuiThread(parent, statuses) ? { parent, itemId: sub.itemId } : {};
  };

  const encodeThreadCursor = (next: ThreadContinuation) =>
    `tp1.${Buffer.from(JSON.stringify(next), "utf8").toString("base64url")}`;
  const decodeThreadCursor = (value: string | null): ThreadContinuation | undefined => {
    if (!value?.startsWith("tp1.")) return undefined;
    try {
      const { cursor, after } = record(
        JSON.parse(Buffer.from(value.slice(4), "base64url").toString("utf8")),
      );
      if (
        typeof cursor === "string" &&
        cursor &&
        record(after).reads === REMOTE_BOUNDED_READS_CAPABILITY
      )
        return { cursor, after: { reads: REMOTE_BOUNDED_READS_CAPABILITY } };
    } catch {
      return undefined;
    }
  };

  return {
    projectLocation,
    directoryOf,
    toSession,
    listThreadItems,
    isSubAgentItem,
    presentationOf,
    isGuiThread,
    guiThreads,
    cachedThreadById,
    statusListNow,
    isHiddenThread,
    visibleThread,
    isLiveSubSession,
    toSubSession,
    collectThreads,
    threadListPage,
    listThreads,
    walkThreadPages,
    findThreadsById,
    findThreadById,
    readThread,
    resolveSessionThread,
    encodeThreadCursor,
    decodeThreadCursor,
  };
}

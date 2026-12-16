import { EXPERIMENT_STORE_KEY } from "@/shared/contracts";
import { experimentStoreRevision } from "@/host/db/experimentStore";
import {
  dbGetProjects,
  dbGetState,
  dbGetThread,
  dbGetProject,
  dbGetThreads,
  dbGetThreadsPage,
  dbFindProjectByLocation,
} from "@/host/db/projectsThreads.testFixtures";
import {
  dbGetThreadRuntimeItemCommitted,
  dbGetThreadRuntimeSummariesCommitted,
  dbReadThreadRuntimeItemsPage,
  dbReadThreadRuntimeItems,
  dbReadLatestThreadGoalItem,
  dbGetThreadCompletedTurns,
  dbGetThreadContextUsage,
} from "@/host/db/runtimeReferenceReads.testFixtures";
import { dbGetThreadTerminalScrollback } from "@/host/db/terminalScrollback.testFixtures";
import type {
  DatabaseReadArguments,
  DatabaseReadOperation,
  DatabaseReadResult,
} from "@/host/db/databaseReadOperations";
import {
  LEGACY_RUNTIME_PAGE_LIMIT,
  LEGACY_RUNTIME_PAGE_TARGET_ENTRIES,
} from "@/host/db/runtimeTimelineReads";

// Owner-free HTTP/projection fixtures mock the aggregate read boundary. Native
// transactions, admission, and worker retirement are exercised with real SQLite
// in asyncReads.test.ts and asyncHistoryReads.test.ts.
function summariesFor(threads: ReturnType<typeof dbGetThreads>) {
  const ids = threads.filter((thread) => !thread.archived).map((thread) => thread.id);
  return ids.length ? dbGetThreadRuntimeSummariesCommitted(ids) : {};
}

export function readLegacyShellCatalog(options: { threadListLimit?: number }) {
  const page =
    options.threadListLimit === undefined
      ? null
      : dbGetThreadsPage({ limit: options.threadListLimit });
  const threads = page?.threads ?? dbGetThreads();
  return {
    projects: dbGetProjects(),
    threads,
    summaries: summariesFor(threads),
    nextCursor: page?.nextCursor ?? null,
  };
}

export function readLegacyThreadCatalog(input: Parameters<typeof dbGetThreadsPage>[0]) {
  const page = dbGetThreadsPage(input);
  return { ...page, summaries: summariesFor(page.threads) };
}

export function readCommittedRuntimeSnapshot(
  threadId: string,
  options: {
    runtimePage?: boolean;
    targetTimelineEntryCount?: number;
    terminalScrollback?: boolean;
  },
) {
  const runtimePage = options.runtimePage
    ? dbReadThreadRuntimeItemsPage(
        threadId,
        undefined,
        LEGACY_RUNTIME_PAGE_LIMIT,
        options.targetTimelineEntryCount ?? LEGACY_RUNTIME_PAGE_TARGET_ENTRIES,
      )
    : null;
  return {
    runtimePage,
    runtimeItems: runtimePage?.items ?? dbReadThreadRuntimeItems(threadId),
    latestGoal: runtimePage ? dbReadLatestThreadGoalItem(threadId) : null,
    completedTurns: dbGetThreadCompletedTurns(threadId),
    contextUsage: dbGetThreadContextUsage(threadId),
    terminalScrollback: options.terminalScrollback ? dbGetThreadTerminalScrollback(threadId) : "",
  };
}

export function readFixtureDatabaseAsync<K extends DatabaseReadOperation>(
  operation: K,
  args: DatabaseReadArguments<K>,
): Promise<DatabaseReadResult<K>> {
  return Promise.resolve().then(async () => {
    if (operation === "imageReference") {
      const [input] = args as DatabaseReadArguments<"imageReference">;
      if (input.mode !== "full") return null as DatabaseReadResult<K>;
      const { readAtInlineImagePath } = await import("@/shared/inlineImagePayload");
      const item = dbGetThreadRuntimeItemCommitted(input.threadId, input.itemId, {
        includeStreams: false,
        rehydrateInlineImages: false,
      });
      const value = readAtInlineImagePath(item?.payload, input.path);
      return (
        typeof value === "string" ? { kind: "inline", value } : null
      ) as DatabaseReadResult<K>;
    }
    if (operation === "catalogMembership") {
      const [request] = args as DatabaseReadArguments<"catalogMembership">;
      const existingThreadIds = new Set(dbGetThreads().map((t) => t.id));
      const existingProjectIds = new Set(dbGetProjects().map((p) => p.id));
      return {
        existingThreadIds: (request.threadIds ?? []).filter((id) => existingThreadIds.has(id)),
        existingProjectIds: (request.projectIds ?? []).filter((id) => existingProjectIds.has(id)),
      } as DatabaseReadResult<K>;
    }
    if (operation === "projects")
      return dbGetProjects().slice(0, args[0] as number | undefined) as DatabaseReadResult<K>;
    if (operation === "projectThreadIds")
      return dbGetThreads()
        .filter((t) => t.projectId === args[0] && (!args[1] || t.status === "working"))
        .slice(0, args[1] ? 1 : undefined)
        .map((t) => t.id) as DatabaseReadResult<K>;
    if (operation === "experimentAuthority") {
      const [checkouts, threadId] = args as DatabaseReadArguments<"experimentAuthority">;
      const raw = dbGetState(EXPERIMENT_STORE_KEY);
      return {
        raw,
        revision: experimentStoreRevision(raw),
        groupId: threadId ? dbGetThread(threadId)?.groupId : undefined,
        projects: checkouts && raw ? dbGetProjects() : [],
        threads: checkouts && raw ? dbGetThreads() : [],
      } as DatabaseReadResult<K>;
    }
    if (operation === "locationRegistry")
      return { projects: dbGetProjects(), worktrees: dbGetThreads() } as DatabaseReadResult<K>;
    if (operation === "projectByLocation")
      return dbFindProjectByLocation(
        ...(args as DatabaseReadArguments<"projectByLocation">),
      ) as DatabaseReadResult<K>;
    if (operation === "threadContext") {
      const [id, projectId] = args as DatabaseReadArguments<"threadContext">;
      const thread = dbGetThread(id);
      const project = projectId ?? thread?.projectId;
      return { thread, project: project ? dbGetProject(project) : null } as DatabaseReadResult<K>;
    }
    if (operation === "worktreeThreads") {
      return dbGetThreads().flatMap((t) =>
        t.worktreePath && (!args[0] || args[0] === t.projectId)
          ? [{ ...t, isWindows: dbGetProject(t.projectId)?.location.kind === "windows" }]
          : [],
      ) as DatabaseReadResult<K>;
    }
    if (operation === "thread") return dbGetThread(args[0] as string) as DatabaseReadResult<K>;
    if (operation === "project") return dbGetProject(args[0] as string) as DatabaseReadResult<K>;
    if (operation === "wslDistros")
      return [
        ...new Set(
          dbGetProjects().flatMap((project) =>
            !project.disabled && project.location.kind === "wsl" ? [project.location.distro] : [],
          ),
        ),
      ] as DatabaseReadResult<K>;
    if (operation === "legacyShellCatalog") {
      const [options] = args as DatabaseReadArguments<"legacyShellCatalog">;
      return readLegacyShellCatalog(options) as DatabaseReadResult<K>;
    }
    if (operation === "legacyThreadCatalog") {
      const [input] = args as DatabaseReadArguments<"legacyThreadCatalog">;
      return readLegacyThreadCatalog(input) as DatabaseReadResult<K>;
    }
    if (operation === "runtimeSnapshot") {
      const [id, options] = args as DatabaseReadArguments<"runtimeSnapshot">;
      return readCommittedRuntimeSnapshot(id, options) as DatabaseReadResult<K>;
    }
    if (operation.startsWith("profile")) {
      const { executeDatabaseRead } = await import("@/host/db/databaseReadOperations.testFixtures");
      return executeDatabaseRead(operation, args);
    }
    throw new Error("Unexpected fixture read " + operation);
  });
}

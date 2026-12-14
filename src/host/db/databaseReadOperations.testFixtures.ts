import { dbGetProjects, dbGetThreads, dbGetProject } from "./activity.testFixtures";
import { EXPERIMENT_STORE_KEY } from "@/shared/contracts";
import { experimentStoreRevision } from "@/host/db/experimentStore";
import type {
  DatabaseReadOperation,
  DatabaseReadArguments,
  DatabaseReadResult,
  DatabaseReadOperations,
} from "./databaseReadOperations";
import { readCommittedRuntimeSnapshot } from "./runtimeSnapshotRead.testFixtures";
import {
  dbReadCommittedRuntimeItemImageBlob,
  dbReadCommittedRuntimeItemImageRefMeta,
  dbReadInlineImageBlobPreviewSource,
} from "./runtimeInlineImageReads.testFixtures";
import { readAtInlineImagePath } from "@/shared/inlineImagePayload";
import { dbReadRuntimePresentationSource } from "./runtimePresentationReads.testFixtures";
import { dbReadThreadHistoryItemMetadata } from "./historyReads.testFixtures";
import { readProjectedHistoryWindow } from "../remote/server/historyWindow.testFixtures";
import {
  dbReadCompletedTurnPhase1,
  dbReadCompletedTurnPhase2,
} from "./completedTurnPages.testFixtures";
import {
  packCompletedTurnsWithinSoftTarget,
  refuseOversizedCompletedTurn,
} from "../remote/server/historyReadBudget";
import { HISTORY_TURNS_SOFT_PACK_WIRE_BYTES } from "@/shared/remote/historyReadContract";
import { readHistoryCacheRevision } from "./historyCacheRevision";
import { getSqlite } from "./connection";
import {
  buildCoreStatsProjection,
  buildTokenStatsProjection,
} from "../profile/rollup.testFixtures";
import { readConversationSearchPage } from "./conversationSearchReads.testFixtures";
import { readRuntimeSnapshot } from "./runtimeReadSnapshot";
import {
  dbReadLatestThreadGoalItem,
  dbReadThreadPromptIndex,
  dbReadThreadConversationItemsPage,
  dbReadThreadOpenRequestItems,
  dbReadThreadRuntimeItems,
  dbReadThreadRuntimeItemsPage,
  dbReadThreadRuntimeItemCursor,
  dbReadThreadRuntimeItemsAfter,
  dbGetThreadCompletedTurns,
  dbGetThreadContextUsage,
  dbGetThreadTokenUsage,
} from "./runtimeReferenceReads.testFixtures";
import { dbGetThreadRuntimeItemCommitted } from "./runtimeItemRead.testFixtures";
import {
  dbGetTraySnapshot,
  dbFindProjectByLocation,
  dbGetThread,
  dbGetState,
  dbGetThreadsPage,
} from "./projectsThreads.testFixtures";
import { readLegacyShellCatalog, readLegacyThreadCatalog } from "./legacyCatalogReads.testFixtures";
import { assertLegacySnapshotWithinReservation } from "../remote/server/legacyReadPrecheck.testFixtures";
import {
  readBoundedHistorySnapshotData,
  readBoundedHistoryItems,
  readBoundedCompletedTurnPage,
} from "../remote/server/boundedHistoryDatabaseReads.testFixtures";
import {
  buildCatalogThreadListPage,
  buildCatalogProjectListPage,
  readCatalogShellSnapshotPage,
  restoreCatalogReadProjection,
  type CatalogReadProjection,
  type CatalogReadNegotiation,
} from "../remote/server/catalogPageBuilders.testFixtures";
import {
  dbReadCatalogProjectPhase1,
  dbReadCatalogProjectSummaries,
} from "./catalogReads.testFixtures";

export function readLocationRegistry(kind?: import("@/shared/contracts").ProjectLocation["kind"]) {
  const projects = dbGetProjects()
    .filter((p) => !kind || p.location.kind === kind)
    .map(({ id, location, remoteId }) => ({ id, location, ...(remoteId ? { remoteId } : {}) }));
  const ids = new Set(projects.map((p) => p.id));
  return {
    projects,
    worktrees: dbGetThreads().flatMap(({ projectId, worktreePath }) =>
      worktreePath && ids.has(projectId) ? [{ projectId, worktreePath }] : [],
    ),
  };
}

function readThreadContext(id: string, projectId?: string) {
  const thread = dbGetThread(id);
  const project = projectId ?? thread?.projectId;
  return { thread, project: project ? dbGetProject(project) : null };
}
function readWorktreeThreads(projectId?: string) {
  return dbGetThreads().flatMap((t) =>
    t.worktreePath && (!projectId || projectId === t.projectId)
      ? [
          {
            id: t.id,
            projectId: t.projectId,
            worktreePath: t.worktreePath,
            ...(t.worktreeBranch ? { worktreeBranch: t.worktreeBranch } : {}),
            isWindows: dbGetProject(t.projectId)?.location.kind === "windows",
          },
        ]
      : [],
  );
}

/** Independent SQLite oracle for parity tests. Managed hosts always dispatch reads to Rust. */
export const databaseReadOperations = {
  conversationSearch: readConversationSearchPage,
  legacyShellCatalog(options: Parameters<typeof readLegacyShellCatalog>[0]) {
    assertLegacySnapshotWithinReservation(options);
    return readLegacyShellCatalog(options);
  },
  legacyThreadCatalog: readLegacyThreadCatalog,
  traySnapshot: dbGetTraySnapshot,
  threadContext: readThreadContext,
  worktreeThreads: readWorktreeThreads,
  thread: dbGetThread,
  project: dbGetProject,
  historyRevision(threadId: string) {
    return readHistoryCacheRevision(getSqlite(), threadId) ?? null;
  },
  catalogMembership({
    threadIds = [],
    projectIds = [],
  }: import("@/shared/remote/catalogReadContract").CatalogMembershipRequest) {
    return {
      existingThreadIds: threadIds.filter((id) => dbGetThread(id)),
      existingProjectIds: projectIds.filter((id) => dbGetProject(id)),
    };
  },
  wslDistros() {
    return [
      ...new Set(
        dbGetProjects().flatMap((project) =>
          !project.disabled && project.location.kind === "wsl" ? [project.location.distro] : [],
        ),
      ),
    ];
  },
  projects: (limit) => dbGetProjects().slice(0, limit),
  experimentAuthority: (checkouts, threadId) => {
    const raw = dbGetState(EXPERIMENT_STORE_KEY);
    const groupId = threadId ? dbGetThread(threadId)?.groupId : undefined;
    return {
      raw,
      revision: experimentStoreRevision(raw),
      ...(groupId ? { groupId } : {}),
      projects: checkouts ? dbGetProjects() : [],
      threads: checkouts ? dbGetThreads() : [],
    };
  },
  notificationInfo: (id) => {
    const t = dbGetThread(id);
    return t
      ? {
          title: t.title,
          project: dbGetProject(t.projectId)?.name ?? null,
          ...(t.threadStatusSource ? { threadStatusSource: t.threadStatusSource } : {}),
        }
      : null;
  },
  projectThreadIds: (projectId, workingOnly) =>
    dbGetThreads()
      .filter((t) => t.projectId === projectId && (!workingOnly || t.status === "working"))
      .slice(0, workingOnly ? 1 : undefined)
      .map((t) => t.id),
  projectByLocation: (location) => dbFindProjectByLocation(location),
  locationRegistry: readLocationRegistry,
  threads: dbGetThreads,
  threadsPage: dbGetThreadsPage,
  state: dbGetState,
  runtimeCursor: dbReadThreadRuntimeItemCursor,
  runtimeItemsAfter: dbReadThreadRuntimeItemsAfter,
  catalogThreadPage(
    projection: CatalogReadProjection,
    negotiation: CatalogReadNegotiation,
    cursor: string | undefined,
  ) {
    return buildCatalogThreadListPage(
      restoreCatalogReadProjection(projection),
      negotiation,
      cursor,
    );
  },
  catalogProjectPage(negotiation: CatalogReadNegotiation, cursor: string | undefined) {
    return buildCatalogProjectListPage({ seq: 0, options: {} }, negotiation, cursor);
  },
  catalogProjectPhase1: dbReadCatalogProjectPhase1,
  catalogProjectSummaries: dbReadCatalogProjectSummaries,
  catalogShell(projection: CatalogReadProjection, negotiation: CatalogReadNegotiation) {
    return readCatalogShellSnapshotPage(projection, negotiation);
  },
  imageReference(input) {
    const { threadId, itemId, path, mode } = input;
    const meta = dbReadCommittedRuntimeItemImageRefMeta(threadId, itemId, path);
    if (mode === "metadata") return meta ? { kind: "metadata", hash: meta.blobHash } : null;
    if (meta) {
      if (input.mode === "preview" && (input.hash !== meta.blobHash || input.bytes !== meta.bytes))
        return null;
      const image =
        mode === "preview"
          ? dbReadInlineImageBlobPreviewSource(meta.blobHash)
          : dbReadCommittedRuntimeItemImageBlob(threadId, itemId, path);
      return image
        ? {
            kind: "blob",
            hash: meta.blobHash,
            mime: image.mime,
            data: image.data.toString("base64"),
          }
        : null;
    }
    if (mode === "preview") return null;
    const payload = dbGetThreadRuntimeItemCommitted(threadId, itemId, {
      includeStreams: false,
      rehydrateInlineImages: false,
    })?.payload;
    const value = readAtInlineImagePath(payload, path);
    return typeof value === "string" ? { kind: "inline", value } : null;
  },
  historyDetail(threadId, itemId, caps) {
    const meta = dbReadThreadHistoryItemMetadata(threadId, itemId);
    if (!meta) return null;
    return {
      item: readProjectedHistoryWindow(threadId, [meta], caps.maxWireBytes, caps).projectedDesc[0]!,
      position: meta.position,
    };
  },
  historyResume(threadId, limit, caps) {
    const thread = dbGetThread(threadId);
    if (!thread) throw new Error("Missing fixture thread.");
    const page = dbReadCompletedTurnPhase1(threadId, { limit });
    const { packed } = packCompletedTurnsWithinSoftTarget(
      page.rows,
      HISTORY_TURNS_SOFT_PACK_WIRE_BYTES,
    );
    refuseOversizedCompletedTurn(packed[0], caps);
    const turns = dbReadCompletedTurnPhase2(
      threadId,
      packed.map((turn) => turn.idx),
    );
    return {
      thread,
      turns,
      more: page.moreBeyondWindow || turns.length < page.rows.length,
      contextUsage: dbGetThreadContextUsage(threadId),
    };
  },
  presentationSources(threadId, itemIds, commands) {
    let remaining = 16 * 1024 * 1024;
    return itemIds.map((itemId) => {
      const source = dbReadRuntimePresentationSource(
        threadId,
        itemId,
        Math.min(4 * 1024 * 1024, remaining),
        commands ? ["command_execution"] : ["tool_call", "dynamic_tool_call", "mcp_tool_call"],
      );
      if (source.status === "ready") remaining -= source.sourceBytes;
      return source;
    });
  },
  boundedSnapshot: readBoundedHistorySnapshotData,
  boundedItems: readBoundedHistoryItems,
  completedTurnPage: readBoundedCompletedTurnPage,
  openRequestItems: dbReadThreadOpenRequestItems,
  runtimeItems: dbReadThreadRuntimeItems,
  runtimePage: dbReadThreadRuntimeItemsPage,
  conversationPage: dbReadThreadConversationItemsPage,
  runtimeItem: dbGetThreadRuntimeItemCommitted,
  latestGoal: dbReadLatestThreadGoalItem,
  promptIndex: dbReadThreadPromptIndex,
  completedTurns: dbGetThreadCompletedTurns,
  contextUsage: dbGetThreadContextUsage,
  tokenUsage: dbGetThreadTokenUsage,
  runtimeSnapshot: readCommittedRuntimeSnapshot,
  profileCoreStats: buildCoreStatsProjection,
  profileTokenStats(offset, todayIndex, windowDays, provider, nowMs) {
    return buildTokenStatsProjection(offset, todayIndex, windowDays, provider, nowMs);
  },
} satisfies DatabaseReadOperations;
export type { DatabaseReadOperation } from "./databaseReadOperations";

export function executeDatabaseRead<K extends DatabaseReadOperation>(
  operation: K,
  args: DatabaseReadArguments<K>,
): DatabaseReadResult<K> {
  const read = databaseReadOperations[operation] as (
    ...args: DatabaseReadArguments<K>
  ) => DatabaseReadResult<K>;
  return readRuntimeSnapshot(getSqlite(), () => read(...args));
}

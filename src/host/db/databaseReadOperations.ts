import type { ConversationSearchPageReader } from "./conversationSearchReads";
import type {
  PersistedRuntimeItem,
  PersistedCompletedTurn,
  ThreadRuntimeSummary,
} from "./runtimeItems";
import type { PersistedRuntimePage, PersistedPromptIndex } from "@/shared/ipc/schemas";
import type { Project, ProjectLocation, Thread, ThreadContextUsage } from "@/shared/contracts";
import type { ThreadTokenUsage } from "@/shared/contracts/threadTokenUsage";
import type { RuntimeItemRead } from "./runtimeItemRead";
import type { RuntimePresentationSource } from "./runtimePresentationReads";
import type { DbThreadListPage, DbThreadListPageQuery, DbTraySnapshot } from "./projectsThreads";
import type {
  CatalogReadProjection,
  CatalogReadNegotiation,
} from "../remote/server/catalogReadProjection";
import type { CoreStatsProjection } from "../profile/coreStats";
import type { TokenStatsProjection } from "../profile/tokenStats";

import type { CatalogEffectiveCaps } from "../remote/server/catalogPageBudget";
import type { RemoteRuntimeHistoryNotice } from "@/shared/remote";
import type { HistoryRuntimeItem } from "@/shared/remote/historyPresentation";
import type { HistoryPageRowMeta } from "./historyReadTypes";
import type { MaterializedCompletedTurn } from "./completedTurnPageTypes";
import type { DbCatalogPhase1Page, DbCatalogPhase1Query } from "./catalogReads";
import type { HostProjectSummary } from "@/shared/contracts/hostProjects";

export interface BoundedHistoryItemsInput {
  readonly threadId: string;
  readonly beforePosition?: number;
  readonly limit: number;
  readonly targetTimelineEntryCount?: number;
  readonly conversationOnly?: boolean;
}

export interface CompletedTurnPageInput {
  readonly threadId: string;
  readonly cursorIdx?: number;
  readonly limit: number;
  readonly caps: CatalogEffectiveCaps;
}

/** Type-only contract. Production has one dispatch table, RUST_READ_ROUTES. */
export interface DatabaseReadOperations {
  conversationSearch: ConversationSearchPageReader;
  legacyShellCatalog(options: { threadListLimit?: number }): {
    projects: Project[];
    threads: Thread[];
    summaries: Record<string, ThreadRuntimeSummary>;
    nextCursor: string | null;
  };
  legacyThreadCatalog(query: DbThreadListPageQuery): DbThreadListPage & {
    summaries: Record<string, ThreadRuntimeSummary>;
  };
  traySnapshot(): DbTraySnapshot;
  threadContext(
    id: string,
    projectId?: string,
  ): {
    thread: import("@/shared/contracts").Thread | null;
    project: import("@/shared/contracts").Project | null;
  };
  worktreeThreads(projectId?: string): {
    id: string;
    projectId: string;
    worktreePath: string;
    worktreeBranch?: string;
    isWindows: boolean;
  }[];
  thread(id: string): import("@/shared/contracts").Thread | null;
  project(id: string): import("@/shared/contracts").Project | null;
  wslDistros(): string[];
  historyRevision(threadId: string): string | null;
  catalogMembership(
    request: import("@/shared/remote/catalogReadContract").CatalogMembershipRequest,
  ): import("@/shared/remote/catalogReadContract").CatalogMembershipResponse;
  projects(limit?: number): Project[];
  experimentAuthority(
    checkouts: boolean,
    threadId?: string,
  ): {
    revision: string;
    raw: string | null;
    groupId?: string;
    projects: Pick<Project, "id" | "location">[];
    threads: Pick<
      import("@/shared/contracts").Thread,
      "id" | "projectId" | "worktreePath" | "worktreeBranch"
    >[];
  };
  notificationInfo(id: string): {
    title: string;
    project: string | null;
    threadStatusSource?: import("@/shared/contracts").Thread["threadStatusSource"];
  } | null;
  projectThreadIds(projectId: string, workingOnly?: boolean): string[];
  projectByLocation(location: ProjectLocation): Project | null;
  locationRegistry(kind?: ProjectLocation["kind"]): {
    projects: { id: string; location: ProjectLocation; remoteId?: Project["remoteId"] }[];
    worktrees: { projectId: string; worktreePath: string }[];
  };
  threads(): Thread[];
  threadsPage(query: DbThreadListPageQuery): DbThreadListPage;
  state(key: string): string | null;
  runtimeCursor(threadId: string): number;
  runtimeItemsAfter(threadId: string, cursor: number): PersistedRuntimeItem[];
  catalogThreadPage(
    projection: CatalogReadProjection,
    negotiation: CatalogReadNegotiation,
    cursor: string | undefined,
  ): string;
  catalogProjectPage(negotiation: CatalogReadNegotiation, cursor: string | undefined): string;
  catalogProjectPhase1(query: DbCatalogPhase1Query): DbCatalogPhase1Page;
  catalogProjectSummaries(ids: readonly string[]): HostProjectSummary[];
  catalogShell(
    projection: CatalogReadProjection,
    negotiation: CatalogReadNegotiation,
  ): import("../remote/server/catalogShellBody").CatalogShellPageBody;
  completedTurnPage(input: CompletedTurnPageInput): string;
  boundedItems(
    input: BoundedHistoryItemsInput,
    caps: CatalogEffectiveCaps,
    runtimeNotice: RemoteRuntimeHistoryNotice | undefined,
    compactDetails: boolean,
    deferFileChangeBodies?: boolean,
    threadTurnActive?: boolean,
  ): string;
  imageReference(
    input: {
      threadId: string;
      itemId: string;
      path: import("@/shared/inlineImagePayload").InlineImagePath;
    } & ({ mode: "metadata" | "full" } | { mode: "preview"; hash: string; bytes: number }),
  ):
    | { kind: "metadata"; hash: string }
    | { kind: "inline"; value: string }
    | { kind: "blob"; hash: string; mime: string; data: string }
    | null;
  historyDetail(
    threadId: string,
    itemId: string,
    caps: CatalogEffectiveCaps,
  ): import("@/shared/remote/historyPresentation").HistoryItemDetail | null;
  historyResume(
    threadId: string,
    limit: number,
    caps: CatalogEffectiveCaps,
  ): {
    thread: import("@/shared/contracts").Thread;
    turns: MaterializedCompletedTurn[];
    more: boolean;
    contextUsage: ThreadContextUsage | null;
  };
  presentationSources(
    threadId: string,
    itemIds: string[],
    commands: boolean,
  ): RuntimePresentationSource[];
  boundedSnapshot(
    threadId: string,
    input: {
      readonly compactDetails: boolean;
      readonly deferFileChangeBodies?: boolean;
      readonly deferUnsettledFileChanges?: boolean;
      readonly includeTerminalScrollback: boolean;
      readonly completedTurnsLimit: number;
      readonly targetTimelineEntryCount: number;
      readonly caps: CatalogEffectiveCaps;
    },
  ): {
    keptMeta: readonly HistoryPageRowMeta[];
    projectedDesc: readonly HistoryRuntimeItem[];
    itemsOmitted: boolean;
    newestCandidatePosition: number | undefined;
    turnsMeta: MaterializedCompletedTurn[];
    turnsOmitted: boolean;
    goal: PersistedRuntimeItem | null;
    contextUsage: ThreadContextUsage | null;
    terminalScrollback: string;
  };
  openRequestItems(threadId: string): PersistedRuntimeItem[];
  runtimeItems(threadId: string): PersistedRuntimeItem[];
  runtimePage(
    threadId: string,
    beforePosition: number | undefined,
    limit: number,
    targetTimelineEntryCount?: number,
  ): PersistedRuntimePage;
  conversationPage(
    threadId: string,
    beforePosition: number | undefined,
    limit: number,
  ): PersistedRuntimePage;
  runtimeItem: RuntimeItemRead;
  latestGoal(threadId: string): PersistedRuntimeItem | null;
  promptIndex(threadId: string, maxPrompts?: number): PersistedPromptIndex;
  completedTurns(threadId: string): PersistedCompletedTurn[];
  contextUsage(threadId: string): ThreadContextUsage | null;
  tokenUsage(threadId: string): ThreadTokenUsage | null;
  runtimeSnapshot(
    threadId: string,
    options: {
      runtimePage?: boolean;
      targetTimelineEntryCount?: number;
      terminalScrollback?: boolean;
      omitScrollback?: boolean;
    },
  ): {
    runtimePage: PersistedRuntimePage | null;
    runtimeItems: PersistedRuntimeItem[];
    latestGoal: PersistedRuntimeItem | null | null;
    completedTurns: PersistedCompletedTurn[];
    contextUsage: ThreadContextUsage | null;
    terminalScrollback: string;
  };
  profileCoreStats(
    offset: number,
    todayIndex: number,
    windowDays?: number,
    provider?: string,
  ): CoreStatsProjection;
  profileTokenStats(
    offset: number,
    todayIndex: number,
    windowDays?: number,
    provider?: string,
    nowMs?: number,
  ): TokenStatsProjection;
}

export type DatabaseReadOperation = keyof DatabaseReadOperations;
export type DatabaseReadArguments<K extends DatabaseReadOperation> = Parameters<
  DatabaseReadOperations[K]
>;
export type DatabaseReadResult<K extends DatabaseReadOperation> = ReturnType<
  DatabaseReadOperations[K]
>;

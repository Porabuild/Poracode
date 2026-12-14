import type { RemoteHostWorkspace } from "@/shared/remote";
import type { CatalogPaintOrder } from "@/shared/remote/catalogReadContract";
import type { CatalogEffectiveCaps } from "./catalogPageBudget";
import type { RemoteServerContext } from "./context";
import { projectGitStateSnapshotForRemote } from "./gitStateProjection";
import {
  snapshotPendingInterruptedTurns,
  snapshotPendingThreadActivities,
  type PendingInterruptedTurnEntry,
  type PendingThreadActivityEntry,
} from "./pendingInterruptedTurns";
import type { SessionConfigInventory } from "./sessionConfigInventory";
import type { ThreadLiveReadState } from "./threadLiveReadState";
/** Host projections captured before dispatch; workers never access live host state. */
export type CatalogReadContext = Pick<RemoteServerContext, "seq"> & {
  readonly snapshotEpoch?: string;
  readonly sessionConfigInventory?: Pick<
    SessionConfigInventory,
    "enrichThreadRow" | "snapshotEntries"
  >;
  readonly pendingInterruptedTurns?: Record<string, PendingInterruptedTurnEntry>;
  readonly pendingThreadActivities?: Record<string, PendingThreadActivityEntry>;
  readonly threadLiveReadState?: Pick<ThreadLiveReadState, "pendingRemovalIds">;
  readonly options: {
    readonly gitSummaries?: RemoteServerContext["options"]["gitSummaries"];
    readonly gitState?: Pick<
      NonNullable<RemoteServerContext["options"]["gitState"]>,
      "getSnapshot"
    >;
    readonly settings?: Pick<
      NonNullable<RemoteServerContext["options"]["settings"]>,
      "readWorkspaces"
    >;
  };
};

/** The host's workspace names; a failed settings read must not fail the page. */
function readCatalogHostWorkspaces(ctx: CatalogReadContext): RemoteHostWorkspace[] | undefined {
  try {
    return ctx.options.settings?.readWorkspaces?.();
  } catch {
    return undefined;
  }
}

export function captureCatalogReadProjection(ctx: CatalogReadContext, includeGitState = false) {
  const workspaces = includeGitState ? readCatalogHostWorkspaces(ctx) : undefined;
  const sessionConfigEntries = ctx.sessionConfigInventory?.snapshotEntries?.();
  const pendingInterruptedTurns = ctx.pendingInterruptedTurns ?? snapshotPendingInterruptedTurns();
  const pendingThreadActivities = ctx.pendingThreadActivities ?? snapshotPendingThreadActivities();
  const pendingRemovalIds = ctx.threadLiveReadState?.pendingRemovalIds;
  return {
    seq: ctx.seq,
    ...(includeGitState ? { snapshotEpoch: ctx.snapshotEpoch } : {}),
    gitSummaries: ctx.options.gitSummaries?.() ?? {},
    ...(sessionConfigEntries && Object.keys(sessionConfigEntries).length > 0
      ? { sessionConfigEntries }
      : {}),
    ...(Object.keys(pendingInterruptedTurns).length > 0 ? { pendingInterruptedTurns } : {}),
    ...(Object.keys(pendingThreadActivities).length > 0 ? { pendingThreadActivities } : {}),
    ...(pendingRemovalIds?.size ? { pendingRemovalIds: [...pendingRemovalIds] } : {}),
    ...(includeGitState && ctx.options.gitState
      ? { gitState: projectGitStateSnapshotForRemote(ctx.options.gitState.getSnapshot()) }
      : {}),
    ...(workspaces ? { workspaces } : {}),
  };
}

export type CatalogReadProjection = ReturnType<typeof captureCatalogReadProjection>;

export interface CatalogReadNegotiation {
  readonly declared: boolean;
  readonly order: CatalogPaintOrder;
  readonly mode: "page" | "inventory";
  /** Thread page size (`limit` / `threadLimit`). */
  readonly limit: number;
  /** Project page size (`projectLimit`). */
  readonly projectLimit: number;
  readonly summaries: boolean;
  readonly caps: CatalogEffectiveCaps;
}

import { pollPullRequests } from "./githubPolling";
import type { PrData, ProjectLocation } from "@/shared/contracts";
import { isHomeProjectId } from "@/shared/homeScope";
import { useAppStore } from "@/renderer/state/appStore";
import { useGitStore } from "@/renderer/state/gitStore";
import { buildBranchNamePrKey, buildBranchPrKey } from "@/renderer/state/gitSelectors";
import { usePanelStore } from "@/renderer/state/panelStore";

const BRANCH_PR_PREFETCH_THROTTLE_MS = 10_000;
const MAX_BRANCH_PR_PREFETCH_PROJECTS = 32;
const branchPrPrefetchLastRun = new Map<string, number>();
const branchPrPrefetchInFlight = new Map<string, Promise<Record<string, PrData> | null>>();
const branchPrPrefetchCache = new Map<string, Record<string, PrData>>();

function setBranchPrPrefetchCache(projectId: string, prs: Record<string, PrData>): void {
  branchPrPrefetchCache.delete(projectId);
  while (branchPrPrefetchCache.size >= MAX_BRANCH_PR_PREFETCH_PROJECTS) {
    const oldest = branchPrPrefetchCache.keys().next().value;
    if (oldest === undefined) break;
    branchPrPrefetchCache.delete(oldest);
    branchPrPrefetchLastRun.delete(oldest);
  }
  branchPrPrefetchCache.set(projectId, prs);
}

function shouldApplyPrefetchedPr(
  existing: PrData | null | undefined,
  incoming: PrData,
  fillMissingOnly: boolean,
): boolean {
  if (fillMissingOnly) return existing === undefined;
  if (!existing || existing.number !== incoming.number) return true;
  const existingUpdatedAt = Date.parse(existing.updatedAt);
  const incomingUpdatedAt = Date.parse(incoming.updatedAt);
  if (Number.isFinite(existingUpdatedAt) && Number.isFinite(incomingUpdatedAt)) {
    return incomingUpdatedAt > existingUpdatedAt;
  }
  if (existing.updatedAt && !incoming.updatedAt) return false;
  return true;
}

function mergePrefetchedPr(existing: PrData | null | undefined, incoming: PrData): PrData {
  if (
    incoming.viewerDidAuthor !== undefined ||
    existing?.number !== incoming.number ||
    existing?.viewerDidAuthor === undefined
  ) {
    return incoming;
  }
  return { ...incoming, viewerDidAuthor: existing.viewerDidAuthor };
}

function applyPrefetchedPrData(
  projectId: string,
  prs: Record<string, PrData>,
  fillMissingOnly: boolean,
): void {
  const gitState = useGitStore.getState();
  const updates: Record<string, PrData> = {};
  const queueUpdate = (key: string, pr: PrData | undefined) => {
    if (!pr) return;
    const existing = gitState.prData[key];
    if (shouldApplyPrefetchedPr(existing, pr, fillMissingOnly)) {
      updates[key] = mergePrefetchedPr(existing, pr);
    }
  };
  for (const [branch, pr] of Object.entries(prs)) {
    queueUpdate(buildBranchNamePrKey(projectId, branch), pr);
  }

  const appState = useAppStore.getState();
  const worktreeBranches = new Map<string, string>();

  for (const thread of appState.threads) {
    if (
      thread.projectId === projectId &&
      !thread.archived &&
      thread.worktreePath &&
      thread.worktreeBranch
    ) {
      worktreeBranches.set(thread.worktreePath, thread.worktreeBranch);
    }
  }
  for (const worktree of gitState.worktrees[projectId] ?? []) {
    if (!worktree.isMain && worktree.branch) {
      worktreeBranches.set(worktree.path, worktree.branch);
    }
  }

  for (const [worktreePath, branch] of worktreeBranches) {
    queueUpdate(worktreePath, prs[branch]);
  }

  const currentBranch = gitState.statuses[projectId]?.branch;
  if (currentBranch) {
    queueUpdate(buildBranchPrKey(projectId), prs[currentBranch]);
  }

  if (Object.keys(updates).length > 0) {
    useGitStore.getState().setPrDataBatch(updates);
  }
}

/** Drop the throttle window for a project so the next prefetch runs immediately. */
export function resetBranchPrPrefetchThrottle(projectId: string): void {
  branchPrPrefetchLastRun.delete(projectId);
}

/** Drop cached, in-flight, and throttled prefetch state for projects that are gone. */
export function cleanupBranchPrPrefetchCache(activeProjectIds: ReadonlySet<string>): void {
  const staleProjectIds = new Set([
    ...branchPrPrefetchCache.keys(),
    ...branchPrPrefetchLastRun.keys(),
    ...branchPrPrefetchInFlight.keys(),
  ]);
  for (const projectId of staleProjectIds) {
    if (activeProjectIds.has(projectId)) continue;
    branchPrPrefetchCache.delete(projectId);
    branchPrPrefetchLastRun.delete(projectId);
    branchPrPrefetchInFlight.delete(projectId);
  }
}

/**
 * Bulk-fetch PR status for every branch of a project in one source-host query and
 * cache it under branch-name keys (see {@link buildBranchNamePrKey}) so the branch
 * selector can show PR-status icons for remote/local branches that aren't checked
 * out as a worktree. Dedupes in-flight calls, throttles (so dropdown opens + the
 * refresh cycle don't spam the host), and self-gates on review availability.
 * Results persist for free via the gitStore prData snapshot, so cached
 * icons show instantly and refresh in place.
 */
export async function prefetchBranchPrData(project: {
  id: string;
  location: ProjectLocation;
}): Promise<Record<string, PrData> | null> {
  const cachedPrs = branchPrPrefetchCache.get(project.id);
  if (cachedPrs) applyPrefetchedPrData(project.id, cachedPrs, true);

  const inFlight = branchPrPrefetchInFlight.get(project.id);
  if (inFlight) return inFlight;
  const last = branchPrPrefetchLastRun.get(project.id) ?? 0;
  if (Date.now() - last < BRANCH_PR_PREFETCH_THROTTLE_MS) return cachedPrs ?? null;
  const state = useGitStore.getState();
  if (!state.ghAvailable[project.id]) return null;

  branchPrPrefetchLastRun.set(project.id, Date.now());
  const pending = (async (): Promise<Record<string, PrData> | null> => {
    try {
      const result = await pollPullRequests({ projectLocation: project.location }, project.id);
      if (result.status === "blocked") return null;
      const { prs } = result;
      setBranchPrPrefetchCache(project.id, prs);
      applyPrefetchedPrData(project.id, prs, false);
      return prs;
    } catch (err) {
      console.warn(`[git-refresh] ghListPrs failed project=${project.id}`, err);
      return null;
    }
  })();
  branchPrPrefetchInFlight.set(project.id, pending);
  void pending.finally(() => {
    if (branchPrPrefetchInFlight.get(project.id) === pending) {
      branchPrPrefetchInFlight.delete(project.id);
    }
  });
  return pending;
}

/** Refresh PR data only while Git is visibly scoped to this real project/worktree. */
export function prefetchVisibleGitPanelPrData(
  projectId: string,
  worktreePath: string | undefined,
): Promise<void> {
  if (isHomeProjectId(projectId)) return Promise.resolve();
  const panel = usePanelStore.getState();
  if (
    !panel.gitReviewAsPanel ||
    panel.gitReviewContext?.projectId !== projectId ||
    panel.gitReviewContext.worktreePath !== worktreePath
  ) {
    return Promise.resolve();
  }
  const project = useAppStore.getState().projects.find((item) => item.id === projectId);
  return project ? prefetchBranchPrData(project).then(() => undefined) : Promise.resolve();
}

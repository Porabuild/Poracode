import { useEffect, useState } from "react";
import { toast } from "@heroui/react";
import { msg } from "@lingui/core/macro";
import type {
  ForgeRepository,
  PrData,
  PrMergeMethod,
  ProjectLocation,
  Thread,
  ThreadPullRequestLink,
} from "@/shared/contracts";
import { friendlyError } from "@/shared/messages";
import { readBridge } from "@/renderer/bridge";
import { i18n } from "@/renderer/i18n/i18n";
import { useAppStore } from "@/renderer/state/appStore";
import { useGitStore } from "@/renderer/state/gitStore";
import { editPairedHostSettings } from "@/renderer/state/pairedHostSettings";
import { syncMergedPrBase } from "@/renderer/state/prMergeBaseSync";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import {
  reviewClient,
  scopedReviewClient,
  scopedReviewSource,
} from "@/renderer/utils/forgeReviews";
import { DEFAULT_MERGE_METHODS } from "@/renderer/utils/prStatus";

const ADMIN_BYPASS_RX = /--admin|base branch policy|not mergeable/i;

export type ThreadPrControlActionKind =
  | "ready"
  | "draft"
  | "close"
  | "reopen"
  | "enqueue"
  | "dequeue"
  | "update-branch"
  | "merge";

export type ThreadPrControlAction =
  | { kind: "ready" }
  | { kind: "draft" }
  | { kind: "close" }
  | { kind: "reopen" }
  | { kind: "enqueue" }
  | { kind: "dequeue" }
  | { kind: "update-branch"; rebase?: boolean | undefined }
  | { kind: "merge"; method: PrMergeMethod; admin?: boolean | undefined };

export interface ThreadPrCapabilities {
  canMarkReady: boolean;
  canConvertToDraft: boolean;
  canReopen: boolean;
  canUpdateBranch: boolean;
  updateBranchWithRebase: boolean;
  mergeMethods: readonly PrMergeMethod[];
  canAdminMerge: boolean;
  supportsMergeQueue: boolean;
}

export function resolveThreadPrCapabilities(
  source: ForgeRepository | undefined,
): ThreadPrCapabilities {
  const scoped = scopedReviewSource(source);
  const caps = source?.capabilities;
  return {
    canMarkReady: caps?.draft !== false,
    canConvertToDraft: Boolean(scoped?.capabilities.convertToDraft),
    canReopen: caps?.reopen !== false,
    canUpdateBranch: caps ? caps.updateBranch || caps.rebaseBranch : true,
    updateBranchWithRebase: caps ? !caps.updateBranch && caps.rebaseBranch : false,
    mergeMethods: caps?.mergeMethods ?? DEFAULT_MERGE_METHODS,
    canAdminMerge: caps?.adminMerge ?? true,
    supportsMergeQueue: caps?.mergeQueue === true,
  };
}

export function repositoriesMatch(left: string | undefined, right: string | undefined): boolean {
  const a = left?.trim().toLowerCase() ?? "";
  const b = right?.trim().toLowerCase() ?? "";
  if (!a || !b) return true;
  return a === b;
}

export function resolveMatchingForgeSource(
  repository: string | undefined,
  ...candidates: Array<ForgeRepository | undefined>
): ForgeRepository | undefined {
  const normalized = repository?.trim().toLowerCase() ?? "";
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (!normalized || candidate.repository.trim().toLowerCase() === normalized) {
      return candidate;
    }
  }
  return undefined;
}

function projectLocationKey(location: ProjectLocation | undefined): string {
  return location ? JSON.stringify(location) : "";
}

/**
 * Lazily resolves the project's forge repository metadata (capabilities and account)
 * when no cached PR source is already available in `gitStore`.
 */
export function useProjectForgeRepository(
  projectLocation: ProjectLocation | undefined,
  enabled: boolean,
): ForgeRepository | undefined {
  const locKey = projectLocationKey(projectLocation);
  const [resolved, setResolved] = useState<{
    key: string;
    repository: ForgeRepository | undefined;
  } | null>(null);

  useEffect(() => {
    if (!enabled || !projectLocation || !locKey) return;
    const bridge = readBridge();
    if (typeof bridge.forgeGetRepository !== "function") return;
    let cancelled = false;
    void bridge
      .forgeGetRepository({ projectLocation })
      .then((result) => {
        if (cancelled) return;
        setResolved({ key: locKey, repository: result?.repository ?? undefined });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [enabled, locKey, projectLocation]);

  return resolved?.key === locKey ? resolved.repository : undefined;
}

interface PrPatch {
  state?: PrData["state"];
  isDraft?: boolean;
  isInMergeQueue?: boolean;
  clearMergeQueue?: boolean;
  mergeQueue?: PrData["mergeQueue"];
  checksStatus?: PrData["checksStatus"];
  reviewDecision?: PrData["reviewDecision"];
  mergeable?: PrData["mergeable"];
  mergeStateStatus?: PrData["mergeStateStatus"];
  title?: string;
}

function patchMatchesLink(
  link: ThreadPullRequestLink,
  projectId: string,
  prNumber: number,
  repository: string | undefined,
): boolean {
  if (link.projectId !== projectId || link.number !== prNumber) return false;
  return repositoriesMatch(link.repository, repository);
}

function applyPrPatchFields<T extends { mergeQueue?: PrData["mergeQueue"] | undefined }>(
  target: T,
  patch: PrPatch,
): T {
  const next: T = {
    ...target,
    ...(patch.state !== undefined ? { state: patch.state } : {}),
    ...(patch.isDraft !== undefined ? { isDraft: patch.isDraft } : {}),
    ...(patch.isInMergeQueue !== undefined ? { isInMergeQueue: patch.isInMergeQueue } : {}),
    ...(patch.mergeQueue !== undefined ? { mergeQueue: patch.mergeQueue } : {}),
    ...(patch.checksStatus !== undefined ? { checksStatus: patch.checksStatus } : {}),
    ...(patch.reviewDecision !== undefined ? { reviewDecision: patch.reviewDecision } : {}),
    ...(patch.mergeable !== undefined ? { mergeable: patch.mergeable } : {}),
    ...(patch.mergeStateStatus !== undefined ? { mergeStateStatus: patch.mergeStateStatus } : {}),
    ...(patch.title !== undefined ? { title: patch.title } : {}),
  };
  if (patch.clearMergeQueue) {
    delete next.mergeQueue;
  }
  return next;
}

function applyLocalPrPatch(
  projectId: string,
  prNumber: number,
  repository: string | undefined,
  prKey: string | undefined,
  patch: PrPatch,
): void {
  const gitState = useGitStore.getState();
  if (prKey) {
    const current = gitState.prData[prKey];
    if (
      current &&
      current.number === prNumber &&
      repositoriesMatch(current.source?.repository, repository)
    ) {
      gitState.setPrData(prKey, applyPrPatchFields(current, patch));
    }
  }

  const cacheKey = `${projectId}#${prNumber}`;
  const details = gitState.prDetails[cacheKey];
  if (
    details &&
    repositoriesMatch(details.source?.repository, repository) &&
    (patch.isInMergeQueue !== undefined || patch.clearMergeQueue || patch.mergeQueue)
  ) {
    const nextDetails = {
      ...details,
      ...(patch.isInMergeQueue !== undefined ? { isInMergeQueue: patch.isInMergeQueue } : {}),
      ...(patch.mergeQueue !== undefined ? { mergeQueue: patch.mergeQueue } : {}),
    };
    if (patch.clearMergeQueue) {
      delete nextDetails.mergeQueue;
    }
    gitState.setPrDetails(cacheKey, nextDetails);
  }

  useAppStore.setState((state) => {
    let changed = false;
    const threads = state.threads.map((thread: Thread) => {
      if (!thread.pullRequests?.length) return thread;
      let threadChanged = false;
      const pullRequests = thread.pullRequests.map((link) => {
        if (!patchMatchesLink(link, projectId, prNumber, repository)) return link;
        threadChanged = true;
        return applyPrPatchFields(link, patch);
      });
      if (!threadChanged) return thread;
      changed = true;
      return { ...thread, pullRequests };
    });
    return changed ? { threads } : state;
  });
}

function patchFromObservedPr(pr: PrData): PrPatch {
  const clearMergeQueue =
    pr.state === "merged" || pr.state === "closed" || pr.isInMergeQueue === false;
  return {
    state: pr.state,
    isDraft: pr.isDraft,
    ...(pr.isInMergeQueue !== undefined ? { isInMergeQueue: pr.isInMergeQueue } : {}),
    ...(clearMergeQueue ? { clearMergeQueue: true } : {}),
    ...(!clearMergeQueue && pr.mergeQueue ? { mergeQueue: pr.mergeQueue } : {}),
    ...(pr.checksStatus !== undefined ? { checksStatus: pr.checksStatus } : {}),
    ...(pr.reviewDecision !== undefined ? { reviewDecision: pr.reviewDecision } : {}),
    ...(pr.mergeable !== undefined ? { mergeable: pr.mergeable } : {}),
    ...(pr.mergeStateStatus !== undefined ? { mergeStateStatus: pr.mergeStateStatus } : {}),
    ...(pr.title ? { title: pr.title } : {}),
  };
}

function persistPreferredMergeMethod(
  projectLocation: ProjectLocation,
  method: PrMergeMethod,
): void {
  if (projectLocation.remoteServerId) {
    void editPairedHostSettings(projectLocation.remoteServerId, (current) =>
      current.prMergeMethod === method ? undefined : { prMergeMethod: method },
    ).catch(() => undefined);
    return;
  }
  useSharedSettings.getState().setPrMergeMethod(method);
}

async function reconcileObservedPr(params: {
  client: ReturnType<typeof reviewClient>;
  projectId: string;
  projectLocation: ProjectLocation;
  prNumber: number;
  repository: string | undefined;
  prKey: string | undefined;
}): Promise<PrData | undefined> {
  const { client, projectId, projectLocation, prNumber, repository, prKey } = params;
  const observed =
    typeof client.details === "function"
      ? await client.details({ projectLocation, prNumber }).catch(() => undefined)
      : undefined;
  if (!observed) return undefined;
  useGitStore.getState().setPrDetails(`${projectId}#${prNumber}`, observed.details);
  if (!observed.pr) return undefined;
  if (prKey && useGitStore.getState().prData[prKey]?.number === prNumber) {
    useGitStore.getState().setPrData(prKey, observed.pr);
  }
  applyLocalPrPatch(projectId, prNumber, repository, undefined, patchFromObservedPr(observed.pr));
  return observed.pr;
}

export interface ExecuteThreadPrActionInput {
  projectId: string;
  projectLocation: ProjectLocation;
  prNumber: number;
  repository?: string | undefined;
  /** Canonical repository of `projectLocation`; mismatches fail closed. */
  projectRepository?: string | undefined;
  prKey?: string | undefined;
  headSha?: string | undefined;
  source?: ForgeRepository | undefined;
  action: ThreadPrControlAction;
  onAfterAction?: ((action: ThreadPrControlActionKind) => void) | undefined;
}

/**
 * Runs a PR control action from a thread/sidebar PR row, updates local stores immediately,
 * and re-reads PR details so hostd persists the updated snapshot and broadcasts it to all clients.
 */
export async function executeThreadPrAction(input: ExecuteThreadPrActionInput): Promise<void> {
  const {
    projectId,
    projectLocation,
    prNumber,
    repository,
    projectRepository,
    prKey,
    headSha,
    source,
    action,
  } = input;

  // Fail closed when a linked PR belongs to a different repository than the project checkout.
  const expectedRepo = source?.repository ?? projectRepository;
  if (!repositoriesMatch(repository, expectedRepo)) {
    return;
  }

  const client = reviewClient(source);
  const caps = resolveThreadPrCapabilities(source);

  if (action.kind === "merge") {
    persistPreferredMergeMethod(projectLocation, action.method);
    const admin = Boolean(action.admin);
    let mergeRequested = false;
    try {
      await client.merge(
        {
          projectLocation,
          prNumber,
          method: action.method,
          admin,
        },
        headSha,
      );
      mergeRequested = true;
      const observedPr = await reconcileObservedPr({
        client,
        projectId,
        projectLocation,
        prNumber,
        repository,
        prKey,
      });
      if (observedPr) {
        if (observedPr.state === "merged") {
          await syncMergedPrBase(projectId, observedPr);
        }
      } else if (!source) {
        applyLocalPrPatch(projectId, prNumber, repository, prKey, {
          state: "merged",
          isInMergeQueue: false,
          clearMergeQueue: true,
        });
        const livePr = prKey ? useGitStore.getState().prData[prKey] : undefined;
        if (livePr && livePr.number === prNumber) {
          await syncMergedPrBase(projectId, livePr);
        }
      }
      if (source && observedPr?.state !== "merged") {
        toast.info(i18n._(msg`Merge requested. Refresh to check its progress.`));
      }
      input.onAfterAction?.("merge");
    } catch (err) {
      const message = friendlyError(err);
      const canBypass =
        !mergeRequested && !admin && caps.canAdminMerge && ADMIN_BYPASS_RX.test(message);
      if (canBypass) {
        toast.danger(message, {
          description: i18n._(msg`Branch protection rules blocked this merge.`),
          actionProps: {
            children: i18n._(msg`Retry with admin`),
            onPress: () => {
              void executeThreadPrAction({
                ...input,
                action: { kind: "merge", method: action.method, admin: true },
              });
            },
          },
          timeout: 0,
        });
      } else {
        toast.danger(message);
      }
    }
    return;
  }

  try {
    let optimisticPatch: PrPatch | null = null;
    if (action.kind === "ready") {
      await client.ready({ projectLocation, prNumber });
      optimisticPatch = { state: "open", isDraft: false };
    } else if (action.kind === "draft") {
      const scoped = scopedReviewSource(source);
      if (!scoped?.capabilities.convertToDraft) return;
      await scopedReviewClient(scoped).convertToDraft({ projectLocation, prNumber });
      optimisticPatch = {
        state: "draft",
        isDraft: true,
        isInMergeQueue: false,
        clearMergeQueue: true,
      };
    } else if (action.kind === "close") {
      await client.close({ projectLocation, prNumber });
      optimisticPatch = {
        state: "closed",
        isInMergeQueue: false,
        clearMergeQueue: true,
      };
    } else if (action.kind === "reopen") {
      await client.reopen({ projectLocation, prNumber });
      optimisticPatch = { state: "open" };
    } else if (action.kind === "enqueue") {
      await client.enqueue({
        projectLocation,
        prNumber,
        ...(headSha ? { expectedHeadSha: headSha } : {}),
      });
      optimisticPatch = { isInMergeQueue: true };
    } else if (action.kind === "dequeue") {
      await client.dequeue({ projectLocation, prNumber });
      optimisticPatch = { isInMergeQueue: false, clearMergeQueue: true };
    } else if (action.kind === "update-branch") {
      await client.updateBranch({
        projectLocation,
        prNumber,
        rebase: Boolean(action.rebase),
      });
    }

    if (optimisticPatch) {
      applyLocalPrPatch(projectId, prNumber, repository, prKey, optimisticPatch);
    }

    // Re-read authoritative PR details so hostd updates `thread_pull_requests`
    // and broadcasts `remote-threads-changed` to all connected clients.
    await reconcileObservedPr({
      client,
      projectId,
      projectLocation,
      prNumber,
      repository,
      prKey,
    });

    input.onAfterAction?.(action.kind);
  } catch (err) {
    toast.danger(friendlyError(err));
  }
}

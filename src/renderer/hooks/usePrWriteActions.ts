import { useRef, useState } from "react";
import { toast } from "@heroui/react";
import { msg } from "@lingui/core/macro";
import type { PrData, PrMergeMethod, PrStackHeadPin, ProjectLocation } from "@/shared/contracts";
import { friendlyError } from "@/shared/messages";
import { readBridge } from "@/renderer/bridge";
import { i18n } from "@/renderer/i18n/i18n";
import { runGitSyncCommand, showGitActionError } from "@/renderer/actions/gitCommandRunner";
import { useGitStore } from "@/renderer/state/gitStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { refreshSinglePr } from "@/renderer/state/gitRefresh";
import { syncMergedPrBase } from "@/renderer/state/prMergeBaseSync";
import {
  reviewClient,
  reviewSourceIdentity,
  scopedReviewClient,
  scopedReviewSource,
} from "@/renderer/utils/forgeReviews";

const ADMIN_BYPASS_RX = /--admin|base branch policy|not mergeable/i;

export interface UsePrWriteActionsArgs {
  projectLocation: ProjectLocation;
  localSyncLocation?: ProjectLocation | undefined;
  skipLocalSync?: boolean | undefined;
  prKey: string | undefined;
  /** PR head branch — required for the on-demand `handleRefreshPr` refetch. */
  branch?: string | undefined;
  /** Project id used for PR-details caching and post-merge base synchronization. */
  projectId?: string | undefined;
  onRefresh: () => void;
}

/** Which PR write action is currently in flight, so only its button shows a spinner. */
export type PrWriteAction =
  | "merge"
  | "enqueue"
  | "dequeue"
  | "close"
  | "reopen"
  | "ready"
  | "draft"
  | "update"
  | "edit"
  | "link-stack"
  | "restack"
  | "merge-stack";

export interface UsePrWriteActionsResult {
  prLoading: boolean;
  pendingAction: PrWriteAction | null;
  /** True while an on-demand PR refresh is in flight (independent of `prLoading`). */
  isRefreshing: boolean;
  handleMergePr: (method: PrMergeMethod, admin?: boolean) => Promise<void>;
  handleEnqueuePr: () => Promise<void>;
  handleDequeuePr: () => Promise<void>;
  handleLinkPrStack: () => Promise<void>;
  handleRestackPr: (expectedLayers: PrStackHeadPin[], targetBaseBranch?: string) => Promise<void>;
  handleMergePrStack: (
    expectedLayers: PrStackHeadPin[],
    method: PrMergeMethod,
    stackNumber?: number,
  ) => Promise<void>;
  handleClosePr: () => Promise<void>;
  handleMarkPrReady: () => Promise<void>;
  handleReopenPr: () => Promise<void>;
  /** Returns an open review to draft; only offered where the host can. */
  handleConvertPrToDraft: () => Promise<void>;
  handleUpdatePrBranch: (rebase?: boolean) => Promise<void>;
  /**
   * Persist a title and/or description when the source host allows editing. The
   * live review is re-read first and every field not being edited keeps its live
   * value, so an edit never rewrites text it did not touch. When `expectedBody` is
   * given and the live description differs, nothing is written and `false` returns.
   */
  handleEditPr: (input: {
    title?: string;
    body?: string;
    expectedBody?: string;
  }) => Promise<boolean>;
  /** Refetch this PR's data + details on demand (e.g. the PR block refresh icon). */
  handleRefreshPr: () => Promise<void>;
}

/**
 * Shared hook for PR write actions (merge / close / mark-ready / update-branch /
 * edit). Used by both the GitReview overlay and the PR Review overlay so the
 * merge admin-bypass retry, optimistic store flips, and error surfacing stay in
 * lockstep across surfaces.
 */
export function usePrWriteActions(args: UsePrWriteActionsArgs): UsePrWriteActionsResult {
  const { projectLocation, localSyncLocation, skipLocalSync, prKey, branch, projectId, onRefresh } =
    args;
  const [pendingAction, setPendingAction] = useState<PrWriteAction | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const actionGeneration = useRef(0);
  const refreshGeneration = useRef(0);
  const prLoading = pendingAction !== null;

  function beginAction(action: PrWriteAction): number {
    const generation = actionGeneration.current + 1;
    actionGeneration.current = generation;
    setPendingAction(action);
    return generation;
  }

  function finishAction(generation: number) {
    if (actionGeneration.current === generation) setPendingAction(null);
  }

  function getCurrentPrData() {
    if (!prKey) return null;
    return useGitStore.getState().prData[prKey] ?? null;
  }

  /**
   * Shows `next` in the store before the host answers. Returns it so the caller
   * can tell, after the await, whether the row is still its own optimistic copy
   * (nothing newer replaced it) and may be confirmed or rolled back.
   */
  function showOptimistic(next: PrData): PrData {
    if (prKey) useGitStore.getState().setPrData(prKey, next);
    return getCurrentPrData() ?? next;
  }

  function rollbackOptimistic(optimistic: PrData, previous: PrData) {
    if (prKey && getCurrentPrData() === optimistic) {
      useGitStore.getState().setPrData(prKey, previous);
    }
  }

  // On-demand refetch of the live PR snapshot (state, mergeability, checks) plus
  // its details. Kept separate from `pendingAction` so the refresh spinner never
  // disables the merge/close/update buttons. No-ops without a key + head branch.
  async function handleRefreshPr(): Promise<void> {
    if (!prKey || !branch || isRefreshing) return;
    const prNumber = getCurrentPrData()?.number;
    const detailsCacheKey = projectId && prNumber ? `${projectId}#${prNumber}` : undefined;
    const generation = refreshGeneration.current + 1;
    refreshGeneration.current = generation;
    setIsRefreshing(true);
    try {
      await refreshSinglePr({
        projectLocation,
        ...(projectId ? { projectId } : {}),
        prKey,
        branch,
        ...(detailsCacheKey ? { detailsCacheKey } : {}),
        ...(prNumber ? { prNumber } : {}),
      });
    } finally {
      if (refreshGeneration.current === generation) setIsRefreshing(false);
    }
  }

  async function handleMergePr(method: PrMergeMethod, admin = false): Promise<void> {
    const prData = getCurrentPrData();
    if (!prData) return;
    useSharedSettings.getState().setPrMergeMethod(method);
    const generation = beginAction("merge");
    let expectedPr: PrData | null = prData;
    let mergeRequested = false;
    try {
      const client = reviewClient(prData.source);
      await client.merge(
        {
          projectLocation,
          prNumber: prData.number,
          method,
          admin,
        },
        prData.headSha,
      );
      mergeRequested = true;
      if (getCurrentPrData() !== prData) return;
      const observed = prData.source
        ? await client.details({ projectLocation, prNumber: prData.number }).catch(() => undefined)
        : undefined;
      if (getCurrentPrData() !== prData) return;
      const mergedPr =
        observed?.pr ?? (prData.source ? prData : { ...prData, state: "merged" as const });
      if (prKey) {
        useGitStore.getState().setPrData(prKey, mergedPr);
      }
      if (projectId && observed)
        useGitStore.getState().setPrDetails(`${projectId}#${prData.number}`, observed.details);
      expectedPr = getCurrentPrData();
      if (mergedPr.state === "merged" && projectId) await syncMergedPrBase(projectId, mergedPr);
      if (getCurrentPrData() !== expectedPr) return;
      if (mergedPr.state !== "merged")
        toast.info(i18n._(msg`Merge requested. Refresh to check its progress.`));
      onRefresh();
    } catch (err) {
      if (getCurrentPrData() !== expectedPr) return;
      console.error("[git] merge PR failed", err);
      const message = friendlyError(err);
      const canBypass =
        !mergeRequested &&
        !admin &&
        (prData.source?.capabilities.adminMerge ?? true) &&
        ADMIN_BYPASS_RX.test(message);
      if (canBypass) {
        toast.danger(message, {
          description: i18n._(msg`Branch protection rules blocked this merge.`),
          actionProps: {
            children: i18n._(msg`Retry with admin`),
            onPress: () => {
              if (getCurrentPrData() === expectedPr) void handleMergePr(method, true);
            },
          },
          timeout: 0,
        });
      } else {
        toast.danger(message);
      }
    } finally {
      finishAction(generation);
    }
  }

  async function runOptimisticStateAction(options: {
    action: PrWriteAction;
    prData: PrData;
    patch: Partial<PrData>;
    run: () => Promise<unknown>;
    errorLabel: string;
    refreshOnSuccess?: boolean;
  }): Promise<void> {
    const { action, prData, patch, run, errorLabel, refreshOnSuccess = false } = options;
    const identity = reviewSourceIdentity(prData.source);
    const isSameReview = () => {
      const current = getCurrentPrData();
      return (
        current !== null &&
        current.number === prData.number &&
        reviewSourceIdentity(current.source) === identity
      );
    };
    const generation = beginAction(action);
    const optimistic = showOptimistic({ ...prData, ...patch });
    try {
      await run();
      if (!isSameReview()) return;
      if (refreshOnSuccess) {
        onRefresh();
      } else if (getCurrentPrData() !== optimistic && prKey) {
        const current = getCurrentPrData();
        if (current) useGitStore.getState().setPrData(prKey, { ...current, ...patch });
      }
    } catch (err) {
      if (!isSameReview()) return;
      rollbackOptimistic(optimistic, prData);
      console.error(`[git] ${errorLabel} failed`, err);
      toast.danger(friendlyError(err));
    } finally {
      finishAction(generation);
    }
  }

  async function handleClosePr(): Promise<void> {
    const prData = getCurrentPrData();
    if (!prData) return;
    await runOptimisticStateAction({
      action: "close",
      prData,
      patch: { state: "closed" },
      run: () => reviewClient(prData.source).close({ projectLocation, prNumber: prData.number }),
      errorLabel: "close PR",
    });
  }

  async function handleMarkPrReady(): Promise<void> {
    const prData = getCurrentPrData();
    if (!prData) return;
    const generation = beginAction("ready");
    try {
      await reviewClient(prData.source).ready({ projectLocation, prNumber: prData.number });
      if (getCurrentPrData() !== prData) return;
      if (prKey) {
        useGitStore.getState().setPrData(prKey, { ...prData, state: "open", isDraft: false });
      }
      onRefresh();
    } catch (err) {
      if (getCurrentPrData() !== prData) return;
      console.error("[git] mark PR ready failed", err);
      toast.danger(friendlyError(err));
    } finally {
      finishAction(generation);
    }
  }

  async function handleReopenPr(): Promise<void> {
    const prData = getCurrentPrData();
    if (!prData) return;
    await runOptimisticStateAction({
      action: "reopen",
      prData,
      patch: { state: "open" },
      run: () => reviewClient(prData.source).reopen({ projectLocation, prNumber: prData.number }),
      errorLabel: "reopen PR",
      refreshOnSuccess: true,
    });
  }

  async function handleConvertPrToDraft(): Promise<void> {
    const prData = getCurrentPrData();
    const scoped = scopedReviewSource(prData?.source);
    if (!prData || !scoped?.capabilities.convertToDraft) return;
    await runOptimisticStateAction({
      action: "draft",
      prData,
      patch: { state: "draft", isDraft: true },
      run: () =>
        scopedReviewClient(scoped).convertToDraft({
          projectLocation,
          prNumber: prData.number,
        }),
      errorLabel: "convert PR to draft",
      refreshOnSuccess: true,
    });
  }

  async function handleEditPr(input: {
    title?: string;
    body?: string;
    expectedBody?: string;
  }): Promise<boolean> {
    const prData = getCurrentPrData();
    const editedTitle = input.title?.trim();
    if (!prData || prData.source?.capabilities.edit === false) return false;
    if (input.title === undefined ? input.body === undefined : !editedTitle) return false;
    const identity = reviewSourceIdentity(prData.source);
    const isCurrentReview = () => {
      const current = getCurrentPrData();
      return (
        current !== null &&
        current.number === prData.number &&
        reviewSourceIdentity(current.source) === identity
      );
    };
    const generation = beginAction("edit");
    try {
      const client = reviewClient(prData.source);
      const { details: live } = await client.details({
        projectLocation,
        prNumber: prData.number,
      });
      if (!isCurrentReview()) return false;
      if (input.expectedBody !== undefined && (live.body ?? "") !== input.expectedBody) {
        toast.danger(
          i18n._(
            msg`The description changed since you started editing. Reload and reapply your edit.`,
          ),
        );
        return false;
      }
      const title = editedTitle ?? live.title;
      const body = input.body ?? live.body ?? "";
      await client.edit({ projectLocation, prNumber: prData.number, title, body });
      const current = getCurrentPrData();
      if (!current || !isCurrentReview()) return false;
      if (prKey) useGitStore.getState().setPrData(prKey, { ...current, title });
      if (projectId) {
        const detailsKey = `${projectId}#${prData.number}`;
        const details = useGitStore.getState().prDetails[detailsKey];
        if (details && reviewSourceIdentity(details.source) === identity) {
          useGitStore.getState().setPrDetails(detailsKey, { ...details, title, body });
        }
      }
      onRefresh();
      return true;
    } catch (err) {
      if (!isCurrentReview()) return false;
      console.error("[git] edit PR failed", err);
      toast.danger(friendlyError(err));
      return false;
    } finally {
      finishAction(generation);
    }
  }

  async function handleUpdatePrBranch(rebase = false): Promise<void> {
    const prData = getCurrentPrData();
    if (!prData) return;
    const generation = beginAction("update");
    try {
      await reviewClient(prData.source).updateBranch({
        projectLocation,
        prNumber: prData.number,
        rebase,
      });
      if (getCurrentPrData() !== prData) return;
      if (!skipLocalSync) {
        const syncPayload = {
          projectLocation: localSyncLocation ?? projectLocation,
          remote: "origin",
        };
        if (rebase) await readBridge().gitPullRebase(syncPayload);
        else await readBridge().gitPull(syncPayload);
      }
      if (getCurrentPrData() !== prData) return;
      onRefresh();
    } catch (err) {
      if (getCurrentPrData() !== prData) return;
      console.error("[git] update PR branch failed", err);
      toast.danger(friendlyError(err));
    } finally {
      finishAction(generation);
    }
  }

  async function handleEnqueuePr(): Promise<void> {
    const prData = getCurrentPrData();
    if (!prData) return;
    const generation = beginAction("enqueue");
    try {
      const client = reviewClient(prData.source);
      await client.enqueue({
        projectLocation,
        prNumber: prData.number,
        ...(prData.headSha ? { expectedHeadSha: prData.headSha } : {}),
      });
      if (getCurrentPrData() !== prData) return;
      if (prKey) {
        useGitStore.getState().setPrData(prKey, {
          ...prData,
          isMergeQueueEnabled: true,
          isInMergeQueue: true,
        });
      }
      if (projectId) {
        const detailsKey = `${projectId}#${prData.number}`;
        const existing = useGitStore.getState().prDetails[detailsKey];
        if (existing) {
          useGitStore.getState().setPrDetails(detailsKey, {
            ...existing,
            isMergeQueueEnabled: true,
            isInMergeQueue: true,
          });
        }
      }
      toast.success(i18n._(msg`Added pull request #${prData.number} to the merge queue.`));
      onRefresh();
    } catch (err) {
      if (getCurrentPrData() !== prData) return;
      toast.danger(friendlyError(err));
    } finally {
      finishAction(generation);
    }
  }

  async function handleDequeuePr(): Promise<void> {
    const prData = getCurrentPrData();
    if (!prData) return;
    const generation = beginAction("dequeue");
    try {
      const client = reviewClient(prData.source);
      await client.dequeue({ projectLocation, prNumber: prData.number });
      if (getCurrentPrData() !== prData) return;
      if (prKey) {
        const { mergeQueue: _, ...rest } = prData;
        useGitStore.getState().setPrData(prKey, { ...rest, isInMergeQueue: false });
      }
      if (projectId) {
        const detailsKey = `${projectId}#${prData.number}`;
        const existing = useGitStore.getState().prDetails[detailsKey];
        if (existing) {
          const { mergeQueue: _, ...rest } = existing;
          useGitStore.getState().setPrDetails(detailsKey, { ...rest, isInMergeQueue: false });
        }
      }
      toast.info(i18n._(msg`Removed pull request #${prData.number} from the merge queue.`));
      onRefresh();
    } catch (err) {
      if (getCurrentPrData() !== prData) return;
      toast.danger(friendlyError(err));
    } finally {
      finishAction(generation);
    }
  }

  async function handleLinkPrStack(): Promise<void> {
    const prData = getCurrentPrData();
    if (!prData) return;
    const generation = beginAction("link-stack");
    try {
      const result = await reviewClient(prData.source).linkStack({
        projectLocation,
        prNumber: prData.number,
      });
      if (getCurrentPrData() !== prData) return;
      if (projectId) {
        useGitStore.getState().setPrStack(`${projectId}#${prData.number}`, result.stack);
      }
      if (result.stack) {
        toast.success(i18n._(msg`Linked pull request stack.`));
      } else {
        toast.info(i18n._(msg`Native stacks are unavailable for this repository.`));
      }
      onRefresh();
    } catch (err) {
      if (getCurrentPrData() !== prData) return;
      toast.danger(friendlyError(err));
    } finally {
      finishAction(generation);
    }
  }

  /**
   * Moves the checkout onto its branch after the host rewrote it; a later sync
   * would otherwise merge the old commits back. Leaves other branches alone.
   */
  async function followRestackedBranch(layers: readonly PrStackHeadPin[]): Promise<void> {
    if (skipLocalSync) return;
    const checkout = { projectLocation: localSyncLocation ?? projectLocation, remote: "origin" };
    try {
      await readBridge().gitFetch({ ...checkout, prune: false });
      const status = await readBridge().getGitStatus({
        projectLocation: checkout.projectLocation,
        detail: "summary",
      });
      const isLayer = layers.some((layer) => status.tracking === `origin/${layer.headBranch}`);
      if (!isLayer || status.behind === 0) return;
      await runGitSyncCommand({ command: "pullRebase", ...checkout });
    } catch (error) {
      showGitActionError(error, {
        logPrefix: "[git] pull after restack failed",
        onStashAndPull: async () => {
          await runGitSyncCommand({
            command: "pullRebase",
            ...checkout,
            preserveLocalChanges: true,
          });
          onRefresh();
        },
      });
    }
  }

  async function handleRestackPr(
    expectedLayers: PrStackHeadPin[],
    targetBaseBranch?: string,
  ): Promise<void> {
    const prData = getCurrentPrData();
    if (!prData) return;
    // Pushing the new heads makes polls replace the row while this is running.
    const isSameReview = () => getCurrentPrData()?.number === prData.number;
    const generation = beginAction("restack");
    try {
      const result = await reviewClient(prData.source).restack({
        projectLocation,
        prNumber: prData.number,
        expectedLayers,
        ...(targetBaseBranch ? { targetBaseBranch } : {}),
      });
      if (isSameReview()) {
        if (projectId) {
          useGitStore.getState().setPrStack(`${projectId}#${prData.number}`, result.stack);
        }
        toast.success(
          result.updatedCount > 0
            ? i18n._(msg`Restacked ${result.updatedCount} layer(s).`)
            : i18n._(msg`Stack is already up to date.`),
        );
      }
    } catch (err) {
      if (isSameReview()) toast.danger(friendlyError(err));
    }
    try {
      // A restack that stops part-way has already rewritten the lower layers.
      await followRestackedBranch(expectedLayers);
      onRefresh();
    } finally {
      finishAction(generation);
    }
  }

  async function handleMergePrStack(
    expectedLayers: PrStackHeadPin[],
    method: PrMergeMethod,
    stackNumber?: number,
  ): Promise<void> {
    const prData = getCurrentPrData();
    if (!prData) return;
    const generation = beginAction("merge-stack");
    try {
      const result = await reviewClient(prData.source).mergeStack({
        projectLocation,
        prNumber: prData.number,
        expectedLayers,
        method,
        ...(stackNumber !== undefined ? { stackNumber } : {}),
      });
      if (getCurrentPrData() !== prData) return;
      if (result.status === "queued") {
        toast.info(
          result.queuedNumber
            ? i18n._(msg`Stack merge paused: #${result.queuedNumber} is in the merge queue.`)
            : i18n._(msg`Stack merge queued.`),
        );
      } else if (result.status === "merged") {
        toast.success(i18n._(msg`Merged ${result.completedNumbers.length} pull request(s).`));
      } else {
        toast.info(
          i18n._(msg`Merged ${result.completedNumbers.length} layer(s). Refresh to check status.`),
        );
      }
      onRefresh();
    } catch (err) {
      if (getCurrentPrData() !== prData) return;
      toast.danger(friendlyError(err));
    } finally {
      finishAction(generation);
    }
  }

  return {
    prLoading,
    pendingAction,
    isRefreshing,
    handleMergePr,
    handleEnqueuePr,
    handleDequeuePr,
    handleLinkPrStack,
    handleRestackPr,
    handleMergePrStack,
    handleClosePr,
    handleMarkPrReady,
    handleReopenPr,
    handleConvertPrToDraft,
    handleUpdatePrBranch,
    handleEditPr,
    handleRefreshPr,
  };
}

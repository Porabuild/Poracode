import { CheckCircle2, GitMerge, GitPullRequestClosed, Layers, RefreshCw } from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import type { PrMergeMethod, PrStackHeadPin, PrStackInfo } from "@/shared/contracts";
import {
  computeStackMergeScope,
  isolatePrStack,
  stackNeedsRestack,
  stackRestackPins,
  type PrStackMergeScope,
} from "@/shared/prStacks";
import { PrStateIcon } from "@/renderer/components/common/PrStateIcon";
import type { PrWriteAction } from "@/renderer/hooks/usePrWriteActions";
import { usePrMergeReadiness, type PrMergeReadiness } from "@/renderer/hooks/usePrMergeReadiness";
import { usePrNumber } from "@/renderer/state/gitSelectors";
import { useGitStore } from "@/renderer/state/gitStore";
import { prMergeMethodOptions } from "@/renderer/views/SettingsOverlay/parts/settingsOptions";
import type { PanelAction } from "./PanelActionPopover";

export interface PrPanelActionsInput {
  prKey: string;
  projectId: string;
  prLoading: boolean;
  /** Which write action is in flight, so only its control spins (others stay disabled). */
  pendingAction?: PrWriteAction | null | undefined;
  /** Merge past branch protection as an admin. */
  bypass?: boolean | undefined;
  handleMergePr: (method: PrMergeMethod, admin?: boolean) => Promise<void>;
  handleEnqueuePr: () => Promise<void>;
  handleDequeuePr: () => Promise<void>;
  handleClosePr: () => Promise<void>;
  handleMarkPrReady: () => Promise<void>;
  handleUpdatePrBranch: (rebase?: boolean) => Promise<void>;
  handleRestack: (pins: PrStackHeadPin[]) => void;
  handleMergeStack: (
    pins: PrStackHeadPin[],
    method: PrMergeMethod,
    stackNumber?: number,
  ) => Promise<void>;
}

export interface PrPanelActions {
  /** The pull request's next step, or null while there is nothing to do but wait. */
  primary: PanelAction | null;
  /** Other ways to take that step. */
  alternatives: PanelAction[];
  /** Actions that are never the next step. */
  maintenance: PanelAction[];
  readiness: PrMergeReadiness;
  /** The stack this pull request belongs to, if any. */
  stack: PrStackInfo | null;
  /** What a stack merge would include; null when the host cannot act on stacks. */
  mergeScope: PrStackMergeScope | null;
}

interface NextStep {
  primary: PanelAction;
  alternatives: PanelAction[];
}

/** Derives every pull request action once, so the footer and the row menu cannot disagree. */
export function usePrPanelActions(input: PrPanelActionsInput): PrPanelActions {
  const { prKey, projectId, prLoading, pendingAction } = input;
  const { t } = useLingui();
  const number = usePrNumber(prKey);
  const cacheKey = number !== undefined ? `${projectId}#${number}` : undefined;
  const storedStack = useGitStore((s) => (cacheKey ? s.prStacks[cacheKey] : undefined));
  const stack = storedStack && number !== undefined ? isolatePrStack(storedStack, number) : null;
  const readiness = usePrMergeReadiness(prKey, cacheKey, projectId);
  const {
    state,
    capabilities,
    isBlocked,
    isBehind,
    isInMergeQueue,
    mergeMethods,
    preferredMethod,
  } = readiness;
  // The toggle only shows while a bypass applies, so a stale choice must not outlive it.
  const bypass = Boolean(input.bypass) && readiness.canBypass;
  const mergeScope =
    stack && number !== undefined && capabilities?.stackActions === true
      ? computeStackMergeScope(stack, number)
      : null;
  const context = { readiness, stack, mergeScope };

  const action = (
    id: string,
    label: string,
    icon: PanelAction["icon"],
    onAction: () => void,
    pendingOn?: PrWriteAction,
    isDisabled = false,
  ): PanelAction => ({
    id,
    label,
    icon,
    onAction,
    isDisabled: prLoading || isDisabled,
    isPending: pendingOn !== undefined && pendingAction === pendingOn,
  });

  if (state !== "open" && state !== "draft") {
    return { primary: null, alternatives: [], maintenance: [], ...context };
  }

  const queueIcon = <PrStateIcon state="open" isInMergeQueue size={14} />;
  const close: PanelAction = {
    ...action("close", t`Close PR`, <GitPullRequestClosed className="size-3.5" />, () => {
      void input.handleClosePr();
    }),
    variant: "danger",
  };

  if (state === "open" && isInMergeQueue) {
    const dequeue = action(
      "dequeue",
      t`Remove from merge queue`,
      queueIcon,
      () => void input.handleDequeuePr(),
      "dequeue",
    );
    return { primary: null, alternatives: [], maintenance: [dequeue, close], ...context };
  }

  /** Lands this pull request alone, or brings it up to date first. */
  const landStep = (): NextStep => {
    const merges = prMergeMethodOptions.map(({ id, label }) =>
      action(
        id,
        t(label),
        <GitMerge className="size-3.5" />,
        () => void input.handleMergePr(id, bypass),
        id === preferredMethod ? "merge" : undefined,
        (isBlocked && !bypass) || !mergeMethods.includes(id),
      ),
    );
    const enqueue =
      capabilities?.mergeQueue === true
        ? action(
            "enqueue",
            t`Add to merge queue`,
            queueIcon,
            () => void input.handleEnqueuePr(),
            "enqueue",
            readiness.isEnqueueBlocked,
          )
        : null;
    const usesQueue = enqueue !== null && readiness.isMergeQueueEnabled && !bypass;
    const land = usesQueue ? enqueue : merges.find((merge) => merge.id === preferredMethod)!;
    const others = [...(enqueue ? [enqueue] : []), ...merges].filter(
      (candidate) => candidate !== land,
    );

    const canMergeUpdate = !capabilities || capabilities.updateBranch;
    const canRebaseUpdate = !capabilities || capabilities.rebaseBranch;
    if (!isBehind || (!canMergeUpdate && !canRebaseUpdate)) {
      return { primary: land, alternatives: others };
    }
    const update = action(
      "update",
      t`Update branch`,
      <RefreshCw className="size-3.5" />,
      () => void input.handleUpdatePrBranch(!canMergeUpdate),
      "update",
    );
    const rebase =
      canMergeUpdate && canRebaseUpdate
        ? [
            action(
              "update-rebase",
              t`Update with rebase`,
              <RefreshCw className="size-3.5" />,
              () => void input.handleUpdatePrBranch(true),
            ),
          ]
        : [];
    // The queue tests against the latest base itself, and a bypass skips the requirement.
    return usesQueue || bypass
      ? { primary: land, alternatives: [...others, update, ...rebase] }
      : { primary: update, alternatives: [...rebase, land, ...others] };
  };

  const nextStep = (): NextStep => {
    if (state === "draft") {
      const ready = action(
        "ready",
        t`Ready for Review`,
        <CheckCircle2 className="size-3.5" />,
        () => void input.handleMarkPrReady(),
        "ready",
        capabilities?.draft === false,
      );
      return { primary: ready, alternatives: [] };
    }
    const land = landStep();
    // A layer normally merges with every open layer below it. An admin bypass
    // applies to this pull request only, so it puts the single merge first.
    if (!mergeScope || mergeScope.layers.length < 2) return land;
    const waitsInQueue = readiness.isMergeQueueEnabled && readiness.isSoftBlock;
    const mergeStack = action(
      "merge-stack",
      t`Merge ${mergeScope.layers.length} PRs`,
      <GitMerge className="size-3.5" />,
      () => void input.handleMergeStack(mergeScope.expectedLayers, preferredMethod, stack?.number),
      "merge-stack",
      (isBlocked && !waitsInQueue) || mergeScope.blocker !== null || mergeMethods.length === 0,
    );
    return bypass
      ? { primary: land.primary, alternatives: [mergeStack, ...land.alternatives] }
      : { primary: mergeStack, alternatives: [land.primary, ...land.alternatives] };
  };

  const step = nextStep();
  const pins = stack && mergeScope ? stackRestackPins(stack) : [];
  if (!stack || pins.length === 0) return { ...step, maintenance: [close], ...context };

  const restack = action(
    "restack",
    pins.length > 1 ? t`Restack ${pins.length} PRs` : t`Restack`,
    <Layers className="size-3.5" />,
    () => input.handleRestack(pins),
    "restack",
  );
  const isRestackNext =
    !bypass &&
    (stackNeedsRestack(stack) || (isBehind && mergeScope !== null && mergeScope.layers.length > 1));
  return isRestackNext
    ? {
        primary: restack,
        alternatives: [step.primary, ...step.alternatives],
        maintenance: [close],
        ...context,
      }
    : { ...step, maintenance: [restack, close], ...context };
}

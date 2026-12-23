import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  Eye,
  ExternalLink,
  GitBranch,
  GitMerge,
  RefreshCw,
  ShieldOff,
} from "lucide-react";
import {
  Button,
  ButtonGroup,
  Dropdown,
  Label,
  Link,
  Separator,
  ToggleButton,
  Tooltip,
} from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import type { PrMergeMethod, PrWatch } from "@/shared/contracts";
import { PixelLoader } from "@/renderer/components/common";
import { PrStateIcon } from "@/renderer/components/common/PrStateIcon";
import type { PrWriteAction } from "@/renderer/hooks/usePrWriteActions";
import { openExternalWithFeedback } from "@/renderer/utils/openExternal";
import {
  usePrBaseBranch,
  usePrNumber,
  usePrState,
  usePrTitle,
  usePrUrl,
} from "@/renderer/state/gitSelectors";
import { useGitStore } from "@/renderer/state/gitStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import { usePrMergeReadiness } from "@/renderer/hooks/usePrMergeReadiness";
import {
  normalizeMergeQueueRemovalReason,
  PR_TONE_BG_CLASS,
  PR_TONE_TEXT_CLASS,
} from "@/renderer/utils/prStatus";
import { GitReviewSection } from "./GitReviewSection";
import { PrChecksIndicator } from "./PrChecksIndicator";
import { PrWatchControls } from "./PrWatchControls";

export function PrSection(props: {
  prKey: string;
  projectId: string;
  worktreePath?: string | undefined;
  skipLocalSync?: boolean;
  prLoading: boolean;
  /** Which write action is in flight, so only its button spins (others stay disabled). */
  pendingAction?: PrWriteAction | null | undefined;
  handleMergePr: (method: PrMergeMethod, admin?: boolean) => Promise<void>;
  handleEnqueuePr?: (() => Promise<void>) | undefined;
  handleDequeuePr?: (() => Promise<void>) | undefined;
  handleClosePr: () => Promise<void>;
  handleMarkPrReady: () => Promise<void>;
  handleUpdatePrBranch?: ((rebase?: boolean) => Promise<void>) | undefined;
  /** Refetch live PR data, hydrate missing details once, and power the refresh icon. */
  onRefreshPr?: (() => void | Promise<void>) | undefined;
  isRefreshingPr?: boolean | undefined;
  initialWatch?: PrWatch | null | undefined;
  onInitialWatchUsed?: (() => void) | undefined;
}) {
  const {
    prKey,
    projectId,
    worktreePath,
    skipLocalSync,
    prLoading,
    pendingAction,
    handleMergePr,
    handleEnqueuePr,
    handleDequeuePr,
    handleClosePr,
    handleMarkPrReady,
    handleUpdatePrBranch,
    onRefreshPr,
    isRefreshingPr,
    initialWatch,
    onInitialWatchUsed,
  } = props;
  const { t } = useLingui();
  const state = usePrState(prKey);
  const number = usePrNumber(prKey);
  const title = usePrTitle(prKey);
  const url = usePrUrl(prKey);
  const baseBranch = usePrBaseBranch(prKey);
  const cacheKey = number !== undefined ? `${projectId}#${number}` : undefined;
  const details = useGitStore((s) => (cacheKey ? s.prDetails[cacheKey] : undefined));
  const source = useGitStore((s) => s.prData[prKey]?.source);
  const {
    capabilities,
    mergeMethods,
    preferredMethod: prMergeMethod,
    mergeStateStatus,
    mergeable,
    reviewDecision,
    isMergeQueueEnabled,
    isInMergeQueue,
    mergeQueue,
    mergeQueueRemoval,
    tone,
    statusLabel,
    isPendingChecksBlock,
    isAwaitingReview,
    isSoftBlock,
    isBlocked,
    blockReason,
    canBypass,
  } = usePrMergeReadiness(prKey, cacheKey, projectId);
  const supportsMergeQueue = capabilities?.mergeQueue === true;
  const enqueueDisabled =
    prLoading ||
    mergeable === "CONFLICTING" ||
    mergeStateStatus === "DIRTY" ||
    reviewDecision === "CHANGES_REQUESTED";
  const requestedDetailsKey = useRef<string | undefined>(undefined);
  const [bypass, setBypass] = useState(false);

  useEffect(() => {
    if (
      !cacheKey ||
      details ||
      !onRefreshPr ||
      isRefreshingPr ||
      state === "merged" ||
      state === "closed" ||
      requestedDetailsKey.current === cacheKey
    ) {
      return;
    }
    requestedDetailsKey.current = cacheKey;
    void onRefreshPr();
  }, [cacheKey, details, isRefreshingPr, onRefreshPr, state]);

  const indicatorColor = PR_TONE_BG_CLASS[tone];
  const queuePositionSuffix =
    isInMergeQueue && mergeQueue?.position && mergeQueue.position > 0
      ? ` #${mergeQueue.position}`
      : "";
  const stateBadge = state === "draft" ? t`(Draft)` : "";
  const fallbackTitle =
    title ||
    (state === "merged"
      ? t`Merged`
      : state === "closed"
        ? t`Closed`
        : state === "draft"
          ? ""
          : t`Open`);

  const canReview = number !== undefined && state !== "merged" && state !== "closed";
  // Offer refresh for live PRs only — a merged/closed PR's head branch is often
  // gone, so a by-branch refetch is pointless. Mirrors `canReview`'s exclusions.
  const canRefresh = Boolean(onRefreshPr) && state !== "merged" && state !== "closed";

  return (
    <GitReviewSection>
      <div className="flex items-center gap-2">
        {isInMergeQueue && state === "open" ? (
          <PrStateIcon state="open" isInMergeQueue size={13} />
        ) : (
          <span className={`size-2 shrink-0 rounded-full ${indicatorColor}`} aria-hidden />
        )}
        {statusLabel ? (
          <span className={`shrink-0 text-[10px] font-medium ${PR_TONE_TEXT_CLASS[tone]}`}>
            {statusLabel}
            {queuePositionSuffix}
          </span>
        ) : null}
        <Link
          className="flex min-w-0 flex-1 items-center gap-1.5 text-xs leading-tight text-muted no-underline hover:text-foreground hover:underline focus-visible:text-primary focus-visible:underline"
          isDisabled={!url}
          onPress={() => {
            if (url) openExternalWithFeedback(url);
          }}
        >
          <span className="min-w-0 truncate leading-tight" title={title || undefined}>
            #{number}
            {stateBadge}
            {fallbackTitle ? ` - ${fallbackTitle}` : ""}
          </span>
          <ExternalLink className="size-3.5 shrink-0" />
        </Link>
        {canRefresh && (
          <Tooltip delay={300}>
            <Tooltip.Trigger>
              <button
                type="button"
                aria-label={t`Refresh`}
                className="rounded-3xl p-0.5 text-muted transition-colors hover:bg-[var(--row-hover)] hover:text-foreground disabled:opacity-50"
                disabled={isRefreshingPr}
                onClick={() => void onRefreshPr?.()}
              >
                <RefreshCw className={`size-3.5 ${isRefreshingPr ? "animate-spin" : ""}`} />
              </button>
            </Tooltip.Trigger>
            <Tooltip.Content placement="top">{t`Refresh`}</Tooltip.Content>
          </Tooltip>
        )}
        {canReview && details?.headBranch && (
          <PrWatchControls
            projectId={projectId}
            prNumber={number}
            headBranch={details.headBranch}
            {...((details.source ?? source) ? { source: (details.source ?? source)! } : {})}
            {...(capabilities
              ? {
                  autoMergeAvailable: capabilities.autoMerge,
                  autoFixAvailable: capabilities.autoFix,
                }
              : {})}
            {...(worktreePath ? { worktreePath } : {})}
            {...(onRefreshPr ? { onRefreshPr } : {})}
            {...(initialWatch !== undefined ? { initialWatch } : {})}
            {...(onInitialWatchUsed ? { onInitialWatchUsed } : {})}
          />
        )}
        {canReview && (
          <Tooltip delay={300}>
            <Tooltip.Trigger>
              <button
                type="button"
                aria-label={t`Review PR`}
                className="rounded-3xl p-0.5 text-muted transition-colors hover:bg-[var(--row-hover)] hover:text-foreground"
                onClick={() =>
                  usePanelStore.getState().setPrReviewContext({
                    projectId,
                    ...(worktreePath !== undefined ? { worktreePath } : {}),
                    prNumber: number,
                    prKey,
                    ...(skipLocalSync ? { skipLocalSync: true } : {}),
                  })
                }
              >
                <Eye className="size-3.5" />
              </button>
            </Tooltip.Trigger>
            <Tooltip.Content placement="top">
              <Trans>Review PR</Trans>
            </Tooltip.Content>
          </Tooltip>
        )}
      </div>
      {(baseBranch || details) && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] leading-none text-muted tabular-nums">
          {baseBranch && (
            <span
              className="flex min-w-0 items-center gap-1"
              aria-label={`${t`Target branch`}: ${baseBranch}`}
              title={`${t`Target branch`}: ${baseBranch}`}
            >
              <GitBranch className="size-3 shrink-0" aria-hidden />
              <span className="truncate font-mono text-foreground">{baseBranch}</span>
            </span>
          )}
          {details && (
            <>
              <span
                className="flex shrink-0 items-center gap-1.5 whitespace-nowrap"
                aria-label={t`${details.additions} additions and ${details.deletions} deletions`}
              >
                <span className="text-success" aria-hidden>
                  +{details.additions}
                </span>
                <span className="text-danger" aria-hidden>
                  −{details.deletions}
                </span>
              </span>
              <PrChecksIndicator
                checks={details.checks}
                projectId={projectId}
                {...((details.source ?? source) ? { source: (details.source ?? source)! } : {})}
              />
            </>
          )}
        </div>
      )}
      {state === "draft" && (
        <ButtonGroup className="w-full">
          <Button
            variant="tertiary"
            className="flex-1"
            isDisabled={prLoading || capabilities?.draft === false}
            isPending={pendingAction === "ready"}
            onPress={() => void handleMarkPrReady()}
          >
            {({ isPending }) => (
              <>
                {isPending ? <PixelLoader size="xs" /> : <CheckCircle2 className="size-3.5" />}
                <Trans>Ready for Review</Trans>
              </>
            )}
          </Button>
          <Dropdown>
            <Button
              isIconOnly
              variant="tertiary"
              aria-label={t`More PR actions`}
              isDisabled={prLoading}
            >
              <ButtonGroup.Separator />
              <ChevronDown className="size-3.5" />
            </Button>
            <Dropdown.Popover placement="top end">
              <Dropdown.Menu
                aria-label={t`PR actions`}
                onAction={(key) => {
                  if (key === "close") void handleClosePr();
                }}
              >
                <Dropdown.Item id="close" textValue={t`Close PR`} variant="danger">
                  <Label>
                    <Trans>Close PR</Trans>
                  </Label>
                </Dropdown.Item>
              </Dropdown.Menu>
            </Dropdown.Popover>
          </Dropdown>
        </ButtonGroup>
      )}
      {state === "open" && (
        <>
          {mergeQueueRemoval && !isInMergeQueue && (
            <div className="flex flex-col gap-0.5 rounded-3xl border border-warning/25 bg-warning/[0.08] px-2.5 py-2 text-xs text-warning">
              <div className="flex items-center gap-1.5 font-medium">
                <AlertTriangle className="size-3.5 shrink-0" aria-hidden />
                <span>
                  {normalizeMergeQueueRemovalReason(mergeQueueRemoval.reason) ===
                  "checks-failed" ? (
                    <Trans>Removed from merge queue: checks failed</Trans>
                  ) : normalizeMergeQueueRemovalReason(mergeQueueRemoval.reason) ===
                    "merge-conflict" ? (
                    <Trans>Removed from merge queue: merge conflict</Trans>
                  ) : (
                    <Trans>Removed from merge queue</Trans>
                  )}
                </span>
              </div>
            </div>
          )}
          {isBlocked && !isInMergeQueue && (
            <div className="flex flex-col gap-1 text-xs">
              <div
                className={`flex items-center gap-2 ${isSoftBlock ? "text-warning" : "text-danger"}`}
              >
                <AlertTriangle className="size-3.5 shrink-0" />
                <span className="min-w-0 flex-1 truncate font-medium">
                  {isPendingChecksBlock ? (
                    <Trans>Checks pending</Trans>
                  ) : isAwaitingReview ? (
                    <Trans>Awaiting review</Trans>
                  ) : (
                    <Trans>Merging is blocked</Trans>
                  )}
                </span>
                {canBypass && (
                  <Tooltip>
                    <ToggleButton
                      isIconOnly
                      size="sm"
                      variant="ghost"
                      isSelected={bypass}
                      onChange={setBypass}
                      isDisabled={prLoading}
                      aria-label={t`Bypass branch protection rules`}
                      className={`size-5 shrink-0 ${
                        isSoftBlock
                          ? "text-warning data-[selected=true]:bg-warning data-[selected=true]:text-warning-foreground"
                          : "text-danger data-[selected=true]:bg-danger data-[selected=true]:text-white"
                      }`}
                    >
                      <ShieldOff className="size-3" />
                    </ToggleButton>
                    <Tooltip.Content placement="top">
                      <Trans>Bypass branch protection rules (admin merge)</Trans>
                    </Tooltip.Content>
                  </Tooltip>
                )}
              </div>
              {!isSoftBlock && blockReason && <span className="text-muted">{blockReason}</span>}
            </div>
          )}
          {!isInMergeQueue &&
            mergeStateStatus === "BEHIND" &&
            handleUpdatePrBranch &&
            (!capabilities || capabilities.updateBranch || capabilities.rebaseBranch) && (
              <ButtonGroup className="w-full">
                <Button
                  variant="tertiary"
                  className="flex-1"
                  isDisabled={prLoading}
                  isPending={pendingAction === "update"}
                  onPress={() => void handleUpdatePrBranch(capabilities?.updateBranch === false)}
                >
                  {({ isPending }) => (
                    <>
                      {isPending ? <PixelLoader size="xs" /> : <RefreshCw className="size-3.5" />}
                      <Trans>Update branch</Trans>
                    </>
                  )}
                </Button>
                <Dropdown>
                  <Button
                    isIconOnly
                    variant="tertiary"
                    aria-label={t`Update method`}
                    isDisabled={prLoading}
                  >
                    <ButtonGroup.Separator />
                    <ChevronDown className="size-3.5" />
                  </Button>
                  <Dropdown.Popover placement="top end">
                    <Dropdown.Menu
                      aria-label={t`Update method`}
                      disabledKeys={
                        capabilities
                          ? [
                              ...(!capabilities.updateBranch ? ["merge"] : []),
                              ...(!capabilities.rebaseBranch ? ["rebase"] : []),
                            ]
                          : []
                      }
                      onAction={(key) => {
                        if (key === "rebase") void handleUpdatePrBranch(true);
                        else void handleUpdatePrBranch(false);
                      }}
                    >
                      <Dropdown.Item id="merge" textValue={t`Update with merge commit`}>
                        <Label>
                          <Trans>Update with merge commit</Trans>
                        </Label>
                      </Dropdown.Item>
                      <Dropdown.Item id="rebase" textValue={t`Update with rebase`}>
                        <Label>
                          <Trans>Update with rebase</Trans>
                        </Label>
                      </Dropdown.Item>
                    </Dropdown.Menu>
                  </Dropdown.Popover>
                </Dropdown>
              </ButtonGroup>
            )}
          {isInMergeQueue && handleDequeuePr ? (
            <ButtonGroup className="w-full">
              <Button
                variant="tertiary"
                className="flex-1"
                isDisabled={prLoading}
                isPending={pendingAction === "dequeue"}
                onPress={() => void handleDequeuePr()}
              >
                {({ isPending }) => (
                  <>
                    {isPending ? (
                      <PixelLoader size="xs" />
                    ) : (
                      <PrStateIcon state="open" isInMergeQueue size={14} />
                    )}
                    <Trans>Remove from merge queue</Trans>
                  </>
                )}
              </Button>
              <Dropdown>
                <Button
                  isIconOnly
                  variant="tertiary"
                  aria-label={t`More PR actions`}
                  isDisabled={prLoading}
                >
                  <ButtonGroup.Separator />
                  <ChevronDown className="size-3.5" />
                </Button>
                <Dropdown.Popover placement="top end">
                  <Dropdown.Menu
                    aria-label={t`PR actions`}
                    onAction={(key) => {
                      if (key === "close") void handleClosePr();
                    }}
                  >
                    <Dropdown.Item id="close" textValue={t`Close PR`} variant="danger">
                      <Label>
                        <Trans>Close PR</Trans>
                      </Label>
                    </Dropdown.Item>
                  </Dropdown.Menu>
                </Dropdown.Popover>
              </Dropdown>
            </ButtonGroup>
          ) : (
            <ButtonGroup className="w-full">
              {supportsMergeQueue && isMergeQueueEnabled && handleEnqueuePr && !bypass ? (
                <Button
                  variant="tertiary"
                  className="flex-1"
                  isDisabled={enqueueDisabled}
                  isPending={pendingAction === "enqueue"}
                  onPress={() => void handleEnqueuePr()}
                >
                  {({ isPending }) => (
                    <>
                      {isPending ? (
                        <PixelLoader size="xs" />
                      ) : (
                        <PrStateIcon state="open" isInMergeQueue size={14} />
                      )}
                      <Trans>Add to merge queue</Trans>
                    </>
                  )}
                </Button>
              ) : (
                <Button
                  variant="tertiary"
                  className="flex-1"
                  isDisabled={prLoading || mergeMethods.length === 0 || (isBlocked && !bypass)}
                  isPending={pendingAction === "merge"}
                  onPress={() => void handleMergePr(prMergeMethod, bypass)}
                >
                  {({ isPending }) => (
                    <>
                      {isPending ? <PixelLoader size="xs" /> : <GitMerge className="size-3.5" />}
                      {prMergeMethod === "merge" ? (
                        <Trans>Merge PR: Commit</Trans>
                      ) : prMergeMethod === "rebase" ? (
                        <Trans>Merge PR: Rebase</Trans>
                      ) : (
                        <Trans>Merge PR: Squash</Trans>
                      )}
                    </>
                  )}
                </Button>
              )}
              <Dropdown>
                <Button
                  isIconOnly
                  variant="tertiary"
                  aria-label={t`Merge options`}
                  isDisabled={prLoading}
                >
                  <ButtonGroup.Separator />
                  <ChevronDown className="size-3.5" />
                </Button>
                <Dropdown.Popover placement="top end">
                  <Dropdown.Menu
                    aria-label={t`Merge method`}
                    disabledKeys={[
                      ...["merge", "squash", "rebase"].filter(
                        (method) =>
                          (isBlocked && !bypass) || !mergeMethods.includes(method as PrMergeMethod),
                      ),
                      ...(enqueueDisabled ? ["enqueue"] : []),
                    ]}
                    onAction={(key) => {
                      if (key === "close") void handleClosePr();
                      else if (key === "enqueue") void handleEnqueuePr?.();
                      else void handleMergePr(key as PrMergeMethod, bypass);
                    }}
                  >
                    {supportsMergeQueue && handleEnqueuePr ? (
                      <>
                        <Dropdown.Item id="enqueue" textValue={t`Add to merge queue`}>
                          <Label>
                            <Trans>Add to merge queue</Trans>
                          </Label>
                        </Dropdown.Item>
                        <Separator />
                      </>
                    ) : null}
                    <Dropdown.Item id="merge" textValue={t`Merge PR: Commit`}>
                      <Label>
                        <Trans>Merge PR: Commit</Trans>
                      </Label>
                    </Dropdown.Item>
                    <Dropdown.Item id="squash" textValue={t`Merge PR: Squash`}>
                      <Label>
                        <Trans>Merge PR: Squash</Trans>
                      </Label>
                    </Dropdown.Item>
                    <Dropdown.Item id="rebase" textValue={t`Merge PR: Rebase`}>
                      <Label>
                        <Trans>Merge PR: Rebase</Trans>
                      </Label>
                    </Dropdown.Item>
                    <Separator />
                    <Dropdown.Item id="close" textValue={t`Close PR`} variant="danger">
                      <Label>
                        <Trans>Close PR</Trans>
                      </Label>
                    </Dropdown.Item>
                  </Dropdown.Menu>
                </Dropdown.Popover>
              </Dropdown>
            </ButtonGroup>
          )}
        </>
      )}
    </GitReviewSection>
  );
}

import { useState, type KeyboardEvent, type MouseEvent } from "react";
import { Button, ButtonGroup, toast } from "@heroui/react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  Copy,
  ExternalLink,
  Eye,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  Layers,
  RefreshCw,
  Unlink,
} from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import type {
  PrData,
  PrMergeMethod,
  PrMergeQueueEntry,
  PrMergeQueueRemoval,
  PrState,
} from "@/shared/contracts";
import { friendlyError } from "@/shared/messages";
import { repositoriesMatch } from "@/renderer/actions/threadPrControlActions";
import {
  dismissOpenContextMenus,
  type ContextMenuEntry,
} from "@/renderer/components/common/ContextMenu";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import { ResponsiveContextMenuSurface } from "@/renderer/components/common/ResponsiveContextMenuSurface";
import { PrStateIcon } from "@/renderer/components/common/PrStateIcon";
import { openExternalWithFeedback } from "@/renderer/utils/openExternal";
import {
  DEFAULT_MERGE_METHODS,
  derivePrControlFlags,
  describePrStatus,
  getMergeQueueRemovalMessage,
  getPrStatusTone,
  PR_CHECK_TONE_TEXT_CLASS,
  PR_MERGE_METHOD_LABEL,
  PR_STATUS_LABEL,
  PR_TONE_TEXT_CLASS,
  type PrCheckTone,
} from "@/renderer/utils/prStatus";
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import { useLongPress } from "@/renderer/hooks/useLongPress";

export interface ThreadPrRowItem {
  projectId: string;
  repository: string;
  number: number;
  url: string;
  title?: string | undefined;
  state: PrState;
  isDraft: boolean;
  isInMergeQueue: boolean;
  mergeQueue?: PrMergeQueueEntry | undefined;
  mergeQueueRemoval?: PrMergeQueueRemoval | undefined;
  checksStatus?: string | undefined;
  checksPassed?: number | undefined;
  checksTotal?: number | undefined;
  checksTone?: PrCheckTone | undefined;
  reviewDecision?: PrData["reviewDecision"] | undefined;
  mergeable?: PrData["mergeable"] | undefined;
  mergeStateStatus?: PrData["mergeStateStatus"] | undefined;
  stack?: { position: number; size: number } | undefined;
  additions?: number | undefined;
  deletions?: number | undefined;
}

export interface ThreadPrRowProps {
  item: ThreadPrRowItem;
  currentProjectId: string;
  currentRepository?: string | undefined;
  showRepository?: boolean | undefined;
  /** Draw a subtle vertical connector along the icon axis to the previous stacked PR row. */
  stackConnectTop?: boolean | undefined;
  /** Draw a subtle vertical connector along the icon axis to the next stacked PR row. */
  stackConnectBottom?: boolean | undefined;
  /** Render the Changes-dock tertiary split button / chevron on actionable rows. */
  inlineActionControl?: boolean | undefined;
  supportsMergeQueue?: boolean | undefined;
  mergeMethods?: readonly PrMergeMethod[] | undefined;
  preferredMergeMethod?: PrMergeMethod | undefined;
  onOpen: () => void;
  onMarkReady?: (() => void | Promise<void>) | undefined;
  onConvertToDraft?: (() => void | Promise<void>) | undefined;
  onClose?: (() => void | Promise<void>) | undefined;
  onReopen?: (() => void | Promise<void>) | undefined;
  onUpdateBranch?: (() => void | Promise<void>) | undefined;
  onMerge?: ((method: PrMergeMethod) => void | Promise<void>) | undefined;
  onEnqueue?: (() => void | Promise<void>) | undefined;
  onDequeue?: (() => void | Promise<void>) | undefined;
  onUnlink?: (() => void | Promise<void>) | undefined;
  showStatusWhenNoDiff?: boolean | undefined;
  showChecksRatio?: boolean | undefined;
}

/**
 * Unified linked/branch pull request row with whole-item click to open review
 * and right-click context menu for PR lifecycle, queue, merge, copy, forge, and unlink actions.
 */
export function ThreadPrRow({
  item,
  currentProjectId,
  currentRepository,
  showRepository = false,
  stackConnectTop = false,
  stackConnectBottom = false,
  inlineActionControl = false,
  supportsMergeQueue = false,
  mergeMethods,
  preferredMergeMethod,
  onOpen,
  onMarkReady,
  onConvertToDraft,
  onClose,
  onReopen,
  onUpdateBranch,
  onMerge,
  onEnqueue,
  onDequeue,
  onUnlink,
  showStatusWhenNoDiff = false,
  showChecksRatio = false,
}: ThreadPrRowProps) {
  const { t } = useLingui();
  const compact = useCompactLayout();
  const [menuPosition, setMenuPosition] = useState<{ x: number; y: number } | null>(null);
  const [pending, setPending] = useState(false);

  const {
    isClosed,
    isMerged,
    isDraft,
    isOpen,
    isQueued,
    isBehind,
    isConflicting,
    isEnqueueBlocked,
    effectiveState,
  } = derivePrControlFlags(item);
  const isNonOpenOrDraft = isMerged || isClosed || isDraft;
  const canControl =
    item.projectId === currentProjectId && repositoriesMatch(item.repository, currentRepository);
  const mergeStatus = {
    reviewDecision: item.reviewDecision,
    mergeable: item.mergeable,
    mergeStateStatus: item.mergeStateStatus,
  };
  const phrase = describePrStatus(effectiveState, item.checksStatus, mergeStatus, isQueued);
  const tone = getPrStatusTone(effectiveState, item.checksStatus, mergeStatus, isQueued);
  const queuePos = item.mergeQueue?.position;
  const hasDiff = !isMerged && (item.additions !== undefined || item.deletions !== undefined);
  const hasChecksRatio =
    showChecksRatio && isOpen && item.checksTotal !== undefined && item.checksTotal > 0;
  // The colour of the icon alone cannot say why a pull request is stuck.
  const needsAttention = isOpen && tone === "danger" && !hasChecksRatio;
  const checksToneClass = PR_CHECK_TONE_TEXT_CLASS[item.checksTone ?? "neutral"];
  const removalText = t(getMergeQueueRemovalMessage(item.mergeQueueRemoval?.reason, "label"));

  const availableMergeMethods = mergeMethods ?? DEFAULT_MERGE_METHODS;
  const orderedMergeMethods: PrMergeMethod[] =
    preferredMergeMethod && availableMergeMethods.includes(preferredMergeMethod)
      ? [preferredMergeMethod, ...availableMergeMethods.filter((m) => m !== preferredMergeMethod)]
      : [...availableMergeMethods];

  const menuItems: ContextMenuEntry[] = [
    {
      id: "open",
      label: t`Open review`,
      icon: <Eye className="size-3.5" />,
    },
  ];

  const controlItems: ContextMenuEntry[] = [];
  if (canControl) {
    if (isDraft && onMarkReady) {
      controlItems.push({
        id: "ready",
        label: t`Ready for review`,
        icon: <CheckCircle2 className="size-3.5" />,
        isDisabled: pending,
      });
    }
    if (isBehind && onUpdateBranch) {
      controlItems.push({
        id: "update-branch",
        label: t`Update branch`,
        icon: <RefreshCw className="size-3.5" />,
        isDisabled: pending,
      });
    }
    if (supportsMergeQueue && isOpen && !isQueued && onEnqueue) {
      controlItems.push({
        id: "enqueue",
        label: t`Add to merge queue`,
        icon: <PrStateIcon state="open" isInMergeQueue size={14} />,
        isDisabled: pending || isEnqueueBlocked,
        ...(isConflicting ? { disabledReason: t`Merge conflicts must be resolved.` } : {}),
      });
    } else if (supportsMergeQueue && isOpen && isQueued && onDequeue) {
      controlItems.push({
        id: "dequeue",
        label: t`Remove from merge queue`,
        icon: <PrStateIcon state="open" isInMergeQueue size={14} />,
        isDisabled: pending,
      });
    }
    if (isOpen && !isQueued && onMerge && orderedMergeMethods.length > 0) {
      controlItems.push({
        type: "submenu",
        id: "merge",
        label: t`Merge`,
        icon: <GitMerge className="size-3.5" />,
        items: orderedMergeMethods.map((method) => ({
          id: `merge:${method}`,
          label: t(PR_MERGE_METHOD_LABEL[method]),
          icon: <GitMerge className="size-3.5" />,
          isDisabled: pending || isConflicting,
          ...(isConflicting ? { disabledReason: t`Merge conflicts must be resolved.` } : {}),
        })),
      });
    }
    if (isOpen && !isQueued && onConvertToDraft) {
      controlItems.push({
        id: "draft",
        label: t`Convert to draft`,
        icon: <GitPullRequestDraft className="size-3.5" />,
        isDisabled: pending,
      });
    }
    if ((isOpen || isDraft) && onClose) {
      controlItems.push({
        id: "close",
        label: t`Close pull request`,
        icon: <GitPullRequestClosed className="size-3.5" />,
        variant: "danger",
        isDisabled: pending,
      });
    }
    if (isClosed && onReopen) {
      controlItems.push({
        id: "reopen",
        label: t`Reopen pull request`,
        icon: <GitPullRequest className="size-3.5" />,
        isDisabled: pending,
      });
    }
  }
  if (controlItems.length > 0) {
    menuItems.push({ type: "separator" }, ...controlItems);
  }
  if (item.url) {
    menuItems.push(
      { type: "separator" },
      {
        id: "copy",
        label: t`Copy URL`,
        icon: <Copy className="size-3.5" />,
      },
      {
        id: "external",
        label: t`Open on forge`,
        icon: <ExternalLink className="size-3.5" />,
      },
    );
  }
  if (onUnlink) {
    menuItems.push(
      { type: "separator" },
      {
        id: "unlink",
        label: t`Unlink from thread`,
        icon: <Unlink className="size-3.5" />,
        variant: "danger",
        isDisabled: pending,
      },
    );
  }

  const longPressHandlers = useLongPress(
    compact
      ? () => {
          dismissOpenContextMenus();
          setMenuPosition({ x: 0, y: 0 });
        }
      : null,
  );

  function handleContextMenu(event: MouseEvent<HTMLElement>) {
    event.preventDefault();
    event.stopPropagation();
    dismissOpenContextMenus();
    setMenuPosition({ x: event.clientX, y: event.clientY });
  }

  function handleOpenMenuFromTrigger(trigger: HTMLElement | null) {
    dismissOpenContextMenus();
    if (compact || !trigger) {
      setMenuPosition({ x: 0, y: 0 });
      return;
    }
    const rect = trigger.getBoundingClientRect();
    setMenuPosition({ x: rect.right, y: rect.bottom + 4 });
  }

  function handleKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
    event.preventDefault();
    event.stopPropagation();
    dismissOpenContextMenus();
    const rect = event.currentTarget.getBoundingClientRect();
    setMenuPosition({ x: rect.left + Math.min(rect.width / 2, 120), y: rect.bottom });
  }

  function runMutation(task: () => void | Promise<void>) {
    if (pending) return;
    setPending(true);
    let result: void | Promise<void>;
    try {
      result = task();
    } catch (err: unknown) {
      toast.danger(friendlyError(err));
      setPending(false);
      return;
    }
    void Promise.resolve(result)
      .catch((err: unknown) => toast.danger(friendlyError(err)))
      .finally(() => setPending(false));
  }

  function handleMenuAction(key: string) {
    if (key === "open") {
      onOpen();
    } else if (key === "ready" && onMarkReady) {
      runMutation(onMarkReady);
    } else if (key === "draft" && onConvertToDraft) {
      runMutation(onConvertToDraft);
    } else if (key === "close" && onClose) {
      runMutation(onClose);
    } else if (key === "reopen" && onReopen) {
      runMutation(onReopen);
    } else if (key === "update-branch" && onUpdateBranch) {
      runMutation(onUpdateBranch);
    } else if (key.startsWith("merge:") && onMerge) {
      const method = key.slice("merge:".length) as PrMergeMethod;
      runMutation(() => onMerge(method));
    } else if (key === "enqueue" && onEnqueue) {
      runMutation(onEnqueue);
    } else if (key === "dequeue" && onDequeue) {
      runMutation(onDequeue);
    } else if (key === "copy" && item.url) {
      void navigator.clipboard.writeText(item.url).then(
        () => toast.success(t`Link copied`),
        () => toast.danger(t`Could not copy to the clipboard.`),
      );
    } else if (key === "external" && item.url) {
      openExternalWithFeedback(item.url);
    } else if (key === "unlink" && onUnlink) {
      runMutation(onUnlink);
    }
  }

  const inlineQuickAction: {
    label: string;
    ariaLabel: string;
    onRun: () => void;
  } | null =
    inlineActionControl && canControl
      ? isDraft && onMarkReady
        ? {
            label: t`Ready for review`,
            ariaLabel: `${t`Ready for review`} (#${item.number})`,
            onRun: () => runMutation(onMarkReady),
          }
        : isBehind && onUpdateBranch
          ? {
              label: t`Update branch`,
              ariaLabel: `${t`Update branch`} (#${item.number})`,
              onRun: () => runMutation(onUpdateBranch),
            }
          : supportsMergeQueue && isOpen && !isQueued && !isEnqueueBlocked && onEnqueue
            ? {
                label: t`Queue`,
                ariaLabel: `${t`Add to merge queue`} (#${item.number})`,
                onRun: () => runMutation(onEnqueue),
              }
            : isClosed && onReopen
              ? {
                  label: t`Reopen pull request`,
                  ariaLabel: `${t`Reopen pull request`} (#${item.number})`,
                  onRun: () => runMutation(onReopen),
                }
              : null
      : null;

  const showRowControl = inlineActionControl && canControl && controlItems.length > 0;
  const repoDisplay =
    showRepository && item.repository
      ? currentRepository &&
        item.repository.split("/")[0]?.toLowerCase() ===
          currentRepository.split("/")[0]?.toLowerCase()
        ? item.repository.split("/").slice(1).join("/") || item.repository
        : item.repository
      : null;

  const rowControl = showRowControl ? (
    inlineQuickAction ? (
      <ButtonGroup className="shrink-0 shadow-xs">
        <Button
          size="sm"
          variant="tertiary"
          className="h-6 min-w-0 gap-1 px-2 text-[11px] font-medium"
          aria-label={inlineQuickAction.ariaLabel}
          isDisabled={pending}
          onPress={inlineQuickAction.onRun}
        >
          {pending ? <PixelLoader size="xxs" /> : null}
          {inlineQuickAction.label}
        </Button>
        <Button
          isIconOnly
          size="sm"
          variant="tertiary"
          className="h-6 w-6 min-w-6"
          isDisabled={pending}
          aria-label={`${t`More actions`} (#${item.number})`}
          onPress={(event) => handleOpenMenuFromTrigger(event.target as HTMLElement | null)}
        >
          <ButtonGroup.Separator />
          <ChevronDown className="size-3" />
        </Button>
      </ButtonGroup>
    ) : (
      <Button
        isIconOnly
        size="sm"
        variant="tertiary"
        className="h-6 w-6 min-w-6 shrink-0 shadow-xs"
        isDisabled={pending}
        aria-label={`${t`More actions`} (#${item.number})`}
        onPress={(event) => handleOpenMenuFromTrigger(event.target as HTMLElement | null)}
      >
        <ChevronDown className="size-3" />
      </Button>
    )
  ) : null;

  return (
    <>
      <div
        onContextMenu={handleContextMenu}
        {...longPressHandlers}
        data-stack-connect-top={stackConnectTop ? "true" : undefined}
        data-stack-connect-bottom={stackConnectBottom ? "true" : undefined}
        className="group/pr relative flex w-full min-w-0 items-center"
      >
        {stackConnectTop ? (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute -top-px left-[15px] h-[7px] w-px -translate-x-1/2 bg-foreground/20"
          />
        ) : null}
        {stackConnectBottom ? (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute -bottom-px top-[24px] left-[15px] w-px -translate-x-1/2 bg-foreground/20"
          />
        ) : null}
        <button
          type="button"
          onClick={onOpen}
          onKeyDown={handleKeyDown}
          className={`flex min-w-0 flex-1 items-start gap-2 rounded-3xl px-2 py-1.5 text-left text-xs transition-colors outline-none ${
            menuPosition !== null
              ? "bg-[var(--row-hover)]"
              : "group-hover/pr:bg-[var(--row-hover)] group-focus-within/pr:bg-[var(--row-hover)]"
          }`}
        >
          {pending ? (
            <PixelLoader size="xxs" className="mt-1 shrink-0 text-muted" />
          ) : (
            <PrStateIcon
              state={effectiveState}
              isDraft={isDraft}
              isInMergeQueue={isQueued}
              tone={tone}
              size={14}
              className="mt-0.5 shrink-0"
            />
          )}
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="block w-full truncate text-xs font-medium text-foreground">
              {item.title || <Trans>Pull request #{item.number}</Trans>}
            </span>
            <span className="flex w-full min-w-0 items-center justify-between gap-2 text-[11px] text-muted">
              <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                {repoDisplay ? (
                  <span
                    className="max-w-28 truncate text-[10px] text-muted/80"
                    title={item.repository}
                  >
                    {repoDisplay}
                  </span>
                ) : null}
                <span className="shrink-0 tabular-nums">#{item.number}</span>
                {isQueued ? (
                  <span className="inline-flex shrink-0 items-center rounded-2xl border border-warning/25 bg-warning/12 px-1.5 py-0.5 text-[10px] font-medium leading-none text-warning tabular-nums">
                    {queuePos && queuePos > 0 ? (
                      <Trans>Queued #{queuePos}</Trans>
                    ) : (
                      <Trans>Queued</Trans>
                    )}
                  </span>
                ) : isNonOpenOrDraft || needsAttention ? (
                  <span className={`shrink-0 font-medium ${PR_TONE_TEXT_CLASS[tone]}`}>
                    {t(PR_STATUS_LABEL[phrase])}
                  </span>
                ) : null}
                {item.stack ? (
                  <span
                    className="inline-flex shrink-0 items-center gap-0.5 rounded-2xl border border-[var(--hairline-soft)] bg-foreground/[0.04] px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted tabular-nums"
                    title={t`Stack ${item.stack.position}/${item.stack.size}`}
                  >
                    <Layers className="size-2.5" aria-hidden="true" />
                    {item.stack.position}/{item.stack.size}
                  </span>
                ) : null}
                {hasDiff ? (
                  <span className="flex shrink-0 items-center gap-1 text-[10px] font-medium tabular-nums">
                    <span className="text-success">+{(item.additions ?? 0).toLocaleString()}</span>
                    <span className="text-danger">−{(item.deletions ?? 0).toLocaleString()}</span>
                  </span>
                ) : showStatusWhenNoDiff &&
                  !isQueued &&
                  !isNonOpenOrDraft &&
                  !needsAttention &&
                  item.state === "open" &&
                  !hasChecksRatio &&
                  phrase !== "open" ? (
                  <span className={`shrink-0 font-medium ${PR_TONE_TEXT_CLASS[tone]}`}>
                    {t(PR_STATUS_LABEL[phrase])}
                  </span>
                ) : null}
              </span>
              {hasChecksRatio ? (
                <span
                  className={`inline-flex shrink-0 items-center gap-1 text-[10px] font-medium tabular-nums ${checksToneClass}`}
                >
                  <span className="size-1.5 rounded-full bg-current" aria-hidden="true" />
                  {item.checksPassed ?? 0}/{item.checksTotal}
                </span>
              ) : null}
            </span>
            {!isQueued && item.mergeQueueRemoval ? (
              <span className="flex items-center gap-1 text-[10px] leading-snug text-warning">
                <AlertTriangle className="size-3 shrink-0" aria-hidden="true" />
                <span className="truncate">{removalText}</span>
              </span>
            ) : null}
          </span>
        </button>

        {rowControl ? (
          compact ? (
            <div className="ml-2 flex shrink-0">{rowControl}</div>
          ) : (
            <div
              style={{
                background:
                  "linear-gradient(to right, transparent 0%, color-mix(in oklab, var(--foreground) 6%, var(--content-surface-fill, var(--surface))) 28px, color-mix(in oklab, var(--foreground) 6%, var(--content-surface-fill, var(--surface))) 100%)",
              }}
              className={`absolute inset-y-0 right-0 flex items-center rounded-r-3xl pl-8 pr-1.5 transition-opacity duration-150 ${
                pending || menuPosition !== null
                  ? "pointer-events-auto opacity-100"
                  : "pointer-events-none opacity-0 group-hover/pr:pointer-events-auto group-hover/pr:opacity-100 group-focus-within/pr:pointer-events-auto group-focus-within/pr:opacity-100"
              }`}
            >
              {rowControl}
            </div>
          )
        ) : null}
      </div>
      <ResponsiveContextMenuSurface
        position={menuPosition}
        label={item.title || t`Pull request #${item.number}`}
        items={menuItems}
        onAction={handleMenuAction}
        onClose={() => setMenuPosition(null)}
      />
    </>
  );
}

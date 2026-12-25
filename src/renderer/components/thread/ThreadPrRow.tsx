import { useState, type MouseEvent } from "react";
import { toast } from "@heroui/react";
import { AlertTriangle, Copy, ExternalLink, Eye, Layers, Unlink } from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import type { PrData, PrMergeQueueEntry, PrMergeQueueRemoval, PrState } from "@/shared/contracts";
import { friendlyError } from "@/shared/messages";
import {
  dismissOpenContextMenus,
  type ContextMenuEntry,
} from "@/renderer/components/common/ContextMenu";
import { ResponsiveContextMenuSurface } from "@/renderer/components/common/ResponsiveContextMenuSurface";
import { PrStateIcon } from "@/renderer/components/common/PrStateIcon";
import { openExternalWithFeedback } from "@/renderer/utils/openExternal";
import {
  describePrStatus,
  getPrStatusTone,
  normalizeMergeQueueRemovalReason,
  PR_CHECK_TONE_TEXT_CLASS,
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
  supportsMergeQueue?: boolean | undefined;
  onOpen: () => void;
  onEnqueue?: (() => void | Promise<void>) | undefined;
  onDequeue?: (() => void | Promise<void>) | undefined;
  onUnlink?: (() => void | Promise<void>) | undefined;
  showStatusWhenNoDiff?: boolean | undefined;
  showChecksRatio?: boolean | undefined;
}

/**
 * Unified linked/branch pull request row with whole-item click to open review
 * and right-click context menu for queue, copy, forge, and unlink actions.
 */
export function ThreadPrRow({
  item,
  currentProjectId,
  supportsMergeQueue = false,
  onOpen,
  onEnqueue,
  onDequeue,
  onUnlink,
  showStatusWhenNoDiff = false,
  showChecksRatio = false,
}: ThreadPrRowProps) {
  const { t } = useLingui();
  const compact = useCompactLayout();
  const [menuPosition, setMenuPosition] = useState<{ x: number; y: number } | null>(null);

  const isQueued = item.isInMergeQueue && item.state === "open";
  const isNonOpenOrDraft =
    item.state === "merged" || item.state === "closed" || item.state === "draft" || item.isDraft;
  const isSameProject = item.projectId === currentProjectId;
  const mergeStatus = {
    reviewDecision: item.reviewDecision,
    mergeable: item.mergeable,
    mergeStateStatus: item.mergeStateStatus,
  };
  const phrase = describePrStatus(item.state, item.checksStatus, mergeStatus, isQueued);
  const tone = getPrStatusTone(item.state, item.checksStatus, mergeStatus, isQueued);
  const queuePos = item.mergeQueue?.position;
  const hasDiff =
    item.state !== "merged" && (item.additions !== undefined || item.deletions !== undefined);
  const hasChecksRatio =
    showChecksRatio &&
    item.state === "open" &&
    item.checksTotal !== undefined &&
    item.checksTotal > 0;
  // The colour of the icon alone cannot say why a pull request is stuck.
  const needsAttention = item.state === "open" && tone === "danger" && !hasChecksRatio;
  const checksToneClass = PR_CHECK_TONE_TEXT_CLASS[item.checksTone ?? "neutral"];
  const removalReason = normalizeMergeQueueRemovalReason(item.mergeQueueRemoval?.reason);
  const removalText =
    removalReason === "checks-failed"
      ? t`Removed from merge queue: checks failed`
      : removalReason === "merge-conflict"
        ? t`Removed from merge queue: merge conflict`
        : t`Removed from merge queue`;

  const showQueueActions = supportsMergeQueue && isSameProject && item.state === "open";
  const menuItems: ContextMenuEntry[] = [
    {
      id: "open",
      label: t`Open review`,
      icon: <Eye className="size-3.5" />,
    },
  ];
  if (showQueueActions && !item.isInMergeQueue && onEnqueue) {
    menuItems.push({
      id: "enqueue",
      label: t`Add to merge queue`,
      icon: <PrStateIcon state="open" isInMergeQueue size={14} />,
    });
  } else if (showQueueActions && item.isInMergeQueue && onDequeue) {
    menuItems.push({
      id: "dequeue",
      label: t`Remove from merge queue`,
      icon: <PrStateIcon state="open" isInMergeQueue size={14} />,
    });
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

  function handleContextMenu(event: MouseEvent<HTMLButtonElement>) {
    event.preventDefault();
    event.stopPropagation();
    dismissOpenContextMenus();
    setMenuPosition({ x: event.clientX, y: event.clientY });
  }

  function handleMenuAction(key: string) {
    if (key === "open") {
      onOpen();
    } else if (key === "enqueue" && onEnqueue) {
      void Promise.resolve(onEnqueue()).catch((err: unknown) => toast.danger(friendlyError(err)));
    } else if (key === "dequeue" && onDequeue) {
      void Promise.resolve(onDequeue()).catch((err: unknown) => toast.danger(friendlyError(err)));
    } else if (key === "copy" && item.url) {
      void navigator.clipboard.writeText(item.url).then(
        () => toast.success(t`Link copied`),
        () => toast.danger(t`Could not copy to the clipboard.`),
      );
    } else if (key === "external" && item.url) {
      openExternalWithFeedback(item.url);
    } else if (key === "unlink" && onUnlink) {
      void Promise.resolve(onUnlink()).catch((err: unknown) => toast.danger(friendlyError(err)));
    }
  }

  return (
    <>
      <button
        type="button"
        onClick={onOpen}
        onContextMenu={handleContextMenu}
        {...longPressHandlers}
        className={`group/pr flex w-full items-start gap-2 rounded-3xl px-2 py-1.5 text-left text-xs transition-colors outline-none ${
          menuPosition !== null
            ? "bg-[var(--row-hover)]"
            : "hover:bg-[var(--row-hover)] focus-visible:bg-[var(--row-hover)]"
        }`}
      >
        <PrStateIcon
          state={item.state}
          isDraft={item.isDraft}
          isInMergeQueue={isQueued}
          tone={tone}
          size={14}
          className="mt-0.5 shrink-0"
        />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="block w-full truncate text-xs font-medium text-foreground">
            {item.title || <Trans>Pull request #{item.number}</Trans>}
          </span>
          <span className="flex w-full min-w-0 items-center justify-between gap-2 text-[11px] text-muted">
            <span className="flex min-w-0 flex-wrap items-center gap-1.5">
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

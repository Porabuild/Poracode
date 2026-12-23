import { CircleCheck, CircleDot, CircleX, Eye } from "lucide-react";
import { Tooltip } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import { RelativeTime } from "@/renderer/components/common/RelativeTime";
import { PrStateIcon as SharedPrStateIcon } from "@/renderer/components/common/PrStateIcon";
import { sidebarRowClass } from "@/renderer/components/common/SidebarButton";
import { getPrStatusTone } from "@/renderer/utils/prStatus";
import { PrStackPill } from "../detail/PrStackPill";
import { PrAvatar } from "../parts/PrAvatar";
import { PrLabelChip } from "../parts/PrLabelChip";
import type { PullRequestEntry } from "./prListModel";

export function PrStateIcon(props: {
  entry: PullRequestEntry["summary"]["pr"];
  className?: string;
}) {
  const { entry: pr } = props;
  return (
    <SharedPrStateIcon
      state={pr.state}
      isDraft={pr.isDraft}
      isInMergeQueue={pr.isInMergeQueue}
      tone={getPrStatusTone(
        pr.state,
        pr.checksStatus,
        {
          reviewDecision: pr.reviewDecision,
          mergeable: pr.mergeable,
          mergeStateStatus: pr.mergeStateStatus,
        },
        pr.isInMergeQueue,
      )}
      size={14}
      className={props.className}
    />
  );
}

function ChecksIcon(props: { status: string | undefined }) {
  const { t } = useLingui();
  if (props.status === "SUCCESS")
    return <CircleCheck className="size-3.5 text-success" aria-label={t`Checks passed`} />;
  if (props.status === "FAILURE")
    return <CircleX className="size-3.5 text-danger" aria-label={t`Checks failed`} />;
  if (props.status === "PENDING")
    return <CircleDot className="size-3.5 text-warning" aria-label={t`Checks running`} />;
  return null;
}

function ReviewIcon(props: { decision: string | undefined; requested: boolean }) {
  const { t } = useLingui();
  if (props.decision === "APPROVED")
    return <CircleCheck className="size-3.5 text-success" aria-label={t`Approved`} />;
  if (props.decision === "CHANGES_REQUESTED")
    return <CircleX className="size-3.5 text-warning" aria-label={t`Changes requested`} />;
  if (props.requested)
    return <Eye className="size-3.5 text-accent" aria-label={t`Your review is requested`} />;
  return null;
}

export function PrListRow(props: {
  entry: PullRequestEntry;
  selected: boolean;
  showRepository: boolean;
  stackPosition?: { position: number; size: number } | undefined;
  onOpen: () => void;
}) {
  const { t } = useLingui();
  const { summary } = props.entry;
  const isQueued = Boolean(summary.pr.isInMergeQueue && summary.pr.state === "open");
  const queuePos = summary.pr.mergeQueue?.position;
  const sharedClass = sidebarRowClass({ size: "xs", density: "compact" }).replace(
    "items-center",
    "items-start",
  );
  const rowClass = `${
    props.selected
      ? `${sharedClass
          .replace(" text-muted", "")
          .replace(
            " hover:bg-[var(--row-hover)] hover:text-foreground",
            "",
          )} bg-[var(--row-active)] text-foreground`
      : sharedClass
  } poracode-pr-list-row`;
  return (
    <Tooltip delay={500}>
      <Tooltip.Trigger className="flex w-full min-h-0 flex-col" tabIndex={-1} role="none">
        <button
          type="button"
          aria-current={props.selected ? "true" : undefined}
          className={rowClass}
          onClick={props.onOpen}
        >
          <PrStateIcon entry={summary.pr} className="mt-[3px]" />
          <span className="flex min-w-0 flex-1 flex-col gap-0.5 pr-0.5">
            <span className="flex h-[18px] min-w-0 items-center gap-1.5">
              <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                {summary.pr.title}
              </span>
              <span className="shrink-0 text-[10px] tabular-nums text-muted">
                <RelativeTime iso={summary.pr.updatedAt} />
              </span>
            </span>
            <span className="flex h-[18px] min-w-0 items-center gap-1 text-[10px] text-muted">
              {summary.author ? <PrAvatar author={summary.author} size="xs" /> : null}
              <span className="min-w-0 flex-1 truncate">
                {summary.author ? (
                  <>
                    {summary.author.login}
                    <span aria-hidden className="px-1 text-muted/50">
                      ·
                    </span>
                  </>
                ) : null}
                <span className="tabular-nums">#{summary.pr.number}</span>
                {props.showRepository ? (
                  <>
                    <span aria-hidden className="px-1 text-muted/50">
                      ·
                    </span>
                    {summary.repository}
                  </>
                ) : null}
              </span>
              <span
                className="flex shrink-0 items-center gap-1 font-medium tabular-nums"
                aria-label={t`${summary.additions} additions and ${summary.deletions} deletions`}
              >
                <span className="text-success" aria-hidden>
                  +{summary.additions}
                </span>
                <span className="text-danger" aria-hidden>
                  −{summary.deletions}
                </span>
              </span>
              <span className="flex shrink-0 items-center gap-1">
                <ChecksIcon status={summary.pr.checksStatus} />
                <ReviewIcon
                  decision={summary.pr.reviewDecision}
                  requested={summary.reviewRequested}
                />
              </span>
            </span>
            {isQueued ||
            (props.stackPosition && props.stackPosition.size > 1) ||
            (summary.labels && summary.labels.length > 0) ? (
              <span className="flex min-w-0 flex-wrap items-center gap-1 pt-0.5">
                {isQueued ? (
                  <span className="inline-flex h-4 shrink-0 items-center gap-0.5 rounded-2xl border border-warning/25 bg-warning/12 px-1.5 text-[10px] font-medium leading-none text-warning tabular-nums">
                    {queuePos && queuePos > 0 ? (
                      <Trans>Queued #{queuePos}</Trans>
                    ) : (
                      <Trans>Queued</Trans>
                    )}
                  </span>
                ) : null}
                {props.stackPosition && props.stackPosition.size > 1 ? (
                  <PrStackPill
                    position={props.stackPosition.position}
                    size={props.stackPosition.size}
                  />
                ) : null}
                {summary.labels?.map((label) => (
                  <PrLabelChip key={label.name} label={label} size="xs" />
                ))}
              </span>
            ) : null}
          </span>
        </button>
      </Tooltip.Trigger>
      <Tooltip.Content placement="right" showArrow className="max-w-[28rem] text-xs">
        #{summary.pr.number} {summary.pr.title}
      </Tooltip.Content>
    </Tooltip>
  );
}

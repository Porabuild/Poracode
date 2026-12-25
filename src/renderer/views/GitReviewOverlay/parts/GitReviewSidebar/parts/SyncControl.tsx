import { ArrowDown, ArrowUp, ArrowUpDown, ChevronDown } from "lucide-react";
import { Button, ButtonGroup, Dropdown } from "@heroui/react";
import { useLingui } from "@lingui/react/macro";
import { PixelLoader } from "@/renderer/components/common";
import type { GitActionPhase } from "@/renderer/state/gitReviewActionStore";
import type { GitSyncCommand } from "@/renderer/actions/gitCommandRunner";
import { ActionPhaseLabel } from "./ActionPhaseLabel";
import { withRepositoryName } from "./repositoryActionLabel";
import { PanelActionPopover, type PanelAction } from "./PanelActionPopover";

export interface SyncControlProps {
  /** Set in a project with several repositories, so each action says which one it reaches. */
  repositoryName?: string | undefined;
  /** A control right beside this one already shows the name. */
  hideName?: boolean;
  hasRemote: boolean;
  hasTracking: boolean;
  ahead: number;
  behind: number;
  isSyncing: boolean;
  isPullingFromSource: boolean;
  actionPhase: GitActionPhase | null;
  /** Another Git or pull request action is running. */
  isBusy: boolean;
  /** False while the footer names the step, so it is announced once. */
  showPhase: boolean;
  /** Set only when the source branch has commits this branch lacks. */
  pullSource?: { branch: string; ahead: number } | undefined;
  handleSyncAction: (command: GitSyncCommand) => Promise<unknown>;
  handlePullFromSource: () => Promise<void>;
}

/** Remote and local commit counts, such as `↓3 ↑1`; empty when both are zero. */
export function formatSyncCounts(ahead: number, behind: number): string {
  return [behind > 0 ? `↓${behind}` : "", ahead > 0 ? `↑${ahead}` : ""].filter(Boolean).join(" ");
}

/** Branch sync state that doubles as the sync/push button; variants sit behind the chevron. */
export function SyncControl(props: SyncControlProps) {
  const { hasRemote, hasTracking, ahead, behind, isSyncing, isPullingFromSource, pullSource } =
    props;
  const { t } = useLingui();
  /** Takes the place of the icon: a narrow panel has no room for both. */
  const shownName = props.hideName ? undefined : props.repositoryName;
  const named = (label: string) => withRepositoryName(label, props.repositoryName);
  if (!hasRemote && !pullSource) return null;

  const isPending = isSyncing || isPullingFromSource;
  const isDisabled = isPending || props.isBusy;
  const diverged = hasTracking && ahead > 0 && behind > 0;
  const pullFromSourceLabel = pullSource
    ? t`Pull from ${pullSource.branch} (${pullSource.ahead})`
    : "";
  const pullFromSource: PanelAction[] = pullSource
    ? [
        {
          id: "pull-from-source",
          label: named(pullFromSourceLabel),
          icon: <ArrowDown className="size-3.5" />,
          onAction: () => void props.handlePullFromSource(),
        },
      ]
    : [];
  const command = (id: GitSyncCommand, label: string, icon: PanelAction["icon"]): PanelAction => ({
    id,
    label: named(label),
    icon,
    onAction: () => void props.handleSyncAction(id),
  });
  const alternatives: PanelAction[] = hasRemote
    ? [
        ...(hasTracking && behind > 0
          ? [
              command("pull", t`Pull (${behind})`, <ArrowDown className="size-3.5" />),
              command("pullRebase", t`Pull Rebase (${behind})`, <ArrowDown className="size-3.5" />),
            ]
          : []),
        ...(diverged
          ? [
              command("push", t`Push (${ahead})`, <ArrowUp className="size-3.5" />),
              command("syncRebase", t`Sync (Rebase)`, <ArrowUpDown className="size-3.5" />),
            ]
          : []),
        ...pullFromSource,
      ]
    : [];

  const counts = formatSyncCounts(ahead, behind);
  const pushes = hasRemote && (!hasTracking || (ahead > 0 && behind === 0));
  const label = !hasRemote ? pullFromSourceLabel : counts || (hasTracking ? t`Synced` : t`Push`);
  const accessibleLabel = !hasRemote
    ? named(label)
    : named(
        pushes
          ? ahead > 0
            ? t`Push (${ahead})`
            : t`Push`
          : counts
            ? `${t`Sync`} ${counts}`
            : t`Sync`,
      );

  return (
    <ButtonGroup className={props.repositoryName ? "min-w-0" : "shrink-0"}>
      <Button
        size="sm"
        variant="tertiary"
        className="h-6 min-h-0 min-w-0 gap-1 px-2 text-[11px] font-medium tabular-nums"
        {...(isPending ? {} : { "aria-label": accessibleLabel })}
        isDisabled={isDisabled}
        isPending={isPending}
        onPress={() =>
          void (hasRemote
            ? props.handleSyncAction(pushes ? "push" : "sync")
            : props.handlePullFromSource())
        }
      >
        {isPending ? (
          <PixelLoader size="xs" />
        ) : shownName ? null : (
          <ArrowUpDown className="size-3" />
        )}
        {isPending && props.showPhase && props.actionPhase ? (
          <ActionPhaseLabel phase={props.actionPhase} />
        ) : (
          <>
            <span
              className={props.repositoryName ? "max-w-32 shrink-0 truncate" : "max-w-32 truncate"}
            >
              {label}
            </span>
            {shownName ? (
              // The state stays readable: only the name gives way in a narrow panel.
              <span className="max-w-24 min-w-0 truncate">{`· ${shownName}`}</span>
            ) : null}
          </>
        )}
      </Button>
      {alternatives.length > 0 ? (
        <Dropdown>
          <Button
            isIconOnly
            size="sm"
            variant="tertiary"
            className="h-6 min-h-0 w-6 min-w-6"
            aria-label={t`More sync options`}
            isDisabled={isDisabled}
          >
            <ButtonGroup.Separator />
            <ChevronDown className="size-3" />
          </Button>
          <PanelActionPopover
            label={t`Sync options`}
            groups={[alternatives]}
            placement="bottom end"
          />
        </Dropdown>
      ) : null}
    </ButtonGroup>
  );
}

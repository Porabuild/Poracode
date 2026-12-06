import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import { Tooltip } from "@heroui/react";
import { TriangleAlert } from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import { useShallow } from "zustand/shallow";
import { useGitStore } from "@/renderer/state/gitStore";
import { useAppStore } from "@/renderer/state/appStore";
import { useGitReviewActionStore } from "@/renderer/state/gitReviewActionStore";
import { readBridge } from "@/renderer/bridge";
import { buildWorktreeLocation } from "@/shared/worktree";
import { handleKeyActivate } from "@/renderer/utils/a11y";
import {
  deriveSyncAction,
  runGitSyncCommand,
  showGitActionError,
} from "@/renderer/actions/gitCommandRunner";

const MAX_PROBLEM_MESSAGE_LENGTH = 200;

function truncateMessage(message: string): string {
  return message.length > MAX_PROBLEM_MESSAGE_LENGTH
    ? `${message.slice(0, MAX_PROBLEM_MESSAGE_LENGTH - 1)}…`
    : message;
}

const BADGE_CLASS =
  "shrink-0 cursor-default rounded px-1 py-0.5 transition-colors text-muted/60 hover:bg-[var(--row-hover)] hover:text-foreground";

function FetchProblemDetails(props: { label?: string; remote: string; message: string | null }) {
  return (
    <div className="flex max-w-64 flex-col gap-0.5">
      {props.label ? <span>{props.label}</span> : null}
      <span className="font-medium">
        <Trans>Couldn't fetch from {props.remote}</Trans>
      </span>
      <span>
        <Trans>Ahead and behind counts may be out of date.</Trans>
      </span>
      {props.message ? (
        <span className="break-words text-muted">{truncateMessage(props.message)}</span>
      ) : null}
    </div>
  );
}

export function SyncBadge(props: {
  projectId: string;
  worktreePath?: string;
  /**
   * Show an icon-only warning when the last fetch failed even though the
   * cached counts are 0; the remote may have advanced since. Off by default so
   * per-thread rows stay quiet for offline users.
   */
  showFetchProblemWhenSynced?: boolean;
}) {
  const { t } = useLingui();
  const { ahead, behind, hasTracking, hasRemote, fetchProblemRemote, fetchProblemMessage } =
    useGitStore(
      useShallow((s) => {
        const status = props.worktreePath
          ? s.worktreeStatuses[props.worktreePath]
          : s.statuses[props.projectId];
        return {
          ahead: status?.ahead ?? 0,
          behind: status?.behind ?? 0,
          hasTracking: Boolean(status?.tracking),
          hasRemote: status?.hasRemote ?? false,
          fetchProblemRemote: status?.remoteFetchProblem?.remote ?? null,
          fetchProblemMessage: status?.remoteFetchProblem?.message ?? null,
        };
      }),
    );

  const syncKey = props.worktreePath ?? props.projectId;
  const isSyncing = useGitReviewActionStore((state) => state.panels[syncKey]?.isSyncing ?? false);
  const setIsSyncing = (value: boolean) =>
    useGitReviewActionStore.getState().patch(syncKey, { isSyncing: value });

  if (!hasRemote) return null;
  if (ahead === 0 && behind === 0) {
    if (!props.showFetchProblemWhenSynced || fetchProblemRemote === null) return null;
    return (
      <Tooltip delay={300}>
        {/* Tooltip.Trigger defaults to role="button"; this is a status, not an action. */}
        <Tooltip.Trigger
          role="img"
          aria-label={t`Couldn't fetch from ${fetchProblemRemote}; ahead and behind counts may be out of date.`}
          className={`${BADGE_CLASS} flex items-center`}
        >
          <TriangleAlert className="size-2.5 shrink-0 text-warning" />
        </Tooltip.Trigger>
        <Tooltip.Content>
          <FetchProblemDetails remote={fetchProblemRemote} message={fetchProblemMessage} />
        </Tooltip.Content>
      </Tooltip>
    );
  }

  const syncAction = deriveSyncAction(hasTracking, ahead, behind);

  const label =
    syncAction === "push"
      ? t`Push ↑${ahead}`
      : syncAction === "pull"
        ? t`Pull ↓${behind}`
        : t`Sync ↓${behind} ↑${ahead}`;

  const fetchProblem =
    fetchProblemRemote === null
      ? null
      : { remote: fetchProblemRemote, message: fetchProblemMessage };
  const accessibleLabel = fetchProblem
    ? t`${label}. Couldn't fetch from ${fetchProblem.remote}; ahead and behind counts may be out of date.`
    : label;

  async function handlePress() {
    if (isSyncing) return;
    setIsSyncing(true);
    const project = useAppStore.getState().projects.find((p) => p.id === props.projectId);
    if (!project) {
      setIsSyncing(false);
      return;
    }

    const location = props.worktreePath
      ? buildWorktreeLocation(project.location, props.worktreePath)
      : project.location;

    const refreshStatus = async () => {
      const newStatus = await readBridge().getGitStatus({ projectLocation: location });
      if (props.worktreePath) {
        useGitStore.getState().setWorktreeStatus(props.worktreePath, newStatus);
      } else {
        useGitStore.getState().setProjectSnapshot(props.projectId, { status: newStatus });
      }
    };

    try {
      if (syncAction === "push") {
        if (props.worktreePath) {
          const thread = useAppStore
            .getState()
            .threads.find(
              (candidate) =>
                candidate.worktreePath === props.worktreePath && candidate.worktreeBranch,
            );
          await runGitSyncCommand({
            command: "push",
            projectLocation: location,
            remote: "origin",
            ...(thread?.worktreeBranch ? { branch: thread.worktreeBranch } : {}),
            setUpstream: true,
          });
        } else {
          await runGitSyncCommand({
            command: "push",
            projectLocation: location,
            setUpstream: !hasTracking,
          });
        }
      } else if (syncAction === "pull") {
        await runGitSyncCommand({ command: "pull", projectLocation: location });
      } else {
        await runGitSyncCommand({ command: "sync", projectLocation: location });
      }

      // Eagerly refresh git status so the badge updates immediately.
      // The file watcher is disabled for WSL projects, so without this
      // the badge would stay stale until the next periodic fetch.
      await refreshStatus();
    } catch (error) {
      showGitActionError(error, {
        logPrefix: "[git] sidebar sync failed",
        ...(syncAction === "pull"
          ? {
              onStashAndPull: async () => {
                await runGitSyncCommand({
                  command: "pull",
                  projectLocation: location,
                  preserveLocalChanges: true,
                });
                await refreshStatus();
              },
            }
          : {}),
      });
    } finally {
      setIsSyncing(false);
    }
  }

  return (
    <Tooltip delay={300}>
      <Tooltip.Trigger>
        <div
          role="button"
          tabIndex={0}
          aria-label={accessibleLabel}
          aria-busy={isSyncing || undefined}
          aria-disabled={isSyncing || undefined}
          className={BADGE_CLASS}
          onClick={(e) => {
            e.stopPropagation();
            void handlePress();
          }}
          onKeyDown={(e) =>
            handleKeyActivate(e, () => void handlePress(), { stopPropagation: true })
          }
        >
          <span className="flex items-center text-[10px] font-medium">
            {isSyncing ? (
              <PixelLoader size="xs" />
            ) : (
              <>
                {behind > 0 ? <span className="tabular-nums text-accent">↓{behind}</span> : null}
                {ahead > 0 ? <span className="tabular-nums text-accent">↑{ahead}</span> : null}
              </>
            )}
            {fetchProblem ? (
              <TriangleAlert className="ml-0.5 size-2.5 shrink-0 text-warning" />
            ) : null}
          </span>
        </div>
      </Tooltip.Trigger>
      <Tooltip.Content>
        {fetchProblem ? (
          <FetchProblemDetails
            label={label}
            remote={fetchProblem.remote}
            message={fetchProblem.message}
          />
        ) : (
          label
        )}
      </Tooltip.Content>
    </Tooltip>
  );
}

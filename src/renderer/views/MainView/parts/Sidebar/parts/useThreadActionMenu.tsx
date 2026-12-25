import {
  Archive,
  ArrowDownToLine,
  ArrowRightLeft,
  Bug,
  CircleCheck,
  Columns2,
  FileDiff,
  FlaskConical,
  GitFork,
  MonitorUp,
  Pencil,
  PictureInPicture2,
  Pin,
  PinOff,
  Play,
  Plus,
  RefreshCw,
  Square,
  Trash2,
  Workflow,
} from "lucide-react";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import { useLingui } from "@lingui/react/macro";
import type { Project, Thread } from "@/shared/contracts";
import { canForkThread } from "@/shared/threadFork";
import { useThreadForkStore } from "@/renderer/state/threadForkStore";
import { useThreadTransferStore } from "@/renderer/state/threadTransferStore";
import { useThreadTransferAvailable } from "@/renderer/hooks/useThreadTransferAvailable";
import { canChangeThreadGroup, dissolveGroupMembership } from "@/shared/threadGroups";
import { isHomeProject } from "@/shared/homeScope";
import { useHasSeveralRepositories } from "@/renderer/hooks/useHasSeveralRepositories";
import { useAppStore } from "@/renderer/state/appStore";
import { entityHost } from "@/renderer/state/entityHost";
import { useExperimentStore } from "@/renderer/state/experimentStore";
import { applyWorkspaceMenuChoice } from "@/renderer/components/workspace/workspaceMenuKeys";
import { useWorkspaceMenuItems } from "@/renderer/components/workspace/workspaceMenuItems";
import { useGitStore } from "@/renderer/state/gitStore";
import type { ContextMenuEntry, ContextMenuItem } from "@/renderer/components/common/ContextMenu";
import { resolveActionIcon } from "@/renderer/utils/actionIcons";
import { useRepositorySummary } from "@/renderer/components/repositories/RepositorySummary";
import { useWorktreeGitItems } from "@/renderer/views/MainView/parts/Sidebar/parts/useWorktreeActions";
import { gitMenuIcons } from "@/renderer/views/MainView/parts/Sidebar/parts/gitMenuIcons";
import {
  useCurrentThreadIdsCount,
  useIsCurrentThread,
  useRunningProjectActionIds,
  useThreadAgentStatuses,
} from "@/renderer/hooks/uiSelectors";
import { applyRemoteSetGroupCommand } from "@/renderer/actions/remoteGroupCommandActions";
import { openGitReview } from "@/renderer/actions/panelActions";
import { requestMoveThreadToWorktree } from "@/renderer/actions/moveThreadRepositoriesActions";
import {
  gitPull,
  gitPush,
  gitSync,
  gitPullFromSource,
  gitMergeToSource,
  gitMergeAndRemove,
} from "@/renderer/actions/gitActions";
import {
  archiveThread,
  unloadThread,
  toggleMarkThreadDone,
  toggleStarThread,
  requestDeleteThread,
  continueInProvider,
  openNewThreadInWorktree,
} from "@/renderer/actions/threadActions";
import { runProjectAction, stopProjectAction } from "@/renderer/actions/terminalActions";
import {
  canOpenThreadWindow,
  openThreadWindow,
  returnThreadToMainWindow,
} from "@/renderer/actions/threadWindowActions";
import { resolveWorktreeBranch } from "@/renderer/utils/gitHelpers";
import {
  dispatchThreadGroupIntents,
  dispatchManagedRootThreadWorkspace,
} from "@/renderer/state/managedRootCatalog/rootCatalogIntents";
import { openExternalWithFeedback } from "@/renderer/utils/openExternal";

/**
 * Where a thread menu is rendered. Sidebar rows and the header share every
 * thread action; a detached thread window only offers actions that work in its
 * own renderer (no main-shell dialogs or navigation) plus its way back.
 */
export type ThreadActionMenuScope = "sidebar" | "header" | "window";

function isMenuItem(entry: ContextMenuEntry): entry is ContextMenuItem {
  return !("type" in entry);
}

/**
 * Shared thread action items for the sidebar right-click menu and the desktop
 * header's ellipsis menu. Keeping construction here means availability guards
 * and handlers cannot drift between the two surfaces.
 */
export function useThreadActionMenu(props: {
  thread: Thread;
  project: Project;
  scope?: ThreadActionMenuScope;
  onRename?: (() => void) | undefined;
  /** Header only: the pane's own Mark/Unmark Done callback, when it has one. */
  onMarkDone?: (() => void) | undefined;
  showProjectActions?: boolean | undefined;
  /** Header only: the pane has a Continue-in dialog to open. */
  canContinueInProvider?: boolean | undefined;
  /**
   * Header only: open the pane's existing Continue-in dialog. Without it the
   * sidebar flow opens/navigates the thread first, which a mounted pane must
   * not do.
   */
  onOpenContinueInProvider?: (() => void) | undefined;
  anchorPosition?: { x: number; y: number } | undefined;
  returnFocusElement?: HTMLElement | null | undefined;
  /**
   * Header only: the DEV runtime debug panel's visibility toggle. ThreadView
   * passes it for GUI-presentation threads in DEV builds, on both the main and
   * detached surfaces; the sidebar never does.
   */
  runtimeDebug?: { isOpen: boolean; onToggle: () => void } | undefined;
}): { items: ContextMenuEntry[]; handleAction: (key: string) => void } {
  const { thread, project, onRename } = props;
  const { t } = useLingui();
  const windowScoped = props.scope === "window";
  const canContinueInProvider = props.canContinueInProvider ?? true;
  const experiment = useExperimentStore((state) =>
    thread.groupId ? state.experiments[thread.groupId] : undefined,
  );
  const isExperimentCandidate = experiment !== undefined;
  const canMoveToWorktree = !thread.worktreePath && !isExperimentCandidate;
  const isCurrentThread = useIsCurrentThread(thread.id);
  const currentThreadCount = useCurrentThreadIdsCount();
  const repositoryChanges = useRepositorySummary();
  const hasRepositories = useHasSeveralRepositories(project.id, undefined);
  const hasOwnChanges = useGitStore((state) => {
    if (!canMoveToWorktree) return false;
    const status = state.statuses[project.id];
    return !!status && status.staged.length + status.unstaged.length > 0;
  });
  const hasUncommittedChanges = hasOwnChanges || Boolean(repositoryChanges?.changed.length);
  // The continue-in gate reads the pane's own population — the local installed
  // list, or the host's installed statuses for a mirrored thread (see
  // `useThreadAgentStatuses`). An enabled entry here must always be able to
  // act once its pane mounts.
  const installedAgents = useThreadAgentStatuses({
    remoteServerId: thread.remoteServerId,
    projectLocation: project.location,
  });
  const hasOtherInstalledAgents =
    installedAgents.filter((a) => a.kind !== thread.agentKind).length > 0;
  const hasTransferTargets = useThreadTransferAvailable(thread);
  const worktreeGitItems = useWorktreeGitItems(
    thread.projectId,
    thread.worktreePath ?? "",
    gitMenuIcons,
  );
  const unloadDisabledReason =
    thread.status === "inactive"
      ? t`Thread is already unloaded.`
      : thread.status === "launching"
        ? t`Wait for the thread to finish starting.`
        : undefined;
  // Home has no project menu even in the grouped layout (its sidebar section
  // is a plain header), so flat Home threads don't get project actions either.
  const showProjectActions = props.showProjectActions === true && !isHomeProject(project);
  const workspaceMenuItem = useWorkspaceMenuItems(thread.workspaceId);
  // Home threads are workspace-scoped individually (real-project threads follow
  // their project), so only they get a per-thread move. A paired host keeps its
  // own workspaces, so this client's workspace ids mean nothing on its rows.
  const showMoveToWorkspace =
    isHomeProject(project) &&
    workspaceMenuItem !== undefined &&
    (entityHost(thread)?.sharesClientWorkspaces ?? true) &&
    !isExperimentCandidate;
  const runningActionIds = useRunningProjectActionIds(project.id, thread.worktreePath);
  const runActionItems: ContextMenuItem[] = [];
  for (const action of project.scripts?.actions ?? []) {
    const isRunning = runningActionIds.includes(action.id);
    runActionItems.push({
      id: `action:${action.id}`,
      label: action.name,
      icon: isRunning ? (
        <PixelLoader size="xs" className="text-accent" aria-hidden />
      ) : (
        resolveActionIcon(action.icon)
      ),
      ...(isRunning
        ? {
            endAction: {
              id: `stop-action:${action.id}`,
              label: t`Stop ${action.name}`,
              icon: <Square className="size-3 fill-current" aria-hidden />,
            },
          }
        : {}),
    });
  }

  const items: ContextMenuEntry[] = [
    ...(thread.worktreePath && !isExperimentCandidate
      ? [
          {
            id: "new-thread-in-worktree",
            label: t`New Thread in Worktree`,
            icon: <Plus className="size-3.5" />,
          },
          {
            type: "submenu" as const,
            id: "git",
            label: t`Git`,
            icon: <GitFork className="size-3.5" />,
            items: worktreeGitItems,
          },
        ]
      : []),
    ...(canMoveToWorktree
      ? [
          {
            type: "submenu" as const,
            id: "move-to-worktree",
            label: t`Move to Worktree`,
            icon: <GitFork className="size-3.5" />,
            items: [
              ...(hasUncommittedChanges
                ? [
                    {
                      id: "move-to-worktree-with-changes",
                      label: t`Bring Uncommitted Changes`,
                    },
                  ]
                : []),
              {
                id: "move-to-worktree-clean",
                label: t`Clean Worktree`,
              },
            ],
          },
          // Project-level git, running against the main checkout the
          // thread lives in (mirrors the project header's Git submenu).
          ...(showProjectActions
            ? [
                {
                  type: "submenu" as const,
                  id: "git",
                  label: t`Git`,
                  icon: <GitFork className="size-3.5" />,
                  items: [
                    {
                      id: "git-review",
                      label: t`Review Changes`,
                      icon: <FileDiff className="size-3.5" />,
                    },
                    {
                      id: "github-actions",
                      label: t`GitHub Actions`,
                      icon: <Workflow className="size-3.5" />,
                    },
                    ...(hasRepositories
                      ? []
                      : [
                          {
                            id: "git-sync",
                            label: t`Sync`,
                            icon: <RefreshCw className="size-3.5" />,
                          },
                        ]),
                  ],
                },
              ]
            : []),
        ]
      : []),
    ...((thread.worktreePath || (showProjectActions && !isExperimentCandidate)) &&
    project.scripts?.actions?.length
      ? [
          {
            type: "submenu" as const,
            id: "run-action",
            label: t`Run`,
            icon: <Play className="size-3.5" />,
            items: runActionItems,
          },
        ]
      : []),
    ...(onRename
      ? [
          {
            id: "rename",
            label: t`Rename`,
            icon: <Pencil className="size-3.5" />,
          },
        ]
      : []),
    ...(experiment
      ? [
          {
            id: "open-experiment",
            label: t`Open experiment board`,
            icon: <FlaskConical className="size-3.5" />,
          },
        ]
      : []),
    ...(windowScoped
      ? []
      : canOpenThreadWindow()
        ? [
            {
              id: "open-in-window",
              label: t`Open in New Window`,
              icon: <PictureInPicture2 className="size-3.5" />,
            },
          ]
        : []),
    {
      id: "unload",
      label: t`Unload Thread`,
      icon: <ArrowDownToLine className="size-3.5" />,
      isDisabled: unloadDisabledReason !== undefined,
      ...(unloadDisabledReason ? { disabledReason: unloadDisabledReason } : {}),
    },
    ...(!isExperimentCandidate
      ? [
          {
            id: "mark-done",
            label: thread.done ? t`Unmark Done` : t`Mark Done`,
            icon: <CircleCheck className="size-3.5" />,
          },
        ]
      : []),
    {
      id: "toggle-star",
      label: thread.starred ? t`Unpin` : t`Pin to top`,
      icon: thread.starred ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />,
    },
    ...(showMoveToWorkspace && workspaceMenuItem ? [workspaceMenuItem] : []),
    ...(!isExperimentCandidate
      ? [
          ...(thread.presentationMode === "gui"
            ? [
                {
                  id: "fork-thread",
                  label: t`Fork thread`,
                  icon: <GitFork className="size-3.5" />,
                  isDisabled: !canForkThread(thread),
                },
              ]
            : []),
          ...(!windowScoped && hasTransferTargets
            ? [
                {
                  id: "move-to-machine",
                  label: t`Move to another machine…`,
                  // A working agent is stopped and resumed on the target by the dialog.
                  icon: <MonitorUp className="size-3.5" />,
                },
              ]
            : []),
          ...(!windowScoped && canContinueInProvider
            ? [
                {
                  id: "continue-in",
                  label: t`Continue in...`,
                  icon: <ArrowRightLeft className="size-3.5" />,
                  // No session-ref gate (matching the thread header): without one
                  // the handoff falls back to the stored transcript, which is
                  // precisely when continuing elsewhere is most useful. Remote
                  // threads take the same flow — the switch/fork launches on
                  // their host.
                  isDisabled: !hasOtherInstalledAgents,
                  ...(!hasOtherInstalledAgents
                    ? { disabledReason: t`No other agents installed` }
                    : {}),
                },
              ]
            : []),
        ]
      : []),
    ...(thread.groupId && !isExperimentCandidate
      ? [
          {
            id: "ungroup",
            label: t`Remove from group`,
          },
        ]
      : []),
    ...(currentThreadCount >= 2 && isCurrentThread && !thread.groupId
      ? [
          {
            id: "group-open-threads",
            label: t`Group open threads`,
            icon: <Columns2 className="size-3.5" />,
          },
        ]
      : []),
    // DEV-only chrome moved here from the pane header. It is a header-menu
    // affordance (never the sidebar), and it stays on the detached surface
    // because it toggles state local to that renderer.
    ...(props.runtimeDebug
      ? [
          {
            id: "toggle-runtime-debug",
            label: props.runtimeDebug.isOpen
              ? t`Hide runtime debug panel`
              : t`Show runtime debug panel`,
            icon: <Bug className="size-3.5" />,
          },
        ]
      : []),
    ...(!isExperimentCandidate
      ? [
          { type: "separator" as const },
          {
            id: "archive",
            label: t`Archive Thread`,
            icon: <Archive className="size-3.5" />,
            variant: "warning" as const,
          },
          {
            id: "delete",
            label: t`Delete Thread`,
            icon: <Trash2 className="size-3.5" />,
            variant: "danger" as const,
          },
        ]
      : []),
  ];

  const handleAction = (key: string) => {
    const anchorPosition = props.anchorPosition ?? undefined;
    const returnFocusElement = props.returnFocusElement ?? undefined;
    if (key === "new-thread-in-worktree" && thread.worktreePath)
      openNewThreadInWorktree({
        projectId: thread.projectId,
        worktreePath: thread.worktreePath,
        worktreeBranch:
          resolveWorktreeBranch(thread.projectId, thread.worktreePath, thread.worktreeBranch) ??
          thread.worktreePath,
      });
    if (key === "move-to-worktree-with-changes") void requestMoveThreadToWorktree(thread.id, true);
    if (key === "move-to-worktree-clean") void requestMoveThreadToWorktree(thread.id, false);
    if (key === "git-review") openGitReview(thread.projectId, thread.worktreePath, thread.id);
    // Non-worktree flat rows offer project-level sync (no path argument).
    if (key === "git-sync") {
      if (thread.worktreePath) gitSync(thread.projectId, thread.worktreePath);
      else gitSync(thread.projectId);
    }
    if (key === "github-actions") useAppStore.getState().openGitHubActions(thread.projectId);
    if (key === "git-push" && thread.worktreePath) gitPush(thread.projectId, thread.worktreePath);
    if (key === "git-pull" && thread.worktreePath) gitPull(thread.projectId, thread.worktreePath);
    if (key === "git-pull-from-source" && thread.worktreePath)
      gitPullFromSource(thread.projectId, thread.worktreePath);
    if (key === "git-merge-to-source" && thread.worktreePath)
      gitMergeToSource(thread.projectId, thread.worktreePath);
    if (key === "git-merge-and-remove" && thread.worktreePath)
      gitMergeAndRemove(thread.projectId, thread.worktreePath);
    if (key === "open-pr" && thread.worktreePath) {
      const pr = useGitStore.getState().prData[thread.worktreePath];
      if (pr?.url) openExternalWithFeedback(pr.url);
    }
    if (key === "create-pr") openGitReview(thread.projectId, thread.worktreePath, thread.id);
    if (key === "open-experiment" && experiment)
      useAppStore.getState().openExperiment(experiment.id, experiment.projectId);
    if (key === "open-in-window") openThreadWindow(thread);
    if (key === "return-to-main-window") returnThreadToMainWindow(thread.id);
    if (key === "continue-in" && !isExperimentCandidate) {
      if (props.onOpenContinueInProvider) props.onOpenContinueInProvider();
      else continueInProvider(thread.id);
    }
    if (key === "fork-thread" && !isExperimentCandidate)
      useThreadForkStore.getState().request(thread.id);
    if (key === "move-to-machine" && !windowScoped && !isExperimentCandidate)
      useThreadTransferStore.getState().request(thread.id);
    if (key === "group-open-threads") {
      const state = useAppStore.getState();
      if (state.view.kind !== "thread") return;
      const openThreads = state.threads.filter(
        (other) => state.view.kind === "thread" && state.view.panes.includes(other.id),
      );
      const projectId = openThreads[0]?.projectId;
      if (!projectId || !openThreads.every((other) => other.projectId === projectId)) return;
      const groupId = crypto.randomUUID();
      const experiments = useExperimentStore.getState().experiments;
      if (
        openThreads.some(
          (other) =>
            !canChangeThreadGroup(other.groupId, groupId, (id) => experiments[id] !== undefined),
        )
      )
        return;
      const groupName = thread.title;
      useAppStore.setState((s) => ({
        threads: s.threads.map((other) =>
          s.view.kind === "thread" && s.view.panes.includes(other.id)
            ? { ...other, groupId, groupName }
            : other,
        ),
        view: s.view.kind === "thread" ? { ...s.view, activeGroupId: groupId } : s.view,
      }));
      // The durable effect of grouping a root row is the host command; the
      // local paint above is display-only until the next page confirms it.
      dispatchThreadGroupIntents(
        openThreads.map((other) => ({
          threadId: other.id,
          groupId,
          groupName,
        })),
      );
    }
    if (key === "toggle-runtime-debug") props.runtimeDebug?.onToggle();
    if (key === "ungroup") {
      const clearedThreadIds = dissolveGroupMembership(
        useAppStore.getState().threads,
        thread.id,
      ).clearedIds;
      applyRemoteSetGroupCommand(thread.id, undefined, undefined);
      dispatchThreadGroupIntents(clearedThreadIds.map((threadId) => ({ threadId })));
    }
    if (key === "archive" && !isExperimentCandidate) archiveThread(thread.id);
    if (key === "rename") onRename?.();
    if (key === "unload") unloadThread(thread.id);
    if (key === "mark-done") {
      if (props.onMarkDone) props.onMarkDone();
      else toggleMarkThreadDone(thread.id);
    }
    if (key === "toggle-star") toggleStarThread(thread.id);
    if (key === "delete" && !isExperimentCandidate)
      requestDeleteThread(thread.id, thread.worktreePath, thread.projectId, {
        ...(anchorPosition ? { anchorPosition } : {}),
        ...(returnFocusElement ? { returnFocusElement } : {}),
      });
    if (key.startsWith("action:")) {
      runProjectAction(project.id, key.slice("action:".length), thread.worktreePath);
    }
    if (key.startsWith("stop-action:")) {
      stopProjectAction(project.id, key.slice("stop-action:".length), thread.worktreePath);
    }
    applyWorkspaceMenuChoice(key, (workspaceId) => {
      useAppStore.getState().setThreadWorkspace(thread.id, workspaceId);
      dispatchManagedRootThreadWorkspace(thread.id, workspaceId);
    });
  };

  if (windowScoped) {
    // A detached window has no main shell for fork/transfer/delete dialogs, no
    // continue-in pane, and no group view. Keep only actions its own renderer
    // performs locally, then the way back to the main window.
    const localItemIds = new Set(["rename", "toggle-star", "mark-done", "toggle-runtime-debug"]);
    return {
      items: [
        ...items.filter((entry) => isMenuItem(entry) && localItemIds.has(entry.id)),
        { type: "separator" },
        {
          id: "return-to-main-window",
          label: t`Move back to main window`,
          icon: <PictureInPicture2 className="size-3.5" />,
        },
      ],
      handleAction,
    };
  }

  return { items, handleAction };
}

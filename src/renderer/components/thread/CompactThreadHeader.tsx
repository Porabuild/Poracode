import { useState } from "react";
import { useLingui } from "@lingui/react/macro";
import {
  Archive,
  ArrowRightLeft,
  CircleCheck,
  Ellipsis,
  Folder,
  GitBranch,
  GitFork,
  MonitorUp,
  NotebookPen,
  Pencil,
  Pin,
  PinOff,
  Plus,
  SquareTerminal,
  Trash2,
} from "lucide-react";
import type { Project, Thread } from "@/shared/contracts";
import { isHomeProjectId } from "@/shared/homeScope";
import { openNotesPanel, showFilesPanel, showGitReviewPage } from "@/renderer/actions/panelActions";
import { requestMoveThreadToWorktree } from "@/renderer/actions/moveThreadRepositoriesActions";
import {
  archiveThread,
  openNewThreadInWorktree,
  renameThread,
  requestDeleteThread,
  toggleMarkThreadDone,
  toggleStarThread,
} from "@/renderer/actions/threadActions";
import { openTerminal, openWorktreeTerminal } from "@/renderer/actions/terminalActions";
import { BottomSheet } from "@/renderer/components/common/BottomSheet";
import { useWorktreeRepositoryNames } from "@/renderer/components/repositories/RepositorySummary";
import { ProjectAvatar } from "@/renderer/components/common/ProjectIcon";
import {
  ProjectRemoteServerChip,
  useProjectRemoteServer,
} from "@/renderer/components/common/ProjectRemoteServer";
import { SidebarButton } from "@/renderer/components/common/SidebarButton";
import { MobileCircleButton } from "@/renderer/components/mobileComposer/MobileCircleButton";
import { InlineRenameInput } from "@/renderer/views/MainView/parts/Sidebar/parts/InlineRenameInput";
import { CompactThreadHeaderTitle } from "./ThreadHeaderPromptTitle";
import { useThreadAgentStatuses } from "@/renderer/hooks/uiSelectors";
import { useThreadTransferAvailable } from "@/renderer/hooks/useThreadTransferAvailable";
import { useContinueInProviderStore } from "@/renderer/state/continueInProviderStore";
import { useThreadWorktreePending } from "@/renderer/state/useThread";
import { findExperimentByThreadId } from "@/renderer/state/experimentStore";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { useThreadTransferStore } from "@/renderer/state/threadTransferStore";
import { remoteConnectionKey } from "@/renderer/state/remoteServers/types";
import { resolveWorktreeBranch } from "@/renderer/utils/gitHelpers";

function CompactThreadActions(props: {
  thread: Thread;
  worktreePending: boolean;
  canContinue: boolean;
  canMove: boolean;
  onRename: () => void;
}) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  const { thread, worktreePending } = props;
  const worktreeBranch = thread.worktreePath
    ? resolveWorktreeBranch(thread.projectId, thread.worktreePath, thread.worktreeBranch)
    : undefined;
  const run = (action: () => void) => {
    setOpen(false);
    action();
  };

  return (
    <>
      <MobileCircleButton
        surface="header"
        aria-label={t`Thread actions`}
        onPress={() => setOpen(true)}
      >
        <Ellipsis className="size-4" />
      </MobileCircleButton>
      {open ? (
        <BottomSheet
          label={t`Thread actions`}
          closeLabel={t`Close thread actions`}
          onClose={() => setOpen(false)}
        >
          <div className="m-sheet-head">
            <span>{t`Thread actions`}</span>
          </div>
          <div className="m-sheet-list">
            <SidebarButton
              icon={<Pencil className="size-4" />}
              label={t`Rename`}
              onPress={() => run(props.onRename)}
            />
            {props.canContinue ? (
              <SidebarButton
                icon={<ArrowRightLeft className="size-4" />}
                label={t`Continue in another provider`}
                onPress={() => run(() => useContinueInProviderStore.getState().request(thread.id))}
              />
            ) : null}
            {props.canMove ? (
              <SidebarButton
                icon={<MonitorUp className="size-4" />}
                label={t`Move to another machine`}
                onPress={() => run(() => useThreadTransferStore.getState().request(thread.id))}
              />
            ) : null}
            <SidebarButton
              icon={<NotebookPen className="size-4" />}
              label={t`Notes & to-dos`}
              onPress={() => run(openNotesPanel)}
            />
            {!isHomeProjectId(thread.projectId) ? (
              <>
                <SidebarButton
                  icon={<Folder className="size-4" />}
                  label={t`Files`}
                  isDisabled={worktreePending}
                  onPress={() => run(() => showFilesPanel(thread.projectId, thread.worktreePath))}
                />
                <SidebarButton
                  icon={<GitBranch className="size-4" />}
                  label={t`Git`}
                  isDisabled={worktreePending}
                  onPress={() =>
                    run(() => showGitReviewPage(thread.projectId, thread.worktreePath, thread.id))
                  }
                />
              </>
            ) : null}
            <SidebarButton
              icon={<SquareTerminal className="size-4" />}
              label={thread.worktreePath ? t`Open terminal in worktree` : t`Open terminal`}
              isDisabled={worktreePending}
              onPress={() =>
                run(() => {
                  if (thread.worktreePath) {
                    openWorktreeTerminal(thread.projectId, thread.worktreePath);
                  } else {
                    openTerminal(thread.projectId);
                  }
                })
              }
            />
            {thread.worktreePath && worktreeBranch ? (
              <SidebarButton
                icon={<Plus className="size-4" />}
                label={t`New thread in worktree`}
                onPress={() =>
                  run(() =>
                    openNewThreadInWorktree({
                      projectId: thread.projectId,
                      worktreePath: thread.worktreePath!,
                      worktreeBranch,
                    }),
                  )
                }
              />
            ) : (
              <>
                <SidebarButton
                  icon={<GitFork className="size-4" />}
                  label={t`Move to worktree with changes`}
                  isDisabled={worktreePending}
                  onPress={() => run(() => void requestMoveThreadToWorktree(thread.id, true))}
                />
                <SidebarButton
                  icon={<GitFork className="size-4" />}
                  label={t`Move to clean worktree`}
                  isDisabled={worktreePending}
                  onPress={() => run(() => void requestMoveThreadToWorktree(thread.id, false))}
                />
              </>
            )}
            <SidebarButton
              icon={<CircleCheck className="size-4" />}
              label={thread.done ? t`Unmark Done` : t`Mark Done`}
              onPress={() => run(() => toggleMarkThreadDone(thread.id))}
            />
            <SidebarButton
              icon={thread.starred ? <PinOff className="size-4" /> : <Pin className="size-4" />}
              label={thread.starred ? t`Unpin` : t`Pin to top`}
              onPress={() => run(() => toggleStarThread(thread.id))}
            />
            <SidebarButton
              icon={<Archive className="size-4 text-warning" />}
              label={t`Archive Thread`}
              className="text-warning"
              onPress={() => run(() => archiveThread(thread.id))}
            />
            <SidebarButton
              icon={<Trash2 className="size-4 text-danger" />}
              label={t`Delete Thread`}
              className="text-danger"
              onPress={() =>
                run(() => requestDeleteThread(thread.id, thread.worktreePath, thread.projectId))
              }
            />
          </div>
        </BottomSheet>
      ) : null}
    </>
  );
}

export function CompactThreadHeader(props: { thread: Thread; project: Project }) {
  const { thread } = props;
  const [renaming, setRenaming] = useState(false);
  const remote = useProjectRemoteServer(props.project);
  const installedAgents = useThreadAgentStatuses({
    remoteServerId: thread.remoteServerId,
    projectLocation: props.project.location,
  });
  const canOperate = useRemoteServersStore(
    (state) =>
      thread.remoteServerId === undefined ||
      state.servers.some(
        (server) =>
          remoteConnectionKey(server) === thread.remoteServerId &&
          server.scopes.includes("session:operate"),
      ),
  );
  const canContinue =
    canOperate &&
    !findExperimentByThreadId(thread.id) &&
    installedAgents.some((agent) => agent.kind !== thread.agentKind);
  const canMove = useThreadTransferAvailable(thread);
  const worktreePending = useThreadWorktreePending(thread);
  const repositoryNames = useWorktreeRepositoryNames(props.project.id, thread.worktreePath);
  return (
    <div className="m-topbar__thread-row">
      <div className="m-topbar__thread">
        {renaming ? (
          <InlineRenameInput
            initialValue={thread.title}
            onCommit={(title) => {
              renameThread(thread.id, title);
              setRenaming(false);
            }}
            onCancel={() => setRenaming(false)}
          />
        ) : (
          <CompactThreadHeaderTitle
            threadId={thread.id}
            threadTitle={thread.title}
            subtitle={
              <span className="flex min-w-0 items-center gap-1 text-[10px] leading-4 text-muted/70">
                <ProjectAvatar project={props.project} size="xs" />
                <span className="truncate">{repositoryNames || props.project.name}</span>
                <ProjectRemoteServerChip info={remote} size="xs" />
              </span>
            }
          />
        )}
      </div>
      <CompactThreadActions
        thread={thread}
        worktreePending={worktreePending}
        canContinue={canContinue}
        canMove={canMove}
        onRename={() => setRenaming(true)}
      />
    </div>
  );
}

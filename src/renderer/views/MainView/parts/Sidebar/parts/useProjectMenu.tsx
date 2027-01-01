import {
  EyeOff,
  FileDiff,
  GitFork,
  Play,
  Power,
  PowerOff,
  RefreshCw,
  Settings2,
  Square,
  SquareTerminal,
  Trash2,
  Workflow,
} from "lucide-react";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import { create } from "zustand";
import { useEffect } from "react";
import { toast } from "@heroui/react";
import { projectIdentityKey } from "@/shared/projectIdentity";
import { isHomeProjectId } from "@/shared/homeScope";
import {
  isRemoteProjectStatusUnreachable,
  isRemoteProjectUnreachable,
} from "@/renderer/state/remoteServers/reachability";
import { currentRemoteServerGeneration } from "@/renderer/state/remoteServers/eventSocketRegistry";
import { ConfirmDialog } from "@/renderer/components/common/ConfirmDialog";
import { Plural, useLingui } from "@lingui/react/macro";
import type { Project } from "@/shared/contracts";
import type { ContextMenuEntry, ContextMenuItem } from "@/renderer/components/common/ContextMenu";
import { setProjectDisabled, deleteProject } from "@/renderer/actions/projectActions";
import { openGitReview, openProjectSettings } from "@/renderer/actions/panelActions";
import { gitSync } from "@/renderer/actions/gitActions";
import {
  runProjectAction,
  showTerminalPanel,
  stopProjectAction,
} from "@/renderer/actions/terminalActions";
import { applyWorkspaceMenuChoice } from "@/renderer/components/workspace/workspaceMenuKeys";
import { useWorkspaceMenuItems } from "@/renderer/components/workspace/workspaceMenuItems";
import { useHasSeveralRepositories } from "@/renderer/hooks/useHasSeveralRepositories";
import { useAppStore } from "@/renderer/state/appStore";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { resolveActionIcon } from "@/renderer/utils/actionIcons";
import { useRunningProjectActionIds } from "@/renderer/hooks/uiSelectors";
import { isRemoteSession } from "@/renderer/bridge";
import { dispatchManagedRootProjectWorkspace } from "@/renderer/state/managedRootCatalog/rootCatalogIntents";
import { useProjectEnvironmentMenuItems } from "./useProjectEnvironmentMenuItems";

/**
 * The project context menu: entries plus their action dispatcher, shared by
 * every surface that offers project actions — the grouped sidebar's project
 * header (right-click) and the flat list's project filter rows (overflow
 * button). `isUnreachable` greys out entries that execute on the project's
 * host (terminal, git, run-scripts, removal) while a mirrored project's server is down.
 */
export function useProjectMenu(
  project: Project,
  options: { isUnreachable: boolean },
): {
  items: ContextMenuEntry[];
  onAction: (key: string, position?: { x: number; y: number }, trigger?: HTMLElement) => void;
} {
  const { t } = useLingui();
  const { isUnreachable } = options;
  const workspaceMenuItem = useWorkspaceMenuItems(project.workspaceId);
  const environmentMenu = useProjectEnvironmentMenuItems(project);
  const setRemoteProjectSynced = useRemoteServersStore((state) => state.setRemoteProjectSynced);
  const isDisabled = !!project.disabled;
  const isRemote = project.remoteServerId !== undefined && project.remoteId !== undefined;
  const isRemoteClient = isRemoteSession();
  const runningActionIds = useRunningProjectActionIds(project.id);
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
      isDisabled: isUnreachable,
      ...(isRunning
        ? {
            endAction: {
              id: `stop-action:${action.id}`,
              label: t`Stop ${action.name}`,
              icon: <Square className="size-3 fill-current" aria-hidden />,
              isDisabled: isUnreachable,
            },
          }
        : {}),
    });
  }

  const hasRepositories = useHasSeveralRepositories(project.id, undefined);
  const items: ContextMenuEntry[] = [
    {
      id: "project-settings",
      label: t`Project Settings`,
      icon: <Settings2 className="size-3.5" />,
    },
    ...(isDisabled
      ? []
      : [
          {
            id: "open-terminal",
            label: t`Open terminal`,
            icon: <SquareTerminal className="size-3.5" />,
            isDisabled: isUnreachable,
          },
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
                isDisabled: isUnreachable,
              },
              {
                id: "github-actions",
                label: t`GitHub Actions`,
                icon: <Workflow className="size-3.5" />,
                isDisabled: isUnreachable,
              },
              // It would reach only one of several repositories, without a name.
              ...(hasRepositories
                ? []
                : [
                    {
                      id: "git-sync",
                      label: t`Sync`,
                      icon: <RefreshCw className="size-3.5" />,
                      isDisabled: isUnreachable,
                    },
                  ]),
            ],
          },
          ...(project.scripts?.actions?.length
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
        ]),
    ...(workspaceMenuItem ? [workspaceMenuItem] : []),
    ...(environmentMenu.entry ? [environmentMenu.entry] : []),
    ...(!isRemoteClient || !isRemote
      ? [
          {
            id: "toggle-disabled",
            label: isDisabled ? t`Enable Project` : t`Disable Project`,
            icon: isDisabled ? <Power className="size-3.5" /> : <PowerOff className="size-3.5" />,
          },
        ]
      : []),
    // Dropping a mirrored project from this client is local state, so it
    // stays available while the server is offline — unlike Remove Project,
    // which deletes it on the host.
    ...(isRemote
      ? [
          {
            id: "stop-syncing",
            label: t`Stop syncing`,
            icon: <EyeOff className="size-3.5" />,
          },
        ]
      : []),
    {
      id: "remove-project",
      label: t`Remove Project`,
      icon: <Trash2 className="size-3.5" />,
      variant: "danger" as const,
      isDisabled: isUnreachable,
    },
  ];

  const onAction = (key: string, _position?: { x: number; y: number }, trigger?: HTMLElement) => {
    if (environmentMenu.onAction(key)) return;
    if (key === "project-settings") openProjectSettings(project.id);
    if (key === "open-terminal") showTerminalPanel(project.id);
    if (key === "stop-syncing" && project.remoteServerId && project.remoteId) {
      setRemoteProjectSynced(project.remoteServerId, project.remoteId, false);
    }
    if (key === "remove-project" && !isUnreachable) {
      const request = removalSnapshot(project, trigger);
      if (request) useRemoval.setState({ request });
      return;
    }
    if (key === "toggle-disabled") setProjectDisabled(project.id, !isDisabled);
    if (key === "git-review") openGitReview(project.id);
    if (key === "github-actions") {
      useAppStore.getState().openGitHubActions(project.id);
    }
    if (key === "git-sync") gitSync(project.id);
    if (key.startsWith("action:")) {
      runProjectAction(project.id, key.slice("action:".length));
    }
    if (key.startsWith("stop-action:")) {
      stopProjectAction(project.id, key.slice("stop-action:".length));
    }
    applyWorkspaceMenuChoice(key, (workspaceId) => {
      useAppStore.getState().setProjectWorkspace(project.id, workspaceId);
      dispatchManagedRootProjectWorkspace(project.id, workspaceId);
    });
  };

  return { items, onAction };
}

// The filter menu unmounts on selection. Keep the question in AppOverlays
// and bind consent to the displayed host, project and complete membership.
function sameProject(project: Project, current: Project | undefined) {
  return (
    !!current &&
    current.createdAt === project.createdAt &&
    current.name === project.name &&
    current.remoteId === project.remoteId &&
    projectIdentityKey(current) === projectIdentityKey(project)
  );
}

function removalSnapshot(project: Project, trigger?: HTMLElement) {
  const { projects, threads } = useAppStore.getState();
  if (
    isHomeProjectId(project.id) ||
    isRemoteProjectUnreachable(project) ||
    !sameProject(
      project,
      projects.find((row) => row.id === project.id),
    )
  )
    return null;
  const members = new Set(
    threads.filter((row) => row.projectId === project.id).map((row) => row.id),
  );
  const generation = project.remoteServerId
    ? currentRemoteServerGeneration(project.remoteServerId)
    : null;
  return { project, members, generation, trigger };
}

type Removal = NonNullable<ReturnType<typeof removalSnapshot>>;

function projectUnchanged(
  { project, members }: Removal,
  state: ReturnType<typeof useAppStore.getState>,
) {
  if (
    !sameProject(
      project,
      state.projects.find((row) => row.id === project.id),
    )
  )
    return false;
  let count = 0;
  for (const thread of state.threads) {
    if (thread.projectId !== project.id) continue;
    if (!members.has(thread.id)) return false;
    count++;
  }
  return count === members.size;
}

function hostUnchanged(
  { project, generation }: Removal,
  state: ReturnType<typeof useRemoteServersStore.getState>,
) {
  const id = project.remoteServerId;
  return (
    !id ||
    (!isRemoteProjectStatusUnreachable(project, state.runtime[id]?.status) &&
      generation === currentRemoteServerGeneration(id))
  );
}

const useRemoval = create<{ request: ReturnType<typeof removalSnapshot> }>(() => ({
  request: null,
}));

export function ProjectRemovalDialog() {
  const request = useRemoval((state) => state.request);
  useEffect(() => () => useRemoval.setState({ request: null }), []);
  return request ? <PendingProjectRemoval request={request} /> : null;
}

function PendingProjectRemoval({ request }: { request: Removal }) {
  const { t } = useLingui();
  const validProject = useAppStore((state) => projectUnchanged(request, state));
  const validHost = useRemoteServersStore((state) => hostUnchanged(request, state));
  const { project, members, trigger } = request;
  const { name } = project;
  useEffect(() => {
    if ((!validProject || !validHost) && useRemoval.getState().request === request) {
      useRemoval.setState({ request: null });
    }
  }, [request, validHost, validProject]);
  if (!validHost || !validProject) return null;
  return (
    <ConfirmDialog
      isOpen
      title={t`Remove ${name}?`}
      body={
        members.size === 0 ? (
          t`This removes the project from Poracode.`
        ) : (
          <Plural
            value={members.size}
            one="This permanently deletes # thread."
            other="This permanently deletes # threads."
          />
        )
      }
      confirmLabel={t`Remove Project`}
      onClose={() => {
        if (useRemoval.getState().request !== request) return;
        useRemoval.setState({ request: null });
        requestAnimationFrame(() => {
          if (trigger?.isConnected && !useRemoval.getState().request)
            trigger.focus({ preventScroll: true });
        });
      }}
      onConfirm={() => {
        if (useRemoval.getState().request !== request) return;
        useRemoval.setState({ request: null });
        if (
          !projectUnchanged(request, useAppStore.getState()) ||
          !hostUnchanged(request, useRemoteServersStore.getState())
        ) {
          toast.danger(t`The project changed. Review it before removing it.`);
          return;
        }
        deleteProject(project.id);
      }}
    />
  );
}

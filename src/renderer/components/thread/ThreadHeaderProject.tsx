import { Button, Tooltip } from "@heroui/react";
import { useLingui } from "@lingui/react/macro";
import type { Project } from "@/shared/contracts";
import { isHomeProject } from "@/shared/homeScope";
import { openNewThread } from "@/renderer/actions/threadActions";
import { openInMainWindowFromThread } from "@/renderer/actions/threadWindowActions";
import { switchWorkspaceForProject } from "@/renderer/actions/workspaceActions";
import { ContextMenu } from "@/renderer/components/common/ContextMenu";
import { ProjectAvatar } from "@/renderer/components/common/ProjectIcon";
import { TuxIcon } from "@/renderer/components/common/TuxIcon";
import { useProject } from "@/renderer/state/useThread";
import { isRemoteProjectStatusUnreachable } from "@/renderer/state/remoteServers/reachability";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { useProjectMenu } from "@/renderer/views/MainView/parts/Sidebar/parts/useProjectMenu";

function ProjectBreadcrumbButton(props: {
  projectId: string;
  project?: Project | undefined;
  projectName?: string | undefined;
  isWsl?: boolean | undefined;
  onContextMenu?: React.MouseEventHandler<HTMLDivElement> | undefined;
}) {
  const { t } = useLingui();
  const displayName = props.projectName ?? props.project?.name;
  // Interpolate a non-identifier expression so Lingui keeps the existing
  // `New thread in {0}` catalog entry across all 12 non-English locales.
  const projectLabel = displayName
    ? t`New thread in ${props.projectName ?? props.project?.name ?? ""}`
    : null;

  return (
    <div
      className="flex min-w-0 shrink-0 items-center"
      {...(props.onContextMenu ? { onContextMenu: props.onContextMenu } : {})}
    >
      {displayName && projectLabel ? (
        <Tooltip delay={150}>
          <Button
            aria-label={projectLabel}
            size="sm"
            variant="ghost"
            className="poracode-overlay-header__controls poracode-thread-pane-project h-6 min-h-6 max-w-[160px] min-w-0 shrink justify-start gap-1.5 rounded-[5px] px-1.5 text-[13px] font-normal leading-tight text-muted/80 hover:bg-[var(--row-hover)] hover:text-foreground @max-[560px]:max-w-32 @max-[400px]:w-6 @max-[400px]:max-w-6 @max-[400px]:justify-center @max-[400px]:gap-0 @max-[400px]:px-0"
            onPress={() => {
              if (openInMainWindowFromThread({ kind: "project-draft" })) return;
              switchWorkspaceForProject(props.projectId);
              openNewThread(props.projectId);
            }}
          >
            <ProjectAvatar
              project={props.project}
              projectId={props.projectId}
              fallbackName={displayName}
              className="size-4"
            />
            <span className="min-w-0 truncate @max-[400px]:hidden">{displayName}</span>
          </Button>
          <Tooltip.Content placement="bottom">{projectLabel}</Tooltip.Content>
        </Tooltip>
      ) : null}
      {props.isWsl ? <TuxIcon className="h-3 w-auto shrink-0 px-1 text-muted/60" /> : null}
    </div>
  );
}

function ThreadHeaderProjectWithMenu(props: {
  project: Project;
  projectName?: string | undefined;
  isWsl?: boolean | undefined;
}) {
  const remoteServerId = props.project.remoteServerId;
  const isUnreachable = useRemoteServersStore((state) =>
    remoteServerId
      ? isRemoteProjectStatusUnreachable(props.project, state.runtime[remoteServerId]?.status)
      : false,
  );
  const projectMenu = useProjectMenu(props.project, { isUnreachable });

  return (
    <ContextMenu items={projectMenu.items} onAction={projectMenu.onAction}>
      <ProjectBreadcrumbButton
        projectId={props.project.id}
        project={props.project}
        projectName={props.projectName}
        isWsl={props.isWsl}
      />
    </ContextMenu>
  );
}

/**
 * The pane header's leading project breadcrumb (Variant A: `[Avatar] Project / ...`).
 * - Left click starts a draft in this exact project, following its workspace first
 *   (detached thread windows forward the request to the main window).
 * - Right click opens the project's native context menu (open in editor/terminal,
 *   git, scripts, settings) in the main window when a real project row is available.
 */
export function ThreadHeaderProject(props: {
  projectId: string;
  projectName?: string;
  isWsl?: boolean;
  surface?: "main" | "window";
}) {
  const project = useProject(props.projectId);
  if (!props.projectName && !props.isWsl) return null;

  if (props.surface !== "window" && project && !isHomeProject(project)) {
    return (
      <ThreadHeaderProjectWithMenu
        project={project}
        projectName={props.projectName}
        isWsl={props.isWsl}
      />
    );
  }

  return (
    <ProjectBreadcrumbButton
      projectId={props.projectId}
      project={project}
      projectName={props.projectName}
      isWsl={props.isWsl}
    />
  );
}

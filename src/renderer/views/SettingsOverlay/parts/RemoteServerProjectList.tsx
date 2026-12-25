import { Folder } from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import type { Project } from "@/shared/contracts";
import { ContentSurface } from "@/renderer/components/common/ContentSurface";
import { ToggleSwitch } from "@/renderer/components/common/ToggleSwitch";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import {
  isRemoteProjectSynced,
  selectableRemoteProjects,
} from "@/renderer/state/remoteServers/projectSync";

function projectPath(project: Project): string {
  return "path" in project.location ? project.location.path : project.location.uncPath;
}

/**
 * One project offered by a paired server. Syncing is local state — excluding a
 * project only drops it from this client's sidebar, never from the server — so
 * both directions stay available while the server is offline.
 */
function RemoteProjectRow(props: {
  readonly desktopId: string;
  readonly project: Project;
  readonly isSynced: boolean;
}) {
  const { desktopId, project, isSynced } = props;
  const { t } = useLingui();
  const projectName = project.name;
  const setRemoteProjectSynced = useRemoteServersStore((s) => s.setRemoteProjectSynced);

  return (
    <div className="flex items-center gap-3 px-4 py-2.5">
      <Folder className={`size-4 shrink-0 ${isSynced ? "text-muted" : "text-muted/50"}`} />
      <span className="min-w-0 flex-1">
        <span
          className={`block truncate text-sm font-medium ${isSynced ? "text-foreground" : "text-muted"}`}
        >
          {projectName}
        </span>
        <span className="block truncate text-xs text-muted">{projectPath(project)}</span>
      </span>
      <ToggleSwitch
        isSelected={isSynced}
        aria-label={t`Show ${projectName} in sidebar`}
        onChange={(synced) => setRemoteProjectSynced(desktopId, project.id, synced)}
      />
    </div>
  );
}

/**
 * Every project a paired server offers, each with its sync toggle. The server's
 * own Home scope row is left out — it is not a real project and this client has
 * its own.
 */
export function RemoteServerProjectList(props: {
  readonly desktopId: string;
  readonly projects: readonly Project[];
}) {
  const { desktopId, projects } = props;
  const excluded = useRemoteServersStore((s) => s.excludedProjectIds[desktopId]);
  const selectable = selectableRemoteProjects(projects);

  if (selectable.length === 0) {
    return (
      <ContentSurface className="px-4 py-3 text-xs text-muted">
        <Trans>No projects on this server.</Trans>
      </ContentSurface>
    );
  }

  return (
    <ContentSurface variant="group">
      {selectable.map((project) => (
        <RemoteProjectRow
          key={project.id}
          desktopId={desktopId}
          project={project}
          isSynced={isRemoteProjectSynced(project.id, excluded)}
        />
      ))}
    </ContentSurface>
  );
}

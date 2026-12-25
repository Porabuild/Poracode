import { memo } from "react";
import type { Project } from "@/shared/contracts";
import { ProjectAvatar } from "@/renderer/components/common/ProjectIcon";
import { useRepositorySummary } from "@/renderer/components/repositories/RepositorySummary";
import { TuxIcon } from "@/renderer/components/common/TuxIcon";
import {
  ProjectRemoteServerChip,
  type ProjectRemoteServerInfo,
} from "@/renderer/components/common/ProjectRemoteServer";

/**
 * Trailing project label for a cross-project (flat) list row. `stacked` rows
 * (threads, worktree headers) put it on a second line; provider/experiment
 * group headers keep the inline trailing form. Remote mirrors carry the
 * machine name so their rows read as non-local.
 */
function FlatListProjectTagInner(props: {
  project: Project;
  remote: ProjectRemoteServerInfo;
  stacked: boolean;
}) {
  const { project, remote, stacked } = props;
  const names = useRepositorySummary()?.names;
  return (
    <span
      className={`${stacked ? "min-w-0 flex-1" : "ml-auto max-w-[9rem] shrink-0 pl-1"} flex items-center gap-1 text-[10px] leading-4 text-muted/70`}
    >
      {/* Sized to match the 10px tag icons and cap height so a discovered icon
          or monogram stays optically centered with the label. */}
      <ProjectAvatar project={project} size="xs" />
      <span className="truncate">{names || project.name}</span>
      <ProjectRemoteServerChip info={remote} size="xs" />
      {/* Mirrors the grouped header's trailing WSL marker. */}
      {project.location.kind === "wsl" ? (
        <TuxIcon className="h-2.5 w-auto shrink-0 text-muted/60" />
      ) : null}
    </span>
  );
}

export const FlatListProjectTag = memo(
  FlatListProjectTagInner,
  (prev, next) =>
    prev.project === next.project &&
    prev.stacked === next.stacked &&
    prev.remote.isRemote === next.remote.isRemote &&
    prev.remote.serverName === next.remote.serverName &&
    prev.remote.status === next.remote.status,
);

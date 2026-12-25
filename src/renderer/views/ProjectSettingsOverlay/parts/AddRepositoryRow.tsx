import { Button } from "@heroui/react";
import { Trans } from "@lingui/react/macro";
import { Plus } from "lucide-react";
import { isHomeProject } from "@/shared/homeScope";
import { openProjectSettings } from "@/renderer/actions/panelActions";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import { useProjectRepositories } from "@/renderer/hooks/useProjectRepositories";
import { useProject } from "@/renderer/state/useThread";
import { useAddRepository } from "./useAddRepository";

/** Whether the project has repositories to manage besides its own. */
export function useHasRepositoriesSection(projectId: string): boolean {
  const { data } = useProjectRepositories(projectId);
  return data !== undefined && data.layout !== "single";
}

/** The way to a second repository, until the project has its own Repositories page. */
export function AddRepositoryRow(props: { projectId: string }) {
  const project = useProject(props.projectId);
  const { data, error, retry, isUnsupported } = useProjectRepositories(props.projectId);
  const { start, isAdding, picker } = useAddRepository(project, () =>
    openProjectSettings(props.projectId, "repositories"),
  );
  if (!project || isHomeProject(project) || isUnsupported) return null;
  if (data && data.layout !== "single") return null;
  return (
    <div className="flex items-center justify-between gap-4">
      <div className="min-w-0">
        <p className="text-sm font-medium text-foreground">
          <Trans>Repositories</Trans>
        </p>
        {error !== undefined ? (
          <p role="alert" className="text-xs text-warning">
            <Trans>Couldn&apos;t look for repositories in this folder.</Trans>
          </p>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {error !== undefined ? (
          <Button size="sm" variant="ghost" onPress={retry}>
            <Trans>Retry</Trans>
          </Button>
        ) : null}
        <Button size="sm" variant="tertiary" isDisabled={isAdding} onPress={start}>
          {isAdding ? <PixelLoader size="xs" /> : <Plus className="size-3.5" />}
          <Trans>Add repository</Trans>
        </Button>
      </div>
      {picker}
    </div>
  );
}

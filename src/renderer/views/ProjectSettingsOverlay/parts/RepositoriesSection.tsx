import { Button } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import { Plus, RefreshCw } from "lucide-react";
import { ROOT_REPOSITORY_ID } from "@/shared/contracts";
import { friendlyError } from "@/shared/messages";
import { ContentSurface } from "@/renderer/components/common/ContentSurface";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import { useProjectRepositories } from "@/renderer/hooks/useProjectRepositories";
import { useProject } from "@/renderer/state/useThread";
import { SettingsPage } from "@/renderer/views/SettingsOverlay/parts/SettingsForm";
import { PROJECT_SETTINGS_SCROLL_CLASS } from "./ProjectEnvironmentScope";
import { RepositoryRow } from "./RepositoryRow";
import { useAddRepository } from "./useAddRepository";

/** Repositories inside a project folder or added to it, and their settings. */
export function RepositoriesSection(props: { projectId: string }) {
  const { t } = useLingui();
  const project = useProject(props.projectId);
  const { data, error, loading, retry } = useProjectRepositories(props.projectId);
  const { start, isAdding, picker } = useAddRepository(project);
  if (!project) return null;

  const hasRoot = data?.layout === "single" || data?.layout === "superproject";
  const repositories = (data?.repositories ?? []).filter(
    (repository) => hasRoot || repository.id !== ROOT_REPOSITORY_ID,
  );

  return (
    <div className={PROJECT_SETTINGS_SCROLL_CLASS}>
      <SettingsPage
        title={t`Repositories`}
        bodyClassName="flex flex-col gap-2"
        actions={
          <div className="flex items-center gap-1">
            <Button
              isIconOnly
              size="sm"
              variant="ghost"
              aria-label={t`Refresh`}
              isDisabled={loading}
              onPress={retry}
            >
              <RefreshCw className={`size-3.5 text-muted ${loading ? "animate-spin" : ""}`} />
            </Button>
            <Button size="sm" variant="tertiary" isDisabled={isAdding} onPress={start}>
              {isAdding ? <PixelLoader size="xs" /> : <Plus className="size-3.5" />}
              <Trans>Add repository</Trans>
            </Button>
          </div>
        }
      >
        {error !== undefined ? (
          <ContentSurface
            variant="row"
            role="alert"
            className="flex items-center gap-3 px-3 py-2 text-xs"
          >
            <span className="min-w-0 flex-1">
              <span className="block text-foreground">
                <Trans>Couldn&apos;t look for repositories in this folder.</Trans>
              </span>
              <span className="block break-words text-muted">{friendlyError(error)}</span>
            </span>
            <Button size="sm" variant="tertiary" isDisabled={loading} onPress={retry}>
              <Trans>Retry</Trans>
            </Button>
          </ContentSurface>
        ) : null}
        {data === undefined && loading ? (
          <div role="status" aria-label={t`Loading…`} className="flex justify-center py-8">
            <PixelLoader size="md" className="text-muted" />
          </div>
        ) : null}
        {data?.truncated ? (
          <p className="pb-1 text-xs text-muted">
            <Trans>
              This folder is too large to search completely. Add missing repositories yourself.
            </Trans>
          </p>
        ) : null}
        {repositories.map((repository) => (
          <RepositoryRow key={repository.id} projectId={props.projectId} repository={repository} />
        ))}
        {data && !loading && error === undefined && repositories.length === 0 ? (
          <p className="py-6 text-center text-xs text-muted">
            <Trans>No repositories found</Trans>
          </p>
        ) : null}
      </SettingsPage>
      {picker}
    </div>
  );
}

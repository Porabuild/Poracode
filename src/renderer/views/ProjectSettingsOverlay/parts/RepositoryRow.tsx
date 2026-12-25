import { useEffect, useEffectEvent, useId, useState, type ReactNode } from "react";
import { Button, toast } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import { ChevronDown, ChevronRight, FolderGit2 } from "lucide-react";
import {
  ROOT_REPOSITORY_ID,
  type ProjectRepository,
  type ProjectRepositoryPatch,
} from "@/shared/contracts";
import { friendlyError } from "@/shared/messages";
import { parseCopyPatterns } from "@/shared/worktree";
import { ConfirmDialog, Input, Select, TextArea, ToggleSwitch } from "@/renderer/components/common";
import { dedupePickerBranches } from "@/renderer/components/common/BranchSelector/parts/useBranchList";
import { ContentSurface } from "@/renderer/components/common/ContentSurface";
import { useGitStore } from "@/renderer/state/gitStore";
import {
  loadRepositoryBranches,
  useRepositoryBranchErrors,
} from "@/renderer/state/projectRepositories/repositoryBranches";
import {
  removeRepository,
  updateRepository,
} from "@/renderer/state/projectRepositories/projectRepositoriesStore";
import {
  repositoryProject,
  repositoryStatusKey,
} from "@/renderer/state/projectRepositories/repositoryScope";
import { useProject } from "@/renderer/state/useThread";

const DEFAULT_BRANCH_ID = "\u0000repository-default";

/** One repository: what it is, what is wrong with it, and its settings once open. */
export function RepositoryRow(props: { projectId: string; repository: ProjectRepository }) {
  const { projectId, repository } = props;
  const { t } = useLingui();
  const [isOpen, setIsOpen] = useState(false);
  const bodyId = useId();
  const { location } = repository;
  const path = location.kind === "wsl" ? location.linuxPath : location.path;
  const problem =
    repository.state === "missing"
      ? t`Folder not found`
      : repository.state === "not_downloaded"
        ? t`Not downloaded. Run git submodule update in the project folder.`
        : undefined;
  const branch = repository.baseBranch ?? repository.currentBranch;

  return (
    <ContentSurface variant="row" className={repository.hidden ? "opacity-70" : ""}>
      <button
        type="button"
        aria-expanded={isOpen}
        aria-controls={bodyId}
        className="flex min-h-11 w-full cursor-pointer items-center gap-3 px-3 py-2 text-left"
        onClick={() => setIsOpen((open) => !open)}
      >
        <FolderGit2 className="size-4 shrink-0 text-muted" aria-hidden />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium text-foreground">
            {repository.name}
          </span>
          {problem ? (
            <span className="block text-xs text-warning">{problem}</span>
          ) : repository.description ? (
            <span className="block truncate text-xs text-muted">{repository.description}</span>
          ) : null}
        </span>
        {repository.hidden ? (
          <span className="shrink-0 text-xs text-muted">
            <Trans>Hidden</Trans>
          </span>
        ) : null}
        {branch ? (
          <span className="max-w-[35%] shrink-0 truncate font-mono text-xs text-muted">
            {branch}
          </span>
        ) : null}
        {isOpen ? (
          <ChevronDown className="size-3.5 shrink-0 text-muted" aria-hidden />
        ) : (
          <ChevronRight className="size-3.5 shrink-0 text-muted" aria-hidden />
        )}
      </button>
      {isOpen ? (
        <div id={bodyId} className="space-y-4 px-3 pt-1 pb-3">
          <p className="font-mono text-xs break-all text-muted">{path}</p>
          <RepositoryFields projectId={projectId} repository={repository} />
        </div>
      ) : null}
    </ContentSurface>
  );
}

function RepositoryFields(props: { projectId: string; repository: ProjectRepository }) {
  const { projectId, repository } = props;
  const { t } = useLingui();
  const [description, setDescription] = useState(repository.description ?? "");
  const [setupScript, setSetupScript] = useState(repository.setupScript ?? "");
  const savedPatterns = (repository.copyPatterns ?? []).join("\n");
  const [copyPatterns, setCopyPatterns] = useState(savedPatterns);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const { name } = repository;
  // The project's Worktrees section sets up its own repository.
  const isRoot = repository.id === ROOT_REPOSITORY_ID;

  /** `restore` puts the saved value back into a field whose change was refused. */
  async function save(patch: ProjectRepositoryPatch, restore?: () => void): Promise<void> {
    try {
      await updateRepository(projectId, repository.id, patch);
    } catch (error) {
      restore?.();
      toast.danger(friendlyError(error));
    }
  }

  async function remove(): Promise<void> {
    setConfirmRemove(false);
    try {
      await removeRepository(projectId, repository.id);
    } catch (error) {
      toast.danger(friendlyError(error));
    }
  }

  return (
    <>
      <Field label={t`Description`}>
        <Input
          aria-label={t`Description`}
          className="w-full"
          maxLength={2000}
          value={description}
          onChange={(event) => setDescription(event.target.value)}
          onBlur={() => {
            const next = description.trim();
            const saved = repository.description ?? "";
            if (next === saved) return;
            void save({ description: next || null }, () =>
              setDescription((current) => (current === description ? saved : current)),
            );
          }}
        />
      </Field>
      <Field label={t`Base branch`}>
        <BaseBranchSelect
          projectId={projectId}
          repository={repository}
          onChange={(baseBranch) => void save({ baseBranch })}
        />
      </Field>
      {isRoot ? null : (
        <>
          <Field label={t`Setup script`}>
            <TextArea
              aria-label={t`Setup script`}
              className="w-full font-mono text-xs"
              rows={2}
              placeholder="pnpm install"
              value={setupScript}
              onChange={(event) => setSetupScript(event.target.value)}
              onBlur={() => {
                const next = setupScript.trim();
                const saved = repository.setupScript ?? "";
                if (next === saved) return;
                void save({ setupScript: next || null }, () =>
                  setSetupScript((current) => (current === setupScript ? saved : current)),
                );
              }}
            />
          </Field>
          <Field label={t`Copy ignored files`}>
            <TextArea
              aria-label={t`Copy ignored files`}
              className="w-full font-mono text-xs"
              rows={2}
              placeholder={".env\n.env.*"}
              value={copyPatterns}
              onChange={(event) => setCopyPatterns(event.target.value)}
              onBlur={() => {
                const next = parseCopyPatterns(copyPatterns);
                if (next.join("\n") === savedPatterns) return;
                void save({ copyPatterns: next.length > 0 ? next : null }, () =>
                  setCopyPatterns((current) =>
                    current === copyPatterns ? savedPatterns : current,
                  ),
                );
              }}
            />
          </Field>
          <div className="flex items-center justify-between gap-4">
            <span className="text-xs font-medium text-foreground">
              <Trans>Hide from Git</Trans>
            </span>
            <ToggleSwitch
              aria-label={t`Hide ${name}`}
              isSelected={repository.hidden}
              onChange={(hidden) => void save({ hidden })}
            />
          </div>
        </>
      )}
      {repository.source === "added" ? (
        <>
          <Button size="sm" variant="danger-soft" onPress={() => setConfirmRemove(true)}>
            <Trans>Remove from project</Trans>
          </Button>
          <ConfirmDialog
            isOpen={confirmRemove}
            title={t`Remove ${name}?`}
            body={<Trans>The folder stays on disk.</Trans>}
            confirmLabel={t`Remove`}
            onConfirm={() => void remove()}
            onClose={() => setConfirmRemove(false)}
          />
        </>
      ) : null}
    </>
  );
}

function Field(props: { label: string; children: ReactNode }) {
  return (
    <div className="space-y-1.5">
      <p className="text-xs font-medium text-foreground">{props.label}</p>
      {props.children}
    </div>
  );
}

function BaseBranchSelect(props: {
  projectId: string;
  repository: ProjectRepository;
  onChange: (branch: string | null) => void;
}) {
  const { projectId, repository } = props;
  const { t } = useLingui();
  const owner = useProject(projectId);
  const key = repositoryStatusKey(projectId, repository.id);
  const branches = useGitStore((state) => state.branches[key]?.branches);
  const error = useRepositoryBranchErrors((state) => state.errors[key]);
  const locationKey =
    owner && repository.state === "ready" ? JSON.stringify(repository.location) : "";
  const load = useEffectEvent(() => {
    if (owner)
      void loadRepositoryBranches([repositoryProject(owner, repository)], { refresh: true });
  });
  useEffect(() => {
    if (locationKey) load();
  }, [locationKey]);
  const names = dedupePickerBranches(branches ?? []).map((branch) => branch.name);
  // A saved branch that is not listed stays selectable.
  if (repository.baseBranch && !names.includes(repository.baseBranch)) {
    names.unshift(repository.baseBranch);
  }
  return (
    <>
      <Select
        aria-label={t`Base branch`}
        className="w-full"
        options={[
          { id: DEFAULT_BRANCH_ID, label: t`Repository default branch` },
          ...names.map((name) => ({ id: name, label: name })),
        ]}
        value={repository.baseBranch ?? DEFAULT_BRANCH_ID}
        onChange={(value) => props.onChange(value === DEFAULT_BRANCH_ID ? null : value)}
      />
      {error === undefined ? null : <p className="text-xs text-warning">{friendlyError(error)}</p>}
    </>
  );
}

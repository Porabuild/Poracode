import { useState, type ReactNode } from "react";
import { Button, Dropdown, Label } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import { FilePlus, FolderOpen, FolderPlus, GitBranch, Plus } from "lucide-react";
import type { Project } from "@/shared/contracts";
import { cloneFolderNameFromUrl } from "@/shared/createProject";
import { ContentSurface } from "@/renderer/components/common/ContentSurface";
import { InfoTooltip } from "@/renderer/components/common/InfoTooltip";
import { useAsyncOperation } from "@/renderer/hooks/useAsyncOperation";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { COMPACT_INPUT_CLASS, CompactInput } from "./CompactInput";
import { RemoteHostFolderPicker } from "./RemoteHostFolderPicker";
import { RemoteServerProjectList } from "./RemoteServerProjectList";

type AddMode = "folder" | "create" | "clone";

/** Creates one project on the host from a folder, a new folder, or a repository. */
function AddProjectForm({
  desktopId,
  mode,
  isOnline,
  onClose,
}: {
  readonly desktopId: string;
  readonly mode: AddMode;
  readonly isOnline: boolean;
  readonly onClose: () => void;
}) {
  const { t } = useLingui();
  const runProjectCommand = useRemoteServersStore((s) => s.runProjectCommand);
  const { busy, error, run } = useAsyncOperation();
  const [folder, setFolder] = useState("");
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [picking, setPicking] = useState(false);
  const cloneName = cloneFolderNameFromUrl(url);

  const path = folder.trim();
  const ready =
    isOnline &&
    !busy &&
    path.length > 0 &&
    (mode === "folder" || (mode === "create" ? name.trim().length > 0 : cloneName.length > 0));

  const submit = () => {
    if (!ready) return;
    run(async () => {
      await runProjectCommand(
        desktopId,
        mode === "folder"
          ? { kind: "add-existing", path }
          : mode === "create"
            ? { kind: "create", parentPath: path, name: name.trim() }
            : {
                kind: "clone",
                parentPath: path,
                name: cloneName,
                source: { kind: "url", url: url.trim() },
              },
      );
      onClose();
    });
  };

  const cancel = () => {
    if (!busy) onClose();
  };

  return (
    <ContentSurface className="flex flex-col gap-2 p-3">
      <Button
        size="sm"
        variant="ghost"
        fullWidth
        className={`${COMPACT_INPUT_CLASS} min-w-0 justify-start gap-2 text-left font-normal`}
        aria-label={mode === "folder" ? t`Folder path on the server` : t`Parent folder`}
        isDisabled={!isOnline}
        onPress={() => setPicking(true)}
      >
        <FolderOpen className="size-4 shrink-0 text-muted" />
        <span className={`min-w-0 flex-1 truncate ${folder ? "" : "text-field-placeholder"}`}>
          {folder || t`Choose a folder…`}
        </span>
      </Button>
      {mode === "create" ? (
        <CompactInput
          value={name}
          ariaLabel={t`Project name`}
          placeholder={t`Project name`}
          onChange={setName}
          onEnter={submit}
          onEscape={cancel}
        />
      ) : mode === "clone" ? (
        <CompactInput
          value={url}
          ariaLabel={t`Repository URL`}
          placeholder="https://github.com/owner/repo.git"
          inputMode="url"
          onChange={setUrl}
          onEnter={submit}
          onEscape={cancel}
        />
      ) : null}
      <div className="flex items-center gap-2">
        <Button variant="tertiary" size="sm" isDisabled={!ready} isPending={busy} onPress={submit}>
          {mode === "folder" ? (
            <Trans>Add</Trans>
          ) : mode === "create" ? (
            <Trans>Create</Trans>
          ) : (
            <Trans>Clone</Trans>
          )}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          className="text-muted"
          isDisabled={busy}
          onPress={onClose}
        >
          <Trans>Cancel</Trans>
        </Button>
        {error ? (
          <span role="alert" className="min-w-0 text-xs text-danger">
            {error}
          </span>
        ) : null}
      </div>
      {picking ? (
        <RemoteHostFolderPicker
          desktopId={desktopId}
          title={t`Choose a folder`}
          initialPath={folder}
          onClose={() => setPicking(false)}
          onSelect={setFolder}
        />
      ) : null}
    </ContentSurface>
  );
}

/** The host's projects: which ones this client shows, and adding new ones. */
export function RemoteProjectsSection(props: {
  readonly desktopId: string;
  readonly projects: readonly Project[];
  readonly isOnline: boolean;
  readonly canManage: boolean;
}) {
  const { t } = useLingui();
  const [adding, setAdding] = useState<AddMode | null>(null);
  const options: { id: AddMode; label: string; icon: ReactNode }[] = [
    { id: "folder", label: t`Add folder`, icon: <FolderPlus className="size-4" /> },
    { id: "create", label: t`Start from scratch`, icon: <FilePlus className="size-4" /> },
    { id: "clone", label: t`Clone repo`, icon: <GitBranch className="size-4" /> },
  ];

  return (
    <section aria-label={t`Projects`} className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-1">
          <h2 className="text-sm font-semibold text-foreground">
            <Trans>Projects</Trans>
          </h2>
          <InfoTooltip label={t`About remote projects`}>
            <Trans>Choose which projects appear in your sidebar.</Trans>
          </InfoTooltip>
        </div>
        {props.canManage ? (
          <Dropdown>
            <Button variant="ghost" size="sm" isDisabled={!props.isOnline || adding !== null}>
              <Plus className="size-3.5" />
              <Trans>Add project</Trans>
            </Button>
            <Dropdown.Popover placement="bottom end">
              <Dropdown.Menu
                aria-label={t`Add project`}
                onAction={(key) => setAdding(key as AddMode)}
              >
                {options.map((option) => (
                  <Dropdown.Item key={option.id} id={option.id} textValue={option.label}>
                    {option.icon}
                    <Label>{option.label}</Label>
                  </Dropdown.Item>
                ))}
              </Dropdown.Menu>
            </Dropdown.Popover>
          </Dropdown>
        ) : null}
      </div>
      {adding && props.canManage ? (
        <AddProjectForm
          key={adding}
          desktopId={props.desktopId}
          mode={adding}
          isOnline={props.isOnline}
          onClose={() => setAdding(null)}
        />
      ) : null}
      <RemoteServerProjectList desktopId={props.desktopId} projects={props.projects} />
    </section>
  );
}

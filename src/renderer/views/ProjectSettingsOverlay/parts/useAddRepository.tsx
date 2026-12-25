import { useState, type ReactNode } from "react";
import { toast } from "@heroui/react";
import { useLingui } from "@lingui/react/macro";
import type { Project } from "@/shared/contracts";
import { friendlyError } from "@/shared/messages";
import { parseWslUncPath } from "@/shared/wsl";
import { readBridge } from "@/renderer/bridge";
import { addRepository } from "@/renderer/state/projectRepositories/projectRepositoriesStore";
import { projectHostRunsOnThisMachine } from "@/renderer/state/hostLocality";
import { RemoteHostFolderPicker } from "@/renderer/views/SettingsOverlay/parts/RemoteHostFolderPicker";

/** Picks a folder on the project's machine and adds the repository in it. */
export function useAddRepository(
  project: Project | undefined,
  onAdded?: () => void,
): { start: () => void; isAdding: boolean; picker: ReactNode } {
  const { t } = useLingui();
  const [isPicking, setIsPicking] = useState(false);
  const [isAdding, setIsAdding] = useState(false);

  async function add(path: string) {
    if (!project) return;
    setIsAdding(true);
    try {
      await addRepository(project.id, path);
      onAdded?.();
    } catch (error) {
      toast.danger(friendlyError(error));
    }
    setIsAdding(false);
  }

  async function pickOnThisMachine() {
    if (!project) return;
    const { location } = project;
    const picked = await readBridge().pickFolder(
      location.kind === "wsl" ? location.uncPath : location.path,
    );
    if (!picked) return;
    // The dialog names WSL folders the Windows way; the host wants the Linux path.
    await add(location.kind === "wsl" ? (parseWslUncPath(picked)?.linuxPath ?? picked) : picked);
  }

  return {
    isAdding,
    start: () => {
      if (!project) return;
      if (projectHostRunsOnThisMachine(project)) void pickOnThisMachine();
      else setIsPicking(true);
    },
    picker:
      isPicking && project?.remoteServerId ? (
        <RemoteHostFolderPicker
          desktopId={project.remoteServerId}
          title={t`Add repository`}
          initialPath={
            project.location.kind === "wsl" ? project.location.linuxPath : project.location.path
          }
          onClose={() => setIsPicking(false)}
          onSelect={(path) => void add(path)}
        />
      ) : null,
  };
}

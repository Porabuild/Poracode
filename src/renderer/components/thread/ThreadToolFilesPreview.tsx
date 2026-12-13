import { useShallow } from "zustand/shallow";
import { toast } from "@heroui/react";
import { FolderOpen } from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import { getBasename } from "@/shared/pathUtils";
import { getProjectFsPath } from "@/shared/wsl";
import { readBridge } from "@/renderer/bridge";
import { hasClientCapability } from "@/renderer/clientRuntime";
import { showFilesPanel, undockPanelTab } from "@/renderer/actions/panelActions";
import { useFileEditorStore } from "@/renderer/state/fileEditorStore";
import { hostRunsOnThisMachine } from "@/renderer/state/hostLocality";
import { useProject } from "@/renderer/state/useThread";
import { buildFileEditorContext } from "@/renderer/utils/gitHelpers";
import {
  ThreadToolPreviewAction,
  ThreadToolPreviewActions,
  ThreadToolPreviewCard,
  ThreadToolPreviewItems,
  ThreadToolPreviewNote,
  type ThreadToolPreviewRow,
} from "./ThreadToolPreviewCard";
import { useCloseRailCard } from "./ThreadToolRailButton";

const MAX_TAB_ROWS = 4;
const NO_TABS: readonly string[] = [];

export function FilesToolPreview(props: { projectId: string; worktreePath?: string | undefined }) {
  const { projectId, worktreePath } = props;
  const { t } = useLingui();
  const closeCard = useCloseRailCard();
  const project = useProject(projectId);
  const root = worktreePath ?? (project?.location ? getProjectFsPath(project.location) : undefined);
  const editor = useFileEditorStore(
    useShallow((s) => {
      const sameRoot =
        s.rootContext?.projectId === projectId &&
        (s.rootContext.worktreePath ?? undefined) === worktreePath;
      return {
        tabs: sameRoot ? s.tabs : NO_TABS,
        activePath: sameRoot ? s.activePath : null,
      };
    }),
  );
  const rows: ThreadToolPreviewRow[] = root
    ? [{ key: "root", label: t`Root`, value: root, mono: true, copyValue: root }]
    : [];
  const shownTabs = editor.tabs.slice(0, MAX_TAB_ROWS);
  const hidden = editor.tabs.length - shownTabs.length;
  // Same availability as the project tree's reveal, plus native shell
  // capability so browser clients (which cannot invoke OS reveal) omit it.
  const context = project ? buildFileEditorContext(project, worktreePath) : undefined;
  const canReveal =
    context !== undefined && hasClientCapability("nativeShell") && hostRunsOnThisMachine(context);
  return (
    <ThreadToolPreviewCard icon={FolderOpen} title={t`Files`} rows={rows}>
      <ThreadToolPreviewItems
        items={shownTabs.map((path) => ({
          key: path,
          label: <span className="font-mono">{getBasename(path)}</span>,
          ariaLabel: getBasename(path),
          current: path === editor.activePath,
          onPress: () => {
            undockPanelTab("files");
            showFilesPanel(projectId, worktreePath);
            const editorStore = useFileEditorStore.getState();
            editorStore.setActivePath(path);
            if (editorStore.overlayMode !== "fullscreen") editorStore.setOverlayMode("modal");
            closeCard();
          },
        }))}
      />
      {hidden > 0 ? <ThreadToolPreviewNote>{t`+${hidden} more`}</ThreadToolPreviewNote> : null}
      {canReveal && context ? (
        <ThreadToolPreviewActions>
          <ThreadToolPreviewAction
            icon={FolderOpen}
            label={t`Reveal in File Explorer`}
            onPress={() => {
              void readBridge()
                .revealProjectEntry({ projectLocation: context.projectLocation, path: "" })
                .catch((error: unknown) =>
                  toast.danger(error instanceof Error ? error.message : String(error)),
                );
              closeCard();
            }}
          />
        </ThreadToolPreviewActions>
      ) : null}
    </ThreadToolPreviewCard>
  );
}

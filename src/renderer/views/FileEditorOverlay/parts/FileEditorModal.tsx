import { toast } from "@heroui/react";
import { useLingui } from "@lingui/react/macro";
import { Maximize2 } from "lucide-react";
import { isHomeProjectId } from "@/shared/homeScope";
import { Button } from "@/renderer/components/common/Button";
import { Modal } from "@/renderer/components/common/Modal";
import { overlaySidebarColumnClass } from "@/renderer/components/layout/sidebarChrome";
import { useFileEditorStore } from "@/renderer/state/fileEditorStore";
import { FileEditorPane } from "./FileEditorPane/FileEditorPane";
import { ProjectTreeView } from "./ProjectTreeView/ProjectTreeView";

export function FileEditorModal() {
  const { t } = useLingui();
  const rootContext = useFileEditorStore((state) => state.rootContext);
  const overlayMode = useFileEditorStore((state) => state.overlayMode);
  const activePath = useFileEditorStore((state) => state.activePath);
  const buffers = useFileEditorStore((state) => state.buffers);
  const setOverlayMode = useFileEditorStore((state) => state.setOverlayMode);
  const openFile = useFileEditorStore((state) => state.openFile);
  const pinTab = useFileEditorStore((state) => state.pinTab);

  const isOpen = rootContext !== null && overlayMode === "modal";
  const hasDirtyBuffers = Object.values(buffers).some(
    (buffer) => buffer.status === "ready" && buffer.isDirty,
  );
  const canBrowseProject = !isHomeProjectId(rootContext?.projectId);

  function requestClose() {
    if (hasDirtyBuffers && !window.confirm(t`Discard unsaved editor changes?`)) {
      return;
    }
    setOverlayMode(null);
  }

  if (!rootContext) return null;

  return (
    <Modal
      isOpen={isOpen}
      onClose={requestClose}
      size="cover"
      dialogClassName="h-[min(82vh,860px)] w-[min(1180px,94vw)] overflow-hidden"
    >
      <Modal.Header className="flex-row items-center justify-between gap-2 border-b border-[var(--hairline)] pb-3">
        <div className="min-w-0 flex-1">
          <Modal.Heading>{rootContext.rootLabel}</Modal.Heading>
          <p className="truncate text-xs text-muted">
            {activePath ?? t`Select a file from the tree`}
          </p>
        </div>
        <Button
          isIconOnly
          size="sm"
          variant="ghost"
          aria-label={t`Open fullscreen`}
          onPress={() => setOverlayMode("fullscreen")}
        >
          <Maximize2 className="size-4" />
        </Button>
      </Modal.Header>
      <Modal.Body flush className="mt-0 min-h-0">
        <div
          className={`grid h-full min-h-0 ${
            canBrowseProject ? "grid-cols-[320px_minmax(0,1fr)]" : "grid-cols-[minmax(0,1fr)]"
          }`}
        >
          {canBrowseProject ? (
            <div className="min-h-0 border-r border-[var(--hairline)]">
              <div className={overlaySidebarColumnClass}>
                <ProjectTreeView
                  rootContext={rootContext}
                  visible={isOpen}
                  onSelectFile={(path) => {
                    void openFile(path, "modal", true).catch((error) => {
                      console.error("[file-editor] open failed:", error);
                      toast.danger(t`Unable to open the file`);
                    });
                  }}
                  onPinFile={pinTab}
                />
              </div>
            </div>
          ) : null}
          <FileEditorPane showTabs={false} onOpenFullscreen={() => setOverlayMode("fullscreen")} />
        </div>
      </Modal.Body>
    </Modal>
  );
}

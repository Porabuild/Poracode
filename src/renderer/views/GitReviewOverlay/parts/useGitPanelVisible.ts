import { useCompactLayout } from "@/renderer/adaptiveLayout";
import { useIsPanelTabVisible } from "@/renderer/state/panelDockSelectors";
import { usePanelStore } from "@/renderer/state/panelStore";

/** Hidden dock tabs stay mounted; only a visible Git panel reads full details. */
export function useGitPanelVisible(): boolean {
  const isPanelVisible = useIsPanelTabVisible("git");
  const isOverlayOpen = usePanelStore((state) => state.gitOverlayOpen);
  const compactLayout = useCompactLayout();
  const compactChangesVisible = usePanelStore(
    (state) => state.mobileUtilityPage === "workspace" && state.rightPanelTab !== "files",
  );
  return isOverlayOpen || (compactLayout ? compactChangesVisible : isPanelVisible);
}

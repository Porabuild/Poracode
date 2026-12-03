import { PanelLeft, PanelRight } from "lucide-react";
import { Trans } from "@lingui/react/macro";
import { PanelDockDropZone } from "@/renderer/components/layout/PanelDock/PanelDockDropZone";
import { useDragSource, usePanelDockPlacement } from "@/renderer/dnd";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { usePanelVisibility } from "../../../AppShell/parts/usePanelVisibility";

/**
 * Landing pad along the bottom edge of the main area, shown only while a panel
 * tab is being dragged and the bottom row is closed. Without it there is no
 * bottom drop target to aim at until a terminal happens to be open.
 *
 * The two halves are painted as real siblings rather than an overlay so each
 * target is exactly the size of the slot it creates.
 */
export function BottomDockDropStrip() {
  const dragSource = useDragSource();
  const isTerminalBottom = useSharedSettings((s) => s.terminalPosition === "bottom");
  const { rightPanelOpen: bottomRowOpen } = usePanelVisibility();
  const placement = usePanelDockPlacement("bottom-panel");

  if (!isTerminalBottom || bottomRowOpen || dragSource?.type !== "panel-tab") return null;

  function halfClass(side: "left" | "right") {
    const active = placement === side;
    return `flex flex-1 items-center justify-center gap-2 rounded-[10px] border text-xs font-medium backdrop-blur-md transition-all duration-150 ${
      active
        ? "border-accent/60 bg-[color-mix(in_oklab,var(--accent)_12%,var(--sidebar-background)_88%)] text-foreground shadow-sm"
        : "border-[var(--hairline-soft)] bg-[color-mix(in_oklab,var(--sidebar-background)_76%,var(--content-surface-fill)_24%)] text-muted"
    }`;
  }

  return (
    <PanelDockDropZone
      zone="bottom-panel"
      highlight={false}
      className="poracode-right-panel-split-in absolute inset-x-0 bottom-0 z-30 flex h-32 gap-2.5 px-2 pb-2 pt-1"
    >
      <div className={halfClass("left")}>
        <PanelLeft className="size-3.5 shrink-0 opacity-75" />
        <Trans>Dock left</Trans>
      </div>
      <div className={halfClass("right")}>
        <PanelRight className="size-3.5 shrink-0 opacity-75" />
        <Trans>Dock right</Trans>
      </div>
    </PanelDockDropZone>
  );
}

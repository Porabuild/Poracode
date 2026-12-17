import { useRef, type CSSProperties, type ReactNode } from "react";
import { useLingui } from "@lingui/react/macro";
import { Loader2, Play, Plus, X } from "lucide-react";
import type { TerminalSize } from "@/shared/contracts";
import { useKeyboardOffset } from "@/renderer/components/mobileComposer/useKeyboardOffset";
import { useDevTerminalStore, type DevTerminalTab } from "@/renderer/state/devTerminalStore";
import { MobileTerminalAccessory } from "./MobileTerminalAccessory";
import { TerminalSurfaces } from "./TerminalSurfaces";

export function MobileTerminalLayout(props: {
  tabs: DevTerminalTab[];
  projectTabs: DevTerminalTab[];
  selectedTabId: string;
  activeTab: DevTerminalTab | undefined;
  focusRequestId: number;
  markTabActive: (tabId: string) => void;
  updateTabTitle: (tabId: string, title: string) => void;
  fadeStyle: { opacity: number; transition: string };
  emptyState: ReactNode;
  handleCloseTab: (tab: DevTerminalTab) => void;
  handleSelectionChange: (key: string | number) => void;
  onTerminalResize?: (terminalId: string, size: TerminalSize) => void;
}) {
  const { t } = useLingui();
  const keyboardOffset = useKeyboardOffset();
  const runningTabs = useDevTerminalStore((state) => state.runningTabs);
  const tabRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const activeTerminalId = props.activeTab?.mainExited
    ? props.activeTab.splitId
    : props.activeTab?.id;
  const style = {
    ...props.fadeStyle,
    "--m-terminal-keyboard-offset": `${keyboardOffset}px`,
  } as CSSProperties;

  return (
    <div
      className="m-terminal-page"
      data-keyboard-open={keyboardOffset > 0 || undefined}
      style={style}
    >
      <div className="m-terminal-page__surface">
        <TerminalSurfaces
          tabs={props.tabs}
          selectedTabId={props.selectedTabId}
          activeTab={props.activeTab}
          focusRequestId={props.focusRequestId}
          markTabActive={props.markTabActive}
          updateTabTitle={props.updateTabTitle}
          mobile
          allowSplit={false}
          {...(props.onTerminalResize ? { onTerminalResize: props.onTerminalResize } : {})}
        />
        {props.emptyState}
      </div>

      <div className="m-terminal-page__dock">
        {activeTerminalId ? <MobileTerminalAccessory terminalId={activeTerminalId} /> : null}
        <div className="m-terminal-tabbar">
          <div role="tablist" aria-label={t`Terminal tabs`} className="m-terminal-tabs">
            {props.projectTabs.map((tab, index) => {
              const isSelected = tab.id === props.selectedTabId;
              return (
                <div
                  key={tab.id}
                  role="presentation"
                  className="m-terminal-tab"
                  data-selected={isSelected || undefined}
                >
                  <button
                    ref={(el) => {
                      if (el) tabRefs.current.set(tab.id, el);
                      else tabRefs.current.delete(tab.id);
                    }}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    tabIndex={isSelected ? 0 : -1}
                    className="m-terminal-tab__trigger"
                    {...(tab.runActionId
                      ? {
                          "aria-label": runningTabs[tab.id]
                            ? t`${tab.title}, Running`
                            : t`${tab.title}, Idle`,
                        }
                      : {})}
                    onClick={() => props.handleSelectionChange(tab.id)}
                    onKeyDown={(event) => {
                      const count = props.projectTabs.length;
                      if (count === 0) return;
                      let nextIndex: number | null = null;
                      if (event.key === "ArrowRight") nextIndex = (index + 1) % count;
                      else if (event.key === "ArrowLeft") nextIndex = (index - 1 + count) % count;
                      else if (event.key === "Home") nextIndex = 0;
                      else if (event.key === "End") nextIndex = count - 1;
                      if (nextIndex === null) return;
                      event.preventDefault();
                      const nextTab = props.projectTabs[nextIndex];
                      if (!nextTab) return;
                      tabRefs.current.get(nextTab.id)?.focus();
                      props.handleSelectionChange(nextTab.id);
                    }}
                  >
                    <span className="m-terminal-tab__body">
                      <span className="m-terminal-tab__title" title={tab.title}>
                        {tab.title}
                      </span>
                      {tab.runActionId ? (
                        runningTabs[tab.id] ? (
                          <Loader2
                            className="size-3 shrink-0 animate-spin text-accent"
                            aria-hidden
                          />
                        ) : (
                          <Play className="size-3 shrink-0 text-accent" aria-hidden />
                        )
                      ) : null}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="m-terminal-tab__close"
                    aria-label={t`Close`}
                    onClick={() => props.handleCloseTab(tab)}
                  >
                    <X className="size-3.5" />
                  </button>
                </div>
              );
            })}
          </div>
          <button
            type="button"
            className="m-terminal-tab-add"
            aria-label={t`Open terminal`}
            onClick={() => props.handleSelectionChange("__add__")}
          >
            <Plus className="size-4" />
          </button>
        </div>
      </div>
    </div>
  );
}

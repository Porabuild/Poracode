import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@lingui/react";
import { i18n } from "@lingui/core";
import { UnifiedRightPanel } from "./UnifiedRightPanel";
import type { RightPanelTab } from "@/renderer/state/panelStore";

i18n.load("en", {});
i18n.activate("en");

function buildPanelElement(overrides?: {
  activeTab?: RightPanelTab;
  splitTab?: RightPanelTab;
  splitPlacement?: "top" | "bottom";
  onCloseSplit?: () => void;
  followsThread?: boolean;
  onToggleFollowsThread?: () => void;
  showDevicesTab?: boolean;
  devicesThreadId?: string;
  onExpandGitToOverlay?: () => void;
  usageHeaderActions?: React.ReactNode;
  showSubagentTab?: boolean;
  showDocksTab?: boolean;
  docksContent?: React.ReactNode;
  subagentContent?: React.ReactNode;
  subagentTitle?: React.ReactNode;
  onBackSubagent?: () => void;
  onTabChange?: (tab: RightPanelTab) => void;
}) {
  return (
    <I18nProvider i18n={i18n}>
      <UnifiedRightPanel
        activeTab={overrides?.activeTab ?? "git"}
        onTabChange={overrides?.onTabChange ?? vi.fn<(tab: RightPanelTab) => void>()}
        terminalContent={<div>Terminal body</div>}
        gitContent={<div>Git body</div>}
        filesContent={<div>Files body</div>}
        browserContent={<div>Browser body</div>}
        usageContent={<div>Usage body</div>}
        notesContent={<div>Notes body</div>}
        devicesContent={<div>Devices body</div>}
        projectName="Poracode"
        onClose={vi.fn<() => void>()}
        {...(overrides?.splitTab ? { splitTab: overrides.splitTab } : {})}
        {...(overrides?.splitPlacement ? { splitPlacement: overrides.splitPlacement } : {})}
        {...(overrides?.onCloseSplit ? { onCloseSplit: overrides.onCloseSplit } : {})}
        {...(overrides?.followsThread !== undefined
          ? { followsThread: overrides.followsThread }
          : {})}
        {...(overrides?.onToggleFollowsThread
          ? { onToggleFollowsThread: overrides.onToggleFollowsThread }
          : {})}
        {...(overrides?.showDevicesTab !== undefined
          ? { showDevicesTab: overrides.showDevicesTab }
          : {})}
        {...(overrides?.devicesThreadId ? { devicesThreadId: overrides.devicesThreadId } : {})}
        {...(overrides?.onExpandGitToOverlay
          ? { onExpandGitToOverlay: overrides.onExpandGitToOverlay }
          : {})}
        {...(overrides?.usageHeaderActions
          ? { usageHeaderActions: overrides.usageHeaderActions }
          : {})}
        {...(overrides?.showSubagentTab !== undefined
          ? { showSubagentTab: overrides.showSubagentTab }
          : {})}
        {...(overrides?.showDocksTab !== undefined ? { showDocksTab: overrides.showDocksTab } : {})}
        {...(overrides?.docksContent ? { docksContent: overrides.docksContent } : {})}
        {...(overrides?.subagentContent ? { subagentContent: overrides.subagentContent } : {})}
        {...(overrides?.subagentTitle ? { subagentTitle: overrides.subagentTitle } : {})}
        {...(overrides?.onBackSubagent ? { onBackSubagent: overrides.onBackSubagent } : {})}
      />
    </I18nProvider>
  );
}

function renderRightPanel(overrides?: Parameters<typeof buildPanelElement>[0]) {
  return render(buildPanelElement(overrides));
}

describe("UnifiedRightPanel", () => {
  it("renders a separate top navigation bar above a single floating inset sheet", () => {
    const { container } = renderRightPanel({ activeTab: "git" });
    const sheets = container.querySelectorAll(".poracode-right-panel-sheet");
    expect(sheets).toHaveLength(1);

    const navBar = container.querySelector(".poracode-overlay-header");
    expect(navBar).not.toBeNull();
    expect(navBar?.closest(".poracode-right-panel-sheet")).toBeNull();
    expect(navBar?.className).not.toContain("border-b");
    expect(sheets[0]?.textContent).toContain("Poracode");
    expect(screen.getByText("Git body")).toBeTruthy();
    expect(container.querySelector(".poracode-right-split-divider")).toBeNull();

    // Keep poracode-overlay-header__controls on the pill containers rather than
    // individual buttons so macOS Electron's translateY(2px) rule never shifts
    // icons downward inside their bordered pill.
    const pillControls = navBar?.querySelectorAll(".poracode-overlay-header__controls") ?? [];
    expect(pillControls.length).toBeGreaterThanOrEqual(2);
    for (const pill of pillControls) {
      expect(pill.tagName).toBe("DIV");
      expect(pill.querySelectorAll(".poracode-overlay-header__controls")).toHaveLength(0);
    }
  });

  it("tracks active tab indicator, inert inactive layers, and tab/split entrance classes on transition", () => {
    const onExpandGit = vi.fn<() => void>();
    const usageActions = <button type="button">Usage action</button>;
    const { container, rerender } = renderRightPanel({
      activeTab: "git",
      onExpandGitToOverlay: onExpandGit,
      usageHeaderActions: usageActions,
    });

    const indicator = container.querySelector<HTMLElement>("[data-active-tab-indicator]");
    expect(indicator).not.toBeNull();
    expect(indicator?.className).toContain("poracode-right-panel-tab-indicator");
    expect(indicator?.className).toContain("rounded-3xl");

    const activeButtons = container.querySelectorAll('[data-tab-active="true"]');
    expect(activeButtons).toHaveLength(1);
    expect(activeButtons[0]?.getAttribute("title")).toBe("Git");

    // No entrance classes on initial mount.
    expect(container.querySelector(".poracode-right-panel-header-in")).toBeNull();
    expect(container.querySelector(".poracode-right-panel-split-in")).toBeNull();

    // Only the active tab layer is interactive / unhidden.
    const layers = container.querySelectorAll<HTMLElement>(".poracode-right-panel-tab-layer");
    const gitLayer = [...layers].find((el) => el.textContent?.includes("Git body"));
    const notesLayer = [...layers].find((el) => el.textContent?.includes("Notes body"));
    expect(gitLayer?.getAttribute("aria-hidden")).toBe("false");
    expect(gitLayer?.hasAttribute("inert")).toBe(false);
    expect(notesLayer?.getAttribute("aria-hidden")).toBe("true");
    expect(notesLayer?.hasAttribute("inert")).toBe(true);

    // Switching tabs activates header accessory entrance and updates active tab state.
    rerender(
      buildPanelElement({
        activeTab: "usage",
        onExpandGitToOverlay: onExpandGit,
        usageHeaderActions: usageActions,
      }),
    );

    const switchedHeaderIn = container.querySelector(".poracode-right-panel-header-in");
    expect(switchedHeaderIn).not.toBeNull();
    expect(switchedHeaderIn?.textContent).toContain("Usage action");
    const updatedActive = container.querySelectorAll('[data-tab-active="true"]');
    expect(updatedActive).toHaveLength(1);
    expect(updatedActive[0]?.getAttribute("title")).toBe("Usage");

    // Opening a split sheet after mount animates the new split sheet in.
    rerender(
      buildPanelElement({
        activeTab: "usage",
        splitTab: "notes",
        onExpandGitToOverlay: onExpandGit,
        usageHeaderActions: usageActions,
      }),
    );
    const splitInSheet = container.querySelector(".poracode-right-panel-split-in");
    expect(splitInSheet).not.toBeNull();
    expect(splitInSheet?.textContent).toContain("Notes body");
  });

  it("renders a slim top bar and two stacked floating sheets separated by a drag divider when split", () => {
    const { container } = renderRightPanel({
      activeTab: "git",
      splitTab: "notes",
      splitPlacement: "bottom",
      onCloseSplit: vi.fn<() => void>(),
    });

    const sheets = container.querySelectorAll(".poracode-right-panel-sheet");
    expect(sheets).toHaveLength(2);
    expect(sheets[0]?.textContent).toContain("Git body");
    expect(sheets[1]?.textContent).toContain("Notes body");
    // Initial mount with an existing split does not trigger entrance animation.
    expect(container.querySelector(".poracode-right-panel-split-in")).toBeNull();

    // Shared header floats above both sheets rather than inside either sheet.
    const topHeader = container.querySelector(".poracode-overlay-header");
    expect(topHeader).not.toBeNull();
    expect(topHeader?.closest(".poracode-right-panel-sheet")).toBeNull();

    const divider = screen.getByRole("separator", { name: "Resize split" });
    expect(divider.className).toContain("poracode-right-split-divider");
    expect(divider.dataset.dragging).toBeUndefined();
    fireEvent.pointerDown(divider, { clientY: 200 });
    expect(divider.dataset.dragging).toBe("true");
    fireEvent.pointerUp(window);
    expect(divider.dataset.dragging).toBeUndefined();
  });

  it("places the split sheet above the primary sheet when splitPlacement is top", () => {
    const { container } = renderRightPanel({
      activeTab: "git",
      splitTab: "notes",
      splitPlacement: "top",
    });

    const sheets = container.querySelectorAll(".poracode-right-panel-sheet");
    expect(sheets).toHaveLength(2);
    expect(sheets[0]?.textContent).toContain("Notes body");
    expect(sheets[1]?.textContent).toContain("Git body");
  });

  it("keeps the More trigger reachable on narrow devices panels and preserves lit state when lock overflows", () => {
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains("poracode-overlay-header")) {
          return { width: 304 } as DOMRect;
        }
        if (this.className.includes("max-w-[55%]")) {
          return { width: 150 } as DOMRect;
        }
        if (this.className.includes("empty:hidden")) {
          return { width: 74 } as DOMRect;
        }
        return { width: 0 } as DOMRect;
      });

    try {
      renderRightPanel({
        activeTab: "devices",
        showDevicesTab: true,
        devicesThreadId: "thread-1",
        followsThread: true,
        onToggleFollowsThread: vi.fn<() => void>(),
      });

      const moreTrigger = screen.getByRole("button", { name: "More" });
      expect(moreTrigger).toBeTruthy();
      expect(moreTrigger.className).toContain("bg-[var(--row-active)]");
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("merges the subagent page into the Thread Info slot instead of adding a tab", () => {
    const onTabChange = vi.fn<(tab: RightPanelTab) => void>();
    const { container } = renderRightPanel({
      activeTab: "docks",
      showDocksTab: true,
      docksContent: <div>Docks body</div>,
      showSubagentTab: true,
      subagentContent: <div>Subagent body</div>,
      subagentTitle: <span>Agent: Audit</span>,
      onBackSubagent: vi.fn<() => void>(),
      onTabChange,
    });

    const stripButtons = container.querySelectorAll(
      '.poracode-overlay-header button[title], .poracode-overlay-header [role="button"][title]',
    );
    // sideChat is hidden (no content), so the strip is docks + the fixed tabs.
    const titles = [...stripButtons].map((el) => el.getAttribute("title"));
    expect(titles).not.toContain("Subagent");
    expect(titles.filter((title) => title === "Docks")).toHaveLength(1);

    // A lingering subagent context never re-enters the page from the strip:
    // the merged slot always requests plain Thread Info.
    const docksButton = screen.getByTitle("Docks");
    expect(docksButton.querySelector("svg")).not.toBeNull();
    fireEvent.click(docksButton);
    expect(onTabChange).toHaveBeenCalledWith("docks");
    expect(onTabChange).not.toHaveBeenCalledWith("subagent");
  });

  it("keeps the subagent view on the same slot and routes the slot press through the back action", () => {
    const onTabChange = vi.fn<(tab: RightPanelTab) => void>();
    const onBackSubagent = vi.fn<() => void>();
    const { container } = renderRightPanel({
      activeTab: "subagent",
      showDocksTab: true,
      docksContent: <div>Docks body</div>,
      showSubagentTab: true,
      subagentContent: <div>Subagent body</div>,
      subagentTitle: <span>Agent: Audit</span>,
      onBackSubagent,
      onTabChange,
    });

    const activeButtons = container.querySelectorAll('[data-tab-active="true"]');
    expect(activeButtons).toHaveLength(1);
    expect(activeButtons[0]?.getAttribute("title")).toBe("Subagent");

    // The merged slot is a second exit: it runs the same clear-and-return
    // action as the header arrow, never a bare tab switch that would leave
    // stale subagent context behind.
    fireEvent.click(screen.getByTitle("Subagent"));
    expect(onBackSubagent).toHaveBeenCalledTimes(1);
    expect(onTabChange).not.toHaveBeenCalled();

    // The arrow is the single exit: no separate close button remains.
    const back = screen.getByRole("button", { name: "Back to Thread Info" });
    expect(back.className).toContain("size-[22px]");
    expect(back.className).toContain("rounded-3xl");
    expect(screen.queryByTitle("Close subagent")).toBeNull();
  });
});

import { act, fireEvent, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { dynamicActivate } from "@/renderer/i18n/i18n";
import {
  type DevTerminalTab,
  type TerminalTab,
  resetDevTerminalStore,
  useDevTerminalStore,
} from "@/renderer/state/devTerminalStore";
import { BottomTerminalLayout } from "./BottomTerminalLayout";
import { RightTerminalLayout } from "./RightTerminalLayout";

vi.mock("./TerminalSurfaces", () => ({
  TerminalSurfaces: () => <div data-testid="terminal-surfaces" />,
}));

const actionTab = {
  id: "shell:action",
  projectId: "project-1",
  runActionId: "dev",
  title: "Dev",
  createdAt: "2026-08-08T00:00:00.000Z",
};

function renderLayout(options: { showActionTab?: boolean; tab?: DevTerminalTab } = {}) {
  const shownTab = options.tab ?? (options.showActionTab ? actionTab : undefined);
  const projectTabs = shownTab ? [shownTab] : [];
  return render(
    <BottomTerminalLayout
      tabs={projectTabs}
      projectTabs={projectTabs}
      activeScopeLabel="Poracode / feature"
      selectedTabId={shownTab?.id ?? "__add__"}
      activeTab={shownTab}
      focusRequestId={0}
      markTabActive={vi.fn<() => void>()}
      updateTabTitle={vi.fn<() => void>()}
      fadeStyle={{ opacity: 1, transition: "none" }}
      emptyState={null}
      handleCloseTab={vi.fn<() => void>()}
      handleCloseSplit={vi.fn<() => void>()}
      handleSelectionChange={vi.fn<() => void>()}
      handleSplitTab={vi.fn<() => void>()}
    />,
  );
}

describe("BottomTerminalLayout", () => {
  beforeEach(() => {
    localStorage.clear();
    resetDevTerminalStore();
  });

  it("shows the project and worktree scope in the header", () => {
    renderLayout();

    expect(screen.getByText("Poracode / feature")).toBeInTheDocument();
  });

  it.each(["bottom", "right"] as const)(
    "renders project-independent tabs with the same %s layout controls",
    async (position) => {
      const tab: TerminalTab = {
        id: "shell:global",
        title: "Home",
        createdAt: "2026-10-17T00:00:00.000Z",
      };
      const handleSplitTab = vi.fn<(tab: TerminalTab) => void>();
      const handleCloseTab = vi.fn<(tab: TerminalTab) => void>();
      const handleSelectionChange = vi.fn<(key: string | number) => void>();
      const props = {
        tabs: [tab],
        projectTabs: [tab],
        activeScopeLabel: "Global terminal",
        selectedTabId: tab.id,
        activeTab: tab,
        focusRequestId: 1,
        markTabActive: vi.fn<() => void>(),
        updateTabTitle: vi.fn<() => void>(),
        fadeStyle: { opacity: 1, transition: "none" },
        emptyState: null,
        handleCloseTab,
        handleSelectionChange,
      };
      render(
        position === "bottom" ? (
          <BottomTerminalLayout
            {...props}
            handleCloseSplit={vi.fn<() => void>()}
            handleSplitTab={handleSplitTab}
          />
        ) : (
          <RightTerminalLayout {...props} hideHeader={false} />
        ),
      );

      expect(screen.getByText("Global terminal")).toBeInTheDocument();
      expect(screen.getByRole("tab", { name: "Home" })).toBeInTheDocument();
      if (position === "bottom") {
        fireEvent.contextMenu(screen.getByRole("tab", { name: "Home" }));
        fireEvent.click(await screen.findByRole("menuitem", { name: "Split Terminal" }));
      }
      expect(handleSplitTab.mock.calls).toEqual(position === "bottom" ? [[tab]] : []);
      expect(screen.queryByRole("menu")).toBeNull();
      fireEvent.click(screen.getAllByRole("tab").at(-1)!);
      expect(handleSelectionChange).toHaveBeenCalledWith("__add__");
      fireEvent.click(screen.getByRole("button", { name: "Close tab" }));
      expect(handleCloseTab).toHaveBeenCalledWith(tab);
    },
  );

  it("collapses the panel from an opaque button and raises the tab list", () => {
    useDevTerminalStore.setState({ isOpen: true });
    renderLayout();

    expect(screen.queryByRole("button", { name: "Close terminal" })).toBeNull();
    const collapse = screen.getByRole("button", { name: "Collapse terminal" });
    // It floats over terminal output, so its fill must be opaque.
    expect(collapse).toHaveClass("bg-[var(--content-surface-fill)]");
    expect(collapse).not.toHaveClass("hover:bg-[var(--row-hover)]");
    expect(screen.getByRole("tablist", { name: "Terminal tabs" }).parentElement).toHaveClass(
      "content-surface",
    );

    fireEvent.click(collapse);
    expect(useDevTerminalStore.getState().isOpen).toBe(false);
  });

  it("resizes and persists the terminal sidebar with the keyboard", () => {
    renderLayout();
    const separator = screen.getByRole("separator", { name: "Resize sidebar" });
    const sidebar = separator.previousElementSibling;
    expect(sidebar).toHaveStyle({ width: "140px" });

    fireEvent.keyDown(separator, { key: "ArrowRight" });

    expect(sidebar).toHaveStyle({ width: "164px" });
    expect(localStorage.getItem("poracode-bottom-terminal-sidebar-width")).toBe("164");
  });

  it("resizes and persists the terminal sidebar by dragging", () => {
    renderLayout();
    const separator = screen.getByRole("separator", { name: "Resize sidebar" });
    const sidebar = separator.previousElementSibling;

    fireEvent.pointerDown(separator, { clientX: 100 });
    fireEvent.pointerMove(window, { clientX: 170 });
    fireEvent.pointerUp(window);

    expect(sidebar).toHaveStyle({ width: "210px" });
    expect(localStorage.getItem("poracode-bottom-terminal-sidebar-width")).toBe("210");
  });

  it("shows one row named after the split once the main shell exited", async () => {
    renderLayout({
      tab: {
        id: "shell:main",
        projectId: "project-1",
        title: "main",
        createdAt: "2026-08-08T00:00:00.000Z",
        splitId: "shell:split",
        splitTitle: "split",
        mainExited: true,
      },
    });

    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["split", "New"]);
    fireEvent.contextMenu(screen.getAllByRole("tab")[0]!);
    expect(await screen.findByRole("menuitem", { name: "Close tab" })).toBeVisible();
    expect(screen.queryByRole("menuitem", { name: "Split Terminal" })).toBeNull();
  });

  it("announces whether an action-owned tab is idle or running", () => {
    renderLayout({ showActionTab: true });

    expect(screen.getByRole("tab", { name: "Dev, Idle" })).toBeInTheDocument();

    act(() => useDevTerminalStore.getState().markShellRunning(actionTab.id));

    expect(screen.getByRole("tab", { name: "Dev, Running" })).toBeInTheDocument();
  });

  it("localizes the complete accessible action-tab status", async () => {
    await act(() => dynamicActivate("de"));
    const view = renderLayout({ showActionTab: true });

    expect(screen.getByRole("tab", { name: "Dev, Leerlauf" })).toBeInTheDocument();

    view.unmount();
    await act(() => dynamicActivate("en"));
  });
});

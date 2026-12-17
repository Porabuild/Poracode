import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen } from "@testing-library/react";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { resetDevTerminalStore, type DevTerminalTab } from "@/renderer/state/devTerminalStore";
import { MobileTerminalLayout } from "./MobileTerminalLayout";

vi.mock("./TerminalSurfaces", () => ({ TerminalSurfaces: () => null }));
vi.mock("./MobileTerminalAccessory", () => ({
  MobileTerminalAccessory: ({ terminalId }: { terminalId: string }) => (
    <output data-testid="accessory-target">{terminalId}</output>
  ),
}));

const mainTab: DevTerminalTab = {
  id: "shell:main",
  projectId: "project-1",
  title: "main",
  createdAt: "2026-08-08T00:00:00.000Z",
  splitId: "shell:split",
  splitTitle: "split",
};

function renderLayout(
  activeTab: DevTerminalTab,
  overrides?: {
    projectTabs?: DevTerminalTab[];
    handleSelectionChange?: (key: string | number) => void;
    handleCloseTab?: (tab: DevTerminalTab) => void;
  },
) {
  return render(
    <MobileTerminalLayout
      tabs={overrides?.projectTabs ?? [activeTab]}
      projectTabs={overrides?.projectTabs ?? [activeTab]}
      selectedTabId={activeTab.id}
      activeTab={activeTab}
      focusRequestId={0}
      markTabActive={vi.fn<() => void>()}
      updateTabTitle={vi.fn<() => void>()}
      fadeStyle={{ opacity: 1, transition: "none" }}
      emptyState={null}
      handleCloseTab={overrides?.handleCloseTab ?? vi.fn<() => void>()}
      handleSelectionChange={overrides?.handleSelectionChange ?? vi.fn<() => void>()}
    />,
  );
}

describe("MobileTerminalLayout shell exit", () => {
  beforeEach(() => resetDevTerminalStore());

  it("routes accessory keys to the surviving split after the main shell exits", () => {
    const view = renderLayout(mainTab);
    expect(screen.getByTestId("accessory-target")).toHaveTextContent("shell:main");
    view.unmount();
    renderLayout({ ...mainTab, mainExited: true });
    expect(screen.getByTestId("accessory-target")).toHaveTextContent("shell:split");
  });

  it("does not expose accessory input for an exited shell without a survivor", () => {
    const { splitId: _splitId, splitTitle: _splitTitle, ...tab } = mainTab;
    renderLayout({ ...tab, mainExited: true });
    expect(screen.queryByTestId("accessory-target")).not.toBeInTheDocument();
  });

  it("renders selectable pill tabs outside HeroUI tablines alongside a pinned Open terminal button", () => {
    const secondTab: DevTerminalTab = {
      id: "shell:two",
      projectId: "project-1",
      title: "two",
      createdAt: "2026-08-08T00:01:00.000Z",
    };
    const handleSelectionChange = vi.fn<(key: string | number) => void>();
    const handleCloseTab = vi.fn<(tab: DevTerminalTab) => void>();
    renderLayout(mainTab, {
      projectTabs: [mainTab, secondTab],
      handleSelectionChange,
      handleCloseTab,
    });

    const tabs = screen.getAllByRole("tab");
    expect(tabs).toHaveLength(2);
    expect(tabs[0]).toHaveAttribute("aria-selected", "true");
    expect(tabs[1]).toHaveAttribute("aria-selected", "false");

    // Close buttons are siblings of the tab triggers, never nested inside them.
    for (const tabButton of tabs) {
      expect(tabButton.querySelector("button")).toBeNull();
    }

    fireEvent.click(tabs[1]!);
    expect(handleSelectionChange).toHaveBeenCalledWith("shell:two");

    fireEvent.click(screen.getByRole("button", { name: "Open terminal" }));
    expect(handleSelectionChange).toHaveBeenCalledWith("__add__");

    fireEvent.click(screen.getAllByRole("button", { name: "Close" })[1]!);
    expect(handleCloseTab).toHaveBeenCalledWith(secondTab);
  });

  it("supports roving ArrowRight, ArrowLeft, End, and Home keyboard navigation on tabs", () => {
    const secondTab: DevTerminalTab = {
      id: "shell:two",
      projectId: "project-1",
      title: "two",
      createdAt: "2026-08-08T00:01:00.000Z",
    };
    const thirdTab: DevTerminalTab = {
      id: "shell:three",
      projectId: "project-1",
      title: "three",
      createdAt: "2026-08-08T00:02:00.000Z",
    };
    const handleSelectionChange = vi.fn<(key: string | number) => void>();
    renderLayout(mainTab, {
      projectTabs: [mainTab, secondTab, thirdTab],
      handleSelectionChange,
    });

    const tabs = screen.getAllByRole("tab");
    tabs[0]!.focus();

    fireEvent.keyDown(tabs[0]!, { key: "ArrowRight" });
    expect(handleSelectionChange).toHaveBeenLastCalledWith("shell:two");
    expect(tabs[1]).toHaveFocus();

    fireEvent.keyDown(tabs[1]!, { key: "End" });
    expect(handleSelectionChange).toHaveBeenLastCalledWith("shell:three");
    expect(tabs[2]).toHaveFocus();

    fireEvent.keyDown(tabs[2]!, { key: "ArrowLeft" });
    expect(handleSelectionChange).toHaveBeenLastCalledWith("shell:two");
    expect(tabs[1]).toHaveFocus();

    fireEvent.keyDown(tabs[1]!, { key: "Home" });
    expect(handleSelectionChange).toHaveBeenLastCalledWith("shell:main");
    expect(tabs[0]).toHaveFocus();
  });
});

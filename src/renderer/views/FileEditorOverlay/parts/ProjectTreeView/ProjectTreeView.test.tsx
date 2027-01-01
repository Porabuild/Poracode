import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MobilePageBottomBar } from "@/renderer/components/layout/MobilePageBottomActions";
import {
  consumeTopMobileBackHandler,
  resetMobileBackHandlersForTest,
} from "@/renderer/components/common/mobileSheetStack";
import { useFileEditorStore } from "@/renderer/state/fileEditorStore";
import { useProjectTreeStore } from "@/renderer/state/projectTreeStore";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { TreeEntryRow } from "./parts/TreeEntryRow";
import { ProjectTreeView } from "./ProjectTreeView";

const tree = vi.hoisted(() => ({
  searchQuery: "",
  setSearchQuery: vi.fn<() => void>(),
  searchResults: [],
  searchLoading: false,
  draft: null,
  setDraft: vi.fn<() => void>(),
  toggleDirectory: vi.fn<() => void>(),
  handleSelectFile: vi.fn<() => void>(),
  handleCreateEntry: vi.fn<() => void>(),
  handleRenameEntry: vi.fn<() => void>(),
  handleMovePath: vi.fn<() => void>(),
  handleEntryAction: vi.fn<() => void>(),
  handleRootAction: vi.fn<() => void>(),
  openSearchResult: vi.fn<() => void>(),
}));

vi.mock("./parts/useProjectTree", () => ({
  useProjectTree: () => tree,
}));

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: () => ({
    getVirtualItems: () => [],
    getTotalSize: () => 0,
  }),
}));

vi.mock("@/renderer/hooks/useScrollFade", () => ({
  useScrollFade: () => ({
    setScrollContainer: vi.fn<() => void>(),
    scrollRef: { current: null },
    scrollFadeStyle: {},
  }),
}));

vi.mock("@/renderer/components/common", () => ({
  ContextMenu: (props: { children: ReactNode }) => props.children,
  PixelLoader: () => null,
}));

const rootContext = {
  projectId: "project-1",
  projectName: "Poracode",
  projectLocation: { kind: "posix" as const, path: "/repo" },
  rootLabel: "Poracode",
};

const originalVisualViewport = Object.getOwnPropertyDescriptor(window, "visualViewport");
const originalInnerHeight = Object.getOwnPropertyDescriptor(window, "innerHeight");

function installVisualViewport() {
  const resizeListeners = new Set<EventListener>();
  const viewport = {
    height: 900,
    offsetTop: 0,
    pageTop: 0,
    width: 440,
    scale: 1,
    addEventListener: (type: string, listener: EventListener) => {
      if (type === "resize") resizeListeners.add(listener);
    },
    removeEventListener: (type: string, listener: EventListener) => {
      if (type === "resize") resizeListeners.delete(listener);
    },
    dispatchResize: () => {
      const event = new Event("resize");
      for (const listener of resizeListeners) listener(event);
    },
  };
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 900 });
  Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport });
  return viewport;
}

function treeRowProps() {
  return {
    canReveal: false,
    depth: 0,
    draft: null,
    setDraft: vi.fn<() => void>(),
    onSelectFile: vi.fn<(path: string) => void>(),
    onToggleDirectory: vi.fn<(path: string) => void>(),
    onEntryAction: vi.fn<() => void>(),
    onMovePath: vi.fn<() => Promise<void>>(async () => {}),
    onHandleRename: vi.fn<() => Promise<void>>(async () => {}),
    onHandleCreate: vi.fn<() => Promise<void>>(async () => {}),
  };
}

function renderCompactTree() {
  render(
    <>
      <MobilePageBottomBar>
        <span>Tabs</span>
      </MobilePageBottomBar>
      <ProjectTreeView
        rootContext={rootContext}
        onSelectFile={() => {}}
        compact
        compactActionsVisible
      />
    </>,
  );
}

describe("ProjectTreeView compact search", () => {
  beforeEach(() => {
    resetMobileBackHandlersForTest();
    tree.searchQuery = "";
    tree.setSearchQuery.mockReset();
    tree.handleRootAction.mockReset();
    useProjectTreeStore.getState().resetForRoot("project-1:");
  });

  afterEach(() => {
    if (originalVisualViewport) {
      Object.defineProperty(window, "visualViewport", originalVisualViewport);
    } else {
      Reflect.deleteProperty(window, "visualViewport");
    }
    if (originalInnerHeight) Object.defineProperty(window, "innerHeight", originalInnerHeight);
  });

  it("closes and clears search when the input blurs", async () => {
    renderCompactTree();
    fireEvent.click(screen.getByRole("button", { name: "Search files" }));

    const input = screen.getByPlaceholderText("Search files");
    fireEvent.blur(input);

    await waitFor(() => expect(screen.queryByPlaceholderText("Search files")).toBeNull());
    expect(tree.setSearchQuery).toHaveBeenCalledWith("");
  });

  it("closes and clears search when iOS hides the keyboard without blurring", async () => {
    const viewport = installVisualViewport();
    renderCompactTree();
    fireEvent.click(screen.getByRole("button", { name: "Search files" }));

    act(() => {
      viewport.height = 500;
      viewport.dispatchResize();
    });
    act(() => {
      viewport.height = 900;
      viewport.dispatchResize();
    });

    await waitFor(() => expect(screen.queryByPlaceholderText("Search files")).toBeNull());
    expect(tree.setSearchQuery).toHaveBeenCalledWith("");
  });

  it("puts file creation in the bottom-right add menu", async () => {
    renderCompactTree();

    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "New File" }));

    expect(tree.handleRootAction).toHaveBeenCalledWith("new-file");
    expect(screen.queryByRole("button", { name: "Collapse all folders" })).toBeNull();
  });

  it("keeps non-empty search open on blur and closes it on mobile back", async () => {
    tree.searchQuery = "README";
    renderCompactTree();
    fireEvent.click(screen.getByRole("button", { name: "Search files" }));

    const input = screen.getByPlaceholderText("Search files");
    fireEvent.blur(input);

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByPlaceholderText("Search files")).toBeInTheDocument();
    expect(tree.setSearchQuery).not.toHaveBeenCalledWith("");

    act(() => {
      consumeTopMobileBackHandler();
    });
    expect(screen.queryByPlaceholderText("Search files")).toBeNull();
    expect(tree.setSearchQuery).toHaveBeenCalledWith("");
  });

  it("uses only the foreground utility for selected and open files", () => {
    const path = "note.txt";
    const original = useFileEditorStore.getState();
    try {
      useFileEditorStore.setState({ tabs: [path], activePath: path });
      render(<TreeEntryRow {...treeRowProps()} entry={{ path, name: path, type: "file" }} />);
      const row = screen.getByRole("button", { name: path });
      expect(row).toHaveClass("text-foreground", "bg-[var(--row-active)]");
      expect(row).not.toHaveClass("text-muted");
      act(() => useFileEditorStore.setState({ activePath: null }));
      expect(row).toHaveClass("text-foreground", "bg-[var(--row-hover)]");
      expect(row).not.toHaveClass("text-muted");
      act(() => useFileEditorStore.setState({ tabs: [] }));
      expect(row).toHaveClass("text-muted", "hover:text-foreground");
    } finally {
      act(() => useFileEditorStore.setState(original));
    }
  });

  it("omits folder chevrons on compact rows while preserving desktop chevrons", () => {
    const dirEntry = {
      name: "src",
      path: "src",
      type: "directory" as const,
      hasChildren: true,
    };
    const commonProps = { ...treeRowProps(), entry: dirEntry };

    const { rerender, container } = render(<TreeEntryRow {...commonProps} compact />);
    expect(container.querySelector(".lucide-chevron-right")).toBeNull();
    expect(screen.getByRole("button", { name: "src" })).toHaveAttribute("draggable", "false");

    rerender(<TreeEntryRow {...commonProps} />);
    expect(container.querySelector(".lucide-chevron-right")).not.toBeNull();
    expect(screen.getByRole("button", { name: "src" })).toHaveAttribute("draggable", "true");
  });
});

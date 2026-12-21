// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Profiler, type ProfilerOnRenderCallback } from "react";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { useFileEditorStore } from "@/renderer/state/fileEditorStore";

const dndState = vi.hoisted(() => ({ draggingPath: null as string | null }));

vi.mock("@/renderer/bridge", () => ({
  readBridge: () => ({ platform: "linux" }),
  isRemoteSession: () => false,
  isMac: () => false,
  isWindows: () => false,
}));

vi.mock("@/renderer/dnd", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/renderer/dnd")>();
  return {
    ...actual,
    useIsDraggingEditorTab: (path: string) => dndState.draggingPath === path,
    useIsAnyEditorTabDragging: () => dndState.draggingPath !== null,
  };
});

vi.mock("./parts/localMonacoEditor", () => ({
  default: () => <div data-testid="monaco-editor" />,
}));

import { FileEditorPane } from "./FileEditorPane";

function makeBuffer(path: string, isDirty = false) {
  return {
    path,
    status: "ready" as const,
    modifiedAtMs: 1,
    content: isDirty ? "edited" : "saved",
    savedContent: "saved",
    lineEnding: "lf" as const,
    hasBom: false,
    isDirty,
    isLoading: false,
  };
}

describe("FileEditorPane Variant 1 tabs", () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn<() => void>();
    dndState.draggingPath = null;
    useFileEditorStore.setState({
      rootContext: {
        projectId: "project-1",
        projectName: "Poracode",
        projectLocation: { kind: "posix", path: "/repo" },
        rootLabel: "Poracode",
      },
      overlayMode: "fullscreen",
      tabs: [
        "src/common/index.ts",
        "src/contracts/index.ts",
        "src/app/SortableTab.tsx",
        "README.md",
      ],
      activePath: "src/common/index.ts",
      previewTab: "README.md",
      markdownPreviewPath: null,
      buffers: {
        "src/common/index.ts": makeBuffer("src/common/index.ts"),
        "src/contracts/index.ts": makeBuffer("src/contracts/index.ts"),
        "src/app/SortableTab.tsx": makeBuffer("src/app/SortableTab.tsx", true),
        "README.md": makeBuffer("README.md"),
      },
      refreshToken: 0,
      pendingReveal: null,
    });
  });

  it("renders file icons, duplicate parent labels, dirty dot, and close aria-labels", async () => {
    render(<FileEditorPane showTabs />);
    await screen.findByTestId("monaco-editor");

    const tabs = screen.getAllByRole("tab");
    expect(tabs).toHaveLength(4);
    expect(tabs[0]?.textContent).toContain("index.ts");
    expect(tabs[0]?.textContent).toContain("common/");
    expect(tabs[1]?.textContent).toContain("contracts/");
    expect(tabs[2]?.textContent).toContain("SortableTab.tsx");
    expect(tabs[2]?.textContent).not.toContain("*");
    expect(tabs[2]?.querySelector("[data-editor-tab-dirty='true']")).not.toBeNull();
    expect(tabs[0]?.querySelector("img")).not.toBeNull();
    expect(tabs[3]?.querySelector(".italic")).not.toBeNull();

    expect(screen.getByRole("button", { name: "Close SortableTab.tsx" })).toBeInTheDocument();
  });

  it("supports roving tabindex arrow-key navigation (ArrowRight, ArrowLeft, Home, End)", () => {
    render(<FileEditorPane showTabs />);

    const tabs = screen.getAllByRole("tab");
    tabs[0]!.focus();
    expect(tabs[0]).toHaveAttribute("tabindex", "0");
    expect(tabs[1]).toHaveAttribute("tabindex", "-1");

    fireEvent.keyDown(tabs[0]!, { key: "ArrowRight" });
    expect(useFileEditorStore.getState().activePath).toBe("src/contracts/index.ts");
    expect(document.activeElement).toBe(tabs[1]);

    fireEvent.keyDown(tabs[1]!, { key: "End" });
    expect(useFileEditorStore.getState().activePath).toBe("README.md");
    expect(document.activeElement).toBe(tabs[3]);

    fireEvent.keyDown(tabs[3]!, { key: "ArrowRight" });
    expect(useFileEditorStore.getState().activePath).toBe("src/common/index.ts");
    expect(document.activeElement).toBe(tabs[0]);

    fireEvent.keyDown(tabs[0]!, { key: "ArrowLeft" });
    expect(useFileEditorStore.getState().activePath).toBe("README.md");
    expect(document.activeElement).toBe(tabs[3]);

    fireEvent.keyDown(tabs[3]!, { key: "Home" });
    expect(useFileEditorStore.getState().activePath).toBe("src/common/index.ts");
    expect(document.activeElement).toBe(tabs[0]);
  });

  it("closes a tab on middle click", () => {
    render(<FileEditorPane showTabs />);
    const tabs = screen.getAllByRole("tab");
    fireEvent(tabs[1]!, new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true }));
    expect(useFileEditorStore.getState().tabs).not.toContain("src/contracts/index.ts");
  });

  it("supports context menu pin, copy relative path, close others, and close to right with dirty confirm", async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);

    try {
      render(<FileEditorPane showTabs />);

      // Pin preview tab
      const readmeTab = screen.getAllByRole("tab")[3]!;
      fireEvent.contextMenu(readmeTab);
      fireEvent.click(await screen.findByRole("menuitem", { name: "Pin tab" }));
      expect(useFileEditorStore.getState().previewTab).toBeNull();

      // Copy relative path
      fireEvent.contextMenu(screen.getAllByRole("tab")[0]!);
      fireEvent.click(await screen.findByRole("menuitem", { name: "Copy Relative Path" }));
      expect(writeText).toHaveBeenCalledWith("src/common/index.ts");

      // Close to the right cancels when dirty confirm returns false
      fireEvent.contextMenu(screen.getAllByRole("tab")[1]!);
      fireEvent.click(await screen.findByRole("menuitem", { name: "Close to the right" }));
      expect(confirm).toHaveBeenCalledWith("Discard unsaved changes in src/app/SortableTab.tsx?");
      expect(useFileEditorStore.getState().tabs).toHaveLength(4);

      // Confirming closes tabs to the right atomically
      confirm.mockReturnValue(true);
      fireEvent.contextMenu(screen.getAllByRole("tab")[1]!);
      fireEvent.click(await screen.findByRole("menuitem", { name: "Close to the right" }));
      expect(useFileEditorStore.getState().tabs).toEqual([
        "src/common/index.ts",
        "src/contracts/index.ts",
      ]);

      // Close others keeps only the targeted tab
      fireEvent.contextMenu(screen.getAllByRole("tab")[0]!);
      fireEvent.click(await screen.findByRole("menuitem", { name: "Close others" }));
      await waitFor(() => {
        expect(useFileEditorStore.getState().tabs).toEqual(["src/common/index.ts"]);
      });
    } finally {
      confirm.mockRestore();
    }
  });

  it("hands off active background to static class while dragging any editor tab", () => {
    const { container, rerender } = render(<FileEditorPane showTabs />);
    const indicator = container.querySelector<HTMLElement>("[data-editor-tab-indicator]");
    expect(indicator).not.toBeNull();

    // Dragging an editor tab hides the shared track indicator and keeps static active bg.
    dndState.draggingPath = "src/contracts/index.ts";
    rerender(<FileEditorPane showTabs />);
    expect(indicator?.style.opacity).toBe("0");
    const activeTab = container.querySelector<HTMLElement>('[data-tab-active="true"]');
    expect(activeTab?.className).toContain("poracode-editor-tab--active-static");
  });

  it("does not re-render tab strip for edits to an unrelated background buffer", () => {
    useFileEditorStore.setState({
      buffers: {
        ...useFileEditorStore.getState().buffers,
        "unrelated.txt": makeBuffer("unrelated.txt"),
      },
    });
    const onRender = vi.fn<ProfilerOnRenderCallback>();
    render(
      <Profiler id="pane" onRender={onRender}>
        <FileEditorPane showTabs />
      </Profiler>,
    );
    onRender.mockClear();
    act(() => {
      useFileEditorStore.getState().updateBuffer("unrelated.txt", "changed");
    });
    expect(onRender).not.toHaveBeenCalled();
  });

  it("keeps dirty dot visible when tab is focused and truncates deeply nested duplicate parent labels", () => {
    const deepA = "packages/very-long-directory-name/src/nested/index.ts";
    const deepB = "packages/other-directory-name/src/nested/index.ts";
    useFileEditorStore.setState({
      tabs: [deepA, deepB, "src/app/SortableTab.tsx"],
      activePath: "src/app/SortableTab.tsx",
      previewTab: null,
      buffers: {
        [deepA]: makeBuffer(deepA),
        [deepB]: makeBuffer(deepB),
        "src/app/SortableTab.tsx": makeBuffer("src/app/SortableTab.tsx", true),
      },
    });

    const { container } = render(<FileEditorPane showTabs />);
    const dirtyDot = container.querySelector<HTMLElement>("[data-editor-tab-dirty='true']");
    expect(dirtyDot).not.toBeNull();
    expect(dirtyDot?.className).not.toContain("group-focus-within:opacity-0");
    expect(dirtyDot?.className).not.toContain("group-focus-within:scale-50");

    const closeBtn = screen.getByRole("button", { name: "Close SortableTab.tsx" });
    expect(closeBtn.className).not.toContain("group-focus-within:opacity-100");
    expect(closeBtn.className).toContain("focus-visible:opacity-100");

    const tabs = screen.getAllByRole("tab");
    const parentSpan = Array.from(tabs[0]!.querySelectorAll("span")).find(
      (el) => el.textContent === "very-long-directory-name/src/nested/",
    );
    expect(parentSpan).toBeDefined();
    expect(parentSpan?.className).toContain("truncate");
  });
});

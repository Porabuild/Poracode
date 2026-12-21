import { cleanup, fireEvent } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@/renderer/tailwind.css";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { useFileEditorStore } from "@/renderer/state/fileEditorStore";

vi.mock("@/renderer/bridge", () => ({
  readBridge: () => ({ platform: "linux", channel: "stable" }),
  isRemoteSession: () => false,
  isMac: () => false,
  isWindows: () => false,
}));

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

function measureTabs(container: HTMLElement) {
  return Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]')).map((el) => {
    const rect = el.getBoundingClientRect();
    return {
      text: el.getAttribute("title"),
      left: el.offsetLeft,
      width: rect.width,
      height: rect.height,
    };
  });
}

function parseTranslateX(transform: string): number {
  const match = /translate3d\(([^,]+)px,/.exec(transform);
  return match ? Number.parseFloat(match[1]!) : Number.NaN;
}

describe("FileEditorTabs layout stability (Chromium)", () => {
  beforeEach(() => {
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
        "src/app/SortableTab.tsx": makeBuffer("src/app/SortableTab.tsx"),
        "README.md": makeBuffer("README.md"),
      },
      refreshToken: 0,
      pendingReveal: null,
    });
  });

  afterEach(cleanup);

  it("keeps tab positions and sizes identical across active switch and dirty toggle", async () => {
    const { container } = render(
      <div data-testid="frame" style={{ width: 920, height: 320 }}>
        <FileEditorPane showTabs />
      </div>,
    );

    const indicator = container.querySelector<HTMLElement>("[data-editor-tab-indicator]")!;
    const tabs = Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]'));

    // Wait for web fonts (Geist font-display: swap) and layout settle.
    await document.fonts?.ready;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

    const initialRects = measureTabs(container);
    expect(indicator.className).not.toContain("poracode-editor-tab-indicator--animate");
    expect(indicator.style.opacity).toBe("1");
    expect(parseTranslateX(indicator.style.transform)).toBe(tabs[0]!.offsetLeft);
    expect(Number.parseFloat(indicator.style.width)).toBe(tabs[0]!.offsetWidth);

    // Pure active-tab switch animates indicator without shifting any tab geometry.
    fireEvent.click(tabs[2]!);
    await new Promise((r) => requestAnimationFrame(r));

    expect(indicator.className).toContain("poracode-editor-tab-indicator--animate");
    expect(parseTranslateX(indicator.style.transform)).toBe(tabs[2]!.offsetLeft);
    expect(Number.parseFloat(indicator.style.width)).toBe(tabs[2]!.offsetWidth);
    expect(measureTabs(container)).toEqual(initialRects);

    // Wait one more frame to confirm ResizeObserver initial .observe() did NOT clobber animate.
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    expect(indicator.className).toContain("poracode-editor-tab-indicator--animate");

    // Rapid sequential tab switches keep every tab strictly fixed and pill locked.
    fireEvent.click(tabs[0]!);
    fireEvent.click(tabs[3]!);
    fireEvent.click(tabs[1]!);
    await new Promise((r) => requestAnimationFrame(r));
    expect(indicator.className).toContain("poracode-editor-tab-indicator--animate");
    expect(parseTranslateX(indicator.style.transform)).toBe(tabs[1]!.offsetLeft);
    expect(Number.parseFloat(indicator.style.width)).toBe(tabs[1]!.offsetWidth);
    expect(measureTabs(container)).toEqual(initialRects);

    // Switch back to tab[2] before testing dirty toggle and close.
    fireEvent.click(tabs[2]!);
    await new Promise((r) => requestAnimationFrame(r));

    // Toggling dirty on/off must not shift any tab by even 1px.
    useFileEditorStore.getState().updateBuffer("src/app/SortableTab.tsx", "unsaved edit");
    await new Promise((r) => requestAnimationFrame(r));
    expect(measureTabs(container)).toEqual(initialRects);

    useFileEditorStore.getState().discardFileChanges("src/app/SortableTab.tsx");
    await new Promise((r) => requestAnimationFrame(r));
    expect(measureTabs(container)).toEqual(initialRects);

    // Closing a tab snaps indicator without animation.
    useFileEditorStore.getState().closeTab("src/common/index.ts");
    await new Promise((r) => requestAnimationFrame(r));
    const remainingTabs = Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]'));
    expect(indicator.className).not.toContain("poracode-editor-tab-indicator--animate");
    expect(parseTranslateX(indicator.style.transform)).toBe(remainingTabs[1]!.offsetLeft);
    expect(Number.parseFloat(indicator.style.width)).toBe(remainingTabs[1]!.offsetWidth);
  });

  it("keeps indicator aligned after preview pin width change and container resize without animating", async () => {
    useFileEditorStore.setState({ activePath: "README.md" });
    const { container } = render(
      <div data-testid="frame" style={{ width: 920, height: 320 }}>
        <FileEditorPane showTabs />
      </div>,
    );

    const frame = container.querySelector<HTMLElement>('[data-testid="frame"]')!;
    const indicator = container.querySelector<HTMLElement>("[data-editor-tab-indicator]")!;
    await document.fonts?.ready;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

    // Pin preview tab (italic -> normal).
    useFileEditorStore.getState().pinTab("README.md");
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const activeTab = container.querySelector<HTMLElement>('[data-tab-active="true"]')!;
    expect(parseTranslateX(indicator.style.transform)).toBe(activeTab.offsetLeft);
    expect(Number.parseFloat(indicator.style.width)).toBe(activeTab.offsetWidth);
    expect(indicator.className).not.toContain("poracode-editor-tab-indicator--animate");

    // Resize container narrow enough to trigger overflow switcher.
    frame.style.width = "320px";
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    expect(parseTranslateX(indicator.style.transform)).toBe(activeTab.offsetLeft);
    expect(Number.parseFloat(indicator.style.width)).toBe(activeTab.offsetWidth);
    expect(indicator.className).not.toContain("poracode-editor-tab-indicator--animate");

    const scroller = container.querySelector<HTMLElement>(".poracode-editor-tab-scroller")!;
    expect(getComputedStyle(scroller).scrollPaddingLeft).toBe("24px");
    expect(container.querySelector('button[aria-label="Open files"]')).not.toBeNull();

    // Switching active tab while overflowing keeps indicator aligned with the new tab.
    const tabs = Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]'));
    fireEvent.click(tabs[0]!);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    expect(parseTranslateX(indicator.style.transform)).toBe(tabs[0]!.offsetLeft);
    expect(Number.parseFloat(indicator.style.width)).toBe(tabs[0]!.offsetWidth);
    expect(indicator.className).toContain("poracode-editor-tab-indicator--animate");
  });
});

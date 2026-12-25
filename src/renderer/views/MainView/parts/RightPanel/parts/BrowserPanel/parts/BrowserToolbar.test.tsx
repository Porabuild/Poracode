// @vitest-environment jsdom
import { screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { useBrowserPanelStore } from "@/renderer/state/browserPanelStore";

const layout = vi.hoisted(() => ({ compact: false }));

vi.mock("@/renderer/adaptiveLayout", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/adaptiveLayout")>()),
  useCompactLayout: () => layout.compact,
}));

vi.mock("@/renderer/bridge", () => ({
  readBridge: () => ({
    browserRecentHistory: vi.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
    browserBack: vi.fn<() => Promise<void>>(),
    browserForward: vi.fn<() => Promise<void>>(),
    browserReload: vi.fn<() => Promise<void>>(),
  }),
  isMac: () => false,
  isWindows: () => false,
}));

import { BrowserToolbar } from "./BrowserToolbar";

describe("BrowserToolbar", () => {
  beforeEach(() => {
    layout.compact = false;
    useBrowserPanelStore.setState({
      tabs: [
        {
          tabId: "tab-1",
          url: "https://example.com",
          title: "Example",
          canGoBack: false,
          canGoForward: false,
          isLoading: false,
        },
      ],
      activeTabId: "tab-1",
      bookmarks: [],
      bookmarkBarVisible: false,
    } as never);
  });

  it("shows the current page URL when the active tab predates the toolbar", () => {
    render(
      <BrowserToolbar
        onPick={() => {}}
        pickerActive={false}
        pickerTargets={[]}
        hasPendingPick={false}
        pendingPickAnchor={null}
        onChoosePickTarget={() => {}}
        onCancelPendingPick={() => {}}
        onMenuPreviewChange={() => {}}
      />,
    );

    expect(screen.getByPlaceholderText("Search or enter address")).toHaveValue(
      "https://example.com",
    );
  });

  it("keeps nav and address usable on compact without desktop-only chrome", () => {
    layout.compact = true;

    render(
      <BrowserToolbar
        onPick={() => {}}
        pickerActive={false}
        pickerTargets={[]}
        hasPendingPick={false}
        pendingPickAnchor={null}
        onChoosePickTarget={() => {}}
        onCancelPendingPick={() => {}}
        onMenuPreviewChange={() => {}}
      />,
    );

    const toolbar = document.querySelector("[data-browser-toolbar]");
    expect(toolbar).toHaveClass("flex-wrap");
    expect(screen.getByPlaceholderText("Search or enter address")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Browser menu" })).toBeInTheDocument();
    expect(screen.queryByTitle("Pick element")).not.toBeInTheDocument();
    expect(screen.queryByTitle("Console")).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText("Search or enter address").closest("div")).toHaveClass(
      "min-w-full",
    );
  });

  it.each([false, true])(
    "turns off what would change the page while drawing (compact: %s)",
    (compact) => {
      layout.compact = compact;
      const onToggleCanvas = vi.fn<() => void>();
      const toolbar = (drawing: boolean) => (
        <BrowserToolbar
          onPick={() => {}}
          onToggleCanvas={onToggleCanvas}
          drawing={drawing}
          pickerActive={false}
          pickerTargets={[]}
          hasPendingPick={false}
          pendingPickAnchor={null}
          onChoosePickTarget={() => {}}
          onCancelPendingPick={() => {}}
          onMenuPreviewChange={() => {}}
        />
      );
      const { rerender } = render(toolbar(false));
      const draw = screen.getByRole("button", { name: "Draw on page" });
      expect(draw).toHaveAttribute("aria-pressed", "false");
      expect(screen.getByTitle("Reload")).toBeEnabled();
      rerender(toolbar(true));
      expect(draw).toHaveAttribute("aria-pressed", "true");
      expect(draw).toBeEnabled();
      for (const control of [
        screen.getByTitle("Reload"),
        screen.getByPlaceholderText("Search or enter address"),
        screen.getByRole("button", { name: "Bookmark this page" }),
        screen.getByRole("button", { name: "Browser menu" }),
      ])
        expect(control).toBeDisabled();
      draw.click();
      expect(onToggleCanvas).toHaveBeenCalledOnce();
    },
  );
});

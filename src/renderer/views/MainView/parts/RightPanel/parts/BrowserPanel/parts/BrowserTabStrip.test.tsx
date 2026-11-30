import { act } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useBrowserPanelStore } from "@/renderer/state/browserPanelStore";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { BrowserTabStrip } from "./BrowserTabStrip";

describe("BrowserTabStrip", () => {
  beforeEach(() => {
    useBrowserPanelStore.setState({
      tabs: [],
      groups: [],
      activeTabId: null,
      attentionTabId: null,
    });
  });

  it("renders the first tab after mounting with no tabs", () => {
    const { getByText, queryByRole } = render(
      <BrowserTabStrip onCreateTab={vi.fn<() => void>()} />,
    );

    expect(queryByRole("button", { name: "New tab" })).toBeNull();

    act(() => {
      useBrowserPanelStore.setState({
        tabs: [
          {
            tabId: "tab-1",
            url: "https://example.com/",
            title: "Example",
            loading: false,
            canGoBack: false,
            canGoForward: false,
          },
        ],
        activeTabId: "tab-1",
      });
    });

    expect(getByText("Example")).toBeTruthy();
    expect(queryByRole("button", { name: "New tab" })).toBeTruthy();
    const closeBtn = queryByRole("button", { name: "Close tab" });
    // Close button stays out of layout until hover/focus so titles use full width at rest.
    expect(closeBtn?.className).toContain("hidden");
    expect(closeBtn?.className).toContain("group-hover:flex");
    expect(closeBtn?.className).not.toContain("invisible");
  });

  it("renders expanded and collapsed tab groups with connected pill caps matching tab height", () => {
    useBrowserPanelStore.setState({
      groups: [
        { id: "g-open", title: "Docs", color: "blue", collapsed: false },
        { id: "g-closed", title: "Specs", color: "green", collapsed: true },
      ],
      tabs: [
        {
          tabId: "t-1",
          url: "https://a.test/",
          title: "First",
          loading: false,
          canGoBack: false,
          canGoForward: false,
          groupId: "g-open",
        },
        {
          tabId: "t-2",
          url: "https://b.test/",
          title: "Second",
          loading: false,
          canGoBack: false,
          canGoForward: false,
          groupId: "g-open",
        },
        {
          tabId: "t-3",
          url: "https://c.test/",
          title: "Hidden",
          loading: false,
          canGoBack: false,
          canGoForward: false,
          groupId: "g-closed",
        },
      ],
      activeTabId: "t-1",
    });

    const { container, getByText, queryByText } = render(
      <BrowserTabStrip onCreateTab={vi.fn<() => void>()} />,
    );

    const openChip = container.querySelector('[data-lc-group="g-open"]');
    const closedChip = container.querySelector('[data-lc-group="g-closed"]');
    expect(openChip?.className).toContain("h-7");
    expect(openChip?.className).toContain("rounded-l-4xl");
    expect(closedChip?.className).toContain("h-7");
    expect(closedChip?.className).toContain("rounded-4xl");

    const firstTab = getByText("First").closest('[role="button"]') as HTMLElement | null;
    const secondTab = getByText("Second").closest('[role="button"]') as HTMLElement | null;
    expect(firstTab?.className).toContain("h-7");
    expect(firstTab?.className).toContain("rounded-none");
    expect(firstTab?.className).toContain("overflow-hidden");
    // Grouped tabs use an inset hairline element rather than inline boxShadow so ring-1 / focus-ring stay intact.
    expect(firstTab?.style.boxShadow).toBe("");
    expect(secondTab?.className).toContain("h-7");
    expect(secondTab?.className).toContain("rounded-r-4xl");
    expect(secondTab?.className).toContain("overflow-hidden");
    expect(secondTab?.style.boxShadow).toBe("");
    expect(queryByText("Hidden")).toBeNull();
  });
});

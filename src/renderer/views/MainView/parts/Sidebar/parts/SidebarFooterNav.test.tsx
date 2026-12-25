import { act, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeferredFeedbackDialog } from "@/renderer/deferredFeatures";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { usePanelStore } from "@/renderer/state/panelStore";
import { beginPanelResize, endPanelResize } from "@/renderer/state/panelResizeSignal";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { useSidebarUiStore } from "@/renderer/state/sidebarUiStore";
import { SidebarFooterNav } from "./SidebarFooterNav";

const originalResizeObserver = globalThis.ResizeObserver;
const openExternal = vi.hoisted(() => vi.fn<() => Promise<void>>(async () => undefined));

/** The component under test re-measures via getBoundingClientRect, so firing
 * the captured callbacks is enough to simulate a resize. */
class MockResizeObserver {
  static instances = new Set<MockResizeObserver>();

  readonly callback: ResizeObserverCallback;

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    MockResizeObserver.instances.add(this);
  }

  observe() {}
  unobserve() {}
  disconnect() {
    MockResizeObserver.instances.delete(this);
  }

  static notifyAll() {
    for (const instance of MockResizeObserver.instances) {
      instance.callback([], {} as ResizeObserver);
    }
  }
}

vi.mock("@/renderer/bridge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/bridge")>()),
  isDevApp: () => false,
  readBridge: () => ({ openExternal }),
}));

async function openFeedbackDialog() {
  fireEvent.click(screen.getByRole("button", { name: "Send feedback" }));
  // Wait for the import the click started and flush the Suspense retry.
  await act(() => DeferredFeedbackDialog.preload());
  return screen.getByRole("dialog", { name: "Send feedback" });
}

describe("SidebarFooterNav", () => {
  beforeEach(() => {
    openExternal.mockClear();
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(Response.json({ enabled: false })),
    );
    localStorage.clear();
    useSidebarUiStore.setState({ footerCollapsed: false });
    usePanelStore.setState({ settingsOpen: false, settingsSection: "general" });
    useSharedSettings.setState({
      sidebarHiddenShortcuts: ["githubActions"],
      sidebarShortcutOrder: ["pullRequests", "githubActions", "schedules"],
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  it("shows labeled rows with a collapse toggle by default", () => {
    render(<SidebarFooterNav remoteAccessStatus="off" />);

    expect(screen.getByText("Pull requests")).toBeInTheDocument();
    expect(screen.getByText("Automations")).toBeInTheDocument();
    expect(screen.getByText("Settings")).toBeInTheDocument();
    expect(screen.getByText("Hide sidebar")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Collapse footer" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Expand footer" })).not.toBeInTheDocument();
  });

  it.each([false, true])(
    "opens the feedback form when footerCollapsed is %s",
    async (collapsed) => {
      useSidebarUiStore.setState({ footerCollapsed: collapsed });
      render(<SidebarFooterNav remoteAccessStatus="off" />);
      const dialog = await openFeedbackDialog();
      const title = within(dialog).getByRole("textbox", { name: "Title" });
      expect(title.closest("form")).toBeInTheDocument();
      expect(screen.queryByTitle("Send feedback")).not.toBeInTheDocument();

      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      expect(dialog).not.toBeInTheDocument();
    },
  );

  it("opens existing issues from the native dialog", async () => {
    render(<SidebarFooterNav remoteAccessStatus="off" />);
    const dialog = await openFeedbackDialog();
    fireEvent.click(within(dialog).getByRole("button", { name: "Existing issues" }));
    expect(openExternal).toHaveBeenCalledWith("https://github.com/Porabuild/Poracode/issues");
  });

  it("hides Remote Access when the current host cannot serve incoming connections", () => {
    render(<SidebarFooterNav remoteAccessStatus="off" showRemoteAccess={false} />);

    expect(screen.getByText("Settings")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Remote Access" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Collapse footer" }));
    expect(screen.queryByRole("button", { name: "Remote Access" })).not.toBeInTheDocument();
  });

  it("collapses to an icon row and back via the toggle", () => {
    render(<SidebarFooterNav remoteAccessStatus="off" />);

    fireEvent.click(screen.getByRole("button", { name: "Collapse footer" }));
    expect(useSidebarUiStore.getState().footerCollapsed).toBe(true);

    // Icon mode: labels leave the visible text but stay reachable as
    // aria-labels on the icon buttons.
    expect(screen.queryByText("Settings")).not.toBeInTheDocument();
    expect(screen.queryByText("Hide sidebar")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Pull requests" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Automations" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Settings" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remote Access" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Hide sidebar" })).toBeInTheDocument();

    // Hide sidebar anchors the left edge of the row, the expand toggle the
    // right edge. (HeroUI's Tooltip.Trigger wrapper div also carries
    // role="button", so filter down to the actual button elements.)
    const buttons = screen.getAllByRole("button").filter((b) => b.tagName === "BUTTON");
    expect(buttons[0]).toHaveAccessibleName("Hide sidebar");
    expect(buttons.at(-1)).toHaveAccessibleName("Expand footer");
    // The expand toggle is pinned to the row's right edge via an ml-auto
    // wrapper, so it stays right-aligned even when nothing overflows.
    expect(
      screen.getByRole("button", { name: "Expand footer" }).closest(".ml-auto"),
    ).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Expand footer" }));
    expect(useSidebarUiStore.getState().footerCollapsed).toBe(false);
    expect(screen.getByText("Settings")).toBeInTheDocument();
  });

  it("starts collapsed when the persisted flag is set", () => {
    useSidebarUiStore.setState({ footerCollapsed: true });

    render(<SidebarFooterNav remoteAccessStatus="off" />);

    expect(screen.queryByText("Settings")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Expand footer" })).toBeInTheDocument();
  });

  it.each(["general", "remoteAccess"] as const)(
    "marks the expanded %s destination current after its deep link is consumed",
    (section) => {
      usePanelStore.setState({
        settingsOpen: true,
        settingsSection: null,
        activeSettingsSection: section,
      });
      render(<SidebarFooterNav remoteAccessStatus="off" />);

      const settings = screen.getByRole("button", { name: "Settings" });
      const remoteAccess = screen.getByRole("button", { name: "Remote Access" });
      const current = section === "general" ? settings : remoteAccess;
      const other = section === "general" ? remoteAccess : settings;
      expect(current).toHaveClass("bg-[var(--row-active)]");
      expect(current).toHaveAttribute("aria-current", "page");
      expect(other).not.toHaveAttribute("aria-current");

      act(() => usePanelStore.getState().closeSettings());
      expect(settings).not.toHaveAttribute("aria-current");
      expect(remoteAccess).not.toHaveAttribute("aria-current");
    },
  );

  it("opens pinned settings with the keyboard and marks only their current destination", () => {
    useSharedSettings.setState({
      sidebarShortcutOrder: ["settings:profile", "pullRequests", "schedules", "githubActions"],
    });
    render(<SidebarFooterNav remoteAccessStatus="off" />);
    const profile = screen.getByRole("button", { name: "Profile" });
    fireEvent.keyDown(profile, { key: "Enter" });
    expect(usePanelStore.getState().settingsSection).toBe("profile");
    expect(profile).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("button", { name: "Settings" })).not.toHaveClass(
      "bg-[var(--row-active)]",
    );
    act(() => usePanelStore.getState().clearSettingsSection());
    expect(profile).toHaveAttribute("aria-current", "page");
    fireEvent.click(screen.getByRole("button", { name: "Collapse footer" }));
    expect(screen.getByRole("button", { name: "Profile" })).toHaveAttribute("aria-current", "page");
  });

  describe("overflow", () => {
    beforeEach(() => {
      // jsdom measures 0 everywhere (read as "unmeasured" → no overflow), so
      // force a narrow row: 100px fits two 36px-pitch items, which the pinned
      // Hide-sidebar / expand buttons already claim.
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
        width: 100,
        height: 32,
        top: 0,
        left: 0,
        right: 100,
        bottom: 32,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect);
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("moves actions that do not fit into a kebab menu", async () => {
      useSidebarUiStore.setState({ footerCollapsed: true });

      render(<SidebarFooterNav remoteAccessStatus="off" />);

      // Pinned buttons stay put; every action icon overflows.
      expect(screen.getByRole("button", { name: "Hide sidebar" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Expand footer" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Settings" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Pull requests" })).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "More" }));

      const menu = await screen.findByRole("menu");
      expect(menu).toBeInTheDocument();
      expect(screen.getByRole("menuitemradio", { name: "Pull requests" })).toBeInTheDocument();
      expect(screen.getByRole("menuitemradio", { name: "Automations" })).toBeInTheDocument();
      expect(screen.getByRole("menuitemradio", { name: "Remote Access" })).toBeInTheDocument();

      fireEvent.click(screen.getByRole("menuitemradio", { name: "Settings" }));
      expect(usePanelStore.getState().settingsOpen).toBe(true);
    });

    it("marks the kebab active while a hidden destination is the current one", () => {
      useSidebarUiStore.setState({ footerCollapsed: true });
      // Settings (non-Remote-Access section) is open and overflowed, so the
      // trigger has to stand in for the active icon it hides.
      usePanelStore.setState({ settingsOpen: true, settingsSection: "general" });

      render(<SidebarFooterNav remoteAccessStatus="off" />);

      const trigger = screen.getByRole("button", { name: "More" });
      expect(trigger.className).toContain("bg-[var(--row-active)]");
      expect(trigger.className).not.toContain("text-muted");
    });

    it("marks an overflowed Settings shortcut current and navigates to it directly", async () => {
      useSidebarUiStore.setState({ footerCollapsed: true });
      useSharedSettings.setState({
        sidebarShortcutOrder: ["settings:profile", "pullRequests", "githubActions", "schedules"],
      });
      usePanelStore.setState({
        settingsOpen: true,
        settingsSection: null,
        activeSettingsSection: "profile",
      });
      render(<SidebarFooterNav remoteAccessStatus="off" />);
      fireEvent.click(screen.getByRole("button", { name: "More" }));
      const profile = await screen.findByRole("menuitemradio", { name: "Profile" });
      expect(profile).toHaveAttribute("aria-checked", "true");
      fireEvent.click(profile);
      expect(usePanelStore.getState().settingsSection).toBe("profile");
    });

    it("leaves the kebab inactive when nothing hidden is active", () => {
      useSidebarUiStore.setState({ footerCollapsed: true });

      render(<SidebarFooterNav remoteAccessStatus="off" />);

      const trigger = screen.getByRole("button", { name: "More" });
      expect(trigger.className).toContain("text-muted");
      expect(trigger.className).not.toContain("bg-[var(--row-active)]");
    });
  });

  describe("resize responsiveness", () => {
    let rowWidth = 350;

    function mockRowWidth() {
      // mockImplementation (not mockReturnValue) so tests can change rowWidth
      // after setup and the next measurement picks it up.
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
        () =>
          ({
            width: rowWidth,
            height: 32,
            top: 0,
            left: 0,
            right: rowWidth,
            bottom: 32,
            x: 0,
            y: 0,
            toJSON: () => ({}),
          }) as DOMRect,
      );
    }

    beforeEach(() => {
      rowWidth = 350;
      mockRowWidth();
      globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    });

    afterEach(() => {
      endPanelResize();
      globalThis.ResizeObserver = originalResizeObserver;
      MockResizeObserver.instances.clear();
      vi.restoreAllMocks();
    });

    it("hides overflowing actions immediately during a divider drag", () => {
      useSidebarUiStore.setState({ footerCollapsed: true });
      render(<SidebarFooterNav remoteAccessStatus="off" />);

      // 350px fits everything, so there is no kebab yet.
      expect(screen.queryByRole("button", { name: "More" })).not.toBeInTheDocument();

      beginPanelResize();
      rowWidth = 100;
      act(() => MockResizeObserver.notifyAll());

      // No debounce while dragging: the kebab appears in the same frame.
      expect(screen.getByRole("button", { name: "More" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Settings" })).not.toBeInTheDocument();
    });

    it("debounces width changes when no drag is in progress", async ({ onTestFinished }) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      useSidebarUiStore.setState({ footerCollapsed: true });
      render(<SidebarFooterNav remoteAccessStatus="off" />);

      rowWidth = 100;
      act(() => MockResizeObserver.notifyAll());

      // Animation/window-resize path: the row keeps its settled layout until
      // the width stops moving, so the kebab does not appear right away.
      expect(screen.queryByRole("button", { name: "More" })).not.toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(149);
      });
      expect(screen.queryByRole("button", { name: "More" })).not.toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(screen.getByRole("button", { name: "More" })).toBeInTheDocument();
    });
  });

  it("auto-collapses without mutating persisted state or showing Expand footer when forceCollapsed is set", () => {
    render(<SidebarFooterNav remoteAccessStatus="off" forceCollapsed />);

    expect(useSidebarUiStore.getState().footerCollapsed).toBe(false);
    expect(screen.getByRole("button", { name: "Hide sidebar" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Settings" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Expand footer" })).not.toBeInTheDocument();
  });
});

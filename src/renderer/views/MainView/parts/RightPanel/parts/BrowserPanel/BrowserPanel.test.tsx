import { toast } from "@heroui/react";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { useLayoutEffect } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { pushEscapeHandler } from "@/renderer/components/layout/overlayEscapeStack";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import {
  addCanvasMark,
  EMPTY_CANVAS_HISTORY,
} from "@/renderer/components/composer/imageCanvasHistory";
import { useAppStore } from "@/renderer/state/appStore";
import { useBrowserCanvasStore } from "@/renderer/state/browserCanvasStore";
import { useBrowserFindStore } from "@/renderer/state/browserFindStore";
import { useBrowserPanelStore } from "@/renderer/state/browserPanelStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import { BrowserPanel } from "./BrowserPanel";
import { editBrowserPresentation } from "@/renderer/actions/browserActions";

const bridge = vi.hoisted(() => ({
  browserCreateTab: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  browserAttachWebContents: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  browserSetDeviceEmulation: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  browserReload: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  browserHardReload: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  browserFindInPage: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  browserStopFindInPage: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  browserPrint: vi.fn<() => Promise<{ ok: true }>>().mockResolvedValue({ ok: true }),
  browserExtractToWindow: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  browserInjectToMain: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
}));

const clientCapabilities = vi.hoisted(() => ({ nativeBrowserWebContents: true }));
const layout = vi.hoisted(() => ({ compact: false }));
const openCanvas = vi.hoisted(() => vi.fn<() => Promise<void>>());

vi.mock("@/renderer/adaptiveLayout", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/adaptiveLayout")>()),
  useCompactLayout: () => layout.compact,
}));

vi.mock("@/renderer/clientRuntime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/clientRuntime")>()),
  hasClientCapability: () => clientCapabilities.nativeBrowserWebContents,
  // Electron-shell surface fact: this suite exercises the Electron flavor.
  hasElectronHostBridge: () => true,
  hasAnyClientBridge: () => true,
}));

vi.mock("./hooks/useElementPicker", () => ({
  useElementPicker: () => ({
    pickerActive: false,
    startPicker: vi.fn<() => Promise<{ ok: boolean; cancelled: boolean }>>(),
    threadTargets: [],
    pendingPickerAttachment: null,
    chooseTargetForPendingPick: vi.fn<(threadId: string) => void>(),
    cancelPendingPick: vi.fn<() => void>(),
  }),
}));

vi.mock("./parts/BrowserToolbar", () => ({
  BrowserToolbar: ({
    onMenuPreviewChange,
    onToggleCanvas,
    drawing,
  }: {
    onMenuPreviewChange: (url: string | null) => void;
    onToggleCanvas?: () => void;
    drawing?: boolean;
  }) => (
    <div data-testid="browser-toolbar">
      {onToggleCanvas ? (
        <button type="button" aria-pressed={drawing} onClick={onToggleCanvas}>
          Draw
        </button>
      ) : null}
      <button
        type="button"
        data-testid="browser-preview"
        onClick={() => onMenuPreviewChange("data:image/png;base64,fixture")}
      >
        Preview
      </button>
    </div>
  ),
}));

vi.mock("./parts/BrowserTabStrip", () => ({
  BrowserTabStrip: ({ onCreateTab }: { onCreateTab?: () => void }) => (
    <div data-testid="browser-tab-strip">
      <button type="button" data-testid="browser-new-tab-btn" onClick={onCreateTab}>
        New tab
      </button>
    </div>
  ),
}));

vi.mock("./parts/BrowserDownloadsPage", () => ({
  BrowserDownloadsPage: () => <div data-testid="browser-downloads-page" />,
}));

vi.mock("./parts/BrowserPasswordsPage", () => ({
  BrowserPasswordsPage: () => <div data-testid="browser-passwords-page" />,
}));

vi.mock("@/renderer/actions/browserCanvasActions", () => ({ openBrowserCanvas: openCanvas }));

/** The editor has tests of its own; here it stands for a drawing with an open text field. */
vi.mock("@/renderer/components/composer/ImageCanvasEditor", () => ({
  ImageCanvasEditor: (props: {
    awayComposer?: unknown;
    onAttached: () => void;
    page: { onClose: () => void };
  }) => (
    <div data-testid="page-canvas" data-away={props.awayComposer !== undefined}>
      <textarea aria-label="Comment" />
      <button type="button" onClick={props.page.onClose}>
        Stop
      </button>
      <button type="button" onClick={props.onAttached}>
        Attach
      </button>
    </div>
  ),
}));

vi.mock("./parts/BrowserImportModal", () => ({
  BrowserImportModal: () => null,
}));

vi.mock("@/renderer/bridge", () => ({
  isMac: () => false,
  isWindows: () => false,
  isRemoteSession: () => false,
  isQuickComposerWindow: () => false,
  isConversationWindow: () => false,
  readBridge: () => ({
    browserCreateTab: bridge.browserCreateTab,
    browserAttachWebContents: bridge.browserAttachWebContents,
    browserSetDeviceEmulation: bridge.browserSetDeviceEmulation,
    browserReload: bridge.browserReload,
    browserHardReload: bridge.browserHardReload,
    browserFindInPage: bridge.browserFindInPage,
    browserStopFindInPage: bridge.browserStopFindInPage,
    browserPrint: bridge.browserPrint,
    browserExtractToWindow: bridge.browserExtractToWindow,
    browserInjectToMain: bridge.browserInjectToMain,
  }),
}));

describe("BrowserPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    layout.compact = false;
    clientCapabilities.nativeBrowserWebContents = true;
    useBrowserPanelStore.setState({
      residentTabs: [],
      tabs: [],
      groups: [],
      activeTabId: null,
      initialized: false,
      hostActiveTabId: null,
      activationIntent: null,
      extracted: false,
      bookmarks: [],
      bookmarkBarVisible: false,
      pickerActive: false,
      attentionTabId: null,
      automationActive: false,
    });
    useBrowserFindStore.setState({
      tabId: null,
      query: "",
      matchCase: false,
      matches: 0,
      currentIndex: -1,
      openToken: 0,
    });
    usePanelStore.setState({
      browserPanelOpen: false,
      browserOverlayOpen: false,
      browserOverlayMaximized: false,
    });
  });

  it("renders the empty state when there are no tabs", () => {
    const { getByText } = render(<BrowserPanel visible />);
    expect(getByText("No browser tab open")).toBeTruthy();
  });

  it("opens the default home page with ifEmpty when opening a clear initialized browser", async () => {
    useBrowserPanelStore.getState().setState({ tabs: [], activeTabId: null });

    await act(async () => {
      render(<BrowserPanel visible />);
    });

    expect(bridge.browserCreateTab).toHaveBeenCalledTimes(1);
    expect(bridge.browserCreateTab).toHaveBeenCalledWith({
      url: "https://duckduckgo.com",
      activate: true,
      ifEmpty: true,
    });
  });

  it("does not open a default home page when the browser already has a linked tab or is offscreen", () => {
    useBrowserPanelStore.getState().setState({ tabs: [], activeTabId: null });
    const { unmount } = render(<BrowserPanel visible offscreen />);
    expect(bridge.browserCreateTab).not.toHaveBeenCalled();
    unmount();

    useBrowserPanelStore.getState().setState({
      tabs: [
        {
          tabId: "tab-link",
          url: "https://example.com/linked",
          title: "Linked",
          loading: false,
          canGoBack: false,
          canGoForward: false,
        },
      ],
      activeTabId: "tab-link",
    });
    const { getByTestId } = render(<BrowserPanel visible />);
    expect(bridge.browserCreateTab).not.toHaveBeenCalled();

    // Explicit user "+" new-tab requests stay unconditional (no ifEmpty).
    fireEvent.click(getByTestId("browser-new-tab-btn"));
    expect(bridge.browserCreateTab).toHaveBeenCalledWith({
      url: "https://duckduckgo.com",
      activate: true,
    });
  });

  it("does not seed a default tab while an optimistic close is in flight", () => {
    const tab = {
      tabId: "tab-closing",
      url: "https://example.com/closing",
      title: "Closing",
      loading: false,
      canGoBack: false,
      canGoForward: false,
    };
    useBrowserPanelStore.setState({
      initialized: true,
      tabs: [],
      residentTabs: [tab],
      activeTabId: null,
    });

    render(<BrowserPanel visible />);
    expect(bridge.browserCreateTab).not.toHaveBeenCalled();

    act(() => {
      useBrowserPanelStore.getState().setState({ tabs: [], activeTabId: null });
    });
    expect(bridge.browserCreateTab).not.toHaveBeenCalled();
  });

  it("keeps an emulated preview in the guest viewport without replacing the webview", () => {
    useBrowserPanelStore.getState().setState({
      activeTabId: "tab-1",
      tabs: [
        {
          tabId: "tab-1",
          url: "https://example.com",
          title: "Example",
          loading: false,
          canGoBack: false,
          canGoForward: false,
          deviceEmulation: {
            width: 800,
            height: 600,
            scale: 0.75,
            deviceScaleFactor: 1,
            mobile: false,
            touch: false,
          },
        },
      ],
    });
    const { container, getByTestId } = render(<BrowserPanel visible />);
    const guest = container.querySelector("webview")!;
    const viewport = guest.parentElement!;
    expect(viewport).toHaveStyle({ width: "600px", height: "450px", margin: "24px auto" });
    fireEvent.click(getByTestId("browser-preview"));
    expect(container.querySelector("webview")).toBe(guest);
    expect(guest).toHaveStyle({ visibility: "hidden" });
    expect(viewport.querySelector("img")).toBeTruthy();
    expect(viewport).toHaveStyle({ width: "600px", height: "450px", margin: "24px auto" });
    expect(viewport.parentElement).toHaveStyle({ display: "block" });
  });

  it("retains the exact native webview while closing is pending or refused", async () => {
    const tab = {
      tabId: "custody",
      url: "https://example.test",
      title: "Resident",
      loading: false,
      canGoBack: false,
      canGoForward: false,
    };
    useBrowserPanelStore.getState().setState({ tabs: [tab], activeTabId: tab.tabId });
    const { container } = render(<BrowserPanel visible />);
    const webview = container.querySelector("webview");
    let reject!: (error: Error) => void;
    act(() =>
      editBrowserPresentation(
        { kind: "close", tabId: tab.tabId },
        () =>
          new Promise<void>((_resolve, refuse) => {
            reject = refuse;
          }),
      ),
    );
    expect(useBrowserPanelStore.getState().tabs).toEqual([]);
    expect(container.querySelector("webview")).toBe(webview);
    expect((webview!.parentElement!.parentElement as HTMLElement).style.display).toBe("none");
    await act(async () => {
      reject(new Error("refused"));
      await Promise.resolve();
    });
    expect(container.querySelector("webview")).toBe(webview);
    expect((webview!.parentElement!.parentElement as HTMLElement).style.display).toBe("block");
    act(() => useBrowserPanelStore.getState().setState({ tabs: [], activeTabId: null }));
    expect(container.querySelector("webview")).toBeNull();
  });

  it("renders a <webview> per tab and hides inactive ones", () => {
    useBrowserPanelStore.getState().setState({
      tabs: [
        {
          tabId: "tab-1",
          url: "https://example.com/",
          title: "Example",
          loading: false,
          canGoBack: false,
          canGoForward: false,
        },
        {
          tabId: "tab-2",
          url: "https://example.org/",
          title: "Other",
          loading: false,
          canGoBack: false,
          canGoForward: false,
        },
      ],
      activeTabId: "tab-1",
    });
    const { container } = render(<BrowserPanel visible />);
    const webviews = container.querySelectorAll("webview");
    expect(webviews).toHaveLength(2);
    expect(webviews[0]?.getAttribute("partition")).toBe("persist:lightcode-browser");
    expect(webviews[0]?.getAttribute("allowpopups")).toBe("true");
    expect((webviews[0]!.parentElement!.parentElement as HTMLElement).style.display).toBe("block");
    expect((webviews[1]!.parentElement!.parentElement as HTMLElement).style.display).toBe("none");
  });

  it("does not mount webviews for internal browser pages", () => {
    useBrowserPanelStore.getState().setState({
      tabs: [
        {
          tabId: "tab-1",
          url: "https://example.com/",
          title: "Example",
          loading: false,
          canGoBack: false,
          canGoForward: false,
        },
        {
          tabId: "downloads",
          url: "poracode://downloads",
          title: "Downloads",
          loading: false,
          canGoBack: false,
          canGoForward: false,
          internalPage: "downloads",
        },
      ],
      activeTabId: "downloads",
    });

    const { container } = render(<BrowserPanel visible />);
    const webviews = container.querySelectorAll("webview");
    expect(webviews).toHaveLength(1);
    expect(webviews[0]?.getAttribute("data-tab-id")).toBe("tab-1");
  });

  it("renders the remote mirror instead of Electron webviews in a browser client", () => {
    clientCapabilities.nativeBrowserWebContents = false;
    useBrowserPanelStore.getState().setState({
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

    const { container, getByRole } = render(<BrowserPanel visible />);

    expect(container.querySelector("webview")).toBeNull();
    expect(getByRole("application", { name: "Browser" })).toBeTruthy();
  });

  it("moves browser controls below the viewport in compact layout", () => {
    layout.compact = true;
    useBrowserPanelStore.getState().setState({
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

    const { container, getByTestId } = render(<BrowserPanel visible />);
    const viewport = container.querySelector("webview")?.closest(".flex-1");
    const controls = container.querySelector("[data-mobile-browser-chrome]");

    expect(controls).toBeTruthy();
    expect(viewport?.nextElementSibling).toBe(controls);
    expect(controls?.contains(getByTestId("browser-toolbar"))).toBe(true);
    expect(controls?.contains(getByTestId("browser-tab-strip"))).toBe(true);
  });

  it("updates tab group membership from browser state", () => {
    const tab = {
      tabId: "tab-1",
      url: "https://example.com/",
      title: "Example",
      loading: false,
      canGoBack: false,
      canGoForward: false,
    };

    act(() => {
      useBrowserPanelStore.getState().setState({
        tabs: [tab],
        activeTabId: "tab-1",
      });
    });
    expect(useBrowserPanelStore.getState().tabs[0]?.groupId).toBeUndefined();

    act(() => {
      useBrowserPanelStore.getState().setState({
        tabs: [{ ...tab, groupId: "group-1" }],
        activeTabId: "tab-1",
        groups: [{ id: "group-1", title: "Group", color: "purple", collapsed: false }],
      });
    });

    expect(useBrowserPanelStore.getState().tabs[0]?.groupId).toBe("group-1");
  });

  it("clears optional tab state when a full tab update omits it", () => {
    const tab = {
      tabId: "tab-1",
      url: "https://example.com/",
      title: "Example",
      loading: false,
      canGoBack: false,
      canGoForward: false,
    };
    useBrowserPanelStore.getState().setState({
      tabs: [
        {
          ...tab,
          internalPage: "downloads",
          deviceEmulation: {
            width: 1280,
            height: 720,
            deviceScaleFactor: 1,
            scale: 0.75,
            mobile: false,
            touch: false,
          },
        },
      ],
      activeTabId: "tab-1",
    });

    act(() => useBrowserPanelStore.getState().upsertTab(tab));

    expect(useBrowserPanelStore.getState().tabs[0]).toEqual(tab);
  });

  it("keeps the same webview mounted when browser panel goes fullscreen", () => {
    useBrowserPanelStore.getState().setState({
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
    usePanelStore.setState({
      browserPanelOpen: true,
      browserOverlayOpen: false,
      browserOverlayMaximized: false,
    });
    const { container } = render(<BrowserPanel visible />);
    const webview = container.querySelector("webview");

    act(() => {
      usePanelStore.setState({
        browserOverlayOpen: true,
        browserOverlayMaximized: true,
      });
    });

    expect(container.querySelector("webview")).toBe(webview);
  });

  it("focuses the browser when its overlay opens", () => {
    useBrowserPanelStore.getState().setState({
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
    const { container } = render(<BrowserPanel visible />);
    const outside = document.createElement("input");
    document.body.append(outside);
    outside.focus();

    act(() => usePanelStore.setState({ browserOverlayOpen: true }));

    expect(document.activeElement).toBe(container.querySelector("[data-poracode-browser]"));
    outside.remove();
  });

  it("focuses the standalone browser window on mount", () => {
    const outside = document.createElement("input");
    document.body.append(outside);
    outside.focus();

    const { container } = render(<BrowserPanel visible surface="window" />);

    expect(document.activeElement).toBe(container.querySelector("[data-poracode-browser]"));
    outside.remove();
  });

  it("keeps the same webview mounted when device emulation changes", () => {
    const tab = {
      tabId: "tab-1",
      url: "https://example.com/",
      title: "Example",
      loading: false,
      canGoBack: false,
      canGoForward: false,
    };
    useBrowserPanelStore.getState().setState({ tabs: [tab], activeTabId: "tab-1" });
    const { container } = render(<BrowserPanel visible />);
    const webview = container.querySelector("webview");

    act(() => {
      useBrowserPanelStore.getState().setState({
        tabs: [
          {
            ...tab,
            deviceEmulation: {
              width: 833,
              height: 970,
              deviceScaleFactor: 1,
              scale: 1,
              mobile: false,
              touch: false,
              preset: "Responsive",
            },
          },
        ],
        activeTabId: "tab-1",
      });
    });

    expect(container.querySelector("webview")).toBe(webview);
    expect((webview!.parentElement as HTMLElement).style.width).toBe("833px");
    expect((webview!.parentElement as HTMLElement).style.height).toBe("970px");
  });

  it("resizes an emulated viewport without remounting its webview", async () => {
    const emulation = {
      width: 833,
      height: 970,
      deviceScaleFactor: 1,
      scale: 0.5,
      mobile: false,
      touch: false,
      preset: "Responsive",
    };
    useBrowserPanelStore.getState().setState({
      tabs: [
        {
          tabId: "tab-1",
          url: "https://example.com/",
          title: "Example",
          loading: false,
          canGoBack: false,
          canGoForward: false,
          deviceEmulation: emulation,
        },
      ],
      activeTabId: "tab-1",
    });
    const { container, getByRole } = render(<BrowserPanel visible />);
    const webview = container.querySelector("webview");
    const viewport = webview?.parentElement as HTMLElement;

    fireEvent.pointerDown(getByRole("button", { name: "Resize viewport" }), {
      // jsdom's only active pointer; it rejects capture for any other id.
      pointerId: 1,
      clientX: 100,
      clientY: 100,
    });
    expect((webview as HTMLElement).style.pointerEvents).toBe("none");
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 150, clientY: 125 });

    await waitFor(() => {
      expect(viewport.style.width).toBe("466.5px");
      expect(viewport.style.height).toBe("510px");
    });
    expect(container.querySelector("webview")).toBe(webview);

    fireEvent.pointerUp(window, { pointerId: 1 });
    expect((webview as HTMLElement).style.pointerEvents).toBe("auto");
    expect(bridge.browserSetDeviceEmulation).toHaveBeenLastCalledWith({
      tabId: "tab-1",
      emulation: { ...emulation, width: 933, height: 1020 },
    });
  });

  it("stops an emulated viewport drag when the webview unmounts", () => {
    useBrowserPanelStore.getState().setState({
      tabs: [
        {
          tabId: "tab-1",
          url: "https://example.com/",
          title: "Example",
          loading: false,
          canGoBack: false,
          canGoForward: false,
          deviceEmulation: {
            width: 833,
            height: 970,
            deviceScaleFactor: 1,
            scale: 1,
            mobile: false,
            touch: false,
          },
        },
      ],
      activeTabId: "tab-1",
    });
    const { getByRole, unmount } = render(<BrowserPanel visible />);

    fireEvent.pointerDown(getByRole("button", { name: "Resize viewport" }), {
      // jsdom's only active pointer; it rejects capture for any other id.
      pointerId: 1,
      clientX: 100,
      clientY: 100,
    });
    unmount();
    bridge.browserSetDeviceEmulation.mockClear();
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 150, clientY: 150 });
    fireEvent.pointerUp(window, { pointerId: 1 });

    expect(bridge.browserSetDeviceEmulation).not.toHaveBeenCalled();
  });

  it("attaches the right-panel webview contents to the browser tab", () => {
    useBrowserPanelStore.getState().setState({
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
    const { container } = render(<BrowserPanel visible />);
    const webview = container.querySelector("webview") as HTMLElement & {
      getWebContentsId(): number;
    };
    webview.getWebContentsId = vi.fn<() => number>().mockReturnValue(42);

    fireEvent(webview, new Event("dom-ready"));

    expect(bridge.browserAttachWebContents).toHaveBeenCalledWith({
      tabId: "tab-1",
      webContentsId: 42,
    });
  });

  it("reattaches a mounted webview when it becomes visible again", () => {
    useBrowserPanelStore.getState().setState({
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
    const { container, rerender } = render(<BrowserPanel visible={false} />);
    const webview = container.querySelector("webview") as HTMLElement & {
      getWebContentsId(): number;
    };
    webview.getWebContentsId = vi.fn<() => number>().mockReturnValue(42);
    bridge.browserAttachWebContents.mockClear();

    rerender(<BrowserPanel visible />);

    expect(bridge.browserAttachWebContents).toHaveBeenCalledWith({
      tabId: "tab-1",
      webContentsId: 42,
    });
  });

  it("routes browser panel reload shortcuts to the active tab in order", async () => {
    useBrowserPanelStore.getState().setState({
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
    const { container } = render(<BrowserPanel visible />);
    const panel = container.firstElementChild as HTMLElement;

    fireEvent.keyDown(panel, { key: "r", ctrlKey: true });
    expect(bridge.browserReload).toHaveBeenCalledWith({ tabId: "tab-1" });

    await act(async () => {
      fireEvent.keyDown(panel, { key: "R", ctrlKey: true, shiftKey: true });
    });
    expect(bridge.browserHardReload).toHaveBeenCalledWith({ tabId: "tab-1" });

    await act(async () => {
      fireEvent.keyDown(panel, { key: "F5" });
    });
    expect(bridge.browserReload).toHaveBeenCalledTimes(2);

    await act(async () => {
      fireEvent.keyDown(panel, { key: "F5", shiftKey: true });
    });
    expect(bridge.browserHardReload).toHaveBeenCalledTimes(2);
  });

  it("opens Find in page from the panel shortcut", () => {
    useBrowserPanelStore.getState().setState({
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
    const { container, getByRole } = render(<BrowserPanel visible />);

    fireEvent.keyDown(container.querySelector("[data-poracode-browser]")!, {
      key: "f",
      ctrlKey: true,
    });

    expect(getByRole("textbox", { name: "Find in page" })).toBeTruthy();
  });

  it("does not treat Ctrl+Alt chords as Find or Print shortcuts", () => {
    useBrowserPanelStore.getState().setState({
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
    const { container, queryByRole } = render(<BrowserPanel visible />);
    const panel = container.querySelector("[data-poracode-browser]")!;

    fireEvent.keyDown(panel, { key: "f", ctrlKey: true, altKey: true });
    fireEvent.keyDown(panel, { key: "p", ctrlKey: true, altKey: true });

    expect(queryByRole("textbox", { name: "Find in page" })).toBeNull();
    expect(bridge.browserPrint).not.toHaveBeenCalled();
  });

  it("moves the overlay browser to a separate window", () => {
    usePanelStore.setState({
      browserOverlayOpen: true,
      browserOverlayMaximized: true,
    });
    const { getByTitle } = render(<BrowserPanel visible />);

    fireEvent.click(getByTitle("Move browser to window"));

    expect(bridge.browserExtractToWindow).toHaveBeenCalledOnce();
  });

  it("moves the separate browser window back into the main window", () => {
    const { getByTitle } = render(<BrowserPanel visible surface="window" />);

    fireEvent.click(getByTitle("Move browser back to main window"));

    expect(bridge.browserInjectToMain).toHaveBeenCalledOnce();
  });
});

describe("drawing on a page", () => {
  const image = { src: "data:image/png;base64,AA==" };
  const drawn = addCanvasMark(EMPTY_CANVAS_HISTORY, {
    kind: "pen",
    color: "#ef4444",
    width: 4,
    points: [{ x: 1, y: 1 }],
  });
  const tab = (tabId: string) => ({
    tabId,
    url: `https://${tabId}.test`,
    title: tabId,
    loading: false,
    canGoBack: false,
    canGoForward: false,
  });
  const store = () => useBrowserCanvasStore.getState();
  const canvas = () => screen.queryByTestId("page-canvas");
  const showTab = (activeTabId: string) =>
    act(() =>
      useBrowserPanelStore.getState().setState({ tabs: [tab("a"), tab("b")], activeTabId }),
    );

  beforeEach(() => {
    vi.clearAllMocks();
    layout.compact = false;
    clientCapabilities.nativeBrowserWebContents = true;
    useBrowserCanvasStore.setState({ canvases: {} });
    useBrowserPanelStore.setState({ hostActiveTabId: null, activationIntent: null });
    usePanelStore.setState({ browserOverlayOpen: false, mobileUtilityPage: null });
    showTab("a");
  });

  it("opens from the toolbar and closes an untouched page at once", () => {
    render(<BrowserPanel visible />);
    fireEvent.click(screen.getByRole("button", { name: "Draw" }));
    expect(openCanvas).toHaveBeenCalledOnce();
    act(() => store().open("a", { image, displayScale: 1 }));
    expect(canvas()).toBeInTheDocument();
    const toggle = screen.getByRole("button", { name: "Draw" });
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(toggle);
    expect(canvas()).toBeNull();
    // The panel keeps the keyboard once the focused tool is gone.
    expect(screen.getByRole("group", { name: "Browser" })).toHaveFocus();
  });

  it("asks before a drawing is lost, whichever way it is left", async () => {
    render(<BrowserPanel visible />);
    act(() => {
      store().open("a", { image, displayScale: 1 });
      store().setHistory("a", drawn);
    });
    for (const leave of [
      () => fireEvent.click(screen.getByRole("button", { name: "Draw" })),
      () => fireEvent.click(screen.getByRole("button", { name: "Stop" })),
      () => fireEvent.keyDown(document.body, { key: "Escape" }),
    ]) {
      leave();
      fireEvent.click(await screen.findByRole("button", { name: "Keep drawing" }));
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      expect(canvas()).toBeInTheDocument();
    }
    fireEvent.keyDown(document.body, { key: "Escape" });
    fireEvent.click(await screen.findByRole("button", { name: "Discard drawing" }));
    expect(canvas()).toBeNull();
  });

  it("asks first even when the browser was enlarged after the drawing began", async () => {
    const closeOverlay = vi.fn<() => void>();
    /** As in BrowserHost: the overlay takes Escape from the moment it opens. */
    function Host() {
      const overlayOpen = usePanelStore((state) => state.browserOverlayOpen);
      useLayoutEffect(
        () => (overlayOpen ? pushEscapeHandler(closeOverlay) : undefined),
        [overlayOpen],
      );
      return <BrowserPanel visible />;
    }
    render(<Host />);
    act(() => {
      store().open("a", { image, displayScale: 1 });
      store().setHistory("a", drawn);
    });
    act(() => usePanelStore.setState({ browserOverlayOpen: true }));
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(await screen.findByRole("button", { name: "Keep drawing" })).toBeInTheDocument();
    expect(closeOverlay).not.toHaveBeenCalled();
  });

  it("leaves Escape to its own text field and to what is beside the browser", () => {
    render(
      <>
        <input aria-label="Composer" />
        <BrowserPanel visible />
      </>,
    );
    act(() => store().open("a", { image, displayScale: 1 }));
    for (const name of ["Comment", "Composer"]) {
      const field = screen.getByRole("textbox", { name });
      act(() => field.focus());
      expect(fireEvent.keyDown(field, { key: "Escape" })).toBe(true);
      expect(canvas()).toBeInTheDocument();
    }
  });

  it("keeps a drawing on its own tab and drops it with the tab", () => {
    render(<BrowserPanel visible />);
    act(() => {
      store().open("a", { image, displayScale: 1 });
      store().setHistory("a", drawn);
    });
    showTab("b");
    expect(canvas()).toBeNull();
    showTab("a");
    expect(canvas()).toBeInTheDocument();
    expect(store().canvases["a"]!.history).toBe(drawn);
    // The host is reconnecting: its tabs are not known, which is not the same as closed.
    act(() => useBrowserPanelStore.getState().resetOwner());
    expect(store().canvases["a"]).toBeDefined();
    act(() => useBrowserPanelStore.getState().setState({ tabs: [tab("b")], activeTabId: "b" }));
    expect(store().canvases).toEqual({});
  });

  it("keeps the page's shortcuts and bars from changing it unseen", () => {
    useBrowserPanelStore.setState({ bookmarkBarVisible: true });
    render(<BrowserPanel visible />);
    act(() => store().open("a", { image, displayScale: 1 }));
    const panel = screen.getByRole("group", { name: "Browser" });
    for (const key of ["r", "f", "p"])
      expect(fireEvent.keyDown(panel, { key, metaKey: true })).toBe(false);
    for (const key of ["f", "p"])
      expect(fireEvent.keyDown(panel, { key, ctrlKey: true, altKey: true })).toBe(true);
    expect(document.querySelector('webview[data-tab-id="a"]')).toHaveAttribute("tabindex", "-1");
    expect(bridge.browserReload).not.toHaveBeenCalled();
    expect(bridge.browserPrint).not.toHaveBeenCalled();
    expect(useBrowserFindStore.getState().tabId).toBeNull();
    expect(screen.getByText(/No bookmarks yet/).closest("[inert]")).not.toBeNull();
    act(() => store().close("a"));
    expect(screen.getByText(/No bookmarks yet/).closest("[inert]")).toBeNull();
  });

  it("is not mounted off screen, hidden, or in a browser window of its own", () => {
    act(() => store().open("a", { image, displayScale: 1 }));
    const { rerender } = render(<BrowserPanel visible offscreen />);
    expect(canvas()).toBeNull();
    rerender(<BrowserPanel visible={false} />);
    expect(canvas()).toBeNull();
    rerender(<BrowserPanel visible surface="window" />);
    expect(canvas()).toBeNull();
    expect(screen.queryByRole("button", { name: "Draw" })).toBeNull();
    rerender(<BrowserPanel visible />);
    expect(canvas()).toBeInTheDocument();
  });

  it("confirms attaching only while the browser covers the composer", () => {
    const success = vi.spyOn(toast, "success").mockReturnValue("toast");
    render(<BrowserPanel visible />);
    for (const [browserOverlayOpen, confirmations] of [
      [false, 0],
      [true, 1],
    ] as const) {
      act(() => {
        usePanelStore.setState({ browserOverlayOpen });
        store().open("a", { image, displayScale: 1 });
      });
      fireEvent.click(screen.getByRole("button", { name: "Attach" }));
      expect(canvas()).toBeNull();
      expect(success).toHaveBeenCalledTimes(confirmations);
    }
    success.mockRestore();
  });

  it("goes back to the thread after attaching on a phone, which shows one of the two", () => {
    layout.compact = true;
    clientCapabilities.nativeBrowserWebContents = false;
    useAppStore.setState({ view: { kind: "draft", projectId: "project-1" } as never });
    usePanelStore.setState({ mobileUtilityPage: "browser" });
    render(<BrowserPanel visible />);
    act(() => store().open("a", { image }));
    expect(canvas()).toHaveAttribute("data-away", "true");
    fireEvent.click(screen.getByRole("button", { name: "Attach" }));
    expect(canvas()).toBeNull();
    expect(usePanelStore.getState().mobileUtilityPage).toBeNull();
  });
});

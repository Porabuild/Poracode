import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { BrowserEvent, BrowserState } from "@/shared/ipc";
import { useBrowserPanelStore } from "@/renderer/state/browserPanelStore";
import { useBrowserSync } from "./useBrowserSync";

const bridge = vi.hoisted(() => ({
  browserGetState: vi.fn<() => Promise<BrowserState>>(),
  onBrowserEvent: vi.fn<(listener: (event: BrowserEvent) => void) => () => void>(),
}));
vi.mock("@/renderer/bridge", () => ({ readBridge: () => ({ ...bridge, windowKind: "main" }) }));
vi.mock("@/renderer/state/remoteServersStore", () => ({
  selectBrowserPanelAvailable: () => true,
  useRemoteServersStore: () => true,
}));
const panelStore = vi.hoisted(() => ({
  browserPanelOpen: false,
  setRightPanelTab: vi.fn<(tab: string) => void>(),
  setBrowserOverlayMaximized: vi.fn<(maximized: boolean) => void>(),
  setBrowserOverlayOpen: vi.fn<(open: boolean) => void>(),
  setBrowserPanelOpen: vi.fn<(open: boolean) => void>(),
  openBrowserPanel: vi.fn<() => void>(),
}));
vi.mock("@/renderer/state/panelStore", () => ({
  selectAnyObstructingOverlayOpen: () => false,
  usePanelStore: { getState: () => panelStore },
}));

it("does not let a delayed startup read replace a newer browser event", async () => {
  let accept!: (state: BrowserState) => void;
  let receive!: (event: BrowserEvent) => void;
  bridge.browserGetState.mockImplementation(
    () =>
      new Promise((resolve) => {
        accept = resolve;
      }),
  );
  bridge.onBrowserEvent.mockImplementation((listener) => {
    receive = listener;
    return () => {};
  });
  useBrowserPanelStore.setState({
    tabs: [],
    activeTabId: null,
    initialized: false,
    activationIntent: null,
  });
  const { unmount } = renderHook(useBrowserSync);
  const tab = {
    tabId: "new",
    title: "new",
    url: "about:blank",
    loading: false,
    canGoBack: false,
    canGoForward: false,
    devToolsOpen: false,
  };
  act(() => receive({ type: "state", state: { tabs: [tab], activeTabId: "new" } }));
  await act(async () => accept({ tabs: [], activeTabId: null }));
  expect(useBrowserPanelStore.getState().activeTabId).toBe("new");
  expect(useBrowserPanelStore.getState().initialized).toBe(true);
  unmount();
});

it("opens the non-maximized overlay drawer when open-panel requests drawer mode", () => {
  let receive!: (event: BrowserEvent) => void;
  bridge.browserGetState.mockResolvedValue({ tabs: [], activeTabId: null });
  bridge.onBrowserEvent.mockImplementation((listener) => {
    receive = listener;
    return () => {};
  });
  panelStore.browserPanelOpen = false;
  panelStore.setRightPanelTab.mockClear();
  panelStore.setBrowserOverlayMaximized.mockClear();
  panelStore.setBrowserOverlayOpen.mockClear();
  panelStore.openBrowserPanel.mockClear();

  const { unmount } = renderHook(useBrowserSync);
  act(() => receive({ type: "open-panel", mode: "drawer" }));

  expect(panelStore.setBrowserOverlayMaximized).toHaveBeenCalledWith(false);
  expect(panelStore.setBrowserOverlayOpen).toHaveBeenCalledWith(true);
  expect(panelStore.openBrowserPanel).not.toHaveBeenCalled();
  unmount();
});

it("dismisses browser panel and overlay when host confirms closing the last optimistically closed tab", () => {
  let receive!: (event: BrowserEvent) => void;
  bridge.browserGetState.mockResolvedValue({ tabs: [], activeTabId: null });
  bridge.onBrowserEvent.mockImplementation((listener) => {
    receive = listener;
    return () => {};
  });
  panelStore.setBrowserOverlayOpen.mockClear();
  panelStore.setBrowserPanelOpen.mockClear();
  useBrowserPanelStore.setState({
    initialized: true,
    tabs: [],
    residentTabs: [
      {
        tabId: "closing-tab",
        title: "Closing",
        url: "https://example.com",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      },
    ],
    activeTabId: null,
  });

  const { unmount } = renderHook(useBrowserSync);
  act(() => receive({ type: "state", state: { tabs: [], activeTabId: null } }));

  expect(panelStore.setBrowserOverlayOpen).toHaveBeenCalledWith(false);
  expect(panelStore.setBrowserPanelOpen).toHaveBeenCalledWith(false);
  unmount();
});

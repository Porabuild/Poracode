import { createElement } from "react";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PaneVisibility } from "@/renderer/paneVisibility";
import { useAppStore } from "@/renderer/state/appStore";
import { useDevTerminalStore } from "@/renderer/state/devTerminalStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import {
  consumeTopMobileBackHandler,
  resetMobileBackHandlersForTest,
  useMobileBackHandler,
} from "@/renderer/components/common/mobileSheetStack";
import { createAppStorePartializer } from "@/renderer/state/appStorePersistence";
import { navigateBackMobilePage, useMobilePageHistory } from "./mobilePageHistory";

const runtimeFlags = vi.hoisted(() => ({
  browser: false,
  compact: true,
}));

vi.mock("@/renderer/clientRuntime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/renderer/clientRuntime")>();
  return {
    ...actual,
    isBrowserClientRuntime: () => runtimeFlags.browser,
  };
});

vi.mock("@/renderer/adaptiveLayout", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/renderer/adaptiveLayout")>();
  return {
    ...actual,
    isCompactLayoutViewport: () => runtimeFlags.compact,
  };
});

function makeThread(id: string) {
  return {
    id,
    projectId: "proj-1",
    title: `Thread ${id}`,
    agentKind: "claude" as const,
    config: { model: "claude-sonnet-4-6" },
    status: "idle" as const,
    attention: "none" as const,
    canResumeWithConfig: false,
    starred: false,
    archived: false,
    done: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function resetStores() {
  resetMobileBackHandlersForTest();
  usePanelStore.setState({
    mobileUtilityPage: null,
    settingsOpen: false,
    settingsSection: null,
    gitOverlayOpen: false,
    pullRequestsOverlayOpen: false,
    prReviewContext: null,
    subAgentPanelContext: null,
    subAgentHistoryStack: [],
    subAgentPanelOpen: false,
    projectSettingsId: null,
    projectSettingsSection: null,
    githubActionsContext: null,
    gitReviewContext: null,
    filesPanelContext: null,
  });
  useAppStore.setState({
    view: { kind: "home" },
    focusedPaneId: null,
    threads: [makeThread("thread-1"), makeThread("thread-2")],
  });
}

let cleanupSimulatedHistory: (() => void) | null = null;

function installSimulatedHistory(): {
  push: ReturnType<typeof vi.spyOn>;
  replace: ReturnType<typeof vi.spyOn>;
  back: ReturnType<typeof vi.spyOn>;
  go: ReturnType<typeof vi.spyOn>;
  swipeBack: () => void;
  forward: () => void;
  entries: () => unknown[];
} {
  const stack: unknown[] = [window.history.state];
  let index = 0;

  const replace = vi.spyOn(window.history, "replaceState").mockImplementation((state) => {
    stack[index] = state;
  });
  const push = vi.spyOn(window.history, "pushState").mockImplementation((state) => {
    stack.splice(index + 1);
    stack.push(state);
    index = stack.length - 1;
  });
  const goTo = (delta: number) => {
    const nextIndex = Math.max(0, Math.min(stack.length - 1, index + delta));
    if (nextIndex === index) return;
    index = nextIndex;
  };
  const back = vi.spyOn(window.history, "back").mockImplementation(() => {
    goTo(-1);
  });
  const go = vi.spyOn(window.history, "go").mockImplementation((delta?: number) => {
    goTo(delta ?? 0);
  });

  // Ensure window.history.state reads the current simulated slot.
  const origDescriptor = Object.getOwnPropertyDescriptor(History.prototype, "state");
  vi.spyOn(window.history, "state", "get").mockImplementation(() => stack[index]);

  const swipeBack = () => {
    if (index === 0) return;
    index -= 1;
    window.dispatchEvent(new PopStateEvent("popstate", { state: stack[index] }));
  };
  const forward = () => {
    if (index >= stack.length - 1) return;
    index += 1;
    window.dispatchEvent(new PopStateEvent("popstate", { state: stack[index] }));
  };

  cleanupSimulatedHistory?.();
  cleanupSimulatedHistory = () => {
    if (origDescriptor) {
      Object.defineProperty(window.history, "state", origDescriptor);
    }
  };

  return {
    push,
    replace,
    back,
    go,
    swipeBack,
    forward,
    entries: () => [...stack],
  };
}

beforeEach(() => {
  runtimeFlags.browser = false;
  runtimeFlags.compact = true;
  resetStores();
  window.history.replaceState(null, "");
});

afterEach(() => {
  cleanupSimulatedHistory?.();
  cleanupSimulatedHistory = null;
  vi.restoreAllMocks();
  resetStores();
  window.history.replaceState(null, "");
});

describe("cold start, canonical history, back button, and browser swipe-back", () => {
  it("resets stale history entries and opens Home on cold start / reload in compact browser mode", () => {
    runtimeFlags.browser = true;
    runtimeFlags.compact = true;
    window.history.replaceState({ __poracodeMobilePage: { page: "settings" } }, "");
    useAppStore.setState({
      view: { kind: "thread", panes: ["thread-1"] },
      focusedPaneId: "thread-1",
    });
    usePanelStore.setState({ mobileUtilityPage: "settings", settingsOpen: true });

    const partial = createAppStorePartializer()(useAppStore.getState());
    expect(partial.view).toEqual({ kind: "home" });

    const sim = installSimulatedHistory();
    renderHook(() => useMobilePageHistory(true));

    expect(useAppStore.getState().view).toEqual({ kind: "home" });
    expect(usePanelStore.getState().mobileUtilityPage).toBeNull();
    expect(usePanelStore.getState().settingsOpen).toBe(false);
    expect(sim.push).not.toHaveBeenCalled();
    expect(sim.replace).toHaveBeenCalledTimes(1);
    expect(sim.entries()).toHaveLength(1);
    expect((sim.entries()[0] as Record<string, unknown>).__poracodeMobilePage).toBeUndefined();
    expect((sim.entries()[0] as Record<string, unknown>).__poracodeMobileNav).toMatchObject({
      depth: 0,
    });
  });

  it("preserves explicit push-notification /thread/<id> deep links on launch", () => {
    runtimeFlags.browser = true;
    window.history.replaceState(null, "", "/thread/thread-1");
    useAppStore.setState({
      view: { kind: "thread", panes: ["thread-1"] },
      focusedPaneId: "thread-1",
    });

    const sim = installSimulatedHistory();
    renderHook(() => useMobilePageHistory(true));

    expect(useAppStore.getState().view).toMatchObject({ kind: "thread", panes: ["thread-1"] });
    expect(sim.entries()).toHaveLength(2);
    expect((sim.entries()[1] as Record<string, unknown>).__poracodeMobileNav).toMatchObject({
      depth: 1,
    });

    sim.replace.mockRestore();
    window.history.replaceState(null, "", "/");
  });

  it("replaces history on lateral thread switching so swipe-back returns straight to Home", async () => {
    const sim = installSimulatedHistory();
    renderHook(() => useMobilePageHistory(true));

    await act(async () => {
      useAppStore.getState().openThread("thread-1");
    });
    expect(sim.entries()).toHaveLength(2);

    // Lateral switch from thread-1 to thread-2 replaces depth 1 rather than pushing a third slot.
    await act(async () => {
      useAppStore.getState().openThread("thread-2");
    });
    expect(sim.entries()).toHaveLength(2);
    expect(sim.push).toHaveBeenCalledTimes(1);

    // Single swipe-back returns directly to Home instead of thread-1.
    await act(async () => {
      sim.swipeBack();
    });
    expect(useAppStore.getState().view).toEqual({ kind: "home" });
  });

  it("steps deterministically through sheet -> utility page -> thread -> Home on swipe-back and ignores forward", async () => {
    const sim = installSimulatedHistory();
    let sheetOpen = true;
    const closeSheet = vi.fn<() => void>(() => {
      sheetOpen = false;
    });

    const { rerender } = renderHook(
      ({ sheet }: { sheet: boolean }) => {
        useMobilePageHistory(true);
        useMobileBackHandler(sheet, closeSheet);
      },
      { initialProps: { sheet: false } },
    );

    await act(async () => {
      useAppStore.getState().openThread("thread-1");
    });
    await act(async () => {
      usePanelStore.getState().openMobileUtilityPage("notes");
    });
    rerender({ sheet: true });

    expect(sim.entries()).toHaveLength(4); // Home(0) -> Thread(1) -> Notes(2) -> Sheet(3)

    // Swipe back dismisses the sheet cleanly, keeping Notes open.
    await act(async () => {
      sim.swipeBack();
    });
    expect(closeSheet).toHaveBeenCalledTimes(1);
    rerender({ sheet: sheetOpen });
    expect(usePanelStore.getState().mobileUtilityPage).toBe("notes");

    // Browser forward does not reopen dismissed overlay state.
    await act(async () => {
      sim.forward();
    });
    expect(sim.go).toHaveBeenCalled();

    // Next swipe back closes Notes and lands on Thread.
    await act(async () => {
      sim.swipeBack();
    });
    expect(usePanelStore.getState().mobileUtilityPage).toBeNull();
    expect(useAppStore.getState().view).toMatchObject({ kind: "thread", panes: ["thread-1"] });

    // Final swipe back closes Thread and lands on Home.
    await act(async () => {
      sim.swipeBack();
    });
    expect(useAppStore.getState().view).toEqual({ kind: "home" });

    // At root Home, navigateBackMobilePage returns false and never calls window.history.back().
    sim.back.mockClear();
    expect(navigateBackMobilePage()).toBe(false);
    expect(sim.back).not.toHaveBeenCalled();
  });

  it("synchronizes in-app Back closing of workspace without leaving orphan history entries", async () => {
    const sim = installSimulatedHistory();
    renderHook(() => useMobilePageHistory(true));

    await act(async () => {
      useAppStore.getState().openThread("thread-1");
    });
    await act(async () => {
      usePanelStore.setState({
        gitReviewContext: { projectId: "proj-1" },
        mobileUtilityPage: "workspace",
      });
    });
    expect(sim.push).toHaveBeenCalledTimes(2);

    await act(async () => {
      expect(navigateBackMobilePage()).toBe(true);
    });
    expect(usePanelStore.getState()).toMatchObject({
      mobileUtilityPage: null,
      gitReviewContext: null,
      filesPanelContext: null,
    });
    expect(sim.push).toHaveBeenCalledTimes(2);
    expect(sim.back).toHaveBeenCalledTimes(1);
  });

  it("closes dev terminal state when backing out of the terminal utility page", async () => {
    useDevTerminalStore.setState({ isOpen: true });
    const closePanel = vi.spyOn(useDevTerminalStore.getState(), "closePanel");
    usePanelStore.setState({ mobileUtilityPage: "terminal" });

    expect(navigateBackMobilePage()).toBe(true);
    expect(closePanel).toHaveBeenCalledTimes(1);
    expect(usePanelStore.getState().mobileUtilityPage).toBeNull();
  });

  it("pops nested subagents step by step before leaving the subagent page", async () => {
    const sim = installSimulatedHistory();
    renderHook(() => useMobilePageHistory(true));

    await act(async () => {
      useAppStore.getState().openThread("thread-1");
      usePanelStore
        .getState()
        .setSubAgentPanelContext({ threadId: "thread-1", parentItemId: "agent-1" });
      usePanelStore.getState().openMobileUtilityPage("subagent");
    });
    await act(async () => {
      usePanelStore
        .getState()
        .pushSubAgentPanelContext({ threadId: "thread-1", parentItemId: "agent-2" });
    });
    expect(usePanelStore.getState().subAgentHistoryStack).toHaveLength(1);
    expect(sim.entries()).toHaveLength(4);

    await act(async () => {
      sim.swipeBack();
    });
    expect(usePanelStore.getState()).toMatchObject({
      mobileUtilityPage: "subagent",
      subAgentPanelContext: { threadId: "thread-1", parentItemId: "agent-1" },
      subAgentHistoryStack: [],
    });

    await act(async () => {
      sim.swipeBack();
    });
    expect(usePanelStore.getState()).toMatchObject({
      mobileUtilityPage: null,
      subAgentPanelContext: null,
    });
  });

  it("re-pushes history slot if a back handler vetoes dismissal (e.g. unsaved file cancel)", async () => {
    const sim = installSimulatedHistory();
    const veto = vi.fn<() => boolean>(() => false);
    renderHook(() => {
      useMobilePageHistory(true);
      useMobileBackHandler(true, veto);
    });

    await act(async () => {
      sim.swipeBack();
    });
    expect(veto).toHaveBeenCalledTimes(1);
    expect(sim.push.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("walks multi-step popstate back history cleanly without phantom pushState or extra history.back calls", async () => {
    const sim = installSimulatedHistory();
    renderHook(() => useMobilePageHistory(true));

    await act(async () => {
      useAppStore.getState().openThread("thread-1");
    });
    await act(async () => {
      usePanelStore.setState({
        gitReviewContext: { projectId: "proj-1" },
        mobileUtilityPage: "workspace",
      });
    });
    expect(sim.entries()).toHaveLength(3);

    sim.push.mockClear();
    sim.back.mockClear();

    await act(async () => {
      sim.swipeBack();
    });
    expect(usePanelStore.getState().mobileUtilityPage).toBeNull();
    expect(useAppStore.getState().view).toMatchObject({ kind: "thread", panes: ["thread-1"] });

    await act(async () => {
      sim.swipeBack();
    });
    expect(useAppStore.getState().view).toEqual({ kind: "home" });
    expect(sim.push).not.toHaveBeenCalled();
    expect(sim.back).not.toHaveBeenCalled();
  });

  it("does not wedge navigation after a cold-start browser reset when opening a thread next", async () => {
    runtimeFlags.browser = true;
    runtimeFlags.compact = true;
    window.history.replaceState({ __poracodeMobilePage: { page: "settings" } }, "");
    useAppStore.setState({
      view: { kind: "thread", panes: ["thread-1"] },
      focusedPaneId: "thread-1",
    });
    const sim = installSimulatedHistory();
    renderHook(() => useMobilePageHistory(true));

    expect(useAppStore.getState().view).toEqual({ kind: "home" });
    expect(sim.entries()).toHaveLength(1);

    await act(async () => {
      useAppStore.getState().openThread("thread-2");
    });
    expect(useAppStore.getState().view).toMatchObject({ kind: "thread", panes: ["thread-2"] });
    expect(sim.entries()).toHaveLength(2);
    expect(sim.push).toHaveBeenCalledTimes(1);
  });

  it("ignores delayed stale popstate after a new route push displaces programmatic history.back", async () => {
    const sim = installSimulatedHistory();
    renderHook(() => useMobilePageHistory(true));

    await act(async () => {
      useAppStore.getState().openThread("thread-1");
    });
    await act(async () => {
      usePanelStore.getState().openMobileUtilityPage("notes");
    });

    // Simulate in-flight programmatic back displaced before popstate completes.
    await act(async () => {
      expect(navigateBackMobilePage()).toBe(true);
      usePanelStore.getState().openMobileUtilityPage("settings");
    });

    expect(usePanelStore.getState().mobileUtilityPage).toBe("settings");
    const depthOneState = sim.entries()[1];
    await act(async () => {
      window.dispatchEvent(new PopStateEvent("popstate", { state: depthOneState }));
    });
    // Displacing push prevents an orphan programmatic back decrement from popping settings unexpectedly,
    // while normal user swipe-back from settings still lands cleanly on thread-1.
    expect(useAppStore.getState().view).toMatchObject({ kind: "thread", panes: ["thread-1"] });
  });

  it("skips hidden-pane back handlers while allowing respectPaneVisibility: false overlays", () => {
    const hiddenHandler = vi.fn<() => void>();
    const portalSheetHandler = vi.fn<() => void>();

    const hiddenHook = renderHook(() => useMobileBackHandler(true, hiddenHandler), {
      wrapper: ({ children }) => createElement(PaneVisibility, { value: false }, children),
    });

    expect(consumeTopMobileBackHandler()).toBe(false);
    expect(hiddenHandler).not.toHaveBeenCalled();

    const portalHook = renderHook(
      () => useMobileBackHandler(true, portalSheetHandler, 1, { respectPaneVisibility: false }),
      {
        wrapper: ({ children }) => createElement(PaneVisibility, { value: false }, children),
      },
    );

    expect(consumeTopMobileBackHandler()).toBe(true);
    expect(portalSheetHandler).toHaveBeenCalledTimes(1);
    expect(hiddenHandler).not.toHaveBeenCalled();

    portalHook.unmount();
    hiddenHook.unmount();
  });
});

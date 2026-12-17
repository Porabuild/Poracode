import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ElectronHostBridge } from "@/shared/clientRuntime";
import {
  initializeAdaptiveLayout,
  resetAdaptiveLayoutForTest,
  useCompactLayout,
} from "./adaptiveLayout";

function installMatchMedia(initial: boolean) {
  let matches = initial;
  const listeners = new Set<(event: MediaQueryListEvent) => void>();
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      media: query,
      get matches() {
        return matches;
      },
      onchange: null,
      addEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) => {
        listeners.add(listener);
      },
      removeEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) => {
        listeners.delete(listener);
      },
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => true,
    })),
  );
  return (next: boolean, notify = true) => {
    matches = next;
    if (!notify) return;
    const event = { matches: next } as MediaQueryListEvent;
    for (const listener of listeners) listener(event);
  };
}

afterEach(() => {
  resetAdaptiveLayoutForTest();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  window.history.replaceState(null, "", "/");
  Reflect.deleteProperty(window, "poracodeHost");
  document.documentElement.removeAttribute("data-compact-layout");
  document.documentElement.removeAttribute("data-coarse-input");
});

describe("adaptive layout", () => {
  it("switches between desktop and compact presentation without remounting", () => {
    const setMatches = installMatchMedia(false);
    const { result } = renderHook(() => useCompactLayout());
    expect(result.current).toBe(false);

    act(() => setMatches(true));
    expect(result.current).toBe(true);

    act(() => setMatches(false));
    expect(result.current).toBe(false);
  });

  it("keeps narrow Electron windows on the desktop presentation", () => {
    installMatchMedia(true);
    window.poracodeHost = {} as ElectronHostBridge;

    const { result } = renderHook(() => useCompactLayout());

    expect(result.current).toBe(false);
  });

  it.each(["extension-build", "sidebar-preview"])(
    "keeps %s desktop menus and controls at narrow widths and after resizing",
    (surface) => {
      const setMatches = installMatchMedia(true);
      if (surface === "extension-build") {
        vi.stubEnv("VITE_PORACODE_BUILD_TARGET", "extension");
      } else {
        window.history.replaceState(null, "", "/?surface=chat-sidebar");
      }
      initializeAdaptiveLayout();
      const { result } = renderHook(() => useCompactLayout());
      expect(result.current).toBe(false);
      expect(document.documentElement).not.toHaveAttribute("data-compact-layout");

      act(() => setMatches(false));
      act(() => setMatches(true));
      expect(result.current).toBe(false);
      expect(document.documentElement).not.toHaveAttribute("data-compact-layout");
    },
  );

  it("recovers the shared document and React layout after a missed viewport event", () => {
    const setMatches = installMatchMedia(true);
    initializeAdaptiveLayout();
    const { result } = renderHook(() => useCompactLayout());

    expect(result.current).toBe(true);
    expect(document.documentElement).toHaveAttribute("data-compact-layout");

    setMatches(false, false);
    act(() => {
      window.dispatchEvent(new PageTransitionEvent("pageshow"));
    });

    expect(result.current).toBe(false);
    expect(document.documentElement).not.toHaveAttribute("data-compact-layout");
  });

  it("waits until a backgrounded PWA is visible before sampling its viewport", () => {
    const setMatches = installMatchMedia(true);
    initializeAdaptiveLayout();
    const { result } = renderHook(() => useCompactLayout());
    const visibility = vi.spyOn(document, "visibilityState", "get");

    setMatches(false, false);
    visibility.mockReturnValue("hidden");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(result.current).toBe(true);
    expect(document.documentElement).toHaveAttribute("data-compact-layout");

    visibility.mockReturnValue("visible");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(result.current).toBe(false);
    expect(document.documentElement).not.toHaveAttribute("data-compact-layout");

    visibility.mockRestore();
  });

  it("skips redundant visualViewport DOM writes and clears keyboard vars when closed", () => {
    installMatchMedia(true);
    let vvHeight = 844;
    let vvOffsetTop = 0;
    const vvListeners = new Map<string, Set<() => void>>();
    vi.stubGlobal("innerHeight", 844);
    vi.stubGlobal("visualViewport", {
      get height() {
        return vvHeight;
      },
      get offsetTop() {
        return vvOffsetTop;
      },
      addEventListener: (type: string, cb: () => void) => {
        if (!vvListeners.has(type)) vvListeners.set(type, new Set());
        vvListeners.get(type)!.add(cb);
      },
      removeEventListener: (type: string, cb: () => void) => {
        vvListeners.get(type)?.delete(cb);
      },
    });
    const emitVv = (type: "resize" | "scroll") => {
      for (const cb of vvListeners.get(type) ?? []) cb();
    };

    initializeAdaptiveLayout();
    const root = document.documentElement;
    expect(root).not.toHaveAttribute("data-visual-keyboard-open");
    expect(root.style.getPropertyValue("--m-visual-viewport-height")).toBe("");
    expect(root.style.getPropertyValue("--m-visual-viewport-top")).toBe("");

    const setAttrSpy = vi.spyOn(root, "setAttribute");
    const setPropSpy = vi.spyOn(root.style, "setProperty");

    // Duplicate resize with keyboard closed performs zero DOM writes.
    act(() => emitVv("resize"));
    expect(setAttrSpy).not.toHaveBeenCalled();
    expect(setPropSpy).not.toHaveBeenCalled();

    // Open soft keyboard: sets attribute and viewport vars once.
    vvHeight = 520;
    vvOffsetTop = 36;
    act(() => emitVv("resize"));
    expect(root).toHaveAttribute("data-visual-keyboard-open");
    expect(root.style.getPropertyValue("--m-visual-viewport-height")).toBe("520px");
    expect(root.style.getPropertyValue("--m-visual-viewport-top")).toBe("36px");

    setAttrSpy.mockClear();
    setPropSpy.mockClear();
    // Duplicate scroll with unchanged metrics skips writes.
    act(() => emitVv("scroll"));
    expect(setAttrSpy).not.toHaveBeenCalled();
    expect(setPropSpy).not.toHaveBeenCalled();

    // Close soft keyboard: clears attribute and viewport vars.
    vvHeight = 844;
    vvOffsetTop = 0;
    act(() => emitVv("resize"));
    expect(root).not.toHaveAttribute("data-visual-keyboard-open");
    expect(root.style.getPropertyValue("--m-visual-viewport-height")).toBe("");
    expect(root.style.getPropertyValue("--m-visual-viewport-top")).toBe("");

    setAttrSpy.mockRestore();
    setPropSpy.mockRestore();
  });
});

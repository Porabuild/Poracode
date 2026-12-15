import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const chromeMock = vi.hoisted(() => ({ rightChrome: false }));

vi.mock("@/renderer/components/layout/windowChrome", () => ({
  hasRightWindowChrome: () => chromeMock.rightChrome,
}));

import { useResizablePanels } from "./useResizablePanels";

function stubRefs() {
  const nullRef = { current: null };
  return {
    sidebarRef: nullRef,
    panelRef: nullRef,
    panelInnerRef: nullRef,
    gitPanelRef: nullRef,
    gitPanelInnerRef: nullRef,
    mainRef: nullRef,
    overlayRef: nullRef,
  };
}

describe("useResizablePanels", () => {
  afterEach(() => {
    chromeMock.rightChrome = false;
    window.localStorage.clear();
  });

  it("uses roomier 520/480 clean-profile defaults", () => {
    const { result } = renderHook(() => useResizablePanels(stubRefs()));
    expect(result.current.panelWidth).toBe(520);
    expect(result.current.gitPanelWidth).toBe(480);
  });

  it("enforces and persists the 376px minimum when right window chrome is active while keeping 320/280 elsewhere", () => {
    chromeMock.rightChrome = false;
    window.localStorage.setItem("poracode-panel-width", "320");
    window.localStorage.setItem("poracode-git-panel-width", "280");
    const nonRight = renderHook(() => useResizablePanels(stubRefs()));
    expect(nonRight.result.current.panelWidth).toBe(320);
    expect(nonRight.result.current.gitPanelWidth).toBe(280);
    act(() => {
      nonRight.result.current.updatePanelWidth(200);
      nonRight.result.current.updateGitPanelWidth(200);
    });
    expect(nonRight.result.current.panelWidth).toBe(320);
    expect(nonRight.result.current.gitPanelWidth).toBe(280);
    nonRight.unmount();

    chromeMock.rightChrome = true;
    window.localStorage.setItem("poracode-panel-width", "320");
    window.localStorage.setItem("poracode-git-panel-width", "280");
    const rightChrome = renderHook(() => useResizablePanels(stubRefs()));
    expect(rightChrome.result.current.panelWidth).toBe(376);
    expect(rightChrome.result.current.gitPanelWidth).toBe(376);
    expect(window.localStorage.getItem("poracode-panel-width")).toBe("376");
    expect(window.localStorage.getItem("poracode-git-panel-width")).toBe("376");

    act(() => {
      rightChrome.result.current.updatePanelWidth(300);
      rightChrome.result.current.updateGitPanelWidth(250);
    });
    expect(rightChrome.result.current.panelWidth).toBe(376);
    expect(rightChrome.result.current.gitPanelWidth).toBe(376);

    act(() => {
      rightChrome.result.current.handlePanelResizeKeyDown({
        key: "ArrowRight",
        preventDefault: vi.fn<() => void>(),
      } as unknown as React.KeyboardEvent<HTMLDivElement>);
      rightChrome.result.current.handleGitPanelResizeKeyDown({
        key: "ArrowRight",
        preventDefault: vi.fn<() => void>(),
      } as unknown as React.KeyboardEvent<HTMLDivElement>);
    });
    expect(rightChrome.result.current.panelWidth).toBe(376);
    expect(rightChrome.result.current.gitPanelWidth).toBe(376);
  });
});

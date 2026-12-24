import { act, render } from "@testing-library/react";
import { useCallback, useLayoutEffect, useRef, type CSSProperties } from "react";
import type { LegendListRef } from "@legendapp/list/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "@/renderer/state/appStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { removeRootCatalogThreads } from "@/renderer/state/managedRootCatalog/rootCatalogRows";
import type { ChatTimelineEntry } from "../chatPaneSelectors";
import {
  clearTimelineMeasurementCache,
  readTimelineMeasurements,
  writeTimelineMeasurements,
} from "./timelineMeasurementCache";
import { useTimelineMeasurements } from "./useTimelineMeasurements";

const entries: ChatTimelineEntry[] = [{ kind: "item", id: "stable" }];
const observations: { target: Element; callback: ResizeObserverCallback }[] = [];
let oldFontSize: number;
beforeEach(() => {
  observations.length = 0;
  clearTimelineMeasurementCache();
  oldFontSize = useSharedSettings.getState().guiChatFontSize;
  useAppStore.setState({
    threads: [],
    view: { kind: "home" },
    runtimeItemsByIdByThread: {
      t: { stable: { id: "stable", type: "assistant_message", state: "completed", streams: {} } },
    },
  });
  useAppStore.getState().createThread({
    threadId: "t",
    projectId: "project",
    agentKind: "test-agent",
    config: { model: "auto" },
    prompt: "Measurement owner",
    focus: false,
    suppressHostCreateIntent: true,
  });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(target: Element) {
        observations.push({ target, callback: this.callback });
      }
      disconnect() {}
    },
  );
});
afterEach(() => {
  act(() => useSharedSettings.setState({ guiChatFontSize: oldFontSize }));
  vi.unstubAllGlobals();
});

function fixture(width: number, font = "14px", sizes = new Map([["stable", 184]]), enabled = true) {
  const readSizes = vi.fn<() => { sizes: Map<string, number> }>(() => ({ sizes }));
  const setItemSize = vi.fn<(key: string, size: { height: number; width: number }) => void>();
  const list = { getState: readSizes, setItemSize } as unknown as LegendListRef;
  const controller: { snapshot?: () => void; element?: HTMLDivElement } = {};
  function Harness({
    currentWidth,
    currentFont,
    items,
  }: {
    currentWidth: number;
    currentFont: string;
    items: readonly ChatTimelineEntry[];
  }) {
    const widthRef = useRef(currentWidth);
    const entriesRef = useRef(items);
    const listRef = useRef<LegendListRef | null>(list);
    const scrollElementRef = useRef<HTMLDivElement | null>(null);
    useLayoutEffect(() => {
      widthRef.current = currentWidth;
      entriesRef.current = items;
    });
    const bind = useCallback((element: HTMLDivElement | null) => {
      scrollElementRef.current = element;
      if (element)
        Object.defineProperty(element, "clientWidth", {
          configurable: true,
          get: () => widthRef.current,
        });
    }, []);
    const snapshot = useTimelineMeasurements({
      threadId: "t",
      hasItems: items.length > 0,
      entriesRef,
      listRef,
      scrollElementRef,
      enabled,
    });
    useLayoutEffect(() => {
      controller.element = scrollElementRef.current!;
      controller.snapshot = () => snapshot(list, scrollElementRef.current!);
    });
    return <div ref={bind} style={{ "--lc-chat-font-size": currentFont } as CSSProperties} />;
  }
  const view = render(<Harness currentWidth={width} currentFont={font} items={entries} />);
  return {
    ...controller,
    setItemSize,
    readSizes,
    view,
    rerender: (w: number, f = font, items = entries) =>
      view.rerender(<Harness currentWidth={w} currentFont={f} items={items} />),
    snapshot: () => controller.snapshot!(),
    resize: () =>
      act(() => {
        for (const observation of observations.filter((o) => o.target === controller.element))
          observation.callback(
            [
              {
                target: controller.element,
                contentRect: { width: controller.element!.clientWidth },
              } as unknown as ResizeObserverEntry,
            ],
            {} as ResizeObserver,
          );
      }),
  };
}

describe("timeline measurement lifecycle", () => {
  it("restores at the first usable width and admits that restoration only once", () => {
    writeTimelineMeasurements("t", "500:14px", [{ key: "stable", index: 0, size: 184 }]);
    const f = fixture(0, "14px", new Map());
    expect(f.setItemSize).not.toHaveBeenCalled();
    f.rerender(500);
    f.resize();
    expect(f.setItemSize).toHaveBeenCalledExactlyOnceWith("stable", { height: 184, width: 500 });
    f.resize();
    expect(f.setItemSize).toHaveBeenCalledTimes(1);
  });

  it("keeps current measurements when a late restore includes their rows", () => {
    writeTimelineMeasurements("t", "500:14px", [
      { key: "stable", index: 0, size: 890 },
      { key: "unmeasured", index: 1, size: 96 },
    ]);
    const f = fixture(0, "14px", new Map([["stable", 71]]));
    f.rerender(500, "14px", [...entries, { kind: "item", id: "unmeasured" }]);
    f.resize();
    expect(f.setItemSize).toHaveBeenCalledExactlyOnceWith("unmeasured", { height: 96, width: 500 });
  });

  it("does not read the layout signature on structural transcript updates", () => {
    const f = fixture(500);
    const computedStyle = vi.spyOn(window, "getComputedStyle");
    f.rerender(500, "14px", [...entries, { kind: "item", id: "next" }]);
    expect(computedStyle).not.toHaveBeenCalled();
    computedStyle.mockRestore();
  });
  it("does not save old offscreen heights under a resized layout signature", () => {
    const f = fixture(500);
    f.rerender(300);
    f.resize();
    f.snapshot();
    expect(readTimelineMeasurements("t", "300:14px")).toEqual([]);
    f.rerender(500);
    f.resize();
    f.snapshot();
    expect(readTimelineMeasurements("t", "500:14px")).toEqual([]);
  });
  it("invalidates snapshots after a font-only change without viewport notification", () => {
    const f = fixture(500);
    f.snapshot();
    expect(readTimelineMeasurements("t", "500:14px")).toHaveLength(1);
    f.rerender(500, "18px");
    act(() => useSharedSettings.setState({ guiChatFontSize: oldFontSize === 18 ? 17 : 18 }));
    f.snapshot();
    expect(readTimelineMeasurements("t", "500:18px")).toEqual([]);
  });
  it("does not save the expandable row of an image the answer embeds", () => {
    const png =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const read = (id: string, path: string) => ({
      id,
      type: "dynamic_tool_call" as const,
      state: "completed" as const,
      streams: {},
      payload: { name: "Read", args: { file_path: path }, status: "success", images: [png] },
    });
    const answer = {
      id: "stable",
      type: "assistant_message" as const,
      state: "completed" as const,
      streams: { assistant_text: "![Shown](/w/shown.png)" },
    };
    useAppStore.setState({
      runtimeItemIdsByThread: { t: ["other", "shown", "stable"] },
      runtimeItemsByIdByThread: {
        t: {
          other: read("other", "/w/other.png"),
          shown: read("shown", "/w/shown.png"),
          stable: answer,
        },
      },
      runtimeStructuralVersionByThread: { t: 1 },
    });
    const sizes = new Map([
      ["other", 300],
      ["shown", 400],
      ["stable", 184],
    ]);
    const pane = fixture(700, "14px", sizes);
    pane.rerender(700, "14px", [
      { kind: "item", id: "other" },
      { kind: "item", id: "shown" },
      { kind: "item", id: "stable" },
    ]);
    pane.snapshot();
    const saved = JSON.stringify(readTimelineMeasurements("t", "700:14px"));
    expect(saved).toContain("other");
    expect(saved).not.toContain("shown");
  });

  it("clears the previous snapshot when its stable item is no longer present", () => {
    const f = fixture(500);
    f.snapshot();
    expect(readTimelineMeasurements("t", "500:14px")).toHaveLength(1);
    f.rerender(500, "14px", [{ kind: "item", id: "new-running" }]);
    f.snapshot();
    expect(readTimelineMeasurements("t", "500:14px")).toEqual([]);
  });

  it("keeps close and remount reuse while the owning thread remains", () => {
    const first = fixture(500);
    first.snapshot();
    first.view.unmount();
    expect(readTimelineMeasurements("t", "500:14px")).toHaveLength(1);

    const second = fixture(500, "14px", new Map());
    expect(second.setItemSize).toHaveBeenCalledExactlyOnceWith("stable", {
      height: 184,
      width: 500,
    });
  });

  it("keeps the main snapshot when a delegated list detaches", () => {
    const main = fixture(500);
    main.snapshot();
    expect(readTimelineMeasurements("t", "500:14px")).toEqual([
      { key: "stable", index: 0, size: 184 },
    ]);

    const delegatedSizes = new Map<string, number>();
    const delegated = fixture(500, "14px", delegatedSizes, false);
    expect(delegated.setItemSize).not.toHaveBeenCalled();
    delegatedSizes.set("stable", 71);
    delegated.snapshot();
    delegated.view.unmount();

    expect(readTimelineMeasurements("t", "500:14px")).toEqual([
      { key: "stable", index: 0, size: 184 },
    ]);
  });

  it("retires confirmed catalog removal and does not resave its measurements", () => {
    const f = fixture(500);
    f.snapshot();
    expect(readTimelineMeasurements("t", "500:14px")).toHaveLength(1);
    act(() => removeRootCatalogThreads(["t"]));
    expect(useAppStore.getState().threads.some((thread) => thread.id === "t")).toBe(false);
    expect(useAppStore.getState().runtimeItemsByIdByThread.t).toBeUndefined();
    expect(readTimelineMeasurements("t", "500:14px")).toEqual([]);

    f.readSizes.mockClear();
    f.snapshot();
    expect(f.readSizes).not.toHaveBeenCalled();
    expect(readTimelineMeasurements("t", "500:14px")).toEqual([]);
  });

  it("does not treat an absent metadata row as confirmed snapshot retirement", () => {
    const f = fixture(500);
    f.snapshot();
    act(() => {
      useAppStore.setState({ threads: [] });
    });
    f.readSizes.mockClear();
    f.snapshot();

    expect(f.readSizes).not.toHaveBeenCalled();
    expect(readTimelineMeasurements("t", "500:14px")).toEqual([
      { key: "stable", index: 0, size: 184 },
    ]);
  });
});

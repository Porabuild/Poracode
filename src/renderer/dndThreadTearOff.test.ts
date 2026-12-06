// @vitest-environment node

import { describe, expect, it } from "vitest";
import type { DragSourceData } from "./dnd";
import {
  isPointerReleaseOutsideWindow,
  readDragWindowScreenBounds,
  resolveThreadTearOff,
  resolveThreadTearOffSource,
  type DragWindowScreenBounds,
} from "./dndThreadTearOff";

// The window's outer rectangle, including its native title bar.
const BOUNDS: DragWindowScreenBounds = { x: 120, y: 80, width: 1200, height: 800 };

function pointerEvent(
  type: "pointerdown" | "pointerup" | "pointercancel",
  overrides: Partial<PointerEvent> = {},
): PointerEvent {
  return {
    type,
    pointerType: "mouse",
    isPrimary: true,
    button: 0,
    clientX: 100,
    clientY: 100,
    screenX: 500,
    screenY: 300,
    ...overrides,
  } as PointerEvent;
}

function threadSource(threadId = "thread-1"): DragSourceData {
  return { type: "thread", threadId, projectId: "project-1" };
}

function paneSource(paneId: string): DragSourceData {
  return { type: "pane", paneId };
}

function tearOff(input: {
  source?: DragSourceData;
  canceled?: boolean;
  activatorEvent?: Event | null;
  endEvent?: Event | null;
  capability?: boolean;
  bounds?: DragWindowScreenBounds;
}) {
  return resolveThreadTearOff({
    source: input.source ?? threadSource(),
    canceled: input.canceled ?? false,
    activatorEvent:
      input.activatorEvent === undefined ? pointerEvent("pointerdown") : input.activatorEvent,
    endEvent:
      input.endEvent === undefined
        ? pointerEvent("pointerup", { screenX: 2000, screenY: 300 })
        : input.endEvent,
    capability: input.capability ?? true,
    bounds: input.bounds ?? BOUNDS,
  });
}

describe("resolveThreadTearOffSource", () => {
  it("resolves a sidebar thread and a real pane to their thread", () => {
    expect(resolveThreadTearOffSource(threadSource("thread-7"))).toEqual({ threadId: "thread-7" });
    expect(resolveThreadTearOffSource(paneSource("thread-9"))).toEqual({ threadId: "thread-9" });
  });

  it("refuses draft pane placeholders and every other drag source", () => {
    expect(resolveThreadTearOffSource(paneSource("draft:project-1#draft-1"))).toBeNull();
    expect(resolveThreadTearOffSource({ type: "project", projectId: "project-1" })).toBeNull();
    expect(resolveThreadTearOffSource({ type: "new-thread", projectId: "project-1" })).toBeNull();
    expect(resolveThreadTearOffSource({ type: "editor-tab", path: "src/app.ts" })).toBeNull();
    expect(resolveThreadTearOffSource({ type: "panel-tab", tab: "files" })).toBeNull();
    expect(resolveThreadTearOffSource(undefined)).toBeNull();
  });
});

describe("isPointerReleaseOutsideWindow", () => {
  it("keeps every release inside the outer window rectangle inside", () => {
    for (const [screenX, screenY] of [
      [120, 80],
      [1319, 879],
      [720, 480],
    ] as const) {
      expect(isPointerReleaseOutsideWindow({ screenX, screenY }, BOUNDS)).toBe(false);
    }
  });

  it("treats releases beyond the left, right, top and bottom as outside", () => {
    for (const [screenX, screenY] of [
      [119, 300],
      [1320, 300],
      [500, 79],
      [500, 880],
    ] as const) {
      expect(isPointerReleaseOutsideWindow({ screenX, screenY }, BOUNDS)).toBe(true);
    }
  });

  it("keeps a native title-bar release inside and a release above it outside", () => {
    // The title bar occupies the top of the outer rectangle.
    expect(isPointerReleaseOutsideWindow({ screenX: 500, screenY: 90 }, BOUNDS)).toBe(false);
    expect(isPointerReleaseOutsideWindow({ screenX: 500, screenY: 60 }, BOUNDS)).toBe(true);
    // Far above the window is still outside, not swallowed by a title-bar rule.
    expect(isPointerReleaseOutsideWindow({ screenX: 500, screenY: -900 }, BOUNDS)).toBe(true);
  });

  it("uses screen coordinates under page zoom instead of viewport-relative ones", () => {
    // Client coordinates are zoom-relative and would place both inside the
    // viewport; only the screen pair decides.
    const zoomed = { clientX: 10, clientY: 10, screenX: 1320, screenY: 300 };
    expect(isPointerReleaseOutsideWindow(zoomed, BOUNDS)).toBe(true);
    expect(isPointerReleaseOutsideWindow({ ...zoomed, screenX: 900, screenY: 300 }, BOUNDS)).toBe(
      false,
    );
  });

  it("reads screen-pixel window bounds", () => {
    expect(
      readDragWindowScreenBounds({
        screenX: 40,
        screenY: 60,
        outerWidth: 900,
        outerHeight: 700,
      } as Window),
    ).toEqual({ x: 40, y: 60, width: 900, height: 700 });
  });
});

describe("resolveThreadTearOff", () => {
  it("tears off a primary mouse release outside the source window", () => {
    expect(tearOff({})).toEqual({ threadId: "thread-1", detach: true });
    expect(tearOff({ source: paneSource("thread-3") })).toEqual({
      threadId: "thread-3",
      detach: true,
    });
  });

  it("keeps an inside release on the existing drop path", () => {
    expect(
      tearOff({ endEvent: pointerEvent("pointerup", { screenX: 500, screenY: 300 }) }),
    ).toBeNull();
    expect(
      tearOff({ endEvent: pointerEvent("pointerup", { screenX: 1319, screenY: 879 }) }),
    ).toBeNull();
  });

  it("rejects cancel, keyboard, touch, non-primary and secondary-button drags", () => {
    expect(tearOff({ canceled: true })).toBeNull();
    expect(
      tearOff({
        activatorEvent: { type: "keydown" } as KeyboardEvent,
        endEvent: { type: "keydown" } as KeyboardEvent,
      }),
    ).toBeNull();
    expect(
      tearOff({
        activatorEvent: pointerEvent("pointerdown", { pointerType: "touch" }),
      }),
    ).toBeNull();
    expect(
      tearOff({
        activatorEvent: pointerEvent("pointerdown", { isPrimary: false }),
      }),
    ).toBeNull();
    expect(
      tearOff({
        activatorEvent: pointerEvent("pointerdown", { button: 2 }),
        endEvent: pointerEvent("pointerup", { button: 2, screenX: 2000 }),
      }),
    ).toBeNull();
    expect(
      tearOff({
        endEvent: pointerEvent("pointercancel", { screenX: 2000 }),
      }),
    ).toBeNull();
    expect(
      tearOff({
        activatorEvent: { type: "pointerdown" } as PointerEvent,
        endEvent: pointerEvent("pointerup", { screenX: 2000 }),
      }),
    ).toBeNull();
  });

  it("requires the detach capability and a real thread source", () => {
    expect(tearOff({ capability: false })).toEqual({ threadId: "thread-1", detach: false });
    expect(tearOff({ source: paneSource("draft:project-1#draft-1") })).toBeNull();
    expect(
      tearOff({ source: { type: "pane", paneId: "thread-1", tearOffDisabled: true } }),
    ).toBeNull();
    expect(tearOff({ source: { type: "project", projectId: "project-1" } })).toBeNull();
  });
});

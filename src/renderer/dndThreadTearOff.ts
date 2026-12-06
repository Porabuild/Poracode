import { isDraftPaneId } from "@/shared/paneId";
import type { DragSourceData } from "./dnd";

/** The source thread resolved from a thread row or pane drag. */
export interface ThreadTearOffSource {
  threadId: string;
}

/** The thread a drag would move into its own window. */
export interface ThreadTearOff extends ThreadTearOffSource {
  /** The current surface can open a thread window; otherwise the outside release only cancels the drop. */
  detach: boolean;
}

/**
 * The source window's outer screen rectangle in CSS-pixel screen coordinates
 * (DIP). This includes the native title bar, unlike the client viewport.
 */
export interface DragWindowScreenBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function readDragWindowScreenBounds(win: Window = window): DragWindowScreenBounds {
  return {
    x: win.screenX,
    y: win.screenY,
    width: win.outerWidth,
    height: win.outerHeight,
  };
}

/** A sidebar thread row or a real thread pane, never a draft placeholder. */
export function resolveThreadTearOffSource(
  source: DragSourceData | undefined,
): ThreadTearOffSource | null {
  if (source?.type === "thread") return { threadId: source.threadId };
  if (source?.type === "pane" && !source.tearOffDisabled && !isDraftPaneId(source.paneId)) {
    return { threadId: source.paneId };
  }
  return null;
}

function isPrimaryNonTouchPointer(
  event: Event | null | undefined,
  expectedType: "pointerdown" | "pointermove" | "pointerup",
): event is PointerEvent {
  if (!event) return false;
  const pointer = event as Partial<PointerEvent>;
  if (pointer.type !== expectedType) return false;
  if (pointer.pointerType !== "mouse" && pointer.pointerType !== "pen") return false;
  if (pointer.isPrimary === false) return false;
  // PointerSensor's distance constraint reports the activating pointermove as
  // the operation's activator event; only a real pointerdown carries button 0.
  if (
    expectedType !== "pointermove" &&
    typeof pointer.button === "number" &&
    pointer.button !== 0
  ) {
    return false;
  }
  return true;
}

function hasScreenCoordinates(
  event: Event,
): event is PointerEvent & { screenX: number; screenY: number } {
  const pointer = event as Partial<PointerEvent>;
  return typeof pointer.screenX === "number" && typeof pointer.screenY === "number";
}

/**
 * The release left the window when its screen coordinates fall outside the
 * window's outer screen rectangle. Both sides are CSS-pixel screen units, so
 * page zoom and the native title bar cannot skew the comparison the way
 * viewport-relative client coordinates can. The title bar is inside the outer
 * rectangle; a release above it is outside.
 */
export function isPointerReleaseOutsideWindow(
  release: Pick<PointerEvent, "screenX" | "screenY">,
  bounds: DragWindowScreenBounds,
): boolean {
  return (
    release.screenX < bounds.x ||
    release.screenX >= bounds.x + bounds.width ||
    release.screenY < bounds.y ||
    release.screenY >= bounds.y + bounds.height
  );
}

/**
 * A tear-off is a non-cancelled primary mouse/pen release outside the window
 * that started a thread or pane drag, on a surface that can open a thread
 * window. The end event (not the last dragover target) decides: internal pane
 * and sidebar indicators can be stale once the pointer leaves the window.
 */
export function resolveThreadTearOff(input: {
  source: DragSourceData | undefined;
  canceled: boolean;
  activatorEvent: Event | null | undefined;
  endEvent: Event | null | undefined;
  capability: boolean;
  bounds: DragWindowScreenBounds;
}): ThreadTearOff | null {
  if (input.canceled) return null;
  const source = resolveThreadTearOffSource(input.source);
  if (!source) return null;
  // KeyboardSensor starts and ends with KeyboardEvents, and Escape/pointer
  // cancel arrive as canceled ends. Both fail these checks before coordinates
  // are consulted.
  const activator =
    isPrimaryNonTouchPointer(input.activatorEvent, "pointerdown") ||
    isPrimaryNonTouchPointer(input.activatorEvent, "pointermove");
  if (!activator) return null;
  if (!isPrimaryNonTouchPointer(input.endEvent, "pointerup")) return null;
  if (!hasScreenCoordinates(input.endEvent)) return null;
  if (!isPointerReleaseOutsideWindow(input.endEvent, input.bounds)) return null;
  return { ...source, detach: input.capability };
}

import { useContext, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { PaneVisibility } from "@/renderer/paneVisibility";

let nextSheetLayerId = 0;
let sheetLayers: number[] = [];
const sheetLayerListeners = new Set<() => void>();
type MobileSheetLayerState = "base" | "base-covered" | "nested-covered" | "nested-top";

function emitSheetLayerChange(): void {
  for (const listener of sheetLayerListeners) listener();
}

function subscribeToSheetLayers(listener: () => void): () => void {
  sheetLayerListeners.add(listener);
  return () => sheetLayerListeners.delete(listener);
}

function readSheetLayerState(layerId: number): MobileSheetLayerState {
  const index = sheetLayers.indexOf(layerId);
  if (index < 0) return "base";
  const covered = index < sheetLayers.length - 1;
  if (index === 0) return covered ? "base-covered" : "base";
  return covered ? "nested-covered" : "nested-top";
}

/**
 * Registers a rendered mobile sheet in a shared visual stack.
 *
 * Portals preserve React context but not a dependable DOM hierarchy, so sheet
 * depth is tracked explicitly. A covered sheet remains mounted to preserve its
 * navigation state while the layer above it is open.
 */
export function useMobileSheetLayer(active = true): {
  readonly covered: boolean;
  readonly nested: boolean;
} {
  // Stable per-mount layer identity without a render-time ref write: the lazy
  // initializer mints the id once and it never changes for this hook instance.
  const [layerId] = useState(() => ++nextSheetLayerId);

  const layerState = useSyncExternalStore(
    subscribeToSheetLayers,
    () => readSheetLayerState(layerId),
    () => "base",
  );

  useLayoutEffect(() => {
    if (!active) return;
    sheetLayers = [...sheetLayers.filter((candidate) => candidate !== layerId), layerId];
    emitSheetLayerChange();
    return () => {
      const next = sheetLayers.filter((candidate) => candidate !== layerId);
      if (next.length === sheetLayers.length) return;
      sheetLayers = next;
      emitSheetLayerChange();
    };
  }, [active, layerId]);

  return {
    covered: active && (layerState === "base-covered" || layerState === "nested-covered"),
    nested: active && (layerState === "nested-covered" || layerState === "nested-top"),
  };
}

interface MobileBackHandlerEntry {
  readonly id: number;
  readonly depth: number;
  readonly onBack: () => boolean | void;
}

let nextBackHandlerId = 0;
let backHandlers: MobileBackHandlerEntry[] = [];
const backHandlerListeners = new Set<() => void>();

function emitBackStackChange(): void {
  for (const listener of backHandlerListeners) listener();
}

function subscribeToBackStack(listener: () => void): () => void {
  backHandlerListeners.add(listener);
  return () => backHandlerListeners.delete(listener);
}

function removeBackHandler(handlerId: number): void {
  const next = backHandlers.filter((entry) => entry.id !== handlerId);
  if (next.length !== backHandlers.length) {
    backHandlers = next;
    emitBackStackChange();
  }
}

/** Total canonical back steps held by mounted mobile sheets, modals, and sub-views. */
export function readMobileBackStackDepth(): number {
  let total = 0;
  for (const entry of backHandlers) {
    if (entry.depth > 0) total += entry.depth;
  }
  return total;
}

export function useMobileBackStackDepth(): number {
  return useSyncExternalStore(subscribeToBackStack, readMobileBackStackDepth, () => 0);
}

/**
 * Invokes the topmost registered mobile back handler. Returns `false` if no
 * handler is registered or if the topmost handler explicitly returned `false`
 * (for example, the user cancelled a dirty-buffer confirmation prompt).
 */
export function consumeTopMobileBackHandler(): boolean {
  const top = backHandlers[backHandlers.length - 1];
  if (!top) return false;
  return top.onBack() !== false;
}

/**
 * Registers an active transient mobile layer (BottomSheet, compact Modal,
 * expanded composer, or nested overlay page) into the canonical LIFO back
 * stack so both the in-app Back button and browser swipe-back dismiss it.
 */
export function useMobileBackHandler(
  active: boolean,
  onBack: () => boolean | void,
  depth = 1,
  options?: { readonly respectPaneVisibility?: boolean },
): void {
  const [handlerId] = useState(() => ++nextBackHandlerId);
  const onBackRef = useRef(onBack);
  const paneVisible = useContext(PaneVisibility);
  const visible = options?.respectPaneVisibility === false ? true : paneVisible;

  useLayoutEffect(() => {
    onBackRef.current = onBack;
  });

  useLayoutEffect(() => {
    const effectiveDepth = active && visible && depth > 0 ? depth : 0;
    if (effectiveDepth <= 0) {
      removeBackHandler(handlerId);
      return;
    }

    const existing = backHandlers.find((entry) => entry.id === handlerId);
    if (existing) {
      if (existing.depth === effectiveDepth) return;
      backHandlers = backHandlers.map((entry) =>
        entry.id === handlerId ? { ...entry, depth: effectiveDepth } : entry,
      );
      emitBackStackChange();
      return;
    }

    backHandlers = [
      ...backHandlers,
      { id: handlerId, depth: effectiveDepth, onBack: () => onBackRef.current() },
    ];
    emitBackStackChange();
  }, [active, visible, depth, handlerId]);

  useLayoutEffect(() => () => removeBackHandler(handlerId), [handlerId]);
}

export function resetMobileBackHandlersForTest(): void {
  backHandlers = [];
  sheetLayers = [];
  emitSheetLayerChange();
  emitBackStackChange();
}

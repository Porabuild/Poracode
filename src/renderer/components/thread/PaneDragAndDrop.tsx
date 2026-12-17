import { useCallback, useLayoutEffect, useRef, type ReactNode } from "react";
import { GripVertical } from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import { Draggable, Droppable } from "@dnd-kit/dom";
import { useDragDropManager } from "@dnd-kit/react";
import type { DragSourceData } from "@/renderer/dnd";
import { scheduleDetachedTransitionCleanup } from "@/renderer/utils/detachedTransitionCleanup";

/**
 * Registers a thread or draft pane as a dnd-kit pane drag source and drop
 * zone.
 *
 * GUI panes intentionally stay mounted across thread switches in the same
 * split slot (`pane-slot:<slotId>`), mutating `paneId` in place. Registering
 * dedicated `Draggable` / `Droppable` instances per `(manager, paneId)` avoids
 * `@dnd-kit`'s dynamic-id bug where mutating `entity.id` leaks reactive sensor
 * effects on each switch and causes unmount cleanup (which captures the
 * initial id) to leave the entity and its pane DOM subtree pinned in
 * `manager.registry`.
 *
 * `handleRendered` must be true exactly when the pane header attaches the
 * returned `dragHandleRef` to a rendered element. dnd-kit brands a draggable's
 * activator (`handle ?? element`) with `role="button"`, `tabindex`,
 * `aria-roledescription` and `aria-disabled`, and never removes those
 * attributes again — not when the element detaches, not when the draggable
 * unregisters. With no handle attached the activator falls back to the whole
 * pane element, which would expose the entire thread — composer included — as
 * one disabled button in the accessibility tree. So whenever no handle will be
 * rendered (compact layouts, detached or chat-only surfaces, the
 * unavailable-worktree placeholder), the draggable leaves both `element` and
 * `handle` unset: it has no activator at all and no DOM is touched. A lone pane
 * on main desktop exposes the icon + title activator, and the pane stays
 * registered as a drop target in every state, so sidebar threads can be
 * dropped onto it.
 *
 * The header can also withdraw its activator temporarily (inline rename), so
 * the handle ref callback re-syncs the entity: while no handle element is
 * attached the pane element must not fall back to being the activator.
 */
export function usePaneDragAndDrop(input: {
  paneId: string;
  handleRendered: boolean;
  /** Hidden, chat-only and standalone-window panes never tear off. */
  tearOffDisabled?: boolean;
}) {
  const manager = useDragDropManager();
  const paneElementRef = useRef<HTMLDivElement>(null);
  const handleElementRef = useRef<Element | null>(null);
  const secondaryHandleElementRef = useRef<Element | null>(null);
  const draggableRef = useRef<Draggable | null>(null);
  const secondaryDraggableRef = useRef<{
    draggable: Draggable;
    unregister: ReturnType<Draggable["register"]>;
    manager: NonNullable<ReturnType<typeof useDragDropManager>>;
    paneId: string;
    tearOffDisabled: boolean | undefined;
  } | null>(null);
  const droppableRef = useRef<Droppable | null>(null);
  const handleRenderedRef = useRef(input.handleRendered);
  const paneConfigRef = useRef<{
    manager: ReturnType<typeof useDragDropManager>;
    paneId: string;
    tearOffDisabled: boolean | undefined;
  }>({
    manager,
    paneId: input.paneId,
    tearOffDisabled: input.tearOffDisabled,
  });

  // Keep the entity's activator in step with the DOM that is actually mounted.
  // A drivable pane with no attached handle must have both `element` and
  // `handle` unset, or dnd-kit falls back to branding the whole pane.
  const syncDraggable = useCallback(() => {
    const draggable = draggableRef.current;
    if (!draggable) {
      return;
    }
    const active = handleRenderedRef.current && handleElementRef.current !== null;
    draggable.disabled = !active;
    draggable.element = active ? (paneElementRef.current ?? undefined) : undefined;
    draggable.handle = active ? (handleElementRef.current ?? undefined) : undefined;
  }, []);

  const clearSecondaryDraggable = useCallback((scheduleCleanup = true) => {
    const existing = secondaryDraggableRef.current;
    if (!existing) return;
    secondaryDraggableRef.current = null;
    existing.unregister?.();
    existing.manager.registry.unregister(existing.draggable);
    existing.draggable.handle = undefined;
    existing.draggable.element = undefined;
    if (scheduleCleanup) scheduleDetachedTransitionCleanup();
  }, []);

  // Register a dedicated secondary draggable only while a scrolled prompt button
  // is mounted in the header so lone/title-only panes keep a single entity.
  const syncSecondaryDraggable = useCallback(() => {
    const {
      manager: activeManager,
      paneId: activePaneId,
      tearOffDisabled: activeTearOffDisabled,
    } = paneConfigRef.current;
    const secondaryHandle = secondaryHandleElementRef.current;
    const active = Boolean(activeManager && handleRenderedRef.current && secondaryHandle);
    const existing = secondaryDraggableRef.current;
    if (!active || !activeManager || !secondaryHandle) {
      clearSecondaryDraggable();
      return;
    }
    const paneElement = paneElementRef.current ?? undefined;
    if (
      existing &&
      existing.manager === activeManager &&
      existing.paneId === activePaneId &&
      existing.tearOffDisabled === activeTearOffDisabled
    ) {
      existing.draggable.disabled = false;
      existing.draggable.element = paneElement;
      existing.draggable.handle = secondaryHandle;
      return;
    }
    clearSecondaryDraggable();
    const paneData = {
      type: "pane",
      paneId: activePaneId,
      ...(activeTearOffDisabled ? { tearOffDisabled: true } : {}),
    } satisfies DragSourceData;
    const draggable = new Draggable(
      {
        id: `pane-prompt:${activePaneId}`,
        type: "pane",
        data: paneData,
        disabled: false,
        register: false,
      },
      activeManager,
    );
    draggable.element = paneElement;
    draggable.handle = secondaryHandle;
    const unregister = draggable.register();
    secondaryDraggableRef.current = {
      draggable,
      unregister,
      manager: activeManager,
      paneId: activePaneId,
      tearOffDisabled: activeTearOffDisabled,
    };
  }, [clearSecondaryDraggable]);

  useLayoutEffect(() => {
    paneConfigRef.current = {
      manager,
      paneId: input.paneId,
      tearOffDisabled: input.tearOffDisabled,
    };
    if (!manager) {
      return;
    }

    const paneId = input.paneId;
    const handleRendered = handleRenderedRef.current;
    const paneElement = paneElementRef.current ?? undefined;
    const handleElement = handleElementRef.current ?? undefined;
    const paneData = {
      type: "pane",
      paneId,
      ...(input.tearOffDisabled ? { tearOffDisabled: true } : {}),
    } satisfies DragSourceData;

    const draggable = new Draggable(
      {
        id: `pane:${paneId}`,
        type: "pane",
        data: paneData,
        disabled: !handleRendered,
        register: false,
      },
      manager,
    );
    draggable.element = handleRendered ? paneElement : undefined;
    draggable.handle = handleRendered ? handleElement : undefined;

    const droppable = new Droppable(
      {
        id: `pane-drop:${paneId}`,
        accept: ["pane", "thread", "new-thread"],
        data: { type: "pane-drop-zone", paneId },
        register: false,
      },
      manager,
    );
    droppable.element = paneElement;

    draggableRef.current = draggable;
    droppableRef.current = droppable;

    const unregisterDraggable = draggable.register();
    const unregisterDroppable = droppable.register();
    syncSecondaryDraggable();

    return () => {
      if (draggableRef.current === draggable) {
        draggableRef.current = null;
      }
      if (droppableRef.current === droppable) {
        droppableRef.current = null;
      }
      clearSecondaryDraggable(false);
      unregisterDraggable?.();
      unregisterDroppable?.();
      manager.registry.unregister(draggable);
      manager.registry.unregister(droppable);
      draggable.handle = undefined;
      draggable.element = undefined;
      droppable.element = undefined;
      droppable.proxy = undefined;
      scheduleDetachedTransitionCleanup();
    };
  }, [
    clearSecondaryDraggable,
    manager,
    input.paneId,
    input.tearOffDisabled,
    syncSecondaryDraggable,
  ]);

  useLayoutEffect(() => {
    handleRenderedRef.current = input.handleRendered;
    const droppable = droppableRef.current;
    if (droppable) {
      droppable.element = paneElementRef.current ?? undefined;
    }
    syncDraggable();
    syncSecondaryDraggable();
  });

  // Escape hatch: keep callback ref identity stable so React 19 does not
  // detach and re-brand the drag handle DOM node on unrelated re-renders.
  const dragHandleRef = useCallback(
    (element: Element | null) => {
      handleElementRef.current = element;
      syncDraggable();
    },
    [syncDraggable],
  );

  const secondaryDragHandleRef = useCallback(
    (element: Element | null) => {
      secondaryHandleElementRef.current = element;
      syncSecondaryDraggable();
    },
    [syncSecondaryDraggable],
  );

  return { paneElementRef, dragHandleRef, secondaryDragHandleRef };
}

/**
 * The pane header's single drag activator: it wraps only the provider status
 * icon and the title, so pointer presses anywhere on either start the pane
 * drag. The wrapper itself is the element dnd-kit brands, so it must stay a
 * leaf-level row around those two passive tooltip triggers — never the whole
 * title strip, whose header actions and rename input must remain ordinary
 * controls outside any draggable ancestor.
 *
 * dnd-kit never removes its activator attributes once written. Callers must
 * therefore give this wrapper a key that changes when `handleRef` appears or
 * disappears, so React mounts a clean node instead of reusing a branded one.
 */
export function PaneDragActivator(props: {
  handleRef: ((element: Element | null) => void) | undefined;
  /**
   * Space-separated ids that name the activator from its rendered identity:
   * localized move prefix, visible title, and live status label. dnd-kit only
   * writes its own keyboard instructions when no `aria-describedby` is present,
   * so the status stays in the name and that description remains available.
   */
  labelledBy: string | undefined;
  /**
   * Only the inline rename field needs to claim the row. The drag target must
   * stay content-sized: growing it would turn the empty space before the header
   * actions into a pane drag surface and eat the native window-drag region.
   */
  grow?: boolean;
  /**
   * Keep the icon container unshrunk when a sibling button owns the title slot;
   * otherwise `min-w-0` lets Flexbox compress the 24px icon box on long prompts.
   */
  shrink?: boolean;
  onFocus?: React.FocusEventHandler<HTMLDivElement> | undefined;
  onBlur?: React.FocusEventHandler<HTMLDivElement> | undefined;
  onKeyDown?: React.KeyboardEventHandler<HTMLDivElement> | undefined;
  children: ReactNode;
}) {
  const {
    handleRef,
    labelledBy,
    grow = false,
    shrink = true,
    onFocus,
    onBlur,
    onKeyDown,
    children,
  } = props;
  const draggable = handleRef !== undefined;
  return (
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions -- dnd-kit registration makes this element the role=button drag activator only while draggable, and the status focus handlers are passed only then.
    <div
      ref={handleRef}
      data-poracode-thread-drag-target={draggable ? "" : undefined}
      role={draggable ? "button" : undefined}
      aria-labelledby={draggable ? labelledBy : undefined}
      onFocus={onFocus}
      onBlur={onBlur}
      onKeyDown={onKeyDown}
      className={`flex min-w-0 max-w-full items-center gap-2${
        draggable
          ? " poracode-content-over-drag-region cursor-grab select-none rounded active:cursor-grabbing"
          : ""
      }${grow ? " flex-1" : ""}${shrink ? "" : " shrink-0"}`}
    >
      {children}
    </div>
  );
}

/**
 * The draft pane's dedicated grip. Draft headers have no provider identity to
 * drag, so they keep a separate affordance. dnd-kit injects its activator
 * attributes onto whatever element `handleRef` attaches to and leaves them
 * there, so this is a dedicated element that mounts and unmounts with the drag
 * registration — never the persistent title strip.
 */
export function PaneDragHandle(props: { handleRef: (element: Element | null) => void }) {
  const { t } = useLingui();
  const { handleRef } = props;
  return (
    <div
      ref={handleRef}
      data-poracode-thread-drag-handle=""
      aria-label={t`Move pane`}
      className="poracode-content-over-drag-region flex shrink-0 cursor-grab items-center rounded p-1 text-muted/40 transition-colors hover:bg-[var(--row-hover)] hover:text-foreground active:cursor-grabbing"
    >
      <GripVertical aria-hidden="true" className="size-3.5" />
    </div>
  );
}

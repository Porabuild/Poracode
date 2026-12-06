import React, { type MouseEventHandler, type ReactNode, useEffect, useState } from "react";
import type { Project, Thread } from "@/shared/contracts";
import {
  ContextMenuSurface,
  dismissOpenContextMenus,
} from "@/renderer/components/common/ContextMenu";
import { ResponsiveContextMenuSurface } from "@/renderer/components/common/ResponsiveContextMenuSurface";
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import { useLongPress } from "@/renderer/hooks/useLongPress";
import { useThreadActionMenu } from "./useThreadActionMenu";

/**
 * Right-click menu shared by every sidebar surface that shows a thread —
 * the expanded thread rows and the collapsed icon rail. `onRename` is
 * optional because icon-only surfaces have no inline rename affordance.
 */
export function ThreadContextMenu(props: {
  thread: Thread;
  project: Project;
  onRename?: () => void;
  /**
   * Flat cross-project rows only: add the project-level Git and Run submenus.
   * The grouped layout already offers them on the project header's own menu;
   * the flat list has no project headers, so main-branch threads carry them.
   */
  showProjectActions?: boolean;
  children: ReactNode;
}) {
  const mobile = useCompactLayout();
  const [position, setPosition] = useState<{ x: number; y: number } | null>(null);
  const [mobileExitRetained, setMobileExitRetained] = useState(false);
  const [returnFocusElement, setReturnFocusElement] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (!mobileExitRetained || position !== null) return;
    const timer = window.setTimeout(() => {
      setMobileExitRetained(false);
    }, 320);
    return () => window.clearTimeout(timer);
  }, [mobileExitRetained, position]);
  const longPressHandlers = useLongPress(
    mobile
      ? () => {
          setPosition({ x: 0, y: 0 });
        }
      : null,
  );

  function handleContextMenu(event: React.MouseEvent) {
    event.preventDefault();
    dismissOpenContextMenus();
    setPosition({ x: event.clientX, y: event.clientY });
    setReturnFocusElement(event.currentTarget instanceof HTMLElement ? event.currentTarget : null);
  }

  const { children } = props;
  const trigger = mobile ? (
    <div className="contents" {...longPressHandlers}>
      {children}
    </div>
  ) : React.isValidElement<{ onContextMenu?: MouseEventHandler }>(children) ? (
    React.cloneElement(children, {
      onContextMenu: (event) => {
        children.props.onContextMenu?.(event);
        if (!event.defaultPrevented) {
          handleContextMenu(event);
        }
      },
    })
  ) : (
    <div onContextMenu={handleContextMenu}>{children}</div>
  );

  return (
    <>
      {trigger}
      {position || (mobile && mobileExitRetained) ? (
        <OpenThreadContextMenuSurface
          mobile={mobile}
          thread={props.thread}
          project={props.project}
          {...(props.onRename ? { onRename: props.onRename } : {})}
          {...(props.showProjectActions !== undefined
            ? { showProjectActions: props.showProjectActions }
            : {})}
          position={position}
          returnFocusElement={returnFocusElement}
          onClose={() => {
            if (mobile) setMobileExitRetained(true);
            setPosition(null);
          }}
        />
      ) : null}
    </>
  );
}

function OpenThreadContextMenuSurface(props: {
  mobile: boolean;
  thread: Thread;
  project: Project;
  onRename?: () => void;
  showProjectActions?: boolean;
  position: { x: number; y: number } | null;
  returnFocusElement: HTMLElement | null;
  onClose: () => void;
}) {
  const { items, handleAction } = useThreadActionMenu({
    thread: props.thread,
    project: props.project,
    scope: "sidebar",
    ...(props.onRename ? { onRename: props.onRename } : {}),
    ...(props.showProjectActions !== undefined
      ? { showProjectActions: props.showProjectActions }
      : {}),
    ...(props.position ? { anchorPosition: props.position } : {}),
    ...(props.returnFocusElement ? { returnFocusElement: props.returnFocusElement } : {}),
  });

  if (!props.mobile) {
    if (!props.position) return null;
    return (
      <ContextMenuSurface
        position={props.position}
        items={items}
        onAction={handleAction}
        onClose={props.onClose}
      />
    );
  }

  return (
    <ResponsiveContextMenuSurface
      position={props.position}
      label={props.thread.title}
      items={items}
      onClose={props.onClose}
      onAction={handleAction}
    />
  );
}

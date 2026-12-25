import { createRef } from "react";
import { createPortal } from "react-dom";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import "@/renderer/tailwind.css";
import { AsideSlot } from "./parts/AsideSlot";

function getAppRegion(element: Element): string {
  const style = getComputedStyle(element) as CSSStyleDeclaration & {
    appRegion?: string;
    webkitAppRegion?: string;
  };
  return style.appRegion || style.webkitAppRegion || style.getPropertyValue("-webkit-app-region");
}

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.clientHost;
});

it("gives reclaimed content and real AsideSlot panels full titlebar height while keeping overlapping controls, splitters, and portaled overlays interactive", () => {
  document.documentElement.dataset.clientHost = "electron";

  const onAction = vi.fn<() => void>();
  const onPanelAction = vi.fn<() => void>();
  const onMenuAction = vi.fn<() => void>();
  const panelRef = createRef<HTMLDivElement>();
  const panelInnerRef = createRef<HTMLDivElement>();

  const { container } = render(
    <div
      className="poracode-shell flex"
      style={{ width: 380, height: 300 }}
      data-right-window-chrome="true"
      data-right-chrome-owner="content"
    >
      <main
        data-content-drag-region=""
        className="relative h-full min-h-0 min-w-0 flex-1 overflow-hidden"
      >
        <div aria-hidden="true" className="poracode-content-drag-region" />
        <div className="relative z-[1] h-full min-h-0">
          <div className="flex items-start justify-between px-4 pt-2">
            <h1 className="text-sm font-semibold">Page title</h1>
            <button type="button" onClick={onAction} className="h-7 px-3 text-xs">
              Top action
            </button>
          </div>
          <div
            className="poracode-pane-divider"
            style={{ position: "absolute", top: 0, bottom: 0, left: 120 }}
            role="separator"
            tabIndex={0}
            aria-orientation="vertical"
            aria-label="Resize column"
          />
        </div>
      </main>
      <AsideSlot
        orientation="vertical"
        isOpen
        instant
        targetWidth={120}
        onResizeStart={() => {}}
        onResizeKeyDown={() => {}}
        panelRef={panelRef}
        panelInnerRef={panelInnerRef}
        ariaLabel="Resize right panel"
        contentDragRegion
      >
        <div className="flex items-start justify-end px-3 pt-2">
          <button type="button" onClick={onPanelAction} className="h-7 px-2 text-xs">
            Panel action
          </button>
        </div>
      </AsideSlot>
      {createPortal(
        <div
          role="menu"
          className="poracode-popover-surface fixed z-50 p-1"
          style={{ top: 4, left: 16 }}
          aria-label="Portaled menu"
        >
          <button type="button" role="menuitem" onClick={onMenuAction} className="h-6 px-2 text-xs">
            Menu item
          </button>
        </div>,
        document.body,
      )}
    </div>,
  );

  const mainDrag = container.querySelector<HTMLElement>("main > .poracode-content-drag-region")!;
  const panelDrag = container.querySelector<HTMLElement>("aside > .poracode-content-drag-region")!;

  // Full 36px Windows/Linux titlebar height (never capped to 12px) and draggable.
  expect(mainDrag.getBoundingClientRect().height).toBe(36);
  expect(panelDrag.getBoundingClientRect().height).toBe(36);
  expect(getAppRegion(mainDrag)).toBe("drag");
  expect(getAppRegion(panelDrag)).toBe("drag");

  // Interactive controls sitting directly inside y = 0..36px stay above the drag
  // strip in both hit-testing and app-region resolution.
  const topButton = screen.getByRole("button", { name: "Top action" });
  const topRect = topButton.getBoundingClientRect();
  expect(topRect.top).toBeLessThan(36);
  expect(getAppRegion(topButton)).toBe("no-drag");
  expect(
    document.elementFromPoint(topRect.left + topRect.width / 2, topRect.top + topRect.height / 2),
  ).toBe(topButton);
  fireEvent.click(topButton);
  expect(onAction).toHaveBeenCalledOnce();

  const panelButton = screen.getByRole("button", { name: "Panel action" });
  const panelRect = panelButton.getBoundingClientRect();
  expect(panelRect.top).toBeLessThan(36);
  expect(getAppRegion(panelButton)).toBe("no-drag");
  expect(
    document.elementFromPoint(
      panelRect.left + panelRect.width / 2,
      panelRect.top + panelRect.height / 2,
    ),
  ).toBe(panelButton);
  fireEvent.click(panelButton);
  expect(onPanelAction).toHaveBeenCalledOnce();

  // Focusable split-pane dividers intersecting y = 0..36px remain no-drag and hit-testable.
  const splitter = screen.getByRole("separator", { name: "Resize column" });
  const splitterRect = splitter.getBoundingClientRect();
  expect(getAppRegion(splitter)).toBe("no-drag");
  expect(document.elementFromPoint(splitterRect.left + splitterRect.width / 2, 16)).toBe(splitter);

  // Body-portaled menus/popovers overlapping y = 0..36px stay no-drag and clickable.
  const menu = screen.getByRole("menu", { name: "Portaled menu" });
  const menuItem = screen.getByRole("menuitem", { name: "Menu item" });
  expect(getAppRegion(menu)).toBe("no-drag");
  const menuRect = menuItem.getBoundingClientRect();
  expect(
    document.elementFromPoint(
      menuRect.left + menuRect.width / 2,
      menuRect.top + menuRect.height / 2,
    ),
  ).toBe(menuItem);
  fireEvent.click(menuItem);
  expect(onMenuAction).toHaveBeenCalledOnce();

  // Free space between the splitter and the top-right button does not declare
  // no-drag, so the underlying 36px drag strip stays active across free space.
  const freeSpaceHit = document.elementFromPoint(155, 18);
  expect(freeSpaceHit).not.toBeNull();
  expect(getAppRegion(freeSpaceHit!)).toBe("none");

  // Without [data-right-window-chrome] (macOS), the drag strip falls back to 32px.
  container.querySelector(".poracode-shell")!.removeAttribute("data-right-window-chrome");
  expect(mainDrag.getBoundingClientRect().height).toBe(32);
  expect(panelDrag.getBoundingClientRect().height).toBe(32);
});

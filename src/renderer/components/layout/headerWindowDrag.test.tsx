import { fireEvent } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installHeaderWindowDrag } from "./headerWindowDrag";
import { pushEscapeHandler } from "./overlayEscapeStack";

describe("installHeaderWindowDrag", () => {
  let host: {
    startWindowDrag: ReturnType<typeof vi.fn<() => void>>;
    moveWindowDrag: ReturnType<typeof vi.fn<() => void>>;
    endWindowDrag: ReturnType<typeof vi.fn<() => void>>;
  };
  let uninstall: () => void;

  beforeEach(() => {
    document.body.innerHTML = "";
    delete document.documentElement.dataset.poracodeWindowDrag;
    document.documentElement.removeAttribute("data-compact-layout");
    host = {
      startWindowDrag: vi.fn<() => void>(),
      moveWindowDrag: vi.fn<() => void>(),
      endWindowDrag: vi.fn<() => void>(),
    };
    uninstall = installHeaderWindowDrag(host);
  });

  afterEach(() => {
    uninstall();
    document.body.innerHTML = "";
    delete document.documentElement.dataset.poracodeWindowDrag;
    document.documentElement.removeAttribute("data-compact-layout");
    vi.restoreAllMocks();
  });

  it("keeps clicks under the drag threshold intact without calling startWindowDrag", () => {
    const onClick = vi.fn<() => void>();
    document.body.innerHTML = `
      <div class="poracode-overlay-header">
        <button type="button" class="poracode-overlay-header__controls">Hide</button>
      </div>
    `;
    const btn = document.querySelector("button")!;
    btn.addEventListener("click", onClick);

    fireEvent.pointerDown(btn, {
      button: 0,
      isPrimary: true,
      pointerType: "mouse",
      screenX: 100,
      screenY: 20,
    });
    fireEvent.pointerMove(window, { isPrimary: true, buttons: 1, screenX: 102, screenY: 22 });
    fireEvent.pointerUp(btn, { button: 0, isPrimary: true, screenX: 102, screenY: 22 });
    fireEvent.click(btn);

    expect(host.startWindowDrag).not.toHaveBeenCalled();
    expect(onClick).toHaveBeenCalledOnce();
    expect(document.documentElement.dataset.poracodeWindowDrag).toBeUndefined();
  });

  it("starts window drag past 5px on header controls, cancels press, and suppresses the trailing click", async () => {
    const onClick = vi.fn<() => void>();
    const onPointerCancel = vi.fn<() => void>();
    document.body.innerHTML = `
      <div data-pane-top-row="true">
        <div class="poracode-thread-pane-header">
          <div class="poracode-thread-header-controls">
            <button type="button">Tools</button>
          </div>
        </div>
      </div>
    `;
    const btn = document.querySelector("button")!;
    btn.addEventListener("click", onClick);
    btn.addEventListener("pointercancel", onPointerCancel);

    fireEvent.pointerDown(btn, {
      button: 0,
      isPrimary: true,
      pointerType: "mouse",
      screenX: 100,
      screenY: 20,
    });
    fireEvent.pointerMove(window, { isPrimary: true, buttons: 1, screenX: 112, screenY: 24 });

    expect(host.startWindowDrag).toHaveBeenCalledOnce();
    expect(host.moveWindowDrag).toHaveBeenCalledOnce();
    expect(onPointerCancel).toHaveBeenCalledOnce();
    expect(document.documentElement.dataset.poracodeWindowDrag).toBe("true");

    // Verify drag remains active across synthetic pointercancel and dispatches subsequent moves on rAF.
    fireEvent.pointerMove(window, { isPrimary: true, buttons: 1, screenX: 118, screenY: 26 });
    await new Promise((resolve) => window.requestAnimationFrame(() => resolve(undefined)));
    expect(host.moveWindowDrag).toHaveBeenCalledTimes(2);

    fireEvent.pointerUp(window, { button: 0, isPrimary: true, screenX: 120, screenY: 28 });
    fireEvent.click(btn);

    expect(host.endWindowDrag).toHaveBeenCalledOnce();
    expect(onClick).not.toHaveBeenCalled();
    expect(document.documentElement.dataset.poracodeWindowDrag).toBeUndefined();

    // Wait for post-drag click suppressor cleanup so subsequent clicks work normally.
    await new Promise((resolve) => setTimeout(resolve, 10));
    fireEvent.click(btn);
    expect(onClick).toHaveBeenCalledOnce();
  });

  it("ignores right-click and elements with own drag, inputs, bottom docks, or menus", () => {
    document.body.innerHTML = `
      <div class="poracode-overlay-header">
        <button type="button" data-poracode-own-drag="true">Dock Tab</button>
        <button type="button" data-poracode-thread-drag-target="">Thread Title</button>
        <input type="text" value="Rename" />
        <div role="menu"><button type="button" role="menuitem">Item</button></div>
        <div class="poracode-popover-surface"><button type="button" id="popover-btn">Popover</button></div>
        <button type="button" id="normal">Normal</button>
      </div>
      <div data-aside-orientation="horizontal">
        <div class="poracode-overlay-header">
          <button type="button" id="bottom-panel-btn">Bottom</button>
        </div>
      </div>
    `;

    for (const selector of [
      "[data-poracode-own-drag]",
      "[data-poracode-thread-drag-target]",
      "input",
      '[role="menuitem"]',
      "#popover-btn",
      "#bottom-panel-btn",
    ]) {
      const el = document.querySelector(selector)!;
      fireEvent.pointerDown(el, {
        button: 0,
        isPrimary: true,
        pointerType: "mouse",
        screenX: 50,
        screenY: 20,
      });
      fireEvent.pointerMove(window, { isPrimary: true, buttons: 1, screenX: 80, screenY: 20 });
      fireEvent.pointerUp(window, { button: 0, isPrimary: true, screenX: 80, screenY: 20 });
    }

    const normalBtn = document.querySelector("#normal")!;
    fireEvent.pointerDown(normalBtn, {
      button: 2,
      isPrimary: true,
      pointerType: "mouse",
      screenX: 50,
      screenY: 20,
    });
    fireEvent.pointerMove(window, { isPrimary: true, buttons: 2, screenX: 80, screenY: 20 });
    fireEvent.pointerUp(window, { button: 2, isPrimary: true, screenX: 80, screenY: 20 });

    expect(host.startWindowDrag).not.toHaveBeenCalled();
  });

  it("does not dismiss OverlayShell when dragging HeroUI buttons or closed popup triggers, and closes open popups safely", () => {
    const onOverlayClose = vi.fn<() => void>();
    const removeEscape = pushEscapeHandler(onOverlayClose);
    const onMenuEscape = vi.fn<() => void>();

    try {
      document.body.innerHTML = `
        <div data-overlay-surface="true">
          <div class="poracode-overlay-header">
            <button type="button" data-pressed="true" aria-haspopup="menu" id="header-btn">Branch</button>
          </div>
        </div>
      `;
      const headerBtn = document.querySelector<HTMLButtonElement>("#header-btn")!;

      fireEvent.pointerDown(headerBtn, {
        button: 0,
        isPrimary: true,
        pointerType: "mouse",
        screenX: 40,
        screenY: 16,
      });
      fireEvent.pointerMove(window, { isPrimary: true, buttons: 1, screenX: 60, screenY: 16 });
      fireEvent.pointerUp(window, { button: 0, isPrimary: true, screenX: 60, screenY: 16 });

      expect(host.startWindowDrag).toHaveBeenCalledTimes(1);
      expect(onOverlayClose).not.toHaveBeenCalled();

      // Open a non-modal dropdown menu in the portal and drag from the header again.
      const popover = document.createElement("div");
      popover.className = "dropdown__popover";
      const menu = document.createElement("div");
      menu.setAttribute("role", "menu");
      menu.addEventListener("keydown", (event) => {
        if (event.key === "Escape") onMenuEscape();
      });
      popover.append(menu);
      document.body.append(popover);

      fireEvent.pointerDown(headerBtn, {
        button: 0,
        isPrimary: true,
        pointerType: "mouse",
        screenX: 40,
        screenY: 16,
      });
      fireEvent.pointerMove(window, { isPrimary: true, buttons: 1, screenX: 60, screenY: 16 });
      fireEvent.pointerUp(window, { button: 0, isPrimary: true, screenX: 60, screenY: 16 });

      expect(host.startWindowDrag).toHaveBeenCalledTimes(2);
      expect(onMenuEscape).toHaveBeenCalledTimes(1);
      expect(onOverlayClose).not.toHaveBeenCalled();
    } finally {
      removeEscape();
    }
  });
});

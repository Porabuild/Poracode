// PORACODE browser adapter. Blood owns the displayed control and the action.
// One gesture belongs to the exact rendered revision that received the touch.
export function installHolds(surface, port, cancel, redraw) {
  let pending;
  let last;
  let down;
  const abort = new AbortController();
  const options = { capture: true, signal: abort.signal };
  function clear() {
    if (pending) clearTimeout(pending.timer);
    pending = null;
  }
  function position(event) {
    const bounds = surface.getBoundingClientRect();
    return { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
  }
  function open(origin) {
    clear();
    const current = port.hold(origin.x, origin.y, false);
    if (!current || current !== origin.id) return false;
    cancel();
    if (!port.hold(origin.x, origin.y, true)) return false;
    last = origin;
    redraw();
    return true;
  }
  window.addEventListener(
    "pointerdown",
    (e) => {
      clear();
      last = null;
      if (down !== undefined || !e.isPrimary) {
        down = -1;
        return;
      }
      down = e.pointerId;
      if (!surface.contains(e.target) || (e.pointerType !== "touch" && e.pointerType !== "pen"))
        return;
      const point = position(e);
      const id = port.hold(point.x, point.y, false);
      if (!id) return;
      const origin = { ...point, id };
      pending = { ...origin, timer: setTimeout(() => open(origin), 450) };
    },
    options,
  );
  window.addEventListener(
    "pointermove",
    (e) => {
      if (!pending) return;
      const point = position(e);
      if (Math.hypot(point.x - pending.x, point.y - pending.y) > 12) clear();
    },
    options,
  );
  for (const name of ["pointerup", "pointercancel", "blur"]) {
    window.addEventListener(
      name,
      (event) => {
        if (name === "blur" && event.target !== window) return;
        clear();
        down = undefined;
        if (name === "blur") last = null;
      },
      options,
    );
  }
  window.addEventListener(
    "click",
    (e) => {
      if (!last || e.detail === 0) return;
      const point = position(e);
      const swallow = Math.hypot(point.x - last.x, point.y - last.y) < 13;
      last = null;
      if (swallow) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    },
    options,
  );
  surface.addEventListener(
    "contextmenu",
    (event) => {
      if (last) {
        event.preventDefault();
        return;
      }
      const point = position(event);
      const id = port.hold(point.x, point.y, false);
      if (id && open({ ...point, id })) event.preventDefault();
    },
    options,
  );
  return () => {
    clear();
    abort.abort();
  };
}

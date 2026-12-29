// History is a browser effect. Blood owns the view stack and decides which
// action a swipe consumes. Never serialize host names, routes or credentials.
const activeKey = "__poracodeMobileNav";
const legacyKey = "__poracodeMobilePage";

function readMarker(value, session) {
  const marker = value?.[activeKey];
  return marker &&
    marker.sessionId === session &&
    Number.isSafeInteger(marker.seq) &&
    marker.seq > 0 &&
    Number.isFinite(marker.depth) &&
    marker.depth >= 0 &&
    marker.depth <= 0x7fffffff
    ? { depth: Math.floor(marker.depth), seq: marker.seq }
    : null;
}

export function compactHistory(port, redraw, win = window) {
  const { history } = win;
  let session = null;
  let generation = 0;
  let sequence = 0;
  let timer;
  let closed = false;
  function cancel() {
    if (timer !== undefined) win.clearTimeout(timer);
    timer = undefined;
  }
  function stop() {
    cancel();
    win.removeEventListener("popstate", back);
    session = null;
  }
  function back() {
    if (closed || !session) return;
    cancel();
    const marker = readMarker(history.state, session);
    // Browser state is untrusted. A prior session never supplies a local
    // target depth, even if it happens to contain the same URL.
    if (port.historyPop(generation, marker)) redraw();
  }
  function write(method, depth) {
    const current = history.state;
    const value = current !== null && typeof current === "object" ? { ...current } : {};
    delete value[legacyKey];
    delete value[activeKey];
    value[activeKey] = { sessionId: session, depth, seq: ++sequence };
    history[method](value, "");
  }
  function publish(change) {
    if (change.generation !== generation) {
      stop();
      generation = change.generation;
      if (!change.active) return;
      session = win.crypto.randomUUID?.() ?? "mnav-" + Math.random().toString(36).slice(2);
      win.addEventListener("popstate", back);
    }
    if (!session) return;
    const first = change.depth - change.pushes;
    if (change.replace) write("replaceState", first);
    for (let i = 1; i <= change.pushes; i++) write("pushState", first + i);
    if (change.delta < 0) {
      cancel();
      const token = generation;
      timer = win.setTimeout(() => {
        timer = undefined;
        if (!closed && generation === token) port.historyExpired(token);
      }, 250);
      if (change.delta === -1) history.back();
      else history.go(change.delta);
    }
  }
  return {
    frame() {
      if (closed) return;
      for (let plan = port.historyNext(); plan; plan = port.historyNext()) {
        try {
          publish(plan);
        } catch (error) {
          if (!["SecurityError", "DataCloneError"].includes(error?.name)) throw error;
          // A sandboxed or rate-limited history API cannot represent this
          // stack. Retain the current app view and its explicit Back button.
          stop();
          port.historyExpired(generation);
        }
      }
    },
    close() {
      closed = true;
      stop();
    },
  };
}

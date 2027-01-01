// One timer per transport. Only the state machine can issue a new ticket.
// Never retain a ticket URL or reconnect a WebSocket directly.
export function recoveryTimer(deliver) {
  let timer;
  let delay = 250;
  function cancel() {
    clearTimeout(timer);
    timer = undefined;
  }
  return {
    cancel,
    reset() {
      cancel();
      delay = 250;
    },
    defer({ epoch, serial, method, operation, pin }, code) {
      if (pin) return false;
      const disconnected = method === "WS" && code === 0;
      const ticketFailed =
        operation === "websocket-ticket" &&
        (code === 0 || code === 408 || code === 429 || (code >= 500 && code < 600));
      if (!disconnected && !ticketFailed) return false;
      // Only carry the completion identity across the delay. Wasm fences
      // the serial and decides whether to mint a replacement.
      cancel();
      timer = setTimeout(() => {
        timer = undefined;
        deliver({ epoch, serial, method }, code, new Uint8Array());
      }, delay);
      delay = Math.min(30000, delay * 2);
      return true;
    },
  };
}

// A link may arrive before Wasm and the session vault finish loading.
// Keep only the latest unconsumed link, and never persist its credential.
export function pairingLinks(win, target) {
  let pending = "";
  let hostedUrl = "";
  let consume;
  function read() {
    const url = new URL(win.location.href);
    if (!new URLSearchParams(url.hash.slice(1)).has("token")) return;
    const clean = new URL(url);
    clean.hash = "";
    // A fragment-only retry must still target the advertised host. Remove
    // that hint only after pairing, so reload can restore the saved grant.
    hostedUrl = clean.searchParams.has("host") ? clean.href : "";
    win.history.replaceState(win.history.state, "", clean.href);
    if (target && url.pathname === target.path) url.pathname = target.homePath;
    if (consume) consume(url.href);
    else pending = url.href;
  }
  win.addEventListener("hashchange", read);
  read();
  return {
    listen(handler) {
      consume = handler;
      const link = pending;
      pending = "";
      if (link) handler(link);
      return Boolean(link);
    },
    paired() {
      if (hostedUrl && win.location.href === hostedUrl) {
        const url = new URL(hostedUrl);
        url.searchParams.delete("host");
        win.history.replaceState(win.history.state, "", url.href);
      }
      hostedUrl = "";
    },
    close() {
      win.removeEventListener("hashchange", read);
      pending = "";
      consume = undefined;
    },
  };
}

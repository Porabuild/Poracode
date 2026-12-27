// The list of locally installed families stays in memory in this window.
// A browser permission prompt can follow only a user-initiated load.
export function installedFonts(port, redraw, browser = globalThis) {
  const available = typeof browser.queryLocalFonts === "function";
  let observed = false,
    epoch = 0,
    requested = 0n,
    closed = false;
  port.terminalFontsMode(available ? 1 : 0);
  async function permission(turn) {
    try {
      const result = await browser.navigator.permissions?.query({ name: "local-fonts" });
      if (
        !closed &&
        turn === epoch &&
        !requested &&
        result?.state === "granted" &&
        port.terminalFontsMode(2)
      )
        redraw();
    } catch {
      /* An explicit load remains available if permission state cannot be queried. */
    }
  }
  async function load(id, turn) {
    let names = [],
      ok = false;
    try {
      const families = new Set();
      for (const row of await browser.queryLocalFonts()) {
        if (typeof row.family === "string" && row.family.length > 0 && row.family.length <= 256)
          families.add(row.family);
        if (families.size > 8192) throw new RangeError();
      }
      names = [...families];
      ok = true;
    } catch {
      /* Rejection must not reset a manually entered font. */
    }
    if (!closed && turn === epoch && port.terminalFontsReply(id, ok, names)) redraw();
  }
  return {
    frame() {
      if (closed || !available) return;
      const id = port.terminalFontsRequest();
      if (!id) {
        if (observed) {
          observed = false;
          epoch++;
          requested = 0n;
          port.terminalFontsMode(1);
        }
        return;
      }
      if (!observed) {
        observed = true;
        epoch++;
        if (id === 1n) void permission(epoch);
      }
      if (id > 1n && requested !== id) {
        requested = id;
        void load(id, epoch);
      }
    },
    close() {
      closed = true;
      epoch++;
    },
  };
}

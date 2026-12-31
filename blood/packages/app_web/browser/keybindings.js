const STORAGE_KEY = "poracode.browser.keybindings.v1";
const MAX_BYTES = 4194304;

export function browserKeybindings(port, redraw) {
  let closed = false;
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored && stored.length <= MAX_BYTES && port.shortcuts(stored) === 2) {
      localStorage.setItem(STORAGE_KEY, port.shortcutFile());
    }
  } catch {
    // Private or inaccessible storage keeps the default in-memory bindings.
  }

  return {
    frame() {
      if (closed) return;
      const pending = port.keybindingsSave();
      if (!pending) return;
      let ok = false;
      if (typeof pending.json === "string" && pending.json.length <= MAX_BYTES) {
        try {
          localStorage.setItem(STORAGE_KEY, pending.json);
          ok = true;
        } catch {
          ok = false;
        }
      }
      port.keybindingsSaveResult(pending.revision, ok, ok ? pending.json : "");
      redraw();
    },
    close() {
      closed = true;
    },
  };
}

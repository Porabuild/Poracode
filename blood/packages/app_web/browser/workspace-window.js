const key = "poracode-active-workspace";

// Restore once per tab. Observing this key via "storage" would switch
// every window on the device when a single user changes workspace.
export function workspaceWindow(port, browser = globalThis) {
  let storage;
  try {
    storage = browser.localStorage;
    const source = storage.getItem(key) ?? "";
    if (source.length > 4194304 || !port.restoreWorkspace(source)) storage = null;
  } catch {
    storage = null;
  }
  return {
    frame() {
      if (!storage) return;
      const value = port.workspaceSnapshot();
      if (!value) return;
      try {
        storage.setItem(key, value);
      } catch {
        /* Leave the selection local to the live window. */
      }
    },
  };
}

const family = "poracode-composer-draft-";

function stored() {
  const entries = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (key?.startsWith(family)) entries.push([key, localStorage.getItem(key) ?? ""]);
  }
  return entries;
}

export function unsentDrafts(port, redraw) {
  let ready = false;
  let closed = false;
  try {
    ready = port.draftsInput(1, { writer: crypto.randomUUID(), entries: stored() });
  } catch {
    // Without storage the composer still works. Nothing outlives the page.
  }

  function write({ key, value }) {
    try {
      if (value === null || value === undefined) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    } catch {
      port.draftsInput(3, key);
      redraw();
    }
  }

  // Read, decide and write in one turn, so no other window can write between.
  function save() {
    if (closed || !ready) return;
    let entries;
    try {
      entries = stored();
    } catch {
      return;
    }
    if (!port.draftsInput(2, { entries })) return;
    for (const change of port.draftChanges()) write(change);
  }

  function changed(event) {
    if (closed || !ready || event.storageArea !== localStorage || !event.key?.startsWith(family))
      return;
    port.draftsInput(4, {
      key: event.key,
      ...(event.oldValue !== null && { old: event.oldValue }),
      ...(event.newValue !== null && { new: event.newValue }),
    });
  }

  function hidden() {
    if (document.visibilityState === "hidden") save();
  }

  window.addEventListener("storage", changed);
  window.addEventListener("pagehide", save);
  document.addEventListener("visibilitychange", hidden);
  return {
    frame() {
      if (port.draftsWanted()) save();
    },
    close() {
      save();
      closed = true;
      window.removeEventListener("storage", changed);
      window.removeEventListener("pagehide", save);
      document.removeEventListener("visibilitychange", hidden);
    },
  };
}

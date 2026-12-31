// A scalar preference belongs to the local UI, independently of the
// paired owner. The renderer's legacy preference can seed a fresh client.
// A sibling client must never have its committed percentage overwritten.
export const splitKey = "poracode.blood.right-panel.split.v1";
const legacy = "poracode-right-panel-split-percent";

export function panelStorage(port, storageFor = () => globalThis.localStorage) {
  try {
    const store = storageFor();
    const raw = store.getItem(splitKey) ?? store.getItem(legacy);
    if (raw !== null && Number.isFinite(Number(raw))) port.restoreSplit(Number(raw));
  } catch {
    // Storage denied. The in-memory split already has its default.
  }
  return function flushSplit() {
    const change = port.splitChange();
    if (!Number.isFinite(change) || change <= 0 || change >= 100) return;
    try {
      storageFor().setItem(splitKey, String(change));
    } catch {
      // The gesture remains committed for this window's lifetime.
    }
  };
}

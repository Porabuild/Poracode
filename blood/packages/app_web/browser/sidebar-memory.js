// The React client keeps the sidebar in three items of its own. Both web
// clients share them, so each one is read and written in React's shape.
const uiKey = "poracode-sidebar-ui";
const overlayKey = "poracode-sidebar-overlay";
const panelKey = "poracode-panel";

function record(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}

function read(storage, key) {
  try {
    return record(JSON.parse(storage.getItem(key) ?? "null"));
  } catch {
    return undefined;
  }
}

// Only fields that are present are passed on. The rest keep their defaults.
export function readSidebar(storage) {
  const ui = read(storage, uiKey);
  const kept = ui?.version === 1 ? (record(ui.state) ?? {}) : {};
  const overlay = read(storage, overlayKey);
  const panel = record(read(storage, panelKey)?.state) ?? {};
  const out = { version: 1 };
  if (record(kept.collapsedProjects)) out.collapsedProjects = kept.collapsedProjects;
  if (Array.isArray(kept.flatListProjectFilter))
    out.flatListProjectFilter = kept.flatListProjectFilter;
  if (typeof kept.footerCollapsed === "boolean") out.footerCollapsed = kept.footerCollapsed;
  if (overlay?.version === 2 && typeof overlay.isCollapsed === "boolean")
    out.isCollapsed = overlay.isCollapsed;
  if (typeof panel.threadSortMode === "string") out.threadSortMode = panel.threadSortMode;
  if (typeof panel.threadListLayout === "string") out.threadListLayout = panel.threadListLayout;
  return out;
}

export function writeSidebar(storage, value) {
  const { collapsedProjects, flatListProjectFilter, footerCollapsed, isCollapsed } = value;
  const ui = read(storage, uiKey);
  // An item from a newer client is left as it is.
  if (!ui || ui.version === 1) {
    const state = {
      pinnedGithubWorkflows: {},
      ...record(ui?.state),
      collapsedProjects,
      flatListProjectFilter,
      footerCollapsed,
    };
    storage.setItem(uiKey, JSON.stringify({ state, version: 1 }));
  }
  const overlay = read(storage, overlayKey);
  if (!overlay || overlay.version === undefined || overlay.version === 2)
    storage.setItem(overlayKey, JSON.stringify({ version: 2, isCollapsed }));
  const panel = read(storage, panelKey);
  if (panel && panel.version !== 1) return;
  const { threadSortMode, threadListLayout } = value;
  const state = { ...record(panel?.state), threadSortMode, threadListLayout };
  storage.setItem(panelKey, JSON.stringify({ ...panel, state, version: 1 }));
}

export function sidebarMemory(port, browser = globalThis) {
  let storage;
  try {
    storage = browser.localStorage;
    port.restoreSidebar(JSON.stringify(readSidebar(storage)));
  } catch {
    storage = undefined;
  }
  return {
    frame() {
      if (!storage) return;
      const value = port.sidebarSnapshot();
      if (!value) return;
      try {
        writeSidebar(storage, JSON.parse(value));
      } catch {
        // A full or blocked store leaves the arrangement to this window.
      }
    },
  };
}

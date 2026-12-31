// The React client keeps the sidebar in three items of its own. Both web
// clients share them, so each one is read and written in React's shape.
const uiKey = "poracode-sidebar-ui";
const legacyProjectsKey = "poracode-collapsed-projects";
const overlayKey = "poracode-sidebar-overlay";
const panelKey = "poracode-panel";

function record(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}

function isBoolMap(value) {
  const obj = record(value);
  return Boolean(obj && Object.values(obj).every((entry) => typeof entry === "boolean"));
}

function isWorkflowMap(value) {
  const obj = record(value);
  return Boolean(
    obj &&
    Object.values(obj).every(
      (list) => Array.isArray(list) && list.every((id) => Number.isSafeInteger(id) && id >= 0),
    ),
  );
}

function read(storage, key) {
  try {
    return record(JSON.parse(storage.getItem(key) ?? "null"));
  } catch {
    return undefined;
  }
}

function readOverlay(storage) {
  const raw = read(storage, overlayKey);
  if (!raw) return { kind: "absent" };
  const inner = record(raw.state);
  const slice = inner ?? raw;
  if (slice.version === undefined && inner && Number.isInteger(raw.version) && raw.version > 2)
    return { kind: "future" };
  const version = slice.version;
  if (version === 2) {
    return {
      kind: "v2",
      isCollapsed: typeof slice.isCollapsed === "boolean" ? slice.isCollapsed : undefined,
    };
  }
  if (Number.isInteger(version) && version > 2) return { kind: "future" };
  if (
    version === undefined ||
    version === null ||
    (Number.isInteger(version) && version >= 0 && version < 2)
  )
    return { kind: "legacy" };
  return { kind: "malformed" };
}

// Only fields that are present are passed on. The rest keep their defaults.
export function readSidebar(storage) {
  const uiRaw = storage.getItem(uiKey);
  const ui = read(storage, uiKey);
  const kept = ui?.version === 1 ? (record(ui.state) ?? {}) : {};
  const legacyProjects = uiRaw === null ? read(storage, legacyProjectsKey) : undefined;
  const overlay = readOverlay(storage);
  const panel = record(read(storage, panelKey)?.state) ?? {};
  const out = { version: 1 };
  if (isBoolMap(kept.collapsedProjects)) out.collapsedProjects = kept.collapsedProjects;
  else if (isBoolMap(legacyProjects)) out.collapsedProjects = legacyProjects;
  if (isWorkflowMap(kept.pinnedGitHubWorkflows))
    out.pinnedGitHubWorkflows = kept.pinnedGitHubWorkflows;
  if (Array.isArray(kept.flatListProjectFilter))
    out.flatListProjectFilter = kept.flatListProjectFilter;
  if (typeof kept.footerCollapsed === "boolean") out.footerCollapsed = kept.footerCollapsed;
  if (overlay.kind === "v2" && typeof overlay.isCollapsed === "boolean")
    out.isCollapsed = overlay.isCollapsed;
  else if (overlay.kind === "legacy") out.isCollapsed = false;
  if (typeof panel.threadSortMode === "string") out.threadSortMode = panel.threadSortMode;
  if (typeof panel.threadListLayout === "string") out.threadListLayout = panel.threadListLayout;
  return out;
}

export function writeSidebar(storage, value) {
  const {
    collapsedProjects,
    pinnedGitHubWorkflows,
    flatListProjectFilter,
    footerCollapsed,
    isCollapsed,
  } = value;
  const ui = read(storage, uiKey);
  // An item from a newer client is left as it is.
  if (!ui || ui.version === 1) {
    const state = {
      pinnedGitHubWorkflows: {},
      ...record(ui?.state),
      collapsedProjects,
      ...(isWorkflowMap(pinnedGitHubWorkflows) ? { pinnedGitHubWorkflows } : {}),
      flatListProjectFilter,
      footerCollapsed,
    };
    storage.setItem(uiKey, JSON.stringify({ state, version: 1 }));
  }
  const overlay = readOverlay(storage);
  if (overlay.kind === "absent" || overlay.kind === "legacy" || overlay.kind === "v2")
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
    if (readOverlay(storage).kind === "legacy") {
      try {
        storage.setItem(overlayKey, JSON.stringify({ version: 2, isCollapsed: false }));
      } catch {
        // Persistence is best-effort; keep the migrated in-memory value.
      }
    }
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

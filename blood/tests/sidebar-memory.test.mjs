import assert from "node:assert/strict";
import test from "node:test";
import {
  readSidebar,
  sidebarMemory,
  writeSidebar,
} from "../packages/app_web/browser/sidebar-memory.js";

function store(entries = {}) {
  const map = new Map(Object.entries(entries).map(([k, v]) => [k, JSON.stringify(v)]));
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    json: (key) => JSON.parse(map.get(key) ?? "null"),
  };
}

const value = {
  version: 1,
  collapsedProjects: { p1: true },
  flatListProjectFilter: ["p1", "p2"],
  footerCollapsed: true,
  isCollapsed: true,
  threadSortMode: "created",
  threadListLayout: "grouped",
};

await test("the sidebar opens the way the React client left it", () => {
  const storage = store({
    "poracode-sidebar-ui": {
      state: {
        collapsedProjects: { p1: true },
        flatListProjectFilter: null,
        footerCollapsed: true,
      },
      version: 1,
    },
    "poracode-sidebar-overlay": { version: 2, isCollapsed: true },
    "poracode-panel": { state: { threadSortMode: "manual", threadListLayout: "flat" }, version: 1 },
  });
  assert.deepEqual(readSidebar(storage), {
    version: 1,
    collapsedProjects: { p1: true },
    footerCollapsed: true,
    isCollapsed: true,
    threadSortMode: "manual",
    threadListLayout: "flat",
  });
  assert.deepEqual(readSidebar(store()), { version: 1 });
});

await test("saving keeps every field that belongs to the React client", () => {
  const storage = store({
    "poracode-sidebar-ui": { state: { pinnedGitHubWorkflows: { p1: [4] } }, version: 1 },
    "poracode-panel": { state: { gitPanelWidth: 400, threadSortMode: "updated" }, version: 1 },
  });
  writeSidebar(storage, value);
  assert.deepEqual(storage.json("poracode-sidebar-ui"), {
    state: {
      pinnedGitHubWorkflows: { p1: [4] },
      collapsedProjects: { p1: true },
      flatListProjectFilter: ["p1", "p2"],
      footerCollapsed: true,
    },
    version: 1,
  });
  assert.deepEqual(storage.json("poracode-panel"), {
    state: { gitPanelWidth: 400, threadSortMode: "created", threadListLayout: "grouped" },
    version: 1,
  });
  assert.deepEqual(storage.json("poracode-sidebar-overlay"), { version: 2, isCollapsed: true });
  assert.deepEqual(readSidebar(storage), { ...value, pinnedGitHubWorkflows: { p1: [4] } });
  const next = { ...value, pinnedGitHubWorkflows: { p1: [4, 9], p2: [2] } };
  writeSidebar(storage, next);
  assert.deepEqual(readSidebar(storage), next);
  assert.deepEqual(storage.json("poracode-sidebar-ui").state.pinnedGitHubWorkflows, {
    p1: [4, 9],
    p2: [2],
  });
});

await test("legacy collapsed projects seed only when sidebar-ui is absent", () => {
  const seeded = store({ "poracode-collapsed-projects": { p1: true, p2: false } });
  assert.deepEqual(readSidebar(seeded), {
    version: 1,
    collapsedProjects: { p1: true, p2: false },
  });
  const overridden = store({
    "poracode-collapsed-projects": { p1: true },
    "poracode-sidebar-ui": { state: { collapsedProjects: { p2: true } }, version: 1 },
  });
  assert.deepEqual(readSidebar(overridden), {
    version: 1,
    collapsedProjects: { p2: true },
  });
  const futureUi = store({
    "poracode-collapsed-projects": { p1: true },
    "poracode-sidebar-ui": { state: { shape: "new" }, version: 2 },
  });
  assert.deepEqual(readSidebar(futureUi), { version: 1 });
  const malformedLegacy = store({ "poracode-collapsed-projects": { p1: "yes" } });
  assert.deepEqual(readSidebar(malformedLegacy), { version: 1 });
});

await test("pre-v2 overlays migrate to v2 uncollapsed while future overlays stay intact", () => {
  const v1 = store({ "poracode-sidebar-overlay": { version: 1, isCollapsed: true } });
  assert.deepEqual(readSidebar(v1), { version: 1, isCollapsed: false });
  writeSidebar(v1, { ...value, isCollapsed: true });
  assert.deepEqual(v1.json("poracode-sidebar-overlay"), { version: 2, isCollapsed: true });

  const v1Init = store({ "poracode-sidebar-overlay": { version: 1, isCollapsed: true } });
  const restored = [];
  sidebarMemory(
    { restoreSidebar: (text) => restored.push(text), sidebarSnapshot: () => "" },
    { localStorage: v1Init },
  );
  assert.deepEqual(restored, ['{"version":1,"isCollapsed":false}']);
  assert.deepEqual(v1Init.json("poracode-sidebar-overlay"), { version: 2, isCollapsed: false });

  const wrappedV1 = store({
    "poracode-sidebar-overlay": { state: { version: 1, isCollapsed: true }, version: 0 },
  });
  assert.deepEqual(readSidebar(wrappedV1), { version: 1, isCollapsed: false });
  writeSidebar(wrappedV1, value);
  assert.deepEqual(wrappedV1.json("poracode-sidebar-overlay"), { version: 2, isCollapsed: true });

  const wrappedV2 = store({
    "poracode-sidebar-overlay": { state: { version: 2, isCollapsed: true }, version: 1 },
  });
  assert.deepEqual(readSidebar(wrappedV2), { version: 1, isCollapsed: true });

  const wrappedFuture = store({
    "poracode-sidebar-overlay": { state: { version: 3, isCollapsed: true }, version: 1 },
  });
  assert.deepEqual(readSidebar(wrappedFuture), { version: 1 });
  writeSidebar(wrappedFuture, value);
  assert.deepEqual(wrappedFuture.json("poracode-sidebar-overlay"), {
    state: { version: 3, isCollapsed: true },
    version: 1,
  });

  const wrappedOuterFuture = store({
    "poracode-sidebar-overlay": { state: { shape: "new" }, version: 9 },
  });
  assert.deepEqual(readSidebar(wrappedOuterFuture), { version: 1 });
  writeSidebar(wrappedOuterFuture, value);
  assert.deepEqual(wrappedOuterFuture.json("poracode-sidebar-overlay"), {
    state: { shape: "new" },
    version: 9,
  });
});

await test("items written by a newer client are never rewritten", () => {
  const newer = { state: { shape: "new" }, version: 9 };
  const storage = store({
    "poracode-sidebar-ui": newer,
    "poracode-panel": newer,
    "poracode-sidebar-overlay": { version: 3, open: true },
  });
  writeSidebar(storage, value);
  assert.deepEqual(storage.json("poracode-sidebar-ui"), newer);
  assert.deepEqual(storage.json("poracode-panel"), newer);
  assert.deepEqual(storage.json("poracode-sidebar-overlay"), { version: 3, open: true });
});

await test("a window without storage still works and an unchanged list is not saved", () => {
  const restored = [];
  const port = { restoreSidebar: (text) => restored.push(text), sidebarSnapshot: () => "" };
  const blocked = sidebarMemory(port, {
    get localStorage() {
      throw new Error("disabled");
    },
  });
  blocked.frame();
  assert.deepEqual(restored, []);
  const storage = store();
  const memory = sidebarMemory(port, { localStorage: storage });
  memory.frame();
  assert.deepEqual(restored, ['{"version":1}']);
  assert.equal(storage.getItem("poracode-sidebar-ui"), null);
  port.sidebarSnapshot = () => JSON.stringify(value);
  memory.frame();
  assert.deepEqual(readSidebar(storage), { ...value, pinnedGitHubWorkflows: {} });
});

await test("panel follow supports React slices and legacy envelopes and leaves future versions untouched", () => {
  for (const nested of [false, true]) {
    const state = { version: 1, rightPanelFollowsThread: false, browserOverlayDrawerWidth: 431 };
    const storage = store({ "poracode-panel": nested ? { version: 1, state } : state });
    assert.equal(readSidebar(storage).rightPanelFollowsThread, false);
    writeSidebar(storage, { ...value, rightPanelFollowsThread: true });
    const panel = storage.json("poracode-panel");
    assert.equal((panel.state ?? panel).browserOverlayDrawerWidth, 431);
    assert.equal(readSidebar(storage).rightPanelFollowsThread, true);
  }
  const future = { version: 1, state: { version: 2, rightPanelFollowsThread: false } };
  const storage = store({ "poracode-panel": future });
  writeSidebar(storage, { ...value, rightPanelFollowsThread: true });
  assert.deepEqual(storage.json("poracode-panel"), future);
});

await test("1.8.x panels migrate once, allow subsequent unlock and preserve unrelated fields", () => {
  for (const version of [undefined, null, 0]) {
    const legacy = {
      browserOverlayDrawerWidth: 640,
      gitReviewContext: { projectId: "p1" },
      version,
      rightPanelFollowsThread: false,
    };
    const storage = store({ "poracode-panel": legacy });
    const restore = () =>
      sidebarMemory({ restoreSidebar() {}, sidebarSnapshot: () => "" }, { localStorage: storage });
    restore();
    assert.deepEqual(storage.json("poracode-panel"), {
      ...legacy,
      version: 1,
      rightPanelFollowsThread: true,
    });
    writeSidebar(storage, { ...value, rightPanelFollowsThread: false });
    restore();
    const saved = storage.json("poracode-panel");
    assert.equal(saved.rightPanelFollowsThread, false);
    assert.deepEqual(saved.gitReviewContext, legacy.gitReviewContext);
    assert.equal(saved.browserOverlayDrawerWidth, 640);
    assert.equal(saved.threadListLayout, "grouped");
    assert.equal(saved.threadSortMode, "created");
  }
  const wrapped = store({
    "poracode-panel": { state: { version: 1, rightPanelFollowsThread: true } },
  });
  writeSidebar(wrapped, { ...value, rightPanelFollowsThread: false });
  assert.equal(wrapped.json("poracode-panel").state.rightPanelFollowsThread, false);
  for (const bad of [
    { version: "1" },
    { version: 2 },
    { state: [] },
    { state: { version: -1 } },
    "unreadable",
  ]) {
    const storage = store({ "poracode-panel": bad });
    writeSidebar(storage, { ...value, rightPanelFollowsThread: false });
    assert.deepEqual(storage.json("poracode-panel"), bad);
  }
});

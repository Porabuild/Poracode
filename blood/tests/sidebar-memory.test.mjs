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
    "poracode-sidebar-ui": { state: { pinnedGithubWorkflows: { p1: [4] } }, version: 1 },
    "poracode-panel": { state: { gitPanelWidth: 400, threadSortMode: "updated" }, version: 1 },
  });
  writeSidebar(storage, value);
  assert.deepEqual(storage.json("poracode-sidebar-ui"), {
    state: {
      pinnedGithubWorkflows: { p1: [4] },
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
  assert.deepEqual(readSidebar(storage), value);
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
  assert.deepEqual(readSidebar(storage), value);
});

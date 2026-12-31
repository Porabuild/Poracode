import { strict as assert } from "node:assert";
import { test } from "node:test";
import { openPdfPreview } from "../packages/app_web/browser/pdf-preview.js";

function makeWindow() {
  const listeners = new Map();
  const intervals = new Map();
  let nextTimer = 1;
  const created = [];
  const revoked = [];
  const win = {
    openCalls: [],
    nextPopup: null,
    open(url, target) {
      this.openCalls.push([url, target]);
      return this.nextPopup;
    },
    URL: {
      createObjectURL(blob) {
        created.push(blob);
        return "blob:pdf-preview";
      },
      revokeObjectURL(url) {
        revoked.push(url);
      },
    },
    setInterval(fn, ms) {
      const id = nextTimer++;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearInterval(id) {
      intervals.delete(id);
    },
    addEventListener(name, fn) {
      const list = listeners.get(name) ?? [];
      list.push(fn);
      listeners.set(name, list);
    },
    removeEventListener(name, fn) {
      const list = listeners.get(name) ?? [];
      listeners.set(
        name,
        list.filter((item) => item !== fn),
      );
    },
    tickIntervals() {
      for (const { fn } of [...intervals.values()]) fn();
    },
    dispatch(name) {
      for (const fn of [...(listeners.get(name) ?? [])]) fn();
    },
    created,
    revoked,
  };
  return win;
}

// openPdfPreview.test.ts#1
await test("creates a browser tab with reveal so presentation matches link opens", async () => {
  const tabs = [];
  await openPdfPreview("C:\\Users\\me\\Biometric Reuse.pdf", undefined, {
    bridge: { browserCreateTab: async (payload) => tabs.push(payload) },
    window: makeWindow(),
  });
  assert.deepEqual(tabs, [
    {
      url: "file:///C:/Users/me/Biometric%20Reuse.pdf",
      activate: true,
      reveal: true,
    },
  ]);
});

// openPdfPreview.test.ts#2
await test("resolves project-relative paths before opening", async () => {
  const tabs = [];
  await openPdfPreview(
    "docs/a.pdf",
    { kind: "windows", path: "C:\\repo" },
    {
      bridge: { browserCreateTab: async (payload) => tabs.push(payload) },
      window: makeWindow(),
    },
  );
  assert.deepEqual(tabs, [
    {
      url: "file:///C:/repo/docs/a.pdf",
      activate: true,
      reveal: true,
    },
  ]);
});

// openPdfPreview.test.ts#3
await test("reserves a browser preview synchronously and releases its URL when closed", async () => {
  const win = makeWindow();
  const replaced = [];
  let closedCount = 0;
  const popup = {
    opener: win,
    closed: false,
    location: { replace: (url) => replaced.push(url) },
    close: () => closedCount++,
  };
  win.nextPopup = popup;
  let resolveAsset;
  const assetPromise = new Promise((r) => {
    resolveAsset = r;
  });
  const pending = openPdfPreview("poracode-draft-asset:pdf/document.pdf", undefined, {
    hasDesktopHost: () => false,
    readDraftAsset: () => assetPromise,
    bridge: {},
    window: win,
  });
  assert.deepEqual(win.openCalls, [["about:blank", "_blank"]]);
  assert.equal(popup.opener, null);
  resolveAsset({ blob: new Blob(["%PDF-preview"], { type: "application/pdf" }) });
  await pending;
  assert.deepEqual(replaced, ["blob:pdf-preview"]);
  assert.deepEqual(win.revoked, []);
  popup.closed = true;
  win.tickIntervals();
  assert.deepEqual(win.revoked, ["blob:pdf-preview"]);
  assert.equal(closedCount, 0);
});

// openPdfPreview.test.ts#4
await test("does not read bytes when the browser blocks the reserved preview", async () => {
  const win = makeWindow();
  win.nextPopup = null;
  let readCalls = 0;
  await openPdfPreview("poracode-draft-asset:pdf/document.pdf", undefined, {
    hasDesktopHost: () => false,
    readDraftAsset: () => {
      readCalls++;
      return Promise.resolve({ blob: new Blob() });
    },
    bridge: {},
    window: win,
  });
  assert.equal(win.openCalls.length, 1);
  assert.equal(readCalls, 0);
});

// openPdfPreview.test.ts#5
await test("closes the reserved preview when reading its bytes fails", async () => {
  const win = makeWindow();
  let closed = 0;
  win.nextPopup = { opener: win, close: () => closed++ };
  const errors = [];
  await openPdfPreview("poracode-draft-asset:pdf/document.pdf", undefined, {
    hasDesktopHost: () => false,
    readDraftAsset: () => Promise.reject(new Error("file unavailable")),
    bridge: {},
    window: win,
    console: { error: (...args) => errors.push(args) },
  });
  assert.equal(closed, 1);
  assert.equal(errors[0][0], "[poracode] client PDF preview failed");
});

// openPdfPreview.test.ts#6
await test("does not navigate a preview closed before its bytes arrive", async () => {
  const win = makeWindow();
  const replaced = [];
  const popup = {
    opener: win,
    closed: false,
    location: { replace: (url) => replaced.push(url) },
  };
  win.nextPopup = popup;
  let resolveAsset;
  const pending = openPdfPreview("poracode-draft-asset:pdf/document.pdf", undefined, {
    hasDesktopHost: () => false,
    readDraftAsset: () =>
      new Promise((r) => {
        resolveAsset = r;
      }),
    bridge: {},
    window: win,
  });
  popup.closed = true;
  resolveAsset({ blob: new Blob(["%PDF-preview"]) });
  await pending;
  assert.deepEqual(replaced, []);
});

// openPdfPreview.test.ts#7
await test("passes native import provenance to recovery before creating a desktop preview", async () => {
  const win = makeWindow();
  const bytes = new Uint8Array([37, 80, 68, 70, 45]);
  const readRefs = [];
  const previews = [];
  const reference = {
    path: "poracode-draft-asset:pdf/document.pdf",
    name: "document.pdf",
    mimeType: "application/pdf",
    source: { path: "/native/document.pdf" },
  };
  await openPdfPreview(reference, undefined, {
    hasDesktopHost: () => true,
    readDraftAsset: async (ref) => {
      readRefs.push(ref);
      return { blob: new Blob([bytes], { type: "application/pdf" }) };
    },
    bridge: {
      browserPreviewClientPdf: async (payload) => previews.push(payload),
    },
    window: win,
  });
  assert.deepEqual(readRefs, [reference]);
  assert.equal(previews.length, 1);
  assert.deepEqual(Array.from(previews[0].data), Array.from(bytes));
  assert.equal(win.openCalls.length, 0);
});

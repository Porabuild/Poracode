import { strict as assert } from "node:assert";
import { test } from "node:test";
import { mobilePlatform, observeViewport } from "../packages/app_web/browser/viewport.js";

function fixture(options = {}) {
  const calls = [];
  function styles() {
    const values = new Map();
    return {
      getPropertyValue(key) {
        return values.get(key) ?? "";
      },
      setProperty(key, value) {
        calls.push(["style", key, value]);
        values.set(key, value);
      },
      removeProperty(key) {
        calls.push(["remove", key]);
        values.delete(key);
      },
    };
  }
  const compact = Object.assign(new EventTarget(), { matches: options.compact ?? true });
  const coarse = Object.assign(new EventTarget(), { matches: false });
  const view = Object.assign(new EventTarget(), { height: 844, offsetTop: 0 });
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const env = Object.assign(new EventTarget(), {
    innerHeight: 844,
    visualViewport: view,
    navigator: options.nav,
    location: { href: "http://localhost/" + (options.sidebar ? "?surface=chat-sidebar" : "") },
    matchMedia: (query) => (query.includes("max-width") ? compact : coarse),
  });
  const attrs = new Set();
  const root = {
    clientHeight: 844,
    ownerDocument: doc,
    dataset: {},
    style: styles(),
    toggleAttribute(name, on) {
      calls.push(["attr", name, on]);
      if (on) attrs.add(name);
      else attrs.delete(name);
    },
  };
  const dispose = observeViewport({ style: styles() }, env, root, options.build);
  return { env, root, attrs, compact, coarse, view, doc, calls, dispose };
}

await test("desktop and compact web switch without remounting while narrow chat sidebars keep desktop menus", () => {
  const shell = fixture({ compact: false });
  assert.equal(shell.attrs.has("data-compact-layout"), false);
  shell.compact.matches = true;
  shell.compact.dispatchEvent(new Event("change"));
  assert.equal(shell.attrs.has("data-compact-layout"), true);
  shell.compact.matches = false;
  shell.compact.dispatchEvent(new Event("change"));
  assert.equal(shell.attrs.has("data-compact-layout"), false);
  shell.dispose();
  for (const options of [{ sidebar: true }, { build: "extension" }]) {
    const side = fixture(options);
    for (const width of [true, false, true]) {
      side.compact.matches = width;
      side.compact.dispatchEvent(new Event("change"));
      assert.equal(side.attrs.has("data-compact-layout"), false);
    }
    side.dispose();
  }
});

await test("mobile platform styling keeps touch MacIntel devices on iOS, separate from width and coarse input", () => {
  const windows = {
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
    platform: "Win32",
    maxTouchPoints: 0,
  };
  const mac = {
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15",
    platform: "MacIntel",
    maxTouchPoints: 0,
  };
  const ipad = {
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
    platform: "MacIntel",
    maxTouchPoints: 5,
    standalone: true,
  };
  assert.equal(mobilePlatform(windows), "windows");
  assert.equal(mobilePlatform(mac), "macos");
  assert.equal(mobilePlatform(ipad), "ios");
  assert.equal(mobilePlatform({ userAgent: "iPhone" }), "ios");
  assert.equal(mobilePlatform({ userAgent: "Android" }), "android");
  assert.equal(mobilePlatform({ userAgent: "X11" }), "web");
  const shell = fixture({ compact: false, nav: ipad });
  assert.equal(shell.root.dataset.mobilePlatform, "ios");
  assert.ok(shell.attrs.has("data-touch-device"));
  assert.ok(shell.attrs.has("data-mobile-standalone"));
  assert.ok(!shell.attrs.has("data-coarse-input"));
  shell.coarse.matches = true;
  shell.coarse.dispatchEvent(new Event("change"));
  assert.ok(shell.attrs.has("data-coarse-input"));
  assert.ok(!shell.attrs.has("data-compact-layout"));
  shell.dispose();
});

await test("pageshow recovers a missed viewport change and hidden PWAs defer resampling until visible", () => {
  const { compact, doc, env, attrs, dispose } = fixture();
  assert.ok(attrs.has("data-compact-layout"));
  compact.matches = false;
  env.dispatchEvent(new Event("pageshow"));
  assert.ok(!attrs.has("data-compact-layout"));
  compact.matches = true;
  env.dispatchEvent(new Event("orientationchange"));
  assert.ok(attrs.has("data-compact-layout"));
  compact.matches = false;
  doc.visibilityState = "hidden";
  doc.dispatchEvent(new Event("visibilitychange"));
  assert.ok(attrs.has("data-compact-layout"));
  doc.visibilityState = "visible";
  doc.dispatchEvent(new Event("visibilitychange"));
  assert.ok(!attrs.has("data-compact-layout"));
  dispose();
  compact.matches = true;
  env.dispatchEvent(new Event("resize"));
  assert.ok(!attrs.has("data-compact-layout"));
});

await test("the visual viewport avoids redundant writes, honors the keyboard threshold and clears every lift variable", () => {
  const { root, attrs, view, calls, dispose } = fixture();
  const property = (name) => root.style.getPropertyValue("--m-visual-viewport-" + name);
  assert.ok(!attrs.has("data-visual-keyboard-open"));
  assert.equal(property("height"), "");
  assert.equal(property("top"), "");
  calls.length = 0;
  view.dispatchEvent(new Event("resize"));
  view.height = 764;
  view.dispatchEvent(new Event("resize"));
  assert.deepEqual(calls, []);
  view.height = 520;
  view.offsetTop = 36;
  view.dispatchEvent(new Event("resize"));
  assert.ok(attrs.has("data-visual-keyboard-open"));
  assert.equal(property("height"), "520px");
  assert.equal(property("top"), "36px");
  assert.equal(calls.length, 3);
  calls.length = 0;
  view.dispatchEvent(new Event("scroll"));
  view.dispatchEvent(new Event("resize"));
  assert.deepEqual(calls, []);
  view.height = 844;
  view.offsetTop = 0;
  view.dispatchEvent(new Event("resize"));
  assert.ok(!attrs.has("data-visual-keyboard-open"));
  assert.equal(property("height"), "");
  assert.equal(property("top"), "");
  assert.equal(calls.filter(([op]) => op === "remove").length, 4);
  dispose();
});

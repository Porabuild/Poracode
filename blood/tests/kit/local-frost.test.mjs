import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

async function loadUpstreamFrost() {
  const dir = await mkdtemp(join(tmpdir(), "poraui-frost-"));
  const stage = execFileSync(
    "python3",
    [
      "-c",
      `import sys; from pathlib import Path; sys.path.insert(0, sys.argv[1]); import build, hero_runtime; d = Path(sys.argv[2]); (d / "abi.js").write_text(build.runtime("abi.js")); (d / "frost.js").write_bytes(hero_runtime.read(build.CACHE, "bindings/blood/gallery/browser/frost.js"))`,
      join(root, "scripts"),
      dir,
    ],
    { encoding: "utf8" },
  );
  void stage;
  const mod = await import(pathToFileURL(join(dir, "frost.js")).href);
  return {
    syncLocalFrost: mod.syncLocalFrost,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

function plane() {
  const elements = [];
  const overlay = {
    parentNode: {
      insertBefore(node, anchor) {
        assert.equal(anchor, overlay);
        elements.push(node);
      },
    },
    ownerDocument: {
      createElement(tag) {
        assert.equal(tag, "div");
        return {
          style: {},
          setAttribute(key, value) {
            this[key] = value;
          },
          remove() {
            elements.splice(elements.indexOf(this), 1);
          },
        };
      },
    },
  };
  return { elements, overlay };
}

await test("local frost is clipped to its rounded owners without adding a tab target", async (t) => {
  const { syncLocalFrost, cleanup } = await loadUpstreamFrost();
  t.after(cleanup);
  const { elements, overlay } = plane();
  const panel = { x: 43, y: 42, w: 54.67, h: 32, r: 8, a: 1 };
  syncLocalFrost(overlay, null);
  assert.equal(elements.length, 0);
  syncLocalFrost(overlay, [panel, { ...panel, y: 110, a: 0.4 }]);
  assert.equal(elements.length, 2);
  const first = elements[0];
  assert.equal(first["aria-hidden"], "true");
  assert.equal(first.tabIndex, undefined);
  assert.deepEqual(first.style, {
    position: "absolute",
    pointerEvents: "none",
    backdropFilter: "var(--blood-local-frost, blur(22px))",
    webkitBackdropFilter: "var(--blood-local-frost, blur(22px))",
    left: "43px",
    top: "42px",
    width: "54.67px",
    height: "32px",
    borderRadius: "8px",
    opacity: "1",
  });
  assert.equal(elements[1].style.opacity, "0.4");
  syncLocalFrost(overlay, [{ ...panel, x: 55 }]);
  assert.equal(elements.length, 1);
  assert.equal(elements[0], first);
  assert.equal(first.style.left, "55px");
  syncLocalFrost(overlay, null);
  assert.equal(elements.length, 0);
});

await test("invalid or full viewport material never expands into a local blur", async (t) => {
  const { syncLocalFrost, cleanup } = await loadUpstreamFrost();
  t.after(cleanup);
  const { elements, overlay } = plane();
  const panel = { x: 43, y: 42, w: 54.67, h: 32, r: 8, a: 1 };
  syncLocalFrost(overlay, [
    { ...panel, h: NaN },
    { ...panel, x: Infinity },
    { ...panel, w: 0 },
    { ...panel, r: 0, x: 0, y: 0, w: 1280, h: 800 },
    { ...panel, a: 0 },
  ]);
  assert.equal(elements.length, 0);
  syncLocalFrost(overlay, [panel]);
  overlay.parentNode = null;
  syncLocalFrost(overlay, [panel]);
  assert.equal(elements.length, 0);
  syncLocalFrost(null, [panel]);
});

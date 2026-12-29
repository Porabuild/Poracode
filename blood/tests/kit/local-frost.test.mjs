import { strict as assert } from "node:assert";
import test from "node:test";
import { syncLocalFrost } from "../../packages/app_web/browser/local-frost.js";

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

await test("local frost is clipped to its rounded owners without adding a tab target", () => {
  const { elements, overlay } = plane();
  const panel = { x: 43, y: 42, w: 54.67, h: 32, r: 8, a: 1 };
  syncLocalFrost(overlay, null);
  assert.equal(elements.length, 0);
  syncLocalFrost(overlay, [panel, { ...panel, y: 110, a: 0.4 }]);
  assert.equal(elements.length, 2);
  const first = elements[0];
  assert.equal(first["aria-hidden"], "true");
  assert.equal(first.tabIndex, undefined);
  assert.equal(first.className, "local-frost");
  assert.deepEqual(first.style, {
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

await test("invalid or full viewport material never expands into a local blur", () => {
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

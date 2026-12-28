import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
const bytes = await readFile(join(process.argv[2], "gallery/browser/atlas.js"));
const { TextLayout } = await import("data:text/javascript;base64," + bytes.toString("base64"));
const layout = new TextLayout();
function put(letterSpacing) {
  return layout.layout(
    [
      {
        text: "Options",
        x: 24,
        y: 12,
        w: 120,
        h: 24,
        size: 15,
        face: 2,
        alpha: 255,
        ink: "black",
        scaleY: 1,
        band: 0,
        align: 0,
        overlay: true,
        trimCap: false,
        bounds: [0, 0, 0, 0],
        letterSpacing,
      },
    ],
    390,
    844,
    3,
  );
}
assert.equal(put(0), true);
assert.equal(put(0), false);
assert.equal(put(-0.15), true);
assert.equal(put(-0.15), false);
assert.equal(put(0.75), true);
console.log("Passed retained glyph updates for signed letter spacing");

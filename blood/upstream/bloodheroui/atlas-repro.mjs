import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
const file = join(process.argv[2], "gallery/browser/atlas.js");
const src = (await readFile(file)).toString("base64");
const { paintLines, TextLayout, withFonts } = await import("data:text/javascript;base64," + src);
const clusters = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const result = [];
const ink = {
  measureText(s) {
    return { width: [...clusters.segment(s)].length * 8 };
  },
  fillText(...args) {
    assert.equal(args.length, 3);
    result.push(args);
  },
};
const run = {
  text: "one\ntwo",
  w: 48,
  h: 48,
  size: 13,
  lineHeight: 20,
  x: 0,
  y: 0,
  band: 0,
  face: 2,
  overlay: false,
};
function lines(text, expected, extra = {}) {
  result.length = 0;
  paintLines(ink, { ...run, text, ...extra }, 0, 24, 2);
  assert.deepEqual(
    result.map(([s]) => s),
    expected,
  );
}
lines("one\ntwo", ["one", "two"]);
assert.deepEqual(
  result.map(([, , y]) => y),
  [14, 34],
);
lines("東京東京東京", ["東京東京", "東京"], { w: 32 });
const emojiCluster = "👩‍👩‍👧‍👦";
lines(emojiCluster.repeat(7), [emojiCluster.repeat(3), emojiCluster.repeat(2) + "…"], { w: 24 });
lines("abcdefghij", ["abcde…"], { trimCap: true, h: 64 });
lines("one\ntwo\nthree", ["one", "two…"]);
const fonts = (gen, family) => withFonts([run], (face, size) => size + "px " + family, gen);
const plan = new TextLayout();
const changed = (gen, family) => plan.layout(fonts(gen, family), 500, 300, 2);
assert.equal(changed(1, "First"), true);
assert.equal(changed(1, "First"), false);
assert.equal(changed(1, "Other"), true);
assert.equal(changed(2, "Other"), true);
assert.equal(changed(2, "Other"), false);
assert.equal(run.cssFont, undefined);
console.log("Passed paragraph, grapheme, pitch and retained font invalidation checks");

import { strict as assert } from "node:assert";
import { test } from "node:test";
import { fieldHitClip } from "../packages/app_web/browser/field-hit.js";

await test("field actions reserve the exact left and right targets without clipping neighbors or trapping empty space", () => {
  const field = { role: 8, overlay: false, pad: [8, 32, 8, 36], rect: [50, 26, 300, 38] };
  const first = { role: 7, overlay: false, rect: [54, 32, 24, 24] };
  const last = { role: 7, overlay: false, rect: [322, 32, 24, 24] };
  assert.equal(fieldHitClip(field, [first, last], 7, 1), "inset(0 28px 0 28px)");
  assert.equal(
    fieldHitClip({ ...field, pad: [8, 50, 8, 12] }, [{ ...last, rect: [304, 23, 44, 44] }], 7, 1),
    "inset(0 46px 0 0px)",
  );
  assert.equal(fieldHitClip(field, [last], 7, 1.5), "inset(0 42px 0 0px)");
  assert.equal(fieldHitClip(field, [first], 7, 1), "inset(0 0px 0 28px)");
  for (const other of [
    { ...last, overlay: true },
    { ...last, role: 8 },
    { ...last, rect: [50, 0, 300, 300] },
    { ...last, rect: [350, 30, 24, 24] },
    { ...last, rect: [65, 26, 48, 38] },
  ])
    assert.equal(fieldHitClip(field, [other], 7, 1), "");
  assert.equal(fieldHitClip(field, [], 7, 1), "");
  assert.equal(fieldHitClip({ ...field, pad: null }, [last], 7, 1), "");
});

await test("resizable areas reserve only the scaled lower corner and keep ordinary text areas intact", () => {
  const area = { role: 8, overlay: false, pad: [8, 12, 8, 12], rect: [50, 26, 300, 76] };
  assert.equal(fieldHitClip(area, [], 7, 1), "");
  for (const scale of [1, 1.5, 2]) {
    const inset = "calc(100% - " + 16 * scale + "px)";
    assert.equal(
      fieldHitClip({ ...area, resizableArea: true }, [], 7, scale),
      "polygon(0 0,100% 0,100% " +
        inset +
        "," +
        inset +
        " " +
        inset +
        "," +
        inset +
        " 100%,0 100%)",
    );
  }
});

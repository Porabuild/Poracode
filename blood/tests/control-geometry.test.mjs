import { test } from "node:test";
import assert from "node:assert/strict";
import { compareGeometry, describeFinding } from "./control-geometry.mjs";
const view = { width: 540, height: 720 };
const button = (name, x = 10, y = 6, w = 28, h = 28) => ({ role: "button", name, x, y, w, h });
const compare = (a, b, opts) => compareGeometry(a, b, view, opts);

await test("aligned trees normalize labels and preserve repeated slots in any order", () => {
  const a = [button("Search"), button("Search", 70), button("New thread", 120)];
  assert.deepEqual(
    compare(a, [{ ...a[2], name: undefined, label: " NEW  thread " }, a[1], a[0]]).findings,
    [],
  );
  const { missing, matched, maxDrift } = compare(a, a.slice(1));
  assert.deepEqual([missing, matched, maxDrift], [1, 2, 0]);
});
await test("Cmd+K sections, System and commit actions cannot disappear or change role", () => {
  const a = ["Commands", "Projects", "System", "More commit options", "Revert"].map((n, i) =>
    button(n, 10, 40 * i),
  );
  const result = compare(a, [{ ...a[0], role: "option" }]);
  assert.equal(result.missing, 5);
  assert.equal(result.extra, 1);
  assert.match(result.findings.map(describeFinding).join(" "), /More commit options/u);
});
await test("4px header shift and 2px outline width drift use tight bounds", () => {
  const a = [button("Search"), { ...button("Outline", 10, 70, 100), variant: "outline" }];
  const b = [
    { ...a[0], y: 10 },
    { ...a[1], w: 102 },
  ];
  const boxes = compare(a, b).findings.filter((f) => f.kind === "box");
  assert.deepEqual(
    boxes.map((f) => [f.field, f.delta]),
    [
      ["y", 4],
      ["w", 2],
    ],
  );
  assert.match(describeFinding(boxes[0]), /Search.*10.0.*6.0.*\+4.0px/u);
  assert.equal(compare(a, b, { headerTolerance: 4, gapTolerance: 4 }).status, 0);
});
await test("zero toolbar gap fails even when both endpoint positions are within tolerance", () => {
  const a = [button("Search"), button("Add", 42, 10)];
  const b = [button("Search", 12), button("Add", 40, 10)];
  assert.equal(
    compare(a, b, { headerTolerance: 2 }).findings.find((f) => f.kind === "gap").after,
    0,
  );
});
await test("sidebar insets use the actual pane and vertical rhythm is independent", () => {
  const a = [button("Row", 10, 80, 180), button("Row", 14, 114, 176)];
  const b = [button("Row", 13, 82, 180), button("Row", 14, 112, 176)];
  const pane = { role: "separator", x: 200, y: 0, w: 16, h: 720 };
  const { findings } = compare([...a, pane], [...b, pane]);
  assert.ok(findings.some((f) => f.kind === "gap" && f.field === "y" && f.delta === -4));
  for (const field of ["left", "right"])
    assert.ok(findings.some((f) => f.kind === "inset" && f.field === field && f.ref === 10));
});
await test("540×720 MCP footer catches pre-clipped and overflowing buttons, including extras", () => {
  const b = [
    button("Cancel", 10, 700, 60, 1.6),
    button("Add", 90, 718.4, 60),
    button("Far", 541),
    button("Narrow", 8, 80, 15.9),
    button("Edge", -0.5),
    { ...button("Hidden", -30), visible: false },
  ];
  const { clipped, findings } = compare([], b);
  assert.equal(clipped, 4);
  assert.equal(findings[0].visible.h, 1.6);
  assert.equal(compare([], [button("Edge", -0.51)]).clipped, 1);
});

await test("live macOS clearance rejects overlap and independent horizontal or vertical drift", async () => {
  const { chromeDelta, windowGeometry } = await import("./chrome-geometry.mjs");
  const { default: sharp } = await import("sharp");
  const header = async (x, y, scale) => {
    const w = 400,
      h = 90;
    const chrome = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="' +
        w * scale +
        '" height="' +
        h * scale +
        '" viewBox="0 0 400 90">' +
        '<rect width="400" height="90" fill="#121217"/>' +
        ["#ff5f57", "#febc2e", "#28c840"]
          .map(
            (fill, i) => '<circle cx="' + (16 + i * 20) + '" cy="18" r="6" fill="' + fill + '"/>',
          )
          .join("") +
        '<rect x="' +
        x +
        '" y="' +
        y +
        '" width="16" height="14" fill="#f3f3f3"/></svg>',
    );
    return windowGeometry(
      await sharp(chrome).png().toBuffer(),
      { Width: w, Height: h },
      "dark",
      true,
    );
  };
  const a = await header(84, 11, 2);
  assert.equal(a.gap, 22);
  assert.equal(a.offset, 0);
  assert.equal(chromeDelta(a, await header(86, 12, 1)).status, 0);
  for (const [x, y] of [
    [87, 11],
    [84, 13],
    [60, 11],
  ])
    assert.equal(chromeDelta(a, await header(x, y, 2)).status, 2);
  assert.equal(chromeDelta({ gap: 1, offset: 0 }, { gap: 0, offset: 0 }).status, 2);
});

await test("fixed sidebar edge is measured separately from the last button and sparse text strokes", async () => {
  const { sidebarBounds } = await import("./scene-report.mjs");
  const { default: sharp } = await import("sharp");
  const image = await sharp(
    Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1440"><rect width="1080" height="1440" fill="#222"/><rect width="400" height="1440" fill="#111"/><rect x="310" y="12" width="50" height="28" fill="#fff"/></svg>',
    ),
  )
    .png()
    .toBuffer();
  const rows = [
    { ...button("Hide sidebar", 10, 650, 130), label: "Hide sidebar" },
    button("Content", 260),
  ];
  assert.equal(await sidebarBounds(image, rows, 2), 200);
  assert.equal(rows[0].container.w, 200);
  assert.equal(rows[1].container, undefined);
});

await test("Resize split allows a 10px handle, never an unusable or overflowing one", () => {
  for (const [w, h] of [
    [120, 10],
    [10, 120],
  ]) {
    const sep = { role: "separator", label: "Resize split", x: 10, y: 15, w, h };
    assert.equal(compare([sep], [sep]).status, 0);
    for (const bad of [
      { ...sep, w: 7 },
      { ...sep, h: 7 },
      { ...sep, x: -1 },
      { ...sep, w: 10, h: 10 },
    ])
      assert.equal(compare([sep], [bad]).clipped, 1);
  }
});
await test("a missing duplicate cannot steal a nearer shifted Close", () => {
  const a = button("Close", 10),
    b = button("Close", 1122);
  const result = compareGeometry([a, b], [{ ...b, x: 1122.4 }], { width: 1280, height: 800 });
  assert.equal(result.missing, 1);
  assert.equal(result.findings[0].ref.x, 10);
  assert.equal(result.maxDrift, 0.4);
});

await test("anonymous wrappers cannot inflate header drift or hide genuine named movement", () => {
  const viewport = { width: 1280, height: 800 };
  const ref = [button("", 86, 5, 24, 24), button("Search", 116, 7, 24, 24)];
  const after = [button("", 362, 38, 906, 38), ref[1]];
  const report = compareGeometry(ref, after, viewport);
  assert.equal(report.status, 2);
  assert.equal(report.ambiguous, 1);
  assert.equal(report.maxDrift, 0);
  assert.equal(report.matched, 1);
  const named = compareGeometry(
    [button("Plan line 1", 96, 124, 48)],
    [button("Plan line 1", 98, 120, 768)],
    viewport,
  );
  assert.equal(named.findings.find((f) => f.field === "w").delta, 720);
  assert.equal(named.maxDrift, 722);
});

await test("matched compact chrome labels cap only their intentionally short axis", () => {
  const c = button("Poracode", 8, 53.5, 53.125, 15);
  assert.equal(compare([c], [{ ...c, w: 53.112 }]).status, 0);
  assert.equal(compare([c], [{ ...c, h: 14 }]).clipped, 1);
  assert.equal(compare([c], [{ ...c, w: 15 }]).clipped, 1);
  assert.equal(compare([], [c]).clipped, 1);
});

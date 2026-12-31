import { test } from "node:test";
import { strict as assert } from "node:assert";
import { assignOwners, ownersFor } from "./owners.mjs";

await test("toolbar and sidebar commands remain separate while keeping the real name in both trees", () => {
  const entry = {
    desktop: [
      { name: "rail-search", label: "Search" },
      { name: "bar-search", label: "Search" },
    ],
    compact: ["Search"],
  };
  const items = [
    { label: "Search", x: 2, y: 4, w: 24, h: 24 },
    { label: "Search", x: 88, y: 7, w: 24, h: 24 },
  ];
  for (const platform of ["electron", "desktop-pwa"]) {
    const targets = ownersFor(entry, platform);
    const assigned = assignOwners(targets, items, "surface");
    assert.deepEqual(
      assigned.map((x) => [x.name, x.control.x]),
      [
        ["rail-search", 2],
        ["bar-search", 88],
      ],
    );
    assert.throws(() => assignOwners(targets, [items[0]], "surface"), /must have 2/);
    assert.throws(() => assignOwners(targets, [items[0], items[0]], "surface"), /Duplicate hit/);
  }
  const compact = ownersFor(entry, "mobile-pwa");
  assert.equal(compact.length, 1);
  assert.throws(() => assignOwners(compact, items, "surface"), /must have 1/);
  assert.throws(
    () => ownersFor(["Open files", "open-files"], "desktop-pwa"),
    /Duplicate kit owner/,
  );
  assert.throws(() => ownersFor(["../escape"], "desktop-pwa"), /match/);
});

await test("the global terminal appears only in native chrome while the panel terminal still has a separate owner", () => {
  const shell = {
    desktop: [
      { name: "header-terminal", label: "Terminal", nativeOnly: true },
      { name: "panel-terminal", label: "Terminal" },
    ],
    compact: ["More"],
  };
  assert.deepEqual(
    ownersFor(shell, "electron").map((item) => item.name),
    ["header-terminal", "panel-terminal"],
  );
  assert.deepEqual(
    ownersFor(shell, "desktop-pwa").map((item) => item.name),
    ["panel-terminal"],
  );
  assert.deepEqual(
    ownersFor(shell, "mobile-pwa").map((item) => item.name),
    ["More"],
  );
});

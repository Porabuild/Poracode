// Accessible names are not globally unique. A rail and the open sidebar can
// both offer Search. Name the fixture slots separately without renaming UI.
import { strict as assert } from "node:assert";

export function ownersFor(spec, surface) {
  const values = Array.isArray(spec)
    ? spec
    : spec[surface === "mobile-pwa" ? "compact" : "desktop"];
  assert.ok(Array.isArray(values), "Missing kit layout controls for " + surface);
  const owners = values
    .filter((entry) => !entry.nativeOnly || surface === "electron")
    .map((entry) => (typeof entry === "string" ? { name: entry, label: entry } : entry));
  const keys = new Set();
  for (const { name, label } of owners) {
    assert.ok(
      typeof name === "string" && name.length > 0 && typeof label === "string" && label.length > 0,
    );
    const key = name.toLowerCase().replaceAll(" ", "-");
    assert.match(key, /^[a-z0-9][a-z0-9.-]*$/u);
    assert.ok(!keys.has(key), "Duplicate kit owner " + name);
    keys.add(key);
  }
  return owners;
}

export function assignOwners(owners, tree, source) {
  const counts = new Map();
  for (const { label } of owners) counts.set(label, 1 + (counts.get(label) ?? 0));
  const instances = new Map();
  for (const [label, n] of counts) {
    const matches = tree.filter((c) => c.label === label);
    assert.equal(matches.length, n, source + " must have " + n + " " + label + " control(s)");
    assert.equal(
      new Set(matches.map((c) => [c.x, c.y, c.w, c.h].join("/"))).size,
      n,
      "Duplicate hit rect for " + label,
    );
    instances.set(label, matches);
  }
  return owners.map(({ name, label }) => ({ name, label, control: instances.get(label).shift() }));
}

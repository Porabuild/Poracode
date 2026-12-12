import assert from "node:assert/strict";
import { test } from "node:test";
import { requireChangelogEntry, resolveReleaseVersion } from "./resolve-release-version.mjs";

await test("advances past production even when the post-release bump never landed", () => {
  assert.equal(resolveReleaseVersion("1.8.0", ["v1.8.0"]), "1.8.1");
  assert.equal(resolveReleaseVersion("1.8.1", ["v1.8.0", "v1.8.1"]), "1.8.2");
});

await test("preserves an unreleased package version and ignores other release channels", () => {
  assert.equal(
    resolveReleaseVersion("1.9.0", ["v1.8.0", "v2.0.0-nightly.20260910", "release-draft-1"]),
    "1.9.0",
  );
  assert.equal(resolveReleaseVersion("1.8.1", []), "1.8.1");
});

await test("orders stable tags numerically and handles a stale package version", () => {
  assert.equal(resolveReleaseVersion("1.8.0", ["v1.10.9", "v1.9.20", "v1.10.10"]), "1.10.11");
});

await test("rejects a prerelease or malformed package version", () => {
  for (const version of ["1.8.0-nightly.1", "1.8", "01.8.0"]) {
    assert.throws(() => resolveReleaseVersion(version, []), /plain X.Y.Z/);
  }
});

await test("validates the entire stable release override before it reaches workflow outputs", () => {
  assert.equal(resolveReleaseVersion("1.2.3", ["v1.2.3"], ""), "1.2.4");
  assert.equal(resolveReleaseVersion("1.2.3", [], "2.0.0"), "2.0.0");
  for (const input of [
    "01.2.3",
    "1.02.3",
    "1.2.03",
    "1.2.3-nightly.4",
    "1.2.3\nother=1",
    "1.2.3\n",
  ]) {
    assert.throws(() => resolveReleaseVersion("1.2.3", [], input), /Stable version/);
  }
});

await test("a stable override cannot reuse a tag or bypass package validation", () => {
  assert.throws(() => resolveReleaseVersion("2.0.0", ["v1.8.2"], "1.8.2"), /already exists/);
  assert.throws(() => resolveReleaseVersion("invalid", [], "1.8.2"), /package.json version/);
});

await test("the stable preflight requires complete notes for the resolved version", () => {
  const version = "2.0.0";
  const entry = {
    version,
    title: "Update",
    summary: "Details",
    date: "2026-12-12",
    changes: [{ text: "Fixed" }],
  };
  const check = (overrides) =>
    requireChangelogEntry(version, { releases: [{ ...entry, ...overrides }] });
  check({});
  assert.throws(() => check({ version: "1.8.2" }), /No changelog entry/);
  for (const invalid of [
    { title: " " },
    { summary: null },
    { date: "2026-02-30" },
    { date: "tomorrow" },
    { changes: [] },
  ]) {
    assert.throws(() => check(invalid), /Changelog entry/);
  }
});

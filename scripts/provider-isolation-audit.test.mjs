import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  compareToBaseline,
  countProviderLiterals,
  main,
  providerIds,
} from "./provider-isolation-audit.mjs";

function fixture(files) {
  const root = mkdtempSync(join(tmpdir(), "provider-isolation-"));
  for (const directory of [
    "src/supervisor/agents/alpha",
    "src/supervisor/agents/beta",
    "src/supervisor/agents/base",
    "src/renderer/components/providers/alpha",
    "src/renderer/components/providers/beta",
    "scripts",
  ]) {
    mkdirSync(join(root, directory), { recursive: true });
  }
  for (const [path, contents] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), contents);
  }
  return root;
}

void test("provider ids are lowercase provider folders in the renderer plugin directory", () => {
  const root = fixture({});
  mkdirSync(join(root, "src/renderer/components/providers/common"), { recursive: true });
  mkdirSync(join(root, "src/renderer/components/providers/settings"), { recursive: true });
  try {
    assert.deepEqual(providerIds(root), ["alpha", "beta"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

void test("counts exact provider-id literals in shared code only", () => {
  const root = fixture({
    "src/shared/settings.ts": `if (kind === "alpha" || kind === 'beta') {}\nconst x = "alphabet";`,
    "src/shared/settings.test.ts": `expect("alpha").toBe("alpha");`,
    "src/supervisor/agents/alpha/index.ts": `export const id = "alpha";`,
    "src/renderer/components/providers/beta/index.tsx": `export const id = "beta";`,
  });
  try {
    assert.deepEqual(countProviderLiterals(root), { "src/shared/settings.ts": 2 });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

void test("audits shared base runtime subtree under src/supervisor/agents", () => {
  const root = fixture({
    "src/supervisor/agents/base/types.ts": `const alsoBad = 'beta';`,
    "src/supervisor/agents/alpha/index.ts": `export const ok = "alpha";`,
  });
  try {
    assert.deepEqual(countProviderLiterals(root), {
      "src/supervisor/agents/base/types.ts": 1,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

void test("audits shared Rust code without its tests and provider files", () => {
  const root = fixture({
    "native/hostd/src/launch.rs": [
      `fn a(id: &str) -> bool { id == "alpha" }`,
      "#[cfg(test)]",
      "#[allow(clippy::unwrap_used)]",
      "mod tests {",
      "    fn b() {",
      `        assert!(super::a("beta"));`,
      "    }",
      "}",
      `const LAST: &str = "beta";`,
      "",
    ].join("\n"),
    "native/hostd/src/launch/tests.rs": `const X: &str = "alpha";`,
    "native/hostd/src/native_supervisor/providers/common.rs": `const X: &str = "alpha";`,
    "native/crates/supervisor/src/alpha_client.rs": `const X: &str = "alpha";`,
    "native/crates/supervisor/src/alphabet.rs": `const X: &str = "alpha";`,
    "native/target/debug/out.rs": `const X: &str = "alpha";`,
  });
  try {
    assert.deepEqual(countProviderLiterals(root), {
      "native/crates/supervisor/src/alphabet.rs": 1,
      "native/hostd/src/launch.rs": 2,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

void test("tells the paging field from the provider of the same name", () => {
  const root = fixture({
    "src/renderer/components/providers/cursor/index.ts": "",
    "native/hostd/src/page.rs": [
      `let page = json!({ "cursor": 1 });`,
      `let a = page["cursor"].as_u64();`,
      `let b = page.get("cursor");`,
      `let c = opt_str(args, "cursor");`,
      `let d = kind == "cursor";`,
      `let e = matches!(kind, "alpha" | "cursor");`,
    ].join("\n"),
    "native/hostd/src/page_tests.rs": `const X: &str = "alpha";`,
  });
  try {
    assert.deepEqual(countProviderLiterals(root), { "native/hostd/src/page.rs": 3 });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

void test("fails on new or increased literals and reports shrinking debt", () => {
  assert.deepEqual(compareToBaseline({ a: 2, b: 1 }, { a: 2 }).regressions, [
    { file: "b", count: 1, allowed: 0 },
  ]);
  assert.deepEqual(compareToBaseline({ a: 3 }, { a: 2 }).regressions, [
    { file: "a", count: 3, allowed: 2 },
  ]);
  assert.deepEqual(compareToBaseline({}, { a: 2 }).improvements, [
    { file: "a", count: 0, allowed: 2 },
  ]);

  const root = fixture({ "src/shared/x.ts": `const k = "alpha";` });
  try {
    writeFileSync(join(root, "scripts/provider-isolation-baseline.json"), "{}\n");
    assert.equal(main(["--root", root]), 1);
    assert.equal(main(["--root", root, "--update"]), 0);
    assert.equal(main(["--root", root]), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { planLocalTests } from "./local-test-impact.mjs";

const testDirectory = dirname(fileURLToPath(import.meta.url));

function findRepositoryRoot(start) {
  let directory = start;
  for (;;) {
    if (
      fs.existsSync(join(directory, "package.json")) &&
      fs.existsSync(join(directory, "vitest.config.ts"))
    ) {
      return directory;
    }
    const parent = dirname(directory);
    if (parent === directory) throw new Error(`repository root not found above ${start}`);
    directory = parent;
  }
}

const repositoryRoot = findRepositoryRoot(testDirectory);

function tempRoot(t) {
  const root = fs.mkdtempSync(join(os.tmpdir(), "local-test-impact-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function write(root, path, contents = "") {
  const absolute = join(root, path);
  fs.mkdirSync(dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, contents);
}

function plan(root, changes) {
  return planLocalTests(
    changes.map((path) => (typeof path === "string" ? { path, status: "modified" } : path)),
    root,
  );
}

function planReal(...paths) {
  return plan(repositoryRoot, paths);
}

await test("an empty change set runs nothing", () => {
  assert.deepEqual(planLocalTests([], repositoryRoot), {
    mode: "none",
    paths: [],
    reason: "no changed files",
  });
});

await test("collected test-only changes use the native related graph, preserving odd names", (t) => {
  const root = tempRoot(t);
  for (const path of ["src/z.test.ts", "src/with space [a].test.ts", "src/a.test.ts"]) {
    write(root, path, "// test\n");
  }
  assert.deepEqual(plan(root, ["src/z.test.ts", "src/with space [a].test.ts", "src/a.test.ts"]), {
    mode: "related",
    paths: ["src/a.test.ts", "src/with space [a].test.ts", "src/z.test.ts"],
    reason: "related to src/a.test.ts, src/with space [a].test.ts, src/z.test.ts",
  });
});

await test("a single changed leaf test runs exactly that file", (t) => {
  const root = tempRoot(t);
  write(root, "src/leaf.test.ts", "// test\n");
  assert.deepEqual(plan(root, ["src/leaf.test.ts"]), {
    mode: "files",
    paths: ["src/leaf.test.ts"],
    reason: "test files: src/leaf.test.ts",
  });
  assert.deepEqual(plan(root, [{ path: "src/leaf.test.ts", status: "added" }]), {
    mode: "files",
    paths: ["src/leaf.test.ts"],
    reason: "test files: src/leaf.test.ts",
  });
});

await test("a TUI test importing the changed root test keeps the related graph", (t) => {
  const root = tempRoot(t);
  write(root, "src/shared/leaf.test.ts", "// test\n");
  write(root, "tui/src/consumer.test.ts", 'import "../../src/shared/leaf.test";\n');
  assert.deepEqual(plan(root, ["src/shared/leaf.test.ts"]), {
    mode: "related",
    paths: ["src/shared/leaf.test.ts"],
    reason: "related to src/shared/leaf.test.ts",
    tuiTests: ["tui/src/consumer.test.ts"],
    separateCommands: ["bun run tui:test"],
  });
});

await test("a mixed source and test edit goes through one related invocation", (t) => {
  const root = tempRoot(t);
  write(root, "src/mixed.ts", "export const value = 1;\n");
  write(root, "src/mixed.test.ts", "import { value } from './mixed';\n");
  assert.deepEqual(plan(root, ["src/mixed.test.ts", "src/mixed.ts"]), {
    mode: "related",
    paths: ["src/mixed.test.ts", "src/mixed.ts"],
    reason: "related to src/mixed.test.ts, src/mixed.ts",
  });
});

await test("ordinary source changes are never skipped for lacking a sibling test", (t) => {
  const root = tempRoot(t);
  write(root, "src/orphan.ts", "export const orphan = 1;\n");
  assert.deepEqual(plan(root, ["src/orphan.ts"]), {
    mode: "related",
    paths: ["src/orphan.ts"],
    reason: "related to src/orphan.ts",
  });
});

await test("changed tests imported with explicit extensions or side effects use related", (t) => {
  const root = tempRoot(t);
  write(root, "src/first.test.ts", "export const first = 1;\n");
  write(root, "src/second.test.ts", 'import "./first.test.ts";\n');
  write(root, "src/third.test.ts", 'import { first } from "./first.test";\n');
  assert.deepEqual(plan(root, ["src/first.test.ts"]), {
    mode: "related",
    paths: ["src/first.test.ts"],
    reason: "related to src/first.test.ts",
  });
});

await test("snapshot changes run the owning test and separate owners keep their command", (t) => {
  const root = tempRoot(t);
  write(root, "src/thing.test.ts", "// test\n");
  write(root, "src/__snapshots__/thing.test.ts.snap", "// snapshot\n");
  assert.deepEqual(plan(root, ["src/__snapshots__/thing.test.ts.snap"]), {
    mode: "files",
    paths: ["src/thing.test.ts"],
    reason: "test files: src/thing.test.ts",
  });
  assert.deepEqual(
    plan(root, [{ path: "src/__snapshots__/thing.test.ts.snap", status: "deleted" }]),
    {
      mode: "files",
      paths: ["src/thing.test.ts"],
      reason: "test files: src/thing.test.ts",
    },
  );

  fs.rmSync(join(root, "src/thing.test.ts"));
  assert.equal(plan(root, ["src/__snapshots__/thing.test.ts.snap"]).mode, "full");

  write(root, "src/browser.chromium.test.tsx", "// browser\n");
  write(root, "src/__snapshots__/browser.chromium.test.tsx.snap", "// snapshot\n");
  assert.deepEqual(plan(root, ["src/__snapshots__/browser.chromium.test.tsx.snap"]), {
    mode: "none",
    paths: [],
    reason: "separate suites only: browser Vitest config",
    separateCommands: ["bun run test:browser"],
  });
});

await test("TUI test-only edits select test files; implementation edits select the full suite", (t) => {
  const root = tempRoot(t);
  write(root, "tui/src/a.test.ts", "// tui test\n");
  write(root, "tui/src/a.ts", "export const a = 1;\n");
  assert.deepEqual(plan(root, ["tui/src/a.test.ts"]), {
    mode: "none",
    paths: [],
    reason: "separate suites only: TUI (bun test)",
    tuiTests: ["tui/src/a.test.ts"],
    separateCommands: ["bun run tui:test"],
  });
  assert.deepEqual(plan(root, ["tui/src/a.ts"]), {
    mode: "none",
    paths: [],
    reason: "separate suites only: TUI (bun test)",
    tuiTests: [],
    separateCommands: ["bun run tui:test"],
  });
  assert.deepEqual(plan(root, ["tui/src/a.test.ts", "tui/src/a.ts"]), {
    mode: "none",
    paths: [],
    reason: "separate suites only: TUI (bun test)",
    tuiTests: [],
    separateCommands: ["bun run tui:test"],
  });
  assert.deepEqual(plan(root, [{ path: "tui/src/a.test.ts", status: "deleted" }]), {
    mode: "none",
    paths: [],
    reason: "separate suites only: TUI (bun test)",
    tuiTests: [],
    separateCommands: ["bun run tui:test"],
  });

  const imported = tempRoot(t);
  write(imported, "tui/src/first.test.ts", "export const first = 1;\n");
  write(imported, "tui/src/second.test.ts", 'import "./first.test.ts";\n');
  assert.deepEqual(plan(imported, ["tui/src/first.test.ts"]), {
    mode: "none",
    paths: [],
    reason: "separate suites only: TUI (bun test)",
    tuiTests: [],
    separateCommands: ["bun run tui:test"],
  });

  const vendored = tempRoot(t);
  write(vendored, "tui/src/first.test.ts", "export const first = 1;\n");
  write(vendored, "tui/node_modules/pkg/vendor.test.ts", 'import "../../src/first.test.ts";\n');
  assert.deepEqual(plan(vendored, ["tui/src/first.test.ts"]), {
    mode: "none",
    paths: [],
    reason: "separate suites only: TUI (bun test)",
    tuiTests: ["tui/src/first.test.ts"],
    separateCommands: ["bun run tui:test"],
  });

  const upstream = tempRoot(t);
  write(upstream, "tui/src/first.test.ts", "export const first = 1;\n");
  write(
    upstream,
    "tui/opencode/packages/upstream/vendor.test.ts",
    'import "../../../../src/first.test.ts";\n',
  );
  assert.deepEqual(plan(upstream, ["tui/src/first.test.ts"]), {
    mode: "none",
    paths: [],
    reason: "separate suites only: TUI (bun test)",
    tuiTests: ["tui/src/first.test.ts"],
    separateCommands: ["bun run tui:test"],
  });

  const spec = tempRoot(t);
  write(spec, "tui/src/leaf.spec.ts", "export const leaf = 1;\n");
  assert.deepEqual(plan(spec, ["tui/src/leaf.spec.ts"]), {
    mode: "none",
    paths: [],
    reason: "separate suites only: TUI (bun test)",
    tuiTests: ["tui/src/leaf.spec.ts"],
    separateCommands: ["bun run tui:test"],
  });

  const reachable = tempRoot(t);
  write(reachable, "tui/src/first.test.ts", "export const first = 1;\n");
  write(reachable, "tui/opencode/helper.ts", 'export { first } from "../src/first.test.ts";\n');
  write(reachable, "tui/src/outer.test.ts", 'import { first } from "../opencode/helper.ts";\n');
  assert.deepEqual(plan(reachable, ["tui/src/first.test.ts"]), {
    mode: "none",
    paths: [],
    reason: "separate suites only: TUI (bun test)",
    tuiTests: [],
    separateCommands: ["bun run tui:test"],
  });

  const dynamic = tempRoot(t);
  write(dynamic, "tui/src/first.test.ts", "export const first = 1;\n");
  write(
    dynamic,
    "tui/src/second.test.ts",
    'const stem = ["fi", "rst"].join("");\nawait import("./" + stem + ".test.ts");\n',
  );
  assert.deepEqual(plan(dynamic, ["tui/src/first.test.ts"]), {
    mode: "none",
    paths: [],
    reason: "separate suites only: TUI (bun test)",
    tuiTests: [],
    separateCommands: ["bun run tui:test"],
  });
});

await test("computed TUI imports match true directory prefixes and ignore prefix siblings", (t) => {
  const root = tempRoot(t);
  write(root, "src/shared/dynamic.ts", "export const n = 1;\n");
  write(root, "src/shared-other/dynamic.ts", "export const n = 1;\n");
  write(root, "src/locales/en.ts", "export const locale = 1;\n");
  write(
    root,
    "tui/src/consumer.test.ts",
    [
      'const name = ["dyna", "mic"].join("");',
      'await import("../../src/shared/" + name + ".ts");',
      "",
    ].join("\n"),
  );
  write(
    root,
    "tui/src/locale.test.ts",
    ['const locale = "en";', 'await import("../../src/locales/" + locale + ".ts");', ""].join("\n"),
  );

  const shared = plan(root, ["src/shared/dynamic.ts"]);
  assert.deepEqual(shared.tuiTests, []);
  assert.ok(shared.separateCommands.includes("bun run tui:test"));

  const sibling = plan(root, ["src/shared-other/dynamic.ts"]);
  assert.equal(sibling.tuiTests, undefined);

  const locale = plan(root, ["src/locales/en.ts"]);
  assert.deepEqual(locale.tuiTests, []);

  const template = tempRoot(t);
  write(template, "src/shared/dynamic.ts", "export const n = 1;\n");
  write(
    template,
    "tui/src/template.test.ts",
    'const name = "dynamic";\nawait import(`../../src/shared/${name}.ts`);\n',
  );
  assert.deepEqual(plan(template, ["src/shared/dynamic.ts"]).tuiTests, []);

  const variable = tempRoot(t);
  write(variable, "src/shared/dynamic.ts", "export const n = 1;\n");
  write(
    variable,
    "tui/src/variable.test.ts",
    [
      'const name = "dynamic";',
      'const target = "../../src/shared/" + name + ".ts";',
      "await import(target);",
      "",
    ].join("\n"),
  );
  assert.deepEqual(plan(variable, ["src/shared/dynamic.ts"]).tuiTests, []);

  const opaque = tempRoot(t);
  write(opaque, "src/shared/dynamic.ts", "export const n = 1;\n");
  write(opaque, "tui/src/opaque.test.ts", "await import(target);\n");
  assert.deepEqual(plan(opaque, ["src/shared/dynamic.ts"]).tuiTests, []);

  const partial = tempRoot(t);
  write(partial, "src/shared/dynamic.ts", "export const n = 1;\n");
  write(partial, "src/shared-other/dynamic.ts", "export const n = 1;\n");
  write(
    partial,
    "tui/src/partial.test.ts",
    'const rest = "mic";\nawait import("../../src/shared/dyna" + rest + ".ts");\n',
  );
  assert.deepEqual(plan(partial, ["src/shared/dynamic.ts"]).tuiTests, []);
  assert.equal(plan(partial, ["src/shared-other/dynamic.ts"]).tuiTests, undefined);

  const deleted = tempRoot(t);
  write(deleted, "tui/src/deleted.test.ts", 'import "../../src/shared/gone";\n');
  const removed = plan(deleted, [{ path: "src/shared/gone.ts", status: "deleted" }]);
  assert.ok(Array.isArray(removed.tuiTests));
  assert.ok(removed.separateCommands.includes("bun run tui:test"));

  const partialComponent = tempRoot(t);
  write(partialComponent, "src/shared/dynamic.ts", "export const n = 1;\n");
  write(
    partialComponent,
    "tui/src/component.test.ts",
    'const rest = "red/dynamic";\nawait import("../../src/sha" + rest + ".ts");\n',
  );
  assert.deepEqual(plan(partialComponent, ["src/shared/dynamic.ts"]).tuiTests, []);

  const jsSuffix = tempRoot(t);
  write(jsSuffix, "src/shared/dynamic.ts", "export const n = 1;\n");
  write(
    jsSuffix,
    "tui/src/js-suffix.test.ts",
    'const name = "dynamic";\nawait import("../../src/shared/" + name + ".js");\n',
  );
  assert.deepEqual(plan(jsSuffix, ["src/shared/dynamic.ts"]).tuiTests, []);

  const disjoint = tempRoot(t);
  write(disjoint, "src/shared/dynamic.ts", "export const n = 1;\n");
  write(
    disjoint,
    "tui/src/disjoint.test.ts",
    'const name = "dynamic";\nawait import("../../src/other/" + name + ".ts");\n',
  );
  assert.equal(plan(disjoint, ["src/shared/dynamic.ts"]).tuiTests, undefined);
});

await test("bounded computed TUI imports follow re-export bridges and stay selective", (t) => {
  const root = tempRoot(t);
  write(root, "src/shared/value.ts", "export const value = 1;\n");
  write(root, "src/shared/other.ts", "export const other = 1;\n");
  write(root, "tui/src/bridge.ts", 'export { value } from "../../src/shared/value.ts";\n');
  write(
    root,
    "tui/src/consumer.test.ts",
    'const bridge = await import("./brid" + "ge.ts");\nexpect(bridge.value).toBe(1);\n',
  );

  const hit = plan(root, ["src/shared/value.ts"]);
  assert.deepEqual(hit.tuiTests, []);
  assert.ok(hit.separateCommands.includes("bun run tui:test"));

  const miss = plan(root, ["src/shared/other.ts"]);
  assert.equal(miss.tuiTests, undefined);
  assert.equal(miss.separateCommands, undefined);

  const nested = tempRoot(t);
  write(nested, "src/shared/deep.ts", "export const deep = 1;\n");
  write(nested, "tui/src/outer.test.ts", 'await import("./brid" + "ge.ts");\n');
  write(
    nested,
    "tui/src/bridge.ts",
    'const inner = await import("./mix" + "ed.ts");\nexport const deep = inner.deep;\n',
  );
  write(nested, "tui/src/mixed.ts", 'export { deep } from "../../src/shared/deep.ts";\n');

  const nestedHit = plan(nested, ["src/shared/deep.ts"]);
  assert.deepEqual(nestedHit.tuiTests, []);
  assert.ok(nestedHit.separateCommands.includes("bun run tui:test"));

  const patterned = tempRoot(t);
  write(patterned, "src/shared/value.ts", "export const value = 1;\n");
  write(patterned, "src/shared/other.ts", "export const other = 1;\n");
  write(
    patterned,
    "tui/src/bridges/value.ts",
    'export { value } from "../../../src/shared/value.ts";\n',
  );
  write(
    patterned,
    "tui/src/pattern.test.ts",
    'const name = "value";\nawait import(`./bridges/${name}.ts`);\n',
  );

  const patternedHit = plan(patterned, ["src/shared/value.ts"]);
  assert.deepEqual(patternedHit.tuiTests, []);
  assert.ok(patternedHit.separateCommands.includes("bun run tui:test"));

  const patternedMiss = plan(patterned, ["src/shared/other.ts"]);
  assert.equal(patternedMiss.tuiTests, undefined);
  assert.equal(patternedMiss.separateCommands, undefined);

  const nestedPattern = tempRoot(t);
  write(nestedPattern, "src/shared/deep.ts", "export const deep = 1;\n");
  write(
    nestedPattern,
    "tui/src/pattern.test.ts",
    'const name = "value";\nawait import(`./bridges/${name}.ts`);\n',
  );
  write(
    nestedPattern,
    "tui/src/bridges/value.ts",
    'const inner = await import("./nested/" + "value.ts");\nexport const value = inner.value;\n',
  );
  write(
    nestedPattern,
    "tui/src/bridges/nested/value.ts",
    'export { value } from "../../../../src/shared/deep.ts";\n',
  );

  const nestedPatternHit = plan(nestedPattern, ["src/shared/deep.ts"]);
  assert.deepEqual(nestedPatternHit.tuiTests, []);
  assert.ok(nestedPatternHit.separateCommands.includes("bun run tui:test"));

  const prefixed = tempRoot(t);
  write(prefixed, "src/shared/value.ts", "export const value = 1;\n");
  write(
    prefixed,
    "tui/src/bridge/mod.ts",
    'export { value } from "../../../src/shared/value.ts";\n',
  );
  write(
    prefixed,
    "tui/src/prefix.test.ts",
    'const name = "ge";\nawait import("./brid" + name + "/mod.ts");\n',
  );

  const prefixedHit = plan(prefixed, ["src/shared/value.ts"]);
  assert.deepEqual(prefixedHit.tuiTests, []);
  assert.ok(prefixedHit.separateCommands.includes("bun run tui:test"));

  const sourceBuild = tempRoot(t);
  write(sourceBuild, "src/shared/value.ts", "export const value = 1;\n");
  write(sourceBuild, "src/build/bridge.ts", 'export { value } from "../shared/value.ts";\n');
  write(
    sourceBuild,
    "tui/src/build.test.ts",
    'const name = "bridge";\nawait import(`../../src/build/${name}.ts`);\n',
  );

  const sourceBuildHit = plan(sourceBuild, ["src/shared/value.ts"]);
  assert.deepEqual(sourceBuildHit.tuiTests, []);
  assert.ok(sourceBuildHit.separateCommands.includes("bun run tui:test"));

  const opaque = tempRoot(t);
  write(opaque, "src/shared/value.ts", "export const value = 1;\n");
  write(opaque, "src/shared/unrelated.ts", "export const unrelated = 1;\n");
  write(opaque, "tui/src/consumer.test.ts", 'await import("./brid" + "ge.ts");\n');
  write(opaque, "tui/src/bridge.ts", "export const load = (target: string) => import(target);\n");

  const opaqueHit = plan(opaque, ["src/shared/value.ts"]);
  assert.deepEqual(opaqueHit.tuiTests, []);
  assert.ok(opaqueHit.separateCommands.includes("bun run tui:test"));

  const opaqueUnrelated = plan(opaque, ["src/shared/unrelated.ts"]);
  assert.deepEqual(opaqueUnrelated.tuiTests, []);
  assert.ok(opaqueUnrelated.separateCommands.includes("bun run tui:test"));
});

await test("TUI i18n shim and type-only imports keep locale catalogs and layout types out of TUI tests", () => {
  const rootTest = planReal("src/shared/utilitySelection.test.ts");
  assert.equal(rootTest.mode, "files");
  assert.deepEqual(rootTest.paths, ["src/shared/utilitySelection.test.ts"]);
  assert.equal(rootTest.tuiTests, undefined);

  // tui/src/desktop/bunPlugin.ts replaces src/renderer/i18n/i18n.ts with tui/src/desktop/i18n.ts,
  // so TUI tests never load .po catalogs.
  const locale = planReal("src/renderer/locales/en/messages.po");
  assert.equal(locale.tuiTests, undefined);
  assert.equal(locale.separateCommands, undefined);

  // Type-only imports (e.g. `import type { PaneLayout }`) are erased at runtime and must not
  // pull TUI tests into the closure.
  const layout = planReal("src/shared/paneLayout.ts");
  assert.equal(layout.tuiTests, undefined);

  // Editing the shimmed TUI i18n stand-in itself still triggers TUI tests.
  const tuiShim = planReal("tui/src/desktop/i18n.ts");
  assert.deepEqual(tuiShim.tuiTests, []);
  assert.ok(tuiShim.separateCommands.includes("bun run tui:test"));
});

await test("every locale catalog runs its catalog readers instead of the full suite", () => {
  const locales = fs.readdirSync(join(repositoryRoot, "src/renderer/locales"));
  assert.ok(locales.length > 1);
  for (const locale of locales) {
    const result = planReal(`src/renderer/locales/${locale}/messages.po`);
    assert.notEqual(result.mode, "full", `${locale}: ${result.reason}`);
    for (const reader of [
      "src/main/i18n/promotionMessages.generated.test.ts",
      "src/renderer/components/crew/crewTemplates.test.ts",
      "src/renderer/i18n/i18n.test.ts",
    ]) {
      assert.ok(result.paths.includes(reader), `${locale} misses ${reader}`);
    }
    assert.deepEqual(result.nodeTests, ["scripts/generate-native-news-catalog.test.mjs"]);
  }
});

await test("catalog edits relate the sources of changed entries, not the catalog", (t) => {
  const root = tempRoot(t);
  for (const reader of [
    "src/main/i18n/promotionMessages.generated.test.ts",
    "src/renderer/components/crew/crewTemplates.test.ts",
    "src/renderer/i18n/i18n.test.ts",
  ]) {
    write(root, reader, "// catalog reader\n");
  }
  write(root, "src/renderer/a.tsx", "export const a = 1;\n");
  write(root, "src/renderer/b.tsx", "export const b = 1;\n");
  write(root, "src/renderer/c.tsx", "export const c = 1;\n");
  write(root, "src/renderer/locale.test.ts", 'const settings = { locale: "de" };\n');
  const catalog = (header, a, gone = true) =>
    [
      `msgid ""\nmsgstr ""\n"POT-Creation-Date: ${header}\\n"`,
      `#: src/renderer/a.tsx\nmsgid "A"\nmsgstr "${a}"`,
      '#: src/renderer/b.tsx\nmsgid "B"\nmsgstr ""\n"B multi"',
      ...(gone ? ['#: src/renderer/c.tsx\nmsgid "C"\nmsgstr "C"'] : []),
      "",
    ].join("\n\n");
  const path = "src/renderer/locales/de/messages.po";
  write(root, path, catalog("1", "A"));
  git(root, ["init", "--quiet"]);
  git(root, ["config", "user.email", "test@example.com"]);
  git(root, ["config", "user.name", "Test"]);
  git(root, ["add", "-A"]);
  git(root, ["commit", "--quiet", "--no-gpg-sign", "-m", "base"]);

  const planned = (changes) =>
    planLocalTests(
      changes.map((change) => ({ path: change, status: "modified" })),
      root,
      { base: "HEAD" },
    );
  write(root, path, catalog("2", "A"));
  const header = planned([path]);
  assert.equal(header.mode, "files");
  assert.ok(!header.paths.includes(path));
  assert.ok(header.paths.includes("src/renderer/locale.test.ts"));

  write(root, path, catalog("2", "A changed", false));
  const edited = planned([path]);
  assert.equal(edited.mode, "related");
  assert.ok(edited.paths.includes("src/renderer/a.tsx"));
  assert.ok(edited.paths.includes("src/renderer/c.tsx"));
  assert.ok(!edited.paths.includes("src/renderer/b.tsx"));
  assert.ok(!edited.paths.includes(path));

  // CRLF checkouts, contexts, and new entries compare by entry, not by bytes.
  write(root, "src/renderer/d.tsx", "export const d = 1;\n");
  write(
    root,
    path,
    `${catalog("1", "A changed", false)}#: src/renderer/d.tsx\nmsgctxt "menu"\nmsgid "A"\nmsgstr "D"\n`.replace(
      /\n/gu,
      "\r\n",
    ),
  );
  const contexts = planned([path]);
  assert.ok(contexts.paths.includes("src/renderer/d.tsx"));
  assert.ok(contexts.paths.includes("src/renderer/a.tsx"));
  assert.ok(!contexts.paths.includes("src/renderer/b.tsx"));

  // Without a base the catalog itself stays in the related graph.
  assert.ok(plan(root, [path]).paths.includes(path));

  // A new catalog relates itself rather than every source it references.
  const added = "src/renderer/locales/fr/messages.po";
  write(root, added, catalog("1", "A"));
  const created = planLocalTests([{ path: added, status: "added" }], root, { base: "HEAD" });
  assert.ok(created.paths.includes(added));
  assert.ok(!created.paths.includes("src/renderer/a.tsx"));
});

await test("a data-only catalog import in the TUI graph keeps TUI selection per file", (t) => {
  const root = tempRoot(t);
  write(
    root,
    "src/i18n.ts",
    "export const load = (locale: string) => import(`./locales/${locale}/messages.po`);\n",
  );
  write(root, "src/locales/en/messages.po", 'msgid "a"\nmsgstr "a"\n');
  write(root, "tui/src/loader.test.ts", 'import { load } from "../../src/i18n.ts";\n');
  write(root, "tui/src/leaf.test.ts", "export const leaf = 1;\n");
  assert.deepEqual(plan(root, ["tui/src/leaf.test.ts"]).tuiTests, ["tui/src/leaf.test.ts"]);
  assert.deepEqual(plan(root, ["src/locales/en/messages.po"]).tuiTests, ["tui/src/loader.test.ts"]);

  // A computed code import still makes the TUI graph incomplete.
  write(
    root,
    "src/i18n.ts",
    "export const load = (name: string) => import(`./modules/${name}.ts`);\n",
  );
  assert.deepEqual(plan(root, ["tui/src/leaf.test.ts"]).tuiTests, []);
});

await test("non-TUI sources still contribute reachable TUI consumers, including mixed edits", (t) => {
  const root = tempRoot(t);
  write(root, "src/shared/tuiBootstrap.ts", "export const bootstrap = 1;\n");
  write(root, "tui/src/bootstrap.test.ts", 'import { bootstrap } from "@/shared/tuiBootstrap";\n');
  assert.deepEqual(plan(root, ["src/shared/tuiBootstrap.ts"]), {
    mode: "related",
    paths: ["src/shared/tuiBootstrap.ts"],
    reason: "related to src/shared/tuiBootstrap.ts",
    tuiTests: ["tui/src/bootstrap.test.ts"],
    separateCommands: ["bun run tui:test"],
  });

  write(root, "src/renderer/utils/formatTime.test.ts", "// root unit\n");
  const mixed = plan(root, ["src/shared/tuiBootstrap.ts", "src/renderer/utils/formatTime.test.ts"]);
  assert.equal(mixed.mode, "related");
  assert.ok(mixed.paths.includes("src/shared/tuiBootstrap.ts"));
  assert.ok(mixed.paths.includes("src/renderer/utils/formatTime.test.ts"));
  assert.ok(mixed.tuiTests.includes("tui/src/bootstrap.test.ts"));

  const real = planReal("src/shared/tuiBootstrap.ts");
  assert.equal(real.mode, "related");
  assert.ok(real.tuiTests.includes("tui/src/bootstrap.test.ts"));
  assert.ok(real.separateCommands.includes("bun run tui:test"));

  const aliased = tempRoot(t);
  write(
    aliased,
    "tui/tsconfig.json",
    [
      "{",
      "  // JSONC aliases, as shipped",
      '  "compilerOptions": {',
      '    "paths": {',
      '      "@/renderer/state/slices/runtimeEventSlice": ["../src/renderer/state/slices/runtimeChatItem.ts"]',
      "    }",
      "  }",
      "}",
      "",
    ].join("\n"),
  );
  write(aliased, "src/renderer/state/slices/runtimeChatItem.ts", "export const item = 1;\n");
  write(
    aliased,
    "tui/src/adapter/alias.test.ts",
    'import { item } from "@/renderer/state/slices/runtimeEventSlice";\n',
  );
  assert.deepEqual(plan(aliased, ["src/renderer/state/slices/runtimeChatItem.ts"]), {
    mode: "related",
    paths: ["src/renderer/state/slices/runtimeChatItem.ts"],
    reason: "related to src/renderer/state/slices/runtimeChatItem.ts",
    tuiTests: ["tui/src/adapter/alias.test.ts"],
    separateCommands: ["bun run tui:test"],
  });
});

await test("perf test suffixes follow the real Vitest include/exclude split", (t) => {
  const root = tempRoot(t);
  write(root, "src/a.perf.test.tsx", "// root unit\n");
  write(root, "src/a.chromium.test.ts", "// root unit\n");
  write(root, "src/a.perf.test.ts", "// perf config\n");
  assert.equal(plan(root, ["src/a.perf.test.tsx"]).mode, "files");
  assert.equal(plan(root, ["src/a.chromium.test.ts"]).mode, "files");
  assert.deepEqual(plan(root, ["src/a.perf.test.ts"]), {
    mode: "none",
    paths: [],
    reason: "separate suites only: perf Vitest config",
    separateCommands: [
      "bun run vitest run --configLoader runner --config vitest.perf.config.ts src/a.perf.test.ts",
    ],
  });
});

await test("website/src stays in the root unit projects; other website files report the build", (t) => {
  const root = tempRoot(t);
  write(root, "website/src/lib/model.test.ts", "// test\n");
  write(root, "website/src/lib/model.ts", "export const model = 1;\n");
  write(root, "website/public/asset.css", "/* asset */\n");
  assert.equal(plan(root, ["website/src/lib/model.test.ts"]).mode, "files");
  assert.equal(plan(root, ["website/src/lib/model.ts"]).mode, "related");
  assert.deepEqual(plan(root, ["website/public/asset.css"]), {
    mode: "none",
    paths: [],
    reason: "separate suites only: website build",
    separateCommands: ["bun run website:build"],
  });
});

await test("test configuration, runtime entries, and test infrastructure force the full suite", (t) => {
  const root = tempRoot(t);
  const full = [
    "vitest.config.ts",
    "vite.config.ts",
    "package.json",
    "tsconfig.json",
    "bunfig.toml",
    "bun.lock",
    "patches/a.patch",
    ".env.test",
    "tests/rendererSetup.ts",
    "scripts/renderer-fast-test-files.mjs",
    "scripts/heavy-run-gate.mjs",
    "src/build/runtimePayloadProjectionVitePlugin.ts",
    "src/build/durationShardSequencer.ts",
    "src/build/flakyTestReporter.ts",
    "src/main/main.ts",
    "src/backend/index.ts",
    "src/server/cli.ts",
    "src/supervisor/wsl/staging/worker.ts",
  ];
  for (const path of full) write(root, path, "// configuration\n");
  for (const path of full) assert.equal(plan(root, [path]).mode, "full", path);

  write(root, "vitest.browser.config.ts", "// separate\n");
  const separateConfig = plan(root, ["vitest.browser.config.ts"]);
  assert.equal(separateConfig.mode, "none");
  assert.deepEqual(separateConfig.separateCommands, ["bun run test:browser"]);
});

await test("unknown workers, process fixtures, and unowned fixtures fall back to full", (t) => {
  const root = tempRoot(t);
  write(root, "src/feature/unknownWorker.ts", "export {};\n");
  write(root, "src/feature/unknown.processFixture.ts", "export {};\n");
  write(root, "src/shared/fixtures/unknown.json", "{}\n");
  write(root, "public/unknown.svg", "<svg />\n");
  for (const path of [
    "src/feature/unknownWorker.ts",
    "src/feature/unknown.processFixture.ts",
    "src/shared/fixtures/unknown.json",
    "public/unknown.svg",
  ]) {
    assert.equal(plan(root, [path]).mode, "full", path);
  }
});

await test("worker dependency closures propagate to the consumers that bundle them", () => {
  const operations = planReal("src/host/db/databaseReadOperations.testFixtures.ts");
  assert.equal(operations.mode, "related");
  for (const path of [
    "src/host/db/databaseReadOperations.testFixtures.ts",
    "src/host/db/asyncReads.test.ts",
    "src/host/db/conversationSearch.test.ts",
  ]) {
    assert.ok(operations.paths.includes(path), path);
  }

  const generator = planReal("src/host/remote/server/imagePreviewGenerator.ts");
  assert.equal(generator.mode, "related");
  assert.ok(generator.paths.includes("src/host/db/asyncReads.test.ts"));
  assert.ok(generator.paths.includes("src/host/db/conversationSearch.test.ts"));

  const connection = planReal("src/host/db/connection.ts");
  assert.equal(connection.mode, "related");
  assert.ok(connection.paths.includes("src/host/db/asyncReads.test.ts"));

  const shared = planReal("src/shared/processTree.ts");
  assert.equal(shared.mode, "related");
});

await test("ordinary source raw-read from another subdirectory is found relative to the test", (t) => {
  const root = tempRoot(t);
  write(root, "src/shared/target.ts", "export const target = 1;\n");
  write(
    root,
    "src/other/readTarget.test.ts",
    'readFileSync(new URL("../shared/target.ts", import.meta.url), "utf8");\n',
  );
  write(
    root,
    "src/other/readTargetDirname.test.ts",
    'readFileSync(join(__dirname, "../shared/target.ts"), "utf8");\n',
  );
  assert.deepEqual(plan(root, ["src/shared/target.ts"]), {
    mode: "related",
    paths: [
      "src/other/readTarget.test.ts",
      "src/other/readTargetDirname.test.ts",
      "src/shared/target.ts",
    ],
    reason: "related to src/shared/target.ts",
  });
});

await test("raw-read unit assets and source files keep their direct consumers", () => {
  const styles = planReal("src/renderer/styles.css");
  assert.equal(styles.mode, "related");
  for (const path of [
    "src/renderer/theme/baseControlStyles.test.ts",
    "src/renderer/theme/relationalSelectorStyles.test.ts",
    "src/renderer/components/composer/MentionInput.styles.test.ts",
    "src/renderer/components/common/WelcomeAppIcon.styles.test.ts",
    "src/renderer/components/thread/ChatPane/parts/items/InlineDiffView.styles.test.ts",
  ]) {
    assert.ok(styles.paths.includes(path), path);
  }

  const ownership = planReal("src/main/ipc/localHandlers.ts");
  assert.ok(ownership.paths.includes("src/backend/settingsOwnership.test.ts"));

  const cursorSync = planReal("src/host/remote/server/terminalCursorSync.ts");
  assert.equal(cursorSync.mode, "related");
  assert.ok(cursorSync.paths.includes("protocol/remote/v3/conformance.test.ts"));
});

await test("directory-enumerated clients keep the conformance consumer, mixed and new/deleted", (t) => {
  const actual = planReal("src/shared/remote/clientTypes.ts");
  assert.equal(actual.mode, "related");
  assert.ok(actual.paths.includes("protocol/remote/v3/conformance.test.ts"));

  const mixed = planReal("src/shared/remote/clientTypes.ts", "src/renderer/utils/formatTime.ts");
  assert.equal(mixed.mode, "related");
  assert.ok(mixed.paths.includes("protocol/remote/v3/conformance.test.ts"));
  assert.ok(mixed.paths.includes("src/renderer/utils/formatTime.ts"));

  const root = tempRoot(t);
  write(root, "src/shared/remote/clientTypes.ts", "export const types = 1;\n");
  write(root, "src/shared/remote/clientNew.ts", "export const next = 1;\n");
  write(
    root,
    "protocol/remote/v3/conformance.test.ts",
    'readdirSync(join(repositoryRoot, "src/shared/remote"));\n',
  );
  assert.ok(
    plan(root, ["src/shared/remote/clientNew.ts"]).paths.includes(
      "protocol/remote/v3/conformance.test.ts",
    ),
  );
  assert.equal(
    plan(root, [{ path: "src/shared/remote/clientGone.ts", status: "deleted" }]).mode,
    "full",
  );

  assert.equal(
    plan(repositoryRoot, [{ path: "src/shared/remote", status: "modified" }]).mode,
    "full",
  );
  assert.equal(
    plan(repositoryRoot, [{ path: "src/shared/remote/client*.ts", status: "modified" }]).mode,
    "full",
  );
});

await test("opaque directory variables keep their scanner and a literal reader", (t) => {
  const root = tempRoot(t);
  write(root, "protocol/remote/v3/fixtures/project-extra.json", "{}\n");
  write(
    root,
    "protocol/remote/v3/project-fixtures.test.ts",
    [
      "const contractDirectory = import.meta.dirname;",
      'const fixtureDirectory = join(contractDirectory, "fixtures");',
      "readdirSync(fixtureDirectory);",
      "",
    ].join("\n"),
  );
  write(
    root,
    "protocol/remote/v3/direct-read.test.ts",
    'readFileSync("protocol/remote/v3/fixtures/project-extra.json", "utf8");\n',
  );
  const added = plan(root, ["protocol/remote/v3/fixtures/project-extra.json"]);
  assert.equal(added.mode, "related");
  assert.ok(added.paths.includes("protocol/remote/v3/project-fixtures.test.ts"));
  assert.ok(added.paths.includes("protocol/remote/v3/direct-read.test.ts"));

  const content = plan(root, ["protocol/remote/v3/fixtures/project-extra.json"]);
  assert.ok(content.paths.includes("protocol/remote/v3/project-fixtures.test.ts"));
  assert.equal(
    plan(root, [{ path: "protocol/remote/v3/fixtures/project-extra.json", status: "deleted" }])
      .mode,
    "full",
  );

  const realFixture = planReal("protocol/remote/v3/fixtures/project-notes.json");
  assert.ok(realFixture.paths.includes("protocol/remote/v3/project-fixtures.test.ts"));
});

await test("generated contract artifacts keep every raw-read consumer group", () => {
  const inventory = planReal("protocol/remote/v3/generated/inventory.json");
  assert.equal(inventory.mode, "related");
  for (const path of [
    "protocol/remote/v3/generated/inventory.json",
    "src/shared/remote/contract/generate.test.ts",
    "protocol/remote/v3/docs-counts.test.ts",
    "protocol/remote/v3/native-parity.test.ts",
  ]) {
    assert.ok(inventory.paths.includes(path), path);
  }

  const manifest = planReal("protocol/remote/v3/generated/manifest.json");
  assert.equal(manifest.mode, "related");
  for (const path of [
    "protocol/remote/v3/replay-git-state-parity.test.ts",
    "src/shared/remote/contract/generate.test.ts",
    "protocol/remote/v3/native-parity.test.ts",
  ]) {
    assert.ok(manifest.paths.includes(path), path);
  }
});

await test("native helper protocol and fixture edits run the computer-use contract", () => {
  const version = planReal("native/computer-use-helper/src/protocol/version.rs");
  assert.equal(version.mode, "files");
  assert.ok(version.paths.includes("src/host/computer-use/helper/contract.test.ts"));
  assert.deepEqual(version.separateCommands, [
    "cargo test --manifest-path native/computer-use-helper/Cargo.toml",
  ]);

  const enums = planReal("native/computer-use-helper/fixtures/protocol-v1.enums.json");
  assert.equal(enums.mode, "files");
  assert.ok(enums.paths.includes("src/host/computer-use/helper/contract.test.ts"));
});

await test("Android and iOS roots run their actual root consumers plus the platform command", () => {
  const android = planReal("android/app/build.gradle.kts");
  assert.equal(android.mode, "files");
  for (const path of [
    "protocol/remote/v3/native-protocol-version.test.ts",
    "protocol/remote/v3/project-fixtures.test.ts",
    "src/shared/remote/contract/generate.test.ts",
  ]) {
    assert.ok(android.paths.includes(path), path);
  }
  assert.deepEqual(android.separateCommands, ["./android/gradlew -p android testDebugUnitTest"]);

  const ios = planReal("ios/App/AppTests/ProtocolDecodingTests.swift");
  assert.equal(ios.mode, "files");
  assert.ok(ios.paths.includes("protocol/remote/v3/project-fixtures.test.ts"));
  assert.deepEqual(ios.separateCommands, [
    "xcodebuild test -project ios/App/App.xcodeproj -scheme App -only-testing:AppTests",
  ]);
});

await test("multiple simultaneous implicit edits union consumers instead of masking omissions", () => {
  const result = planReal(
    "protocol/remote/v3/generated/manifest.json",
    "src/host/remote/server/terminalCursorSync.ts",
    "native/computer-use-helper/src/protocol/version.rs",
    "android/app/build.gradle.kts",
    "ios/App/AppTests/ProtocolDecodingTests.swift",
  );
  assert.equal(result.mode, "related");
  for (const path of [
    "protocol/remote/v3/replay-git-state-parity.test.ts",
    "protocol/remote/v3/conformance.test.ts",
    "src/host/computer-use/helper/contract.test.ts",
    "protocol/remote/v3/project-fixtures.test.ts",
    "src/shared/remote/contract/generate.test.ts",
    "protocol/remote/v3/native-protocol-version.test.ts",
  ]) {
    assert.ok(result.paths.includes(path), path);
  }
});

await test("docs use scanned consumers; root reads with explicit repository markers are found", (t) => {
  const remote = planReal("docs/REMOTE_ARCHITECTURE.md");
  assert.deepEqual(remote.paths, ["protocol/remote/v3/docs-counts.test.ts"]);
  assert.equal(remote.mode, "files");

  const telemetry = planReal("docs/TELEMETRY.md");
  assert.deepEqual(telemetry.paths, ["src/shared/analytics/telemetryManifest.test.ts"]);

  assert.equal(planReal("README.md").mode, "none");
  assert.equal(planReal("AGENTS.md").mode, "none");

  const root = tempRoot(t);
  write(root, "docs/FUTURE.md", "# future\n");
  write(root, "src/futureDoc.test.ts", 'readFileSync(join(process.cwd(), "docs/FUTURE.md"));\n');
  assert.deepEqual(plan(root, ["docs/FUTURE.md"]), {
    mode: "files",
    paths: ["src/futureDoc.test.ts"],
    reason: "test files: src/futureDoc.test.ts",
  });

  write(root, "AGENTS.md", "# agents\n");
  write(root, "src/rootDoc.test.ts", 'readFileSync(join(process.cwd(), "AGENTS.md"));\n');
  assert.deepEqual(plan(root, ["AGENTS.md"]), {
    mode: "files",
    paths: ["src/rootDoc.test.ts"],
    reason: "test files: src/rootDoc.test.ts",
  });
});

await test("resources plugin assets keep exact readers and the plugin-wide groups", () => {
  const skill = planReal(
    "resources/plugins/subagent-delegation/skills/subagent-delegation/SKILL.md",
  );
  assert.equal(skill.mode, "files");
  assert.ok(skill.paths.includes("src/supervisor/crossagentMcp/instructionFootprint.test.ts"));
  assert.ok(skill.paths.includes("src/supervisor/plugins/conformance.test.ts"));
  assert.ok(skill.paths.includes("src/shared/plugins/builtInCoreSkills.test.ts"));

  assert.equal(planReal("resources/skills/skill-creator-poracode/SKILL.md").mode, "none");
});

await test("node metadata readers are dispatched through nodeTests", () => {
  const workflow = planReal(".github/workflows/browser-layout.yml");
  assert.equal(workflow.mode, "none");
  assert.ok(workflow.nodeTests.includes("scripts/browser-tests-workflow.test.mjs"));

  const nvmrc = planReal(".nvmrc");
  assert.equal(nvmrc.mode, "none");
  assert.ok(nvmrc.nodeTests.includes("scripts/node-version-pin.test.mjs"));

  const helper = planReal("scripts/lib/native-helper-prepare.mjs");
  assert.equal(helper.mode, "files");
  assert.ok(helper.paths.includes("src/host/computer-use/helper/contract.test.ts"));
  assert.ok(helper.nodeTests.includes("scripts/native-helper-prepare.test.mjs"));

  const overlay = planReal("scripts/server-native-overlay.mjs");
  assert.equal(overlay.mode, "files");
  assert.ok(overlay.paths.includes("src/server/assemble-server-tarball.test.ts"));
  assert.ok(overlay.nodeTests.includes("scripts/server-release-install.test.mjs"));
});

await test("node:test files, paired script sources, selectors, and fallbacks are selected directly", (t) => {
  const root = tempRoot(t);
  for (const path of [
    "scripts/a.test.mjs",
    "scripts/b.test.mjs",
    "scripts/b.mjs",
    "scripts/local-test-impact.mjs",
    "scripts/local-test-impact.test.mjs",
    "scripts/test-local.mjs",
    "scripts/test-local.test.mjs",
    ".agents/skills/demo/scripts/d.test.mjs",
    "packages/poracode-cli/test/e.test.mjs",
    "packages/poracode-cli/lib/f.mjs",
  ]) {
    write(root, path, "// node test\n");
  }
  assert.deepEqual(plan(root, ["scripts/a.test.mjs"]), {
    mode: "none",
    paths: [],
    reason: "node tests: scripts/a.test.mjs",
    nodeTests: ["scripts/a.test.mjs"],
  });
  assert.deepEqual(plan(root, ["scripts/b.mjs"]), {
    mode: "none",
    paths: [],
    reason: "node tests: scripts/b.test.mjs",
    nodeTests: ["scripts/b.test.mjs"],
  });
  const isolated = tempRoot(t);
  write(isolated, "scripts/unpaired.mjs", "// script\n");
  assert.deepEqual(plan(isolated, ["scripts/unpaired.mjs"]), {
    mode: "none",
    paths: [],
    reason: "node suites: node --test scripts",
    separateCommands: ["node --test scripts"],
  });
  assert.deepEqual(plan(root, ["scripts/local-test-impact.mjs"]), {
    mode: "none",
    paths: [],
    reason: "node tests: scripts/local-test-impact.test.mjs",
    nodeTests: ["scripts/local-test-impact.test.mjs"],
  });
  assert.deepEqual(plan(root, ["scripts/test-local.mjs"]), {
    mode: "none",
    paths: [],
    reason: "node tests: scripts/test-local.test.mjs",
    nodeTests: ["scripts/test-local.test.mjs"],
  });
  assert.deepEqual(plan(root, [".agents/skills/demo/scripts/d.test.mjs"]), {
    mode: "none",
    paths: [],
    reason: "node tests: .agents/skills/demo/scripts/d.test.mjs",
    nodeTests: [".agents/skills/demo/scripts/d.test.mjs"],
  });
  assert.deepEqual(plan(root, ["packages/poracode-cli/test/e.test.mjs"]), {
    mode: "none",
    paths: [],
    reason: "node tests: packages/poracode-cli/test/e.test.mjs",
    nodeTests: ["packages/poracode-cli/test/e.test.mjs"],
  });
  assert.deepEqual(plan(root, ["packages/poracode-cli/lib/f.mjs"]), {
    mode: "none",
    paths: [],
    reason: "node suites: node --test packages/poracode-cli/test",
    separateCommands: ["node --test packages/poracode-cli/test"],
  });
});

await test("node test importers are included when a test file is imported", (t) => {
  const root = tempRoot(t);
  write(root, "scripts/first.test.mjs", "export const first = 1;\n");
  write(root, "scripts/second.test.mjs", 'import "./first.test.mjs";\n');
  const result = plan(root, ["scripts/first.test.mjs"]);
  assert.equal(result.mode, "none");
  assert.deepEqual(result.nodeTests, ["scripts/first.test.mjs", "scripts/second.test.mjs"]);
});

await test("offline Node imports are transitive even when a sibling test exists", () => {
  const result = planReal("scripts/native-dev-lib.mjs");
  assert.ok(result.nodeTests.includes("scripts/native-dev-lib.test.mjs"));
  assert.ok(result.nodeTests.includes("scripts/dev-runtime-watch.test.mjs"));
  assert.ok(!result.nodeTests.includes("scripts/device-hub-runtime/native-patch.test.mjs"));
  assert.ok(
    !result.separateCommands?.includes(
      "node --test scripts/device-hub-runtime/native-patch.test.mjs",
    ),
  );
});

await test("spawned development entries propagate through their Node helper consumers", () => {
  const result = planReal("src/build/devRuntimeBuild.ts");
  assert.ok(result.nodeTests.includes("scripts/dev-runtime-watch.test.mjs"));
});

await test("incomplete dynamic Node graphs and vendored globs use conservative execution", (t) => {
  const root = tempRoot(t);
  write(root, "scripts/dep.mjs", "export const value = 1;\n");
  write(root, "scripts/dep.test.mjs", "// passing sibling\n");
  write(
    root,
    "scripts/consumer.test.mjs",
    'const stem = ["de", "p"].join("");\nawait import("./" + stem + ".mjs");\n',
  );
  write(root, "scripts/node_modules/pkg/vendor.test.mjs", 'import "../../dep.mjs";\n');
  const result = plan(root, ["scripts/dep.mjs"]);
  assert.ok(result.nodeTests.includes("scripts/consumer.test.mjs"));
  assert.ok(result.nodeTests.includes("scripts/dep.test.mjs"));
  assert.ok(!result.nodeTests.includes("scripts/node_modules/pkg/vendor.test.mjs"));
  assert.ok(!result.nodeTests?.includes("scripts/device-hub-runtime/native-patch.test.mjs"));
  assert.ok(
    !result.separateCommands?.includes(
      "node --test scripts/device-hub-runtime/native-patch.test.mjs",
    ),
  );

  write(
    root,
    "scripts/dynamic-helper.mjs",
    'export const load = () => import("./" + ["de", "p"].join("") + ".mjs");\n',
  );
  write(root, "scripts/dynamic-helper.test.mjs", 'import "./dynamic-helper.mjs";\n');
  const helperConsumer = plan(root, ["scripts/dep.mjs"]);
  assert.ok(helperConsumer.nodeTests.includes("scripts/dynamic-helper.test.mjs"));
});

await test("staged artifact qualification tests stay opt-in with their own command", () => {
  const result = planReal("src/shared/deviceHubArtifact.ts");
  assert.ok(!result.nodeTests?.includes("scripts/device-hub-runtime/native-patch.test.mjs"));
  assert.ok(
    result.separateCommands.includes(
      "node --test scripts/device-hub-runtime/native-patch.test.mjs",
    ),
  );
});

await test("root infrastructure keeps its Node readers while forcing full Vitest", () => {
  const packagePlan = planReal("package.json");
  assert.equal(packagePlan.mode, "full");
  assert.ok(packagePlan.nodeTests.includes("scripts/browser-tests-workflow.test.mjs"));
  assert.ok(packagePlan.nodeTests.includes("scripts/node-version-pin.test.mjs"));

  const lockPlan = planReal("bun.lock");
  assert.equal(lockPlan.mode, "full");
  assert.ok(lockPlan.nodeTests.includes("scripts/deploy-website-workflow.test.mjs"));

  const mixed = planReal("package.json", "src/renderer/utils/formatTime.ts");
  assert.equal(mixed.mode, "full");
  assert.ok(mixed.nodeTests.includes("scripts/browser-tests-workflow.test.mjs"));
});

await test("tooling metadata preserves readers instead of silently skipping", (t) => {
  const vercel = planReal("vercel.json");
  assert.equal(vercel.mode, "files");
  assert.ok(vercel.paths.includes("src/renderer/pwa/serviceWorker.test.ts"));

  const root = tempRoot(t);
  write(root, "repo-metadata.json", "{}\n");
  write(
    root,
    "src/metadata.test.ts",
    'readFileSync(resolve(root, "repo-metadata.json"), "utf8");\n',
  );
  assert.deepEqual(plan(root, ["repo-metadata.json"]), {
    mode: "files",
    paths: ["src/metadata.test.ts"],
    reason: "test files: src/metadata.test.ts",
  });
});

await test("reviewer witnesses union in one related plan and one full plan", () => {
  const related = planReal(
    "src/shared/remote/clientTypes.ts",
    "scripts/native-dev-lib.mjs",
    "src/build/devRuntimeBuild.ts",
    "vercel.json",
  );
  assert.equal(related.mode, "related");
  assert.ok(related.paths.includes("protocol/remote/v3/conformance.test.ts"));
  assert.ok(related.paths.includes("src/renderer/pwa/serviceWorker.test.ts"));
  assert.ok(related.nodeTests.includes("scripts/dev-runtime-watch.test.mjs"));
  assert.ok(related.nodeTests.includes("scripts/native-dev-lib.test.mjs"));

  const full = planReal(
    "src/shared/remote/clientTypes.ts",
    "scripts/native-dev-lib.mjs",
    "package.json",
    "bun.lock",
    "vercel.json",
    "src/build/devRuntimeBuild.ts",
  );
  assert.equal(full.mode, "full");
  assert.ok(full.nodeTests.includes("scripts/browser-tests-workflow.test.mjs"));
  assert.ok(full.nodeTests.includes("scripts/node-version-pin.test.mjs"));
  assert.ok(full.nodeTests.includes("scripts/deploy-website-workflow.test.mjs"));
  assert.ok(full.nodeTests.includes("scripts/dev-runtime-watch.test.mjs"));
});

await test("script sources keep root consumers and their Node importers", () => {
  const launch = planReal("scripts/dev-launch.mjs");
  assert.equal(launch.mode, "files");
  assert.ok(launch.paths.includes("src/main/debugCdpScripts.test.ts"));
  assert.ok(launch.nodeTests.includes("scripts/dev-launch.test.mjs"));

  const gate = planReal("scripts/heavy-run-gate.mjs");
  assert.equal(gate.mode, "full");
  assert.ok(gate.nodeTests.includes("scripts/heavy-run-gate.test.mjs"));

  const selector = planReal("scripts/local-test-impact.mjs");
  assert.equal(selector.mode, "none");
  assert.ok(selector.nodeTests.includes("scripts/local-test-impact.test.mjs"));
});

await test("separate lanes report concrete owning commands", (t) => {
  const root = tempRoot(t);
  const cases = [
    ["src/a.chromium.test.tsx", "bun run test:browser"],
    [
      "src/a.perf.test.ts",
      "bun run vitest run --configLoader runner --config vitest.perf.config.ts src/a.perf.test.ts",
    ],
    ["tests/integration/a.test.ts", "bun run test:integration:providers"],
    ["tests/native-e2e/a.test.ts", "bun run native:e2e"],
    ["tests/native-e2e/fixtures/a.json", "bun run native:e2e"],
    [
      "tests/real-wsl/a.real.test.ts",
      "bun run vitest run --configLoader runner --config tests/real-wsl/vitest.config.ts",
    ],
    ["website/public/a.css", "bun run website:build"],
    ["vitest.browser.config.ts", "bun run test:browser"],
    ["vitest.integration.config.ts", "bun run test:integration:providers"],
    [
      "vitest.perf.config.ts",
      "bun run vitest run --configLoader runner --config vitest.perf.config.ts",
    ],
  ];
  for (const [path] of cases) write(root, path, "// separate\n");
  write(root, "native/demo/Cargo.toml", "[package]\nname = 'demo'\n");
  write(root, "native/demo/src/lib.rs", "// native\n");

  for (const [path, command] of cases) {
    const result = plan(root, [path]);
    assert.equal(result.mode, "none", path);
    assert.deepEqual(result.separateCommands, [command], path);
  }
  assert.deepEqual(plan(root, ["native/demo/src/lib.rs"]).separateCommands, [
    "cargo test --manifest-path native/demo/Cargo.toml",
  ]);
});

await test("root Vitest plans keep separate-lane guidance alongside them", (t) => {
  const root = tempRoot(t);
  write(root, "src/mixed.ts", "export const value = 1;\n");
  write(root, "src/browser.chromium.test.tsx", "// browser\n");
  assert.deepEqual(plan(root, ["src/mixed.ts", "src/browser.chromium.test.tsx"]), {
    mode: "related",
    paths: ["src/mixed.ts"],
    reason: "related to src/mixed.ts",
    separateCommands: ["bun run test:browser"],
  });
});

await test("unreferenced workflow metadata keeps a conservative Node fallback", (t) => {
  const root = tempRoot(t);
  write(root, ".github/workflows/unknown.yml", "name: unknown\n");
  assert.deepEqual(plan(root, [".github/workflows/unknown.yml"]), {
    mode: "none",
    paths: [],
    reason: "node suites: node --test scripts",
    separateCommands: ["node --test scripts"],
  });
});

await test("malformed inputs and paths outside the root take the full fallback", () => {
  assert.equal(planLocalTests(null, repositoryRoot).mode, "full");
  assert.equal(
    planLocalTests([{ path: "src/a.ts", status: "renamed" }], repositoryRoot).mode,
    "full",
  );
  assert.equal(
    planLocalTests([{ path: "../outside.ts", status: "modified" }], repositoryRoot).mode,
    "full",
  );
  assert.equal(
    planLocalTests([{ path: "/etc/passwd", status: "modified" }], repositoryRoot).mode,
    "full",
  );
});

await test("conflicting duplicate change records take the full fallback", (t) => {
  const root = tempRoot(t);
  write(root, "src/duplicated.ts", "export {};\n");
  assert.deepEqual(
    plan(root, [
      { path: "src/duplicated.ts", status: "added" },
      { path: "src/duplicated.ts", status: "modified" },
    ]),
    {
      mode: "full",
      paths: [],
      reason: "conservative fallback: conflicting duplicate status for src/duplicated.ts",
    },
  );
});

await test("deletions fall back conservatively except for docs, node, TUI, and separate lanes", (t) => {
  const root = tempRoot(t);
  assert.equal(plan(root, [{ path: "src/deleted.ts", status: "deleted" }]).mode, "full");
  assert.equal(plan(root, [{ path: "tests/fixtures/gone.json", status: "deleted" }]).mode, "full");
  assert.deepEqual(plan(root, [{ path: "docs/GONE.md", status: "deleted" }]), {
    mode: "none",
    paths: [],
    reason: "documentation only: docs/GONE.md",
  });
  assert.deepEqual(plan(root, [{ path: ".nvmrc", status: "deleted" }]), {
    mode: "none",
    paths: [],
    reason: "node suites: node --test scripts",
    separateCommands: ["node --test scripts"],
  });

  const consumed = planLocalTests(
    [{ path: "docs/REMOTE_ARCHITECTURE.md", status: "deleted" }],
    repositoryRoot,
  );
  assert.equal(consumed.mode, "files");
  assert.ok(consumed.paths.includes("protocol/remote/v3/docs-counts.test.ts"));
});

function git(root, args) {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function runNode(args, cwd) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      cwd,
      env: { ...process.env, CI: "" },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

await test("the integrated launcher executes planner nodeTests from metadata changes", async (t) => {
  const root = tempRoot(t);
  git(root, ["init", "--quiet"]);
  git(root, ["config", "user.email", "test@example.com"]);
  git(root, ["config", "user.name", "Test"]);
  write(
    root,
    "scripts/node-version-pin.test.mjs",
    [
      'import { readFileSync } from "node:fs";',
      'import test from "node:test";',
      'readFileSync(new URL("../.nvmrc", import.meta.url), "utf8");',
      'test("passes", () => {});',
      "",
    ].join("\n"),
  );
  git(root, ["add", "-A"]);
  git(root, ["commit", "--quiet", "-m", "initial"]);
  write(root, ".nvmrc", "26.14.0\n");

  const result = await runNode([join(repositoryRoot, "scripts", "test-local.mjs")], root);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Running 1 Node test file/);
  assert.match(result.stdout, /No affected Vitest unit tests; Node tests passed/);
});

await test("every documentation path a root unit test reads is backed by a consumer", () => {
  const documentation = [];
  const collect = (relativeDirectory) => {
    const absolute = join(repositoryRoot, relativeDirectory);
    let entries;
    try {
      entries = fs.readdirSync(absolute, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = `${relativeDirectory}/${entry.name}`;
      if (entry.isDirectory()) collect(path);
      else if (entry.isFile() && /\.(?:md|mdx)$/i.test(entry.name)) documentation.push(path);
    }
  };
  collect("docs");
  collect(".agents");
  collect("resources");

  const unitTests = [];
  const collectTests = (relativeDirectory) => {
    const absolute = join(repositoryRoot, relativeDirectory);
    let entries;
    try {
      entries = fs.readdirSync(absolute, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist") continue;
      const path = `${relativeDirectory}/${entry.name}`;
      if (entry.isDirectory()) collectTests(path);
      else if (
        entry.isFile() &&
        /\.test\.tsx?$/.test(entry.name) &&
        !/\.(?:perf\.test\.(?:ts|tsx)|chromium\.test\.tsx)$/.test(entry.name) &&
        (relativeDirectory.startsWith("src/") ||
          relativeDirectory.startsWith("protocol/") ||
          relativeDirectory.startsWith("website/src/") ||
          /^packages\/[^/]+\/src\//.test(relativeDirectory))
      ) {
        unitTests.push(path);
      }
    }
  };
  collectTests("src");
  collectTests("protocol");
  collectTests("website/src");
  collectTests("packages");

  const hasCodeReference = (text, needle) => {
    for (let index = text.indexOf(needle); index !== -1; index = text.indexOf(needle, index + 1)) {
      const lineStart = text.lastIndexOf("\n", index) + 1;
      const prefix = text.slice(lineStart, index);
      if (prefix.includes("//") || prefix.trimStart().startsWith("*")) continue;
      const previousLines = text
        .slice(Math.max(0, index - 600), index)
        .split("\n")
        .slice(-6);
      if (!previousLines.some((line) => /(?:readFileSync|readFile)\s*\(/.test(line))) continue;
      return true;
    }
    return false;
  };

  const readDocumentation = new Set();
  for (const testFile of unitTests) {
    const text = fs.readFileSync(join(repositoryRoot, testFile), "utf8");
    if (!/(?:readFileSync|readFile)\s*\(/.test(text)) continue;
    for (const path of documentation) {
      if (hasCodeReference(text, path)) readDocumentation.add(path);
      const directory = dirname(path);
      if (
        path.startsWith("docs/") &&
        hasCodeReference(text, `"${basename(path)}"`) &&
        hasCodeReference(text, `"${directory}"`)
      ) {
        readDocumentation.add(path);
      }
    }
  }

  assert.ok(readDocumentation.size > 0, "expected to find raw documentation reads in unit tests");
  for (const path of readDocumentation) {
    const result = plan(repositoryRoot, [path]);
    assert.notEqual(result.mode, "none", `${path} is read by a root unit test`);
  }
});

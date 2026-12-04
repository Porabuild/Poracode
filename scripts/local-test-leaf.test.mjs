import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { isLeafCollectedTest } from "./local-test-leaf.mjs";

function tempRoot(t) {
  const root = fs.mkdtempSync(join(os.tmpdir(), "local-test-leaf-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function write(root, path, contents = "") {
  const absolute = join(root, path);
  fs.mkdirSync(dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, contents);
}

function git(root, args) {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

await test("a test no other code mentions is a leaf", (t) => {
  const root = tempRoot(t);
  write(root, "src/shared/leaf.test.ts", "// test\n");
  write(root, "src/shared/unrelated.test.ts", 'import "./unrelated";\n');
  assert.equal(isLeafCollectedTest(root, "src/shared/leaf.test.ts"), true);
});

await test("every static import, mock, or side-effect form refuses the fast path", (t) => {
  const forms = [
    'import "./leaf.test";\n',
    'import "./leaf.test.ts";\n',
    'import "./leaf.test.js";\n',
    'import { leaf } from "@/shared/leaf.test";\n',
    'import { leaf } from "@/shared/leaf.test.ts";\n',
    'export * from "./leaf.test";\n',
    'const leaf = await import("./leaf.test");\n',
    'const leaf = require("./leaf.test");\n',
    'vi.mock("./leaf.test", () => ({}));\n',
    'const leaf = await import("./leaf.test?raw");\n',
  ];
  for (const [index, body] of forms.entries()) {
    const root = tempRoot(t);
    write(root, "src/shared/leaf.test.ts", "export const leaf = 1;\n");
    write(root, "src/shared/importer.test.ts", body);
    assert.equal(
      isLeafCollectedTest(root, "src/shared/leaf.test.ts"),
      false,
      `form ${index + 1} was not detected`,
    );
  }
});

await test("import.meta.glob patterns that can select the test refuse the fast path", (t) => {
  const root = tempRoot(t);
  write(root, "src/shared/leaf.test.ts", "export const leaf = 1;\n");
  write(
    root,
    "src/shared/glob.test.ts",
    'const mods = import.meta.glob("./*.test.ts", { eager: true });\n',
  );
  assert.equal(isLeafCollectedTest(root, "src/shared/leaf.test.ts"), false);
});

await test("import.meta.glob patterns outside the test directory stay leaves", (t) => {
  const root = tempRoot(t);
  write(root, "src/shared/leaf.test.ts", "export const leaf = 1;\n");
  write(
    root,
    "src/other/glob.test.ts",
    'const mods = import.meta.glob("./fixtures/*.test.ts", { eager: true });\n',
  );
  assert.equal(isLeafCollectedTest(root, "src/shared/leaf.test.ts"), true);
});

await test("computed glob patterns and variable imports refuse the fast path", (t) => {
  const globRoot = tempRoot(t);
  write(globRoot, "src/shared/leaf.test.ts", "export const leaf = 1;\n");
  write(globRoot, "src/shared/glob.test.ts", "const mods = import.meta.glob(pattern);\n");
  assert.equal(isLeafCollectedTest(globRoot, "src/shared/leaf.test.ts"), false);

  const importRoot = tempRoot(t);
  write(importRoot, "src/shared/leaf.test.ts", "export const leaf = 1;\n");
  write(
    importRoot,
    "src/shared/importer.test.ts",
    'const name = "leaf";\nawait import("./" + name + ".test.ts");\n',
  );
  assert.equal(isLeafCollectedTest(importRoot, "src/shared/leaf.test.ts"), false);

  const opaqueRoot = tempRoot(t);
  write(opaqueRoot, "src/shared/leaf.test.ts", "export const leaf = 1;\n");
  write(opaqueRoot, "src/shared/importer.test.ts", "await import(moduleName);\n");
  assert.equal(isLeafCollectedTest(opaqueRoot, "src/shared/leaf.test.ts"), false);

  const arrayRoot = tempRoot(t);
  write(arrayRoot, "src/shared/leaf.test.ts", "export const leaf = 1;\n");
  write(
    arrayRoot,
    "src/shared/glob.test.ts",
    'const mods = import.meta.glob(["./other/*.test.ts", pattern]);\n',
  );
  assert.equal(isLeafCollectedTest(arrayRoot, "src/shared/leaf.test.ts"), false);
});

await test("opaque imports are safe only when they are demonstrably external or non-target", (t) => {
  const external = tempRoot(t);
  write(external, "src/shared/leaf.test.ts", "export const leaf = 1;\n");
  write(
    external,
    "src/shared/importer.test.ts",
    'await import(upstream.resolve("remark-parse"));\n',
  );
  assert.equal(isLeafCollectedTest(external, "src/shared/leaf.test.ts"), true);

  const dataUrl = tempRoot(t);
  write(dataUrl, "src/shared/leaf.test.ts", "export const leaf = 1;\n");
  write(
    dataUrl,
    "src/shared/importer.test.ts",
    "const uri = `data:text/javascript;base64,${source}`;\nawait import(uri);\n",
  );
  assert.equal(isLeafCollectedTest(dataUrl, "src/shared/leaf.test.ts"), true);

  const otherTarget = tempRoot(t);
  write(otherTarget, "src/shared/leaf.test.ts", "export const leaf = 1;\n");
  write(otherTarget, "src/shared/other.test.ts", "export const other = 1;\n");
  write(
    otherTarget,
    "src/shared/importer.test.ts",
    'const target = "./other.test.ts";\nawait import(target);\n',
  );
  assert.equal(isLeafCollectedTest(otherTarget, "src/shared/leaf.test.ts"), true);
});

await test("unprovable reassignment or shadowing refuses the fast path", (t) => {
  const mutable = tempRoot(t);
  write(mutable, "src/shared/leaf.test.ts", "export const leaf = 1;\n");
  write(mutable, "src/shared/other.test.ts", "export const other = 1;\n");
  write(
    mutable,
    "src/shared/importer.test.ts",
    'let target = "./other.test.ts";\ntarget = "./leaf.test.ts";\nawait import(target);\n',
  );
  assert.equal(isLeafCollectedTest(mutable, "src/shared/leaf.test.ts"), false);

  const shadowed = tempRoot(t);
  write(shadowed, "src/shared/leaf.test.ts", "export const leaf = 1;\n");
  write(shadowed, "src/shared/other.test.ts", "export const other = 1;\n");
  write(
    shadowed,
    "src/shared/importer.test.ts",
    [
      'const target = "./other.test.ts";',
      "function load() {",
      '  const target = "./leaf.test.ts";',
      "  return import(target);",
      "}",
      "void load;",
      "",
    ].join("\n"),
  );
  assert.equal(isLeafCollectedTest(shadowed, "src/shared/leaf.test.ts"), false);
});

await test("escaped module specifiers are decoded before resolving", (t) => {
  const root = tempRoot(t);
  write(root, "src/shared/leaf.test.ts", "export const leaf = 1;\n");
  write(root, "src/shared/importer.test.ts", 'import "./lea\\u0066.test.ts";\n');
  assert.equal(isLeafCollectedTest(root, "src/shared/leaf.test.ts"), false);
});

await test("Vite-only aliases are resolved or make the shortcut uncertain", (t) => {
  const root = tempRoot(t);
  write(root, "src/shared/deep/leaf.test.ts", "export const leaf = 1;\n");
  write(
    root,
    "vite.config.ts",
    [
      "export default {",
      "  resolve: {",
      '    alias: { "#vite/*": resolve(import.meta.dirname, "src/*") },',
      "  },",
      "};",
      "",
    ].join("\n"),
  );
  write(root, "src/shared/importer.test.ts", 'import "#vite/shared/deep/leaf";\n');
  assert.equal(isLeafCollectedTest(root, "src/shared/deep/leaf.test.ts"), false);

  const regexAlias = tempRoot(t);
  write(regexAlias, "src/shared/leaf.test.ts", "export const leaf = 1;\n");
  write(
    regexAlias,
    "vite.config.ts",
    [
      "export default {",
      "  resolve: {",
      "    alias: [{ find: /^#vite\\/(.*)$/, replacement: resolve(import.meta.dirname, 'src/$1') }],",
      "  },",
      "};",
      "",
    ].join("\n"),
  );
  assert.equal(isLeafCollectedTest(regexAlias, "src/shared/leaf.test.ts"), false);
});

await test("a transitive first hop still refuses the fast path", (t) => {
  const root = tempRoot(t);
  write(root, "src/shared/leaf.test.ts", "export const leaf = 1;\n");
  write(root, "src/shared/bridge.ts", 'export { leaf } from "./leaf.test";\n');
  write(root, "src/shared/consumer.test.ts", 'import "./bridge";\n');
  assert.equal(isLeafCollectedTest(root, "src/shared/leaf.test.ts"), false);
});

await test("same-named data and selector suites are not importers", (t) => {
  const root = tempRoot(t);
  write(root, "src/shared/leaf.test.ts", "// test\n");
  write(root, "src/build/testDurations.json", '{"src/shared/leaf.test.ts":1}\n');
  write(root, "scripts/local-test-impact.test.mjs", 'plan("src/shared/leaf.test.ts");\n');
  assert.equal(isLeafCollectedTest(root, "src/shared/leaf.test.ts"), true);
});

await test("exact config aliases without the file stem refuse the fast path", (t) => {
  const root = tempRoot(t);
  write(root, "src/shared/leaf.test.ts", "export const leaf = 1;\n");
  assert.equal(isLeafCollectedTest(root, "src/shared/leaf.test.ts"), true);
  write(
    root,
    "tsconfig.json",
    JSON.stringify({ compilerOptions: { paths: { "#leaf": ["./src/shared/leaf.test.ts"] } } }),
  );
  write(root, "src/shared/importer.test.ts", 'import "#leaf";\n');
  assert.equal(isLeafCollectedTest(root, "src/shared/leaf.test.ts"), false);
});

await test("wildcard aliases and extensionless targets refuse the fast path", (t) => {
  const root = tempRoot(t);
  write(root, "src/leaf.test.ts", "export const leaf = 1;\n");
  write(
    root,
    "tsconfig.json",
    JSON.stringify({ compilerOptions: { paths: { "#spec/*": ["./src/*.test"] } } }),
  );
  write(root, "src/importer.test.ts", 'import "#spec/leaf";\n');
  assert.equal(isLeafCollectedTest(root, "src/leaf.test.ts"), false);

  const nested = tempRoot(t);
  write(nested, "src/shared/deep/leaf.test.ts", "export const leaf = 1;\n");
  write(
    nested,
    "tsconfig.json",
    JSON.stringify({ compilerOptions: { paths: { "#spec/*": ["./src/*.test"] } } }),
  );
  write(nested, "src/importer.test.ts", 'import "#spec/shared/deep/leaf";\n');
  assert.equal(isLeafCollectedTest(nested, "src/shared/deep/leaf.test.ts"), false);
});

await test("package export aliases without the file stem refuse the fast path", (t) => {
  const root = tempRoot(t);
  write(root, "src/shared/leaf.test.ts", "export const leaf = 1;\n");
  write(
    root,
    "package.json",
    JSON.stringify({
      name: "fixture",
      exports: { "./testing/*": "./src/shared/*.test" },
    }),
  );
  write(root, "src/shared/importer.test.ts", 'import "fixture/testing/leaf";\n');
  assert.equal(isLeafCollectedTest(root, "src/shared/leaf.test.ts"), false);

  const nested = tempRoot(t);
  write(nested, "src/shared/deep/leaf.test.ts", "export const leaf = 1;\n");
  write(
    nested,
    "package.json",
    JSON.stringify({
      name: "fixture",
      exports: { "./testing/*": "./src/*.test" },
    }),
  );
  write(nested, "src/shared/importer.test.ts", 'import "fixture/testing/shared/deep/leaf";\n');
  assert.equal(isLeafCollectedTest(nested, "src/shared/deep/leaf.test.ts"), false);

  const computed = tempRoot(t);
  write(computed, "src/shared/deep/leaf.test.ts", "export const leaf = 1;\n");
  write(
    computed,
    "package.json",
    JSON.stringify({ name: "fixture", exports: { "./testing/*": "./src/*.test" } }),
  );
  write(
    computed,
    "src/shared/importer.test.ts",
    'const name = "shared/deep/leaf";\nawait import("fixture/testing/" + name);\n',
  );
  assert.equal(isLeafCollectedTest(computed, "src/shared/deep/leaf.test.ts"), false);

  const suffixed = tempRoot(t);
  write(suffixed, "src/shared/deep/leaf.test.ts", "export const leaf = 1;\n");
  write(
    suffixed,
    "package.json",
    JSON.stringify({ name: "fixture", exports: { "./testing/*.spec": "./src/*.test.ts" } }),
  );
  write(
    suffixed,
    "src/shared/importer.test.ts",
    'import "fixture/testing/shared/deep/leaf.spec";\n',
  );
  assert.equal(isLeafCollectedTest(suffixed, "src/shared/deep/leaf.test.ts"), false);
});

await test("an untracked importer in a git checkout refuses the fast path", (t) => {
  const root = tempRoot(t);
  git(root, ["init", "--quiet"]);
  git(root, ["config", "user.email", "test@example.com"]);
  git(root, ["config", "user.name", "Test"]);
  write(root, "src/shared/leaf.test.ts", "export const leaf = 1;\n");
  git(root, ["add", "src/shared/leaf.test.ts"]);
  git(root, ["commit", "--quiet", "-m", "initial"]);
  assert.equal(isLeafCollectedTest(root, "src/shared/leaf.test.ts"), true);
  write(root, "src/shared/untracked.test.ts", 'import "./leaf.test";\n');
  assert.equal(isLeafCollectedTest(root, "src/shared/leaf.test.ts"), false);
});

await test("source edits are never hidden behind a stale leaf result", (t) => {
  const root = tempRoot(t);
  write(root, "src/shared/leaf.test.ts", "// test\n");
  assert.equal(isLeafCollectedTest(root, "src/shared/leaf.test.ts"), true);
  write(root, "src/shared/new-importer.test.ts", 'import "./leaf.test";\n');
  assert.equal(isLeafCollectedTest(root, "src/shared/leaf.test.ts"), false);
});

await test("a missing test path is never a leaf", (t) => {
  const root = tempRoot(t);
  assert.equal(isLeafCollectedTest(root, "src/shared/missing.test.ts"), false);
});

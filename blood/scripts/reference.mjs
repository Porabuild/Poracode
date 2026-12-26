// Read TypeScript syntax without running the renderer, shared catalog modules
// or test factories. Suite source hashes pin parameterized and delegated cases.
import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { parseSync, Visitor } from "oxc-parser";
import { providerIds } from "../../scripts/provider-isolation-audit.mjs";

function* files(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name === b.name ? 0 : 1,
  )) {
    const path = posix.join(dir, entry.name);
    if (entry.isDirectory()) yield* files(path);
    else if (entry.isFile() && /\.tsx?$/u.test(path)) yield path;
  }
}

function nameOf(node) {
  while (node) {
    switch (node.type) {
      case "Identifier":
        return node.name;
      case "MemberExpression":
        node = node.object;
        break;
      case "CallExpression":
        node = node.callee;
        break;
      case "TaggedTemplateExpression":
        node = node.tag;
        break;
      default:
        return "";
    }
  }
  return "";
}

function index(path) {
  const source = readFileSync(path, "utf8");
  const parsed = parseSync(path, source);
  if (parsed.errors.length) throw Error(path + " " + parsed.errors[0].message);
  const digest = createHash("sha256").update(source).digest("hex");
  const units = [];
  const exports = new Set();
  for (const group of parsed.module.staticExports) {
    for (const entry of group.entries) {
      const symbol = entry.exportName.name || entry.localName.name;
      if (symbol && !entry.isType) exports.add(symbol);
    }
  }
  if (path.includes(".test.")) {
    new Visitor({
      CallExpression(node) {
        const name = nameOf(node.callee);
        if (!["test", "it", "specify"].includes(name) || !node.arguments.length) return;
        // A parameterized factory and its callback form one declaration.
        if (
          node.callee.type === "MemberExpression" &&
          ["each", "for", "skipIf", "runIf", "extend", "scoped"].includes(node.callee.property.name)
        )
          return;
        const title = node.arguments[0];
        const description =
          typeof title.value === "string"
            ? title.value
            : source.slice(title.start, title.end).replace(/\s+/gu, " ").slice(0, 200);
        units.push(description);
      },
    }).visit(parsed.program);
  }
  return { path, digest, cases: units, exports: [...exports].sort() };
}

const suites = [],
  modules = [];
for (const dir of ["src/renderer", "src/main", "protocol/remote/v3"]) {
  for (const path of files(dir)) {
    if (path.endsWith(".d.ts")) continue;
    if (path.includes(".test.")) {
      const { path: source, digest, cases } = index(path);
      suites.push({ source, digest, cases });
    } else if (
      dir === "src/main" ||
      path.startsWith("src/renderer/pwa/") ||
      ["src/renderer/clientRuntime.ts", "src/renderer/adaptiveLayout.ts"].includes(path)
    ) {
      const { path: source, digest, exports } = index(path);
      modules.push({ source, digest, exports });
    }
  }
}

console.log(JSON.stringify({ suites, modules, providers: providerIds(process.cwd()) }));

// Inventory the live renderer import graph without loading renderer modules.
// Lucide's aliases share the same React component object, so the drawing
// identity can be checked without guessing names from capitalization.
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "@babel/parser";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as lucide from "lucide-react";

const icons = new Map(Object.entries(lucide));

const renderer = resolve(process.cwd(), "src/renderer");
const modulePath = dirname(fileURLToPath(import.meta.resolve("lucide-react")));
const files = readdirSync(renderer, { recursive: true, withFileTypes: true })
  .filter(
    (f) =>
      f.isFile() &&
      /\.[jt]sx?$/u.test(f.name) &&
      !/\.(?:test|spec|stories|d)\.[jt]sx?$/u.test(f.name),
  )
  .map((f) => join(f.parentPath, f.name))
  .filter(
    (f) =>
      !/(?:^|\/)(?:__tests__|__mocks__|testUtils|test|tests|fixtures)(?:\/|$)/u.test(
        relative(renderer, f),
      ),
  )
  .sort();
const symbols = new Set();
const ui = new Set();
const inventory = new Map();
const projects = [];
const tsx = new Set();
const overrides = [];
let consumers = 0;
function walk(node, fn) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) walk(child, fn);
    return;
  }
  if (!node.type) return;
  fn(node);
  for (const child of Object.values(node)) if (typeof child === "object") walk(child, fn);
}
for (const path of files) {
  const text = readFileSync(path, "utf8");
  if (!text.includes("lucide-react")) continue;
  const ast = parse(text, {
    sourceType: "module",
    plugins: path.endsWith("x") ? ["typescript", "jsx"] : ["typescript"],
  });
  const imports = new Map();
  for (const statement of ast.program.body) {
    if (
      statement.source?.value !== "lucide-react" ||
      statement.importKind === "type" ||
      statement.exportKind === "type"
    )
      continue;
    for (const spec of statement.specifiers) {
      if (spec.importKind === "type" || spec.exportKind === "type") continue;
      if (!["ImportSpecifier", "ExportSpecifier"].includes(spec.type))
        throw Error("Review Lucide import in " + path);
      const key = spec.imported?.name ?? spec.local.name;
      const icon = icons.get(key);
      if (!icon || typeof icon !== "object" || !icon.render)
        throw Error("Unexpected Lucide symbol " + key + " in " + path);
      imports.set(spec.local.name, key);
      symbols.add(key);
      if (path.endsWith(".tsx")) tsx.add(key);
      if (relative(renderer, path) !== "utils/projectIcons.ts") ui.add(key);
      else inventory.set(key, (inventory.get(key) ?? 0) + 1);
    }
  }
  if (!imports.size) continue;
  consumers++;

  if (relative(renderer, path) === "utils/projectIcons.ts") {
    let category, categoryEnd;
    walk(ast.program, (n) => {
      if (n.type !== "ObjectExpression") return;
      const prop = (key) =>
        n.properties.find((x) => x.type === "ObjectProperty" && x.key.name === key)?.value;
      if (prop("icons")) {
        const label = prop("label");
        if (label?.tag?.name !== "msg" || label.quasi.quasis.length !== 1)
          throw Error("Unexpected project icon group");
        category = label.quasi.quasis[0].value.cooked;
        categoryEnd = n.end;
      }
      const alias = prop("Icon");
      if (!alias) return;
      const id = prop("id");
      const name = imports.get(alias.name);
      if (!name || id?.type !== "StringLiteral" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(id.value))
        throw Error("Unexpected project icon entry");
      const words = prop("keywords");
      if (!category || n.end >= categoryEnd || (words && words.type !== "ArrayExpression"))
        throw Error("Unexpected project group or keyword list");
      const keywords = (words?.elements ?? []).map((term) => {
        if (term.type !== "StringLiteral") throw Error("Dynamic icon keyword");
        return term.value;
      });
      projects.push({ id: id.value, name, category, keywords });
    });
  }
  if (!text.includes("strokeWidth")) continue;
  walk(ast.program, (n) => {
    if (n.type !== "JSXOpeningElement" || !imports.has(n.name.name)) return;
    const stroke = n.attributes.find((a) => a.name?.name === "strokeWidth");
    if (!stroke) return;
    const expr = stroke.value?.expression ?? stroke.value;
    overrides.push({
      symbol: imports.get(n.name.name),
      width: expr ? text.slice(expr.start, expr.end) : "true",
      file: relative(renderer, path),
      line: n.loc.start.line,
    });
  });
}
const membership = JSON.parse(readFileSync(0, "utf8"));
const group = new Map();
for (const name of membership) {
  const icon = icons.get(name);
  if (icon && !group.has(icon)) group.set(icon, name);
}
const requested = [...symbols].sort();
const entries = [];
for (const name of [...new Set([...[...ui].sort(), ...requested, ...membership])]) {
  const icon = icons.get(name);
  if (!icon) {
    if (symbols.has(name)) throw Error(name);
    continue;
  }
  const duplicate = group.get(icon);
  if (!duplicate) group.set(icon, name);
  const svg = renderToStaticMarkup(createElement(icon, { size: 24, strokeWidth: 2 }));
  entries.push({ name, common: duplicate ?? name, svg, canonical: icon.displayName });
}
const version = JSON.parse(readFileSync(join(modulePath, "../../package.json"), "utf8")).version;
console.log(
  JSON.stringify({
    version,
    requested,
    tsx: [...tsx].sort(),
    projects,
    ui: [...ui].sort(),
    registry: [...inventory.keys()].sort(),
    consumers,
    overrides,
    entries,
  }),
);

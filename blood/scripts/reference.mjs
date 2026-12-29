// Read TypeScript syntax without running the renderer, shared catalog modules
// or test factories. Suite source hashes pin parameterized and delegated cases.
import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { parseSync } from "oxc-parser";
import { testDeclarations } from "./test-declarations.mjs";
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

function index(path) {
  const source = readFileSync(path, "utf8");
  const parsed = parseSync(path, source);
  if (parsed.errors.length) throw Error(path + " " + parsed.errors[0].message);
  const digest = createHash("sha256").update(source).digest("hex");
  const units = path.includes(".test.") ? testDeclarations(parsed.program, source) : [];
  const exports = new Set();
  for (const group of parsed.module.staticExports) {
    for (const entry of group.entries) {
      const symbol = entry.exportName.name || entry.localName.name;
      if (symbol && !entry.isType) exports.add(symbol);
    }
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

// Read declaration calls without evaluating test factories or loading the
// application. A parameterized test owns all of its rows under one title.
import { Visitor } from "oxc-parser";

const tests = ["it", "test", "specify"];
const modifiers = new Set([
  "only",
  "skip",
  "todo",
  "fails",
  "failing",
  "concurrent",
  "sequential",
  "shuffle",
]);
const factories = new Set(["each", "for", "skipIf", "runIf", "extend", "scoped"]);

function member(node) {
  if (node.type !== "MemberExpression") return null;
  if (!node.computed) return node.property.name;
  return typeof node.property.value === "string" ? node.property.value : null;
}

function bindings(program) {
  const calls = new Set(tests);
  const exports = new Set();
  for (const entry of program.body) {
    if (
      entry.type !== "ImportDeclaration" ||
      !["vitest", "node:test", "@jest/globals"].includes(entry.source.value)
    )
      continue;
    for (const spec of entry.specifiers) {
      if (spec.type === "ImportNamespaceSpecifier") exports.add(spec.local.name);
      else if (
        tests.includes(spec.imported?.name) ||
        (spec.type === "ImportDefaultSpecifier" && entry.source.value === "node:test")
      )
        calls.add(spec.local.name);
    }
  }
  return { calls, exports };
}

function isTest(expr, scope) {
  // Peel only registration modifiers. Test fixtures also use identifiers
  // such as test.window.emit() and test.emit(), which are ordinary method calls.
  let node = expr;
  while (node) {
    if (node.type === "Identifier") return scope.calls.has(node.name);
    if (node.type === "MemberExpression") {
      const method = member(node);
      if (node.object.type === "Identifier" && scope.exports.has(node.object.name))
        return tests.includes(method);
      if (!modifiers.has(method)) return false;
      node = node.object;
    } else if (node.type === "CallExpression" || node.type === "TaggedTemplateExpression") {
      const factory = node.callee ?? node.tag;
      if (!factories.has(member(factory))) return false;
      node = factory.object;
    } else return false;
  }
  return false;
}

export function testDeclarations(program, source) {
  const scope = bindings(program);
  const units = [];
  new Visitor({
    VariableDeclarator(node) {
      // A file can bind an extended Vitest fixture under a different name.
      if (
        node.id.type === "Identifier" &&
        node.init?.type === "CallExpression" &&
        isTest(node.init, scope)
      )
        scope.calls.add(node.id.name);
    },
    CallExpression(node) {
      if (!node.arguments.length || !isTest(node.callee, scope)) return;
      const title = node.arguments[0];
      const description =
        typeof title.value === "string"
          ? title.value
          : source.slice(title.start, title.end).replace(/\s+/gu, " ").slice(0, 200);
      units.push(description);
    },
  }).visit(program);
  return units;
}

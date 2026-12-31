// Static provider slash-command registry builder. Reads provider manifests
// and entry files as syntax with @babel/parser without evaluating provider
// modules, React, or host code.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseModule } from "@babel/parser";

const ROOT = fileURLToPath(new URL("../../src/renderer/components/providers", import.meta.url));
export const PROVIDER_COMMANDS_VERSION = 1;
export const PROVIDER_COMMANDS_LIMIT = 262144;

function parse(file) {
  return parseModule(readFileSync(file, "utf8"), {
    sourceType: "module",
    plugins: ["typescript", "jsx"],
  }).program.body;
}

function unwrap(node) {
  while (
    node &&
    (node.type === "TSAsExpression" ||
      node.type === "TSSatisfiesExpression" ||
      node.type === "TSNonNullExpression" ||
      node.type === "ParenthesizedExpression")
  ) {
    node = node.expression;
  }
  return node;
}

function stringValue(node, context) {
  const expr = unwrap(node);
  if (expr?.type === "StringLiteral") return expr.value;
  if (expr?.type === "TemplateLiteral" && expr.expressions.length === 0) {
    return expr.quasis[0]?.value.cooked ?? "";
  }
  if (
    expr?.type === "CallExpression" &&
    expr.callee?.type === "MemberExpression" &&
    expr.callee.object?.name === "i18n" &&
    expr.callee.property?.name === "_" &&
    expr.arguments.length === 1
  ) {
    const arg = unwrap(expr.arguments[0]);
    if (arg?.type === "TaggedTemplateExpression" && arg.tag?.name === "msg") {
      if (arg.quasi.expressions.length !== 0) throw Error(`Dynamic msg in ${context}`);
      return arg.quasi.quasis[0]?.value.cooked ?? "";
    }
    return stringValue(arg, context);
  }
  throw Error(`Expected static string in ${context}`);
}

function propValue(obj, name) {
  const prop = obj.properties.find(
    (item) =>
      item.type === "ObjectProperty" &&
      ((item.key.type === "Identifier" && item.key.name === name) ||
        (item.key.type === "StringLiteral" && item.key.value === name)),
  );
  return prop ? unwrap(prop.value) : undefined;
}

function readManifestKind(file) {
  const body = parse(file);
  const exp = body.find((node) => node.type === "ExportDefaultDeclaration");
  const obj = unwrap(exp?.declaration);
  if (obj?.type !== "ObjectExpression") throw Error(`Invalid manifest default export in ${file}`);
  const kind = propValue(obj, "kind");
  if (!kind) throw Error(`Missing kind in ${file}`);
  return stringValue(kind, file);
}

function collectFilterOmits(expr, omits, context) {
  if (expr.type === "LogicalExpression" && expr.operator === "&&") {
    collectFilterOmits(unwrap(expr.left), omits, context);
    collectFilterOmits(unwrap(expr.right), omits, context);
    return;
  }
  if (expr.type === "BinaryExpression" && expr.operator === "!==") {
    const left = unwrap(expr.left);
    const right = unwrap(expr.right);
    if (
      left?.type === "MemberExpression" &&
      left.property?.name === "id" &&
      right?.type === "StringLiteral"
    ) {
      omits.push(right.value);
      return;
    }
  }
  throw Error(`Unsupported slash command filter expression in ${context}`);
}

function extractRegistrationObject(obj, file) {
  let runtime = "";
  let session = false;
  const extras = [];
  const omit = [];

  const isEnabled = propValue(obj, "isEnabled");
  if (isEnabled) {
    if (
      (isEnabled.type !== "ArrowFunctionExpression" && isEnabled.type !== "FunctionExpression") ||
      isEnabled.body?.type !== "BinaryExpression" ||
      isEnabled.body.operator !== "==="
    ) {
      throw Error(`Unsupported isEnabled predicate in ${file}`);
    }
    const left = unwrap(isEnabled.body.left);
    const right = unwrap(isEnabled.body.right);
    if (left?.name !== "runtimeLabel" || right?.type !== "StringLiteral") {
      throw Error(`Unsupported isEnabled comparison in ${file}`);
    }
    runtime = right.value;
  }

  const includeSession = propValue(obj, "includeSessionCommands");
  if (includeSession) {
    if (includeSession.type !== "BooleanLiteral") {
      throw Error(`Expected boolean includeSessionCommands in ${file}`);
    }
    session = includeSession.value;
  }

  const buildCommands = propValue(obj, "buildCommands");
  if (buildCommands) {
    let call = unwrap(buildCommands);
    if (call.type === "ArrowFunctionExpression" || call.type === "FunctionExpression") {
      call = unwrap(call.body);
    }
    if (
      call?.type === "CallExpression" &&
      call.callee?.type === "MemberExpression" &&
      call.callee.property?.name === "filter"
    ) {
      const predicate = unwrap(call.arguments[0]);
      if (predicate?.type !== "ArrowFunctionExpression") {
        throw Error(`Unsupported filter callback in ${file}`);
      }
      collectFilterOmits(unwrap(predicate.body), omit, file);
      call = unwrap(call.callee.object);
    }
    if (call?.type === "Identifier" && call.name === "buildStandardGuiSlashCommands") {
      // Standard set without provider extras.
    } else if (
      call?.type === "CallExpression" &&
      call.callee?.type === "Identifier" &&
      call.callee.name === "buildStandardGuiSlashCommands"
    ) {
      const extraArg = unwrap(call.arguments[1]);
      if (extraArg) {
        if (extraArg.type !== "ArrayExpression") {
          throw Error(`Expected array of extras in ${file}`);
        }
        for (const item of extraArg.elements) {
          const entry = unwrap(item);
          if (
            entry?.type !== "CallExpression" ||
            entry.callee?.name !== "guiSlashCommand" ||
            entry.arguments.length !== 2
          ) {
            throw Error(`Unsupported guiSlashCommand entry in ${file}`);
          }
          extras.push({
            name: stringValue(entry.arguments[0], file),
            description: stringValue(entry.arguments[1], file),
          });
        }
      }
    } else {
      throw Error(`Unsupported buildCommands shape in ${file}`);
    }
  }

  return { runtime, session, extras, omit };
}

function readSdkTemplate() {
  const sdkFile = join(ROOT, "cursor", "sdkRenderer.tsx");
  const body = parse(sdkFile);
  const fn = body.find(
    (node) =>
      node.type === "ExportNamedDeclaration" &&
      node.declaration?.type === "FunctionDeclaration" &&
      node.declaration.id?.name === "registerSdkRenderer",
  )?.declaration;
  if (!fn) throw Error(`Missing registerSdkRenderer in ${sdkFile}`);
  const stmt = fn.body.body.find(
    (node) =>
      node.type === "ExpressionStatement" &&
      node.expression?.type === "CallExpression" &&
      node.expression.callee?.name === "registerGuiSlashCommands",
  );
  if (!stmt) throw Error(`Missing registerGuiSlashCommands in ${sdkFile}`);
  return extractRegistrationObject(unwrap(stmt.expression.arguments[1]), sdkFile);
}

export function collectProviderCommands() {
  const sdkTemplate = readSdkTemplate();
  const entries = [];
  for (const dirent of readdirSync(ROOT, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    if (!dirent.isDirectory()) continue;
    const dir = join(ROOT, dirent.name);
    const manifest = join(dir, "manifest.ts");
    const index = join(dir, "index.tsx");
    if (!existsSync(manifest) || !existsSync(index)) continue;
    const kind = readManifestKind(manifest);
    const body = parse(index);
    for (const stmt of body) {
      if (stmt.type !== "ExpressionStatement" || stmt.expression?.type !== "CallExpression") {
        continue;
      }
      const callee = stmt.expression.callee?.name;
      if (callee === "registerGuiSlashCommands") {
        const reg = extractRegistrationObject(unwrap(stmt.expression.arguments[1]), index);
        entries.push({ kind, ...reg });
      } else if (callee === "registerSdkRenderer") {
        entries.push({
          kind,
          runtime: sdkTemplate.runtime,
          session: sdkTemplate.session,
          extras: sdkTemplate.extras.map((extra) => ({ ...extra })),
          omit: [...sdkTemplate.omit],
        });
      }
    }
  }
  entries.sort((a, b) => a.kind.localeCompare(b.kind));
  const payload = { version: PROVIDER_COMMANDS_VERSION, providers: entries };
  const text = JSON.stringify(payload);
  if (entries.length > 128 || Buffer.byteLength(text, "utf8") > PROVIDER_COMMANDS_LIMIT) {
    throw Error("Provider slash commands exceed the native and Wasm envelope");
  }
  return payload;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const payload = collectProviderCommands();
  const out = process.argv[2];
  if (out) writeFileSync(out, JSON.stringify(payload));
  console.log(`${payload.providers.length} provider command registrations`);
}

// Read the shared error catalog and friendly-error rules without evaluating them.
// Emit ordered declarative Blood tables for the pure protocol/state port.
import { strict as assert } from "node:assert";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseSync } from "oxc-parser";

const ROOT = new URL("../../", import.meta.url);
const OUT = new URL("../packages/protocol/friendly_message_generated.blood", import.meta.url);

function unwrap(node) {
  while (
    node &&
    [
      "ParenthesizedExpression",
      "TSAsExpression",
      "TSSatisfiesExpression",
      "TSNonNullExpression",
    ].includes(node.type)
  ) {
    node = node.expression;
  }
  return node;
}

function literalString(node, label) {
  const value = unwrap(node);
  assert.ok(
    value && value.type === "Literal" && typeof value.value === "string",
    `${label}: expected string literal`,
  );
  return value.value;
}

function propertyName(prop, label) {
  assert.ok(
    prop.type === "Property" && prop.kind === "init" && !prop.computed,
    `${label}: expected plain property`,
  );
  if (prop.key.type === "Identifier") return prop.key.name;
  return literalString(prop.key, label);
}

function properties(object, label) {
  const value = unwrap(object);
  assert.equal(value?.type, "ObjectExpression", `${label}: expected object`);
  return value.properties;
}

function declarations(program, label) {
  const values = new Map();
  const functions = new Map();
  for (const entry of program.body) {
    const node = entry.type === "ExportNamedDeclaration" ? entry.declaration : entry;
    if (!node) continue;
    if (node.type === "VariableDeclaration") {
      for (const declarator of node.declarations) {
        assert.equal(declarator.id.type, "Identifier", `${label}: unsupported binding`);
        values.set(declarator.id.name, declarator.init);
      }
    } else if (node.type === "FunctionDeclaration" && node.id) {
      functions.set(node.id.name, node);
    }
  }
  return { values, functions };
}

function parseFile(path, root, label) {
  const source = readFileSync(new URL(path, root), "utf8");
  const parsed = parseSync(path, source);
  assert.deepEqual(parsed.errors, [], `${label}: parse errors`);
  return { source, program: parsed.program };
}

function regexLiteral(node, values, label, allowedFlags = ["i"]) {
  let value = unwrap(node);
  if (value?.type === "Identifier") {
    assert.ok(values.has(value.name), `${label}: unknown pattern ${value.name}`);
    value = unwrap(values.get(value.name));
  }
  assert.equal(value?.type, "Literal", `${label}: expected regex literal`);
  assert.ok(value.regex, `${label}: expected regex literal`);
  const flags = value.regex.flags;
  for (const flag of flags)
    assert.ok(allowedFlags.includes(flag), `${label}: unsupported regex flag ${flag}`);
  assert.equal(new Set(flags).size, flags.length, `${label}: duplicate regex flag`);
  return { source: value.regex.pattern, icase: flags.includes("i") };
}

// JavaScript's non-multiline ^/$, dot, and ASCII shorthand classes differ
// slightly from PCRE defaults. Emit explicit PCRE escapes so generated tables
// keep the renderer's match semantics.
const JS_SPACE =
  "\\t\\n\\v\\f\\r \\x{a0}\\x{1680}\\x{2000}-\\x{200a}\\x{2028}\\x{2029}\\x{202f}\\x{205f}\\x{3000}\\x{feff}";

function pcreClass(body) {
  if (body === "\\s\\S" || body === "\\S\\s") return `[${body}]`;
  let out = "";
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    i += 1;
    assert.ok(i < body.length, "dangling escape in character class");
    const next = body[i];
    if (next === "s") out += JS_SPACE;
    else if (next === "d") out += "0-9";
    else if (next === "w") out += "A-Za-z0-9_";
    else if (next === "S" || next === "D" || next === "W") {
      throw new Error("complement shorthand inside a character class is not supported");
    } else out += "\\" + next;
  }
  return `[${out}]`;
}

function pcre(source) {
  let out = "";
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "\\") {
      i += 1;
      assert.ok(i < source.length, "dangling regex escape");
      const next = source[i];
      if (next === "s") out += `[${JS_SPACE}]`;
      else if (next === "S") out += `[^${JS_SPACE}]`;
      else if (next === "d") out += "[0-9]";
      else if (next === "D") out += "[^0-9]";
      else if (next === "w") out += "[A-Za-z0-9_]";
      else if (next === "W") out += "[^A-Za-z0-9_]";
      else out += "\\" + next;
      continue;
    }
    if (ch === "[") {
      let end = i + 1;
      while (end < source.length) {
        if (source[end] === "\\") {
          end += 2;
          continue;
        }
        if (source[end] === "]") break;
        end += 1;
      }
      assert.ok(end < source.length, `unterminated character class in ${source}`);
      out += pcreClass(source.slice(i + 1, end));
      i = end;
      continue;
    }
    if (ch === "^") out += "\\A";
    else if (ch === "$") out += "\\z";
    else if (ch === ".") out += "[^\\n\\r\\x{2028}\\x{2029}]";
    else out += ch;
  }
  return out;
}

function placeholders(msgid) {
  const names = [];
  for (const match of msgid.matchAll(/\{([A-Za-z_][A-Za-z0-9_]*)\}/gu)) {
    if (!names.includes(match[1])) names.push(match[1]);
  }
  return names;
}

function rawMatchRegex(init, values, label) {
  let node = unwrap(init);
  if (node?.type === "LogicalExpression" && node.operator === "??") node = unwrap(node.left);
  if (node?.type === "ChainExpression") node = unwrap(node.expression);
  assert.equal(node?.type, "CallExpression", `${label}: expected raw.match(...)`);
  const callee = node.callee;
  assert.ok(
    callee.type === "MemberExpression" &&
      !callee.computed &&
      callee.property.name === "match" &&
      callee.object.type === "Identifier" &&
      callee.object.name === "raw",
    `${label}: expected raw.match(...)`,
  );
  assert.equal(node.arguments.length, 1, `${label}: match expects one argument`);
  return regexLiteral(node.arguments[0], values, label);
}

function groupAccess(node, values, bindings, label) {
  let value = unwrap(node);
  if (value?.type === "ChainExpression") value = unwrap(value.expression);
  assert.ok(
    value?.type === "MemberExpression" &&
      value.computed &&
      value.property.type === "Literal" &&
      Number.isInteger(value.property.value),
    `${label}: expected capture group access`,
  );
  const group = value.property.value;
  assert.ok(
    group >= 1 && group <= 2,
    `${label}: capture group ${group} is outside the bounded table`,
  );
  let regex;
  const object = unwrap(value.object);
  if (object?.type === "Identifier") {
    assert.ok(bindings.has(object.name), `${label}: unknown match binding ${object.name}`);
    regex = bindings.get(object.name);
  } else {
    regex = rawMatchRegex(object, values, label);
  }
  return { regex, group };
}

function flattenNullish(node, out = []) {
  const value = unwrap(node);
  if (value?.type === "LogicalExpression" && value.operator === "??") {
    flattenNullish(value.left, out);
    out.push(value.right);
  } else {
    out.push(value);
  }
  return out;
}

function parseSlice(node, label) {
  const value = unwrap(node);
  assert.equal(value?.type, "CallExpression", `${label}: expected raw.slice(...)`);
  const callee = value.callee;
  assert.ok(
    callee.type === "MemberExpression" &&
      !callee.computed &&
      callee.property.name === "slice" &&
      callee.object.type === "Identifier" &&
      callee.object.name === "raw",
    `${label}: expected raw.slice(0, raw.indexOf(...))`,
  );
  assert.equal(value.arguments.length, 2, `${label}: slice expects two arguments`);
  assert.equal(value.arguments[0].type, "Literal");
  assert.equal(value.arguments[0].value, 0);
  const indexOf = unwrap(value.arguments[1]);
  assert.equal(indexOf?.type, "CallExpression", `${label}: expected raw.indexOf(...)`);
  const indexCallee = indexOf.callee;
  assert.ok(
    indexCallee.type === "MemberExpression" &&
      !indexCallee.computed &&
      indexCallee.property.name === "indexOf" &&
      indexCallee.object.type === "Identifier" &&
      indexCallee.object.name === "raw",
    `${label}: expected raw.indexOf(...)`,
  );
  assert.equal(indexOf.arguments.length, 1, `${label}: indexOf expects one argument`);
  return { kind: "slice", marker: literalString(indexOf.arguments[0], `${label} marker`) };
}

function parseExpression(node, values, bindings, label) {
  const parts = flattenNullish(node).map(unwrap);
  if (parts.length === 1 && parts[0].type === "CallExpression") return parseSlice(parts[0], label);
  let fallback = null;
  let matches = parts;
  if (
    parts.length > 1 &&
    parts[parts.length - 1]?.type === "Literal" &&
    typeof parts[parts.length - 1].value === "string"
  ) {
    fallback = parts[parts.length - 1].value;
    matches = parts.slice(0, -1);
  }
  assert.ok(fallback !== null, `${label}: missing string fallback`);
  const accesses = matches.map((part) => groupAccess(part, values, bindings, label));
  if (accesses.length === 1) {
    return { kind: "match", patterns: [accesses[0].regex], groups: [accesses[0].group], fallback };
  }
  assert.equal(accesses.length, 2, `${label}: expected at most two extraction patterns`);
  for (const access of accesses)
    assert.equal(access.group, 1, `${label}: chained extraction must capture group 1`);
  return { kind: "chain", patterns: accesses.map((access) => access.regex), fallback };
}

function parseBlockExtractor(block, values, label) {
  const statements = block.body;
  assert.ok(Array.isArray(statements), `${label}: expected block body`);
  const bindings = new Map();
  const destructured = new Map();
  let returned = null;
  for (const rawStatement of statements) {
    const statement = unwrap(rawStatement);
    if (statement.type === "VariableDeclaration") {
      for (const declarator of statement.declarations) {
        if (declarator.id.type === "Identifier") {
          bindings.set(
            declarator.id.name,
            rawMatchRegex(declarator.init, values, `${label} ${declarator.id.name}`),
          );
        } else if (declarator.id.type === "ArrayPattern") {
          const regex = rawMatchRegex(declarator.init, values, `${label} destructuring`);
          for (const [index, element] of declarator.id.elements.entries()) {
            if (element === null) continue;
            assert.ok(
              index >= 1 && index <= 2,
              `${label}: capture group ${index} is outside the bounded table`,
            );
            assert.ok(
              element.type === "AssignmentPattern" && element.left.type === "Identifier",
              `${label}: unsupported match destructuring`,
            );
            destructured.set(element.left.name, {
              name: element.left.name,
              group: index,
              fallback: literalString(element.right, `${label} default`),
              regex,
            });
          }
        } else {
          throw new Error(`${label}: unsupported extractor binding`);
        }
      }
    } else if (statement.type === "ReturnStatement") {
      returned = statement;
    } else {
      throw new Error(`${label}: unsupported extractor statement ${statement.type}`);
    }
  }
  assert.ok(returned, `${label}: missing return`);
  const entries = properties(returned.argument, `${label} return`);
  if (destructured.size > 0) {
    return entries.map((prop) => {
      const name = propertyName(prop, label);
      assert.ok(
        prop.value.type === "Identifier" && prop.value.name === name,
        `${label}: expected shorthand ${name}`,
      );
      const bound = destructured.get(name);
      assert.ok(bound, `${label}: unbound destructured param ${name}`);
      return bound;
    });
  }
  return entries.map((prop) => {
    const name = propertyName(prop, label);
    return { name, expression: parseExpression(prop.value, values, bindings, `${label} ${name}`) };
  });
}

function normalizeExtractorEntry(entry, label) {
  if (entry.group) return entry;
  const expression = entry.expression;
  if (expression.kind === "slice") return { name: entry.name, marker: expression.marker };
  if (expression.kind === "chain") return { name: entry.name, chain: expression };
  assert.equal(expression.kind, "match", `${label}: unknown extractor`);
  assert.equal(expression.patterns.length, 1, `${label}: expected one match regex`);
  assert.equal(expression.groups.length, 1, `${label}: expected one capture group`);
  return {
    name: entry.name,
    regex: expression.patterns[0],
    group: expression.groups[0],
    fallback: expression.fallback,
  };
}

function combineExtractor(rawEntries, msgid, label) {
  assert.ok(
    rawEntries.length >= 1 && rawEntries.length <= 2,
    `${label}: unexpected parameter count`,
  );
  const placeholdersForMessage = placeholders(msgid);
  assert.deepEqual(
    rawEntries.map((entry) => entry.name),
    placeholdersForMessage,
    `${label}: parameter names differ from ${msgid}`,
  );
  const entries = rawEntries.map((entry) => normalizeExtractorEntry(entry, label));
  if (entries.length === 1) {
    const entry = entries[0];
    if (entry.marker) {
      return {
        kind: "SliceBefore",
        param1: entry.name,
        param2: "",
        regex: "",
        regex2: "",
        icase: false,
        icase2: false,
        group: 1,
        fallback: "",
        marker: entry.marker,
      };
    }
    if (entry.chain) {
      return {
        kind: "RegexChain",
        param1: entry.name,
        param2: "",
        regex: entry.chain.patterns[0].source,
        regex2: entry.chain.patterns[1].source,
        icase: entry.chain.patterns[0].icase,
        icase2: entry.chain.patterns[1].icase,
        group: 1,
        fallback: entry.chain.fallback,
        marker: "",
      };
    }
    assert.equal(entry.group, 1, `${label}: expected capture group 1`);
    return {
      kind: "RegexGroup",
      param1: entry.name,
      param2: "",
      regex: entry.regex.source,
      regex2: "",
      icase: entry.regex.icase,
      icase2: false,
      group: 1,
      fallback: entry.fallback,
      marker: "",
    };
  }
  const first = entries[0];
  const second = entries[1];
  assert.ok(
    first.group && second.group,
    `${label}: two-parameter extractor must use one match regex`,
  );
  assert.equal(first.regex.source, second.regex.source, `${label}: two-parameter regex differs`);
  assert.equal(first.regex.icase, second.regex.icase, `${label}: two-parameter flags differ`);
  assert.equal(first.fallback, second.fallback, `${label}: two-parameter fallback differs`);
  assert.deepEqual(
    [first.group, second.group],
    [1, 2],
    `${label}: expected capture groups 1 and 2`,
  );
  return {
    kind: "RegexPair",
    param1: first.name,
    param2: second.name,
    regex: first.regex.source,
    regex2: "",
    icase: first.regex.icase,
    icase2: false,
    group: 1,
    fallback: first.fallback,
    marker: "",
  };
}

function parseParams(node, values, functions, msgid, label) {
  if (!node) {
    assert.deepEqual(placeholders(msgid), [], `${label}: message expects parameters`);
    return {
      kind: "NoParams",
      param1: "",
      param2: "",
      regex: "",
      regex2: "",
      icase: false,
      icase2: false,
      group: 1,
      fallback: "",
      marker: "",
    };
  }
  let value = unwrap(node);
  if (value.type === "Identifier") {
    const fn = functions.get(value.name);
    assert.ok(fn, `${label}: missing extractor function ${value.name}`);
    return combineExtractor(
      parseBlockExtractor(fn.body, values, `${label} ${value.name}`),
      msgid,
      label,
    );
  }
  assert.equal(value.type, "ArrowFunctionExpression", `${label}: unsupported params expression`);
  assert.equal(value.params.length, 1, `${label}: extractor expects raw`);
  assert.equal(value.params[0].type, "Identifier", `${label}: extractor expects raw`);
  if (value.body.type === "BlockStatement") {
    return combineExtractor(parseBlockExtractor(value.body, values, label), msgid, label);
  }
  const object = unwrap(value.body);
  assert.equal(object?.type, "ObjectExpression", `${label}: expected params object`);
  const entries = object.properties.map((prop) => {
    const name = propertyName(prop, label);
    return { name, expression: parseExpression(prop.value, values, new Map(), `${label} ${name}`) };
  });
  return combineExtractor(entries, msgid, label);
}

function parseDescriptors(root, messages) {
  const path = "src/renderer/i18n/sharedMessages.ts";
  const { program } = parseFile(path, root, "shared message descriptors");
  const { values } = declarations(program, "shared message descriptors");
  const descriptors = unwrap(values.get("SHARED_MESSAGE_DESCRIPTORS"));
  assert.equal(descriptors?.type, "ObjectExpression", "missing SHARED_MESSAGE_DESCRIPTORS");
  const keys = new Set();
  for (const prop of descriptors.properties) {
    const key = propertyName(prop, "message descriptor");
    const call = unwrap(prop.value);
    assert.equal(call?.type, "CallExpression", `descriptor ${key}: expected msg(...)`);
    assert.equal(call.arguments.length, 1, `descriptor ${key}: expected one msg argument`);
    const arg = properties(call.arguments[0], `descriptor ${key}`).find(
      (item) => propertyName(item, `descriptor ${key}`) === "message",
    );
    assert.ok(arg, `descriptor ${key}: missing message field`);
    assert.equal(
      literalString(arg.value, `descriptor ${key}`),
      messages.get(key),
      `descriptor ${key}: msgid differs from source`,
    );
    keys.add(key);
  }
  assert.equal(keys.size, messages.size, "shared descriptors and source catalog sizes differ");
  for (const key of messages.keys()) assert.ok(keys.has(key), `shared descriptor missing ${key}`);
}

function extractHookPatterns(functions, values, label) {
  const node = functions.get("detectHookFailure");
  assert.ok(node, `${label}: missing detectHookFailure`);
  assert.equal(
    node.type,
    "FunctionDeclaration",
    `${label}: detectHookFailure must be a function declaration`,
  );
  const found = [];
  function walk(value, inside = false) {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item, inside);
      return;
    }
    if (value.type === "CallExpression" && !inside) {
      const callee = value.callee;
      if (callee?.type === "MemberExpression" && !callee.computed) {
        if (
          callee.property.name === "match" &&
          callee.object?.type === "Identifier" &&
          callee.object.name === "stderr" &&
          value.arguments.length === 1
        ) {
          const arg = unwrap(value.arguments[0]);
          const regex = regexLiteral(arg, values, `${label} match`);
          const kind = arg.type === "Identifier" ? "Path" : "Named";
          found.push({ regex, kind, start: value.start });
          return;
        }
        if (
          callee.property.name === "test" &&
          value.arguments.length === 1 &&
          value.arguments[0].type === "Identifier" &&
          value.arguments[0].name === "stderr"
        ) {
          const regex = regexLiteral(callee.object, values, `${label} test`);
          found.push({ regex, kind: "Loose", start: value.start });
          return;
        }
      }
    }
    for (const [key, child] of Object.entries(value)) {
      if (
        [
          "start",
          "end",
          "type",
          "raw",
          "value",
          "regex",
          "name",
          "computed",
          "operator",
          "kind",
        ].includes(key)
      )
        continue;
      if (key === "value" && value.type === "Literal") continue;
      if (child && typeof child === "object") walk(child, inside);
    }
  }
  walk(node.body);
  found.sort((a, b) => a.start - b.start);
  assert.equal(found.length, 3, `${label}: expected three hook patterns`);
  assert.deepEqual(
    found.map((item) => item.kind),
    ["Named", "Path", "Loose"],
    `${label}: hook pattern order changed`,
  );
  return found;
}

function quoteBlood(value) {
  let out = '"';
  for (const char of value) {
    const code = char.codePointAt(0);
    if (char === "\\") out += "\\\\";
    else if (char === '"') out += '\\"';
    else if (char === "\n") out += "\\n";
    else if (char === "\r") out += "\\r";
    else if (char === "\t") out += "\\t";
    else if (char === "$") out += "$$";
    else if (
      code < 0x20 ||
      code === 0x7f ||
      code === 0x2028 ||
      code === 0x2029 ||
      code === 0xfeff
    ) {
      out += `\\u{${code.toString(16)}}`;
    } else out += char;
  }
  return out + '"';
}

function bool(value) {
  return value ? "true" : "false";
}

function matchArms(entries, renderArm) {
  return entries.map((entry, index) => `        ${index} => ${renderArm(entry)}`).join("\n");
}

export function render(root = ROOT, catalogOnly = false) {
  const path = "src/shared/messages.ts";
  const { program } = parseFile(path, root, "messages source");
  const { values, functions } = declarations(program, "messages source");
  assert.ok(
    values.has("messages") && values.has("errorPatterns") && values.has("remoteErrorMessageKeys"),
    "missing messages exports",
  );
  const messages = new Map();
  for (const prop of properties(values.get("messages"), "messages")) {
    const key = propertyName(prop, "message key");
    const text = literalString(prop.value, `message ${key}`);
    assert.ok(!messages.has(key), `duplicate message key ${key}`);
    messages.set(key, text);
  }
  parseDescriptors(root, messages);
  // English catalog prose, including plugin-specific messages, is locale
  // data only. Applications consume an exact membership set with the PO.
  const sources = [...new Set(messages.values())];
  if (catalogOnly) return JSON.stringify(sources);

  const patternEntries = [];
  const patterns = unwrap(values.get("errorPatterns"));
  assert.ok(
    patterns?.type === "ArrayExpression" && patterns.elements.length > 0,
    "missing errorPatterns",
  );
  for (const [index, entry] of patterns.elements.entries()) {
    const label = `errorPatterns[${index}]`;
    const fields = new Map();
    for (const prop of properties(entry, label)) fields.set(propertyName(prop, label), prop.value);
    assert.ok(fields.has("test") && fields.has("key"), `${label}: missing test or key`);
    const regex = regexLiteral(fields.get("test"), values, `${label} test`);
    const key = literalString(fields.get("key"), `${label} key`);
    assert.ok(messages.has(key), `${label}: unknown message key ${key}`);
    const msgid = messages.get(key);
    const extraction = parseParams(
      fields.get("params") ?? null,
      values,
      functions,
      msgid,
      `${label} ${key}`,
    );
    patternEntries.push({
      pattern: pcre(regex.source),
      patternIcase: regex.icase,
      msgid,
      ...extraction,
    });
  }

  const remoteEntries = [];
  for (const prop of properties(values.get("remoteErrorMessageKeys"), "remoteErrorMessageKeys")) {
    const code = propertyName(prop, "remote error code");
    const key = literalString(prop.value, `remote code ${code}`);
    assert.ok(messages.has(key), `remote code ${code}: unknown key ${key}`);
    assert.deepEqual(
      placeholders(messages.get(key)),
      [],
      `remote code ${code}: unexpected parameters`,
    );
    remoteEntries.push({ code, msgid: messages.get(key) });
  }
  assert.equal(
    new Set(remoteEntries.map((entry) => entry.code)).size,
    remoteEntries.length,
    "duplicate remote error code",
  );

  const hookRegexes = extractHookPatterns(functions, values, "hook detection");
  assert.ok(values.has("HOOK_PATH_RX"), "missing HOOK_PATH_RX");
  hookRegexes[1].regex = regexLiteral(values.get("HOOK_PATH_RX"), values, "HOOK_PATH_RX");
  for (const key of ["git.commit.hookFailed", "git.hook.failed"])
    assert.ok(messages.has(key), `missing hook key ${key}`);
  const hookEntries = hookRegexes.map(({ regex, kind }) => ({
    regex: pcre(regex.source),
    icase: regex.icase,
    kind,
  }));

  const lines = [
    "// Generated by node blood/scripts/error-messages.mjs --write from src/shared/messages.ts.",
    "// Do not edit by hand. Run the generator with --check to detect drift.",
    "namespace protocol",
    "",
    `pub const FRIENDLY_CATALOG_COUNT: u64 = ${sources.length}`,
    `pub const FRIENDLY_PATTERN_COUNT: u64 = ${patternEntries.length}`,
    `pub const FRIENDLY_REMOTE_COUNT: u64 = ${remoteEntries.length}`,
    `pub const FRIENDLY_HOOK_PATTERN_COUNT: u64 = ${hookEntries.length}`,
    "",
    "/// Ordered friendly-error rules; first match wins.",
    "pub fn friendly_pattern_at(index: u64) -> Option<FriendlyPattern> {",
    "    match index {",
    matchArms(patternEntries, (entry) => {
      const fields = [
        `regex: ${quoteBlood(entry.pattern)}`,
        `case_insensitive: ${bool(entry.patternIcase)}`,
        `msgid: ${quoteBlood(entry.msgid)}`,
        `param1: ${quoteBlood(entry.param1)}`,
        `param2: ${quoteBlood(entry.param2)}`,
        `extract: .${entry.kind}`,
      ];
      if (entry.regex || entry.kind.startsWith("Regex"))
        fields.push(`extract_regex: ${quoteBlood(pcre(entry.regex))}`);
      if (entry.regex2) fields.push(`extract_regex2: ${quoteBlood(pcre(entry.regex2))}`);
      if (entry.icase) fields.push("extract_icase: true");
      if (entry.icase2) fields.push("extract_icase2: true");
      if (entry.group !== 1) fields.push(`extract_group: ${entry.group}u64`);
      if (entry.fallback) fields.push(`extract_fallback: ${quoteBlood(entry.fallback)}`);
      if (entry.marker) fields.push(`extract_marker: ${quoteBlood(entry.marker)}`);
      return `.Some(FriendlyPattern {\n            ${fields.join(",\n            ")}\n        })`;
    }),
    "        _ => .None",
    "    }",
    "}",
    "",
    "/// Remote error codes mapped to catalog msgids.",
    "pub fn friendly_remote_at(index: u64) -> Option<FriendlyRemoteEntry> {",
    "    match index {",
    ...remoteEntries.map(
      (entry, index) =>
        `        ${index} => .Some(FriendlyRemoteEntry { code: ${quoteBlood(entry.code)}, msgid: ${quoteBlood(entry.msgid)} })`,
    ),
    "        _ => .None",
    "    }",
    "}",
    "",
    "/// Ordered hook-detection regexes; names mirror detectHookFailure.",
    "pub fn friendly_hook_pattern_at(index: u64) -> Option<FriendlyHookPattern> {",
    "    match index {",
    ...hookEntries.map(
      (entry, index) =>
        `        ${index} => .Some(FriendlyHookPattern { regex: ${quoteBlood(entry.regex)}, case_insensitive: ${bool(entry.icase)}, kind: .${entry.kind} })`,
    ),
    "        _ => .None",
    "    }",
    "}",
    "",
    "/// Hook summary msgids resolved from git.commit.hookFailed and git.hook.failed.",
    `pub const FRIENDLY_PRE_COMMIT_HOOK_MSGID: str = ${quoteBlood(messages.get("git.commit.hookFailed"))}`,
    `pub const FRIENDLY_NAMED_HOOK_MSGID: str = ${quoteBlood(messages.get("git.hook.failed"))}`,
    "",
  ];
  return lines.join("\n");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3 || !["--write", "--check", "--catalog"].includes(process.argv[2])) {
    throw new Error("usage: node blood/scripts/error-messages.mjs --write|--check|--catalog");
  }
  if (process.argv[2] === "--catalog") {
    process.stdout.write(render(ROOT, true));
  } else {
    const output = render();
    if (process.argv[2] === "--write") {
      writeFileSync(OUT, output);
    } else if (readFileSync(OUT, "utf8") !== output) {
      throw new Error(
        "Stale friendly error messages. Run node blood/scripts/error-messages.mjs --write",
      );
    }
    console.log(
      "Host error message rules",
      process.argv[2] === "--write" ? "generated" : "verified",
    );
  }
}

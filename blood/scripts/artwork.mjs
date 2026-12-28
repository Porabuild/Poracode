// Static asset builder. Read the manifests and registered artwork as syntax,
// without evaluating provider modules, React, SVG scripts, or external URLs.
import { readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import sharp from "sharp";
import { parse as parseModule } from "@babel/parser";

const root = fileURLToPath(new URL("../../src/renderer/components/providers", import.meta.url));
sharp.concurrency(1);
sharp.cache(false);

function parse(file) {
  return parseModule(readFileSync(file, "utf8"), {
    sourceType: "module",
    plugins: ["typescript", "jsx"],
  }).program.body;
}

function literal(expr, constants) {
  if (expr?.type === "StringLiteral") return expr.value;
  if (expr?.type === "Identifier" && constants.has(expr.name)) return constants.get(expr.name);
  if (expr?.type === "BinaryExpression" && expr.operator === "+")
    return literal(expr.left, constants) + literal(expr.right, constants);
  throw Error("nonliteral artwork");
}

function registered(dir) {
  const manifest = join(dir, "manifest.ts");
  if (!existsSync(manifest)) return;
  const entry = parse(join(dir, "index.tsx"));
  const call = entry.find(
    (s) => s.type === "ExpressionStatement" && s.expression.callee?.name === "registerProviderIcon",
  );
  if (!call) return;
  const symbol = call.expression.arguments[1].name;
  const from = entry.find(
    (s) => s.type === "ImportDeclaration" && s.specifiers.some((el) => el.local.name === symbol),
  );
  const module = from?.source.value;
  if (!module || !/^\.\/[\w-]+$/u.test(module)) throw Error("Invalid icon module " + dir);
  const declarations = new Map();
  let meta = parse(manifest).find((s) => s.type === "ExportDefaultDeclaration")?.declaration;
  while (meta?.type === "TSSatisfiesExpression" || meta?.type === "TSAsExpression")
    meta = meta.expression;
  const id = literal(
    meta.properties.find((field) => field.key?.name === "kind")?.value,
    declarations,
  );
  for (const s of parse(join(dir, module + ".tsx"))) {
    const statement = s.type === "ExportNamedDeclaration" ? s.declaration : s;
    if (statement?.type !== "VariableDeclaration") continue;
    for (const { init, id: name } of statement.declarations) {
      if (name.name !== symbol) {
        if (init?.type === "StringLiteral" || init?.type === "BinaryExpression")
          declarations.set(name.name, literal(init, declarations));
      } else if (init.callee?.name === "createProviderIcon") {
        const asset = { id };
        for (const field of init.arguments[0].properties) {
          const key = field.key?.name;
          if (["path", "viewBox", "fillRule", "secondaryPath"].includes(key))
            asset[key] = literal(field.value, declarations);
        }
        return asset;
      }
    }
  }
  throw Error("Missing artwork " + dir);
}

// One span per opaque interval on a 32-row mask. Quarter-texel endpoints
// preserve curved edges in the shared vector canvas without runtime SVG work.
async function spans(asset) {
  const scale = 4;
  const side = 32;
  const { path, viewBox, fillRule = "nonzero", secondaryPath } = asset;
  const valid = (value) =>
    typeof value === "string" && /^[MmLlHhVvCcSsQqTtAaZz0-9eE+,\s.-]+$/u.test(value);
  if (
    !valid(path) ||
    !valid(viewBox) ||
    (secondaryPath && !valid(secondaryPath)) ||
    !["evenodd", "nonzero"].includes(fillRule)
  )
    throw Error("Invalid artwork " + asset.id);
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="' +
    viewBox +
    '">' +
    [path, secondaryPath]
      .filter(Boolean)
      .map((d) => '<path fill="white" fill-rule="' + fillRule + '" d="' + d + '"/>')
      .join("") +
    "</svg>";
  const mask = await sharp(Buffer.from(svg)).ensureAlpha().extractChannel("alpha").raw().toBuffer();
  const data = [];
  for (let y = 0; y < side; y++) {
    let open = -1;
    for (let x = 0; x <= side * scale; x++) {
      let sum = 0;
      if (x < side * scale)
        for (let j = 0; j < scale; j++) sum += mask[(y * scale + j) * side * scale + x];
      if (sum >= scale * 128) {
        if (open < 0) open = x;
      } else if (open >= 0) {
        data.push(y, open, x);
        open = -1;
      }
    }
  }
  if (!data.length || data.length > 3 * 256) throw Error("Invalid stroke count " + asset.id);
  return Buffer.from(data).toString("hex");
}

// The shared toolbar mark is bundled through the same bounded vector
// rasterizer. Read a literal path, never evaluate JSX or resolve imports.
function repositoryBrand() {
  const declaration = parse(join(root, "../common/BrandIcons.tsx")).find(
    (node) => node.type === "ExportNamedDeclaration" && node.declaration?.id?.name === "GitHubMark",
  )?.declaration;
  const svg = declaration?.body?.body?.find((node) => node.type === "ReturnStatement")?.argument;
  const path = svg?.children?.find((node) => node.openingElement?.name?.name === "path");
  function value(node, key) {
    const attribute = node?.openingElement?.attributes?.find((attr) => attr.name?.name === key);
    if (attribute?.value?.type !== "StringLiteral") throw Error("Missing repository mark");
    return attribute.value.value;
  }
  return { id: "brand/github", path: value(path, "d"), viewBox: value(svg, "viewBox") };
}

export async function artwork() {
  const entries = [];
  for (const child of readdirSync(root, { withFileTypes: true })
    .filter((x) => x.isDirectory())
    .map((x) => x.name)
    .sort()) {
    const item = registered(join(root, child));
    if (item) entries.push({ kind: item.id, mask: await spans(item) });
  }
  const brand = repositoryBrand();
  entries.push({ kind: brand.id, mask: await spans(brand) });
  if (entries.length < 2 || new Set(entries.map((row) => row.kind)).size !== entries.length)
    throw Error("Invalid artwork registry");
  return entries;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const data = await artwork();
  if (process.argv[2]) writeFileSync(process.argv[2], JSON.stringify(data));
  console.log(data.length + " registered vector icons");
}

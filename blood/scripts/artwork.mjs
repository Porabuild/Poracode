// Static asset builder. Read the manifests and registered artwork as syntax,
// without evaluating provider modules, React, SVG scripts, or external URLs.
import { readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, relative, sep } from "node:path";
import sharp from "sharp";
import { parse as parseModule } from "@babel/parser";

const root = fileURLToPath(new URL("../../src/renderer/components/providers", import.meta.url));
const brandFile = join(root, "../common/BrandIcons.tsx");
// Retina alpha masks. The runtime resamples each mask to the display's device
// pixel grid before exposing it as an antialiased triangle mesh.
export const ARTWORK_VERSION = 2;
export const ARTWORK_RESOLUTION = 160;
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
  const iconFile = join(dir, module + ".tsx");
  if (!existsSync(iconFile)) throw Error("Missing artwork module " + dir);
  const declarations = new Map();
  let meta = parse(manifest).find((s) => s.type === "ExportDefaultDeclaration")?.declaration;
  while (meta?.type === "TSSatisfiesExpression" || meta?.type === "TSAsExpression")
    meta = meta.expression;
  const id = literal(
    meta.properties.find((field) => field.key?.name === "kind")?.value,
    declarations,
  );
  for (const s of parse(iconFile)) {
    const statement = s.type === "ExportNamedDeclaration" ? s.declaration : s;
    if (statement?.type !== "VariableDeclaration") continue;
    for (const { init, id: name } of statement.declarations) {
      if (name.name !== symbol) {
        if (init?.type === "StringLiteral" || init?.type === "BinaryExpression")
          declarations.set(name.name, literal(init, declarations));
      } else if (init.callee?.name === "createProviderIcon") {
        const asset = { kind: id, source: iconFile, sourceSymbol: name.name };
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

function validPath(value) {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= 65536 &&
    /^[MmLlHhVvCcSsQqTtAaZz0-9eE+,\s.-]+$/u.test(value)
  );
}

function validViewBox(value) {
  if (typeof value !== "string" || value.length > 128) return false;
  if (!/^[0-9eE+,\s.-]+$/u.test(value)) return false;
  const parts = value
    .trim()
    .split(/[\s,]+/u)
    .map(Number);
  return parts.length === 4 && parts.every(Number.isFinite) && parts[2] > 0 && parts[3] > 0;
}

// Render the real registered SVG source geometry (fill rule and secondary
// geometry included) to a bounded, antialiased Retina alpha mask. The path
// text is validated before it is placed in this internal document; no
// provider module, external SVG, script, or URL is loaded.
async function mask(asset) {
  const { path, viewBox, fillRule = "nonzero", secondaryPath } = asset;
  if (
    !validPath(path) ||
    !validViewBox(viewBox) ||
    (secondaryPath !== undefined && !validPath(secondaryPath)) ||
    !["evenodd", "nonzero"].includes(fillRule)
  )
    throw Error("Invalid artwork " + asset.kind);
  const layers = [];
  if (secondaryPath)
    layers.push(
      `<path fill="white" fill-opacity="0.32" fill-rule="${fillRule}" d="${secondaryPath}"/>`,
    );
  layers.push(`<path fill="white" fill-rule="${fillRule}" d="${path}"/>`);
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${ARTWORK_RESOLUTION}" height="${ARTWORK_RESOLUTION}" viewBox="${viewBox}">` +
    layers.join("") +
    "</svg>";
  const pixels = await sharp(Buffer.from(svg))
    .ensureAlpha()
    .extractChannel("alpha")
    .raw()
    .toBuffer();
  const count = ARTWORK_RESOLUTION * ARTWORK_RESOLUTION;
  if (pixels.length !== count) throw Error("Invalid mask raster " + asset.kind);
  return pixels;
}

// The shared repository mark is bundled through the same bounded rasterizer.
// Read a literal path, never evaluate JSX or resolve imports.
function repositoryBrand() {
  const declaration = parse(brandFile).find(
    (node) => node.type === "ExportNamedDeclaration" && node.declaration?.id?.name === "GitHubMark",
  )?.declaration;
  const svg = declaration?.body?.body?.find((node) => node.type === "ReturnStatement")?.argument;
  const path = svg?.children?.find((node) => node.openingElement?.name?.name === "path");
  function value(node, key) {
    const attribute = node?.openingElement?.attributes?.find((attr) => attr.name?.name === key);
    if (attribute?.value?.type !== "StringLiteral") throw Error("Missing repository mark");
    return attribute.value.value;
  }
  return {
    kind: "brand/github",
    source: brandFile,
    sourceSymbol: "GitHubMark",
    path: value(path, "d"),
    viewBox: value(svg, "viewBox"),
  };
}

async function assets() {
  const entries = [];
  for (const child of readdirSync(root, { withFileTypes: true })
    .filter((x) => x.isDirectory())
    .map((x) => x.name)
    .sort()) {
    const item = registered(join(root, child));
    if (item) entries.push(item);
  }
  entries.push(repositoryBrand());
  if (entries.length < 2 || new Set(entries.map((row) => row.kind)).size !== entries.length)
    throw Error("Invalid artwork registry");
  return entries;
}

export async function artwork() {
  const result = [];
  for (const item of await assets()) {
    result.push({
      kind: item.kind,
      mask: (await mask(item)).toString("base64"),
    });
  }
  const payload = { version: ARTWORK_VERSION, resolution: ARTWORK_RESOLUTION, icons: result };
  if (result.length > 512 || Buffer.byteLength(JSON.stringify(payload)) > 1048576)
    throw Error("Registered artwork exceeds the native and Wasm asset envelope");
  return payload;
}

// Generate the isolated kit's asset registry from the same discovered provider
// modules so the reference fixture never hardcodes provider ids. The kit
// bundle needs static imports; esbuild does not expand Vite's import.meta.glob.
export async function kitAssets(target) {
  const imports = [];
  const rows = [];
  for (const [index, item] of (await assets()).entries()) {
    const name = "Artwork" + index;
    const path = relative(dirname(target), item.source).split(sep).join("/");
    const specifier = path.startsWith(".") ? path : "./" + path;
    imports.push(`import { ${item.sourceSymbol} as ${name} } from ${JSON.stringify(specifier)};`);
    const provider = item.kind !== "brand/github";
    rows.push(`  { kind: ${JSON.stringify(item.kind)}, Icon: ${name}, provider: ${provider} },`);
  }
  return [
    "// Generated by blood/scripts/artwork.mjs --kit-assets from the registered",
    "// renderer artwork assets. Do not edit by hand.",
    ...imports,
    "",
    "export const providerMarks = [",
    ...rows,
    "];",
    "",
  ].join("\n");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const data = await artwork();
  if (process.argv[2]) writeFileSync(process.argv[2], JSON.stringify(data));
  const kitIndex = process.argv.indexOf("--kit-assets");
  if (kitIndex >= 0) {
    const target = process.argv[kitIndex + 1];
    if (!target) throw Error("Missing --kit-assets output");
    writeFileSync(target, await kitAssets(target));
  }
  console.log(data.icons.length + " registered vector icons");
}

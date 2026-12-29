// Static asset builder. Only read the installed, lockfile-pinned SVGs and the
// renderer's language-id map. No project paths or host payloads enter this step.
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "@babel/parser";
import sharp from "sharp";

const repo = resolve(import.meta.dirname, "../..");
const root = join(repo, "node_modules/material-icon-theme");
// Cover the full 16pt icon at the supported 4x display scale.
const cell = 16 * 4;
const slots = 4096;
const load = (file) => readFile(file, "utf8");
const manifest = () => load(join(root, "dist/material-icons.json")).then(JSON.parse);
const field = (s) => {
  if (typeof s !== "string" || !s || /[\t\n\r\0]/u.test(s)) throw Error("Invalid theme field");
  return s;
};

export async function languageMap() {
  const path = join(repo, "src/renderer/components/common/fileIcons.ts");
  const ast = parse(await load(path), { sourceType: "module", plugins: ["typescript"] });
  const definition = ast.program.body
    .flatMap((n) => n.declarations ?? [])
    .find((d) => d.id.name === "extToLanguageId");
  if (definition?.init?.type !== "ObjectExpression")
    throw Error("Review the file language resolver");
  const map = {};
  for (const item of definition.init.properties) {
    if (item.type !== "ObjectProperty" || item.computed || item.value.type !== "StringLiteral")
      throw Error("The file language map requires literal keys and values");
    const key = field(item.key.name ?? item.key.value).toLowerCase();
    const value = field(item.value.value);
    if (Object.hasOwn(map, key) && map[key] !== value) throw Error("Conflicting extension " + key);
    map[key] = value;
  }
  return map;
}

export function fileTables(theme, languages) {
  function asset(id) {
    const path = theme.iconDefinitions[id]?.iconPath;
    if (path === undefined) return null;
    const name = /\/([^/]+)\.svg$/u.exec(path)?.[1];
    if (!name || !/^[a-zA-Z0-9_.-]+$/u.test(name)) throw Error("Invalid file icon path");
    return field(name);
  }
  const file = asset(theme.file);
  if (!file) throw Error("Missing file fallback");
  const folder = asset(theme.folder) ?? file;
  const inventory = new Set(Object.keys(theme.iconDefinitions).map(asset));
  if (inventory.size > slots || inventory.has(null)) throw Error("Invalid icon inventory");
  // Only ids referenced by a table can be painted. The theme also ships
  // unmatched variants and files used by other editor integrations.
  const used = new Set([file, folder]);
  const lines = ["[defaults]", "file\t" + file, "folder\t" + folder];
  for (const [section, entries] of [
    ["file_names", theme.fileNames],
    ["file_extensions", theme.fileExtensions],
    ["folder_names", theme.folderNames],
    ["language_ids", theme.languageIds],
    ["ext_languages", languages],
  ]) {
    const rows = new Map();
    for (const [key, value] of Object.entries(entries)) {
      const lower = field(key).toLowerCase();
      const mapped = section === "ext_languages" ? field(value) : (asset(value) ?? file);
      if (rows.has(lower) && rows.get(lower) !== mapped)
        throw Error("Conflicting file icon " + key);
      rows.set(lower, mapped);
    }
    lines.push("[" + section + "]");
    for (const key of [...rows.keys()].sort()) {
      // fileIcons.ts lowercases the query before a literal manifest lookup.
      // Adding normalized aliases would override e.g. a real suffix fallback.
      // Language ids, in contrast, are retrieved by their declared identifier.
      if (section !== "language_ids" && !Object.hasOwn(entries, key)) continue;
      const target = rows.get(key);
      if (section !== "ext_languages") used.add(target);
      lines.push(key + "\t" + target);
    }
  }
  return {
    inventorySize: inventory.size,
    names: [...used].sort(),
    catalog: lines.join("\n") + "\n",
  };
}

async function source(name) {
  if (!/^[a-zA-Z0-9_.-]+$/u.test(name)) throw Error("Unsafe icon basename");
  const svg = await load(join(root, "icons", name + ".svg"));
  if (
    svg.length > 65536 ||
    !svg.includes("<svg") ||
    /<\s*(?:script|image|foreignObject|!|style)|\bon\w+\s*=|\bhref\s*=\s*['"](?!#)|url\(\s*(?!#)/iu.test(
      svg,
    )
  )
    throw Error("Non-local SVG input " + name);
  return svg;
}

// Provide the original SVGs to the React kit in memory. Rendering there
// still uses the real fileIcons.ts resolver and the browser's SVG engine.
export async function referenceFileMarks() {
  const assets = {};
  for (const name of [
    "markdown",
    "readme",
    "javascript",
    "typescript",
    "folder",
    "file",
    "react_ts",
    "css",
  ])
    assets[name] = await source(name);
  return "export const FILE_MARK_ASSETS=" + JSON.stringify(assets) + ";";
}

export async function compileFileMarks() {
  const theme = await manifest();
  const { catalog, names } = fileTables(theme, await languageMap());
  const columns = Math.ceil(Math.sqrt(names.length));
  const width = columns * cell;
  const height = Math.ceil(names.length / columns) * cell;
  if (width * height > 4194304) throw Error("File icon sheet exceeds the portable decode budget");
  const rgba = Buffer.alloc(width * height * 4);
  // Transfer one tile at a time to keep the builder independent of the
  // number of installed formats. Use the same SVG decoder as the mark build.
  for (const [index, name] of names.entries()) {
    const svg = await source(name);
    if (!/^<svg\b[^>]+\bviewBox=/u.test(svg)) throw Error("Missing viewBox in " + name);
    // Limit the SVG viewport before rasterization. Some source coordinates
    // use thousands of units. Preserve the authored viewBox and aspect ratio.
    const pixels = svg.replace(/^<svg\b[^>]+>/u, (opening) => {
      const attrs = opening.slice(4, -1).replace(/\s(?:width|height)="[^"]*"/gu, "");
      return '<svg width="' + cell + '" height="' + cell + '"' + attrs + ">";
    });
    const tile = await sharp(Buffer.from(pixels), { limitInputPixels: cell * cell })
      .ensureAlpha()
      .toColourspace("srgb")
      .raw()
      .toBuffer();
    if (tile.length !== cell * cell * 4) throw Error("Malformed icon pixels for " + name);
    const x = (index % columns) * cell;
    const y = Math.floor(index / columns) * cell;
    let ink = false;
    for (let j = 3; j < tile.length; j += 4)
      if (tile[j]) {
        ink = true;
        break;
      }
    if (!ink) throw Error("Empty artwork for " + name);
    for (let row = 0; row < cell; row++)
      tile.copy(rgba, ((y + row) * width + x) * 4, row * cell * 4, (row + 1) * cell * 4);
  }
  const pixels = await sharp(rgba, { raw: { width, height, channels: 4 } })
    .png()
    .toBuffer();
  const meta = Buffer.from(["PORAICONS/1", String(cell), catalog, names.join("\n"), ""].join("\0"));
  const bytes = Buffer.concat([meta, pixels]);
  if (bytes.length > 8388608)
    throw Error("File icon bundle exceeds the browser and native asset budget");
  return { bytes, count: names.length, width, height };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  sharp.concurrency(1);
  const { bytes, count, width, height } = await compileFileMarks();
  if (process.argv[2]) await writeFile(process.argv[2], bytes);
  console.log(
    count +
      " Material file icons, " +
      width +
      "×" +
      height +
      "px atlas, " +
      bytes.length +
      " bytes",
  );
}

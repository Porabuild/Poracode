import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export function manifestExtensionId(manifest) {
  if (typeof manifest.key !== "string" || !manifest.key)
    throw new Error("The extension needs a public key for its pinned identity.");
  return createHash("sha256")
    .update(Buffer.from(manifest.key, "base64"))
    .digest("hex")
    .slice(0, 32)
    .replace(/[0-9a-f]/gu, (digit) => String.fromCharCode(97 + Number.parseInt(digit, 16)));
}

/** Store updates must retain the browser-enforced identity used by native messaging. */
export function verifyStoreIdentity(manifest, storeId) {
  if (!storeId || manifestExtensionId(manifest) !== storeId)
    throw new Error(
      "Set the manifest public key to the Chrome Web Store item's public key before releasing.",
    );
}

/** MV3 disallows inline scripts. Keep the canonical boot order using local files. */
export function externalizeBootstrapScripts(html) {
  const scripts = [];
  const result = html.replace(
    /<script(\s[^>]*)?>([\s\S]*?)<\/script>/gu,
    (tag, attributes = "", body) => {
      if (/\bsrc\s*=/u.test(attributes) || !body.trim()) return tag;
      const filename = `bootstrap-${scripts.length}.js`;
      scripts.push({ filename, source: body });
      return `<script${attributes} src="./${filename}"></script>`;
    },
  );
  return { html: result, scripts };
}

/** PWA-only files the extension's side panel never uses. */
const PWA_ONLY_FILES = ["manifest.webmanifest", "service-worker.js", "robots.txt", ".well-known"];

/** The side panel installs no web app; drop the PWA head links that point at it. */
export function stripPwaHeadLinks(html) {
  return html.replace(/[ \t]*<link rel="(?:manifest|apple-touch-icon)"[^>]*>\r?\n?/gu, "");
}

/**
 * Chrome 116+ (the manifest minimum) always takes the woff2 source, so the
 * woff and TrueType fallbacks in `@font-face` rules are never fetched.
 */
export function keepWoff2FontSources(css) {
  return css.replace(/src:((?:[^;}()]|\([^)]*\))*)/gu, (declaration, sources) => {
    const entries = sources.split(/,(?=\s*url\()/u);
    const woff2 = entries.filter((entry) => /format\(\s*["']woff2["']\s*\)/u.test(entry));
    return woff2.length > 0 && woff2.length < entries.length
      ? `src:${woff2.join(",")}`
      : declaration;
  });
}

const REFERENCE_RE = /[\w.@-]+\.(?:js|css|wasm|woff2?|ttf|svg|png|mp3|json|webmanifest)(?!\w)/gu;
const TEXT_FILE_RE = /\.(?:js|css|html|json|svg)$/u;

async function listFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true, recursive: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

/**
 * Removes files no shipped file names, walking references from the manifest,
 * the worker and the side panel page. The renderer build can emit chunks for
 * features the sidebar compiles out; nothing can load a file nothing names.
 */
export async function pruneUnreferencedFiles(output) {
  const files = await listFiles(output);
  const byName = new Map();
  for (const file of files)
    byName.set(basename(file), [...(byName.get(basename(file)) ?? []), file]);
  const manifest = JSON.parse(await readFile(resolve(output, "manifest.json"), "utf8"));
  const reachable = new Set();
  // The manifest names the worker and icons; the regex does not match HTML.
  const queue = ["manifest.json", manifest.side_panel.default_path].map((path) =>
    resolve(output, path),
  );
  while (queue.length > 0) {
    const file = queue.pop();
    if (reachable.has(file)) continue;
    reachable.add(file);
    if (!TEXT_FILE_RE.test(file)) continue;
    for (const [name] of (await readFile(file, "utf8")).matchAll(REFERENCE_RE))
      queue.push(...(byName.get(name) ?? []));
  }
  const unreferenced = files.filter((file) => !reachable.has(file));
  await Promise.all(unreferenced.map((file) => rm(file)));
  return unreferenced.length;
}

const CATALOG_FILE_RE = /^messages-[\w-]+\.js$/u;
const CATALOG_CHUNK_RE = /^var (\w+)=JSON\.parse\(`[\s\S]*`\);export\{\1 as (\w+)\};\s*$/u;
const QUOTED_TOKEN_RE = /(?<=[`"'])[\w.:-]{1,120}(?=[`"'])/gu;

/**
 * Drops translations no shipped code can ask for. Every catalog carries the
 * whole app's messages, but the sidebar compiles most surfaces out, and the
 * English and active-locale catalogs are parsed on every panel open. Lingui
 * macros compile to literal message ids, so an id that no shipped script
 * quotes can never be looked up. Returns the number of entries removed.
 */
export async function pruneCatalogMessages(output) {
  const scripts = [];
  for (const file of await listFiles(output)) {
    if (file.endsWith(".js")) scripts.push({ file, source: await readFile(file, "utf8") });
  }
  const catalogs = scripts.filter(
    ({ file, source }) => CATALOG_FILE_RE.test(basename(file)) && CATALOG_CHUNK_RE.test(source),
  );
  if (catalogs.length === 0) throw new Error("No Lingui catalog chunk matched; update the pruner.");
  const catalogFiles = new Set(catalogs.map(({ file }) => file));
  const referenced = new Set();
  for (const { file, source } of scripts) {
    if (catalogFiles.has(file)) continue;
    for (const [token] of source.matchAll(QUOTED_TOKEN_RE)) referenced.add(token);
  }
  let removed = 0;
  for (const { file, source } of catalogs) {
    const [, local, exported] = CATALOG_CHUNK_RE.exec(source);
    const catalogModule = await import(`${pathToFileURL(file).href}?prune`);
    const messages = catalogModule[exported];
    const kept = Object.entries(messages).filter(([id]) => referenced.has(id));
    removed += Object.keys(messages).length - kept.length;
    const json = JSON.stringify(Object.fromEntries(kept));
    await writeFile(
      file,
      `var ${local}=JSON.parse(${JSON.stringify(json)});export{${local} as ${exported}};\n`,
    );
  }
  return removed;
}

/** Fail packaging before a broken or over-permissive MV3 client is released. */
export async function verifyPackagedExtension(output) {
  const manifest = JSON.parse(await readFile(resolve(output, "manifest.json"), "utf8"));
  const policy = manifest.content_security_policy?.extension_pages ?? "";
  const scriptPolicy = policy.split(";").find((directive) => /^\s*script-src\s/u.test(directive));
  if (!scriptPolicy?.includes("'wasm-unsafe-eval'") || /'unsafe-(?:eval|inline)'/u.test(policy))
    throw new Error("The sidebar requires local WebAssembly without inline or dynamic scripts.");
  const page = resolve(output, manifest.side_panel.default_path);
  const html = await readFile(page, "utf8");
  for (const script of html.matchAll(/<script(\s[^>]*)?>([\s\S]*?)<\/script>/gu)) {
    const src = /\bsrc\s*=\s*["']([^"']+)["']/u.exec(script[1] ?? "")?.[1];
    if (!src || script[2].trim()) throw new Error("The sidebar contains an inline script.");
    if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/iu.test(src))
      throw new Error("The sidebar contains a remote executable script.");
    const path = resolve(dirname(page), src);
    if (!path.startsWith(`${resolve(output)}${sep}`))
      throw new Error("The sidebar script escapes the packaged extension.");
    await readFile(path);
  }
}

export async function packageChromeExtension(root = process.cwd()) {
  const output = resolve(root, "dist/chrome-extension");
  await rm(output, { recursive: true, force: true });
  await mkdir(output, { recursive: true });
  await Promise.all(
    ["manifest.json", "background.js", "icons"].map((name) =>
      cp(resolve(root, "chrome-extension", name), resolve(output, name), { recursive: true }),
    ),
  );
  const client = resolve(output, "client");
  await cp(resolve(root, "dist/extension-client"), client, { recursive: true });
  const boot = externalizeBootstrapScripts(
    stripPwaHeadLinks(await readFile(resolve(client, "index.html"), "utf8")),
  );
  await writeFile(resolve(client, "index.html"), boot.html);
  await Promise.all([
    ...boot.scripts.map(({ filename, source }) => writeFile(resolve(client, filename), source)),
    ...PWA_ONLY_FILES.map((name) => rm(resolve(client, name), { recursive: true, force: true })),
  ]);
  for (const file of await listFiles(client)) {
    if (!file.endsWith(".css")) continue;
    await writeFile(file, keepWoff2FontSources(await readFile(file, "utf8")));
  }
  const pruned = await pruneUnreferencedFiles(output);
  const untranslated = await pruneCatalogMessages(output);
  await verifyPackagedExtension(output);
  console.log(`Removed ${pruned} unreferenced files and ${untranslated} unused translations.`);
  console.log(`Chrome sidebar extension: ${output}`);
}

/** The upload copy omits the development identity key; the unpacked build keeps it. */
export async function packageStoreExtension(root = process.cwd()) {
  const output = resolve(root, "dist/chrome-extension-store");
  await rm(output, { recursive: true, force: true });
  await cp(resolve(root, "dist/chrome-extension"), output, { recursive: true });
  const manifestPath = resolve(output, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  delete manifest.key;
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  await verifyPackagedExtension(output);
  return output;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--verify-store-identity")) {
    const manifest = JSON.parse(await readFile(resolve("chrome-extension/manifest.json"), "utf8"));
    verifyStoreIdentity(manifest, process.env.CHROME_EXTENSION_ID);
  } else if (process.argv.includes("--store-package")) await packageStoreExtension();
  else await packageChromeExtension();
}

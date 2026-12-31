// Compare the packaged resolver with the real renderer, including every
// assigned basename, extension and subdirectory on disk. No host files enter
// the catalog. Only this test process evaluates the renderer module.
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { renderBundle } from "../../scripts/renderer-probes.mjs";
import { languageMap } from "../../scripts/file-icons.mjs";

const source = fileURLToPath(
  new URL("../../../src/renderer/components/common/fileIcons.ts", import.meta.url),
);
const code = await renderBundle(source);
const { getEntryIconUrl } = await import(
  "data:text/javascript;base64," + Buffer.from(code).toString("base64")
);
const manifest = JSON.parse(
  await readFile(
    new URL("../../../node_modules/material-icon-theme/dist/material-icons.json", import.meta.url),
    "utf8",
  ),
);
const samples = new Set();
function check(key, folder = false) {
  for (const name of new Set([key, key.toUpperCase()])) {
    if (/[\r\n\t\0]/u.test(name)) throw Error("Invalid icon table key");
    const result = getEntryIconUrl(name, folder);
    const match = /^\/assets\/material-icons\/([^/]+)\.svg$/u.exec(result);
    if (!match) throw Error("Unexpected renderer icon URL " + result);
    samples.add((folder ? "D" : "F") + name + "\t" + decodeURIComponent(match[1]));
  }
}
for (const name of Object.keys(manifest.fileNames)) check(name);
for (const name of Object.keys(manifest.folderNames)) check(name, true);
for (const name of [...Object.keys(manifest.fileExtensions), ...Object.keys(await languageMap())]) {
  check("doc." + name);
  check("doc.extra." + name);
}
for (const name of [
  "guide.md",
  "component.tsx",
  "widget.test.ts",
  "package.json",
  "README.unknown-extension",
  "unknown.bad-extension",
  "file.🔥",
  "file.Ц",
])
  check(name);
for (const name of ["src", "unrecognized-folder", "unknown-folder"]) check(name, true);
if (samples.size < 16000) throw Error("Unexpectedly small file icon oracle");
await writeFile(process.argv[2], [...samples].sort().join("\n") + "\n");
console.log(samples.size + " file and folder samples from the renderer");

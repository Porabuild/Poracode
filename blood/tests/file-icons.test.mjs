import { strict as assert } from "node:assert";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  fileTables,
  languageMap,
  compileFileMarks,
  referenceFileMarks,
} from "../scripts/file-icons.mjs";
import sharp from "sharp";

const theme = JSON.parse(
  await readFile(
    new URL("../../node_modules/material-icon-theme/dist/material-icons.json", import.meta.url),
    "utf8",
  ),
);
const languages = await languageMap();
const installed = fileTables(theme, languages);

await test("the versioned pack preserves every installed exception, language and file assignment", async () => {
  sharp.concurrency(1);
  const { bytes, count, width, height } = await compileFileMarks();
  assert.equal(installed.inventorySize, 1261);
  assert.equal(count, 869);
  assert.ok(bytes.length < 8388608);
  const fields = [];
  let start = 0;
  for (let i = 0; i < 4; i++) {
    const stop = bytes.indexOf(0, start);
    assert.ok(stop > start);
    fields.push(bytes.toString("utf8", start, stop));
    start = stop + 1;
  }
  assert.deepEqual(fields, ["PORAICONS/1", "64", installed.catalog, installed.names.join("\n")]);
  const metadata = await sharp(bytes.subarray(start)).metadata();
  assert.equal(metadata.format, "png");
  const columns = Math.ceil(Math.sqrt(count));
  assert.equal(width, columns * 64);
  assert.equal(height, Math.ceil(count / columns) * 64);
  assert.equal(width, metadata.width);
  assert.equal(height, metadata.height);
  assert.ok((height / 64 - 1) * columns < count && count <= (height / 64) * columns);
  const ids = new Set(installed.names);
  let section;
  let rows = 0;
  for (const line of installed.catalog.trimEnd().split("\n")) {
    if (line[0] === "[") {
      section = line;
      continue;
    }
    const [key, id] = line.split("\t");
    if (section === "[ext_languages]") assert.equal(languages[key], id);
    else assert.ok(ids.has(id), section + " " + key + " -> " + id);
    rows++;
  }
  assert.deepEqual(
    [theme.fileNames, theme.fileExtensions, theme.folderNames, theme.languageIds, languages].map(
      (entries) => Object.keys(entries).length,
    ),
    [2158, 1393, 4694, 200, 83],
  );
  const reachable = [theme.fileNames, theme.fileExtensions, theme.folderNames].map(
    (entries) => Object.keys(entries).filter((k) => k === k.toLowerCase()).length,
  );
  assert.deepEqual(reachable, [2137, 1391, 4659]);
  assert.equal(rows, reachable.reduce((a, b) => a + b, 0) + 200 + 83 + 2);
  const assets = await referenceFileMarks();
  for (const name of ["markdown", "readme", "javascript", "typescript", "folder", "file"])
    assert.ok(assets.includes(JSON.stringify(name) + ':"<svg '), name);
});

await test("the builder refuses path traversal, ambiguous case aliases and unsafe metadata", () => {
  const assign = (changes) => fileTables({ ...theme, ...changes }, languages);
  assert.throws(() => assign({ file: "unknown-missing-file" }), /Missing file/);
  assert.throws(() => assign({ fileNames: { "\tb": "file" } }), /Invalid theme field/);
  assert.throws(() => assign({ folderNames: { bin: "folder", BIN: "file" } }), /Conflicting/);
  assert.throws(
    () =>
      assign({
        iconDefinitions: { ...theme.iconDefinitions, invalid: { iconPath: "../icons/a%2Fb.svg" } },
      }),
    /Invalid file icon path/,
  );
  assert.throws(
    () =>
      assign({
        iconDefinitions: {
          ...theme.iconDefinitions,
          invalid: { iconPath: "../icons/unsafe\tname.svg" },
        },
      }),
    /Invalid file icon path/,
  );
});

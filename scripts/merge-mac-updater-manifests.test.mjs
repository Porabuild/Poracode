import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { mergeMacUpdaterManifestDirs } from "./merge-mac-updater-manifests.mjs";

const requireFromHere = createRequire(import.meta.url);
const { mergeMacUpdaterManifests } = requireFromHere("./mac-updater-manifest.cjs");

void test("mergeMacUpdaterManifestDirs combines x64 and arm64 updater manifests into dual-arch YAML", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "merge-mac-manifests-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const x64Dir = join(root, "x64");
  const arm64Dir = join(root, "arm64");
  const outDir = join(root, "out");
  await mkdir(x64Dir, { recursive: true });
  await mkdir(arm64Dir, { recursive: true });

  await writeFile(
    join(x64Dir, "nightly-mac.yml"),
    [
      "version: 2.0.0-nightly.202612172200",
      "files:",
      "  - url: Poracode-Nightly-2.0.0-nightly.202612172200-x64.zip",
      "    sha512: X64HASH==",
      "    size: 206435096",
      "path: Poracode-Nightly-2.0.0-nightly.202612172200-x64.zip",
      "sha512: X64HASH==",
      "releaseDate: '2026-12-17T22:01:00.000Z'",
      "minimumSystemVersion: 22.0.0",
      "",
    ].join("\n"),
  );
  await writeFile(
    join(arm64Dir, "nightly-mac.yml"),
    [
      "version: 2.0.0-nightly.202612172200",
      "files:",
      "  - url: Poracode-Nightly-2.0.0-nightly.202612172200-arm64.zip",
      "    sha512: ARM64HASH==",
      "    size: 200246901",
      "path: Poracode-Nightly-2.0.0-nightly.202612172200-arm64.zip",
      "sha512: ARM64HASH==",
      "releaseDate: '2026-12-17T22:02:30.000Z'",
      "minimumSystemVersion: 22.0.0",
      "",
    ].join("\n"),
  );

  const result = mergeMacUpdaterManifestDirs({ x64Dir, arm64Dir, outDir });
  assert.equal(result.fileName, "nightly-mac.yml");
  const parsed = parse(await readFile(join(outDir, "nightly-mac.yml"), "utf8"));
  assert.equal(parsed.version, "2.0.0-nightly.202612172200");
  assert.deepEqual(
    parsed.files.map((entry) => entry.url),
    [
      "Poracode-Nightly-2.0.0-nightly.202612172200-x64.zip",
      "Poracode-Nightly-2.0.0-nightly.202612172200-arm64.zip",
    ],
  );
  assert.equal(parsed.path, "Poracode-Nightly-2.0.0-nightly.202612172200-x64.zip");
  assert.equal(parsed.sha512, "X64HASH==");
  assert.equal(parsed.releaseDate, "2026-12-17T22:02:30.000Z");
  assert.equal(parsed.minimumSystemVersion, "22.0.0");
});

void test("mergeMacUpdaterManifests and mergeMacUpdaterManifestDirs reject mismatches and missing entries", async (t) => {
  const x64Valid = [
    "version: 2.0.0",
    "files:",
    "  - url: Poracode-2.0.0-x64.zip",
    "    sha512: X64==",
    "    size: 100",
    "path: Poracode-2.0.0-x64.zip",
    "sha512: X64==",
    "releaseDate: '2026-12-17T22:00:00.000Z'",
  ].join("\n");

  assert.throws(
    () =>
      mergeMacUpdaterManifests(
        x64Valid,
        [
          "version: 2.0.1",
          "files:",
          "  - url: Poracode-2.0.1-arm64.zip",
          "    sha512: ARM==",
          "    size: 100",
        ].join("\n"),
      ),
    /version mismatch/u,
  );

  assert.throws(
    () =>
      mergeMacUpdaterManifests(
        x64Valid,
        [
          "version: 2.0.0",
          "files:",
          "  - url: Poracode-2.0.0-universal.zip",
          "    sha512: ARM==",
          "    size: 100",
        ].join("\n"),
      ),
    /missing an -arm64\.zip/u,
  );

  const root = await mkdtemp(join(tmpdir(), "merge-mac-mismatch-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const x64Dir = join(root, "x64");
  const arm64Dir = join(root, "arm64");
  await mkdir(x64Dir, { recursive: true });
  await mkdir(arm64Dir, { recursive: true });
  await writeFile(join(x64Dir, "latest-mac.yml"), x64Valid);
  await writeFile(join(arm64Dir, "nightly-mac.yml"), x64Valid);
  assert.throws(
    () => mergeMacUpdaterManifestDirs({ x64Dir, arm64Dir, outDir: join(root, "out") }),
    /Expected one matching \*-mac\.yml/u,
  );
});

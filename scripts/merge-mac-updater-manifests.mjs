#!/usr/bin/env node

import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const requireFromHere = createRequire(import.meta.url);
const { snapshotMacUpdaterManifests, mergeMacUpdaterManifests } = requireFromHere(
  "./mac-updater-manifest.cjs",
);

export function parseArgs(argv) {
  const options = { x64Dir: null, arm64Dir: null, outDir: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const readVal = (flag) => {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) throw new Error(`${flag} requires a value`);
      index += 1;
      return value;
    };
    if (arg === "--x64") options.x64Dir = readVal(arg);
    else if (arg.startsWith("--x64=")) options.x64Dir = arg.slice("--x64=".length);
    else if (arg === "--arm64") options.arm64Dir = readVal(arg);
    else if (arg.startsWith("--arm64=")) options.arm64Dir = arg.slice("--arm64=".length);
    else if (arg === "--out") options.outDir = readVal(arg);
    else if (arg.startsWith("--out=")) options.outDir = arg.slice("--out=".length);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!options.x64Dir || !options.arm64Dir || !options.outDir) {
    throw new Error("Usage: merge-mac-updater-manifests.mjs --x64 <dir> --arm64 <dir> --out <dir>");
  }
  return options;
}

export function mergeMacUpdaterManifestDirs({ x64Dir, arm64Dir, outDir }) {
  const x64Map = snapshotMacUpdaterManifests(resolve(x64Dir));
  const arm64Map = snapshotMacUpdaterManifests(resolve(arm64Dir));
  const x64Names = [...x64Map.keys()].sort();
  const arm64Names = [...arm64Map.keys()].sort();
  if (x64Names.length !== 1 || arm64Names.length !== 1 || x64Names[0] !== arm64Names[0]) {
    throw new Error(
      `Expected one matching *-mac.yml manifest in both directories (x64=[${x64Names.join(", ")}], arm64=[${arm64Names.join(", ")}]).`,
    );
  }
  const fileName = x64Names[0];
  const merged = mergeMacUpdaterManifests(x64Map.get(fileName), arm64Map.get(fileName));
  const resolvedOut = resolve(outDir);
  mkdirSync(resolvedOut, { recursive: true });
  const destination = join(resolvedOut, fileName);
  writeFileSync(destination, merged, "utf8");
  console.log(`[merge-mac-updater-manifests] wrote ${destination}`);
  return { fileName, destination, merged };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    mergeMacUpdaterManifestDirs(parseArgs(process.argv.slice(2)));
  } catch (error) {
    console.error(
      `[merge-mac-updater-manifests] ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}

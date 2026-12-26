import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { BLOOD_BINDING_PATH } from "./blood";
import { buildRemoteV3GeneratedFiles } from "./generate";
import { compareUnicodeCodePoints } from "./unicodeOrder";

export function generatedDirectory(repositoryRoot: string): string {
  return join(repositoryRoot, "protocol/remote/v3/generated");
}

export function writeRemoteV3Generated(
  repositoryRoot: string,
  precomputed?: Readonly<Record<string, string>>,
): Record<string, string> {
  const files = precomputed ? { ...precomputed } : buildRemoteV3GeneratedFiles();
  const directory = generatedDirectory(repositoryRoot);
  const parent = dirname(directory);
  mkdirSync(parent, { recursive: true });
  const staging = mkdtempSync(join(parent, ".generated-stage-"));
  const backup = `${staging}-previous`;
  const binding = files[BLOOD_BINDING_PATH];
  const bindingTarget = join(repositoryRoot, BLOOD_BINDING_PATH);
  const stagedBinding = `${staging}-blood`;
  let movedExisting = false;
  let published = false;
  try {
    for (const [name, contents] of Object.entries(files)) {
      if (name === BLOOD_BINDING_PATH) continue;
      const target = join(staging, name);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, contents, "utf8");
    }
    if (binding !== undefined) {
      mkdirSync(dirname(bindingTarget), { recursive: true });
      writeFileSync(stagedBinding, binding, "utf8");
    }
    if (existsSync(directory)) {
      renameSync(directory, backup);
      movedExisting = true;
    }
    renameSync(staging, directory);
    published = true;
    if (binding !== undefined) renameSync(stagedBinding, bindingTarget);
  } catch (error) {
    if (published) renameSync(directory, staging);
    if (movedExisting && existsSync(backup)) {
      renameSync(backup, directory);
    }
    rmSync(stagedBinding, { force: true });
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  if (movedExisting) rmSync(backup, { recursive: true, force: true });
  return files;
}

function generatedFilesOnDisk(directory: string): string[] {
  const files: string[] = [];
  const visit = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const absolute = join(current, entry.name);
      if (entry.isDirectory()) visit(absolute);
      else files.push(relative(directory, absolute).split(sep).join("/"));
    }
  };
  visit(directory);
  return files.sort(compareUnicodeCodePoints);
}

export function checkRemoteV3Generated(
  repositoryRoot: string,
  precomputed?: Readonly<Record<string, string>>,
): string[] {
  const expected = precomputed ?? buildRemoteV3GeneratedFiles();
  const directory = generatedDirectory(repositoryRoot);
  const errors: string[] = [];
  let onDisk: string[] = [];
  try {
    onDisk = generatedFilesOnDisk(directory);
  } catch {
    errors.push(`missing generated directory ${directory}`);
    return errors;
  }

  const expectedNames = new Set(Object.keys(expected));
  for (const name of onDisk) {
    if (name === BLOOD_BINDING_PATH || !expectedNames.has(name)) {
      errors.push(`extra generated file: ${name}`);
    }
  }
  for (const name of Object.keys(expected).sort(compareUnicodeCodePoints)) {
    const external = name === BLOOD_BINDING_PATH;
    const path = join(external ? repositoryRoot : directory, name);
    if (external ? !existsSync(path) : !onDisk.includes(name)) {
      errors.push(`missing generated file: ${name}`);
      continue;
    }
    const actual = readFileSync(path, "utf8");
    if (actual !== expected[name]) {
      errors.push(`stale generated file: ${name}`);
    }
  }
  return errors;
}

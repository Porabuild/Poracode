import {
  existsSync,
  lstatSync,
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
import { BLOOD_SCHEMA_PATH } from "./bloodSchema";
import { buildRemoteV3GeneratedFiles } from "./generate";
import { compareUnicodeCodePoints } from "./unicodeOrder";

const bloodFiles = new Set<string>([BLOOD_BINDING_PATH, BLOOD_SCHEMA_PATH]);

// External targets live alongside handwritten Blood code. Never publish
// through a symlink or rename a directory away as a file backup.
function validBloodTarget(root: string, name: string): boolean {
  const segments = name.split("/");
  let path = root;
  for (const [index, segment] of segments.entries()) {
    path = join(path, segment);
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (!entry) return true;
    if (index === segments.length - 1 ? !entry.isFile() : !entry.isDirectory()) return false;
  }
  return true;
}

export function generatedDirectory(repositoryRoot: string): string {
  return join(repositoryRoot, "protocol/remote/v3/generated");
}

export function writeRemoteV3Generated(
  repositoryRoot: string,
  precomputed?: Readonly<Record<string, string>>,
): Record<string, string> {
  const files = precomputed ? { ...precomputed } : buildRemoteV3GeneratedFiles();
  for (const name of bloodFiles) {
    if (files[name] !== undefined && !validBloodTarget(repositoryRoot, name)) {
      throw new Error("Invalid generated Blood target: " + name);
    }
  }
  const directory = generatedDirectory(repositoryRoot);
  const parent = dirname(directory);
  mkdirSync(parent, { recursive: true });
  const staging = mkdtempSync(join(parent, ".generated-stage-"));
  const backup = `${staging}-previous`;
  const bindings = Array.from(bloodFiles)
    .filter((name) => files[name] !== undefined)
    .map((name, index) => ({
      target: join(repositoryRoot, name),
      contents: files[name]!,
      stage: staging + "-blood-" + index,
      backup: staging + "-blood-previous-" + index,
      moved: false,
      published: false,
    }));
  let movedExisting = false;
  let published = false;
  try {
    for (const [name, contents] of Object.entries(files)) {
      if (bloodFiles.has(name)) continue;
      const target = join(staging, name);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, contents, "utf8");
    }
    for (const binding of bindings) {
      mkdirSync(dirname(binding.target), { recursive: true });
      writeFileSync(binding.stage, binding.contents, "utf8");
    }
    if (existsSync(directory)) {
      renameSync(directory, backup);
      movedExisting = true;
    }
    renameSync(staging, directory);
    published = true;
    for (const binding of bindings) {
      if (existsSync(binding.target)) {
        renameSync(binding.target, binding.backup);
        binding.moved = true;
      }
      renameSync(binding.stage, binding.target);
      binding.published = true;
    }
  } catch (error) {
    if (published) renameSync(directory, staging);
    if (movedExisting && existsSync(backup)) {
      renameSync(backup, directory);
    }
    for (const binding of bindings) {
      if (binding.published) rmSync(binding.target, { force: true });
      if (binding.moved) renameSync(binding.backup, binding.target);
      rmSync(binding.stage, { force: true });
    }
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  for (const binding of bindings) if (binding.moved) rmSync(binding.backup, { force: true });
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
    if (bloodFiles.has(name) || !expectedNames.has(name)) {
      errors.push(`extra generated file: ${name}`);
    }
  }
  for (const name of Object.keys(expected).sort(compareUnicodeCodePoints)) {
    const external = bloodFiles.has(name);
    const path = join(external ? repositoryRoot : directory, name);
    if (external && !validBloodTarget(repositoryRoot, name)) {
      errors.push("invalid generated file: " + name);
      continue;
    }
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

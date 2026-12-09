#!/usr/bin/env node
/**
 * Runtime closure for the standalone server artifact (E2/E3, V6 D.2, plan D3).
 *
 * One implementation of the packaging-side runtime contract, shared by the
 * tarball assembly and any consumer that needs the same closure:
 *
 * - `readRuntimeClosure` unions the `*.ssh-runtime-manifest.json` build
 *   declarations into the code files and runtime dependency set.
 * - `pinInstalledVersions` freezes the versions actually installed from the
 *   checkout lockfile (never a semver range that could select a different
 *   native wrapper later).
 * - `generateNpmShrinkwrap` freezes the transitive closure for the target
 *   install (`npm install` on a clean host resolves no live ranges).
 *
 * The SSH runtime bundle keeps its own delivery envelope; adopting this module
 * there is a deliberate follow-up, not a hidden behavior change.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { npmInvocation } from "./server-host-tools.mjs";
import {
  runtimeResourceIdentitySchema,
  sshRuntimeBuildManifestSchema,
} from "../src/shared/sshRuntimeManifest.ts";

/** Version of the packaging-side closure contract this module writes. */
export const RUNTIME_CLOSURE_FORMAT_VERSION = 1;

/**
 * Union of every `*.ssh-runtime-manifest.json` in the built bundle directory.
 * A missing closure is a loud failure: assembling a server without its runtime
 * declarations would ship a tarball that cannot install.
 */
export function readRuntimeClosure(mainBundleDir) {
  const files = new Map();
  const dependencies = new Set();
  const manifestFiles = [];
  const resources = new Map();
  let sourceHash;
  for (const name of readdirSync(mainBundleDir)) {
    if (!name.endsWith(".ssh-runtime-manifest.json")) continue;
    const path = join(mainBundleDir, name);
    // Validate the whole closed envelope, not only resource identities: a
    // future or malformed version must not be silently republished.
    const manifest = sshRuntimeBuildManifestSchema.parse(JSON.parse(readFileSync(path, "utf8")));
    // Different source generations were never a valid closure; the manifest
    // and closure formats stay unchanged for coherent older artifacts.
    if (sourceHash !== undefined && manifest.sourceHash !== sourceHash)
      throw new Error(
        `Runtime manifests disagree about source hashes: ${manifestFiles[0]} and ${name}.`,
      );
    sourceHash = manifest.sourceHash;
    manifestFiles.push(name);
    for (const file of manifest.files) {
      const previous = files.get(file.path);
      if (previous && JSON.stringify(previous) !== JSON.stringify(file))
        throw new Error(`Runtime manifests disagree about code ${file.path}.`);
      files.set(file.path, file);
    }
    for (const dependency of manifest.dependencies) dependencies.add(dependency);
    for (const candidate of manifest.resources) {
      const resource = runtimeResourceIdentitySchema.parse(candidate);
      const previous = resources.get(resource.kind);
      if (previous && previous.sha256 !== resource.sha256)
        throw new Error(`Runtime manifests disagree about resource ${resource.kind}.`);
      resources.set(resource.kind, resource);
    }
  }
  if (manifestFiles.length === 0) {
    throw new Error(`No ssh-runtime manifests in ${mainBundleDir}. Build first (bun run build).`);
  }
  return {
    formatVersion: RUNTIME_CLOSURE_FORMAT_VERSION,
    files: [...files.values()],
    dependencies: [...dependencies].sort(),
    manifestFiles,
    resources: [...resources.values()],
  };
}

/**
 * Apply an explicit build-time code transform, such as Sentry debug-ID injection,
 * only to a verified closure, then capture its final bytes. The manifest format
 * stays unchanged: source, protocol and resource identities remain valid, and
 * every packaging/runtime consumer still verifies the captured file hashes.
 */
export function transformRuntimeClosure(mainBundleDir, transform) {
  const manifests = readRuntimeClosure(mainBundleDir).manifestFiles.map((name) => ({
    name,
    manifest: sshRuntimeBuildManifestSchema.parse(
      JSON.parse(readFileSync(join(mainBundleDir, name), "utf8")),
    ),
  }));
  const capture = (file) => {
    const path = join(mainBundleDir, file.path);
    if (!lstatSync(path).isFile()) throw new Error(`Runtime code is not a file: ${file.path}`);
    const bytes = readFileSync(path);
    return {
      ...file,
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  };
  // Do not turn pre-existing drift or corrupt declarations into trusted code.
  for (const { manifest } of manifests)
    for (const file of manifest.files) {
      const actual = capture(file);
      if (actual.bytes !== file.bytes || actual.sha256 !== file.sha256)
        throw new Error(`Runtime input hash differs before code transform: ${file.path}`);
    }
  transform();
  const updated = manifests.map(({ name, manifest }) => ({
    name,
    manifest: sshRuntimeBuildManifestSchema.parse({
      ...manifest,
      files: manifest.files.map(capture),
    }),
  }));
  for (const { name, manifest } of updated)
    writeFileSync(join(mainBundleDir, name), `${JSON.stringify(manifest)}\n`);
}

/**
 * Freeze the installed version of every runtime dependency. Reads the version
 * from the packaging host's `node_modules` (the lockfile-resolved tree), not
 * from the root manifest's range.
 */
export function pinInstalledVersions(names, options) {
  const nodeModulesDir = options.nodeModulesDir;
  const rootPackage = options.rootPackage;
  const available = rootPackage.dependencies ?? {};
  return Object.fromEntries(
    names.map((name) => {
      const declared = available[name];
      if (typeof declared !== "string" || declared.length === 0) {
        throw new Error(`Missing pinned runtime dependency ${name} in package.json`);
      }
      const installedPath = join(nodeModulesDir, name, "package.json");
      if (!existsSync(installedPath)) {
        throw new Error(`Runtime dependency ${name} is not installed at ${installedPath}`);
      }
      const installed = JSON.parse(readFileSync(installedPath, "utf8"));
      if (
        typeof installed.version !== "string" ||
        !/^\d+\.\d+\.\d+(?:[-+].+)?$/u.test(installed.version)
      ) {
        throw new Error(`Invalid installed runtime version for ${name}`);
      }
      return [name, installed.version];
    }),
  );
}

/** The pinned runtime `package.json` the stage install consumes. */
export function buildStagePackageJson(input) {
  return {
    name: input.name ?? "poracode-server",
    version: input.version,
    private: true,
    engines: input.engines,
    dependencies: input.dependencies,
  };
}

export function writeStagePackageJson(stageDir, input) {
  const path = join(stageDir, "package.json");
  writeFileSync(path, `${JSON.stringify(buildStagePackageJson(input), null, 2)}\n`);
  return path;
}

/**
 * Resolve and freeze the transitive runtime closure as `npm-shrinkwrap.json`.
 * The lock is generated once on the packaging host (`--package-lock-only`,
 * scripts disabled, dev omitted) and renamed, so a target install resolves no
 * live ranges. npm includes optional platform dependencies for every OS/arch
 * in the lock, which is what lets one artifact cover several machine shapes.
 */
export function generateNpmShrinkwrap(stageDir, options = {}) {
  const run = options.run ?? defaultRun;
  const args = [
    "install",
    "--package-lock-only",
    "--omit=dev",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    "--loglevel=error",
  ];
  const invocation = options.npm
    ? { command: options.npm, args, shell: false }
    : npmInvocation(args, options.npmResolution);
  run(invocation.command, invocation.args, stageDir, { shell: invocation.shell });
  const lockPath = join(stageDir, "package-lock.json");
  if (!existsSync(lockPath)) {
    throw new Error(`npm did not write ${lockPath}; cannot freeze the runtime closure`);
  }
  const lock = JSON.parse(readFileSync(lockPath, "utf8"));
  if (lock.lockfileVersion !== 3 || !lock.packages || typeof lock.packages !== "object") {
    throw new Error(`Unexpected package-lock shape (lockfileVersion ${lock.lockfileVersion})`);
  }
  const shrinkwrapPath = join(stageDir, "npm-shrinkwrap.json");
  renameSync(lockPath, shrinkwrapPath);
  return {
    shrinkwrapPath,
    lockfileVersion: lock.lockfileVersion,
    packageCount: Object.keys(lock.packages).length,
  };
}

function defaultRun(command, args, cwd, runOptions = {}) {
  execFileSync(command, args, {
    cwd,
    stdio: "pipe",
    ...(runOptions.shell ? { shell: true } : {}),
  });
}

/** SHA-256 of one file, the integrity unit used across the artifact metadata. */
export function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

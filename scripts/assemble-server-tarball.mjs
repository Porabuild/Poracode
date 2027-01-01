#!/usr/bin/env node
/**
 * Assemble the published standalone-server tarball (docs/STANDALONE_SERVER.md §3.2).
 *
 * One recipe used by qualification and release (plan D3): copies the union of
 * `*.ssh-runtime-manifest.json` files into `lib/`, layout resources, the
 * compatible web client into `renderer/`, the native overlay from
 * `dist/server-native`, the shared install/overlay scripts, the thin prefix
 * installer operators bootstrap from the verified artifact, the shipped
 * systemd unit, the license, and a pinned `package.json` plus a generated
 * `npm-shrinkwrap.json` (frozen transitive closure). It then emits immutable
 * `server-artifact.json` provenance next to the tarball.
 */
import { createHash, randomUUID } from "node:crypto";
import blood from "../build/blood-helpers.cjs";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { readServiceLauncherArtifact } from "../src/shared/serverServiceLauncherArtifact.ts";
import { serviceLauncherManifestSchema } from "../src/shared/contracts/serverServiceLauncher.ts";
import {
  execdResource,
  ptyJobOwnerResource,
  verifyRuntimeResources,
} from "../src/shared/runtimeResourceInventory.ts";
import { readPtyJobOwnerArtifact } from "../src/shared/ptyJobOwnerArtifact.ts";
import { readExecdArtifact } from "../src/shared/execdArtifact.ts";
import {
  generateNpmShrinkwrap,
  pinInstalledVersions,
  readRuntimeClosure,
  sha256File,
  writeStagePackageJson,
} from "./runtime-closure.mjs";
import { writeServerArtifactMetadata } from "./server-artifact-metadata.mjs";
import { resolveTar, tarCommand } from "./server-host-tools.mjs";
import {
  assertWindowsPortableMembers,
  listStagedMembers,
  longestMemberPath,
} from "./server-tarball-members.mjs";
import { readServerNativeOverlay, runtimePlatformKey } from "./server-native-overlay.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * V6 F.1 build-time assertion: the standalone server bundle must never import
 * Electron. Catches static and dynamic imports plus bare `require("electron")`
 * in any staged JavaScript file.
 */
const ELECTRON_IMPORT_PATTERN =
  /(?:from\s+["']electron(?:\/[^"']*)?["']|import\s+["']electron["']|import\s*\(\s*["']electron["']\s*\)|require\s*\(\s*["']electron["']\s*\)|require\s*\(\s*["']electron\/[^"']+["']\s*\))/u;

function assertNoElectronImport(path, bytes) {
  if (!/\.(?:js|cjs|mjs)$/u.test(path)) return;
  if (ELECTRON_IMPORT_PATTERN.test(bytes.toString("utf8"))) {
    throw new Error(
      `Server bundle file ${path} imports electron — the standalone host must stay Electron-free (V6 F.1).`,
    );
  }
}

function parseArgs(argv) {
  let outDir = join(repoRoot, "dist");
  let mainBundleDir = join(repoRoot, "dist", "main");
  let overlaySource = join(repoRoot, "dist", "server-native");
  let webDir = join(repoRoot, "dist", "web");
  const targets = [];
  let apiOnly = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--out-dir") {
      outDir = resolve(argv[++index]);
    } else if (argument === "--main-bundle-dir") {
      mainBundleDir = resolve(argv[++index]);
    } else if (argument === "--overlay-source") {
      overlaySource = resolve(argv[++index]);
    } else if (argument === "--web-dir") {
      webDir = resolve(argv[++index]);
    } else if (argument === "--target") {
      const value = argv[++index];
      if (!value) throw new Error("--target needs a <platform>-<arch> value");
      targets.push(value);
    } else if (argument === "--api-only") {
      apiOnly = true;
    } else {
      throw new Error(`Unknown option: ${argument}`);
    }
  }
  return { outDir, mainBundleDir, overlaySource, webDir, targets, apiOnly };
}

/**
 * Every advertised target must be covered by the staged server-native overlay.
 */
export function assertTargetCoverage(overlayRoot, targets) {
  const overlay = readServerNativeOverlay(overlayRoot);
  const coveredTargets = Array.isArray(overlay?.targets)
    ? overlay.targets
        .map((target) => (typeof target === "string" ? target : target.dir))
        .filter(Boolean)
    : [];
  const missing = [];
  for (const target of targets) {
    if (!coveredTargets.includes(target)) missing.push(target);
  }
  if (missing.length > 0) {
    throw new Error(
      `native overlay does not cover advertised target(s): ${missing.join(", ")}. ` +
        "Run `bun run prepare:server-native --require-target <target>` for every advertised shape.",
    );
  }
  return { targets: coveredTargets };
}

/**
 * Packages the sidecar loads at run time instead of bundling, with the files it
 * needs from each. The package ships no other `node_modules`, so without these
 * the chats that depend on them cannot start.
 */
export const SIDECAR_RUNTIME_PACKAGES = {
  "@anthropic-ai/claude-agent-sdk": ["package.json", "sdk.mjs", "LICENSE.md"],
};

function stageSidecarPackages(stageLib, nodeModulesDir, dependencies) {
  for (const [name, files] of Object.entries(SIDECAR_RUNTIME_PACKAGES)) {
    if (!dependencies.includes(name)) continue;
    const destination = join(stageLib, "node_modules", name);
    mkdirSync(destination, { recursive: true });
    for (const file of files) cpSync(join(nodeModulesDir, name, file), join(destination, file));
  }
}

function copyResourceDir(resourceRoot, stageResources, name, required) {
  const source = join(resourceRoot, name);
  if (!existsSync(source)) {
    if (required) throw new Error(`Required resource directory missing: ${source}`);
    return;
  }
  cpSync(source, join(stageResources, name), { recursive: true });
}

function readServiceLaunchers(resourceRoot, targets) {
  const windows = [...new Set(targets.filter((target) => target.startsWith("win32-")))];
  if (windows.length === 0) return [];
  const source = join(realpathSync.native(resourceRoot), "service-launcher");
  const records = windows.map((target) => readServiceLauncherArtifact(source, target));
  if (new Set(records.map((record) => record.manifest.sourceSha256)).size !== 1)
    throw new Error("Service launcher source identity changed during staging.");
  return records;
}

export function stageServiceLaunchers(resourceRoot, stageResources, targets) {
  const records = readServiceLaunchers(resourceRoot, targets);
  if (records.length === 0) return [];
  const manifest = serviceLauncherManifestSchema.parse({
    ...records[0].manifest,
    targets: Object.fromEntries(records.map((record) => [record.target, record.artifact])),
  });
  const destination = join(stageResources, "service-launcher");
  mkdirSync(destination, { recursive: true });
  const files = ["resources/service-launcher/manifest.json"];
  for (const record of records) {
    const file = join(destination, record.artifact.relativePath);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, record.bytes, { flag: "wx" });
    files.push(`resources/service-launcher/${record.artifact.relativePath}`);
  }
  writeFileSync(join(destination, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, {
    flag: "wx",
  });
  return files;
}

/**
 * The TUI binary manifest is the download trust root: only the manifest
 * (sha256/size per target) travels inside the artifact — never the binaries.
 * Generated by `bun run tui:build` into `resources/tui/manifest.json`.
 */
export function stageTuiManifest(resourceRoot, stageResources) {
  const source = join(resourceRoot, "tui", "manifest.json");
  if (!existsSync(source)) return [];
  const manifest = JSON.parse(readFileSync(source, "utf8"));
  if (manifest?.formatVersion !== 1 || typeof manifest?.assets !== "object")
    throw new Error(`Invalid TUI manifest at ${source}`);
  const destination = join(stageResources, "tui");
  mkdirSync(destination, { recursive: true });
  writeFileSync(join(destination, "manifest.json"), readFileSync(source), { flag: "wx" });
  return ["resources/tui/manifest.json"];
}

function verifyPtyJobOwnerTargets(resourceRoot, targets) {
  const source = join(realpathSync.native(resourceRoot), "pty-job-owner");
  if (!existsSync(source)) {
    if (targets.some((target) => target.startsWith("win32-")))
      throw new Error("Windows artifacts require the prepared pty-job-owner resource.");
    return undefined;
  }
  const inventory = ptyJobOwnerResource(source);
  for (const target of targets.filter((value) => value.startsWith("win32-")))
    readPtyJobOwnerArtifact(source, target);
  return inventory;
}

export function stagePtyJobOwners(resourceRoot, stageResources, targets) {
  const inventory = verifyPtyJobOwnerTargets(resourceRoot, targets);
  if (!inventory) return [];
  for (const file of inventory.files) {
    const destination = join(stageResources, "pty-job-owner", file.path);
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, readFileSync(file.source), { flag: "wx" });
  }
  ptyJobOwnerResource(join(stageResources, "pty-job-owner"));
  return inventory.files.map((file) => `resources/pty-job-owner/${file.path}`);
}

function verifyExecdTargets(resourceRoot, targets) {
  const source = join(realpathSync.native(resourceRoot), "execd");
  const inventory = execdResource(source);
  for (const target of targets) readExecdArtifact(source, target);
  return inventory;
}

export function stageExecdResources(resourceRoot, stageResources, targets) {
  const inventory = verifyExecdTargets(resourceRoot, targets);
  for (const file of inventory.files) {
    const destination = join(stageResources, "execd", file.path);
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, readFileSync(file.source), {
      flag: "wx",
      mode: file.path.endsWith("/execd-v1") ? 0o755 : 0o644,
    });
  }
  execdResource(join(stageResources, "execd"));
  return inventory.files.map((file) => `resources/execd/${file.path}`);
}

/**
 * The tarball contract forbids link entries: every installer (launcher,
 * prefix, upgrade, Docker) refuses them before extraction, so a staged link
 * would produce an artifact that can never install. This also catches stale
 * overlay-source leftovers (e.g. a `build/` tree with node_modules symlinks)
 * before they are packed.
 */
export function assertNoLinkEntries(root) {
  const files = [];
  function visit(directory) {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      const entry = lstatSync(path);
      if (entry.isSymbolicLink()) {
        throw new Error(
          `Refusing to pack a symbolic link into the server tarball: ${relative(root, path)}`,
        );
      }
      if (entry.isDirectory()) visit(path);
      else files.push(path);
    }
  }
  visit(root);
  return files.sort();
}

/** Copy only the native-overlay layout the installers consume. */
export function copyNativeOverlay(overlaySource, destination) {
  const manifest = join(overlaySource, "overlay.json");
  if (existsSync(manifest)) {
    mkdirSync(destination, { recursive: true });
    cpSync(manifest, join(destination, "overlay.json"));
  }
}

/** Content identity of the bundled web client, recorded in the metadata. */
export function webClientIdentity(rendererDir) {
  if (!lstatSync(rendererDir).isDirectory()) throw new Error("Invalid web client directory");
  const files = assertNoLinkEntries(rendererDir);
  // Blood's build.py puts both modules next to the hashed app entry. An
  // unrelated build left in assets/ cannot satisfy this generation.
  const index = readFileSync(join(rendererDir, "index.html"), "utf8");
  const bundle = /src=["']\.\/assets\/([0-9a-f]{20})\/app\.js["']/u.exec(index)?.[1];
  const modules = new Set();
  if (bundle) {
    for (const name of ["surface.wasm", "kodaqr.wasm"]) {
      const file = join(rendererDir, "assets", bundle, name);
      if (!files.includes(file)) throw new Error(`Missing Blood web asset: ${file}`);
      modules.add(file);
    }
  }
  const hash = createHash("sha256");
  let bytes = 0;
  for (const path of files) {
    const contents = readFileSync(path);
    if (
      modules.has(path) &&
      !contents.subarray(0, 8).equals(Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]))
    ) {
      throw new Error(`Invalid Blood web asset: ${path}`);
    }
    bytes += contents.length;
    hash.update(relative(rendererDir, path).split(sep).join("/"));
    hash.update("\0");
    hash.update(contents);
    hash.update("\0");
  }
  const serviceWorkerPath = join(rendererDir, "service-worker.js");
  const serviceWorker = existsSync(serviceWorkerPath)
    ? readFileSync(serviceWorkerPath, "utf8")
    : "";
  const buildVersion = /const BUILD_VERSION = "([^"]+)"/u.exec(serviceWorker)?.[1];
  return {
    present: true,
    files: files.length,
    bytes,
    sha256: hash.digest("hex"),
    ...(buildVersion ? { buildVersion } : {}),
  };
}

function copyWebClient(stage, webDir, apiOnly) {
  const indexPath = join(webDir, "index.html");
  if (!existsSync(indexPath)) {
    if (apiOnly) return { present: false };
    throw new Error(
      `Compatible web client build is missing at ${indexPath}. Run \`bun run build:web\` ` +
        "before assembling, or pass --api-only to build an explicit API-only artifact.",
    );
  }
  const rendererDir = join(stage, "renderer");
  cpSync(webDir, rendererDir, { recursive: true });
  return webClientIdentity(rendererDir);
}

function sourceRevision() {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
  } catch {
    return undefined;
  }
}

export function assembleServerTarball(options = {}) {
  const mainBundleDir = options.mainBundleDir ?? join(repoRoot, "dist", "main");
  const outDir = options.outDir ?? join(repoRoot, "dist");
  const overlaySource = options.overlaySource ?? join(repoRoot, "dist", "server-native");
  const webDir = options.webDir ?? join(repoRoot, "dist", "web");
  // Resource trees are generated + gitignored in a real checkout, so tests
  // inject a fixture root; production still reads the repository `resources/`.
  const resourceRoot = options.resourceRoot ?? join(repoRoot, "resources");
  const apiOnly = options.apiOnly === true;
  const targets =
    options.targets && options.targets.length > 0
      ? [...options.targets]
      : [`${runtimePlatformKey()}-${process.arch}`];
  if (!existsSync(overlaySource)) {
    throw new Error(
      `native-overlay missing at ${overlaySource}. Run \`bun run prepare:server-native\` before assembling the tarball.`,
    );
  }
  const coverage = assertTargetCoverage(overlaySource, targets);
  const closure = readRuntimeClosure(mainBundleDir);
  const includePtyOwner = closure.resources.some((resource) => resource.kind === "pty-job-owner");
  const includeExecd = closure.resources.some((resource) => resource.kind === "execd");
  if (targets.some((target) => target.startsWith("win32-")) && !includePtyOwner)
    throw new Error("Windows artifacts require a runtime built with the prepared PTY job owner.");
  if (targets.some((target) => target.startsWith("win32-")) && !includeExecd)
    throw new Error("Windows artifacts require a runtime built with the prepared execd resource.");
  readServiceLaunchers(resourceRoot, targets);
  if (includePtyOwner) verifyPtyJobOwnerTargets(resourceRoot, targets);
  if (includeExecd) verifyExecdTargets(resourceRoot, targets);
  verifyRuntimeResources(closure.resources, {
    agentPlugins: { path: join(resourceRoot, "agent-plugins"), layout: "staged" },
    bundledPlugins: join(resourceRoot, "plugins"),
    ptyJobOwner: join(resourceRoot, "pty-job-owner"),
    execd: join(resourceRoot, "execd"),
  });
  const rootPackage = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
  const stage = join(outDir, "poracode-server-stage");
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(join(stage, "lib"), { recursive: true });
  mkdirSync(join(stage, "resources"), { recursive: true });

  for (const file of closure.files) {
    const source = join(mainBundleDir, file.path);
    const bytes = readFileSync(source);
    assertNoElectronImport(file.path, bytes);
    const sha = createHash("sha256").update(bytes).digest("hex");
    if (file.sha256 && sha !== file.sha256) {
      throw new Error(`Hash mismatch for ${file.path}`);
    }
    const destination = join(stage, "lib", file.path);
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, bytes);
  }
  for (const name of closure.manifestFiles) {
    cpSync(join(mainBundleDir, name), join(stage, "lib", name));
  }
  stageSidecarPackages(join(stage, "lib"), join(repoRoot, "node_modules"), closure.dependencies);

  copyResourceDir(resourceRoot, join(stage, "resources"), "wsl-helpers", true);
  copyResourceDir(resourceRoot, join(stage, "resources"), "skills", false);
  copyResourceDir(resourceRoot, join(stage, "resources"), "plugins", false);
  copyResourceDir(resourceRoot, join(stage, "resources"), "agent-plugins", true);
  copyResourceDir(resourceRoot, join(stage, "resources"), "computer-use-helper", true);
  // Host helpers the standalone server launches after extraction. Copies stay
  // optional here so fixture assemblies keep working; the released artifact is
  // gated by verify-server-tarball-contents.mjs, which requires all helper trees.
  // Hook and usage scanner are included in the recursive wsl-helpers copy.
  copyResourceDir(resourceRoot, join(stage, "resources"), "credstore", false);
  copyResourceDir(resourceRoot, join(stage, "resources"), "hostdb-writer", false);
  copyResourceDir(resourceRoot, join(stage, "resources"), "hostd", false);
  copyResourceDir(resourceRoot, join(stage, "resources"), "cli", false);
  copyResourceDir(resourceRoot, join(stage, "resources"), "relay", false);
  copyResourceDir(resourceRoot, join(stage, "resources"), "chrome-native-host", false);
  const bloodArches = [...new Set(targets.map((target) => target.split("-")[1]))].filter((arch) =>
    blood.includeBlood(process.env, process.platform, arch),
  );
  if (bloodArches.length) {
    // Keep host defaults available for a failed probe or startup. The
    // standalone packager relocates the public CLI separately.
    for (const dir of ["hostd", "hostdb-writer", "computer-use-helper", "cli"]) {
      if (!existsSync(join(stage, "resources", dir, "manifest.json")))
        throw new Error("Missing server fallback manifest for " + dir);
    }
    copyResourceDir(resourceRoot, join(stage, "resources"), "blood-helpers", true);
    const binaries = blood.verifyBlood(
      join(stage, "resources/blood-helpers"),
      process.platform,
      bloodArches,
      { requireHelpers: true },
    );
    if (process.platform !== "win32") for (const binary of binaries) chmodSync(binary, 0o755);
  }
  const tuiFiles = stageTuiManifest(resourceRoot, join(stage, "resources"));
  const serviceLauncherFiles = stageServiceLaunchers(
    resourceRoot,
    join(stage, "resources"),
    targets,
  );
  const ptyOwnerFiles = includePtyOwner
    ? stagePtyJobOwners(resourceRoot, join(stage, "resources"), targets)
    : [];
  const execdFiles = includeExecd
    ? stageExecdResources(resourceRoot, join(stage, "resources"), targets)
    : [];
  verifyRuntimeResources(closure.resources, {
    agentPlugins: { path: join(stage, "resources/agent-plugins"), layout: "staged" },
    bundledPlugins: join(stage, "resources/plugins"),
    ptyJobOwner: join(stage, "resources/pty-job-owner"),
    execd: join(stage, "resources/execd"),
  });

  copyNativeOverlay(overlaySource, join(stage, "native-overlay"));
  mkdirSync(join(stage, "scripts"), { recursive: true });
  cpSync(
    join(repoRoot, "scripts", "server-native-overlay.mjs"),
    join(stage, "scripts", "server-native-overlay.mjs"),
  );
  cpSync(
    join(repoRoot, "scripts", "server-release-install.mjs"),
    join(stage, "scripts", "server-release-install.mjs"),
  );
  cpSync(
    join(repoRoot, "scripts", "server-host-tools.mjs"),
    join(stage, "scripts", "server-host-tools.mjs"),
  );
  // The target-host recipe must run from the verified artifact alone: ship the
  // thin prefix installer (its imports above are its full module closure)
  // and the systemd unit at their documented artifact paths.
  cpSync(
    join(repoRoot, "scripts", "install-server-prefix.mjs"),
    join(stage, "scripts", "install-server-prefix.mjs"),
  );
  mkdirSync(join(stage, "packaging", "systemd"), { recursive: true });
  cpSync(
    join(repoRoot, "packaging", "systemd", "poracode-server.service"),
    join(stage, "packaging", "systemd", "poracode-server.service"),
  );
  cpSync(join(repoRoot, "packaging", "Dockerfile"), join(stage, "Dockerfile"));
  cpSync(join(repoRoot, "LICENSE"), join(stage, "LICENSE"));
  mkdirSync(join(stage, "THIRD_PARTY_NOTICES"), { recursive: true });
  cpSync(
    join(repoRoot, "resources/third-party/@kitlangton-hex-MIT.txt"),
    join(stage, "THIRD_PARTY_NOTICES/@kitlangton-hex-MIT.txt"),
  );

  const webClient = copyWebClient(stage, webDir, apiOnly);

  const dependencies = pinInstalledVersions(closure.dependencies, {
    rootPackage,
    nodeModulesDir: join(repoRoot, "node_modules"),
  });
  writeStagePackageJson(stage, {
    version: rootPackage.version,
    engines: rootPackage.engines,
    dependencies,
  });

  if (options.shrinkwrap !== false) {
    generateNpmShrinkwrap(stage, options.npmRun ? { run: options.npmRun } : {});
  }

  assertNoLinkEntries(stage);
  const stagedMembers = listStagedMembers(stage);
  assertWindowsPortableMembers(stage, stagedMembers);
  mkdirSync(outDir, { recursive: true });
  const tarballName = `poracode-server-${rootPackage.version}-${process.platform}-${process.arch}.tar.gz`;
  const tarballPath = join(outDir, tarballName);
  const temporaryTarball = join(outDir, `.${tarballName}.${randomUUID()}.tmp`);
  let tarballBytes;
  let sha256;
  try {
    execFileSync(...tarCommand(resolveTar(), ["-czf", temporaryTarball, "-C", stage, "."]), {
      stdio: "pipe",
    });
    tarballBytes = readFileSync(temporaryTarball);
    sha256 = createHash("sha256").update(tarballBytes).digest("hex");
    renameSync(temporaryTarball, tarballPath);
  } finally {
    rmSync(temporaryTarball, { force: true });
  }
  writeFileSync(join(outDir, `${tarballName}.sha256`), `${sha256}  ${tarballName}\n`);

  const trackedFiles = [
    ...serviceLauncherFiles,
    ...ptyOwnerFiles,
    ...execdFiles,
    ...tuiFiles,
    "package.json",
    "npm-shrinkwrap.json",
    "lib/server.cjs",
    "THIRD_PARTY_NOTICES/@kitlangton-hex-MIT.txt",
    "renderer/index.html",
    "native-overlay/overlay.json",
    "scripts/install-server-prefix.mjs",
    "scripts/server-release-install.mjs",
    "scripts/server-host-tools.mjs",
    "scripts/server-native-overlay.mjs",
    "packaging/systemd/poracode-server.service",
  ].filter((path) => existsSync(join(stage, path)));
  const revision = options.sourceRevision ?? sourceRevision();
  const metadataPath = writeServerArtifactMetadata(outDir, {
    version: rootPackage.version,
    ...(revision ? { sourceRevision: revision } : {}),
    builtAt: new Date().toISOString(),
    platform: runtimePlatformKey(),
    arch: process.arch,
    targets,
    // Additive metadata (no format bump): the deepest member, so a Windows
    // install can preflight `prefix + longestMemberPath` against MAX_PATH.
    longestMemberPath: longestMemberPath(stagedMembers),
    node: {
      minimum: rootPackage.engines?.node ?? null,
      packaging: process.versions.node,
    },
    runtime: {
      dependencies,
      overlayTargets: { serverNative: coverage.targets },
    },
    webClient,
    tarball: { name: tarballName, sha256, bytes: tarballBytes.length },
    files: Object.fromEntries(trackedFiles.map((path) => [path, sha256File(join(stage, path))])),
  });
  return { tarballPath, sha256, stageDir: stage, metadataPath, webClient };
}

const invokedDirectly =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  try {
    const options = parseArgs(process.argv.slice(2));
    const result = assembleServerTarball(options);
    process.stdout.write(`${result.tarballPath}\n${result.sha256}\n${result.metadataPath}\n`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

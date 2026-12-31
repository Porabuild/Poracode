#!/usr/bin/env node
// Optional side-by-side Blood frontend binary preparer.
// Stages a verified binary into resources/blood-frontend/<target>/ with a
// digest-pinned manifest.json. Exits 0 cleanly without creating the directory
// when no binary source is supplied and --require is not set.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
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
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import bloodFrontend from "../build/blood-frontend.cjs";
import { gitSha, isMain } from "./lib/native-helper-prepare.mjs";
import { verifyMacCodeSignature } from "./sign-mac-execd.mjs";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const defaultOutDir = join(repoRoot, "resources", "blood-frontend");
const { ASSETS_DIRNAME, SEMVER_RE } = bloodFrontend;
const RUNTIME_ASSET_FILES = [
  "artwork.json",
  "provider-commands.json",
  "file-marks.pack",
  "usage-catalog.json",
  "contract.json",
  "changelog.json",
  "notification.mp3",
  "LUCIDE-LICENSE.txt",
  "MATERIAL-ICON-THEME-LICENSE.txt",
];
const RUNTIME_ASSET_DIRS = ["locales", "fonts", "notices", "speech"];

export function parseArgs(argv) {
  const options = {
    bin: null,
    out: null,
    target: null,
    check: null,
    checkRequested: false,
    clean: false,
    require: false,
    verifyMacSignature: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--require") {
      options.require = true;
    } else if (arg === "--clean") {
      options.clean = true;
    } else if (arg === "--verify-mac-signature") {
      options.verifyMacSignature = true;
    } else if (arg === "--check") {
      options.checkRequested = true;
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        options.check = next;
        i += 1;
      }
    } else if (arg.startsWith("--check=")) {
      options.checkRequested = true;
      options.check = arg.slice("--check=".length);
    } else if (arg === "--bin" || arg === "--out" || arg === "--target") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error(`${arg} requires a value`);
      }
      options[arg.slice(2)] = next;
      i += 1;
    } else if (arg.startsWith("--bin=")) {
      options.bin = arg.slice("--bin=".length);
    } else if (arg.startsWith("--out=")) {
      options.out = arg.slice("--out=".length);
    } else if (arg.startsWith("--target=")) {
      options.target = arg.slice("--target=".length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

export function resolveSourcePath(options, env = process.env) {
  const raw =
    options.bin?.trim() ||
    env.PORACODE_BLOOD_FRONTEND_BIN?.trim() ||
    env.PORACODE_BLOOD_FRONTEND_SOURCE?.trim() ||
    "";
  return raw ? resolve(raw) : null;
}

export function defaultTargetForHost(platform = process.platform, arch = process.arch) {
  const candidate = `${platform}-${arch}`;
  if (!bloodFrontend.VALID_TARGETS.includes(candidate)) {
    throw new Error(`Unsupported host target for Blood frontend: ${candidate}`);
  }
  return candidate;
}

export function validateFrontendHello(hello, expectedPlatform, expectedArch) {
  assert(
    hello && typeof hello === "object" && !Array.isArray(hello),
    "Blood frontend --hello must return a JSON object",
  );
  assert.equal(
    hello.frontend,
    bloodFrontend.FRONTEND_NAME,
    `Unexpected Blood frontend identity: ${hello.frontend}`,
  );
  assert(
    typeof hello.frontendVersion === "string" && SEMVER_RE.test(hello.frontendVersion),
    `Invalid Blood frontend version: ${hello.frontendVersion}`,
  );
  assert.equal(
    hello.protocolVersion,
    bloodFrontend.PROTOCOL_VERSION,
    `Unsupported Blood frontend protocolVersion: ${hello.protocolVersion}`,
  );
  assert.equal(
    hello.platform,
    expectedPlatform,
    `Blood frontend platform mismatch: expected ${expectedPlatform}, got ${hello.platform}`,
  );
  const archCompatible =
    hello.arch === expectedArch ||
    (expectedPlatform === "darwin" &&
      ((expectedArch === "universal" && (hello.arch === "arm64" || hello.arch === "x64")) ||
        hello.arch === "universal"));
  assert(
    archCompatible,
    `Blood frontend arch mismatch: expected ${expectedArch}, got ${hello.arch}`,
  );
  return {
    frontend: hello.frontend,
    frontendVersion: hello.frontendVersion,
    protocolVersion: hello.protocolVersion,
    platform: hello.platform,
    arch: hello.arch,
  };
}

export function probeFrontendHello(binaryPath, target, { run = execFileSync } = {}) {
  const { platform, arch } = bloodFrontend.parseTarget(target);
  let stdout;
  try {
    stdout = run(binaryPath, ["--hello"], {
      encoding: "utf8",
      timeout: 5000,
      maxBuffer: 64 * 1024,
      windowsHide: true,
    });
  } catch (error) {
    throw new Error(
      `Blood frontend --hello failed for ${binaryPath}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch (error) {
    throw new Error(
      `Blood frontend --hello returned invalid JSON for ${binaryPath}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  return validateFrontendHello(parsed, platform, arch);
}

function altBinaryFilename(target) {
  return target.startsWith("win32-") ? "Poracode.exe" : "Poracode";
}

function isExcludedAssetBinary(name) {
  const lower = name.toLowerCase();
  return (
    lower === "poracode" ||
    lower === "poracode.exe" ||
    lower.startsWith("poracode-hostd") ||
    lower.startsWith("poracode-execd") ||
    lower.startsWith("poracode-blood-frontend") ||
    lower.startsWith("sidecar")
  );
}

function resolveBinaryFromSource(sourcePath, target) {
  const sourceStat = lstatSync(sourcePath, { throwIfNoEntry: false });
  if (!sourceStat) {
    throw new Error(`Blood frontend source not found: ${sourcePath}`);
  }
  assert(!sourceStat.isSymbolicLink(), `Blood frontend source cannot be a symlink: ${sourcePath}`);
  const filename = bloodFrontend.binaryFilename(target);
  const altFilename = altBinaryFilename(target);
  if (sourceStat.isFile()) return sourcePath;
  if (sourceStat.isDirectory()) {
    const targetDir = join(sourcePath, target);
    assert(
      !lstatSync(targetDir, { throwIfNoEntry: false })?.isSymbolicLink(),
      `Blood frontend target cannot be a symlink: ${targetDir}`,
    );
    for (const candidate of [
      join(sourcePath, target, filename),
      join(sourcePath, filename),
      join(sourcePath, target, altFilename),
      join(sourcePath, altFilename),
    ]) {
      if (existsSync(candidate)) return candidate;
    }
    throw new Error(`Blood frontend binary for ${target} not found in directory: ${sourcePath}`);
  }
  throw new Error(`Blood frontend source must be a regular file or directory: ${sourcePath}`);
}

function resolveAssetsSourceDir(sourcePath, binarySource) {
  const candidates = [dirname(binarySource)];
  const sourceStat = lstatSync(sourcePath, { throwIfNoEntry: false });
  const nestedAssetsPath =
    sourceStat && !sourceStat.isSymbolicLink() && sourceStat.isDirectory()
      ? join(sourcePath, ASSETS_DIRNAME)
      : null;
  if (nestedAssetsPath) {
    if (!candidates.includes(sourcePath)) candidates.push(sourcePath);
    candidates.push(nestedAssetsPath);
  }
  for (const dir of candidates) {
    const dirStat = lstatSync(dir, { throwIfNoEntry: false });
    if (!dirStat) continue;
    if (nestedAssetsPath && dir === nestedAssetsPath && dirStat.isSymbolicLink()) {
      throw new Error(`Blood frontend assets directory cannot be a symlink: ${dir}`);
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
    const contractPath = join(dir, "contract.json");
    const contractStat = lstatSync(contractPath, { throwIfNoEntry: false });
    if (!contractStat) continue;
    assert(
      !contractStat.isSymbolicLink() && contractStat.isFile(),
      `Blood frontend asset must be a regular file: ${contractPath}`,
    );
    return dir;
  }
  return null;
}

function copyAssetDirectoryRecursive(srcDir, destDir) {
  const srcStat = lstatSync(srcDir);
  assert(
    !srcStat.isSymbolicLink() && srcStat.isDirectory(),
    `Blood frontend asset directory must be a regular directory: ${srcDir}`,
  );
  mkdirSync(destDir, { recursive: true });
  for (const entry of readdirSync(srcDir)) {
    const srcPath = join(srcDir, entry);
    const entryStat = lstatSync(srcPath);
    assert(!entryStat.isSymbolicLink(), `Blood frontend asset cannot be a symlink: ${srcPath}`);
    if (entryStat.isDirectory()) {
      copyAssetDirectoryRecursive(srcPath, join(destDir, entry));
      continue;
    }
    assert(entryStat.isFile(), `Blood frontend asset must be a regular file: ${srcPath}`);
    if (isExcludedAssetBinary(entry)) continue;
    copyFileSync(srcPath, join(destDir, entry));
  }
}

export function stageRuntimeAssets(assetsSourceDir, assetsDestDir) {
  mkdirSync(assetsDestDir, { recursive: true });
  for (const filename of RUNTIME_ASSET_FILES) {
    const srcPath = join(assetsSourceDir, filename);
    const stat = lstatSync(srcPath, { throwIfNoEntry: false });
    if (!stat) continue;
    assert(
      !stat.isSymbolicLink() && stat.isFile(),
      `Blood frontend asset must be a regular file: ${srcPath}`,
    );
    copyFileSync(srcPath, join(assetsDestDir, filename));
  }
  for (const dirnameEntry of RUNTIME_ASSET_DIRS) {
    const srcPath = join(assetsSourceDir, dirnameEntry);
    const stat = lstatSync(srcPath, { throwIfNoEntry: false });
    if (!stat) continue;
    copyAssetDirectoryRecursive(srcPath, join(assetsDestDir, dirnameEntry));
  }
}

export function publishBloodFrontend(outDir, stage) {
  const dest = resolve(outDir);
  const parent = dirname(dest);
  mkdirSync(parent, { recursive: true });
  const scratch = mkdtempSync(join(parent, ".blood-frontend-stage-"));
  const old = join(scratch, "previous");
  const next = join(scratch, "next");
  try {
    mkdirSync(next);
    stage(next);
    if (existsSync(dest)) {
      assert(
        lstatSync(dest).isDirectory(),
        `Refusing to replace linked Blood frontend dir: ${dest}`,
      );
      renameSync(dest, old);
    }
    try {
      renameSync(next, dest);
    } catch (error) {
      if (existsSync(old)) renameSync(old, dest);
      throw error;
    }
  } finally {
    if (!existsSync(old) || existsSync(dest)) {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
}

export function verifyMacBloodFrontendSignatures(
  root,
  arches,
  team,
  verifySignature = verifyMacCodeSignature,
) {
  if (!team) throw new Error("Missing Apple team for Blood frontend release verification");
  const binaries = bloodFrontend.verifyBloodFrontend(resolve(root), "darwin", arches);
  for (const path of binaries) {
    verifySignature(path, team);
  }
  return binaries;
}

export function verifyUniversalMachoSlices(binaryPath, run = execFileSync) {
  let stdout;
  try {
    stdout = run("lipo", ["-archs", binaryPath], {
      encoding: "utf8",
      timeout: 5000,
      maxBuffer: 64 * 1024,
    });
  } catch (error) {
    throw new Error(
      `Blood frontend darwin-universal lipo check failed for ${binaryPath}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const arches = new Set(String(stdout).trim().split(/\s+/u).filter(Boolean));
  assert(
    arches.has("arm64") && arches.has("x86_64"),
    `Blood frontend darwin-universal binary must include both arm64 and x86_64 slices: ${[...arches].join(" ") || "(none)"}`,
  );
  return [...arches];
}

export function stageBloodFrontend({
  sourcePath,
  outDir = defaultOutDir,
  target = defaultTargetForHost(),
  run = execFileSync,
  sha = gitSha(repoRoot),
  now = () => new Date().toISOString(),
  macSignatureTeam = null,
  verifySignature = verifyMacCodeSignature,
  verifyUniversalSlices = null,
}) {
  const { platform, arch } = bloodFrontend.parseTarget(target);
  const binarySource = resolveBinaryFromSource(sourcePath, target);
  const sourceStat = lstatSync(binarySource);
  assert(
    !sourceStat.isSymbolicLink() && sourceStat.isFile(),
    `Expected a regular Blood frontend binary: ${binarySource}`,
  );

  const filename = bloodFrontend.binaryFilename(target);
  const relativePath = `${target}/${filename}`;
  let manifest;

  publishBloodFrontend(outDir, (nextDir) => {
    const targetDir = join(nextDir, target);
    mkdirSync(targetDir, { recursive: true });
    const stagedBin = join(targetDir, filename);
    copyFileSync(binarySource, stagedBin);
    if (platform !== "win32") chmodSync(stagedBin, 0o755);

    const assetsSourceDir = resolveAssetsSourceDir(sourcePath, binarySource);
    if (assetsSourceDir) {
      stageRuntimeAssets(assetsSourceDir, join(nextDir, ASSETS_DIRNAME));
    }

    if (
      target === "darwin-universal" &&
      (verifyUniversalSlices || (process.platform === "darwin" && run === execFileSync))
    ) {
      const checkUniversal =
        verifyUniversalSlices ?? ((bin) => verifyUniversalMachoSlices(bin, run));
      checkUniversal(stagedBin);
    }

    if (platform === "darwin" && macSignatureTeam) {
      verifySignature(stagedBin, macSignatureTeam);
    }

    const hello = probeFrontendHello(stagedBin, target, { run });
    const digest = bloodFrontend.fingerprint(stagedBin);
    manifest = {
      formatVersion: bloodFrontend.MANIFEST_FORMAT_VERSION,
      frontend: hello.frontend,
      frontendVersion: hello.frontendVersion,
      protocolVersion: hello.protocolVersion,
      targets: [target],
      artifacts: {
        [target]: {
          relativePath,
          bytes: digest.bytes,
          sha256: digest.sha256,
        },
      },
      builtAt: now(),
      ...(sha ? { gitSha: sha } : {}),
    };
    writeFileSync(join(nextDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    bloodFrontend.verifyBloodFrontend(nextDir, platform, [arch]);
  });

  return manifest;
}

export function checkBloodFrontend(dir = defaultOutDir, target = null) {
  const resolved = resolve(dir);
  if (target) {
    const { platform, arch } = bloodFrontend.parseTarget(target);
    return bloodFrontend.verifyBloodFrontend(resolved, platform, [arch]);
  }
  const manifestPath = join(resolved, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  assert(
    Array.isArray(manifest?.targets) && manifest.targets.length > 0,
    `Blood frontend manifest has no targets: ${manifestPath}`,
  );
  const parsed = manifest.targets.map((entry) => bloodFrontend.parseTarget(entry));
  const platforms = new Set(parsed.map((item) => item.platform));
  assert.equal(
    platforms.size,
    1,
    `Mixed platforms in Blood frontend manifest require --target: ${[...platforms].join(", ")}`,
  );
  const [platform] = platforms;
  const arches = parsed.map((item) => item.arch);
  return bloodFrontend.verifyBloodFrontend(resolved, platform, arches);
}

export function main(argv = process.argv.slice(2), env = process.env) {
  const options = parseArgs(argv);
  if (options.checkRequested) {
    const checkDir = resolve(options.check ?? options.out ?? defaultOutDir);
    let verified;
    if (options.verifyMacSignature) {
      const arches = options.target
        ? [bloodFrontend.parseTarget(options.target).arch]
        : ["arm64", "x64"];
      verified = verifyMacBloodFrontendSignatures(checkDir, arches, env.APPLE_TEAM_ID?.trim());
    } else {
      verified = checkBloodFrontend(checkDir, options.target);
    }
    console.log(`[prepare-blood-frontend] verified ${verified.length} binary(ies) in ${checkDir}`);
    return { status: "checked", binaries: verified };
  }

  const sourcePath = resolveSourcePath(options, env);
  const outDir = resolve(options.out ?? defaultOutDir);
  if (!sourcePath) {
    if (options.require) {
      throw new Error(
        "Blood frontend binary source is required (--bin <path> or PORACODE_BLOOD_FRONTEND_BIN / PORACODE_BLOOD_FRONTEND_SOURCE).",
      );
    }
    if (options.clean) {
      const existing = lstatSync(outDir, { throwIfNoEntry: false });
      if (existing) {
        assert(
          !existing.isSymbolicLink() && existing.isDirectory(),
          `Refusing to remove linked Blood frontend dir: ${outDir}`,
        );
        rmSync(outDir, { recursive: true, force: true });
        console.log(`[prepare-blood-frontend] cleaned ${outDir}`);
      }
    } else {
      console.log("[prepare-blood-frontend] no Blood frontend source configured; skipping");
    }
    return { status: "skipped" };
  }

  const target = options.target ?? defaultTargetForHost();
  const team = env.APPLE_TEAM_ID?.trim() || null;
  if (options.verifyMacSignature && !team) {
    throw new Error("Missing Apple team for Blood frontend release verification");
  }
  const manifest = stageBloodFrontend({
    sourcePath,
    outDir,
    target,
    macSignatureTeam: team,
  });
  console.log(
    `[prepare-blood-frontend] staged ${manifest.frontend} ${manifest.frontendVersion} (${target}) -> ${outDir}`,
  );
  return { status: "staged", manifest };
}

if (isMain(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

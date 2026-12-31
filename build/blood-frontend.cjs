// Shared by the Blood frontend preparer, signing config and electron-builder afterPack.
// Enumerate fixed target paths, never trust or execute unvalidated manifest paths.
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { lstatSync, readFileSync, readdirSync, rmSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

const FRONTEND_NAME = "poracode-blood-frontend";
const ASSETS_DIRNAME = "assets";
const MANIFEST_FORMAT_VERSION = 1;
const PROTOCOL_VERSION = 1;
const MAX_BINARY_BYTES = 256 * 1024 * 1024;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u;
const SHA256_RE = /^[a-f0-9]{64}$/u;

const VALID_TARGETS = [
  "darwin-arm64",
  "darwin-x64",
  "darwin-universal",
  "linux-x64",
  "linux-arm64",
  "win32-x64",
];
const VALID_TARGET_SET = new Set(VALID_TARGETS);

function normalizePlatform(platform) {
  if (platform === "mas" || platform === "mac") return "darwin";
  if (platform === "win") return "win32";
  return platform;
}

function binaryFilename(target) {
  assert(VALID_TARGET_SET.has(target), `Unsupported Blood frontend target: ${target}`);
  return target.startsWith("win32-") ? `${FRONTEND_NAME}.exe` : FRONTEND_NAME;
}

function parseTarget(target) {
  assert(VALID_TARGET_SET.has(target), `Unsupported Blood frontend target: ${target}`);
  const sep = target.indexOf("-");
  return {
    platform: target.slice(0, sep),
    arch: target.slice(sep + 1),
  };
}

function allowedTargetsFor(platform, arches) {
  const normalized = normalizePlatform(platform);
  assert(
    ["darwin", "linux", "win32"].includes(normalized),
    `Unsupported Blood frontend platform: ${platform}`,
  );
  assert(
    Array.isArray(arches) &&
      arches.length > 0 &&
      arches.every((arch) => ["x64", "arm64", "universal"].includes(arch)),
    `Unsupported Blood frontend arches for ${normalized}: ${JSON.stringify(arches)}`,
  );
  if (normalized === "win32") {
    assert(
      arches.every((arch) => arch === "x64"),
      `Unsupported Windows Blood frontend arches: ${JSON.stringify(arches)}`,
    );
    return new Set(["win32-x64"]);
  }
  if (normalized === "linux") {
    const allowed = new Set();
    for (const arch of arches) {
      assert(arch === "x64" || arch === "arm64", `Unsupported Linux Blood frontend arch: ${arch}`);
      allowed.add(`linux-${arch}`);
    }
    return allowed;
  }
  // darwin allows thin per-arch slices and/or darwin-universal.
  const allowed = new Set(["darwin-universal"]);
  for (const arch of arches) {
    if (arch === "universal") {
      allowed.add("darwin-arm64");
      allowed.add("darwin-x64");
    } else {
      allowed.add(`darwin-${arch}`);
    }
  }
  return allowed;
}

function fingerprint(path) {
  const stat = lstatSync(path);
  assert(
    !stat.isSymbolicLink() && stat.isFile() && stat.size > 0 && stat.size <= MAX_BINARY_BYTES,
    `Invalid Blood frontend binary: ${path}`,
  );
  return {
    bytes: stat.size,
    sha256: createHash("sha256").update(readFileSync(path)).digest("hex"),
  };
}

function readManifestObject(root) {
  const rootStat = lstatSync(root);
  assert(
    !rootStat.isSymbolicLink() && rootStat.isDirectory(),
    `Invalid Blood frontend resource directory: ${root}`,
  );
  const manifestPath = join(root, "manifest.json");
  const manifestStat = lstatSync(manifestPath);
  assert(
    !manifestStat.isSymbolicLink() && manifestStat.isFile(),
    `Missing Blood frontend manifest: ${manifestPath}`,
  );
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  assert(
    manifest && typeof manifest === "object" && !Array.isArray(manifest),
    "Invalid Blood frontend manifest object",
  );
  return { manifestPath, manifest };
}

function assertSafeRelativePath(relativePath, target, filename) {
  const expected = `${target}/${filename}`;
  assert.equal(typeof relativePath, "string", `Missing relativePath for ${target}`);
  assert(
    !relativePath.includes("..") && !relativePath.startsWith("/") && !relativePath.includes("\\"),
    `Unsafe Blood frontend relativePath for ${target}: ${relativePath}`,
  );
  assert.equal(
    relativePath,
    expected,
    `Unexpected Blood frontend relativePath for ${target}: ${relativePath}`,
  );
}

function satisfiesArches(normalizedPlatform, manifestTargets, arches) {
  const uniqueTargets = new Set(manifestTargets);
  return arches.every((arch) =>
    normalizedPlatform === "darwin"
      ? arch === "universal"
        ? uniqueTargets.has("darwin-universal") ||
          (uniqueTargets.has("darwin-arm64") && uniqueTargets.has("darwin-x64"))
        : uniqueTargets.has(`darwin-${arch}`) || uniqueTargets.has("darwin-universal")
      : normalizedPlatform === "win32"
        ? arch === "x64" && uniqueTargets.has("win32-x64")
        : uniqueTargets.has(`${normalizedPlatform}-${arch}`),
  );
}

/**
 * Validate that the staged directory and manifest are real, well-formed files
 * (never symlinks or corrupt JSON) and return whether the manifest provides a
 * compatible target for `(platform, archName)`.
 */
function hasTargetFor(root, platform, archName) {
  const normalized = normalizePlatform(platform);
  const { manifest } = readManifestObject(root);
  assert(
    Array.isArray(manifest.targets) && manifest.targets.length > 0,
    "Blood frontend manifest must declare at least one target",
  );
  for (const target of manifest.targets) {
    assert(VALID_TARGET_SET.has(target), `Invalid Blood frontend target in manifest: ${target}`);
  }
  const arches = archName === "universal" ? ["arm64", "x64"] : [archName];
  return satisfiesArches(normalized, manifest.targets, arches);
}

/**
 * Remove foreign-target Blood frontend directories before signing/packaging
 * and align manifest.json with the kept target(s). Unknown extra files or
 * symlinks are left untouched so verifyBloodFrontend rejects them loudly.
 */
function pruneForeignBloodFrontend(root, platform, archName) {
  const normalized = normalizePlatform(platform);
  const { manifestPath, manifest } = readManifestObject(root);
  const manifestTargets = Array.isArray(manifest.targets) ? manifest.targets : [];

  const keep = new Set();
  if (normalized === "darwin") {
    if (archName === "universal") {
      for (const candidate of ["darwin-universal", "darwin-arm64", "darwin-x64"]) {
        if (manifestTargets.includes(candidate)) keep.add(candidate);
      }
    } else if (archName === "arm64" || archName === "x64") {
      const exact = `darwin-${archName}`;
      if (manifestTargets.includes(exact)) keep.add(exact);
      else if (manifestTargets.includes("darwin-universal")) keep.add("darwin-universal");
    }
  } else if (normalized === "linux" && (archName === "x64" || archName === "arm64")) {
    keep.add(`linux-${archName}`);
  } else if (normalized === "win32" && archName === "x64") {
    keep.add("win32-x64");
  }

  const removed = [];
  for (const entry of readdirSync(root)) {
    if (entry === "manifest.json" || entry === ASSETS_DIRNAME || keep.has(entry)) continue;
    if (!VALID_TARGET_SET.has(entry)) continue;
    const foreignPath = join(root, entry);
    const entryStat = lstatSync(foreignPath);
    if (entryStat.isSymbolicLink()) continue;
    rmSync(foreignPath, { recursive: true, force: true });
    removed.push(foreignPath);
  }

  if (removed.length > 0 && Array.isArray(manifest.targets) && manifest.artifacts) {
    const keptTargets = manifest.targets.filter((target) => keep.has(target));
    const keptArtifacts = {};
    for (const target of keptTargets) {
      if (Object.hasOwn(manifest.artifacts, target)) {
        keptArtifacts[target] = manifest.artifacts[target];
      }
    }
    manifest.targets = keptTargets;
    manifest.artifacts = keptArtifacts;
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  }

  return removed;
}

function verifyBloodFrontend(root, platform, arches, { refresh = false } = {}) {
  const normalized = normalizePlatform(platform);
  const { manifestPath, manifest } = readManifestObject(root);

  assert.equal(
    manifest.formatVersion,
    MANIFEST_FORMAT_VERSION,
    `Unsupported Blood frontend manifest formatVersion: ${manifest.formatVersion}`,
  );
  assert.equal(
    manifest.frontend,
    FRONTEND_NAME,
    `Unexpected Blood frontend identity: ${manifest.frontend}`,
  );
  assert(
    typeof manifest.frontendVersion === "string" && SEMVER_RE.test(manifest.frontendVersion),
    `Invalid Blood frontend version: ${manifest.frontendVersion}`,
  );
  assert.equal(
    manifest.protocolVersion,
    PROTOCOL_VERSION,
    `Unsupported Blood frontend protocolVersion: ${manifest.protocolVersion}`,
  );
  assert(
    Array.isArray(manifest.targets) && manifest.targets.length > 0,
    "Blood frontend manifest must declare at least one target",
  );
  assert(
    manifest.artifacts &&
      typeof manifest.artifacts === "object" &&
      !Array.isArray(manifest.artifacts),
    "Blood frontend manifest must declare an artifacts map",
  );

  const uniqueTargets = new Set(manifest.targets);
  assert.equal(
    uniqueTargets.size,
    manifest.targets.length,
    "Blood frontend manifest contains duplicate targets",
  );
  for (const target of manifest.targets) {
    assert(VALID_TARGET_SET.has(target), `Invalid Blood frontend target in manifest: ${target}`);
  }
  assert.deepEqual(
    Object.keys(manifest.artifacts).sort(),
    [...manifest.targets].sort(),
    "Blood frontend manifest targets and artifacts keys do not match",
  );

  const allowed = allowedTargetsFor(normalized, arches);
  for (const target of manifest.targets) {
    assert(
      allowed.has(target),
      `Foreign Blood frontend target ${target} for ${normalized} (${arches.join(",")})`,
    );
  }
  for (const arch of arches) {
    const satisfied =
      normalized === "darwin"
        ? arch === "universal"
          ? uniqueTargets.has("darwin-universal") ||
            (uniqueTargets.has("darwin-arm64") && uniqueTargets.has("darwin-x64"))
          : uniqueTargets.has(`darwin-${arch}`) || uniqueTargets.has("darwin-universal")
        : uniqueTargets.has(`${normalized}-${arch}`);
    assert(
      satisfied,
      `Missing Blood frontend target for ${normalized}-${arch} in [${manifest.targets.join(", ")}]`,
    );
  }

  const expected = ["manifest.json"];
  const binaries = [];
  for (const target of manifest.targets) {
    const targetDir = join(root, target);
    const targetDirStat = lstatSync(targetDir);
    assert(
      !targetDirStat.isSymbolicLink() && targetDirStat.isDirectory(),
      `Invalid Blood frontend target directory: ${targetDir}`,
    );
    const filename = binaryFilename(target);
    const record = manifest.artifacts[target];
    assert(
      record && typeof record === "object" && !Array.isArray(record),
      `Invalid Blood frontend artifact record for ${target}`,
    );
    assertSafeRelativePath(record.relativePath, target, filename);

    const binPath = join(root, target, filename);
    const current = fingerprint(binPath);
    if (refresh) Object.assign(record, current);
    assert.equal(record.bytes, current.bytes, `Wrong Blood frontend size: ${binPath}`);
    assert(
      typeof record.sha256 === "string" && SHA256_RE.test(record.sha256),
      `Invalid Blood frontend digest format: ${binPath}`,
    );
    assert.equal(record.sha256, current.sha256, `Wrong Blood frontend digest: ${binPath}`);
    expected.push(join(target, filename));
    binaries.push(binPath);
  }

  const assetsDir = join(root, ASSETS_DIRNAME);
  const assetsDirStat = lstatSync(assetsDir, { throwIfNoEntry: false });
  if (assetsDirStat) {
    assert(
      !assetsDirStat.isSymbolicLink() && assetsDirStat.isDirectory(),
      `Invalid Blood frontend assets directory: ${assetsDir}`,
    );
  }

  for (const topEntry of readdirSync(root)) {
    if (
      topEntry === "manifest.json" ||
      topEntry === ASSETS_DIRNAME ||
      uniqueTargets.has(topEntry)
    ) {
      continue;
    }
    const topStat = lstatSync(join(root, topEntry));
    assert(!topStat.isSymbolicLink(), `Linked Blood frontend resource: ${topEntry}`);
    assert.fail(`Unexpected Blood frontend resources: ${topEntry}`);
  }

  const actual = [];
  for (const name of readdirSync(root, { recursive: true })) {
    const entry = lstatSync(join(root, name));
    assert(!entry.isSymbolicLink(), `Linked Blood frontend resource: ${name}`);
    if (entry.isDirectory()) continue;
    assert(entry.isFile(), `Invalid Blood frontend resource: ${name}`);
    const normalizedName = name.replaceAll("\\", "/");
    if (normalizedName.startsWith(`${ASSETS_DIRNAME}/`)) continue;
    actual.push(name);
  }
  assert.deepEqual(actual.sort(), expected.sort(), "Unexpected Blood frontend resources");

  if (refresh) {
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  }
  return binaries;
}

module.exports = {
  FRONTEND_NAME,
  MANIFEST_FORMAT_VERSION,
  PROTOCOL_VERSION,
  MAX_BINARY_BYTES,
  VALID_TARGETS,
  normalizePlatform,
  binaryFilename,
  parseTarget,
  allowedTargetsFor,
  fingerprint,
  hasTargetFor,
  pruneForeignBloodFrontend,
  verifyBloodFrontend,
};

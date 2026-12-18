const { existsSync, readdirSync, readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { parse, stringify } = require("yaml");

function setMacUpdaterMinimumSystemVersion(stageReleaseDir) {
  for (const [entry, contents] of snapshotMacUpdaterManifests(stageReleaseDir)) {
    const manifest = parse(contents.toString("utf8"));
    // electron-updater compares os.release(): macOS 13 corresponds to Darwin 22.
    manifest.minimumSystemVersion = "22.0.0";
    writeFileSync(join(stageReleaseDir, entry), stringify(manifest));
  }
}

function snapshotMacUpdaterManifests(stageReleaseDir) {
  if (!existsSync(stageReleaseDir)) return new Map();
  const snapshots = new Map();
  for (const entry of readdirSync(stageReleaseDir)) {
    if (!/^(?:latest|nightly)-mac\.yml$/u.test(entry)) continue;
    snapshots.set(entry, readFileSync(join(stageReleaseDir, entry)));
  }
  return snapshots;
}

function restoreMacUpdaterManifests(stageReleaseDir, snapshots) {
  for (const [entry, contents] of snapshots) {
    writeFileSync(join(stageReleaseDir, entry), contents);
  }
}

function parseMacManifestYaml(contents, label) {
  const text = Buffer.isBuffer(contents) ? contents.toString("utf8") : String(contents);
  const parsed = parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label} macOS updater manifest is not a YAML object.`);
  }
  if (typeof parsed.version !== "string" || parsed.version.trim() === "") {
    throw new Error(`${label} macOS updater manifest is missing a valid version.`);
  }
  if (!Array.isArray(parsed.files) || parsed.files.length === 0) {
    throw new Error(`${label} macOS updater manifest has no files entries.`);
  }
  return parsed;
}

function mergeMacUpdaterManifests(x64Contents, arm64Contents) {
  const x64 = parseMacManifestYaml(x64Contents, "x64");
  const arm64 = parseMacManifestYaml(arm64Contents, "arm64");
  if (x64.version !== arm64.version) {
    throw new Error(
      `macOS updater manifest version mismatch: x64=${x64.version}, arm64=${arm64.version}.`,
    );
  }
  if (!x64.files.some((entry) => typeof entry?.url === "string" && /-x64\.zip$/u.test(entry.url))) {
    throw new Error("x64 macOS updater manifest is missing an -x64.zip file entry.");
  }
  if (
    !arm64.files.some((entry) => typeof entry?.url === "string" && /-arm64\.zip$/u.test(entry.url))
  ) {
    throw new Error("arm64 macOS updater manifest is missing an -arm64.zip file entry.");
  }
  const seenUrls = new Set();
  const files = [];
  for (const entry of [...x64.files, ...arm64.files]) {
    if (!entry || typeof entry.url !== "string" || entry.url === "") {
      throw new Error("macOS updater manifest file entry is missing url.");
    }
    if (seenUrls.has(entry.url)) {
      throw new Error(`Duplicate macOS updater manifest file url: ${entry.url}`);
    }
    seenUrls.add(entry.url);
    files.push(entry);
  }
  const releaseDates = [x64.releaseDate, arm64.releaseDate]
    .filter((value) => typeof value === "string" && value.length > 0)
    .sort();
  const releaseDate = releaseDates.at(-1) ?? new Date().toISOString();
  const merged = {
    version: x64.version,
    files,
    path: x64.path ?? x64.files[0].url,
    sha512: x64.sha512 ?? x64.files[0].sha512,
    releaseDate,
    minimumSystemVersion: "22.0.0",
  };
  return stringify(merged);
}

module.exports = {
  snapshotMacUpdaterManifests,
  restoreMacUpdaterManifests,
  setMacUpdaterMinimumSystemVersion,
  mergeMacUpdaterManifests,
};

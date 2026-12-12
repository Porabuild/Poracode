import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const plainVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function compare(a, b) {
  const left = a.split(".").map(BigInt);
  const right = b.split(".").map(BigInt);
  for (let i = 0; i < 3; i++) {
    if (left[i] !== right[i]) return left[i] > right[i] ? 1 : -1;
  }
  return 0;
}

// Stable tags are published only after assets upload. They remain authoritative
// even when master still contains the version of an earlier release.
export function resolveReleaseVersion(packageVersion, tags, requested = "") {
  if (!plainVersion.test(packageVersion)) {
    throw new Error(`package.json version must be plain X.Y.Z (got '${packageVersion}')`);
  }
  if (requested !== "") {
    if (!plainVersion.test(requested)) throw new Error("Stable version must be plain X.Y.Z");
    if (tags.includes(`v${requested}`)) throw new Error(`Tag v${requested} already exists`);
    return requested;
  }
  let latest;
  for (const tag of tags) {
    if (!tag.startsWith("v") || !plainVersion.test(tag.slice(1))) continue;
    const version = tag.slice(1);
    if (!latest || compare(version, latest) > 0) latest = version;
  }
  if (!latest || compare(packageVersion, latest) > 0) return packageVersion;
  const [major, minor, patch] = latest.split(".");
  return `${major}.${minor}.${BigInt(patch) + 1n}`;
}

const changelogPath = "website/public/changelog.json";

export function requireChangelogEntry(version, changelog) {
  const releases = Array.isArray(changelog?.releases) ? changelog.releases : [];
  const entry = releases.find((item) => item?.version === version);
  if (!entry)
    throw new Error(
      `No changelog entry for ${version} in ${changelogPath}. Add the release notes before releasing.`,
    );
  const text = (value) => typeof value === "string" && value.trim().length > 0;
  if (
    !text(entry.title) ||
    !text(entry.summary) ||
    !Array.isArray(entry.changes) ||
    !entry.changes.length ||
    !/^\d{4}-\d{2}-\d{2}$/u.test(entry.date) ||
    new Date(entry.date).toJSON()?.slice(0, 10) !== entry.date
  ) {
    throw new Error(
      `Changelog entry for ${version} needs a title, summary, a valid YYYY-MM-DD date and at least one change.`,
    );
  }
}

// Without --check-stable, nightly needs only the base version, even before
// the stable release notes have been written.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [mode, requested, ...extra] = process.argv.slice(2);
    if (mode !== undefined && (mode !== "--check-stable" || extra.length))
      throw new Error("Usage: node scripts/resolve-release-version.mjs [--check-stable [X.Y.Z]]");
    const pkg = JSON.parse(readFileSync("package.json", "utf8"));
    const tags = execFileSync("git", ["tag", "--list", "v*"], { encoding: "utf8" });
    const version = resolveReleaseVersion(pkg.version, tags.trim().split("\n"), requested);
    if (mode === "--check-stable")
      requireChangelogEntry(version, JSON.parse(readFileSync(changelogPath, "utf8")));
    console.log(version);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

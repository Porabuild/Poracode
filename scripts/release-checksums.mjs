#!/usr/bin/env node
/**
 * Write `SHA256SUMS` for a release: one `<sha256>  <name>` line per regular
 * file at the top of the asset directory (sorted, the file itself excluded).
 * The one-line installers download it from the release and verify the
 * self-contained archive against it before extracting anything.
 *
 * Usage: node scripts/release-checksums.mjs <release-assets-dir> [--verify-draft <id>]
 */
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { renderSha256Sums, sha256File } from "./standalone-runtime.mjs";

export const RELEASE_CHECKSUMS_FILE = "SHA256SUMS";

export function writeReleaseChecksums(directory) {
  const entries = readdirSync(directory)
    .filter((name) => name !== RELEASE_CHECKSUMS_FILE)
    .filter((name) => statSync(join(directory, name)).isFile())
    .map((name) => ({ name, sha256: sha256File(join(directory, name)) }));
  if (entries.length === 0) throw new Error(`${directory} holds no release assets`);
  const path = join(directory, RELEASE_CHECKSUMS_FILE);
  writeFileSync(path, renderSha256Sums(entries));
  return { path, entries: entries.length };
}

// Compare the uploaded set, including SHA256SUMS itself, before the draft
// can become visible to clients. Never trust a checksum from the draft as
// the source of truth for the other uploads.
export function verifyDraftAssets(directory, release, draftTag) {
  if (!draftTag || release.draft !== true || release.tag_name !== draftTag)
    throw new Error("Expected this run's staging draft.");
  const path = join(directory, RELEASE_CHECKSUMS_FILE);
  const expected = new Map([[RELEASE_CHECKSUMS_FILE, sha256File(path)]]);
  for (const line of readFileSync(path, "utf8").trimEnd().split("\n")) {
    const entry = /^([a-f0-9]{64})  (.+)$/u.exec(line);
    if (!entry || expected.has(entry[2])) throw new Error("Invalid or duplicate SHA256SUMS entry");
    expected.set(entry[2], entry[1]);
  }
  for (const { name, digest, state } of release.assets) {
    if (!expected.has(name)) throw new Error(`Unexpected draft asset: ${name}`);
    if (state !== "uploaded" || digest !== `sha256:${expected.get(name)}`)
      throw new Error(`Incomplete upload or SHA-256 mismatch: ${name}`);
    expected.delete(name);
  }
  if (expected.size) throw new Error(`Missing draft assets: ${[...expected.keys()].join(", ")}`);
}

async function verifyDraft(directory, id) {
  if (!/^[1-9][0-9]*$/u.test(id ?? "")) throw new Error("Missing or invalid release ID");
  const endpoint = `repos/${process.env.GITHUB_REPOSITORY}/releases/${id}`;
  // GitHub can briefly return stale asset metadata immediately after upload.
  for (let attempt = 1; ; attempt++) {
    try {
      const release = JSON.parse(
        execFileSync("gh", ["api", endpoint], { encoding: "utf8", timeout: 30_000 }),
      );
      verifyDraftAssets(directory, release, process.env.DRAFT_TAG);
      console.log(`Verified ${release.assets.length} draft assets for release ${id}.`);
      return;
    } catch (error) {
      if (attempt >= 4) throw error;
      console.warn(`Draft verification attempt ${attempt} failed: ${error.message}`);
      await delay(attempt * 5_000);
    }
  }
}

const invokedDirectly =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  try {
    const [directory, mode, id] = process.argv.slice(2);
    if (!directory) throw new Error("Usage: release-checksums.mjs <release-assets-dir>");
    if (mode === "--verify-draft") {
      await verifyDraft(resolve(directory), id);
    } else {
      if (mode) throw new Error("Unknown release checksum mode");
      const { path, entries } = writeReleaseChecksums(resolve(directory));
      process.stdout.write(`${path} (${entries} assets)\n`);
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}

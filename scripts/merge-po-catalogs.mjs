#!/usr/bin/env node
/**
 * 3-way semantic merger for Lingui `.po` translation catalogs.
 *
 * When two parallel branches both add/update renderer translations, all 13
 * `src/renderer/locales/<locale>/messages.po` files conflict in Git even when
 * the changed keys are disjoint. This script reads Git stages `:1:` (base),
 * `:2:` (ours), and `:3:` (theirs) for each conflicting catalog, preserves
 * non-conflicting translations from both sides, and fails closed if both sides
 * wrote different non-empty translations for the same `(msgctxt, msgid)`.
 *
 * Usage:
 *   node scripts/merge-po-catalogs.mjs [repo-relative-po-path ...]
 *
 * After a clean merge, run `bun run i18n:extract` to normalize ordering and
 * confirm zero missing strings across all locales.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const LOCALE_PO_PATH = /^src\/renderer\/locales\/[^/]+\/messages\.po$/u;

function unquotePoString(raw) {
  const parts = [];
  for (const match of raw.matchAll(/"((?:\\.|[^"\\])*)"/gu)) {
    parts.push(JSON.parse(`"${match[1]}"`));
  }
  return parts.join("");
}

/**
 * Parses a `.po` catalog into `{ header, entries }` where `entries` is a
 * `Map<key, entry>` preserving original order.
 */
export function parsePoCatalog(text) {
  const normalized = text.replace(/\r\n/gu, "\n").trim();
  if (!normalized) return { header: "", entries: new Map() };
  const blocks = normalized.split(/\n{2,}/u);
  let header = "";
  const entries = new Map();

  for (const rawBlock of blocks) {
    const block = rawBlock.trim();
    if (!block) continue;
    const fields = new Map();
    const lines = block.split("\n");
    let currentField = null;

    for (const line of lines) {
      if (line.startsWith("#")) continue;
      const start = /^(msgctxt|msgid|msgid_plural|msgstr(?:\[\d+\])?)\s+(".*")$/u.exec(line);
      if (start) {
        currentField = start[1];
        fields.set(currentField, start[2]);
      } else if (currentField && line.startsWith('"')) {
        fields.set(currentField, `${fields.get(currentField)}\n${line}`);
      }
    }

    if (!fields.has("msgid")) continue;
    const msgctxt = fields.has("msgctxt") ? unquotePoString(fields.get("msgctxt")) : "";
    const msgid = unquotePoString(fields.get("msgid"));
    if (msgctxt === "" && msgid === "") {
      header = block;
      continue;
    }

    const translationEntries = [...fields.entries()]
      .filter(([name]) => name === "msgstr" || name.startsWith("msgstr["))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, raw]) => [name, unquotePoString(raw)]);
    const valueKey = JSON.stringify(translationEntries);
    const hasTranslation = translationEntries.some(([, value]) => value.length > 0);
    const key = `${msgctxt}\u0004${msgid}`;
    entries.set(key, {
      key,
      msgctxt,
      msgid,
      valueKey,
      hasTranslation,
      translations: Object.fromEntries(translationEntries),
      block,
    });
  }

  return { header, entries };
}

/**
 * Performs a 3-way semantic merge of `.po` catalog text.
 * Returns `{ text, conflicts, stats }`.
 */
export function mergePoCatalogs(baseText, oursText, theirsText) {
  const base = parsePoCatalog(baseText);
  const ours = parsePoCatalog(oursText);
  const theirs = parsePoCatalog(theirsText);
  const header = ours.header || theirs.header || base.header;

  const orderedKeys = [];
  const seen = new Set();
  for (const map of [ours.entries, theirs.entries]) {
    for (const key of map.keys()) {
      if (seen.has(key)) continue;
      seen.add(key);
      orderedKeys.push(key);
    }
  }

  const mergedBlocks = [];
  const conflicts = [];
  let addedFromTheirs = 0;
  let updatedFromTheirs = 0;
  let deletedFromTheirs = 0;

  for (const key of orderedKeys) {
    const b = base.entries.get(key);
    const o = ours.entries.get(key);
    const t = theirs.entries.get(key);

    if (o && t) {
      if (o.valueKey === t.valueKey) {
        mergedBlocks.push(o.block);
      } else if (b && o.valueKey === b.valueKey) {
        mergedBlocks.push(t.block);
        updatedFromTheirs += 1;
      } else if (b && t.valueKey === b.valueKey) {
        mergedBlocks.push(o.block);
      } else if (!o.hasTranslation && t.hasTranslation) {
        mergedBlocks.push(t.block);
        updatedFromTheirs += 1;
      } else if (o.hasTranslation && !t.hasTranslation) {
        mergedBlocks.push(o.block);
      } else {
        conflicts.push({
          key,
          msgctxt: o.msgctxt,
          msgid: o.msgid,
          ours: o.translations,
          theirs: t.translations,
        });
      }
      continue;
    }

    if (o && !t) {
      // Deleted by theirs. Drop if ours did not modify it; keep if ours changed it.
      if (b && o.valueKey === b.valueKey) {
        deletedFromTheirs += 1;
      } else {
        mergedBlocks.push(o.block);
      }
      continue;
    }

    if (!o && t) {
      // Added by theirs (or deleted by ours while theirs modified it).
      if (!b) {
        mergedBlocks.push(t.block);
        addedFromTheirs += 1;
      } else if (t.valueKey !== b.valueKey) {
        mergedBlocks.push(t.block);
        updatedFromTheirs += 1;
      }
    }
  }

  const parts = [...(header ? [header] : []), ...mergedBlocks];
  return {
    text: parts.length > 0 ? `${parts.join("\n\n")}\n` : "",
    conflicts,
    stats: {
      total: mergedBlocks.length,
      addedFromTheirs,
      updatedFromTheirs,
      deletedFromTheirs,
    },
  };
}

function readGitStage(cwd, stage, path) {
  const result = spawnSync("git", ["show", `:${stage}:${path}`], {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  return result.status === 0 ? result.stdout : "";
}

function listUnmergedPoFiles(cwd) {
  const output = execFileSync("git", ["ls-files", "-u", "-z"], {
    cwd,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  const paths = new Set();
  for (const record of output.split("\0")) {
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const path = record.slice(tab + 1);
    if (LOCALE_PO_PATH.test(path)) paths.add(path);
  }
  return [...paths].sort();
}

export function main(argv = process.argv.slice(2), cwd = process.cwd()) {
  const targets = argv.length > 0 ? argv : listUnmergedPoFiles(cwd);
  if (targets.length === 0) {
    console.log("[merge-po-catalogs] No unmerged locale .po catalogs found.");
    return 0;
  }

  const failed = [];
  for (const path of targets) {
    const baseText = readGitStage(cwd, 1, path);
    const oursText = readGitStage(cwd, 2, path);
    const theirsText = readGitStage(cwd, 3, path);
    if (!oursText || !theirsText) {
      console.error(
        `[merge-po-catalogs] ${path}: missing :2: (ours) or :3: (theirs) Git stage (cannot auto-resolve modify/delete conflict).`,
      );
      failed.push(path);
      continue;
    }
    const merged = mergePoCatalogs(baseText, oursText, theirsText);
    if (merged.conflicts.length > 0) {
      console.error(
        `[merge-po-catalogs] ${path}: ${merged.conflicts.length} conflicting translation(s):`,
      );
      for (const conflict of merged.conflicts) {
        console.error(
          `  - ${conflict.msgctxt ? `[${conflict.msgctxt}] ` : ""}${JSON.stringify(conflict.msgid)} (ours=${JSON.stringify(conflict.ours)}, theirs=${JSON.stringify(conflict.theirs)})`,
        );
      }
      failed.push(path);
      continue;
    }
    writeFileSync(resolve(cwd, path), merged.text, "utf8");
    console.log(
      `[merge-po-catalogs] ${path}: merged (${merged.stats.total} entries, +${merged.stats.addedFromTheirs} theirs, ~${merged.stats.updatedFromTheirs} updated, -${merged.stats.deletedFromTheirs} pruned).`,
    );
  }

  if (failed.length > 0) return 1;
  console.log(
    "[merge-po-catalogs] Merged all catalogs cleanly. Run `bun run i18n:extract` to normalize order and verify 0 missing strings, then `git add` the resolved catalogs.",
  );
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}

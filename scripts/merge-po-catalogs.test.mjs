import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { main, mergePoCatalogs, parsePoCatalog } from "./merge-po-catalogs.mjs";

const HEADER = [
  'msgid ""',
  'msgstr ""',
  '"Language: es\\n"',
  '"Content-Type: text/plain; charset=utf-8\\n"',
].join("\n");

function catalog(entries) {
  return `${[HEADER, ...entries].join("\n\n")}\n`;
}

await test("mergePoCatalogs merges disjoint additions, updates, and deletions cleanly", () => {
  const base = catalog([
    'msgid "Shared"\nmsgstr "Compartido"',
    'msgid "UpdatedByTheirs"\nmsgstr "Viejo"',
    'msgid "DeletedByTheirs"\nmsgstr "Borrar"',
    'msgid "DeletedByOurs"\nmsgstr "Quitar"',
  ]);
  const ours = catalog([
    'msgid "Shared"\nmsgstr "Compartido"',
    'msgid "UpdatedByTheirs"\nmsgstr "Viejo"',
    'msgid "DeletedByTheirs"\nmsgstr "Borrar"',
    'msgid "OnlyOurs"\nmsgstr "Nuestro"',
  ]);
  const theirs = catalog([
    'msgid "Shared"\nmsgstr "Compartido"',
    'msgid "UpdatedByTheirs"\nmsgstr "Nuevo"',
    'msgid "DeletedByOurs"\nmsgstr "Quitar"',
    'msgid "OnlyTheirs"\nmsgstr "Suyo"',
  ]);

  const merged = mergePoCatalogs(base, ours, theirs);
  assert.deepEqual(merged.conflicts, []);
  const parsed = parsePoCatalog(merged.text);
  assert.equal(parsed.entries.get("\u0004Shared")?.translations.msgstr, "Compartido");
  assert.equal(parsed.entries.get("\u0004UpdatedByTheirs")?.translations.msgstr, "Nuevo");
  assert.equal(parsed.entries.get("\u0004OnlyOurs")?.translations.msgstr, "Nuestro");
  assert.equal(parsed.entries.get("\u0004OnlyTheirs")?.translations.msgstr, "Suyo");
  assert.equal(parsed.entries.has("\u0004DeletedByTheirs"), false);
  assert.equal(parsed.entries.has("\u0004DeletedByOurs"), false);
});

await test("mergePoCatalogs prefers a filled translation over an empty stub and preserves msgctxt", () => {
  const base = catalog([]);
  const ours = catalog([
    'msgctxt "menu"\nmsgid "Open"\nmsgstr ""',
    'msgid "Multiline"\nmsgstr ""\n"Line 1\\n"\n"Line 2"',
  ]);
  const theirs = catalog([
    'msgctxt "menu"\nmsgid "Open"\nmsgstr "Abrir"',
    'msgid "Open"\nmsgstr "Abierto"',
  ]);

  const merged = mergePoCatalogs(base, ours, theirs);
  assert.deepEqual(merged.conflicts, []);
  const parsed = parsePoCatalog(merged.text);
  assert.equal(parsed.entries.get("menu\u0004Open")?.translations.msgstr, "Abrir");
  assert.equal(parsed.entries.get("\u0004Open")?.translations.msgstr, "Abierto");
  assert.equal(parsed.entries.get("\u0004Multiline")?.translations.msgstr, "Line 1\nLine 2");
});

await test("mergePoCatalogs fails closed when both sides translate the same key differently", () => {
  const base = catalog(['msgid "Save"\nmsgstr "Guardar"']);
  const ours = catalog(['msgid "Save"\nmsgstr "Grabar"']);
  const theirs = catalog(['msgid "Save"\nmsgstr "Almacenar"']);

  const merged = mergePoCatalogs(base, ours, theirs);
  assert.equal(merged.conflicts.length, 1);
  assert.equal(merged.conflicts[0].msgid, "Save");
  assert.equal(merged.conflicts[0].ours.msgstr, "Grabar");
  assert.equal(merged.conflicts[0].theirs.msgstr, "Almacenar");
});

await test("CLI resolves real Git merge conflicts in src/renderer/locales/*/messages.po", (t) => {
  const root = mkdtempSync(join(tmpdir(), "poracode-merge-po-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const write = (rel, content) => {
    const file = join(root, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content, "utf8");
  };

  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  const poPath = ["src", "renderer", "locales", "es", "messages.po"].join("/");
  write(poPath, catalog(['msgid "Base"\nmsgstr "Base"']));
  git("add", "-A");
  git("commit", "-qm", "base");

  git("checkout", "-qb", "branch-a");
  write(poPath, catalog(['msgid "Base"\nmsgstr "Base"', 'msgid "Feature A"\nmsgstr "Funcion A"']));
  git("add", "-A");
  git("commit", "-qm", "branch a");

  git("checkout", "-q", "main");
  write(poPath, catalog(['msgid "Base"\nmsgstr "Base"', 'msgid "Feature B"\nmsgstr "Funcion B"']));
  git("add", "-A");
  git("commit", "-qm", "branch b");

  assert.throws(() => git("merge", "branch-a"));
  assert.equal(main([], root), 0);

  const resolved = parsePoCatalog(readFileSync(join(root, poPath), "utf8"));
  assert.equal(resolved.entries.get("\u0004Base")?.translations.msgstr, "Base");
  assert.equal(resolved.entries.get("\u0004Feature A")?.translations.msgstr, "Funcion A");
  assert.equal(resolved.entries.get("\u0004Feature B")?.translations.msgstr, "Funcion B");
});

await test("CLI fails closed on modify/delete catalog conflicts", (t) => {
  const root = mkdtempSync(join(tmpdir(), "poracode-merge-po-moddel-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const write = (rel, content) => {
    const file = join(root, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content, "utf8");
  };

  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  const poPath = ["src", "renderer", "locales", "es", "messages.po"].join("/");
  write(poPath, catalog(['msgid "Base"\nmsgstr "Base"']));
  git("add", "-A");
  git("commit", "-qm", "base");

  git("checkout", "-qb", "delete-branch");
  git("rm", "-q", poPath);
  git("commit", "-qm", "delete");

  git("checkout", "-q", "main");
  write(poPath, catalog(['msgid "Base"\nmsgstr "Base"', 'msgid "Keep"\nmsgstr "Conservar"']));
  git("add", "-A");
  git("commit", "-qm", "modify");

  assert.throws(() => git("merge", "delete-branch"));
  assert.equal(main([], root), 1);
});

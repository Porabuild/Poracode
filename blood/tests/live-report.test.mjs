import { strict as assert } from "node:assert";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import sharp from "sharp";
import {
  contactGrid,
  findUidiff,
  fitLine,
  formatUnreachable,
  uidiffJson,
  uidiffVersion,
} from "./live-report.mjs";

async function withCard(run) {
  const dir = await mkdtemp(join(tmpdir(), "live-report-"));
  try {
    const card = join(dir, "card.png");
    await sharp({ create: { width: 64, height: 32, channels: 4, background: "#808080" } })
      .png()
      .toFile(card);
    await run(dir, card);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const size = async (file) => {
  const { width, height } = await sharp(file).metadata();
  return [width, height];
};

await test("no cards make no sheet", () =>
  withCard(async (dir) => {
    const sheet = join(dir, "sheet.png");
    assert.equal(await contactGrid(sheet, []), null);
    await assert.rejects(access(sheet));
  }));

await test("a sheet is only as wide as its cards and creates its directory", () =>
  withCard(async (dir, card) => {
    const cards = [{ file: card, title: "one", lines: [] }];
    const sheet = join(dir, "nested", "sheet.png");
    assert.equal(await contactGrid(sheet, cards, { columns: 4 }), sheet);
    assert.deepEqual(await size(sheet), [420, 430]);
    await contactGrid(sheet, [...cards, ...cards, ...cards], {
      columns: 2,
      cardWidth: 640,
      imageHeight: 220,
    });
    assert.deepEqual(await size(sheet), [1280, 660]);
  }));

await test("long, colored and hostile lines still render", () =>
  withCard(async (dir, card) => {
    const lines = [
      "x".repeat(90),
      "Timeout 7000ms \u001b[2mwaiting for\u001b[22m button",
      "control bytes \u0000\u0007\u000b\u001f\u007f end",
      `<button name="a" aria-label='b & c'>`,
    ];
    const sheet = join(dir, "sheet.png");
    await contactGrid(sheet, [{ file: card, title: "\u001b[31m<title>", lines }]);
    assert.deepEqual(await size(sheet), [420, 430]);
  }));

await test("a long line is cut between words and marked", () => {
  assert.equal(fitLine("short", 20), "short");
  assert.equal(fitLine("moving frames with reduced motion", 25), "moving frames with…");
  assert.equal(fitLine("x".repeat(30), 10), "x".repeat(9) + "…");
});

await test("an unreachable detail keeps what was awaited and drops terminal codes", () => {
  const error = Error(
    "locator.waitFor: Timeout 7000ms exceeded.\nCall log:\n\u001b[2m  - waiting for button\u001b[22m\n",
  );
  assert.equal(
    formatUnreachable(error),
    "locator.waitFor: Timeout 7000ms exceeded. - waiting for button",
  );
});

const spawns = (result) => () => ({ status: 0, signal: null, stdout: "", stderr: "", ...result });

await test("the version comes from help and anything else is rejected", () => {
  const help = "uidiff (ui-diff) v1.2.5 - diff\nUsage:\n";
  assert.equal(uidiffVersion(spawns({ stdout: help })), "uidiff (ui-diff) v1.2.5 - diff");
  for (const broken of [
    { status: 1, stdout: help },
    { stdout: "another tool 1.0\n" },
    { status: null, error: Error("spawn uidiff ENOENT"), stdout: undefined },
  ])
    assert.throws(() => uidiffVersion(spawns(broken)), /uidiff is required/u);
});

await test("findings are parsed, and tool failures say how they failed", () => {
  const json = (result) => uidiffJson(["motion"], spawns(result));
  assert.deepEqual(json({ status: 2, stdout: '{"status":"FAIL"}' }), { status: "FAIL" });
  assert.throws(
    () => json({ status: 1, stderr: "bad flag" }),
    /status 1, signal null\): bad flag/u,
  );
  assert.throws(() => json({ status: null, signal: "SIGKILL" }), /signal SIGKILL/u);
  assert.throws(() => json({ stdout: "panic" }), /motion JSON\.parse failed \(status 0.*panic/u);
});

await test("uidiff is found like ui-diff.mjs does, then behind the Windows shim", () => {
  const home = join("home", "dev");
  const local = (name) => join(home, ".local", "bin", name);
  const only =
    (...files) =>
    (file) =>
      files.includes(file);
  const find = (platform, exists) => findUidiff({ platform, home, path: "npm", exists });
  assert.deepEqual(find("linux", only(local("uidiff"), local("ui-diff"))), [local("uidiff")]);
  assert.deepEqual(find("win32", only(local("ui-diff.exe"))), [local("ui-diff.exe")]);
  const script = join("npm", "node_modules", "@porabuild", "uidiff", "bin", "uidiff.mjs");
  assert.deepEqual(find("win32", only(join("npm", "uidiff.cmd"), script)), [
    process.execPath,
    script,
  ]);
  assert.deepEqual(find("darwin", only()), ["uidiff"]);
});

// Assemble a fresh candidate under bin/ only. Never change app resources or
// overwrite the results of Poracode's Rust-native preparation scripts.
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import blood from "../../build/blood-helpers.cjs";
import { gitSha } from "../../scripts/lib/native-helper-prepare.mjs";
import {
  checkBlood,
  pinnedManifests,
  validateBloodHello,
} from "../../scripts/prepare-blood-helpers.mjs";

const root = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), ".."));
const bin = join(root, "bin");
const reports = existsSync(join(root, "tmp/evidence")) ? "tmp/evidence" : "parity/evidence";
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const platforms = ["darwin", "linux", "windows"];
const version = gitSha(root);
const date = new Date().toISOString();

function writeJson(file, obj) {
  writeFileSync(file, JSON.stringify(obj, null, 2) + "\n", { flag: "wx" });
}

function copy(source, dest) {
  assert(lstatSync(source).isFile() && realpathSync(source) === source, "expected a regular file");
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(source, dest);
  chmodSync(dest, 0o755);
}

function receipt(platform, helper) {
  return JSON.parse(readFileSync(join(root, reports, platform, helper + ".json"), "utf8"));
}

function targetOf(platform) {
  const { hello } = receipt(platform, "execd");
  const name = platform === "windows" ? "win32" : platform;
  assert.equal(hello.platform, name);
  assert(["arm64", "x64"].includes(hello.arch));
  return name + "-" + hello.arch;
}

function artifact(platform, helper, target) {
  const run = receipt(platform, helper);
  const filename =
    "poracode-" +
    (helper === "relay-server" ? "relay" : helper) +
    (platform === "windows" ? ".exe" : "");
  const path = join(bin, process.platform === run.hello.platform ? "" : target, filename);
  const bytes = readFileSync(path);
  assert.equal(hash(bytes), run.blood, "binary differs from the verified release");
  assert.equal(run.hello.platform + "-" + run.hello.arch, target);
  if (platform === "linux") {
    assert.equal(run.elf.arch, run.hello.arch, "ELF target differs from the verified release");
    if (helper !== "execd")
      assert.equal(run.elf.static, true, "portable Linux helper requires a dynamic loader");
  }
  return { path, run, filename };
}

function universal(helper, filename, reference) {
  const directory = join(bin, "darwin-universal");
  const source = join(directory, filename);
  const receipts = JSON.parse(readFileSync(join(directory, "slices.json"), "utf8"));
  const entry = receipts[helper];
  assert.equal(entry.arm64, reference.blood, "stale macOS slice");
  assert.equal(hash(readFileSync(source)), entry.universal, "unverified universal image");
  const arches = execFileSync("lipo", ["-archs", source], { encoding: "utf8" })
    .trim()
    .split(/\s+/u);
  assert.deepEqual(arches.sort(), ["arm64", "x86_64"], "unexpected macOS slices");
  return { source, entry };
}

/** The Intel executor is the only thin image that no receipt covers. */
function intelExecutor(run, dest) {
  mkdirSync(dirname(dest), { recursive: true });
  const { source, entry } = universal("execd", "poracode-execd", run);
  execFileSync("lipo", [source, "-thin", "x86_64", "-output", dest]);
  assert.equal(hash(readFileSync(dest)), entry.x64, "unverified Intel executor");
  chmodSync(dest, 0o755);
  for (const [flag, expected] of [
    ["--hello", run.hello],
    ["--hello-v6", run.inventoryHello],
  ]) {
    const hello = JSON.parse(execFileSync(dest, [flag], { encoding: "utf8" }));
    assert.deepEqual(hello, { ...expected, arch: "x64" });
  }
}

function assemble(base, platform) {
  const target = targetOf(platform);
  const [name, arch] = target.split("-");
  const arches = platform === "darwin" ? ["arm64", "x64"] : [arch];
  const resources = join(base, target, "resources");
  for (const { slot, dir, pinned, files } of blood.layout(name, arches)) {
    const helper = slot === "relay" ? "relay-server" : slot;
    const { path, run, filename: built } = artifact(platform, helper, target);
    const records = {};
    for (const { target: image, filename } of files) {
      const dest = join(resources, dir, image, filename);
      if (image === "darwin-universal") copy(universal(helper, built, run).source, dest);
      else if (image === target) copy(path, dest);
      else intelExecutor(run, dest);
      records[image] = {
        ...blood.fingerprint(dest),
        ...(pinned ? { relativePath: image + "/" + filename } : {}),
      };
      // Keep the convenience standalone path alongside the packaged resource.
      if (slot === "relay") copy(dest, join(base, target, filename));
    }
    const manifest = pinned
      ? { ...pinnedManifests[slot], sourceSha256: run.source, targets: records }
      : {
          ...validateBloodHello(slot, run.hello, path, name, arch),
          targets: files.map((file) => file.target),
          artifacts: records,
          builtAt: date,
          gitSha: version,
        };
    writeJson(join(resources, dir, "manifest.json"), manifest);
  }
  checkBlood(resources, name, arches);
}

const selected = process.argv.slice(2);
if (!selected.length) selected.push(...platforms);
assert(
  selected.every((key) => platforms.includes(key)) && new Set(selected).size === selected.length,
  "expected darwin, linux or windows",
);
assert.equal(realpathSync(bin), bin);
// Check the source bindings before using any recorded executable hashes.
// Cross-target staging only needs the release images, not the Rust build tree.
execFileSync(
  process.platform === "win32" ? "python" : "python3",
  [
    join(root, "parity/check_parity.py"),
    "--recorded",
    "--evidence",
    join(root, reports),
    ...selected.flatMap((platform) => ["--platform", platform]),
  ],
  { cwd: root },
);
const destination = mkdtempSync(join(bin, "stage-"));
try {
  for (const platform of selected) assemble(destination, platform);
  process.stdout.write(relative(root, destination) + "\n");
} catch (error) {
  rmSync(destination, { recursive: true });
  throw error;
}

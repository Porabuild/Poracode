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

import { spec as credentials } from "../../scripts/prepare-credstore.mjs";
import { spec as git } from "../../scripts/prepare-git-helper.mjs";
import { spec as relay } from "../../scripts/prepare-mcp-relay.mjs";
import { spec as server } from "../../scripts/prepare-relay.mjs";
import { spec as scanner } from "../../scripts/prepare-usage-scanner.mjs";
import { gitSha } from "../../scripts/lib/native-helper-prepare.mjs";
import {
  EXECD_MANIFEST_VERSION,
  EXECD_MAX_BYTES,
  execdTargetFilename,
} from "../../src/shared/contracts/execdArtifact.ts";
import { execdResource } from "../../src/shared/runtimeResourceInventory.ts";
import { isWindowsGuiExecutable } from "../../src/shared/windowsGuiExecutable.ts";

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
  if (platform === "windows" && ["usage-scanner", "execd"].includes(helper)) {
    assert(
      isWindowsGuiExecutable(
        bytes,
        "win32-x64",
        helper === "execd" ? EXECD_MAX_BYTES : bytes.length,
      ),
    );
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

function assemble(base, platform) {
  const target = targetOf(platform);
  const resources = join(base, target, "resources");
  const mac = platform === "darwin";
  const dir = mac ? "darwin-universal" : target;
  for (const [helper, spec] of [
    ["credstore", credentials],
    ["usage-scanner", scanner],
    ["mcp-relay", relay],
    ["relay-server", server],
    ["git-helper", git],
  ]) {
    const { path, run, filename } = artifact(platform, helper, target);
    const child = relative(join(spec.repoRoot, "resources"), spec.resourcesRoot());
    assert(child && !child.startsWith(".."), "unexpected resource root");
    const destination = join(resources, child);
    const source = mac ? universal(helper, filename, run).source : path;
    const file = join(destination, dir, filename);
    copy(source, file);
    const expected = spec.expectedVersion();
    spec.validateHello(run.hello, file, expected);
    const manifest = {
      ...spec.manifestFields(run.hello, expected),
      targets: [dir],
      builtAt: date,
      gitSha: version,
    };
    spec.verifyManifest(manifest, expected);
    assert(spec.manifestMatchesHello(manifest, run.hello));
    writeJson(join(destination, "manifest.json"), manifest);
    // Keep the convenience standalone path alongside the packaged resource.
    if (spec === server) copy(file, join(base, target, filename));
  }
  const { path, run } = artifact(platform, "execd", target);
  const dirName = join(resources, "execd");
  const entries = {};
  for (const arch of mac ? [target, "darwin-x64"] : [target]) {
    const relativePath = arch + "/" + execdTargetFilename(arch);
    const dest = join(dirName, relativePath);
    if (arch === target) copy(path, dest);
    else {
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
    const data = readFileSync(dest);
    entries[arch] = { relativePath, bytes: data.length, sha256: hash(data) };
  }
  writeJson(join(dirName, "manifest.json"), {
    formatVersion: EXECD_MANIFEST_VERSION,
    protocolVersion: run.hello.protocolVersion,
    helperVersion: run.hello.helperVersion,
    sourceSha256: run.source,
    targets: entries,
  });
  execdResource(dirName);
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

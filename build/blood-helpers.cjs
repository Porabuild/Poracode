// Shared by the preparer, signing steps and the standalone electron-builder stage.
// Enumerate fixed paths, never run or sign a path supplied by a manifest.
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { lstatSync, readFileSync, readdirSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

const directories = {
  credstore: "credstore",
  "usage-scanner": "wsl-helpers/usage-scanner",
  relay: "relay",
  "git-helper": "wsl-helpers/git-helper",
  "mcp-relay": "wsl-helpers/mcp-relay",
  execd: "execd",
};

function includeBlood(env = process.env, platform, arch) {
  // An unspecified Windows architecture means a dual-architecture stage.
  if ((platform === "win32" || platform === "win") && arch === "arm64") return false;
  return (
    env.PORACODE_INCLUDE_BLOOD_HELPERS === "1" ||
    (env.PORACODE_RELEASE_CHANNEL ?? env.PORACODE_CHANNEL) === "nightly"
  );
}

function layout(platform, arches) {
  assert(arches.length && arches.every((arch) => ["x64", "arm64"].includes(arch)));
  assert(["darwin", "linux", "win32"].includes(platform));
  // A native Windows ARM build must not run a helper reporting x64.
  if (platform === "win32") assert.deepEqual(arches, ["x64"]);
  return Object.entries(directories).map(([slot, dir]) => ({
    slot,
    dir,
    filename:
      (slot === "execd" ? "execd-v1" : "poracode-" + slot) + (platform === "win32" ? ".exe" : ""),
    targets:
      platform === "darwin" && slot !== "execd"
        ? ["darwin-universal"]
        : arches.map((arch) => platform + "-" + arch),
  }));
}

function fingerprint(path) {
  const stat = lstatSync(path);
  assert(
    stat.isFile() && stat.size > 0 && stat.size <= 64 * 1024 * 1024,
    "Invalid Blood binary: " + path,
  );
  return {
    bytes: stat.size,
    sha256: createHash("sha256").update(readFileSync(path)).digest("hex"),
  };
}

function verifyBlood(root, platform, arches, { refresh = false } = {}) {
  assert(lstatSync(root).isDirectory(), "Invalid Blood resource directory");
  const expected = [];
  const binaries = [];
  for (const { slot, dir, filename, targets } of layout(platform, arches)) {
    const manifestPath = join(root, dir, "manifest.json");
    expected.push(join(dir, "manifest.json"));
    assert(lstatSync(manifestPath).isFile(), "Missing Blood manifest: " + dir);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    const executor = slot === "execd";
    const records = executor ? manifest.targets : manifest.artifacts;
    assert.equal(typeof manifest.helperVersion, "string");
    if (executor) {
      assert.equal(manifest.formatVersion, 1);
      assert.match(manifest.sourceSha256, /^[a-f0-9]{64}$/u);
    } else {
      assert.equal(manifest.helper, "poracode-" + slot);
      assert.deepEqual([...manifest.targets].sort(), [...targets].sort());
    }
    assert.deepEqual(
      Object.keys(records).sort(),
      [...targets].sort(),
      "Wrong Blood targets for " + slot,
    );
    for (const target of targets) {
      expected.push(join(dir, target, filename));
      const path = join(root, dir, target, filename);
      const record = records[target];
      const contents = fingerprint(path);
      if (executor) assert.equal(record.relativePath, target + "/" + filename);
      if (refresh) Object.assign(record, contents);
      assert.equal(record.bytes, contents.bytes, "Wrong Blood size: " + path);
      assert.equal(record.sha256, contents.sha256, "Wrong Blood digest: " + path);
      binaries.push(path);
    }
    if (refresh) writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
  }
  const actual = readdirSync(root, { recursive: true }).filter((name) => {
    const entry = lstatSync(join(root, name));
    assert(!entry.isSymbolicLink(), "Linked Blood resource");
    return !entry.isDirectory();
  });
  assert.deepEqual(actual.sort(), expected.sort(), "Unexpected Blood resources");
  return binaries;
}
module.exports = { includeBlood, layout, fingerprint, verifyBlood };

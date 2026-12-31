// Shared by the preparer, signing steps and the standalone electron-builder stage.
// Enumerate fixed paths, never run or sign a path supplied by a manifest.
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { existsSync, lstatSync, readFileSync, readdirSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

const everywhere = ["darwin", "linux", "win32"];
const slots = [
  { slot: "credstore", dir: "credstore", platforms: everywhere },
  { slot: "usage-scanner", dir: "wsl-helpers/usage-scanner", platforms: everywhere },
  { slot: "relay", dir: "relay", platforms: everywhere },
  // Staged for qualification only. The Rust host retains its existing default.
  { slot: "computer-use", dir: "computer-use-helper", platforms: everywhere },
  // Staged for qualification only. The Rust host retains its existing default.
  {
    slot: "hostd",
    dir: "hostd",
    platforms: everywhere,
    winRoles: ["poracode-profile-owner", "poracode-shell-listener"],
  },
  { slot: "git-helper", dir: "wsl-helpers/git-helper", platforms: everywhere },
  { slot: "mcp-relay", dir: "wsl-helpers/mcp-relay", platforms: everywhere },
  { slot: "execd", dir: "execd", platforms: everywhere },
  { slot: "hook", dir: "wsl-helpers/hook", platforms: everywhere, wsl: true },
  { slot: "chrome-native-host", dir: "chrome-native-host", platforms: everywhere },
  { slot: "hostdb-writer", dir: "hostdb-writer", platforms: everywhere },
  { slot: "wslfs", dir: "wsl-helpers/wslfs", platforms: ["linux"], wsl: true },
  { slot: "wslexec", dir: "wsl-helpers/wslexec", platforms: ["linux"], wsl: true },
  { slot: "service-launcher", dir: "service-launcher", platforms: ["win32"] },
  { slot: "pty-job-owner", dir: "pty-job-owner", platforms: ["win32"] },
];
// The only CLI. Every package takes it from the same archives, also without the
// helpers above, and keeps it in resources/cli.
const cliSlot = { slot: "cli", dir: "cli", platforms: everywhere };
// Started without a console. The others are run by a hidden parent.
const windowsGui = new Set([
  "usage-scanner",
  "git-helper",
  "execd",
  "hook",
  "service-launcher",
  "pty-job-owner",
]);
// Windows desktop role executables staged next to poracode-hostd.exe run without a console.
const windowsGuiRoles = new Set(["poracode-profile-owner.exe", "poracode-shell-listener.exe"]);
// These manifests pin a path for each target instead of naming a helper.
const pinnedSlots = new Set(["execd", "service-launcher", "pty-job-owner"]);
const stems = { execd: "execd-v1", "service-launcher": "service-launcher-v1" };

function includeBlood(env = process.env, platform, arch) {
  // An unspecified Windows architecture means a dual-architecture stage.
  if ((platform === "win32" || platform === "win") && arch === "arm64") return false;
  return (
    env.PORACODE_INCLUDE_BLOOD_HELPERS === "1" ||
    (env.PORACODE_RELEASE_CHANNEL ?? env.PORACODE_CHANNEL) === "nightly"
  );
}

// `wsl` adds the Linux programs that a Windows host copies into a distribution.
function layout(platform, arches, wsl = false) {
  assert(arches.length && arches.every((arch) => ["x64", "arm64"].includes(arch)));
  assert(everywhere.includes(platform));
  // A native Windows ARM build must not run a helper reporting x64.
  if (platform === "win32") assert.deepEqual(arches, ["x64"]);
  else assert(!wsl, "Only a Windows package carries programs for WSL");
  return entries(slots, platform, arches, wsl);
}

const cliLayout = (platform, arches) => entries([cliSlot], platform, arches, false);

function entries(list, platform, arches, wsl) {
  return list
    .filter((entry) => entry.platforms.includes(platform) || (wsl && entry.wsl))
    .map((entry) => {
      const stem = stems[entry.slot] ?? "poracode-" + entry.slot;
      const own = !entry.platforms.includes(platform)
        ? []
        : platform === "darwin" && entry.slot !== "execd"
          ? ["darwin-universal"]
          : arches.map((arch) => platform + "-" + arch);
      const files = own.map((target) => ({
        target,
        filename: stem + (platform === "win32" ? ".exe" : ""),
      }));
      if (platform === "win32" && entry.winRoles)
        for (const role of entry.winRoles)
          files.push({ target: "win32-x64", filename: role + ".exe", role: true });
      if (wsl && entry.wsl)
        for (const target of ["linux-x64", "linux-arm64"]) files.push({ target, filename: stem });
      return { slot: entry.slot, dir: entry.dir, pinned: pinnedSlots.has(entry.slot), files };
    });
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

// A Windows package has either all programs for WSL or none.
function hasWsl(root) {
  return existsSync(join(root, "wsl-helpers/wslexec"));
}

// What a tree holds: the helpers, the CLI or both.
function contents(root, platform, arches) {
  const names = readdirSync(root);
  const cli = names.includes("cli");
  const helpers = !cli || names.length > 1;
  const wsl = platform === "win32" && hasWsl(root);
  return [
    ...(helpers ? layout(platform, arches, wsl) : []),
    ...(cli ? cliLayout(platform, arches) : []),
  ];
}

function verifyBlood(root, platform, arches, { refresh = false, requireHelpers = false } = {}) {
  assert(lstatSync(root).isDirectory(), "Invalid Blood resource directory");
  // Reject links before reading through a directory or refreshing a signed manifest.
  const actual = readdirSync(root, { recursive: true }).filter((name) => {
    const entry = lstatSync(join(root, name));
    assert(!entry.isSymbolicLink(), "Linked Blood resource");
    return !entry.isDirectory();
  });
  const inventory = contents(root, platform, arches);
  if (requireHelpers)
    assert(
      inventory.some(({ slot }) => slot === "hostd"),
      "Missing Blood helpers",
    );
  const expected = [];
  const binaries = [];
  for (const { slot, dir, pinned, files } of inventory) {
    const primaryFiles = files.filter(({ role }) => !role);
    const roleFiles = files.filter(({ role }) => role);
    const targets = primaryFiles.map(({ target }) => target);
    const manifestPath = join(root, dir, "manifest.json");
    expected.push(join(dir, "manifest.json"));
    const stat = lstatSync(manifestPath);
    assert(stat.isFile() && stat.size <= 65536, "Invalid Blood manifest: " + dir);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    const records = pinned ? manifest.targets : manifest.artifacts;
    assert.equal(typeof manifest.helperVersion, "string");
    if (pinned) {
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
    const verifyEntry = (target, filename, record, checkRelativePath) => {
      expected.push(join(dir, target, filename));
      const path = join(root, dir, target, filename);
      const current = fingerprint(path);
      if (pinned)
        assert(current.bytes <= 8 * 1024 * 1024, "Oversized pinned Blood binary: " + path);
      if (checkRelativePath || record.relativePath !== undefined)
        assert.equal(record.relativePath, target + "/" + filename);
      if (refresh) Object.assign(record, current);
      assert.equal(record.bytes, current.bytes, "Wrong Blood size: " + path);
      assert.equal(record.sha256, current.sha256, "Wrong Blood digest: " + path);
      binaries.push(path);
    };
    for (const { target, filename } of primaryFiles) {
      verifyEntry(target, filename, records[target], pinned);
    }
    if (roleFiles.length) {
      assert(
        manifest.roleArtifacts && typeof manifest.roleArtifacts === "object",
        "Missing Blood role artifacts for " + slot,
      );
      const roleKeys = roleFiles.map(({ target, filename }) => target + "/" + filename);
      assert.deepEqual(
        Object.keys(manifest.roleArtifacts).sort(),
        [...roleKeys].sort(),
        "Wrong Blood role artifacts for " + slot,
      );
      for (const { target, filename } of roleFiles) {
        verifyEntry(target, filename, manifest.roleArtifacts[target + "/" + filename], false);
      }
    } else {
      assert.equal(
        manifest.roleArtifacts,
        undefined,
        "Unexpected Blood role artifacts for " + slot,
      );
    }
    if (refresh) writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
  }
  assert.deepEqual(actual.sort(), expected.sort(), "Unexpected Blood resources");
  return binaries;
}
module.exports = {
  includeBlood,
  layout,
  cliLayout,
  contents,
  windowsGui,
  windowsGuiRoles,
  fingerprint,
  hasWsl,
  verifyBlood,
};

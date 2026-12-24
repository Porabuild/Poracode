import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  hostdScriptInputs,
  isCurrent,
  nativeSourceFingerprint,
} from "./lib/native-helper-prepare.mjs";
import {
  PREBUILD_HELPER_SPECS,
  PREBUILD_PACKAGE_SETS,
  buildCargoGroups,
  parseArgs,
  resolvePackageSet,
  runPrebuild,
  stagePrebuiltBinaries,
} from "./prebuild-native-workspace.mjs";

void test("prebuild helper specs align with native workspace Cargo manifests and prepare scripts", async () => {
  const workspaceCargo = await readFile(new URL("../native/Cargo.toml", import.meta.url), "utf8");
  for (const [key, spec] of Object.entries(PREBUILD_HELPER_SPECS)) {
    assert.equal(spec.packageName, key);
    await readFile(new URL(`./${spec.scriptName}.mjs`, import.meta.url), "utf8");
    const crateMatch = [...workspaceCargo.matchAll(/"([^"]+)"/gu)].map((m) => m[1]);
    assert.ok(
      crateMatch.some(
        (member) =>
          spec.packageName.includes(member.replace(/^poracode-/u, "")) ||
          member === "computer-use-helper" ||
          member === "relay-server" ||
          member === "crates/poracode-forge-http",
      ),
      `expected workspace member for ${spec.packageName}`,
    );
  }
  for (const [setName, members] of Object.entries(PREBUILD_PACKAGE_SETS)) {
    assert.ok(members.length > 0, `${setName} must not be empty`);
    for (const member of members) {
      assert.ok(PREBUILD_HELPER_SPECS[member], `${setName} references unknown helper ${member}`);
    }
  }
});

void test("buildCargoGroups batches Unix into one invocation and separates Windows MSVC CRT configs", () => {
  const winSpecs = resolvePackageSet("desktop-win-x64");
  const winGroups = buildCargoGroups(winSpecs, "x86_64-pc-windows-msvc");
  assert.equal(winGroups.length, 2);
  assert.equal(winGroups[0].configPath, "hostd/.cargo/config.toml");
  assert.ok(winGroups[0].specs.every((s) => s.crtStaticOnWinMsvc));
  assert.equal(winGroups[1].configPath, null);
  assert.ok(winGroups[1].specs.every((s) => !s.crtStaticOnWinMsvc));
  assert.equal(winGroups[0].specs.length + winGroups[1].specs.length, winSpecs.length);

  for (const triple of [
    "x86_64-apple-darwin",
    "aarch64-apple-darwin",
    "x86_64-unknown-linux-musl",
    "aarch64-unknown-linux-musl",
  ]) {
    const linuxSpecs = resolvePackageSet("desktop-linux");
    const groups = buildCargoGroups(linuxSpecs, triple);
    assert.equal(groups.length, 1);
    assert.equal(groups[0].configPath, null);
    assert.equal(groups[0].specs.length, linuxSpecs.length);
  }
});

void test("parseArgs parses sets, repeatable/csv targets, export, and staging options", () => {
  const parsed = parseArgs([
    "--set=desktop-mac",
    "--target",
    "x86_64-apple-darwin",
    "--targets=aarch64-apple-darwin",
    "--profile",
    "ci-release",
    "--export-dir",
    "tmp/out",
  ]);
  assert.equal(parsed.set, "desktop-mac");
  assert.deepEqual(parsed.targets, ["x86_64-apple-darwin", "aarch64-apple-darwin"]);
  assert.equal(parsed.profile, "ci-release");
  assert.equal(parsed.exportDir, "tmp/out");
});

void test("stagePrebuiltBinaries copies binaries, records valid freshness, and rejects missing files", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "prebuild-stage-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  await mkdir(join(root, "native", "hostd", "src"), { recursive: true });
  await mkdir(join(root, "native", "target"), { recursive: true });
  await mkdir(join(root, "scripts", "lib"), { recursive: true });
  await mkdir(join(root, "src", "shared", "remote", "protocol"), { recursive: true });
  await mkdir(join(root, "protocol", "remote", "v3", "fixtures"), { recursive: true });
  await mkdir(join(root, "prebuilt"), { recursive: true });

  await writeFile(join(root, "native", "Cargo.toml"), '[workspace]\nmembers = ["hostd"]\n');
  await writeFile(join(root, "native", "hostd", "src", "main.rs"), "fn main() {}\n");
  await cp(
    new URL("./lib/native-helper-prepare.mjs", import.meta.url),
    join(root, "scripts", "lib", "native-helper-prepare.mjs"),
  );
  await writeFile(join(root, "scripts", "prepare-hostd.mjs"), "// spec\n");
  for (const path of hostdScriptInputs(root)) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "fixture\n");
  }
  await writeFile(join(root, "prebuilt", "poracode-hostd.exe"), "hostd-bytes");
  await writeFile(join(root, "prebuilt", "poracode-profile-owner.exe"), "profile");
  await writeFile(join(root, "prebuilt", "poracode-shell-listener.exe"), "listeners");

  const specs = [PREBUILD_HELPER_SPECS["poracode-hostd"]];
  stagePrebuiltBinaries({
    repoRoot: root,
    specs,
    stageFrom: "prebuilt",
    stageTargetId: "win32-arm64",
    profile: "release",
    targetDirectory: join(root, "native", "target"),
  });

  const staged = join(root, "resources", "hostd", "win32-arm64", "poracode-hostd.exe");
  assert.equal(await readFile(staged, "utf8"), "hostd-bytes");
  assert.equal(await readFile(join(staged, "../poracode-profile-owner.exe"), "utf8"), "profile");
  assert.equal(await readFile(join(staged, "../poracode-shell-listener.exe"), "utf8"), "listeners");

  const fp = nativeSourceFingerprint(
    join(root, "native"),
    [
      join(root, "scripts", "lib", "native-helper-prepare.mjs"),
      join(root, "scripts", "prepare-hostd.mjs"),
      ...hostdScriptInputs(root),
    ],
    join(root, "native", "target"),
  );
  assert.equal(isCurrent(staged, fp, join(root, "native", "target"), "release"), true);
  await writeFile(hostdScriptInputs(root)[0], "changed\n");
  const changed = nativeSourceFingerprint(
    join(root, "native"),
    [
      join(root, "scripts", "lib", "native-helper-prepare.mjs"),
      join(root, "scripts", "prepare-hostd.mjs"),
      ...hostdScriptInputs(root),
    ],
    join(root, "native", "target"),
  );
  assert.notEqual(changed, fp);
  assert.equal(isCurrent(staged, changed, join(root, "native", "target"), "release"), false);

  assert.throws(
    () =>
      stagePrebuiltBinaries({
        repoRoot: root,
        specs: [PREBUILD_HELPER_SPECS["poracode-credstore"]],
        stageFrom: "prebuilt",
        stageTargetId: "win32-arm64",
        profile: "release",
        targetDirectory: join(root, "native", "target"),
      }),
    /Missing or empty prebuilt binary/u,
  );
});

void test("fast server builds stage the batch for prepare without marking release helpers current", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "prebuild-server-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const native = join(root, "native");
  const target = join(native, "target");
  const driver = join(root, "scripts", "lib", "native-helper-prepare.mjs");
  await mkdir(join(root, "scripts", "lib"), { recursive: true });
  await mkdir(join(root, "src", "shared", "remote", "protocol"), { recursive: true });
  await mkdir(join(root, "protocol", "remote", "v3", "fixtures"), { recursive: true });
  await writeFile(driver, "driver");
  for (const path of hostdScriptInputs(root)) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "fixture");
  }
  const specs = resolvePackageSet("server-host");
  for (const spec of specs)
    await writeFile(join(root, "scripts", spec.scriptName + ".mjs"), "spec");

  const spawn = t.mock.method(childProcess, "spawnSync", () => ({
    status: 0,
    stdout: JSON.stringify({ target_directory: target }),
  }));
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
  });
  for (const [triple, id, ext] of [
    ["x86_64-pc-windows-msvc", "win32-x64", ".exe"],
    ["x86_64-unknown-linux-musl", "linux-x64", ""],
    ["aarch64-apple-darwin", "darwin-universal", ""],
  ]) {
    const output = join(target, triple, "ci-release");
    await mkdir(output, { recursive: true });
    for (const spec of specs) await writeFile(join(output, spec.binaryName + ext), spec.binaryName);
    if (ext === ".exe") {
      await writeFile(join(output, "poracode-profile-owner.exe"), "profile");
      await writeFile(join(output, "poracode-shell-listener.exe"), "listeners");
    }
    runPrebuild(
      parseArgs(["--set", "server-host", "--target", triple, "--profile", "ci-release"]),
      {
        repoRoot: root,
      },
    );
    for (const spec of specs) {
      const staged = join(root, spec.resourcesRelDir, id, spec.binaryName + ext);
      const inputs = [driver, join(root, "scripts", spec.scriptName + ".mjs")];
      if (spec.scriptName === "prepare-hostd") inputs.push(...hostdScriptInputs(root));
      const fingerprint = nativeSourceFingerprint(native, inputs, target);
      const macHostArchOnly = id === "darwin-universal";
      assert.equal(isCurrent(staged, fingerprint, target, "ci-release", { macHostArchOnly }), true);
      assert.equal(isCurrent(staged, fingerprint, target, "release"), false);
      if (macHostArchOnly)
        assert.equal(isCurrent(staged, fingerprint, target, "ci-release"), false);
    }
  }
});

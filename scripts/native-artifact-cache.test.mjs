import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  nativeArtifactCacheRoot,
  openNativeArtifactCache,
  pruneNativeArtifacts,
} from "./lib/native-artifact-cache.mjs";
import {
  helperFingerprint,
  helperSourceInputs,
  launcherBuilds,
  ownsCargoTarget,
  undeclaredBuildInputs,
} from "./lib/native-helper-prepare.mjs";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

function temporary(t) {
  const root = mkdtempSync(join(tmpdir(), "native-artifact-cache-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function write(path, content) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
  return path;
}

/** `app` links `shared`, tests with `helper`, and `other` is unrelated. */
function workspace(root) {
  const native = join(root, "native");
  for (const name of ["app", "shared", "helper", "other"]) {
    write(join(native, name, "Cargo.toml"), name);
    write(join(native, name, "src", "lib.rs"), name);
  }
  write(join(native, "app", "tests", "it.rs"), "test");
  write(join(native, "Cargo.toml"), "workspace");
  write(join(native, "Cargo.lock"), "lock");
  write(join(root, "scripts", "prepare-app.mjs"), "script");
  write(join(root, "scripts", "lib", "native-helper-prepare.mjs"), "driver");
  const pkg = (name, dependencies = []) => ({
    name,
    manifest_path: join(native, name, "Cargo.toml"),
    dependencies,
  });
  const packages = [
    pkg("app", [
      { name: "shared", path: join(native, "shared"), kind: null },
      { name: "helper", path: join(native, "helper"), kind: "dev" },
      { name: "serde", kind: null },
    ]),
    pkg("shared"),
    pkg("helper"),
    pkg("other"),
  ];
  return { native, packages };
}

void test("another checkout reuses a verified build and a changed key misses", (t) => {
  const root = temporary(t);
  const file = write(join(root, "out", "helper.exe"), "binary");
  const env = { CARGO_HOME: join(root, "cargo") };
  const cache = openNativeArtifactCache(root, { env, root: join(root, "cache") });
  assert.equal(cache.lookup(["helper", "a"], ["helper.exe"]), null);
  assert.equal(cache.store(["helper", "a"], [file]), true);

  const [cached] = cache.lookup(["helper", "a"], ["helper.exe"]);
  assert.equal(readFileSync(cached, "utf8"), "binary");
  assert.equal(cache.lookup(["helper", "b"], ["helper.exe"]), null);
  assert.equal(cache.lookup(["helper", "a"], ["missing.exe"]), null);
  for (const setting of [{ RUSTFLAGS: "-C debuginfo=0" }, { RUSTUP_TOOLCHAIN: "nightly" }]) {
    const other = openNativeArtifactCache(root, {
      env: { ...env, ...setting },
      root: join(root, "cache"),
    });
    assert.equal(other.lookup(["helper", "a"], ["helper.exe"]), null);
  }

  const entry = join(cached, "..", "entry.json");
  const current = readFileSync(entry, "utf8");
  writeFileSync(entry, JSON.stringify({ ...JSON.parse(current), formatVersion: 2 }));
  assert.equal(cache.lookup(["helper", "a"], ["helper.exe"]), null, "another format is a miss");
  writeFileSync(entry, current);

  writeFileSync(cached, "damaged");
  assert.equal(cache.lookup(["helper", "a"], ["helper.exe"]), null, "digest is checked");
  assert.equal(cache.store(["helper", "a"], [file]), true, "a damaged entry is replaced");
  assert.ok(cache.lookup(["helper", "a"], ["helper.exe"]));
});

void test("CI, release builds and an explicit opt-out never share", () => {
  const path = join(tmpdir(), "cache");
  const root = (env) => nativeArtifactCacheRoot(process.cwd(), env);
  assert.equal(root({ PORACODE_NATIVE_ARTIFACT_CACHE: path }), path);
  assert.equal(root({ PORACODE_NATIVE_ARTIFACT_CACHE: path, CI: "true" }), null);
  assert.equal(root({ PORACODE_NATIVE_ARTIFACT_CACHE: path, PORACODE_RELEASE_BUILD: "1" }), null);
  assert.equal(root({ PORACODE_NATIVE_ARTIFACT_CACHE: "0" }), null);
});

void test("pruning drops idle entries, then the least recently used above the limit", (t) => {
  const root = temporary(t);
  const now = Date.now();
  const [inUse, recent, older, idle] = ["a", "b", "c", "d"].map((digit) => digit.repeat(64));
  for (const [name, age] of [
    [inUse, MINUTE],
    [recent, 60 * MINUTE],
    [older, 120 * MINUTE],
    [idle, 20 * DAY],
  ]) {
    write(join(root, name, "binary"), "x".repeat(1000));
    const entry = write(join(root, name, "entry.json"), "{}");
    utimesSync(entry, new Date(now - age), new Date(now - age));
  }
  const unrelated = join(root, "projects");
  write(join(unrelated, "work"), "x".repeat(5000));
  utimesSync(unrelated, new Date(now - 90 * DAY), new Date(now - 90 * DAY));
  pruneNativeArtifacts(root, { now, maxBytes: 2500 });
  assert.deepEqual(readdirSync(root).sort(), [inUse, recent, "projects"]);
});

void test("a helper fingerprint covers only the crates that reach its binary", (t) => {
  const root = temporary(t);
  const { native, packages } = workspace(root);
  const fingerprint = () =>
    helperFingerprint({
      repoRoot: root,
      scriptName: "prepare-app",
      binaryName: "app",
      targetDirectory: join(native, "target"),
      packages,
      env: {},
    });
  const first = fingerprint();
  for (const path of ["other/src/lib.rs", "helper/src/lib.rs", "app/tests/it.rs"])
    writeFileSync(join(native, path), "changed");
  assert.equal(fingerprint(), first);
  let previous = first;
  for (const path of ["app/src/lib.rs", "shared/src/lib.rs", "Cargo.lock", "Cargo.toml"]) {
    writeFileSync(join(native, path), "changed");
    assert.notEqual(fingerprint(), previous, path);
    previous = fingerprint();
  }
  assert.equal(helperSourceInputs(native, packages, "unknown"), null);
  assert.equal(helperSourceInputs(native, undefined, "app"), null);
});

void test("a build that read an unlisted checkout file is reported", (t) => {
  const root = temporary(t);
  const { native, packages } = workspace(root);
  const binary = join(native, "target", "release", "app.exe");
  const ctx = {
    repoRoot: root,
    scriptName: "prepare-app",
    binaryName: "app",
    targetDirectory: join(native, "target"),
    packages,
  };
  assert.equal(undeclaredBuildInputs(ctx, binary).length, 1, "missing dependency information");
  const escape = (path) => path.replaceAll(" ", "\\ ");
  const listed = join(native, "app", "src", "lib.rs");
  const unlisted = write(join(root, "resources", "catalog.json"), "{}");
  const depInfo = join(native, "target", "release", "app.d");
  write(depInfo, `${escape(binary)}: ${escape(listed)}\n`);
  assert.deepEqual(undeclaredBuildInputs(ctx, binary), []);
  write(depInfo, `${escape(binary)}: ${escape(listed)} ${escape(unlisted)}\n`);
  assert.deepEqual(undeclaredBuildInputs(ctx, binary), [unlisted]);
});

void test("only a target directory inside the checkout may publish builds", (t) => {
  const root = temporary(t);
  const native = join(root, "native");
  assert.equal(ownsCargoTarget(root, join(native, "target")), true);
  assert.equal(ownsCargoTarget(root, join(root, "..", "shared-target")), false);
  // Sessions of one checkout share a build directory and keep source file times.
  assert.equal(ownsCargoTarget(join(root, "session"), join(native, "target", "smoke")), false);
});

void test("a launcher compiled in one checkout is restored in the next", (t) => {
  const root = temporary(t);
  const env = { CARGO_HOME: root, PORACODE_NATIVE_ARTIFACT_CACHE: join(root, "cache") };
  const open = (enabled = true) =>
    launcherBuilds({ repoRoot: root, name: "launcher", sourceSha256: "abc", enabled, env });
  const compiled = join(root, "one", "launcher.exe");
  const first = open();
  assert.equal(first.restore("win32-x64", compiled), false);
  write(compiled, "binary");
  first.compiled("win32-x64", compiled);
  first.share([]);
  assert.equal(open().restore("win32-x64", compiled), false, "rejected output is not shared");
  first.share(["win32-x64"]);

  const restored = join(root, "two", "launcher.exe");
  assert.equal(open().restore("win32-x64", restored), true);
  assert.equal(readFileSync(restored, "utf8"), "binary");
  const partial = join(root, "partial", "launcher.exe");
  const pairs = [
    ["win32-x64", partial],
    ["win32-arm64", join(root, "partial-arm64", "launcher.exe")],
  ];
  assert.equal(open().restoreAll(pairs), false);
  assert.equal(existsSync(partial), false, "an incomplete set copies nothing");
  assert.equal(open().restoreAll(pairs.slice(0, 1)), true);
  assert.equal(open(false).restore("win32-x64", join(root, "three", "launcher.exe")), false);
  assert.equal(existsSync(join(root, "three")), false);
});

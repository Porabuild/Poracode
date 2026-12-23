import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { registryPackages, seedNativeBuild } from "./lib/native-build-seed.mjs";
import { shouldSkipClean } from "./lib/native-helper-prepare.mjs";

const LOCK = `version = 4

[[package]]
name = "poracode-hostd"
version = "0.1.0"

[[package]]
name = "serde"
version = "1.0.0"
source = "registry+https://github.com/rust-lang/crates.io-index"
`;
const BUILT_AT = new Date("2026-01-02T03:04:05Z");

function write(path, text = "") {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function checkout(root, name, { toolchain = "1.100.1", units = [], builtAt = BUILT_AT } = {}) {
  const native = join(root, name, "native");
  write(join(native, "rust-toolchain.toml"), toolchain);
  write(join(native, "Cargo.lock"), LOCK);
  for (const unit of units) {
    for (const part of ["fingerprint", "out"]) {
      write(join(native, "target", unit, part, "artifact"), name);
      utimesSync(join(native, "target", unit, part, "artifact"), builtAt, builtAt);
      utimesSync(join(native, "target", unit, part), builtAt, builtAt);
    }
    utimesSync(join(native, "target", unit), builtAt, builtAt);
  }
  return native;
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "native-build-seed-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const UNITS = [
  "debug/build/serde/aaaa",
  "debug/build/poracode-hostd/bbbb",
  "smoke/x86_64-pc-windows-msvc/ci-release/build/serde/cccc",
];

void test("reads only registry packages from the lockfile", () => {
  assert.deepEqual([...registryPackages(LOCK)], ["serde"]);
  assert.deepEqual([...registryPackages(LOCK.replaceAll("\n", "\r\n"))], ["serde"]);
});

void test("seeds every profile with third-party crates and never workspace crates", (t) => {
  const root = fixture(t);
  const donor = checkout(root, "donor", { units: UNITS });
  const native = checkout(root, "fresh");

  assert.deepEqual(seedNativeBuild(native, { env: {}, roots: [donor, native] }), {
    donor,
    units: 2,
  });
  const copied = join(native, "target", "debug/build/serde/aaaa/out/artifact");
  assert.equal(readFileSync(copied, "utf8"), "donor");
  assert.equal(statSync(copied).mtimeMs, BUILT_AT.getTime(), "Cargo compares file times");
  assert.deepEqual(readdirSync(join(native, "target", "debug", "build")), ["serde"]);
  assert.ok(existsSync(join(native, "target", UNITS[2], "fingerprint", "artifact")));
  assert.deepEqual(readdirSync(join(root, "fresh", "tmp")), [], "no staging directory remains");
  assert.equal(seedNativeBuild(native, { env: {}, roots: [donor] }), null, "seeds only once");
});

void test("seeds a nested build directory in a checkout that already has a target", (t) => {
  const root = fixture(t);
  const donor = checkout(root, "donor", { units: UNITS });
  const native = checkout(root, "warm", { units: [UNITS[0]] });
  const options = { directory: join("target", "smoke"), env: {}, roots: [donor] };

  assert.equal(seedNativeBuild(native, options).units, 1);
  assert.ok(existsSync(join(native, "target", UNITS[2], "fingerprint", "artifact")));
  assert.equal(
    readFileSync(join(native, "target", UNITS[0], "out", "artifact"), "utf8"),
    "warm",
    "the checkout's own build stays untouched",
  );
});

void test("skips CI, other toolchains and units that are still being written", (t) => {
  const root = fixture(t);
  const donor = checkout(root, "donor", { units: UNITS });
  const other = checkout(root, "other", { units: UNITS, toolchain: "1.99.1" });
  const busy = checkout(root, "busy", { units: UNITS, builtAt: new Date() });
  const native = checkout(root, "fresh");

  assert.equal(seedNativeBuild(native, { env: { CI: "true" }, roots: [donor] }), null);
  assert.equal(seedNativeBuild(native, { env: {}, roots: [other] }), null);
  assert.equal(seedNativeBuild(native, { env: {}, roots: [busy] }), null);
  assert.equal(existsSync(join(native, "target")), false);
});

void test("an unreadable donor never fails the build that asked for seeding", (t) => {
  t.mock.method(console, "warn", () => {});
  const root = fixture(t);
  const donor = checkout(root, "donor");
  write(join(donor, "target"), "not a directory");
  assert.equal(seedNativeBuild(checkout(root, "fresh"), { env: {}, roots: [donor] }), null);
  assert.equal(console.warn.mock.callCount(), 1);
});

void test("keeps incremental output for fast local builds and cleans packaging builds", () => {
  assert.equal(shouldSkipClean({}, "ci-release"), true);
  assert.equal(shouldSkipClean({}, "dev"), true);
  assert.equal(shouldSkipClean({}, "release"), false);
  assert.equal(shouldSkipClean({ CI: "true" }, "ci-release"), false);
  assert.equal(shouldSkipClean({ PORACODE_NATIVE_SKIP_CLEAN: "0" }, "ci-release"), false);
  assert.equal(shouldSkipClean({ PORACODE_NATIVE_SKIP_CLEAN: "1" }, "release"), true);
});

void test("builds each checkout's own sources when worktrees share a target directory", (t) => {
  const root = fixture(t);
  const config = readFileSync(new URL("../native/.cargo/config.toml", import.meta.url), "utf8");
  const env = { ...process.env, CARGO_TARGET_DIR: join(root, "shared") };
  delete env.CARGO_BUILD_BUILD_DIR;
  const checkouts = ["first", "second"].map((name) => {
    const workspace = join(root, name, "native");
    mkdirSync(join(workspace, ".cargo"), { recursive: true });
    mkdirSync(join(workspace, "src"));
    writeFileSync(join(workspace, ".cargo", "config.toml"), config);
    writeFileSync(
      join(workspace, "Cargo.toml"),
      '[package]\nname = "isolation-fixture"\nversion = "0.1.0"\nedition = "2024"\n[workspace]\n',
    );
    writeFileSync(join(workspace, "src", "main.rs"), `fn main() { print!("${name}"); }\n`);
    return { name, workspace };
  });
  // Every source predates the first build, so shared intermediates look fresh.
  for (const { name, workspace } of checkouts) {
    const output = execFileSync("cargo", ["run", "--quiet", "--offline"], {
      cwd: workspace,
      env,
      encoding: "utf8",
    });
    assert.equal(output, name);
  }
});

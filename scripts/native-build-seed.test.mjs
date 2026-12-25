import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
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
import {
  PRUNE_INTERVAL_MS,
  PRUNE_MAX_AGE_MS,
  PRUNE_WAVE_WINDOW_MS,
  pruneStaleNativeBuild,
  registryPackages,
  seedNativeBuild,
  workspacePackages,
} from "./lib/native-build-seed.mjs";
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
  assert.deepEqual([...workspacePackages(LOCK)], ["poracode-hostd"]);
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

void test("prunes superseded units per target kind while preserving active build scripts, lib, incremental sessions, and registry crates", (t) => {
  const root = fixture(t);
  const now = new Date("2026-01-10T12:00:00Z").getTime();
  const day0Old = new Date(now - PRUNE_MAX_AGE_MS - 3_600_000);
  const day0Active = new Date(now - PRUNE_MAX_AGE_MS - 1_000_000);
  const day0WaveSibling = new Date(day0Active.getTime() - PRUNE_WAVE_WINDOW_MS + 60_000);
  const day3Recent = new Date(now - 3_600_000);

  const native = checkout(root, "ws", {
    units: ["debug/build/serde/reg-old"],
    builtAt: day0Old,
  });

  const writeUnit = (
    relUnit,
    targetKey,
    at,
    { profile = 1001, features = "[]", clippy = false } = {},
  ) => {
    const fpDir = join(native, "target", relUnit, "fingerprint");
    const fpFile = join(fpDir, `${targetKey}.json`);
    const outFile = join(native, "target", relUnit, "out", "artifact");
    write(fpFile, JSON.stringify({ profile, features }));
    if (clippy) write(join(fpDir, `dep-${targetKey}`), "CLIPPY_ARGS=1");
    write(outFile, "bin");
    const paths = [
      fpFile,
      ...(clippy ? [join(fpDir, `dep-${targetKey}`)] : []),
      fpDir,
      outFile,
      dirname(outFile),
      join(native, "target", relUnit),
    ];
    for (const p of paths) utimesSync(p, at, at);
  };

  const writeInc = (relSession, at) => {
    const file = join(native, "target", relSession, "s-1", "dep-graph.bin");
    write(file, "inc");
    for (const p of [file, dirname(file), join(native, "target", relSession)]) {
      utimesSync(p, at, at);
    }
  };

  // Day-0 active build scripts, active build lib + wave sibling + clippy lib +
  // feature-flag lib + integration test, plus superseded Day-0 build lib hash
  // and a Day-3 bin-only edit (must NOT evict Day-0 build scripts, clippy, features, or active lib!).
  writeUnit("debug/build/poracode-hostd/bs-hash", "build-script-build-script-build", day0Old);
  writeUnit("debug/build/poracode-hostd/rbs-hash", "run-build-script-build-script-build", day0Old);
  writeUnit("debug/build/poracode-hostd/lib-old", "lib-poracode_hostd", day0Old);
  writeUnit("debug/build/poracode-hostd/lib-cur-a", "lib-poracode_hostd", day0Active);
  writeUnit("debug/build/poracode-hostd/lib-cur-b", "lib-poracode_hostd", day0WaveSibling);
  writeUnit("debug/build/poracode-hostd/lib-clippy", "lib-poracode_hostd", day0Old, {
    profile: 2002,
    clippy: true,
  });
  writeUnit("debug/build/poracode-hostd/lib-feat", "lib-poracode_hostd", day0Old, {
    features: '["windows-desktop"]',
  });
  writeUnit("debug/build/poracode-hostd/bin-cur", "bin-poracode-hostd", day3Recent);
  writeUnit("debug/build/poracode-hostd/int-cur", "test-integration-test-integration", day0Active);
  // Orphan unit without fingerprint/ must be ignored safely.
  const orphanFile = join(native, "target/debug/build/poracode-hostd/orphan-hash/out/empty");
  write(orphanFile, "");
  for (const p of [orphanFile, dirname(orphanFile), dirname(dirname(orphanFile))])
    utimesSync(p, day0Old, day0Old);

  // Nested smoke output directory with superseded + recent bin hashes.
  writeUnit(
    "smoke/aarch64-apple-darwin/ci-release/build/poracode-hostd/smoke-old",
    "bin-poracode-hostd",
    day0Old,
  );
  writeUnit(
    "smoke/aarch64-apple-darwin/ci-release/build/poracode-hostd/smoke-new",
    "bin-poracode-hostd",
    day3Recent,
  );

  // Incremental sessions: 4 active poracode_hostd target buckets (lib, lib-clippy, lib-feat, bin)
  // + 1 active integration bucket -> keep 4 newest poracode_hostd and 1 newest integration,
  // prune only the superseded 5th poracode_hostd and 2nd integration session.
  writeInc("debug/incremental/poracode_hostd-old111", day0Old);
  writeInc("debug/incremental/poracode_hostd-lib222", day0Active);
  writeInc("debug/incremental/poracode_hostd-clippy333", day0Active);
  writeInc("debug/incremental/poracode_hostd-feat444", day0Active);
  writeInc("debug/incremental/poracode_hostd-bin555", day3Recent);
  writeInc("debug/incremental/integration-old111", day0Old);
  writeInc("debug/incremental/integration-cur222", day0Active);
  writeInc("debug/incremental/serde-old999", day0Old);

  const result = pruneStaleNativeBuild(native, { env: {}, now });
  assert.deepEqual(result, { removedUnits: 2, removedIncremental: 2 });

  // Active Day-0 build scripts, lib wave, clippy, feature variant, and integration survive.
  assert.equal(existsSync(join(native, "target/debug/build/poracode-hostd/bs-hash")), true);
  assert.equal(existsSync(join(native, "target/debug/build/poracode-hostd/rbs-hash")), true);
  assert.equal(existsSync(join(native, "target/debug/build/poracode-hostd/lib-cur-a")), true);
  assert.equal(existsSync(join(native, "target/debug/build/poracode-hostd/lib-cur-b")), true);
  assert.equal(existsSync(join(native, "target/debug/build/poracode-hostd/lib-clippy")), true);
  assert.equal(existsSync(join(native, "target/debug/build/poracode-hostd/lib-feat")), true);
  assert.equal(existsSync(join(native, "target/debug/build/poracode-hostd/bin-cur")), true);
  assert.equal(existsSync(join(native, "target/debug/build/poracode-hostd/int-cur")), true);
  assert.equal(existsSync(join(native, "target/debug/build/poracode-hostd/orphan-hash")), true);
  // Only superseded hashes of the exact same target/mode/feature bucket are removed.
  assert.equal(existsSync(join(native, "target/debug/build/poracode-hostd/lib-old")), false);
  assert.equal(
    existsSync(
      join(native, "target/smoke/aarch64-apple-darwin/ci-release/build/poracode-hostd/smoke-old"),
    ),
    false,
  );
  assert.equal(
    existsSync(
      join(native, "target/smoke/aarch64-apple-darwin/ci-release/build/poracode-hostd/smoke-new"),
    ),
    true,
  );
  // CoW-shared registry crates never pruned.
  assert.equal(existsSync(join(native, "target/debug/build/serde/reg-old")), true);
  // All 4 active poracode_hostd sessions + active integration session survive; superseded ones removed.
  assert.equal(existsSync(join(native, "target/debug/incremental/poracode_hostd-old111")), false);
  assert.equal(existsSync(join(native, "target/debug/incremental/poracode_hostd-lib222")), true);
  assert.equal(existsSync(join(native, "target/debug/incremental/poracode_hostd-clippy333")), true);
  assert.equal(existsSync(join(native, "target/debug/incremental/poracode_hostd-feat444")), true);
  assert.equal(existsSync(join(native, "target/debug/incremental/poracode_hostd-bin555")), true);
  assert.equal(existsSync(join(native, "target/debug/incremental/integration-old111")), false);
  assert.equal(existsSync(join(native, "target/debug/incremental/integration-cur222")), true);
  assert.equal(existsSync(join(native, "target/debug/incremental/serde-old999")), true);

  // Throttled within PRUNE_INTERVAL_MS; runs again once interval elapses.
  assert.equal(pruneStaleNativeBuild(native, { env: {}, now: now + 60_000 }), null);
  assert.deepEqual(pruneStaleNativeBuild(native, { env: {}, now: now + PRUNE_INTERVAL_MS }), {
    removedUnits: 0,
    removedIncremental: 0,
  });
});

void test("prune skips CI, opt-out env, and crates touched by an active build", (t) => {
  const root = fixture(t);
  const now = new Date("2026-01-10T12:00:00Z").getTime();
  const oldTime = new Date(now - PRUNE_MAX_AGE_MS - 3_600_000);
  const activeTime = new Date(now - 5_000);
  const native = checkout(root, "active");

  const writeFp = (rel, at) => {
    const file = join(native, "target", rel);
    write(file, "{}");
    utimesSync(file, at, at);
    utimesSync(dirname(file), at, at);
    utimesSync(dirname(dirname(file)), at, at);
  };
  writeFp("debug/build/poracode-hostd/old-hash/fingerprint/lib-poracode_hostd.json", oldTime);
  writeFp("debug/build/poracode-hostd/live-hash/fingerprint/lib-poracode_hostd.json", activeTime);
  // Also ensure active build protects that crate's incremental sessions.
  const oldInc = join(native, "target/debug/incremental/poracode_hostd-old/s-1/dep-graph.bin");
  const curInc = join(native, "target/debug/incremental/poracode_hostd-cur/s-1/dep-graph.bin");
  write(oldInc, "x");
  write(curInc, "y");
  for (const p of [oldInc, dirname(oldInc), dirname(dirname(oldInc))])
    utimesSync(p, oldTime, oldTime);
  for (const p of [curInc, dirname(curInc), dirname(dirname(curInc))])
    utimesSync(p, new Date(now - 3_600_000), new Date(now - 3_600_000));

  assert.equal(pruneStaleNativeBuild(native, { env: { CI: "true" }, now }), null);
  assert.equal(pruneStaleNativeBuild(native, { env: { PORACODE_NATIVE_PRUNE: "0" }, now }), null);
  assert.deepEqual(pruneStaleNativeBuild(native, { env: {}, now }), {
    removedUnits: 0,
    removedIncremental: 0,
  });
  assert.equal(existsSync(join(native, "target/debug/build/poracode-hostd/old-hash")), true);
  assert.equal(existsSync(join(native, "target/debug/incremental/poracode_hostd-old")), true);
  assert.equal(existsSync(join(native, "target/.poracode-prune-stamp")), true);
});

void test(
  "prune continues past an unremovable entry and still writes its throttle stamp",
  { skip: process.platform === "win32" || process.getuid?.() === 0 },
  (t) => {
    const root = fixture(t);
    const now = new Date("2026-01-10T12:00:00Z").getTime();
    const oldTime = new Date(now - PRUNE_MAX_AGE_MS - 3_600_000);
    const recentTime = new Date(now - 3_600_000);
    const native = checkout(root, "resilience");

    const writeFp = (rel, at) => {
      const file = join(native, "target", rel);
      write(file, "{}");
      for (const p of [file, dirname(file), dirname(dirname(file))]) utimesSync(p, at, at);
    };
    writeFp("debug/build/poracode-hostd/locked-old/fingerprint/lib-poracode_hostd.json", oldTime);
    writeFp("debug/build/poracode-hostd/cur/fingerprint/lib-poracode_hostd.json", recentTime);
    const lockedChild = join(native, "target/debug/build/poracode-hostd/locked-old/out/file");
    write(lockedChild, "x");
    const lockedOutDir = dirname(lockedChild);

    // Second output directory must still be pruned even though the first failed rmSync.
    writeFp("ci-release/build/poracode-hostd/old-ci/fingerprint/bin-poracode-hostd.json", oldTime);
    writeFp(
      "ci-release/build/poracode-hostd/cur-ci/fingerprint/bin-poracode-hostd.json",
      recentTime,
    );

    chmodSync(lockedOutDir, 0o555);
    try {
      const result = pruneStaleNativeBuild(native, { env: {}, now });
      assert.deepEqual(result, { removedUnits: 1, removedIncremental: 0 });
      assert.equal(
        existsSync(join(native, "target/ci-release/build/poracode-hostd/old-ci")),
        false,
      );
      assert.equal(existsSync(join(native, "target/.poracode-prune-stamp")), true);
    } finally {
      chmodSync(lockedOutDir, 0o755);
    }
  },
);

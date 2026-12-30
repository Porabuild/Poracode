import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import bloodFrontend from "../build/blood-frontend.cjs";
import {
  checkBloodFrontend,
  main,
  parseArgs,
  resolveSourcePath,
  stageBloodFrontend,
  validateFrontendHello,
  verifyMacBloodFrontendSignatures,
} from "./prepare-blood-frontend.mjs";

function scratch(t) {
  mkdirSync("tmp", { recursive: true });
  const dir = realpathSync.native(mkdtempSync(resolve("tmp/blood-frontend-test-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeStubFrontend(path, payload) {
  const json = typeof payload === "string" ? payload : JSON.stringify(payload);
  writeFileSync(path, `#!/bin/sh\n[ "$1" = --hello ] || exit 1\nprintf '%s\\n' '${json}'\n`, {
    mode: 0o755,
  });
}

void test("skips cleanly without deleting pre-staged output unless --clean is passed", (t) => {
  const root = scratch(t);
  const out = join(root, "resources/blood-frontend");
  const result = main(["--out", out], {});
  assert.equal(result.status, "skipped");
  assert.equal(existsSync(out), false);

  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "manifest.json"), "{}");
  const kept = main(["--out", out], {});
  assert.equal(kept.status, "skipped");
  assert.equal(existsSync(join(out, "manifest.json")), true);

  const cleaned = main(["--out", out, "--clean"], {});
  assert.equal(cleaned.status, "skipped");
  assert.equal(existsSync(out), false);
});

void test("empty PORACODE_BLOOD_FRONTEND_BIN falls through to PORACODE_BLOOD_FRONTEND_SOURCE", () => {
  const resolved = resolveSourcePath(
    { bin: null },
    {
      PORACODE_BLOOD_FRONTEND_BIN: "   ",
      PORACODE_BLOOD_FRONTEND_SOURCE: "/tmp/blood-frontend-dir",
    },
  );
  assert.equal(resolved, resolve("/tmp/blood-frontend-dir"));
});

void test("fails when --require is passed without a source binary", (t) => {
  const root = scratch(t);
  const out = join(root, "resources/blood-frontend");
  assert.throws(() => main(["--out", out, "--require"], {}), /binary source is required/u);
  assert.equal(existsSync(out), false);
});

void test("validates --hello identity, version, protocol, platform, and arch", () => {
  const valid = {
    frontend: "poracode-blood-frontend",
    frontendVersion: "0.1.0",
    protocolVersion: 1,
    platform: "darwin",
    arch: "arm64",
  };
  assert.deepEqual(validateFrontendHello(valid, "darwin", "arm64"), valid);
  for (const patch of [
    { frontend: "other" },
    { frontendVersion: "not-semver" },
    { protocolVersion: 2 },
    { platform: "linux" },
    { arch: "x64" },
  ]) {
    assert.throws(() => validateFrontendHello({ ...valid, ...patch }, "darwin", "arm64"));
  }
});

void test(
  "stages atomically, writes manifest with sha256/bytes, verifies via --check, and preserves previous generation on failure",
  { skip: process.platform === "win32" },
  (t) => {
    const root = scratch(t);
    const out = join(root, "resources/blood-frontend");
    const target = `${process.platform}-${process.arch}`;
    const goodBin = join(root, "good-frontend");
    writeStubFrontend(goodBin, {
      frontend: "poracode-blood-frontend",
      frontendVersion: "0.2.0",
      protocolVersion: 1,
      platform: process.platform,
      arch: process.arch,
    });

    const staged = main(["--bin", goodBin, "--out", out, "--target", target], {});
    assert.equal(staged.status, "staged");
    const manifestPath = join(out, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    assert.equal(manifest.formatVersion, 1);
    assert.equal(manifest.frontend, "poracode-blood-frontend");
    assert.equal(manifest.frontendVersion, "0.2.0");
    assert.equal(manifest.protocolVersion, 1);
    assert.deepEqual(manifest.targets, [target]);
    const binPath = join(out, target, "poracode-blood-frontend");
    const binBytes = readFileSync(binPath);
    assert.deepEqual(manifest.artifacts[target], {
      relativePath: `${target}/poracode-blood-frontend`,
      bytes: binBytes.length,
      sha256: createHash("sha256").update(binBytes).digest("hex"),
    });

    const checked = main(["--check", out, "--target", target], {});
    assert.equal(checked.status, "checked");
    assert.deepEqual(checked.binaries, [binPath]);
    assert.deepEqual(checkBloodFrontend(out), [binPath]);

    // A broken replacement must not overwrite the previously valid staged tree.
    const badBin = join(root, "bad-frontend");
    writeStubFrontend(badBin, {
      frontend: "poracode-blood-frontend",
      frontendVersion: "0.3.0",
      protocolVersion: 99,
      platform: process.platform,
      arch: process.arch,
    });
    assert.throws(
      () => main(["--bin", badBin, "--out", out, "--target", target], {}),
      /protocolVersion/u,
    );
    assert.equal(JSON.parse(readFileSync(manifestPath, "utf8")).frontendVersion, "0.2.0");
    assert.deepEqual(checkBloodFrontend(out, target), [binPath]);
  },
);

void test("supports PORACODE_BLOOD_FRONTEND_SOURCE directory resolution with mocked runner", (t) => {
  const root = scratch(t);
  const srcDir = join(root, "source");
  const out = join(root, "out");
  mkdirSync(join(srcDir, "win32-x64"), { recursive: true });
  const bin = join(srcDir, "win32-x64", "poracode-blood-frontend.exe");
  writeFileSync(bin, "MZ-stub-frontend");

  const manifest = stageBloodFrontend({
    sourcePath: srcDir,
    outDir: out,
    target: "win32-x64",
    sha: "abc1234",
    now: () => "2026-12-30T00:00:00.000Z",
    run: () =>
      JSON.stringify({
        frontend: "poracode-blood-frontend",
        frontendVersion: "0.1.0-beta.1",
        protocolVersion: 1,
        platform: "win32",
        arch: "x64",
      }),
  });
  assert.equal(
    manifest.artifacts["win32-x64"].relativePath,
    "win32-x64/poracode-blood-frontend.exe",
  );
  assert.equal(manifest.gitSha, "abc1234");
  assert.equal(manifest.builtAt, "2026-12-30T00:00:00.000Z");
});

void test("verifyBloodFrontend rejects tampering, extra files, path traversal, and symlinks", (t) => {
  const root = scratch(t);
  const out = join(root, "blood-frontend");
  mkdirSync(join(out, "linux-x64"), { recursive: true });
  const bin = join(out, "linux-x64", "poracode-blood-frontend");
  const data = Buffer.from("verified-binary");
  writeFileSync(bin, data);
  const manifestPath = join(out, "manifest.json");
  const validManifest = {
    formatVersion: 1,
    frontend: "poracode-blood-frontend",
    frontendVersion: "0.1.0",
    protocolVersion: 1,
    targets: ["linux-x64"],
    artifacts: {
      "linux-x64": {
        relativePath: "linux-x64/poracode-blood-frontend",
        bytes: data.length,
        sha256: createHash("sha256").update(data).digest("hex"),
      },
    },
  };
  writeFileSync(manifestPath, JSON.stringify(validManifest));
  assert.deepEqual(bloodFrontend.verifyBloodFrontend(out, "linux", ["x64"]), [bin]);

  // Path traversal in manifest relativePath
  writeFileSync(
    manifestPath,
    JSON.stringify({
      ...validManifest,
      artifacts: {
        "linux-x64": {
          ...validManifest.artifacts["linux-x64"],
          relativePath: "../escape/poracode-blood-frontend",
        },
      },
    }),
  );
  assert.throws(
    () => bloodFrontend.verifyBloodFrontend(out, "linux", ["x64"]),
    /Unsafe Blood frontend relativePath/u,
  );
  writeFileSync(manifestPath, JSON.stringify(validManifest));

  // Extra unmanifested file
  writeFileSync(join(out, "stray.txt"), "extra");
  assert.throws(
    () => bloodFrontend.verifyBloodFrontend(out, "linux", ["x64"]),
    /Unexpected Blood frontend resources/u,
  );
  rmSync(join(out, "stray.txt"));

  // Tampered bytes
  appendFileSync(bin, "x");
  assert.throws(
    () => bloodFrontend.verifyBloodFrontend(out, "linux", ["x64"]),
    /Wrong Blood frontend size/u,
  );
  writeFileSync(bin, data);

  // Symlink rejection (POSIX)
  if (process.platform !== "win32") {
    const linkTarget = join(root, "outside");
    writeFileSync(linkTarget, data);
    rmSync(bin);
    symlinkSync(linkTarget, bin);
    assert.throws(
      () => bloodFrontend.verifyBloodFrontend(out, "linux", ["x64"]),
      /Invalid Blood frontend binary/u,
    );
  }
});

void test("parseArgs parses --bin, --out, --target, --check, --clean, --verify-mac-signature, and --require", () => {
  assert.deepEqual(
    parseArgs(["--bin=/tmp/a", "--out", "/tmp/out", "--target=darwin-arm64", "--require"]),
    {
      bin: "/tmp/a",
      out: "/tmp/out",
      target: "darwin-arm64",
      check: null,
      checkRequested: false,
      clean: false,
      require: true,
      verifyMacSignature: false,
    },
  );
  assert.deepEqual(parseArgs(["--check", "/tmp/staged", "--clean", "--verify-mac-signature"]), {
    bin: null,
    out: null,
    target: null,
    check: "/tmp/staged",
    checkRequested: true,
    clean: true,
    require: false,
    verifyMacSignature: true,
  });
  assert.throws(() => parseArgs(["--unknown"]), /Unknown argument/u);
});

void test("verifies macOS Developer ID signatures before staging and during release check", (t) => {
  const root = scratch(t);
  const srcBin = join(root, "poracode-blood-frontend");
  const out = join(root, "blood-frontend");
  writeFileSync(srcBin, "signed-macho-fixture", { mode: 0o755 });

  const verifiedAtStage = [];
  stageBloodFrontend({
    sourcePath: srcBin,
    outDir: out,
    target: "darwin-universal",
    macSignatureTeam: "TEAM123",
    verifySignature: (path, team) => {
      verifiedAtStage.push([path, team]);
    },
    run: () =>
      JSON.stringify({
        frontend: "poracode-blood-frontend",
        frontendVersion: "0.1.0",
        protocolVersion: 1,
        platform: "darwin",
        arch: "universal",
      }),
  });
  assert.equal(verifiedAtStage.length, 1);
  assert.equal(verifiedAtStage[0][1], "TEAM123");

  const verifiedAtCheck = [];
  const binaries = verifyMacBloodFrontendSignatures(out, ["arm64"], "TEAM123", (path, team) => {
    verifiedAtCheck.push([path, team]);
  });
  assert.equal(binaries.length, 1);
  assert.deepEqual(verifiedAtCheck, [[binaries[0], "TEAM123"]]);

  assert.throws(() => verifyMacBloodFrontendSignatures(out, ["arm64"], ""), /Missing Apple team/u);
  assert.throws(
    () =>
      stageBloodFrontend({
        sourcePath: srcBin,
        outDir: join(root, "unsigned-out"),
        target: "darwin-universal",
        macSignatureTeam: "TEAM123",
        verifySignature: () => {
          throw new Error("unsigned Mach-O");
        },
        run: () =>
          JSON.stringify({
            frontend: "poracode-blood-frontend",
            frontendVersion: "0.1.0",
            protocolVersion: 1,
            platform: "darwin",
            arch: "universal",
          }),
      }),
    /unsigned Mach-O/u,
  );
});

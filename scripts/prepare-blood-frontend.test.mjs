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
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import bloodFrontend from "../build/blood-frontend.cjs";
import {
  checkBloodFrontend,
  main,
  parseArgs,
  probeFrontendHello,
  resolveSourcePath,
  stageBloodFrontend,
  validateFrontendHello,
  verifyMacBloodFrontendSignatures,
  verifyUniversalMachoSlices,
} from "./prepare-blood-frontend.mjs";

function scratch(t) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "blood-frontend-test-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeStubFrontend(path, payload) {
  const json = typeof payload === "string" ? payload : JSON.stringify(payload);
  writeFileSync(path, `#!/bin/sh\n[ "$1" = --hello ] || exit 1\nprintf '%s\\n' '${json}'\n`, {
    mode: 0o755,
  });
}

void test(
  "rejects a linked target directory before probing its binary",
  { skip: process.platform === "win32" },
  (t) => {
    const root = scratch(t);
    const sourcePath = join(root, "source");
    mkdirSync(sourcePath);
    symlinkSync(root, join(sourcePath, "linux-arm64"));
    writeStubFrontend(join(root, "poracode-blood-frontend"), {
      frontend: "poracode-blood-frontend",
      frontendVersion: "0.4.0",
      protocolVersion: 1,
      platform: "linux",
      arch: "arm64",
    });
    assert.throws(
      () => stageBloodFrontend({ sourcePath, outDir: join(root, "out"), target: "linux-arm64" }),
      /symlink/u,
    );
  },
);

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
  // darwin-universal accepts universal, arm64, and x64 slices (matching runtime hello).
  for (const arch of ["universal", "arm64", "x64"]) {
    assert.deepEqual(validateFrontendHello({ ...valid, arch }, "darwin", "universal"), {
      ...valid,
      arch,
    });
  }
  assert.deepEqual(validateFrontendHello({ ...valid, arch: "universal" }, "darwin", "arm64"), {
    ...valid,
    arch: "universal",
  });
  assert.throws(() => validateFrontendHello({ ...valid, arch: "ia32" }, "darwin", "universal"));
  assert.throws(() =>
    validateFrontendHello({ ...valid, platform: "linux", arch: "universal" }, "linux", "x64"),
  );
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

void test("stages dist/desktop-blood runtime assets from directory and --bin path while excluding host binaries", (t) => {
  const root = scratch(t);
  const desktopBloodDir = join(root, "dist/desktop-blood");
  mkdirSync(join(desktopBloodDir, "locales"), { recursive: true });
  mkdirSync(join(desktopBloodDir, "fonts"), { recursive: true });
  mkdirSync(join(desktopBloodDir, "notices"), { recursive: true });
  mkdirSync(join(desktopBloodDir, "speech"), { recursive: true });
  mkdirSync(join(desktopBloodDir, "libexec"), { recursive: true });

  const binPath = join(desktopBloodDir, "Poracode");
  writeFileSync(binPath, "blood-desktop-binary", { mode: 0o755 });
  const expectedFiles = [
    "artwork.json",
    "provider-commands.json",
    "file-marks.pack",
    "usage-catalog.json",
    "contract.json",
    "changelog.json",
    "notification.mp3",
    "LUCIDE-LICENSE.txt",
    "MATERIAL-ICON-THEME-LICENSE.txt",
  ];
  for (const file of expectedFiles) {
    writeFileSync(join(desktopBloodDir, file), `fixture:${file}`);
  }
  writeFileSync(join(desktopBloodDir, "locales/en.json"), '{"hello":"world"}');
  writeFileSync(join(desktopBloodDir, "fonts/Geist-Variable.ttf"), "ttf-bytes");
  writeFileSync(join(desktopBloodDir, "notices/NOTICE.txt"), "notice-text");
  writeFileSync(join(desktopBloodDir, "speech/model.json"), "{}");
  // Host helper binaries and stray executables must never enter assets/.
  writeFileSync(join(desktopBloodDir, "libexec/poracode-hostd"), "hostd-bin");
  writeFileSync(join(desktopBloodDir, "libexec/poracode-execd"), "execd-bin");
  writeFileSync(join(desktopBloodDir, "poracode-hostd"), "root-hostd-bin");
  writeFileSync(join(desktopBloodDir, "poracode-execd"), "root-execd-bin");
  writeFileSync(join(desktopBloodDir, "sidecarEntry.cjs"), "sidecar");
  writeFileSync(join(desktopBloodDir, "Poracode.exe"), "win-bin");
  writeFileSync(join(desktopBloodDir, "poracode-blood-frontend"), "frontend-bin");
  writeFileSync(join(desktopBloodDir, "speech/poracode-hostd-helper"), "excluded-nested");

  const runHello = () =>
    JSON.stringify({
      frontend: "poracode-blood-frontend",
      frontendVersion: "2.0.0",
      protocolVersion: 1,
      platform: "darwin",
      arch: "arm64",
    });

  // 1. Directory source (`dist/desktop-blood`) with darwin-universal target + arm64 --hello reply
  const outFromDir = join(root, "out-from-dir");
  stageBloodFrontend({
    sourcePath: desktopBloodDir,
    outDir: outFromDir,
    target: "darwin-universal",
    run: runHello,
  });
  assert.equal(existsSync(join(outFromDir, "darwin-universal/poracode-blood-frontend")), true);
  for (const file of expectedFiles) {
    assert.equal(readFileSync(join(outFromDir, "assets", file), "utf8"), `fixture:${file}`);
  }
  assert.equal(
    readFileSync(join(outFromDir, "assets/locales/en.json"), "utf8"),
    '{"hello":"world"}',
  );
  assert.equal(
    readFileSync(join(outFromDir, "assets/fonts/Geist-Variable.ttf"), "utf8"),
    "ttf-bytes",
  );
  assert.equal(readFileSync(join(outFromDir, "assets/notices/NOTICE.txt"), "utf8"), "notice-text");
  assert.equal(readFileSync(join(outFromDir, "assets/speech/model.json"), "utf8"), "{}");
  for (const excluded of [
    "libexec",
    "poracode-hostd",
    "poracode-execd",
    "sidecarEntry.cjs",
    "Poracode",
    "Poracode.exe",
    "poracode-blood-frontend",
    "speech/poracode-hostd-helper",
  ]) {
    assert.equal(existsSync(join(outFromDir, "assets", excluded)), false, excluded);
  }
  assert.equal(checkBloodFrontend(outFromDir, "darwin-universal").length, 1);

  // 2. Direct `--bin dist/desktop-blood/Poracode` source also copies sibling runtime assets
  const outFromBin = join(root, "out-from-bin");
  stageBloodFrontend({
    sourcePath: binPath,
    outDir: outFromBin,
    target: "darwin-arm64",
    run: runHello,
  });
  assert.equal(
    readFileSync(join(outFromBin, "assets/contract.json"), "utf8"),
    "fixture:contract.json",
  );
  assert.equal(existsSync(join(outFromBin, "assets/libexec")), false);
  assert.equal(checkBloodFrontend(outFromBin, "darwin-arm64").length, 1);

  // 3. Windows `Poracode.exe` directory discovery
  const winOut = join(root, "out-win");
  stageBloodFrontend({
    sourcePath: desktopBloodDir,
    outDir: winOut,
    target: "win32-x64",
    run: () =>
      JSON.stringify({
        frontend: "poracode-blood-frontend",
        frontendVersion: "2.0.0",
        protocolVersion: 1,
        platform: "win32",
        arch: "x64",
      }),
  });
  assert.equal(existsSync(join(winOut, "win32-x64/poracode-blood-frontend.exe")), true);
  assert.equal(existsSync(join(winOut, "assets/contract.json")), true);

  // 4. Symlinks inside runtime assets are rejected during staging
  if (process.platform !== "win32") {
    const symlinkDir = join(root, "dist-symlink");
    mkdirSync(join(symlinkDir, "locales"), { recursive: true });
    writeFileSync(join(symlinkDir, "Poracode"), "bin", { mode: 0o755 });
    writeFileSync(join(symlinkDir, "contract.json"), "{}");
    const outside = join(root, "outside.json");
    writeFileSync(outside, "{}");
    symlinkSync(outside, join(symlinkDir, "locales/en.json"));
    assert.throws(
      () =>
        stageBloodFrontend({
          sourcePath: symlinkDir,
          outDir: join(root, "out-symlink-fail"),
          target: "darwin-arm64",
          run: runHello,
        }),
      /symlink/u,
    );
  }
});

void test("pruneForeignBloodFrontend preserves assets/** and verifyBloodFrontend rejects asset symlinks and unknown roots", (t) => {
  const root = scratch(t);
  const bundle = join(root, "blood-frontend");
  const artifacts = {};
  for (const target of ["darwin-arm64", "darwin-x64"]) {
    mkdirSync(join(bundle, target), { recursive: true });
    const data = Buffer.from(`bin-${target}`);
    writeFileSync(join(bundle, target, "poracode-blood-frontend"), data);
    artifacts[target] = {
      relativePath: `${target}/poracode-blood-frontend`,
      bytes: data.length,
      sha256: createHash("sha256").update(data).digest("hex"),
    };
  }
  mkdirSync(join(bundle, "assets/locales"), { recursive: true });
  writeFileSync(join(bundle, "assets/contract.json"), '{"v":3}');
  writeFileSync(join(bundle, "assets/locales/en.json"), '{"ok":true}');
  writeFileSync(
    join(bundle, "manifest.json"),
    JSON.stringify({
      formatVersion: 1,
      frontend: "poracode-blood-frontend",
      frontendVersion: "2.0.0",
      protocolVersion: 1,
      targets: ["darwin-arm64", "darwin-x64"],
      artifacts,
    }),
  );

  const removed = bloodFrontend.pruneForeignBloodFrontend(bundle, "darwin", "arm64");
  assert.equal(removed.length, 1);
  assert.equal(existsSync(join(bundle, "darwin-x64")), false);
  assert.equal(readFileSync(join(bundle, "assets/contract.json"), "utf8"), '{"v":3}');
  assert.equal(readFileSync(join(bundle, "assets/locales/en.json"), "utf8"), '{"ok":true}');
  assert.equal(bloodFrontend.verifyBloodFrontend(bundle, "darwin", ["arm64"]).length, 1);

  // Unknown top-level directory is rejected
  mkdirSync(join(bundle, "stray-dir"));
  assert.throws(
    () => bloodFrontend.verifyBloodFrontend(bundle, "darwin", ["arm64"]),
    /Unexpected Blood frontend resources/u,
  );
  rmSync(join(bundle, "stray-dir"), { recursive: true });

  // Stray empty subdirectory inside a declared target directory is rejected
  mkdirSync(join(bundle, "darwin-arm64/empty-subdir"));
  assert.throws(
    () => bloodFrontend.verifyBloodFrontend(bundle, "darwin", ["arm64"]),
    /Unexpected Blood frontend resources/u,
  );
  rmSync(join(bundle, "darwin-arm64/empty-subdir"), { recursive: true });

  // Symlink inside assets/ is rejected
  if (process.platform !== "win32") {
    const external = join(root, "outside-asset.json");
    writeFileSync(external, "{}");
    symlinkSync(external, join(bundle, "assets/locales/link.json"));
    assert.throws(
      () => bloodFrontend.verifyBloodFrontend(bundle, "darwin", ["arm64"]),
      /Linked Blood frontend resource/u,
    );
    rmSync(join(bundle, "assets/locales/link.json"));

    // Symlinked assets root itself is rejected
    rmSync(join(bundle, "assets"), { recursive: true });
    symlinkSync(root, join(bundle, "assets"));
    assert.throws(
      () => bloodFrontend.verifyBloodFrontend(bundle, "darwin", ["arm64"]),
      /Invalid Blood frontend assets directory/u,
    );
  }
});

void test("stageBloodFrontend rejects thin darwin-universal binaries and symlinked sourcePath", (t) => {
  const root = scratch(t);
  const srcDir = join(root, "dist");
  mkdirSync(srcDir, { recursive: true });
  writeFileSync(join(srcDir, "Poracode"), "thin-arm64", { mode: 0o755 });
  writeFileSync(join(srcDir, "contract.json"), "{}");

  const runHello = () =>
    JSON.stringify({
      frontend: "poracode-blood-frontend",
      frontendVersion: "2.0.0",
      protocolVersion: 1,
      platform: "darwin",
      arch: "arm64",
    });

  // Thin arm64 binary rejected when staging darwin-universal via lipo check
  assert.throws(
    () =>
      stageBloodFrontend({
        sourcePath: srcDir,
        outDir: join(root, "out-thin"),
        target: "darwin-universal",
        run: runHello,
        verifyUniversalSlices: (bin) => verifyUniversalMachoSlices(bin, () => "arm64\n"),
      }),
    /both arm64 and x86_64 slices/u,
  );

  // Fat arm64 + x86_64 binary accepted when staging darwin-universal
  const fatOut = join(root, "out-fat");
  stageBloodFrontend({
    sourcePath: srcDir,
    outDir: fatOut,
    target: "darwin-universal",
    run: runHello,
    verifyUniversalSlices: (bin) => verifyUniversalMachoSlices(bin, () => "x86_64 arm64\n"),
  });
  assert.equal(checkBloodFrontend(fatOut, "darwin-universal").length, 1);

  // Symlinked sourcePath directory is rejected up front
  if (process.platform !== "win32") {
    const linkedDir = join(root, "linked-dist");
    symlinkSync(srcDir, linkedDir);
    assert.throws(
      () =>
        stageBloodFrontend({
          sourcePath: linkedDir,
          outDir: join(root, "out-linked"),
          target: "darwin-arm64",
          run: runHello,
        }),
      /source cannot be a symlink/u,
    );
  }
});

void test("the frontend probe cannot inherit or log bootstrap credentials", () => {
  const key = "PORACODE_PAIRING_TOKEN";
  const old = process.env[key];
  process.env[key] = "private-marker";
  try {
    let received;
    assert.throws(
      () =>
        probeFrontendHello("app", "darwin-arm64", {
          run(_file, _args, options) {
            received = options;
            throw new Error("nonce=private-marker");
          },
        }),
      { message: "Blood frontend --hello failed." },
    );
    assert.equal(received.env[key], undefined);
    assert.deepEqual(received.stdio, ["ignore", "pipe", "pipe"]);
    assert.throws(
      () => probeFrontendHello("app", "darwin-arm64", { run: () => "token=private-marker" }),
      { message: "Blood frontend --hello returned invalid JSON." },
    );
  } finally {
    if (old === undefined) delete process.env[key];
    else process.env[key] = old;
  }
});

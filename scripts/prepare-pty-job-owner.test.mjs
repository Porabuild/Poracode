import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { after, test } from "node:test";
import { preparePtyJobOwner } from "./prepare-pty-job-owner.mjs";
import { readPtyJobOwnerArtifact } from "../src/shared/ptyJobOwnerArtifact.ts";
import { ptyJobOwnerResource } from "../src/shared/runtimeResourceInventory.ts";

const scratch = resolve("tmp");
mkdirSync(scratch, { recursive: true });
const root = realpathSync.native(mkdtempSync(join(scratch, "pty-job-build-unit-")));
after(() => {
  for (const directory of [root]) {
    const location = relative(realpathSync.native(scratch), realpathSync.native(directory));
    assert(
      location && location !== ".." && !location.startsWith(`..${sep}`) && !isAbsolute(location),
    );
    rmSync(directory, { recursive: true, force: true });
  }
});

function compilerArtifact(args, { env }) {
  const targetDirectory = args[args.indexOf("--target-dir") + 1];
  assert.equal(env.CARGO_BUILD_BUILD_DIR, targetDirectory, "no reused intermediates");
  return join(
    targetDirectory,
    args[args.indexOf("--target") + 1],
    "launcher",
    "poracode-pty-job-owner.exe",
  );
}

function guiBytes(triple) {
  const bytes = Buffer.alloc(512);
  bytes.writeUInt16LE(0x5a4d, 0);
  bytes.writeUInt32LE(64, 0x3c);
  bytes.writeUInt32LE(0x00004550, 64);
  bytes.writeUInt16LE(triple.startsWith("x86_64") ? 0x8664 : 0xaa64, 68);
  bytes.writeUInt16LE(240, 84);
  bytes.writeUInt16LE(0x20b, 88);
  bytes.writeUInt16LE(2, 156);
  return bytes;
}

function fakeCompiler(command, args, options) {
  if (command !== "cargo") {
    assert.deepEqual(args, ["--version"]);
    return "poracode-pty-job-owner 1.0.0\n";
  }
  assert.equal(args[0], "rustc");
  assert.equal(args[args.indexOf("--package") + 1], "poracode-pty-job-owner");
  assert.equal(args[args.indexOf("--bin") + 1], "poracode-pty-job-owner");
  assert.equal(args[args.indexOf("--profile") + 1], "launcher");
  assert(args.includes("--locked"));
  assert(args.includes("warnings"));
  assert.equal(options.windowsHide, true);
  assert.equal(options.cwd, resolve("native"));
  const compiled = compilerArtifact(args, options);
  mkdirSync(dirname(compiled), { recursive: true });
  writeFileSync(compiled, guiBytes(args[args.indexOf("--target") + 1]));
}

if (process.platform !== "win32" || !["x64", "arm64"].includes(process.arch)) {
  void test("unsupported builder refuses before invoking a compiler", () => {
    let calls = 0;
    assert.throws(() => preparePtyJobOwner({ outDir: root, run: () => calls++ }), /native Windows/);
    assert.equal(calls, 0);
  });
  if (process.platform !== "win32")
    void test("host-only preparation skips non-Windows without a compiler or output", () => {
      let calls = 0;
      assert.equal(
        preparePtyJobOwner({
          outDir: join(root, "not-created"),
          ifSupported: true,
          run: () => calls++,
        }),
        null,
      );
      assert.equal(calls, 0);
    });
} else {
  const hostTarget = `win32-${process.arch}`;
  const crossTarget = process.arch === "x64" ? "win32-arm64" : "win32-x64";
  const crossTriple = process.arch === "x64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";

  void test("builds and qualifies the host owner through Cargo", () => {
    const outDir = join(root, "native-cargo");
    let targetDirectory;
    const manifest = preparePtyJobOwner({
      outDir,
      hostOnly: true,
      run: (command, args, options) => {
        if (command === "cargo") targetDirectory = args[args.indexOf("--target-dir") + 1];
        return execFileSync(command, args, options);
      },
    });
    assert.equal(
      readPtyJobOwnerArtifact(outDir, hostTarget).artifact.sha256,
      manifest.targets[hostTarget].sha256,
    );
    assert.equal(realpathSync.native(dirname(targetDirectory)), realpathSync.native(tmpdir()));
    assert.equal(existsSync(targetDirectory), false);
  });

  void test("stages selected native GUI bytes with a closed versioned manifest", () => {
    const outDir = join(root, "valid");
    const manifest = preparePtyJobOwner({ outDir, run: fakeCompiler });
    assert.equal(manifest.formatVersion, 1);
    assert.equal(manifest.protocolVersion, 1);
    const artifact = readPtyJobOwnerArtifact(outDir, `win32-${process.arch}`);
    assert.equal(artifact.artifact.sha256, manifest.targets[`win32-${process.arch}`].sha256);
  });

  void test("stages both advertised windows families from one run", () => {
    const outDir = join(root, "both-families");
    const manifest = preparePtyJobOwner({ outDir, run: fakeCompiler });
    assert.equal(Object.keys(manifest.targets).length, 2);
    for (const target of ["win32-x64", "win32-arm64"]) {
      const artifact = readPtyJobOwnerArtifact(outDir, target);
      assert.equal(artifact.artifact.sha256, manifest.targets[target].sha256);
    }
  });

  void test("skips a failing optional cross target without corrupting the staged host", () => {
    const outDir = join(root, "cross-skip");
    const manifest = preparePtyJobOwner({
      outDir,
      run: (command, args, options) => {
        if (command === "cargo" && args.includes(crossTriple))
          throw new Error(`${crossTriple}: linker not found`);
        return fakeCompiler(command, args, options);
      },
    });
    assert.equal(manifest.targets[crossTarget], undefined);
    const artifact = readPtyJobOwnerArtifact(outDir, `win32-${process.arch}`);
    assert.equal(artifact.artifact.sha256, manifest.targets[`win32-${process.arch}`].sha256);
    assert.throws(
      () => readPtyJobOwnerArtifact(outDir, crossTarget),
      new RegExp(`No staged PTY job owner for ${crossTarget}`),
    );
  });

  void test("reruns after a cross skip to stage only the missing target", () => {
    const outDir = join(root, "cross-retry");
    const skipped = preparePtyJobOwner({
      outDir,
      run: (command, args, options) => {
        if (command === "cargo" && args.includes(crossTriple))
          throw new Error(`${crossTriple}: linker not found`);
        return fakeCompiler(command, args, options);
      },
    });
    const commands = [];
    const manifest = preparePtyJobOwner({
      outDir,
      run: (command, args, options) => {
        if (command === "cargo") commands.push(args[args.indexOf("--target") + 1]);
        return fakeCompiler(command, args, options);
      },
    });
    assert.deepEqual(commands, [crossTriple]);
    assert.equal(
      manifest.targets[`win32-${process.arch}`].sha256,
      skipped.targets[`win32-${process.arch}`].sha256,
    );
    readPtyJobOwnerArtifact(outDir, crossTarget);
  });

  void test("host-only preparation stages just the host target", () => {
    const outDir = join(root, "host-only");
    const commands = [];
    const manifest = preparePtyJobOwner({
      outDir,
      hostOnly: true,
      run: (command, args, options) => {
        if (command === "cargo") commands.push(args[args.indexOf("--target") + 1]);
        return fakeCompiler(command, args, options);
      },
    });
    assert.deepEqual(commands, [
      process.arch === "x64" ? "x86_64-pc-windows-msvc" : "aarch64-pc-windows-msvc",
    ]);
    assert.deepEqual(Object.keys(manifest.targets), [`win32-${process.arch}`]);
  });

  void test("host-only preparation reuses a cached host without retrying a skipped cross target", () => {
    const outDir = join(root, "host-only-cross-skip");
    const skipped = preparePtyJobOwner({
      outDir,
      run: (command, args, options) => {
        if (command === "cargo" && args.includes(crossTriple))
          throw new Error(`${crossTriple}: linker not found`);
        return fakeCompiler(command, args, options);
      },
    });
    const manifest = preparePtyJobOwner({
      outDir,
      hostOnly: true,
      run: (command, args, options) => {
        assert.notEqual(command, "cargo");
        return fakeCompiler(command, args, options);
      },
    });
    assert.deepEqual(manifest, skipped);
  });

  void test("refuses a compiled helper version mismatch before publishing a manifest", () => {
    const outDir = join(root, "wrong-helper-version");
    assert.throws(
      () =>
        preparePtyJobOwner({
          outDir,
          run: (command, args, options) =>
            command === "cargo"
              ? fakeCompiler(command, args, options)
              : "poracode-pty-job-owner 2.0.0\n",
        }),
      /compiled.*version differs/,
    );
    assert.throws(() => readPtyJobOwnerArtifact(outDir, `win32-${process.arch}`), /ENOENT/);
  });

  void test("refuses non-GUI compiler output before publishing a manifest", () => {
    const outDir = join(root, "not-gui");
    assert.throws(
      () =>
        preparePtyJobOwner({
          outDir,
          hostOnly: true,
          run: (command, args, options) => {
            const value = fakeCompiler(command, args, options);
            if (command === "cargo")
              writeFileSync(compilerArtifact(args, options), "not a GUI executable");
            return value;
          },
        }),
      /not the selected native GUI executable/,
    );
    assert.throws(() => readPtyJobOwnerArtifact(outDir, hostTarget), /ENOENT/);
  });

  void test("cleans compiler sidecars and admits only declared bytes", () => {
    const outDir = join(root, "sidecars");
    let sidecar;
    preparePtyJobOwner({
      outDir,
      run: (command, args, options) => {
        const result = fakeCompiler(command, args, options);
        if (command === "cargo") {
          sidecar = `${compilerArtifact(args, options)}.pdb`;
          writeFileSync(sidecar, "retained compiler debug data");
        }
        return result;
      },
    });
    assert.equal(existsSync(sidecar), false);
    const paths = ptyJobOwnerResource(outDir).files.map((file) => file.path);
    assert.equal(paths.length, 3);
    assert(paths.includes("manifest.json"));
    for (const target of ["win32-x64", "win32-arm64"])
      assert(paths.includes(`${target}/poracode-pty-job-owner.exe`));
  });

  void test("reuses verified matching bytes without recompiling or rewriting the manifest", () => {
    const outDir = join(root, "cached");
    const manifest = preparePtyJobOwner({ outDir, run: fakeCompiler });
    const file = join(outDir, "manifest.json"),
      before = readFileSync(file);
    const commands = [];
    assert.deepEqual(
      preparePtyJobOwner({
        outDir,
        run: (command, args, options) => {
          assert.notEqual(command, "cargo");
          commands.push(command);
          return fakeCompiler(command, args, options);
        },
      }),
      manifest,
    );
    assert.equal(commands.length, 1);
    assert.deepEqual(readFileSync(file), before);
  });

  void test("reads a pre-workspace v1 manifest and rebuilds it once", () => {
    const outDir = join(root, "pre-workspace");
    const directory = join(outDir, hostTarget);
    mkdirSync(directory, { recursive: true });
    const bytes = guiBytes(process.arch === "x64" ? "x86_64" : "aarch64");
    const digest = (value) => createHash("sha256").update(value).digest("hex");
    const filename = "pty-job-owner-v1.exe";
    writeFileSync(join(directory, filename), bytes);
    const manifest = {
      formatVersion: 1,
      protocolVersion: 1,
      helperVersion: "1.0.0",
      sourceSha256: digest(readFileSync(resolve("native/pty-job-owner/main.rs"))),
      targets: {
        [hostTarget]: {
          relativePath: `${hostTarget}/${filename}`,
          bytes: bytes.length,
          sha256: digest(bytes),
        },
      },
    };
    const file = join(outDir, "manifest.json");
    writeFileSync(file, JSON.stringify(manifest));
    assert.equal(
      readPtyJobOwnerArtifact(outDir, hostTarget).manifest.sourceSha256,
      manifest.sourceSha256,
    );
    let builds = 0;
    const updated = preparePtyJobOwner({
      outDir,
      hostOnly: true,
      run: (command, args, options) => {
        if (command === "cargo") builds++;
        return fakeCompiler(command, args, options);
      },
    });
    assert.equal(builds, 1);
    assert.notEqual(updated.sourceSha256, manifest.sourceSha256);
    assert.equal(
      updated.targets[hostTarget].relativePath,
      `${hostTarget}/poracode-pty-job-owner.exe`,
    );
    assert.equal(existsSync(join(directory, filename)), false);
    assert.deepEqual(ptyJobOwnerResource(outDir).manifest, updated);
    preparePtyJobOwner({
      outDir,
      hostOnly: true,
      run: (command, args, options) => {
        assert.notEqual(command, "cargo");
        return fakeCompiler(command, args, options);
      },
    });
  });

  void test("cleans the temporary Cargo target after a build failure", () => {
    let targetDirectory;
    assert.throws(
      () =>
        preparePtyJobOwner({
          outDir: join(root, "cargo-failure"),
          hostOnly: true,
          run: (_command, args) => {
            targetDirectory = args[args.indexOf("--target-dir") + 1];
            throw new Error("original compiler failure");
          },
        }),
      /original compiler failure/,
    );
    assert.equal(existsSync(targetDirectory), false);
  });

  void test("preserves changed cached executable bytes without a rebuild fallback", () => {
    const outDir = join(root, "changed-cache");
    preparePtyJobOwner({ outDir, run: fakeCompiler });
    const path = join(outDir, `win32-${process.arch}`, "poracode-pty-job-owner.exe");
    writeFileSync(path, "changed owned fixture");
    let calls = 0;
    assert.throws(() => preparePtyJobOwner({ outDir, run: () => calls++ }), /content.*differs/);
    assert.equal(calls, 0);
    assert.equal(readFileSync(path, "utf8"), "changed owned fixture");
  });

  for (const fields of [{ formatVersion: 2 }, { protocolVersion: 2 }, { helperVersion: "2.0.0" }]) {
    void test(`preserves ${JSON.stringify(fields)} before any compiler/staging effect`, () => {
      const outDir = join(root, `future-${Object.keys(fields)[0]}`);
      const manifest = preparePtyJobOwner({ outDir, run: fakeCompiler });
      const file = join(outDir, "manifest.json");
      writeFileSync(file, JSON.stringify({ ...manifest, ...fields }));
      const before = readFileSync(file);
      let calls = 0;
      assert.throws(() => preparePtyJobOwner({ outDir, run: () => calls++ }));
      assert.equal(calls, 0);
      assert.deepEqual(readFileSync(file), before);
    });
  }

  void test("preserves a partial build rather than overwriting it", () => {
    const outDir = join(root, "partial");
    mkdirSync(join(outDir, `win32-${process.arch}`), { recursive: true });
    const pending = join(outDir, `win32-${process.arch}`, "poracode-pty-job-owner.exe.pending.exe");
    writeFileSync(pending, "retained partial artifact");
    let calls = 0;
    assert.throws(() => preparePtyJobOwner({ outDir, run: () => calls++ }), /partial.*preserve/);
    assert.equal(calls, 0);
    assert.equal(readFileSync(pending, "utf8"), "retained partial artifact");
  });

  void test("preserves a partial manifest before invoking the compiler", () => {
    const outDir = join(root, "partial-manifest");
    mkdirSync(outDir);
    const pending = join(outDir, "manifest.json.pending");
    writeFileSync(pending, "retained partial manifest");
    let calls = 0;
    assert.throws(() => preparePtyJobOwner({ outDir, run: () => calls++ }), /partial.*preserve/);
    assert.equal(calls, 0);
    assert.equal(readFileSync(pending, "utf8"), "retained partial manifest");
  });
}

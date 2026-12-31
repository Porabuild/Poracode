import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { after, test } from "node:test";
import { prepareExecd } from "./prepare-execd.mjs";
import { verifyDesktopExecdTargets } from "./build-desktop-artifact.mjs";
import { nativeLauncherSourceFingerprint } from "../src/build/nativeLauncherIdentity.ts";
import { readExecdArtifact } from "../src/shared/execdArtifact.ts";
import { execdResource, runtimeDirectoryFiles } from "../src/shared/runtimeResourceInventory.ts";

const scratch = resolve("tmp");
mkdirSync(scratch, { recursive: true });
const root = realpathSync.native(mkdtempSync(join(scratch, "execd-prepare-tests-")));
after(() => {
  const location = relative(realpathSync.native(scratch), realpathSync.native(root));
  assert(
    location && location !== ".." && !location.startsWith(`..${sep}`) && !isAbsolute(location),
  );
  rmSync(root, { recursive: true, force: true });
});

function fixture(name) {
  const sourceRoot = join(root, name, "source"),
    outDir = join(root, name, "out");
  for (const path of [
    "native/Cargo.toml",
    "native/Cargo.lock",
    "native/rust-toolchain.toml",
    "native/execd/Cargo.toml",
    "native/execd/src/main.rs",
    "native/crates/poracode-framing/src/lib.rs",
    "native/crates/poracode-terminal/src/lib.rs",
    "native/crates/poracode-winres/src/lib.rs",
    "scripts/lib/native-helper-prepare.mjs",
    "scripts/prepare-execd.mjs",
    "src/build/nativeLauncherIdentity.ts",
    "src/shared/contracts/execd.ts",
    "src/shared/contracts/execdArtifact.ts",
    "src/shared/execdArtifact.ts",
    "src/shared/readBoundedRuntimeFile.ts",
    "src/shared/runtimeResourceInventory.ts",
    "src/shared/windowsGuiExecutable.ts",
  ]) {
    mkdirSync(dirname(join(sourceRoot, path)), { recursive: true });
    writeFileSync(join(sourceRoot, path), path);
  }
  return { sourceRoot, outDir, hostPlatform: "win32", hostArch: "x64" };
}
function compilerArtifact(args) {
  const triple = args[args.indexOf("--target") + 1];
  return join(
    args[args.indexOf("--target-dir") + 1],
    triple,
    "launcher",
    triple.endsWith("windows-msvc") ? "poracode-execd.exe" : "poracode-execd",
  );
}
function guiBytes(triple) {
  const bytes = Buffer.alloc(512);
  bytes.writeUInt16LE(0x5a4d, 0);
  bytes.writeUInt32LE(64, 0x3c);
  bytes.writeUInt32LE(0x4550, 64);
  bytes.writeUInt16LE(triple.startsWith("x86_64") ? 0x8664 : 0xaa64, 68);
  bytes.writeUInt16LE(240, 84);
  bytes.writeUInt16LE(0x20b, 88);
  bytes.writeUInt16LE(2, 156);
  return bytes;
}
const correctHello = {
  helper: "poracode-execd",
  helperVersion: "0.5.0",
  protocolVersion: 5,
  platform: "win32",
  arch: "x64",
  capabilities: [
    "windows-conpty-v2",
    "executor-inventory-v2",
    "epoch-barrier-v1",
    "named-job-custody-v1",
    "named-pipe-custody-v1",
    "mutual-hmac-v1",
    "lease-renewal-v1",
    "execution-readoption-v1",
    "stream-writeback-v1",
    "pipe-custody-v1",
    "pipe-stderr-merge-v1",
    "pipe-stderr-tail-v1",
  ],
};
function posixHello(platform, arch = "x64") {
  return {
    helper: "poracode-execd",
    helperVersion: "0.5.0",
    protocolVersion: 5,
    platform,
    arch,
    capabilities: [
      "posix-pty-v1",
      "executor-inventory-v2",
      "epoch-barrier-v1",
      "process-group-custody-v1",
      "pipe-custody-v1",
      "unix-socket-custody-v1",
      "mutual-hmac-v1",
      "lease-renewal-v1",
      "execution-readoption-v1",
      "stream-writeback-v1",
      "pipe-stderr-merge-v1",
      "pipe-stderr-tail-v1",
    ],
  };
}
function helloVersion(hello, args) {
  assert(args.length === 1 && ["--hello", "--hello-v6"].includes(args[0]));
  return args[0] === "--hello-v6"
    ? {
        ...hello,
        protocolVersion: 6,
        capabilities: [...hello.capabilities, "executor-inventory-pages-v1", "orphan-reconcile-v1"],
      }
    : hello;
}
function fakeCompiler(command, args, options) {
  if (command !== "cargo") {
    assert.equal(options.timeout, 5_000);
    return JSON.stringify(helloVersion(correctHello, args));
  }
  assert.equal(args[0], "rustc");
  assert.equal(args[args.indexOf("--package") + 1], "poracode-execd");
  assert.equal(args[args.indexOf("--profile") + 1], "launcher");
  assert(args.includes("--locked"));
  const target = args[args.indexOf("--target") + 1];
  assert.deepEqual(
    args.slice(args.indexOf("--") + 1),
    target.includes("-linux-") ? ["-C", "strip=symbols", "-D", "warnings"] : ["-D", "warnings"],
  );
  assert.equal(
    options.env.CARGO_ENCODED_RUSTFLAGS,
    target.endsWith("windows-msvc")
      ? "-C\x1ftarget-feature=+crt-static"
      : process.env.CARGO_ENCODED_RUSTFLAGS,
  );
  const file = compilerArtifact(args);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, guiBytes(args[args.indexOf("--target") + 1]));
  writeFileSync(`${file}.pdb`, "temporary sidecar");
}
const build = (f, options = {}) => prepareExecd({ ...f, run: fakeCompiler, ...options });

function legacyStaging(f, targets = ["win32-x64"], protocolVersion = 1) {
  const manifest = {
    formatVersion: 1,
    protocolVersion,
    helperVersion: protocolVersion === 1 ? "0.1.0" : "0.2.0",
    sourceSha256: nativeLauncherSourceFingerprint(f.sourceRoot, "execd"),
    targets: {},
  };
  for (const target of targets) {
    const bytes = guiBytes(target === "win32-x64" ? "x86_64" : "aarch64");
    bytes.write("legacy", 200);
    const relativePath = `${target}/execd-v1.exe`;
    const file = join(f.outDir, relativePath);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes);
    manifest.targets[target] = {
      relativePath,
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  }
  writeFileSync(join(f.outDir, "manifest.json"), JSON.stringify(manifest));
  return manifest;
}

function stagedFiles(f) {
  return runtimeDirectoryFiles(f.outDir).map(({ path, source }) => [path, readFileSync(source)]);
}

void test("refuses unsupported hosts without writing or invoking cargo", () => {
  const f = fixture("unsupported");
  let calls = 0;
  assert.throws(
    () => build(f, { hostPlatform: "freebsd", run: () => calls++ }),
    /native Windows, macOS, or Linux/,
  );
  assert.equal(build(f, { hostPlatform: "freebsd", ifSupported: true, run: () => calls++ }), null);
  assert.equal(calls, 0);
  assert.equal(existsSync(f.outDir), false);
});

void test("handshakes the host, structurally checks the cross target, and removes Cargo outputs", () => {
  const f = fixture("both");
  const triples = [],
    tempDirs = [],
    helloPaths = [];
  const manifest = build(f, {
    run: (command, args, options) => {
      if (command === "cargo") {
        triples.push(args[args.indexOf("--target") + 1]);
        tempDirs.push(args[args.indexOf("--target-dir") + 1]);
        assert.equal(options.env.CARGO_BUILD_BUILD_DIR, tempDirs.at(-1), "no reused intermediates");
      } else if (args[0] === "--hello") helloPaths.push(command);
      return fakeCompiler(command, args, options);
    },
  });
  assert.deepEqual(triples, ["x86_64-pc-windows-msvc", "aarch64-pc-windows-msvc"]);
  assert.equal(helloPaths.length, 1);
  assert(helloPaths[0].includes("x86_64-pc-windows-msvc"));
  assert.equal(manifest.formatVersion, 1);
  assert.equal(manifest.protocolVersion, 5);
  assert.equal(manifest.helperVersion, "0.5.0");
  assert.deepEqual(Object.keys(manifest.targets), ["win32-x64", "win32-arm64"]);
  for (const target of Object.keys(manifest.targets))
    assert.equal(
      readExecdArtifact(f.outDir, target).artifact.sha256,
      manifest.targets[target].sha256,
    );
  assert.deepEqual(
    execdResource(f.outDir).files.map((file) => file.path),
    ["manifest.json", "win32-arm64/execd-v1.exe", "win32-x64/execd-v1.exe"],
  );
  assert(tempDirs.every((dir) => !existsSync(dir)));
});

for (const platform of ["darwin", "linux"])
  void test(`stages a ${platform} host with the POSIX execd-v1 name, executable mode, and exact --hello`, () => {
    const f = fixture(`posix-host-${platform}`);
    const target = `${platform}-x64`;
    const staged = join(f.outDir, target, "execd-v1");
    const helloPaths = [];
    const run = (command, args, options) => {
      if (command === "cargo") return fakeCompiler(command, args, options);
      if (args[0] === "--hello") helloPaths.push(command);
      return JSON.stringify(helloVersion(posixHello(platform), args));
    };
    const options = { hostPlatform: platform, hostOnly: true, run };
    const manifest = build(f, options);
    assert.deepEqual(Object.keys(manifest.targets), [target]);
    assert.equal(manifest.targets[target].relativePath, `${target}/execd-v1`);
    assert.equal(readExecdArtifact(f.outDir, target).path, staged);
    assert.deepEqual(
      execdResource(f.outDir).files.map((file) => file.path),
      [`${target}/execd-v1`, "manifest.json"],
    );
    assert.equal(posixHello(platform).capabilities.length, 12);
    assert(posixHello(platform).capabilities.includes("pipe-custody-v1"));
    // Windows cannot represent POSIX mode bits; chmod there only toggles the write bit.
    if (process.platform !== "win32") assert.equal(statSync(staged).mode & 0o777, 0o755);
    assert.equal(helloPaths.length, 1);
    assert(helloPaths[0].endsWith(join("launcher", "poracode-execd")));
    assert(!helloPaths[0].endsWith(".exe"));
    assert.deepEqual(build(f, options), manifest);
    assert.deepEqual(helloPaths, [helloPaths[0], staged]);
    assert(!existsSync(`${staged}.exe`));
  });

for (const platform of ["darwin", "linux"])
  void test(`refuses a Windows or truncated POSIX --hello for a ${platform} host`, () => {
    const f = fixture(`posix-hello-${platform}`);
    const options = { hostPlatform: platform, hostOnly: true };
    const windowsContract = (command, args, runOptions) =>
      command === "cargo" ? fakeCompiler(command, args, runOptions) : JSON.stringify(correctHello);
    assert.throws(() => build(f, { ...options, run: windowsContract }), /--hello/);
    assert(!existsSync(f.outDir));
    const truncated = posixHello(platform);
    truncated.capabilities = truncated.capabilities.filter(
      (capability) => capability !== "pipe-custody-v1",
    );
    const truncatedContract = (command, args, runOptions) =>
      command === "cargo" ? fakeCompiler(command, args, runOptions) : JSON.stringify(truncated);
    assert.throws(() => build(f, { ...options, run: truncatedContract }), /--hello/);
    assert(!existsSync(f.outDir));
  });

void test(
  "accepts differently cased Windows source and output paths",
  { skip: process.platform !== "win32" },
  () => {
    const f = fixture("path-casing");
    const manifest = build(
      { ...f, sourceRoot: f.sourceRoot.toUpperCase(), outDir: f.outDir.toUpperCase() },
      { hostOnly: true },
    );
    assert(manifest.targets["win32-x64"]);
    assert(readExecdArtifact(f.outDir, "win32-x64"));
  },
);

void test("refuses an aliased source root before invoking Cargo", () => {
  const f = fixture("source-alias");
  const alias = join(dirname(f.sourceRoot), "source-link");
  symlinkSync(f.sourceRoot, alias, process.platform === "win32" ? "junction" : "dir");
  let calls = 0;
  assert.throws(
    () => build(f, { sourceRoot: alias, run: () => calls++ }),
    /source input has invalid custody/,
  );
  assert.equal(calls, 0);
  assert(!existsSync(f.outDir));
});

for (const suffix of ["", "nested"]) {
  void test(`refuses junction output ${suffix || "root"} before writing or invoking Cargo`, () => {
    const f = fixture(`output-alias-${suffix || "root"}`);
    const destination = join(dirname(f.outDir), "destination");
    const alias = join(dirname(f.outDir), "output-link");
    mkdirSync(destination);
    symlinkSync(destination, alias, process.platform === "win32" ? "junction" : "dir");
    let calls = 0;
    assert.throws(
      () => build(f, { outDir: join(alias, suffix), run: () => calls++ }),
      /output directory custody/,
    );
    assert.equal(calls, 0);
    assert.deepEqual(readdirSync(destination), []);
  });
}

void test("rechecks output ancestry after building before creating a pending marker", () => {
  const f = fixture("output-alias-during-build");
  const destination = join(dirname(f.outDir), "destination");
  mkdirSync(destination);
  assert.throws(
    () =>
      build(f, {
        hostOnly: true,
        run: (command, args, options) => {
          const result = fakeCompiler(command, args, options);
          if (command === "cargo")
            symlinkSync(destination, f.outDir, process.platform === "win32" ? "junction" : "dir");
          return result;
        },
      }),
    /output directory custody/,
  );
  assert.deepEqual(readdirSync(destination), []);
});

void test("reuses same-source targets, retries a missing cross target and never rewrites an unchanged manifest", () => {
  const f = fixture("cache");
  const first = build(f, { hostOnly: true });
  const commands = [];
  const full = build(f, {
    run: (command, args, options) => {
      commands.push(
        command === "cargo"
          ? args[args.indexOf("--target") + 1]
          : args[0] === "--hello"
            ? "hello"
            : "hello-v6",
      );
      return fakeCompiler(command, args, options);
    },
  });
  assert.deepEqual(commands, ["hello", "hello-v6", "aarch64-pc-windows-msvc"]);
  assert.deepEqual(full.targets["win32-x64"], first.targets["win32-x64"]);
  const before = stagedFiles(f);
  assert.deepEqual(
    build(f, {
      rename: () => assert.fail("unchanged staging must not be published again"),
      run: (command, args, options) => {
        assert.notEqual(command, "cargo");
        return fakeCompiler(command, args, options);
      },
    }),
    full,
  );
  assert.deepEqual(stagedFiles(f), before);
});

for (const [protocolVersion, hostOnly] of [
  [1, true],
  [1, false],
  [2, true],
  [2, false],
]) {
  void test(`replaces valid v${protocolVersion} staging with v5 through pending publication (hostOnly=${hostOnly})`, () => {
    const f = fixture(`legacy-replace-${protocolVersion}-${hostOnly}`);
    const old = legacyStaging(
      f,
      hostOnly ? ["win32-x64"] : ["win32-x64", "win32-arm64"],
      protocolVersion,
    );
    const before = stagedFiles(f);
    assert.throws(() => readExecdArtifact(f.outDir, "win32-x64"));
    assert.throws(() => execdResource(f.outDir));
    const commands = [];
    let renames = 0;
    const manifest = build(f, {
      hostOnly,
      run: (command, args, options) => {
        commands.push(
          command === "cargo"
            ? args[args.indexOf("--target") + 1]
            : args[0] === "--hello"
              ? "hello"
              : "hello-v6",
        );
        if (command !== "cargo") assert(!command.startsWith(f.outDir));
        return fakeCompiler(command, args, options);
      },
      rename: (from, to) => {
        renames++;
        assert(existsSync(join(f.outDir, "manifest.json.pending")));
        assert.throws(() => readExecdArtifact(f.outDir, "win32-x64"), /partial/);
        renameSync(from, to);
      },
    });
    assert.deepEqual(
      commands,
      hostOnly
        ? ["x86_64-pc-windows-msvc", "hello", "hello-v6"]
        : ["x86_64-pc-windows-msvc", "hello", "hello-v6", "aarch64-pc-windows-msvc"],
    );
    assert.equal(renames, hostOnly ? 2 : 3);
    assert.equal(manifest.sourceSha256, old.sourceSha256);
    assert.equal(manifest.protocolVersion, 5);
    assert.equal(manifest.helperVersion, "0.5.0");
    assert.notDeepEqual(stagedFiles(f), before);
    assert.deepEqual(execdResource(f.outDir).manifest, manifest);
    for (const target of Object.keys(old.targets))
      assert.equal(
        readExecdArtifact(f.outDir, target).artifact.sha256,
        manifest.targets[target].sha256,
      );
  });
}

void test("rebuilds changed-source v1 staging for an arm64 host", () => {
  const f = fixture("legacy-arm64");
  const old = legacyStaging(f, ["win32-arm64"]);
  writeFileSync(join(f.sourceRoot, "native/execd/src/main.rs"), "new source");
  const commands = [];
  const manifest = build(f, {
    hostArch: "arm64",
    hostOnly: true,
    run: (command, args, options) => {
      commands.push(
        command === "cargo"
          ? args[args.indexOf("--target") + 1]
          : args[0] === "--hello"
            ? "hello"
            : "hello-v6",
      );
      return command === "cargo"
        ? fakeCompiler(command, args, options)
        : JSON.stringify(helloVersion({ ...correctHello, arch: "arm64" }, args));
    },
  });
  assert.deepEqual(commands, ["aarch64-pc-windows-msvc", "hello", "hello-v6"]);
  assert.notEqual(manifest.sourceSha256, old.sourceSha256);
  assert.equal(manifest.protocolVersion, 5);
  assert(readExecdArtifact(f.outDir, "win32-arm64"));
});

for (const protocolVersion of [1, 2])
  void test(`v${protocolVersion} replacement preserves a staged cross target on host-only or cross build failure`, () => {
    const f = fixture(`legacy-cross-failure-${protocolVersion}`);
    legacyStaging(f, ["win32-x64", "win32-arm64"], protocolVersion);
    const before = stagedFiles(f);
    let calls = 0;
    assert.throws(
      () => build(f, { hostOnly: true, run: () => calls++ }),
      /rerun without --host-only/,
    );
    assert.equal(calls, 0);
    assert.throws(
      () =>
        build(f, {
          run: (command, args, options) => {
            if (command === "cargo" && args.includes("aarch64-pc-windows-msvc"))
              throw new Error("cross build failed");
            return fakeCompiler(command, args, options);
          },
        }),
      /cross build failed/,
    );
    assert.deepEqual(stagedFiles(f), before);
  });

for (const [name, corrupt] of Object.entries({
  sourceDigest: ({ manifest }) => (manifest.sourceSha256 = "a"),
  extraField: ({ manifest }) => (manifest.foreign = true),
  extraTarget: ({ manifest }) => (manifest.targets.foreign = {}),
  badPath: ({ manifest }) => (manifest.targets["win32-x64"].relativePath = "../execd-v1.exe"),
  badSize: ({ manifest }) => manifest.targets["win32-x64"].bytes++,
  badDigest: ({ manifest }) => (manifest.targets["win32-x64"].sha256 = "a".repeat(64)),
  foreignFile: ({ f }) => writeFileSync(join(f.outDir, "personal.txt"), "preserve"),
  missingArtifact: ({ f }) => rmSync(join(f.outDir, "win32-x64/execd-v1.exe")),
  partialHostReplacement: ({ f }) =>
    writeFileSync(join(f.outDir, "win32-x64/execd-v1.exe"), guiBytes("x86_64")),
  partialCrossReplacement: ({ f }) =>
    writeFileSync(join(f.outDir, "win32-arm64/execd-v1.exe"), guiBytes("aarch64")),
  pendingManifest: ({ f }) => writeFileSync(join(f.outDir, "manifest.json.pending"), "preserve"),
  pendingArtifact: ({ f }) =>
    writeFileSync(join(f.outDir, "win32-x64/execd-v1.exe.pending.exe"), "preserve"),
  wrongArch: ({ f, manifest }) => {
    const bytes = guiBytes("aarch64");
    writeFileSync(join(f.outDir, "win32-x64/execd-v1.exe"), bytes);
    manifest.targets["win32-x64"].sha256 = createHash("sha256").update(bytes).digest("hex");
  },
  foreignExecutable: ({ f, manifest }) => {
    const bytes = Buffer.alloc(512);
    writeFileSync(join(f.outDir, "win32-x64/execd-v1.exe"), bytes);
    manifest.targets["win32-x64"].sha256 = createHash("sha256").update(bytes).digest("hex");
  },
})) {
  void test(`refuses and preserves ${name} in v1-looking staging`, () => {
    const f = fixture(`legacy-invalid-${name}`);
    const manifest = legacyStaging(f, ["win32-x64", "win32-arm64"]);
    corrupt({ f, manifest });
    writeFileSync(join(f.outDir, "manifest.json"), JSON.stringify(manifest));
    const before = stagedFiles(f);
    let calls = 0;
    assert.throws(() => build(f, { run: () => calls++ }));
    assert.equal(calls, 0);
    assert.deepEqual(stagedFiles(f), before);
  });
}

void test("refuses a legacy artifact reached through a junction", () => {
  const f = fixture("legacy-junction");
  legacyStaging(f);
  const directory = join(f.outDir, "win32-x64");
  const destination = join(dirname(f.outDir), "saved-artifact");
  renameSync(directory, destination);
  symlinkSync(destination, directory, process.platform === "win32" ? "junction" : "dir");
  const before = readFileSync(join(destination, "execd-v1.exe"));
  let calls = 0;
  assert.throws(() => build(f, { run: () => calls++ }), /symbolic links/);
  assert.equal(calls, 0);
  assert.deepEqual(readFileSync(join(destination, "execd-v1.exe")), before);
});

void test("rejects an interrupted v1 replacement and preserves its pending files", () => {
  const f = fixture("legacy-interrupted");
  legacyStaging(f, ["win32-x64", "win32-arm64"]);
  let renames = 0;
  assert.throws(
    () =>
      build(f, {
        rename: (from, to) => {
          if (++renames === 2) throw new Error("power loss");
          renameSync(from, to);
        },
      }),
    /power loss/,
  );
  const before = stagedFiles(f);
  assert.throws(() => readExecdArtifact(f.outDir, "win32-x64"), /partial/);
  assert.throws(() => build(f), /partial/);
  assert.deepEqual(stagedFiles(f), before);
});

void test("refuses a v3 manifest mixed with a previous v1 target", () => {
  const f = fixture("legacy-mixed-v2-manifest");
  build(f);
  const oldBytes = guiBytes("aarch64");
  oldBytes.write("legacy", 200);
  writeFileSync(join(f.outDir, "win32-arm64/execd-v1.exe"), oldBytes);
  const before = stagedFiles(f);
  let calls = 0;
  assert.throws(() => build(f, { run: () => calls++ }), /digest/);
  assert.equal(calls, 0);
  assert.deepEqual(stagedFiles(f), before);
});

void test("an overlapping v1 replacement leaves the winning v3 publication intact", () => {
  const f = fixture("legacy-overlapping");
  legacyStaging(f);
  let winner;
  assert.throws(
    () =>
      build(f, {
        hostOnly: true,
        run: (command, args, options) => {
          const result = fakeCompiler(command, args, options);
          if (command === "cargo") winner = build(f, { hostOnly: true });
          return result;
        },
      }),
    /staging changed/,
  );
  assert(winner);
  assert(!existsSync(join(f.outDir, "manifest.json.pending")));
  assert.deepEqual(execdResource(f.outDir).manifest, winner);
});

void test("refuses source and staging drift during v1 replacement", () => {
  const source = fixture("legacy-source-drift");
  legacyStaging(source);
  const before = stagedFiles(source);
  assert.throws(
    () =>
      build(source, {
        hostOnly: true,
        run: (command, args, options) => {
          if (command === "cargo")
            writeFileSync(join(source.sourceRoot, "native/execd/src/main.rs"), "changed");
          return fakeCompiler(command, args, options);
        },
      }),
    /inputs changed during the build/,
  );
  assert.deepEqual(stagedFiles(source), before);

  const staging = fixture("legacy-staging-drift");
  legacyStaging(staging);
  assert.throws(
    () =>
      build(staging, {
        hostOnly: true,
        run: (command, args, options) => {
          if (command === "cargo") writeFileSync(join(staging.outDir, "personal.txt"), "preserve");
          return fakeCompiler(command, args, options);
        },
      }),
    /staging changed/,
  );
  assert.equal(readFileSync(join(staging.outDir, "personal.txt"), "utf8"), "preserve");
  assert(!existsSync(join(staging.outDir, "manifest.json.pending")));
});

void test("allows a missing optional cross target and retries it on the next run", () => {
  const f = fixture("cross-retry");
  const first = build(f, {
    run: (command, args, options) => {
      if (command === "cargo" && args.includes("aarch64-pc-windows-msvc"))
        throw new Error("missing cross compiler");
      return fakeCompiler(command, args, options);
    },
  });
  assert.equal(first.targets["win32-arm64"], undefined);
  assert(build(f).targets["win32-arm64"]);
});

void test("refuses changed-source host-only or a failed cross rebuild without orphaning stale files", () => {
  const f = fixture("stale-cross");
  const old = build(f),
    before = readFileSync(join(f.outDir, "manifest.json"));
  writeFileSync(join(f.sourceRoot, "native/execd/src/main.rs"), "new source");
  assert.throws(() => build(f, { hostOnly: true }), /rerun without --host-only/);
  assert.throws(
    () =>
      build(f, {
        run: (command, args, options) => {
          if (command === "cargo" && args.includes("aarch64-pc-windows-msvc"))
            throw new Error("cross build failed");
          return fakeCompiler(command, args, options);
        },
      }),
    /cross build failed/,
  );
  assert.deepEqual(readFileSync(join(f.outDir, "manifest.json")), before);
  assert.deepEqual(execdResource(f.outDir).manifest, old);
  assert.notEqual(build(f).sourceSha256, old.sourceSha256);
});

void test("refuses drift in source during the build and removes Cargo output", () => {
  const f = fixture("drift"),
    dirs = [];
  assert.throws(
    () =>
      build(f, {
        hostOnly: true,
        run: (command, args, options) => {
          if (command === "cargo") {
            dirs.push(args[args.indexOf("--target-dir") + 1]);
            writeFileSync(join(f.sourceRoot, "native/execd/src/main.rs"), "drift");
          }
          return fakeCompiler(command, args, options);
        },
      }),
    /inputs changed during the build/,
  );
  assert(!existsSync(f.outDir));
  assert(dirs.every((dir) => !existsSync(dir)));
});

void test("preserves and refuses an interrupted publication even if an old target still matches", () => {
  const f = fixture("interrupt");
  build(f);
  writeFileSync(join(f.sourceRoot, "native/execd/src/main.rs"), "changed");
  let calls = 0;
  assert.throws(
    () =>
      build(f, {
        rename: (from, to) => {
          if (++calls === 2) throw new Error("power loss");
          renameSync(from, to);
        },
      }),
    /power loss/,
  );
  const pending = join(f.outDir, "manifest.json.pending");
  const before = readFileSync(pending);
  assert.throws(() => readExecdArtifact(f.outDir, "win32-x64"), /partial/);
  assert.throws(() => execdResource(f.outDir), /partial/);
  assert.throws(() => build(f), /partial/);
  assert.deepEqual(readFileSync(pending), before);
});

void test("an overlapping loser removes only its own marker and leaves the winner usable", () => {
  const f = fixture("overlapping-winner");
  let winner;
  assert.throws(
    () =>
      build(f, {
        hostOnly: true,
        run: (command, args, options) => {
          const result = fakeCompiler(command, args, options);
          if (command === "cargo") winner = build(f, { hostOnly: true });
          return result;
        },
      }),
    /staging changed/,
  );
  assert(winner);
  assert(!existsSync(join(f.outDir, "manifest.json.pending")));
  assert.deepEqual(execdResource(f.outDir).manifest, winner);
  assert.equal(
    readExecdArtifact(f.outDir, "win32-x64").artifact.sha256,
    winner.targets["win32-x64"].sha256,
  );
  assert.deepEqual(build(f, { hostOnly: true }), winner);
});

void test("an overlapping preparer never removes another active marker", () => {
  const f = fixture("overlapping-active");
  let attempted = false;
  const winner = build(f, {
    hostOnly: true,
    rename: (from, to) => {
      if (!attempted) {
        attempted = true;
        const pending = join(f.outDir, "manifest.json.pending");
        const before = readFileSync(pending);
        assert.throws(() => build(f, { hostOnly: true }), /partial/);
        assert.deepEqual(readFileSync(pending), before);
      }
      renameSync(from, to);
    },
  });
  assert(attempted);
  assert.deepEqual(execdResource(f.outDir).manifest, winner);
});

void test("an exclusive-create loser preserves the competing preparer's marker", () => {
  const f = fixture("overlapping-exclusive-create");
  const pending = join(f.outDir, "manifest.json.pending");
  assert.throws(
    () =>
      build(f, {
        hostOnly: true,
        run: (command, args, options) => {
          const result = fakeCompiler(command, args, options);
          if (command === "cargo") {
            mkdirSync(f.outDir, { recursive: true });
            writeFileSync(pending, "active publication", { flag: "wx" });
          }
          return result;
        },
      }),
    (error) => error.code === "EEXIST",
  );
  assert.equal(readFileSync(pending, "utf8"), "active publication");
});

void test("refuses unexpected files and concurrent staging mutations", () => {
  const f = fixture("concurrent");
  build(f, { hostOnly: true });
  writeFileSync(join(f.sourceRoot, "native/execd/src/main.rs"), "changed");
  assert.throws(
    () =>
      build(f, {
        hostOnly: true,
        run: (command, args, options) => {
          if (command === "cargo") writeFileSync(join(f.outDir, "unexpected"), "preserve");
          return fakeCompiler(command, args, options);
        },
      }),
    /staging changed/,
  );
  assert.equal(readFileSync(join(f.outDir, "unexpected"), "utf8"), "preserve");
  assert(!existsSync(join(f.outDir, "manifest.json.pending")));
  assert.throws(() => build(f), /undeclared/);
});

for (const [name, value] of Object.entries({
  legacyProtocol: { protocolVersion: 1 },
  legacyHelper: { helperVersion: "0.1.0" },
  future: { protocolVersion: 6 },
  format: { formatVersion: 2 },
  fields: { future: true },
  invalid: null,
})) {
  void test(`refuses and preserves ${name} manifest without invoking cargo`, () => {
    const f = fixture(`manifest-${name}`);
    const manifest = build(f, { hostOnly: true });
    const file = join(f.outDir, "manifest.json");
    writeFileSync(file, value ? JSON.stringify({ ...manifest, ...value }) : "{");
    const before = readFileSync(file);
    const artifactPath = join(f.outDir, "win32-x64/execd-v1.exe");
    const artifactBefore = readFileSync(artifactPath);
    let calls = 0;
    assert.throws(() => build(f, { run: () => calls++ }));
    assert.equal(calls, 0);
    assert.deepEqual(readFileSync(file), before);
    assert.deepEqual(readFileSync(artifactPath), artifactBefore);
  });
}

for (const [name, response] of Object.entries({
  invalid: "{",
  version: JSON.stringify({ ...correctHello, helperVersion: "2" }),
  legacy: JSON.stringify({ ...correctHello, helperVersion: "0.1.0", protocolVersion: 1 }),
  legacyProtocol: JSON.stringify({ ...correctHello, protocolVersion: 1 }),
  legacyHelper: JSON.stringify({ ...correctHello, helperVersion: "0.1.0" }),
  priorProtocol: JSON.stringify({ ...correctHello, protocolVersion: 2 }),
  priorHelper: JSON.stringify({ ...correctHello, helperVersion: "0.2.0" }),
  futureProtocol: JSON.stringify({ ...correctHello, protocolVersion: 6 }),
  missingCapability: JSON.stringify({
    ...correctHello,
    capabilities: correctHello.capabilities.slice(1),
  }),
  missingPipeCustody: JSON.stringify({
    ...correctHello,
    capabilities: correctHello.capabilities.filter(
      (capability) => capability !== "pipe-custody-v1",
    ),
  }),
  extraCapability: JSON.stringify({
    ...correctHello,
    capabilities: [...correctHello.capabilities, "future"],
  }),
  reorderedCapabilities: JSON.stringify({
    ...correctHello,
    capabilities: [...correctHello.capabilities].reverse(),
  }),
  invalidCapabilities: JSON.stringify({ ...correctHello, capabilities: "windows-conpty-v2" }),
  arch: JSON.stringify({ ...correctHello, arch: "arm64" }),
  extra: JSON.stringify({ ...correctHello, extra: true }),
})) {
  void test(`refuses ${name} --hello for a compiled and cached host`, () => {
    const f = fixture(`hello-${name}`);
    const wrong = (command, args, options) =>
      command === "cargo" ? fakeCompiler(command, args, options) : response;
    assert.throws(() => build(f, { hostOnly: true, run: wrong }), /--hello/);
    assert(!existsSync(f.outDir));
    build(f, { hostOnly: true });
    assert.throws(() => build(f, { hostOnly: true, run: wrong }), /--hello/);
  });
}

void test("rejects incorrect v6 hello for compiled and cached helpers", () => {
  const f = fixture("invalid-v6");
  const wrong = (command, args, options) => {
    if (command === "cargo") return fakeCompiler(command, args, options);
    if (args[0] === "--hello") return JSON.stringify(correctHello);
    const v6 = helloVersion(correctHello, args);
    return JSON.stringify({ ...v6, capabilities: [...v6.capabilities].reverse() });
  };
  assert.throws(() => build(f, { hostOnly: true, run: wrong }), /--hello-v6/);
  assert(!existsSync(f.outDir));
  build(f, { hostOnly: true });
  assert.throws(() => build(f, { hostOnly: true, run: wrong }), /--hello-v6/);
});

void test("bounds a hanging --hello and refuses cached host timeouts too", () => {
  const f = fixture("hello-timeout");
  assert.throws(
    () =>
      build(f, {
        hostOnly: true,
        run: (command, args, options) =>
          command === "cargo"
            ? fakeCompiler(command, args, options)
            : execFileSync(process.execPath, ["-e", "setInterval(() => {}, 1000)"], options),
      }),
    (error) => {
      assert.match(error.message, /--hello/);
      assert.equal(error.cause.code, "ETIMEDOUT");
      return true;
    },
  );
  assert(!existsSync(f.outDir));
  const manifest = build(f, { hostOnly: true });
  assert.throws(
    () =>
      build(f, {
        hostOnly: true,
        run: (command, args, options) => {
          assert.notEqual(command, "cargo");
          assert.equal(options.timeout, 5_000);
          throw Object.assign(new Error("timed out"), { code: "ETIMEDOUT" });
        },
      }),
    /--hello/,
  );
  assert.deepEqual(execdResource(f.outDir).manifest, manifest);
});

void test("rejects structurally invalid cross output without blocking a valid host target", () => {
  const f = fixture("cross-invalid-pe");
  const manifest = build(f, {
    outDir: join(f.outDir, "execd"),
    run: (command, args, options) => {
      const result = fakeCompiler(command, args, options);
      if (command === "cargo" && args.includes("aarch64-pc-windows-msvc"))
        writeFileSync(compilerArtifact(args), "not an executable");
      return result;
    },
  });
  assert(manifest.targets["win32-x64"]);
  assert.equal(manifest.targets["win32-arm64"], undefined);
  assert(readExecdArtifact(join(f.outDir, "execd"), "win32-x64"));
  verifyDesktopExecdTargets(f.outDir, ["x64"]);
  assert.throws(() => verifyDesktopExecdTargets(f.outDir, ["arm64"]), /win32-arm64/);
});

void test("rejects invalid compiled PE output before publication", () => {
  const f = fixture("bad-pe");
  assert.throws(
    () =>
      build(f, {
        hostOnly: true,
        run: (command, args, options) => {
          const result = fakeCompiler(command, args, options);
          if (command === "cargo") writeFileSync(compilerArtifact(args), "not an executable");
          return result;
        },
      }),
    /native GUI executable/,
  );
  assert(!existsSync(f.outDir));
});

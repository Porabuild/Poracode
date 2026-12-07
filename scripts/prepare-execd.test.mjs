import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { after, test } from "node:test";
import { prepareExecd } from "./prepare-execd.mjs";
import { verifyDesktopExecdTargets } from "./build-desktop-artifact.mjs";
import { readExecdArtifact } from "../src/shared/execdArtifact.ts";
import { execdResource } from "../src/shared/runtimeResourceInventory.ts";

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
  return join(
    args[args.indexOf("--target-dir") + 1],
    args[args.indexOf("--target") + 1],
    "launcher",
    "poracode-execd.exe",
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
  helperVersion: "0.1.0",
  protocolVersion: 1,
  platform: "win32",
  arch: "x64",
};
function fakeCompiler(command, args, options) {
  if (command !== "cargo") {
    assert.deepEqual(args, ["--hello"]);
    assert.equal(options.timeout, 5_000);
    return JSON.stringify(correctHello);
  }
  assert.equal(args[0], "rustc");
  assert.equal(args[args.indexOf("--package") + 1], "poracode-execd");
  assert.equal(args[args.indexOf("--profile") + 1], "launcher");
  assert(args.includes("--locked"));
  assert.equal(options.env.CARGO_ENCODED_RUSTFLAGS, "-C\x1ftarget-feature=+crt-static");
  const file = compilerArtifact(args);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, guiBytes(args[args.indexOf("--target") + 1]));
  writeFileSync(`${file}.pdb`, "temporary sidecar");
}
const build = (f, options = {}) => prepareExecd({ ...f, run: fakeCompiler, ...options });

test("refuses unsupported hosts without writing or invoking cargo", () => {
  const f = fixture("unsupported");
  let calls = 0;
  assert.throws(() => build(f, { hostPlatform: "linux", run: () => calls++ }), /native Windows/);
  assert.equal(build(f, { hostPlatform: "linux", ifSupported: true, run: () => calls++ }), null);
  assert.equal(calls, 0);
  assert.equal(existsSync(f.outDir), false);
});

test("handshakes the host, structurally checks the cross target, and removes Cargo outputs", () => {
  const f = fixture("both");
  const triples = [],
    tempDirs = [],
    helloPaths = [];
  const manifest = build(f, {
    run: (command, args, options) => {
      if (command === "cargo") {
        triples.push(args[args.indexOf("--target") + 1]);
        tempDirs.push(args[args.indexOf("--target-dir") + 1]);
      } else helloPaths.push(command);
      return fakeCompiler(command, args, options);
    },
  });
  assert.deepEqual(triples, ["x86_64-pc-windows-msvc", "aarch64-pc-windows-msvc"]);
  assert.equal(helloPaths.length, 1);
  assert(helloPaths[0].includes("x86_64-pc-windows-msvc"));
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

test(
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

test("refuses an aliased source root before invoking Cargo", () => {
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
  test(`refuses junction output ${suffix || "root"} before writing or invoking Cargo`, () => {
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

test("rechecks output ancestry after building before creating a pending marker", () => {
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

test("reuses same-source targets, retries a missing cross target and never rewrites an unchanged manifest", () => {
  const f = fixture("cache");
  const first = build(f, { hostOnly: true });
  const commands = [];
  const full = build(f, {
    run: (command, args, options) => {
      commands.push(command === "cargo" ? args[args.indexOf("--target") + 1] : "hello");
      return fakeCompiler(command, args, options);
    },
  });
  assert.deepEqual(commands, ["hello", "aarch64-pc-windows-msvc"]);
  assert.deepEqual(full.targets["win32-x64"], first.targets["win32-x64"]);
  const before = readFileSync(join(f.outDir, "manifest.json"));
  assert.deepEqual(
    build(f, {
      run: (command, args, options) => {
        assert.notEqual(command, "cargo");
        return fakeCompiler(command, args, options);
      },
    }),
    full,
  );
  assert.deepEqual(readFileSync(join(f.outDir, "manifest.json")), before);
});

test("allows a missing optional cross target and retries it on the next run", () => {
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

test("refuses changed-source host-only or a failed cross rebuild without orphaning stale files", () => {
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

test("refuses drift in source during the build and removes Cargo output", () => {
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

test("preserves and refuses an interrupted publication even if an old target still matches", () => {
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

test("an overlapping loser removes only its own marker and leaves the winner usable", () => {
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

test("an overlapping preparer never removes another active marker", () => {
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

test("an exclusive-create loser preserves the competing preparer's marker", () => {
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

test("refuses unexpected files and concurrent staging mutations", () => {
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
  future: { protocolVersion: 2 },
  format: { formatVersion: 2 },
  fields: { future: true },
  invalid: null,
})) {
  test(`refuses and preserves ${name} manifest without invoking cargo`, () => {
    const f = fixture(`manifest-${name}`);
    const manifest = build(f, { hostOnly: true });
    const file = join(f.outDir, "manifest.json");
    writeFileSync(file, value ? JSON.stringify({ ...manifest, ...value }) : "{");
    const before = readFileSync(file);
    let calls = 0;
    assert.throws(() => build(f, { run: () => calls++ }));
    assert.equal(calls, 0);
    assert.deepEqual(readFileSync(file), before);
  });
}

for (const [name, response] of Object.entries({
  invalid: "{",
  version: JSON.stringify({ ...correctHello, helperVersion: "2" }),
  arch: JSON.stringify({ ...correctHello, arch: "arm64" }),
  extra: JSON.stringify({ ...correctHello, extra: true }),
})) {
  test(`refuses ${name} --hello for a compiled and cached host`, () => {
    const f = fixture(`hello-${name}`);
    const wrong = (command, args, options) =>
      command === "cargo" ? fakeCompiler(command, args, options) : response;
    assert.throws(() => build(f, { hostOnly: true, run: wrong }), /--hello/);
    assert(!existsSync(f.outDir));
    build(f, { hostOnly: true });
    assert.throws(() => build(f, { hostOnly: true, run: wrong }), /--hello/);
  });
}

test("bounds a hanging --hello and refuses cached host timeouts too", () => {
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

test("rejects structurally invalid cross output without blocking a valid host target", () => {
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

test("rejects invalid compiled PE output before publication", () => {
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

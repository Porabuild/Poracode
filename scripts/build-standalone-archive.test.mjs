import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  buildStandaloneArchive,
  findLinks,
  WINDOWS_LAUNCHER,
} from "./build-standalone-archive.mjs";
import {
  hostRuntimeTarget,
  installServerRelease,
  readStandaloneRuntimeMarker,
  StandaloneRuntimeError,
} from "./server-release-install.mjs";
import {
  assertStandaloneArchiveMetadata,
  cliBinaryName,
  helperTargetId,
  readStandaloneArchiveMetadata,
  renderSha256Sums,
  standaloneArchiveName,
} from "./standalone-runtime.mjs";

const posixOnly = { skip: process.platform === "win32" ? "POSIX launcher fixture" : false };
const tempDirs = [];
after(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

/** A qualified-looking server tarball, its metadata, and a native CLI stub. */
function fixture({ version = "9.8.7-nightly.1", embedCliInTarball = false } = {}) {
  const root = tempDir("poracode-standalone-build-");
  const target = hostRuntimeTarget();
  const stage = join(root, "server-stage");
  mkdirSync(join(stage, "lib"), { recursive: true });
  mkdirSync(join(stage, "resources", "wsl-helpers"), { recursive: true });
  writeFileSync(
    join(stage, "package.json"),
    `${JSON.stringify({ name: "poracode-server", version, private: true, dependencies: {} })}\n`,
  );
  writeFileSync(join(stage, "lib", "server.cjs"), "module.exports = {};\n");
  writeFileSync(join(stage, "resources", "wsl-helpers", "README.md"), "helpers\n");

  const cliSource = `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${version}"; exit 0; fi\necho "argv:$*"\n`;
  const cliBinary = join(root, "poracode-cli");
  writeFileSync(cliBinary, cliSource, { mode: 0o755 });
  chmodSync(cliBinary, 0o755);

  if (embedCliInTarball) {
    const cliDir = join(stage, "resources", "cli", helperTargetId(target));
    mkdirSync(cliDir, { recursive: true });
    writeFileSync(join(cliDir, cliBinaryName(target)), cliSource, { mode: 0o755 });
    chmodSync(join(cliDir, cliBinaryName(target)), 0o755);
  }

  const tarballName = `poracode-server-${version}-${process.platform}-${process.arch}.tar.gz`;
  const tarball = join(root, tarballName);
  execFileSync("tar", ["-czf", tarball, "-C", stage, "."], { stdio: "pipe" });
  const artifact = join(root, "server-artifact.json");
  writeFileSync(
    artifact,
    `${JSON.stringify({
      formatVersion: 1,
      kind: "poracode-server-artifact",
      version,
      targets: [target],
      runtime: { betterSqlite3: "1.0.0" },
      tarball: { name: tarballName, sha256: sha256(tarball), bytes: statSync(tarball).size },
    })}\n`,
  );

  return { root, target, version, tarball, artifact, cliBinary };
}

function build(input, overrides = {}) {
  return buildStandaloneArchive({
    serverTarball: input.tarball,
    serverArtifact: input.artifact,
    cliBinary: input.cliBinary,
    outDir: join(input.root, "out"),
    workDir: input.root,
    ...overrides,
  });
}

void test(
  "builds a runnable zero-Node self-contained archive with verified provenance",
  posixOnly,
  async () => {
    const input = fixture();
    const result = await build(input);
    const name = standaloneArchiveName(input.version, input.target);
    assert.equal(result.archivePath, join(input.root, "out", name));
    assert.equal(result.sha256, sha256(result.archivePath));
    assert.equal(
      readFileSync(`${result.archivePath}.sha256`, "utf8"),
      `${result.sha256}  ${name}\n`,
    );
    const metadata = readStandaloneArchiveMetadata(result.metadataPath);
    assert.equal(metadata.target, input.target);
    assert.equal(metadata.archive.sha256, result.sha256);
    assert.equal(metadata.runtime.formatVersion, 2);
    assert.equal(metadata.runtime.runtime.kind, "native");
    assert.equal(metadata.runtime.runtime.executable, "bin/poracode");
    assert.equal(metadata.runtime.runtime.sha256, sha256(input.cliBinary));
    assert.equal(metadata.runtime.server.sha256, sha256(input.tarball));

    // The shipped installer recognizes the archive, never runs npm, leaves no
    // bundled Node or node_modules, and the installed CLI runs from a PATH link.
    const releaseDir = join(input.root, "prefix", "releases", input.version);
    const npmCalls = [];
    const installed = installServerRelease({
      tarball: result.archivePath,
      releaseDir,
      npm: "npm-must-not-run",
      run: (command, args, options) => {
        if (command === "npm-must-not-run") npmCalls.push(args);
        return execFileSync(command, args, { stdio: "pipe", ...options });
      },
    });
    assert.equal(installed.standalone, true);
    assert.deepEqual(npmCalls, []);
    assert.equal(existsSync(join(releaseDir, "runtime", "node")), false);
    assert.equal(existsSync(join(releaseDir, "node_modules")), false);
    assert.equal(readStandaloneRuntimeMarker(releaseDir).version, input.version);
    const binDir = join(input.root, "bin");
    mkdirSync(binDir);
    symlinkSync(join(releaseDir, "bin", "poracode"), join(binDir, "poracode"));
    const output = execFileSync(join(binDir, "poracode"), ["--version"], {
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin", HOME: input.root },
    });
    assert.equal(output.trim(), input.version);
    const forwarded = execFileSync(join(binDir, "poracode"), ["doctor", "--json", "a b"], {
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin", HOME: input.root },
    });
    assert.equal(forwarded.trim(), "argv:doctor --json a b");
  },
);

void test(
  "resolves poracode-cli from resources/cli inside the server tarball when --cli-binary is omitted",
  posixOnly,
  async () => {
    const input = fixture({ embedCliInTarball: true });
    const result = await buildStandaloneArchive({
      serverTarball: input.tarball,
      serverArtifact: input.artifact,
      outDir: join(input.root, "out-embedded"),
      workDir: input.root,
    });
    assert.equal(result.marker.formatVersion, 2);
    assert.equal(result.marker.runtime.executable, "bin/poracode");
  },
);

void test(
  "refuses a mismatched target, tampered tarball, or missing CLI binary",
  posixOnly,
  async () => {
    const input = fixture();
    await assert.rejects(build(input, { target: "freebsd-x64" }), /built on their own target/u);
    await assert.rejects(
      build(input, { cliBinary: join(input.root, "does-not-exist") }),
      /Missing poracode-cli binary/u,
    );
    writeFileSync(input.tarball, "tampered");
    await assert.rejects(build(input), /does not match the qualified/u);
  },
);

void test(
  "installServerRelease refuses a standalone archive for another target",
  posixOnly,
  async () => {
    const input = fixture();
    const result = await build(input);
    assert.throws(
      () =>
        installServerRelease({
          tarball: result.archivePath,
          releaseDir: join(input.root, "foreign"),
          hostTarget: "linux-riscv64",
        }),
      (error) => error instanceof StandaloneRuntimeError && /built for/u.test(error.message),
    );
    // A standalone archive is not accepted as the server tarball input.
    const metadata = JSON.parse(readFileSync(input.artifact, "utf8"));
    metadata.tarball = {
      name: metadata.tarball.name,
      sha256: sha256(result.archivePath),
      bytes: statSync(result.archivePath).size,
    };
    writeFileSync(input.artifact, `${JSON.stringify(metadata)}\n`);
    await assert.rejects(
      build({ ...input, tarball: result.archivePath }),
      /already a standalone archive/u,
    );
  },
);

void test("standalone markers fail closed on unknown formats and escaping paths", () => {
  const root = tempDir("poracode-standalone-marker-");
  writeFileSync(
    join(root, "standalone.json"),
    '{"kind":"poracode-standalone-runtime","formatVersion":3}',
  );
  assert.throws(() => readStandaloneRuntimeMarker(root), StandaloneRuntimeError);
  writeFileSync(
    join(root, "standalone.json"),
    JSON.stringify({
      kind: "poracode-standalone-runtime",
      formatVersion: 1,
      version: "1.0.0",
      target: "linux-x64",
      node: { version: "26.13.0", executable: "../escape" },
    }),
  );
  assert.throws(() => readStandaloneRuntimeMarker(root), StandaloneRuntimeError);
  writeFileSync(
    join(root, "standalone.json"),
    JSON.stringify({
      kind: "poracode-standalone-runtime",
      formatVersion: 2,
      version: "2.0.0",
      target: "linux-x64",
      runtime: { kind: "native", executable: "../escape", sha256: "a".repeat(64) },
    }),
  );
  assert.throws(() => readStandaloneRuntimeMarker(root), StandaloneRuntimeError);
  rmSync(join(root, "standalone.json"));
  assert.equal(readStandaloneRuntimeMarker(root), null);
});

void test("findLinks detects symlinks", posixOnly, () => {
  const root = tempDir("poracode-standalone-links-");
  mkdirSync(join(root, "bin"), { recursive: true });
  symlinkSync("/etc/hosts", join(root, "bin", "link"));
  assert.deepEqual(findLinks(root), [join("bin", "link")]);
});

void test("launchers and sidecar helpers keep their documented shapes", () => {
  assert.match(WINDOWS_LAUNCHER, /\r\n/u);
  const windowsLines = WINDOWS_LAUNCHER.split("\r\n").filter(Boolean);
  assert.equal(
    windowsLines.at(-1),
    'goto #_undefined_# 2>NUL || title %COMSPEC% & "%~dp0poracode.exe" %*',
  );
  assert.ok(
    windowsLines.slice(0, -1).every((line) => /^(@echo off|rem )/u.test(line)),
    "nothing may run after the native CLI: cmd.exe would reread a launcher that update or uninstall replaced",
  );
  assert.equal(standaloneArchiveName("2.0.0", "win32-x64"), "poracode-2.0.0-win32-x64.zip");
  assert.equal(standaloneArchiveName("2.0.0", "linux-arm64"), "poracode-2.0.0-linux-arm64.tar.gz");
  assert.equal(helperTargetId("darwin-arm64"), "darwin-universal");
  assert.equal(helperTargetId("linuxmusl-arm64"), "linux-arm64");
  assert.equal(
    renderSha256Sums([
      { name: "b.tar.gz", sha256: "b".repeat(64) },
      { name: "a.zip", sha256: "a".repeat(64) },
    ]),
    `${"a".repeat(64)}  a.zip\n${"b".repeat(64)}  b.tar.gz\n`,
  );

  const baseMeta = {
    formatVersion: 1,
    kind: "poracode-standalone-archive",
    version: "2.2.0",
    target: "linux-x64",
    archive: { name: "poracode-2.2.0-linux-x64.tar.gz", sha256: "a".repeat(64), bytes: 10 },
  };
  assert.doesNotThrow(() =>
    assertStandaloneArchiveMetadata({
      ...baseMeta,
      runtime: {
        formatVersion: 2,
        kind: "poracode-standalone-runtime",
        runtime: { kind: "native", executable: "bin/poracode", sha256: "b".repeat(64) },
      },
    }),
  );
  assert.doesNotThrow(() =>
    assertStandaloneArchiveMetadata({
      ...baseMeta,
      runtime: {
        formatVersion: 1,
        kind: "poracode-standalone-runtime",
        node: { version: "26.13.0" },
      },
    }),
  );
  assert.throws(
    () =>
      assertStandaloneArchiveMetadata({
        ...baseMeta,
        runtime: { formatVersion: 3, kind: "poracode-standalone-runtime" },
      }),
    /unsupported runtime\.formatVersion 3/u,
  );
});

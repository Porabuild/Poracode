import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { signMacExecd, verifySignature } from "./sign-mac-execd.mjs";
import { stageExecdResources } from "./assemble-server-tarball.mjs";
import {
  buildSshRuntimeArchive,
  hashRuntimeDirectory,
  runtimeDirectoryFiles,
} from "./build-ssh-runtime-archive.mjs";
import {
  execdResource,
  ptyJobOwnerResource,
  runtimeResourceIdentity,
} from "../src/shared/runtimeResourceInventory.ts";

const tempDirs = [];
after(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix) {
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), prefix));
  tempDirs.push(dir);
  return dir;
}

void test("release SSH archives include declared execd targets and reject drift before replacing output", () => {
  const fixture = writeFixture();
  const root = join(fixture.root, "execd");
  mkdirSync(root);
  writeFileSync(join(root, "partial"), "not declared by an old manifest");
  const options = {
    ...fixture,
    shrinkwrap: false,
    rootPackage: {
      version: "2.0.0-fixture",
      dependencies: { "better-sqlite3": "13.0.3" },
    },
  };
  const old = buildSshRuntimeArchive(options);
  assert.ok(
    !execFileSync("tar", ["-tzf", old.archivePath], { encoding: "utf8" }).includes("./execd/"),
  );
  rmSync(join(root, "partial"));
  const targets = {};
  for (const [target, machine] of [
    ["win32-x64", 0x8664],
    ["win32-arm64", 0xaa64],
  ]) {
    const bytes = Buffer.alloc(512);
    bytes.writeUInt16LE(0x5a4d, 0);
    bytes.writeUInt32LE(64, 0x3c);
    bytes.writeUInt32LE(0x00004550, 64);
    bytes.writeUInt16LE(machine, 68);
    bytes.writeUInt16LE(240, 84);
    bytes.writeUInt16LE(0x20b, 88);
    bytes.writeUInt16LE(2, 156);
    mkdirSync(join(root, target));
    const relativePath = `${target}/execd-v1.exe`;
    writeFileSync(join(root, relativePath), bytes);
    targets[target] = { relativePath, bytes: bytes.length, sha256: sha256(bytes) };
  }
  writeFileSync(
    join(root, "manifest.json"),
    JSON.stringify({
      formatVersion: 1,
      protocolVersion: 5,
      helperVersion: "0.5.0",
      sourceSha256: "a".repeat(64),
      targets,
    }),
  );
  const manifestPath = join(fixture.mainBundleDir, "server.ssh-runtime-manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const identity = runtimeResourceIdentity("execd", execdResource(root).files);
  writeFileSync(manifestPath, JSON.stringify({ ...manifest, resources: [identity] }));
  const result = buildSshRuntimeArchive(options);
  const extract = join(fixture.root, "execd-extract");
  mkdirSync(extract);
  execFileSync("tar", ["-xzf", result.archivePath, "-C", extract]);
  assert.deepEqual(
    runtimeResourceIdentity("execd", execdResource(join(extract, "execd")).files),
    identity,
  );
  for (const target of ["win32-x64", "win32-arm64"])
    assert.ok(existsSync(join(extract, "execd", target, "execd-v1.exe")));
  const sentinel = join(fixture.outDir, "preserve.txt");
  writeFileSync(sentinel, "existing archive");
  const partial = join(root, "manifest.json.pending");
  writeFileSync(partial, "partial");
  assert.throws(() => buildSshRuntimeArchive(options), /partial execd publication/u);
  assert.equal(readFileSync(sentinel, "utf8"), "existing archive");
  rmSync(partial);
  writeFileSync(join(root, "win32-arm64/execd-v1.exe"), "corrupt");
  assert.throws(() => buildSshRuntimeArchive(options), /differs/u);
  assert.equal(readFileSync(sentinel, "utf8"), "existing archive");
});

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function writeFixture() {
  const root = tempDir("poracode-ssh-archive-");
  const mainBundleDir = join(root, "main");
  const agentPluginsDir = join(root, "agent-plugins");
  const wslHelpersDir = join(root, "wsl-helpers");
  const skillsDir = join(root, "skills");
  const pluginsDir = join(root, "plugins");
  const nodeModulesDir = join(root, "node_modules");
  const outDir = join(root, "out");
  mkdirSync(mainBundleDir, { recursive: true });
  mkdirSync(join(agentPluginsDir, "codex"), { recursive: true });
  mkdirSync(wslHelpersDir, { recursive: true });
  mkdirSync(join(skillsDir, "demo"), { recursive: true });
  mkdirSync(join(pluginsDir, "demo"), { recursive: true });
  mkdirSync(join(nodeModulesDir, "better-sqlite3"), { recursive: true });

  const serverBytes = Buffer.from("module.exports = { server: true };\n");
  writeFileSync(join(mainBundleDir, "server.cjs"), serverBytes);
  writeFileSync(join(mainBundleDir, "shared.cjs"), "module.exports = {};\n");
  const sourceHash = "a".repeat(64);
  writeFileSync(
    join(mainBundleDir, "server.ssh-runtime-manifest.json"),
    `${JSON.stringify({
      version: 4,
      entry: "server",
      sourceHash,
      captureProtocolVersion: 1,
      settingsServiceVersion: 0,
      files: [
        {
          path: "server.cjs",
          format: "commonjs",
          bytes: serverBytes.length,
          sha256: sha256(serverBytes),
        },
        {
          path: "shared.cjs",
          format: "commonjs",
          bytes: 21,
          sha256: sha256("module.exports = {};\n"),
        },
      ],
      dependencies: ["better-sqlite3"],
      resources: [],
    })}\n`,
  );
  writeFileSync(join(agentPluginsDir, "codex", "plugin.json"), "{}\n");
  writeFileSync(join(wslHelpersDir, "README.md"), "helpers\n");
  mkdirSync(join(wslHelpersDir, "mcp-relay", "darwin-universal"), { recursive: true });
  mkdirSync(join(wslHelpersDir, "mcp-relay", "linux-x64"), { recursive: true });
  writeFileSync(
    join(wslHelpersDir, "mcp-relay", "darwin-universal", "poracode-mcp-relay"),
    "mach-o\n",
  );
  writeFileSync(join(wslHelpersDir, "mcp-relay", "linux-x64", "poracode-mcp-relay"), "elf\n");
  mkdirSync(join(wslHelpersDir, "git-helper", "darwin-universal"), { recursive: true });
  mkdirSync(join(wslHelpersDir, "git-helper", "linux-x64"), { recursive: true });
  writeFileSync(join(wslHelpersDir, "git-helper", "libgit2-COPYING.txt"), "libgit2 license\n");
  writeFileSync(
    join(wslHelpersDir, "git-helper", "darwin-universal", "poracode-git-helper"),
    "mach-o\n",
  );
  writeFileSync(join(wslHelpersDir, "git-helper", "linux-x64", "poracode-git-helper"), "elf\n");
  mkdirSync(join(wslHelpersDir, "hook", "darwin-universal"), { recursive: true });
  mkdirSync(join(wslHelpersDir, "hook", "linux-x64"), { recursive: true });
  writeFileSync(join(wslHelpersDir, "hook", "darwin-universal", "poracode-hook"), "mach-o\n");
  writeFileSync(join(wslHelpersDir, "hook", "linux-x64", "poracode-hook"), "elf\n");
  mkdirSync(join(wslHelpersDir, "usage-scanner", "darwin-universal"), { recursive: true });
  mkdirSync(join(wslHelpersDir, "usage-scanner", "linux-x64"), { recursive: true });
  writeFileSync(
    join(wslHelpersDir, "usage-scanner", "darwin-universal", "poracode-usage-scanner"),
    "mach-o\n",
  );
  writeFileSync(
    join(wslHelpersDir, "usage-scanner", "linux-x64", "poracode-usage-scanner"),
    "elf\n",
  );
  writeFileSync(join(skillsDir, "demo", "SKILL.md"), "skill\n");
  writeFileSync(join(pluginsDir, "demo", "plugin.json"), "{}\n");
  writeFileSync(
    join(nodeModulesDir, "better-sqlite3", "package.json"),
    '{"name":"better-sqlite3","version":"13.0.3"}\n',
  );

  const npmCalls = [];
  const npmRun = (command, args, cwd) => {
    npmCalls.push({ command, args: [...args], cwd });
    writeFileSync(
      join(cwd, "package-lock.json"),
      `${JSON.stringify({
        name: "poracode-ssh-runtime",
        lockfileVersion: 3,
        packages: { "": { name: "poracode-ssh-runtime" } },
      })}\n`,
    );
  };
  return {
    root,
    mainBundleDir,
    agentPluginsDir,
    wslHelpersDir,
    skillsDir,
    pluginsDir,
    nodeModulesDir,
    outDir,
    npmRun,
    npmCalls,
    sourceHash,
  };
}

void test("the release SSH archive preserves the declared native resource", () => {
  const fixture = writeFixture();
  const root = join(fixture.root, "pty-job-owner");
  mkdirSync(join(root, "win32-x64"), { recursive: true });
  const bytes = Buffer.alloc(512);
  bytes.writeUInt16LE(0x5a4d, 0);
  bytes.writeUInt32LE(64, 0x3c);
  bytes.writeUInt32LE(0x00004550, 64);
  bytes.writeUInt16LE(0x8664, 68);
  bytes.writeUInt16LE(240, 84);
  bytes.writeUInt16LE(0x20b, 88);
  bytes.writeUInt16LE(2, 156);
  writeFileSync(join(root, "win32-x64/pty-job-owner-v1.exe"), bytes);
  writeFileSync(
    join(root, "manifest.json"),
    JSON.stringify({
      formatVersion: 1,
      protocolVersion: 1,
      helperVersion: "1.0.0",
      sourceSha256: "a".repeat(64),
      targets: {
        "win32-x64": {
          relativePath: "win32-x64/pty-job-owner-v1.exe",
          bytes: bytes.length,
          sha256: sha256(bytes),
        },
      },
    }),
  );
  const manifestPath = join(fixture.mainBundleDir, "server.ssh-runtime-manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  writeFileSync(
    manifestPath,
    JSON.stringify({
      ...manifest,
      resources: [runtimeResourceIdentity("pty-job-owner", ptyJobOwnerResource(root).files)],
    }),
  );
  const result = buildSshRuntimeArchive({
    ...fixture,
    shrinkwrap: false,
    rootPackage: {
      version: "2.0.0-fixture",
      dependencies: { "better-sqlite3": "13.0.3" },
    },
  });
  const extract = join(fixture.root, "native-extract");
  mkdirSync(extract);
  execFileSync("tar", ["-xzf", result.archivePath, "-C", extract]);
  assert.equal(
    runtimeResourceIdentity(
      "pty-job-owner",
      ptyJobOwnerResource(join(extract, "pty-job-owner")).files,
    ).sha256,
    runtimeResourceIdentity("pty-job-owner", ptyJobOwnerResource(root).files).sha256,
  );
});

void test("unknown native resource kinds refuse before replacing an existing archive directory", () => {
  const fixture = writeFixture();
  const path = join(fixture.mainBundleDir, "server.ssh-runtime-manifest.json");
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(
    path,
    JSON.stringify({
      ...manifest,
      resources: [{ kind: "future-native-owner", sha256: "a".repeat(64) }],
    }),
  );
  mkdirSync(fixture.outDir);
  const sentinel = join(fixture.outDir, "preserve.txt");
  writeFileSync(sentinel, "existing owned archive");
  assert.throws(() => buildSshRuntimeArchive(fixture));
  assert.equal(readFileSync(sentinel, "utf8"), "existing owned archive");
  assert.equal(fixture.npmCalls.length, 0);
});

void test("invalid manifest versions and schemas refuse before replacing an archive", () => {
  const fixture = writeFixture();
  const path = join(fixture.mainBundleDir, "server.ssh-runtime-manifest.json");
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  mkdirSync(fixture.outDir);
  const sentinel = join(fixture.outDir, "preserve.txt");
  writeFileSync(sentinel, "existing owned archive");
  for (const invalid of [
    { ...manifest, version: 3 },
    { ...manifest, version: 999 },
    { ...manifest, files: [{ ...manifest.files[0], format: "module" }] },
  ]) {
    writeFileSync(path, JSON.stringify(invalid));
    assert.throws(() => buildSshRuntimeArchive(fixture));
    assert.equal(readFileSync(sentinel, "utf8"), "existing owned archive");
  }
});

void test("buildSshRuntimeArchive emits the loader manifest from the frozen closure", () => {
  const fixture = writeFixture();
  const result = buildSshRuntimeArchive({
    mainBundleDir: fixture.mainBundleDir,
    agentPluginsDir: fixture.agentPluginsDir,
    wslHelpersDir: fixture.wslHelpersDir,
    skillsDir: fixture.skillsDir,
    pluginsDir: fixture.pluginsDir,
    outDir: fixture.outDir,
    nodeModulesDir: fixture.nodeModulesDir,
    rootPackage: {
      version: "1.8.1",
      engines: { node: ">=24.10.0" },
      dependencies: { "better-sqlite3": "^13.0.3" },
    },
    npmRun: fixture.npmRun,
  });

  assert.deepEqual(Object.keys(result).sort(), [
    "archive",
    "archivePath",
    "archiveSha256",
    "formatVersion",
    "hash",
    "manifestPath",
    "sourceHash",
  ]);
  assert.equal(result.formatVersion, 1);
  assert.equal(result.sourceHash, fixture.sourceHash);
  assert.match(result.archive, /^ssh-runtime-[0-9a-f]{64}\.tar\.gz$/u);
  assert.equal(result.archiveSha256, sha256(readFileSync(result.archivePath)));

  // The manifest on disk is exactly the loader's shape.
  const manifest = JSON.parse(readFileSync(result.manifestPath, "utf8"));
  assert.deepEqual(manifest, {
    formatVersion: 1,
    archive: result.archive,
    hash: result.hash,
    archiveSha256: result.archiveSha256,
    sourceHash: fixture.sourceHash,
  });

  // Extract and re-hash: the archive must carry the frozen closure, the pinned
  // package.json, the generated shrinkwrap, and every runtime resource.
  const extract = join(fixture.root, "extract");
  mkdirSync(extract, { recursive: true });
  execFileSync("tar", ["-xzf", result.archivePath, "-C", extract], { stdio: "pipe" });
  assert.equal(hashRuntimeDirectory(extract), result.hash);
  assert.ok(existsSync(join(extract, "server.cjs")));
  assert.ok(existsSync(join(extract, "server.ssh-runtime-manifest.json")));
  assert.ok(existsSync(join(extract, "agent-plugins", "codex", "plugin.json")));
  assert.ok(existsSync(join(extract, "wsl-helpers", "README.md")));
  // macOS relay builds stay out of the archive (unsigned Mach-O fails Apple
  // notarization); other relay targets and helpers still ship.
  assert.equal(existsSync(join(extract, "wsl-helpers", "mcp-relay", "darwin-universal")), false);
  assert.ok(
    existsSync(join(extract, "wsl-helpers", "mcp-relay", "linux-x64", "poracode-mcp-relay")),
  );
  assert.equal(existsSync(join(extract, "wsl-helpers", "git-helper", "darwin-universal")), false);
  assert.equal(
    readFileSync(join(extract, "wsl-helpers", "git-helper", "libgit2-COPYING.txt"), "utf8"),
    "libgit2 license\n",
  );
  assert.ok(
    existsSync(join(extract, "wsl-helpers", "git-helper", "linux-x64", "poracode-git-helper")),
  );
  assert.equal(existsSync(join(extract, "wsl-helpers", "hook", "darwin-universal")), false);
  assert.ok(existsSync(join(extract, "wsl-helpers", "hook", "linux-x64", "poracode-hook")));
  assert.equal(
    existsSync(join(extract, "wsl-helpers", "usage-scanner", "darwin-universal")),
    false,
  );
  assert.ok(
    existsSync(
      join(extract, "wsl-helpers", "usage-scanner", "linux-x64", "poracode-usage-scanner"),
    ),
  );
  assert.ok(existsSync(join(extract, "skills", "demo", "SKILL.md")));
  assert.ok(existsSync(join(extract, "plugins", "demo", "plugin.json")));
  assert.ok(existsSync(join(extract, "npm-shrinkwrap.json")));
  const stagePackage = JSON.parse(readFileSync(join(extract, "package.json"), "utf8"));
  assert.deepEqual(stagePackage.dependencies, {
    "better-sqlite3": "13.0.3",
  });
  assert.equal(stagePackage.version, "1.8.1");
  assert.equal(stagePackage.name, "poracode-ssh-runtime");

  // No second installer: the only npm call is the shrinkwrap generation, and
  // the output directory holds exactly one archive plus the manifest.
  assert.equal(fixture.npmCalls.length, 1);
  const call = fixture.npmCalls[0];
  if (call.command === process.execPath) assert.match(call.args[0], /(?:^|[/\\])npm-cli\.js$/u);
  const npmArgs = call.command === process.execPath ? call.args.slice(1) : call.args;
  assert.deepEqual(npmArgs.slice(0, 3), ["install", "--package-lock-only", "--omit=dev"]);
  assert.deepEqual(readFileSync(join(fixture.outDir, "manifest.json"), "utf8").length > 0, true);
});

void test("hashRuntimeDirectory and runtimeDirectoryFiles mirror the runtime loader contract", () => {
  const root = tempDir("poracode-ssh-hash-");
  mkdirSync(join(root, "nested", "deep"), { recursive: true });
  writeFileSync(join(root, "a.txt"), "a");
  writeFileSync(join(root, "nested", "b.txt"), "b");
  writeFileSync(join(root, "nested", "deep", "c.txt"), "c");
  const files = runtimeDirectoryFiles(root).map((file) => file.path);
  assert.deepEqual(files, ["a.txt", "nested/b.txt", "nested/deep/c.txt"]);
  assert.equal(
    hashRuntimeDirectory(root),
    sha256("a.txt\0a\0nested/b.txt\0b\0nested/deep/c.txt\0c\0"),
  );
});
void test("macOS release signs both execd slices before freezing the SSH runtime", () => {
  const fixture = writeFixture();
  const staging = join(fixture.root, "unsigned");
  const out = join(fixture.root, "execd");
  const targets = {};
  for (const target of ["darwin-x64", "darwin-arm64"]) {
    const relativePath = target + "/execd-v1";
    mkdirSync(join(staging, target), { recursive: true });
    const bytes = Buffer.from(target);
    writeFileSync(join(staging, relativePath), bytes, { mode: 0o755 });
    targets[target] = { relativePath, bytes: bytes.length, sha256: sha256(bytes) };
  }
  const manifest = {
    formatVersion: 1,
    protocolVersion: 5,
    helperVersion: "0.5.0",
    sourceSha256: "a".repeat(64),
    targets,
  };
  writeFileSync(join(staging, "manifest.json"), JSON.stringify(manifest));
  const unsigned = runtimeResourceIdentity("execd", execdResource(staging).files);
  assert.throws(
    () =>
      signMacExecd(staging, out, () => {
        throw new Error("signing failed");
      }),
    /signing failed/u,
  );
  assert.equal(existsSync(out), false);
  signMacExecd(staging, out, (path) =>
    writeFileSync(path, Buffer.concat([readFileSync(path), Buffer.from("-signed")])),
  );
  const signed = runtimeResourceIdentity("execd", execdResource(out).files);
  assert.notDeepEqual(signed, unsigned);
  const server = join(fixture.root, "server");
  assert.throws(
    () => stageExecdResources(fixture.root, server, ["linux-arm64"]),
    /No staged execd/u,
  );
  stageExecdResources(fixture.root, server, Object.keys(targets));
  const serverRoot = join(server, "execd");
  assert.deepEqual(runtimeResourceIdentity("execd", execdResource(serverRoot).files), signed);
  if (process.platform !== "win32")
    assert.ok(statSync(join(serverRoot, "darwin-arm64", "execd-v1")).mode & 0o111);
  const path = join(fixture.mainBundleDir, "server.ssh-runtime-manifest.json");
  const declaration = JSON.parse(readFileSync(path, "utf8"));
  const options = {
    ...fixture,
    shrinkwrap: false,
    rootPackage: { version: "2.0.0-fixture", dependencies: { "better-sqlite3": "13.0.3" } },
  };
  writeFileSync(path, JSON.stringify({ ...declaration, resources: [unsigned] }));
  assert.throws(() => buildSshRuntimeArchive(options), /declaration differs: execd/u);
  writeFileSync(path, JSON.stringify({ ...declaration, resources: [signed] }));
  const archive = buildSshRuntimeArchive(options);
  const destination = join(fixture.root, "unpacked");
  mkdirSync(destination);
  execFileSync("tar", ["-xzf", archive.archivePath, "-C", destination]);
  const root = join(destination, "execd");
  assert.deepEqual(runtimeResourceIdentity("execd", execdResource(root).files), signed);
  for (const target of Object.keys(targets))
    assert.equal(readFileSync(join(root, target, "execd-v1"), "utf8"), target + "-signed");
});

void test("macOS signing requires a timestamp, hardened runtime and the expected team", () => {
  const lines = [
    "Authority=Developer ID Application: Example (TEAM)",
    "TeamIdentifier=TEAM",
    "Timestamp=Dec 11, 2026",
    "CodeDirectory flags=0x10000(runtime)",
  ];
  verifySignature(lines.join("\n"), "TEAM");
  for (const item of lines)
    assert.throws(() => verifySignature(lines.filter((line) => line !== item).join("\n"), "TEAM"));
  assert.throws(() => verifySignature(lines.join("\n"), "OTHER"));
});

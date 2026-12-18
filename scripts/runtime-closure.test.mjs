import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  buildStagePackageJson,
  generateNpmShrinkwrap,
  pinInstalledVersions,
  readRuntimeClosure,
} from "./runtime-closure.mjs";
import { SSH_RUNTIME_MANIFEST_VERSION } from "../src/shared/sshRuntimeManifest.ts";

const tempDirs = [];
after(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

void test("resource identities survive the closure and unknown or inconsistent resources refuse", () => {
  const root = tempDir("poracode-native-closure-");
  const manifest = (kind, sha256 = "a".repeat(64)) => ({
    version: SSH_RUNTIME_MANIFEST_VERSION,
    entry: "server",
    sourceHash: "c".repeat(64),
    captureProtocolVersion: 1,
    settingsServiceVersion: 0,
    files: [{ path: "server.cjs", format: "commonjs", bytes: 0, sha256: "d".repeat(64) }],
    dependencies: [],
    resources: [{ kind, sha256 }],
  });
  const server = join(root, "server.ssh-runtime-manifest.json"),
    sidecar = join(root, "sidecarEntry.ssh-runtime-manifest.json");
  writeFileSync(server, JSON.stringify(manifest("pty-job-owner")));
  writeFileSync(sidecar, JSON.stringify(manifest("pty-job-owner")));
  assert.deepEqual(readRuntimeClosure(root).resources, [
    { kind: "pty-job-owner", sha256: "a".repeat(64) },
  ]);
  writeFileSync(sidecar, JSON.stringify(manifest("pty-job-owner", "b".repeat(64))));
  assert.throws(() => readRuntimeClosure(root), /disagree about resource/);
  writeFileSync(sidecar, JSON.stringify(manifest("future-native-owner")));
  assert.throws(() => readRuntimeClosure(root));
});

void test("readRuntimeClosure unions the build manifests and rejects an empty closure", () => {
  const mainBundleDir = tempDir("poracode-closure-");
  writeFileSync(join(mainBundleDir, "server.cjs"), "module.exports = {};\n");
  writeFileSync(
    join(mainBundleDir, "server.ssh-runtime-manifest.json"),
    `${JSON.stringify({
      version: SSH_RUNTIME_MANIFEST_VERSION,
      entry: "server",
      sourceHash: "c".repeat(64),
      captureProtocolVersion: 1,
      settingsServiceVersion: 0,
      files: [{ path: "server.cjs", format: "commonjs", bytes: 0, sha256: "a".repeat(64) }],
      dependencies: ["ws", "yaml"],
      resources: [],
    })}\n`,
  );
  writeFileSync(
    join(mainBundleDir, "sidecarEntry.ssh-runtime-manifest.json"),
    `${JSON.stringify({
      version: SSH_RUNTIME_MANIFEST_VERSION,
      entry: "sidecarEntry",
      sourceHash: "c".repeat(64),
      captureProtocolVersion: 1,
      settingsServiceVersion: 0,
      files: [{ path: "sidecarEntry.cjs", format: "commonjs", bytes: 0, sha256: "d".repeat(64) }],
      dependencies: ["yaml"],
      resources: [],
    })}\n`,
  );
  const closure = readRuntimeClosure(mainBundleDir);
  assert.deepEqual(closure.files.map((file) => file.path).sort(), [
    "server.cjs",
    "sidecarEntry.cjs",
  ]);
  assert.deepEqual(closure.dependencies, ["ws", "yaml"]);
  assert.deepEqual(closure.manifestFiles, [
    "server.ssh-runtime-manifest.json",
    "sidecarEntry.ssh-runtime-manifest.json",
  ]);
  const sidecarPath = join(mainBundleDir, "sidecarEntry.ssh-runtime-manifest.json");
  const sidecar = JSON.parse(readFileSync(sidecarPath, "utf8"));
  writeFileSync(sidecarPath, JSON.stringify({ ...sidecar, sourceHash: "e".repeat(64) }));
  assert.throws(() => readRuntimeClosure(mainBundleDir), /disagree about source hashes/u);
  assert.throws(
    () => readRuntimeClosure(tempDir("poracode-closure-empty-")),
    /No ssh-runtime manifests/u,
  );
});

void test("readRuntimeClosure refuses a future manifest version before packaging", () => {
  const root = tempDir("poracode-closure-future-");
  writeFileSync(
    join(root, "server.ssh-runtime-manifest.json"),
    JSON.stringify({
      version: 999,
      entry: "server",
      sourceHash: "c".repeat(64),
      captureProtocolVersion: 1,
      settingsServiceVersion: 0,
      files: [{ path: "server.cjs", format: "commonjs", bytes: 0, sha256: "d".repeat(64) }],
      dependencies: [],
      resources: [],
    }),
  );
  assert.throws(() => readRuntimeClosure(root));
});

void test("readRuntimeClosure refuses an invalid second manifest or conflicting shared code", () => {
  const root = tempDir("poracode-closure-invalid-");
  const manifest = {
    version: SSH_RUNTIME_MANIFEST_VERSION,
    entry: "server",
    sourceHash: "c".repeat(64),
    captureProtocolVersion: 1,
    settingsServiceVersion: 0,
    files: [{ path: "server.cjs", format: "commonjs", bytes: 0, sha256: "d".repeat(64) }],
    dependencies: [],
    resources: [],
  };
  writeFileSync(join(root, "server.ssh-runtime-manifest.json"), JSON.stringify(manifest));
  const other = join(root, "sidecarEntry.ssh-runtime-manifest.json");
  writeFileSync(other, JSON.stringify({ ...manifest, version: SSH_RUNTIME_MANIFEST_VERSION - 1 }));
  assert.throws(() => readRuntimeClosure(root));
  writeFileSync(
    other,
    JSON.stringify({ ...manifest, files: [{ ...manifest.files[0], format: "module" }] }),
  );
  assert.throws(() => readRuntimeClosure(root));
  writeFileSync(
    other,
    JSON.stringify({ ...manifest, files: [{ ...manifest.files[0], sha256: "e".repeat(64) }] }),
  );
  assert.throws(() => readRuntimeClosure(root), /disagree about code server\.cjs/u);
});

void test("pinInstalledVersions freezes the installed version, not the range", () => {
  const nodeModulesDir = tempDir("poracode-closure-modules-");
  mkdirSync(join(nodeModulesDir, "yaml"), { recursive: true });
  writeFileSync(
    join(nodeModulesDir, "yaml", "package.json"),
    '{"name":"yaml","version":"1.1.0"}\n',
  );
  const dependencies = pinInstalledVersions(["yaml"], {
    nodeModulesDir,
    rootPackage: { dependencies: { yaml: "^1.1.0" } },
  });
  assert.deepEqual(dependencies, { yaml: "1.1.0" });
  assert.throws(
    () =>
      pinInstalledVersions(["missing-runtime-dep"], {
        nodeModulesDir,
        rootPackage: { dependencies: { "missing-runtime-dep": "1.0.0" } },
      }),
    /is not installed/u,
  );
});

void test("buildStagePackageJson keeps the pinned stage shape", () => {
  assert.deepEqual(
    buildStagePackageJson({
      version: "1.8.1",
      engines: { node: ">=24.10.0" },
      dependencies: { yaml: "1.1.0" },
    }),
    {
      name: "poracode-server",
      version: "1.8.1",
      private: true,
      engines: { node: ">=24.10.0" },
      dependencies: { yaml: "1.1.0" },
    },
  );
});

void test("generateNpmShrinkwrap freezes the closure and removes package-lock.json", () => {
  const stageDir = tempDir("poracode-closure-stage-");
  writeFileSync(
    join(stageDir, "package.json"),
    `${JSON.stringify(buildStagePackageJson({ version: "1.8.1", engines: { node: ">=24" }, dependencies: {} }))}\n`,
  );
  const result = generateNpmShrinkwrap(stageDir);
  assert.equal(result.lockfileVersion, 3);
  const shrinkwrap = JSON.parse(readFileSync(join(stageDir, "npm-shrinkwrap.json"), "utf8"));
  assert.equal(shrinkwrap.lockfileVersion, 3);
  assert.equal(shrinkwrap.name, "poracode-server");
  assert.throws(() => readFileSync(join(stageDir, "package-lock.json"), "utf8"), /ENOENT/u);
});

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, sep } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  HOSTDB_WRITER_LATEST_SCHEMA_VERSION,
  hostDbWriterTargetFilename,
} from "./contracts/hostdbWriterArtifact";
import { readHostDbWriterArtifact } from "./hostdbWriterArtifact";

const migrationsRs = readFileSync("native/hostdb-writer/src/migrations.rs", "utf8");
const rustLatestSchemaVersionMatch = /pub const LATEST_SCHEMA_VERSION:\s*i64\s*=\s*(\d+);/.exec(
  migrationsRs,
);
if (!rustLatestSchemaVersionMatch) {
  throw new Error(
    "Could not locate LATEST_SCHEMA_VERSION in native/hostdb-writer/src/migrations.rs",
  );
}
const LATEST_SCHEMA_VERSION = Number(rustLatestSchemaVersionMatch[1]);

mkdirSync("tmp", { recursive: true });
const scratch = realpathSync.native("tmp");
const roots: string[] = [];

function fixture() {
  const root = mkdtempSync(join(scratch, "hostdb-writer-admission-"));
  roots.push(root);
  const folder = join(root, "darwin-arm64");
  mkdirSync(folder);
  const bytes = Buffer.from("poracode-hostdb-writer-fixture");
  const file = join(folder, hostDbWriterTargetFilename("darwin-arm64"));
  const manifestPath = join(root, "manifest.json");
  const manifest = {
    formatVersion: 1,
    helper: "poracode-hostdb-writer",
    helperVersion: "0.1.0",
    protocolVersion: 1,
    latestSchemaVersion: HOSTDB_WRITER_LATEST_SCHEMA_VERSION,
    registryDigest: "a".repeat(64),
    targets: ["darwin-arm64"],
    builtAt: "2026-12-09T00:00:00.000Z",
    gitSha: "deadbeef",
  };
  const save = (value: unknown = manifest) => writeFileSync(manifestPath, JSON.stringify(value));
  writeFileSync(file, bytes);
  save();
  return { root, bytes, file, manifestPath, manifest, save };
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    if (!realpathSync.native(root).startsWith(`${scratch}${sep}`))
      throw new Error("Unsafe fixture cleanup");
    rmSync(root, { recursive: true, force: true });
  }
});

it("pins the writer schema version to the latest host schema version", () => {
  expect(HOSTDB_WRITER_LATEST_SCHEMA_VERSION).toBe(LATEST_SCHEMA_VERSION);
});

it("admits a staged target without changing the manifest", () => {
  const f = fixture();
  const before = readFileSync(f.manifestPath);
  const artifact = readHostDbWriterArtifact(f.root, "darwin-arm64");
  expect(artifact.path).toBe(f.file);
  expect(artifact.bytes).toBe(f.bytes.length);
  expect(artifact.manifest.registryDigest).toBe("a".repeat(64));
  expect(readFileSync(f.manifestPath)).toEqual(before);
  expect(() => readHostDbWriterArtifact(f.root, "win32-x64")).toThrow(/No staged/);
});

it("admits a win32 target with the .exe filename", () => {
  const f = fixture();
  const folder = join(f.root, "win32-x64");
  mkdirSync(folder);
  const file = join(folder, "poracode-hostdb-writer.exe");
  writeFileSync(file, Buffer.from("MZ fixture"));
  f.save({ ...f.manifest, targets: ["darwin-arm64", "win32-x64"] });
  expect(readHostDbWriterArtifact(f.root, "win32-x64").path).toBe(file);
});

it.each([
  { formatVersion: 0 },
  { formatVersion: 2 },
  { helper: "other" },
  { protocolVersion: 2 },
  { latestSchemaVersion: 83 },
  { registryDigest: "XYZ" },
  { registryDigest: "A".repeat(64) },
  { targets: [] },
  { targets: ["darwin-arm64", "darwin-arm64"] },
  { targets: ["freebsd-x64"] },
  { future: true },
])("refuses malformed, legacy or future manifests: %j", (delta) => {
  const f = fixture();
  f.save({ ...f.manifest, ...delta });
  const before = readFileSync(f.manifestPath);
  expect(() => readHostDbWriterArtifact(f.root, "darwin-arm64")).toThrow(Error);
  expect(readFileSync(f.manifestPath)).toEqual(before);
  expect(readFileSync(f.file)).toEqual(f.bytes);
});

it("rejects malformed JSON and an empty binary", () => {
  const f = fixture();
  writeFileSync(f.manifestPath, "{");
  expect(() => readHostDbWriterArtifact(f.root, "darwin-arm64")).toThrow(SyntaxError);
  f.save();
  writeFileSync(f.file, Buffer.alloc(0));
  expect(() => readHostDbWriterArtifact(f.root, "darwin-arm64")).toThrow(/size/);
});

it("rejects an aliased artifact root", () => {
  const f = fixture();
  const alias = join(f.root, "alias");
  symlinkSync(f.root, alias, process.platform === "win32" ? "junction" : "dir");
  expect(() => readHostDbWriterArtifact(alias, "darwin-arm64")).toThrow(/custody/);
});

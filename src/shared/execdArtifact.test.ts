import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, relative, sep, toNamespacedPath } from "node:path";
import { afterEach, expect, it } from "vitest";
import { readExecdArtifact } from "./execdArtifact";
import { execdResource } from "./runtimeResourceInventory";

mkdirSync("tmp", { recursive: true });
const scratch = realpathSync.native("tmp");
const roots: string[] = [];
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
function fixture() {
  const root = mkdtempSync(join(scratch, "execd-admission-"));
  roots.push(root);
  const folder = join(root, "win32-x64");
  mkdirSync(folder);
  const bytes = Buffer.alloc(512);
  bytes.writeUInt16LE(0x5a4d, 0);
  bytes.writeUInt32LE(64, 0x3c);
  bytes.writeUInt32LE(0x00004550, 64);
  bytes.writeUInt16LE(0x8664, 68);
  bytes.writeUInt16LE(240, 84);
  bytes.writeUInt16LE(0x20b, 88);
  bytes.writeUInt16LE(2, 156);
  const file = join(folder, "execd-v1.exe");
  const manifestPath = join(root, "manifest.json");
  const manifest = {
    formatVersion: 1,
    protocolVersion: 5,
    helperVersion: "0.5.0",
    sourceSha256: "a".repeat(64),
    targets: {
      "win32-x64": {
        relativePath: "win32-x64/execd-v1.exe",
        bytes: bytes.length,
        sha256: hash(bytes),
      },
    },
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

it("admits declared bytes without changing the manifest", () => {
  const f = fixture();
  const before = readFileSync(f.manifestPath);
  expect(readExecdArtifact(f.root, "win32-x64").path).toBe(f.file);
  expect(execdResource(f.root).files.map((file) => file.path)).toEqual([
    "manifest.json",
    "win32-x64/execd-v1.exe",
  ]);
  expect(readFileSync(f.manifestPath)).toEqual(before);
  expect(() => readExecdArtifact(f.root, "win32-arm64")).toThrow(/No staged/);
});

it("accepts a relative artifact root", () => {
  const f = fixture();
  expect(readExecdArtifact(relative(process.cwd(), f.root), "win32-x64").path).toBe(f.file);
});

it.runIf(process.platform === "win32")(
  "accepts Windows path casing and namespace variations",
  () => {
    const f = fixture();
    expect(readExecdArtifact(f.root.toUpperCase(), "win32-x64").path.toLowerCase()).toBe(
      f.file.toLowerCase(),
    );
    expect(readExecdArtifact(toNamespacedPath(f.root), "win32-x64").path.toLowerCase()).toBe(
      toNamespacedPath(f.file).toLowerCase(),
    );
  },
);

it.each([
  { formatVersion: 0 },
  { formatVersion: 2 },
  { protocolVersion: 1, helperVersion: "0.1.0" },
  { protocolVersion: 2, helperVersion: "0.2.0" },
  { protocolVersion: 3, helperVersion: "0.3.0" },
  { protocolVersion: 1 },
  { protocolVersion: 4, helperVersion: "0.4.0" },
  { protocolVersion: 6 },
  { helperVersion: "0.1.0" },
  { helperVersion: "2.0.0" },
  { sourceSha256: "bad" },
  { future: true },
  { targets: {} },
  { targets: { "win32-x64": { relativePath: "../execd.exe", bytes: 1, sha256: "a".repeat(64) } } },
  {
    targets: {
      "win32-x64": { relativePath: "win32-x64/execd-v2.exe", bytes: 1, sha256: "a".repeat(64) },
    },
  },
])("refuses and preserves malformed, legacy or future manifests: %j", (delta) => {
  const f = fixture();
  f.save({ ...f.manifest, ...delta });
  const before = readFileSync(f.manifestPath);
  expect(() => readExecdArtifact(f.root, "win32-x64")).toThrow(Error);
  expect(readFileSync(f.manifestPath)).toEqual(before);
  expect(readFileSync(f.file)).toEqual(f.bytes);
});

it("rejects malformed JSON and altered sizes or hashes", () => {
  const f = fixture();
  writeFileSync(f.manifestPath, "{");
  expect(() => readExecdArtifact(f.root, "win32-x64")).toThrow(SyntaxError);
  f.save();
  f.manifest.targets["win32-x64"].bytes--;
  f.save();
  expect(() => readExecdArtifact(f.root, "win32-x64")).toThrow(/size/);
  f.manifest.targets["win32-x64"].bytes++;
  f.bytes[511] = 1;
  writeFileSync(f.file, f.bytes);
  f.save();
  expect(() => readExecdArtifact(f.root, "win32-x64")).toThrow(/digest/);
});

it.each(["truncated", "machine", "pe32", "console"])(
  "rejects %s PE headers despite a matching digest",
  (kind) => {
    const f = fixture();
    if (kind === "truncated") f.bytes.writeUInt32LE(500, 0x3c);
    if (kind === "machine") f.bytes.writeUInt16LE(0xaa64, 68);
    if (kind === "pe32") f.bytes.writeUInt16LE(0x10b, 88);
    if (kind === "console") f.bytes.writeUInt16LE(3, 156);
    f.manifest.targets["win32-x64"].sha256 = hash(f.bytes);
    writeFileSync(f.file, f.bytes);
    f.save();
    expect(() => readExecdArtifact(f.root, "win32-x64")).toThrow(/native Windows/);
  },
);

it("rejects an aliased root and undeclared files", () => {
  const f = fixture();
  const alias = join(f.root, "alias");
  symlinkSync(f.root, alias, process.platform === "win32" ? "junction" : "dir");
  expect(() => readExecdArtifact(alias, "win32-x64")).toThrow(/custody/);
  rmSync(alias);
  writeFileSync(join(f.root, "unowned"), "preserve");
  expect(() => execdResource(f.root)).toThrow(/undeclared/);
  expect(readFileSync(join(f.root, "unowned"), "utf8")).toBe("preserve");
});

it.each(["manifest.json.pending", "win32-x64/execd-v1.exe.pending.exe"])(
  "rejects interrupted publication %s before using old bytes",
  (pending) => {
    const f = fixture();
    writeFileSync(join(f.root, pending), "partial");
    expect(() => readExecdArtifact(f.root, "win32-x64")).toThrow(/partial/);
    expect(() => execdResource(f.root)).toThrow(/partial/);
  },
);

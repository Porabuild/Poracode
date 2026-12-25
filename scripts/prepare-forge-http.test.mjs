import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  buildInWsl,
  developmentHelperIsCurrent,
  runPrepare,
  validateElf,
} from "./prepare-forge-http.mjs";

function elf(machine) {
  const header = Buffer.alloc(20);
  header.set([0x7f, 0x45, 0x4c, 0x46, 2, 1], 0);
  header.writeUInt16LE(machine, 18);
  return header;
}

void test("validates staged Linux helper architecture without executing it", () => {
  const root = mkdtempSync(join(tmpdir(), "forge-http-elf-"));
  try {
    const x64 = join(root, "x64");
    const arm64 = join(root, "arm64");
    writeFileSync(x64, elf(62));
    writeFileSync(arm64, elf(183));
    assert.doesNotThrow(() => validateElf(x64, "x64"));
    assert.doesNotThrow(() => validateElf(arm64, "arm64"));
    assert.throws(() => validateElf(x64, "arm64"), /wrong ELF architecture/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

void test("Windows-only preparation skips non-Windows hosts even when required", () => {
  for (const platform of ["linux", "darwin"]) {
    assert.doesNotThrow(() =>
      runPrepare({ windowsOnly: true, require: true }, { platform, arch: "x64" }),
    );
  }
});

void test("refuses cross-architecture Linux builds", () => {
  assert.throws(
    () =>
      runPrepare(
        { platform: "linux", arch: "arm64", require: true },
        { platform: "linux", arch: "x64" },
      ),
    /Refusing to cross-build/u,
  );
});

void test("missing WSL is optional for development and fatal only when explicitly required", () => {
  const missingWsl = () => ({
    error: new Error("WSL is unavailable"),
    status: null,
    stdout: "",
    stderr: "",
  });
  assert.equal(buildInWsl({ spawn: missingWsl, platform: "win32" }), false);
  assert.throws(
    () => buildInWsl({ required: true, spawn: missingWsl, platform: "win32" }),
    /WSL forge HTTP development helper was required/u,
  );
  assert.equal(buildInWsl({ platform: "linux" }), false);
});

void test("development keeps a host-architecture helper until its sources change", () => {
  const manifest = { sourceFingerprint: "a", targets: ["linux-x64"] };
  const valid = () => {};
  const broken = () => {
    throw new Error("missing binary");
  };
  assert.equal(developmentHelperIsCurrent(manifest, "a", "x64", valid), true);
  assert.equal(developmentHelperIsCurrent(manifest, "b", "x64", valid), false);
  assert.equal(developmentHelperIsCurrent(manifest, "a", "arm64", valid), false);
  assert.equal(developmentHelperIsCurrent(manifest, "a", "x64", broken), false);
  assert.equal(developmentHelperIsCurrent({ targets: ["linux-x64"] }, "a", "x64", valid), false);
  assert.equal(developmentHelperIsCurrent(null, "a", "x64", valid), false);
});

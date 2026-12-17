import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  CROSS_TARGETS,
  crossTargetsForHost,
  hostPlatformKey,
  missingRequiredTargets,
  parseRequireTargets,
  prepareServerNative,
} from "./prepare-server-native.mjs";

const hostTarget = `${hostPlatformKey()}-${process.arch}`;
const hostCrossTargets = crossTargetsForHost();

const tempDirs = [];

after(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

void test("parseRequireTargets collects every --require-target value", () => {
  assert.deepEqual(
    parseRequireTargets(["--require-target", "linux-arm64", "--require-target", "linuxmusl-x64"]),
    ["linux-arm64", "linuxmusl-x64"],
  );
  assert.deepEqual(parseRequireTargets([]), []);
  assert.throws(() => parseRequireTargets(["--require-target"]), {
    message: "--require-target needs a <platform>-<arch> value",
  });
  assert.throws(() => parseRequireTargets(["--bogus"]), {
    message: "Unknown option: --bogus",
  });
});

void test("crossTargetsForHost returns the peer targets for the host OS", () => {
  assert.deepEqual(crossTargetsForHost("darwin", "arm64"), ["darwin-x64"]);
  assert.deepEqual(crossTargetsForHost("darwin", "x64"), ["darwin-arm64"]);
  assert.deepEqual(
    crossTargetsForHost("linux", "x64"),
    CROSS_TARGETS.filter((target) => target !== "linux-x64"),
  );
  assert.deepEqual(
    crossTargetsForHost("linux", "arm64"),
    CROSS_TARGETS.filter((target) => target !== "linux-arm64"),
  );
  assert.deepEqual(
    crossTargetsForHost("linuxmusl", "x64"),
    CROSS_TARGETS.filter((target) => target !== "linuxmusl-x64"),
  );
});

void test("missingRequiredTargets flags targets absent from a module map", () => {
  assert.deepEqual(
    missingRequiredTargets(["linux-arm64"], {
      runtime: ["linux-x64"],
    }),
    ["runtime/linux-arm64"],
  );
  assert.deepEqual(
    missingRequiredTargets(["linux-arm64"], {
      runtime: ["linux-arm64"],
    }),
    [],
  );
  assert.deepEqual(missingRequiredTargets([], { runtime: [] }), []);
});

void test("prepareServerNative writes overlay.json covering host and cross targets without N-API binaries", () => {
  const destinationDir = tempDir("poracode-native-overlay-out-");
  const covered = prepareServerNative({ destinationDir });
  assert.ok(covered.includes(hostTarget));
  for (const target of hostCrossTargets) {
    assert.ok(covered.includes(target));
  }
  const overlayPath = join(destinationDir, "overlay.json");
  assert.ok(existsSync(overlayPath));
  const overlay = JSON.parse(readFileSync(overlayPath, "utf8"));
  assert.equal(overlay.formatVersion, 1);
  assert.equal(overlay.hostTarget, hostTarget);
  assert.deepEqual(overlay.targets.sort(), [hostTarget, ...hostCrossTargets].sort());
});

void test("prepareServerNative rejects an unsupported --require-target", () => {
  const destinationDir = tempDir("poracode-native-overlay-out-");
  assert.throws(
    () => prepareServerNative({ requiredTargets: ["solaris-sparc"], destinationDir }),
    /required target\(s\) are not supported/u,
  );
});

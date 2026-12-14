import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const afterPack = require("../../build/after-pack.cjs") as (context: {
  appOutDir: string;
  electronPlatformName: string;
  arch: number;
  packager: { appInfo: { productFilename: string } };
}) => Promise<void>;
const targets = [
  "win32-x64",
  "win32-arm64",
  "darwin-x64",
  "darwin-arm64",
  "linux-x64",
  "linux-arm64",
];

describe("native N-API packaging", () => {
  let fixture: string;

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (fixture) rmSync(fixture, { recursive: true, force: true });
  });

  function pack(platform: string, arch: number, productFilename = "Poracode") {
    return afterPack({
      appOutDir: fixture,
      electronPlatformName: platform,
      arch,
      packager: { appInfo: { productFilename } },
    });
  }

  function prepare(platform: string, missingTarget?: string, architectures = "arm64 x86_64") {
    const tmp = join(process.cwd(), "tmp");
    mkdirSync(tmp, { recursive: true });
    fixture = mkdtempSync(join(tmp, "native-packaging-"));
    if (platform === "win32") writeFileSync(join(fixture, "electron_wer.dll"), "vendor helper");
    const resources =
      platform === "darwin"
        ? join(fixture, "Poracode.app", "Contents", "Resources")
        : join(fixture, "resources");
    const modules = join(resources, "app.asar.unpacked", "node_modules");
    const sqlite = join(modules, "better-sqlite3", "prebuilds");
    mkdirSync(sqlite, { recursive: true });
    for (const target of targets) {
      if (target !== missingTarget) writeFileSync(join(sqlite, `${target}.node`), target);
    }
    const root = join(resources, "computer-use-helper");
    if (platform === "darwin") {
      // Exercise both Mac slices on every CI OS without depending on Apple's lipo.
      const childProcess = require("node:child_process") as typeof import("node:child_process");
      vi.spyOn(childProcess, "spawnSync").mockImplementation((command, args) => {
        assert.equal(command, "lipo");
        assert.deepEqual(args, ["-archs", join(root, "darwin-universal", "poracode-computer-use")]);
        return { status: 0, signal: null, pid: 1, output: [], stdout: architectures, stderr: "" };
      });
    }
    const helpers =
      platform === "darwin"
        ? ["darwin-universal"]
        : targets.filter((t) => t.startsWith(platform + "-"));
    for (const id of helpers) {
      mkdirSync(join(root, id), { recursive: true });
      writeFileSync(
        join(
          root,
          id,
          platform === "win32" ? "poracode-computer-use.exe" : "poracode-computer-use",
        ),
        "fixture",
      );
    }
    writeFileSync(
      join(root, "manifest.json"),
      JSON.stringify({
        protocolVersion: 4,
        clientProtocolVersion: 4,
        minClientProtocolVersion: 1,
        targets: helpers,
      }),
    );
    return sqlite;
  }

  it("rejects a missing native computer-use manifest even with the retired bypass set", async () => {
    prepare("linux");
    vi.stubEnv("PORACODE_ALLOW_MISSING_COMPUTER_USE_HELPER", "1");
    rmSync(join(fixture, "resources", "computer-use-helper", "manifest.json"));
    await expect(pack("linux", 1)).rejects.toThrow(/computer-use helper manifest missing/);
  });

  it("rejects a thin macOS computer-use helper", async () => {
    prepare("darwin", undefined, "arm64");
    await expect(pack("darwin", 3)).rejects.toThrow(/computer-use helper is not universal/);
  });

  it.each(targets)("keeps only the %s prebuild without a staged rebuild", async (target) => {
    const [platform, arch] = target.split("-");
    const sqlite = prepare(platform!);
    await pack(platform!, arch === "arm64" ? 3 : 1);
    expect(readdirSync(sqlite)).toEqual([`${target}.node`]);
  });

  it("rejects a missing target binary even when a foreign binary exists", async () => {
    prepare("win32", "win32-arm64");
    await expect(pack("win32", 3)).rejects.toThrow(/better-sqlite3 native binary missing/);
  });

  it.each(["Poracode", "Poracode Nightly"])(
    "stages the Windows crash helper for %s on repeated packaging",
    async (product) => {
      prepare("win32");
      await pack("win32", 1, product);
      await pack("win32", 1, product);
      expect(readFileSync(join(fixture, `${product}_wer.dll`), "utf8")).toBe("vendor helper");
      expect(existsSync(join(fixture, "electron_wer.dll"))).toBe(false);
    },
  );

  it.each(["missing", "empty"])("rejects a %s Windows crash helper", async (state) => {
    prepare("win32");
    const helper = join(fixture, "electron_wer.dll");
    if (state === "missing") rmSync(helper);
    else writeFileSync(helper, "");
    await expect(pack("win32", 3)).rejects.toThrow(/Windows crash helper missing or empty/);
  });

  it.each([
    { arch: 1, target: "linux-x64", foreign: "linux-arm64" },
    { arch: 3, target: "linux-arm64", foreign: "linux-x64" },
  ])(
    "verifies and prunes the Linux computer-use helper for $target",
    async ({ arch, target, foreign }) => {
      prepare("linux");
      const helperRoot = join(fixture, "resources", "computer-use-helper");
      await pack("linux", arch);
      expect(existsSync(join(helperRoot, target, "poracode-computer-use"))).toBe(true);
      expect(existsSync(join(helperRoot, foreign))).toBe(false);
      expect(JSON.parse(readFileSync(join(helperRoot, "manifest.json"), "utf8")).targets).toEqual([
        target,
      ]);
    },
  );
});

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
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

  function prepare(platform: string, architectures = "arm64 x86_64") {
    const tmp = join(process.cwd(), "tmp");
    mkdirSync(tmp, { recursive: true });
    fixture = mkdtempSync(join(tmp, "native-packaging-"));
    if (platform === "win32") writeFileSync(join(fixture, "electron_wer.dll"), "vendor helper");
    const resources =
      platform === "darwin"
        ? join(fixture, "Poracode.app", "Contents", "Resources")
        : join(fixture, "resources");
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
  }

  it("rejects a missing native computer-use manifest even with the retired bypass set", async () => {
    prepare("linux");
    vi.stubEnv("PORACODE_ALLOW_MISSING_COMPUTER_USE_HELPER", "1");
    rmSync(join(fixture, "resources", "computer-use-helper", "manifest.json"));
    await expect(pack("linux", 1)).rejects.toThrow(/computer-use helper manifest missing/);
  });

  function prepareCommand(platform: string, program: string) {
    prepare(platform);
    const resources =
      platform === "darwin"
        ? join(fixture, "Poracode.app/Contents/Resources")
        : join(fixture, "resources");
    mkdirSync(join(resources, "desktop-cli"));
    writeFileSync(
      join(resources, "desktop-cli/manifest.json"),
      JSON.stringify({ executableName: "poracode-desktop", program }),
    );
    const path = join(resources, program);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "native program", { mode: 0o644 });
    return path;
  }

  it.each([
    ["darwin", 1, "cli/darwin-universal/poracode-cli"],
    ["darwin", 3, "cli/darwin-universal/poracode-cli"],
    ["linux", 1, "cli/linux-x64/poracode-cli"],
    ["linux", 3, "cli/linux-arm64/poracode-cli"],
    ["win32", 1, "cli/win32-x64/poracode-cli.exe"],
    ["win32", 3, "cli/win32-x64/poracode-cli.exe"],
  ])("requires the native command in a %s package of arch %i", async (platform, arch, program) => {
    const path = prepareCommand(platform, program);
    await pack(platform, arch);
    rmSync(path);
    if (platform === "win32") writeFileSync(join(fixture, "electron_wer.dll"), "vendor helper");
    await expect(pack(platform, arch)).rejects.toThrow(/desktop CLI program missing/);
  });

  it.skipIf(process.platform === "win32")("prepares the AppImage entry", async () => {
    const path = prepareCommand("linux", "cli/linux-arm64/poracode-cli");
    await pack("linux", 3);
    expect(statSync(path).mode & 0o111).toBe(0o111);
    expect(readFileSync(join(fixture, "AppRun"), "utf8")).toContain(
      "/resources/cli/linux-arm64/poracode-cli",
    );
  });

  it("rejects a native command for another architecture", async () => {
    prepareCommand("linux", "cli/linux-x64/poracode-cli");
    await expect(pack("linux", 3)).rejects.toThrow(/not cli\/linux-arm64/);
  });

  it("requires the complete staged set on nightly even when all Rust files are present", async () => {
    prepare("linux");
    vi.stubEnv("PORACODE_RELEASE_CHANNEL", "nightly");
    await expect(pack("linux", 1)).rejects.toThrow(/blood-helpers/);
  });

  it.each(["arm64", "x64"] as const)(
    "preserves verified Blood bytes and prunes the other macOS executor for %s",
    async (arch) => {
      prepare("darwin");
      vi.stubEnv("PORACODE_INCLUDE_BLOOD_HELPERS", "1");
      const root = join(fixture, "Poracode.app/Contents/Resources/blood-helpers");
      for (const slot of [
        "credstore",
        "relay",
        "computer-use-helper",
        "wsl-helpers/mcp-relay",
        "wsl-helpers/git-helper",
        "wsl-helpers/usage-scanner",
        "wsl-helpers/hook",
        "chrome-native-host",
        "cli",
        "execd",
        "hostdb-writer",
        "hostd",
      ]) {
        const bloodTargets =
          slot === "execd" ? ["darwin-x64", "darwin-arm64"] : ["darwin-universal"];
        const artifacts: Record<string, unknown> = {};
        // The computer-use directory is the only one with a name of its own.
        const helper =
          slot === "computer-use-helper"
            ? "poracode-computer-use"
            : "poracode-" + slot.split("/").at(-1);
        const filename = slot === "execd" ? "execd-v1" : helper;
        for (const target of bloodTargets) {
          const relativePath = target + "/" + filename;
          mkdirSync(join(root, slot, target), { recursive: true });
          const data = Buffer.from("signed " + relativePath);
          writeFileSync(join(root, slot, relativePath), data);
          artifacts[target] = {
            relativePath,
            bytes: data.length,
            sha256: createHash("sha256").update(data).digest("hex"),
          };
        }
        const manifest =
          slot === "execd"
            ? {
                targets: artifacts,
                formatVersion: 1,
                sourceSha256: "a".repeat(64),
                helperVersion: "0.5.0",
                protocolVersion: 5,
              }
            : { targets: bloodTargets, helper, helperVersion: "0.1.0", artifacts };
        writeFileSync(join(root, slot, "manifest.json"), JSON.stringify(manifest));
      }
      await pack("darwin", arch === "arm64" ? 3 : 1);
      const executor = join(root, "execd");
      expect(
        Object.keys(JSON.parse(readFileSync(join(executor, "manifest.json"), "utf8")).targets),
      ).toEqual(["darwin-" + arch]);
      expect(readFileSync(join(executor, "darwin-" + arch, "execd-v1"), "utf8")).toBe(
        "signed darwin-" + arch + "/execd-v1",
      );
      writeFileSync(join(root, "relay/darwin-universal/poracode-relay"), "different");
      await expect(pack("darwin", arch === "arm64" ? 3 : 1)).rejects.toThrow(/Wrong Blood/);
    },
  );

  it("rejects a thin macOS computer-use helper", async () => {
    prepare("darwin", "arm64");
    await expect(pack("darwin", 3)).rejects.toThrow(/computer-use helper is not universal/);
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

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BLOOD_FRONTEND_MANIFEST_FORMAT_VERSION,
  BLOOD_FRONTEND_MAX_BYTES,
  BLOOD_FRONTEND_NAME,
  BLOOD_FRONTEND_PROTOCOL_VERSION,
  BLOOD_FRONTEND_TARGETS,
  bloodFrontendManifestSchema,
} from "../shared/bloodFrontend";

const require = createRequire(import.meta.url);
const bloodFrontend = require("../../build/blood-frontend.cjs") as {
  FRONTEND_NAME: string;
  MANIFEST_FORMAT_VERSION: number;
  PROTOCOL_VERSION: number;
  MAX_BINARY_BYTES: number;
  VALID_TARGETS: string[];
};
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

  it.skipIf(process.platform === "win32")(
    "refuses a linked Blood executor before pruning any external files",
    async () => {
      prepare("darwin");
      vi.stubEnv("PORACODE_INCLUDE_BLOOD_HELPERS", "1");
      const root = join(fixture, "Poracode.app/Contents/Resources/blood-helpers");
      const outside = join(fixture, "outside");
      mkdirSync(root);
      mkdirSync(outside);
      writeFileSync(join(outside, "unrelated"), "keep");
      symlinkSync(outside, join(root, "execd"));
      await expect(pack("darwin", 3)).rejects.toThrow(/Invalid execd directory/u);
      expect(existsSync(join(outside, "unrelated"))).toBe(true);
    },
  );

  it("rejects a CLI-only archive in a package that requires Blood helpers", async () => {
    prepare("linux");
    vi.stubEnv("PORACODE_INCLUDE_BLOOD_HELPERS", "1");
    const root = join(fixture, "resources/blood-helpers/cli");
    mkdirSync(join(root, "linux-x64"), { recursive: true });
    const data = Buffer.from("cli");
    writeFileSync(join(root, "linux-x64", "poracode-cli"), data);
    writeFileSync(
      join(root, "manifest.json"),
      JSON.stringify({
        helper: "poracode-cli",
        helperVersion: "0.1.0",
        protocolVersion: 1,
        targets: ["linux-x64"],
        artifacts: {
          "linux-x64": {
            bytes: data.length,
            sha256: createHash("sha256").update(data).digest("hex"),
          },
        },
      }),
    );
    await expect(pack("linux", 1)).rejects.toThrow(/Blood helpers/);
  });

  function stageDarwinBloodHelpers() {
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
      const bloodTargets = slot === "execd" ? ["darwin-x64", "darwin-arm64"] : ["darwin-universal"];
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
    return root;
  }

  it.skipIf(process.platform === "win32")(
    "refuses a linked foreign macOS Blood executor slice",
    async () => {
      const root = stageDarwinBloodHelpers();
      const foreign = join(root, "execd", "darwin-x64");
      rmSync(foreign, { recursive: true });
      symlinkSync(join(root, "execd", "darwin-arm64"), foreign);
      await expect(pack("darwin", 3)).rejects.toThrow(/Linked Blood resource/u);
      expect(existsSync(foreign)).toBe(true);
    },
  );

  it("refuses unexpected files alongside macOS Blood executor slices", async () => {
    const root = stageDarwinBloodHelpers();
    const extra = join(root, "execd", "unexpected");
    writeFileSync(extra, "unexpected");
    await expect(pack("darwin", 1)).rejects.toThrow(/Unexpected Blood resources/u);
    expect(existsSync(extra)).toBe(true);
  });

  it.each(["arm64", "x64"] as const)(
    "preserves verified Blood bytes and prunes the other macOS executor for %s",
    async (arch) => {
      const root = stageDarwinBloodHelpers();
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

  function stageBloodFrontendFixture(
    platform: string,
    stagedTargets: string[],
    override?: (root: string) => void,
  ) {
    const resources =
      platform === "darwin"
        ? join(fixture, "Poracode.app", "Contents", "Resources")
        : join(fixture, "resources");
    const root = join(resources, "blood-frontend");
    const artifacts: Record<string, { relativePath: string; bytes: number; sha256: string }> = {};
    for (const target of stagedTargets) {
      const filename = target.startsWith("win32-")
        ? "poracode-blood-frontend.exe"
        : "poracode-blood-frontend";
      const relativePath = `${target}/${filename}`;
      mkdirSync(join(root, target), { recursive: true });
      const data = Buffer.from(`blood-frontend-${target}`);
      writeFileSync(join(root, relativePath), data, { mode: 0o644 });
      artifacts[target] = {
        relativePath,
        bytes: data.length,
        sha256: createHash("sha256").update(data).digest("hex"),
      };
    }
    writeFileSync(
      join(root, "manifest.json"),
      JSON.stringify({
        formatVersion: 1,
        frontend: "poracode-blood-frontend",
        frontendVersion: "0.1.0",
        protocolVersion: 1,
        targets: stagedTargets,
        artifacts,
      }),
    );
    override?.(root);
    return root;
  }

  it.each([
    { arch: 3, target: "darwin-arm64", foreign: "darwin-x64" },
    { arch: 1, target: "darwin-x64", foreign: "darwin-arm64" },
  ])(
    "prunes foreign macOS Blood frontend targets and verifies $target",
    async ({ arch, target, foreign }) => {
      prepare("darwin");
      const root = stageBloodFrontendFixture("darwin", ["darwin-arm64", "darwin-x64"]);
      await pack("darwin", arch);
      expect(existsSync(join(root, target, "poracode-blood-frontend"))).toBe(true);
      expect(existsSync(join(root, foreign))).toBe(false);
      const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
      expect(manifest.targets).toEqual([target]);
      expect(Object.keys(manifest.artifacts)).toEqual([target]);
      expect(
        process.platform === "win32" ||
          (statSync(join(root, target, "poracode-blood-frontend")).mode & 0o111) === 0o111,
      ).toBe(true);
    },
  );

  it("accepts a universal macOS Blood frontend for both arm64 and x64 packages", async () => {
    for (const arch of [3, 1]) {
      prepare("darwin");
      const root = stageBloodFrontendFixture("darwin", ["darwin-universal"]);
      await pack("darwin", arch);
      expect(existsSync(join(root, "darwin-universal", "poracode-blood-frontend"))).toBe(true);
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("preserves regular Blood frontend assets across target pruning", async () => {
    prepare("darwin");
    const root = stageBloodFrontendFixture(
      "darwin",
      ["darwin-arm64", "darwin-x64"],
      (bundleRoot) => {
        mkdirSync(join(bundleRoot, "assets", "locales"), { recursive: true });
        writeFileSync(join(bundleRoot, "assets", "contract.json"), "{}");
        writeFileSync(join(bundleRoot, "assets", "locales", "en.json"), "{}");
      },
    );
    await pack("darwin", 3);
    expect(existsSync(join(root, "darwin-arm64", "poracode-blood-frontend"))).toBe(true);
    expect(existsSync(join(root, "darwin-x64"))).toBe(false);
    expect(readFileSync(join(root, "assets", "contract.json"), "utf8")).toBe("{}");
    expect(readFileSync(join(root, "assets", "locales", "en.json"), "utf8")).toBe("{}");
  });

  it.skipIf(process.platform === "win32")(
    "rejects symlinked Blood frontend assets during afterPack",
    async () => {
      prepare("darwin");
      const root = stageBloodFrontendFixture("darwin", ["darwin-arm64"], (bundleRoot) => {
        mkdirSync(join(bundleRoot, "assets", "locales"), { recursive: true });
        writeFileSync(join(bundleRoot, "assets", "contract.json"), "{}");
      });
      const outside = join(fixture, "outside-asset");
      writeFileSync(outside, "x");
      symlinkSync(outside, join(root, "assets", "locales", "evil.json"));
      await expect(pack("darwin", 3)).rejects.toThrow(/Linked Blood frontend resource/u);
    },
  );

  it("prunes foreign Linux Blood frontend targets and rejects tampered bytes", async () => {
    prepare("linux");
    const root = stageBloodFrontendFixture("linux", ["linux-x64", "linux-arm64"]);
    await pack("linux", 1);
    expect(existsSync(join(root, "linux-x64", "poracode-blood-frontend"))).toBe(true);
    expect(existsSync(join(root, "linux-arm64"))).toBe(false);

    writeFileSync(join(root, "linux-x64", "poracode-blood-frontend"), "tampered");
    await expect(pack("linux", 1)).rejects.toThrow(/Wrong Blood frontend/u);
  });

  it("removes staged Blood frontend on Windows arm64 and verifies Windows x64", async () => {
    prepare("win32");
    const x64Root = stageBloodFrontendFixture("win32", ["win32-x64"]);
    await pack("win32", 1);
    expect(existsSync(join(x64Root, "win32-x64", "poracode-blood-frontend.exe"))).toBe(true);

    rmSync(fixture, { recursive: true, force: true });
    prepare("win32");
    const arm64Root = stageBloodFrontendFixture("win32", ["win32-x64"]);
    await pack("win32", 3);
    expect(existsSync(arm64Root)).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "rejects symlinked Blood frontend resources during afterPack",
    async () => {
      prepare("linux");
      stageBloodFrontendFixture("linux", ["linux-x64"], (root) => {
        const external = join(fixture, "outside-binary");
        writeFileSync(external, "outside");
        rmSync(join(root, "linux-x64", "poracode-blood-frontend"));
        symlinkSync(external, join(root, "linux-x64", "poracode-blood-frontend"));
      });
      await expect(pack("linux", 1)).rejects.toThrow(/Invalid Blood frontend binary/u);
    },
  );

  it("rejects path traversal in Blood frontend manifest relativePath", async () => {
    prepare("linux");
    stageBloodFrontendFixture("linux", ["linux-x64"], (root) => {
      const manifestPath = join(root, "manifest.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      manifest.artifacts["linux-x64"].relativePath = "../escape/poracode-blood-frontend";
      writeFileSync(manifestPath, JSON.stringify(manifest));
    });
    await expect(pack("linux", 1)).rejects.toThrow(/Unsafe Blood frontend relativePath/u);
  });

  it("drops optional Blood frontend cleanly when staged manifest lacks the packaged arch and rejects corrupt manifests", async () => {
    prepare("darwin");
    const macRoot = stageBloodFrontendFixture("darwin", ["darwin-arm64"]);
    await pack("darwin", 1);
    expect(existsSync(macRoot)).toBe(false);

    rmSync(fixture, { recursive: true, force: true });
    prepare("linux");
    const linuxRoot = stageBloodFrontendFixture("linux", ["linux-x64"]);
    await pack("linux", 3);
    expect(existsSync(linuxRoot)).toBe(false);

    rmSync(fixture, { recursive: true, force: true });
    prepare("linux");
    stageBloodFrontendFixture("linux", ["linux-x64"], (root) => {
      writeFileSync(join(root, "manifest.json"), "{not-valid-json");
    });
    await expect(pack("linux", 3)).rejects.toThrow(SyntaxError);
  });

  it("keeps build/blood-frontend.cjs constants and manifest schema in parity with src/shared/bloodFrontend.ts", () => {
    expect(bloodFrontend.FRONTEND_NAME).toBe(BLOOD_FRONTEND_NAME);
    expect(bloodFrontend.MANIFEST_FORMAT_VERSION).toBe(BLOOD_FRONTEND_MANIFEST_FORMAT_VERSION);
    expect(bloodFrontend.PROTOCOL_VERSION).toBe(BLOOD_FRONTEND_PROTOCOL_VERSION);
    expect(bloodFrontend.MAX_BINARY_BYTES).toBe(BLOOD_FRONTEND_MAX_BYTES);
    expect(bloodFrontend.VALID_TARGETS).toEqual([...BLOOD_FRONTEND_TARGETS]);

    prepare("linux");
    const root = stageBloodFrontendFixture("linux", ["linux-x64"]);
    const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
    const parsed = bloodFrontendManifestSchema.parse(manifest);
    expect(parsed.frontend).toBe(bloodFrontend.FRONTEND_NAME);
    expect(parsed.formatVersion).toBe(bloodFrontend.MANIFEST_FORMAT_VERSION);
    expect(parsed.protocolVersion).toBe(bloodFrontend.PROTOCOL_VERSION);
    expect(parsed.targets).toEqual(["linux-x64"]);
  });
});

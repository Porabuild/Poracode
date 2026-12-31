import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bloodFrontendBinaryName, type BloodFrontendTarget } from "@/shared/bloodFrontend";
import { probeBloodFrontendHello, verifyStagedBinary } from "./bloodFrontendVerification";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function stageFixture(
  resourcesDir: string,
  platform: NodeJS.Platform,
  target: BloodFrontendTarget,
) {
  const root = join(resourcesDir, "blood-frontend");
  const filename = bloodFrontendBinaryName(platform);
  const binaryPath = join(root, target, filename);
  mkdirSync(join(root, target), { recursive: true });
  const content = Buffer.from("staged-blood-frontend-binary");
  writeFileSync(binaryPath, content, { mode: 0o755 });
  writeFileSync(
    join(root, "manifest.json"),
    JSON.stringify({
      formatVersion: 1,
      frontend: "poracode-blood-frontend",
      frontendVersion: "0.4.0",
      protocolVersion: 1,
      targets: [target],
      artifacts: {
        [target]: {
          relativePath: `${target}/${filename}`,
          bytes: content.length,
          sha256: createHash("sha256").update(content).digest("hex"),
        },
      },
    }),
  );
  return { root, binaryPath };
}

describe("bloodFrontendVerification runtime assets and hello checks", () => {
  it("accepts staged bundles with regular files under assets/ as well as binary-only bundles", async () => {
    const resourcesDir = createTempDir("bfv-assets-ok-");
    const { root, binaryPath } = stageFixture(resourcesDir, "darwin", "darwin-universal");

    const binaryOnly = await verifyStagedBinary(resourcesDir, "darwin", "arm64", {
      verifyChecksum: true,
    });
    expect(binaryOnly).toEqual({ ok: true, binaryPath, manifestVersion: "0.4.0" });

    mkdirSync(join(root, "assets", "locales"), { recursive: true });
    mkdirSync(join(root, "assets", "fonts"), { recursive: true });
    writeFileSync(join(root, "assets", "contract.json"), "{}");
    writeFileSync(join(root, "assets", "locales", "en.json"), "{}");
    writeFileSync(join(root, "assets", "fonts", "Geist.ttf"), "font");

    const withAssets = await verifyStagedBinary(resourcesDir, "darwin", "arm64", {
      verifyChecksum: true,
    });
    expect(withAssets).toEqual({ ok: true, binaryPath, manifestVersion: "0.4.0" });
  });

  it.skipIf(process.platform === "win32")(
    "rejects symlinked assets root and symlinks nested inside assets/",
    async () => {
      const rootLinkResources = createTempDir("bfv-assets-root-link-");
      const { root: linkedRoot } = stageFixture(rootLinkResources, "linux", "linux-x64");
      const outsideDir = createTempDir("bfv-outside-assets-");
      symlinkSync(outsideDir, join(linkedRoot, "assets"));

      const rootLinkResult = await verifyStagedBinary(rootLinkResources, "linux", "x64", {
        verifyChecksum: false,
      });
      expect(rootLinkResult).toMatchObject({ ok: false, reason: "invalid" });

      const nestedLinkResources = createTempDir("bfv-assets-nested-link-");
      const { root: nestedRoot } = stageFixture(nestedLinkResources, "linux", "linux-x64");
      mkdirSync(join(nestedRoot, "assets", "locales"), { recursive: true });
      const outsideFile = join(outsideDir, "en.json");
      writeFileSync(outsideFile, "{}");
      symlinkSync(outsideFile, join(nestedRoot, "assets", "locales", "en.json"));

      const nestedLinkResult = await verifyStagedBinary(nestedLinkResources, "linux", "x64", {
        verifyChecksum: true,
      });
      expect(nestedLinkResult).toMatchObject({
        ok: false,
        reason: "invalid",
        detail: expect.stringMatching(/symlink/i),
      });
    },
  );

  it("accepts darwin-universal and matching native arch replies from --hello", async () => {
    for (const arch of ["universal", "arm64"]) {
      const result = await probeBloodFrontendHello(
        "/tmp/fake-bin",
        1000,
        "darwin",
        "arm64",
        "0.4.0",
        async () => ({
          stdout: JSON.stringify({
            frontend: "poracode-blood-frontend",
            frontendVersion: "0.4.0",
            protocolVersion: 1,
            platform: "darwin",
            arch,
          }),
        }),
      );
      expect(result.ok).toBe(true);
    }
  });
});

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyServerNativeOverlay, writeCurrentSymlink } from "./serverNativeOverlay";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("applyServerNativeOverlay", () => {
  it("applies cleanly when no N-API wrapper packages are staged", () => {
    const overlayRoot = mkdtempSync(join(tmpdir(), "poracode-overlay-src-"));
    const prefix = mkdtempSync(join(tmpdir(), "poracode-overlay-prefix-"));
    dirs.push(overlayRoot, prefix);
    writeFileSync(
      join(overlayRoot, "overlay.json"),
      `${JSON.stringify({ formatVersion: 1, hostTarget: `${process.platform}-${process.arch}`, targets: [] })}\n`,
    );
    writeFileSync(join(prefix, "package.json"), `${JSON.stringify({ dependencies: {} })}\n`);
    const result = applyServerNativeOverlay({ prefix, overlayRoot });
    expect(result.applied).toBe(true);
  });

  it("applies cleanly when no stage package.json exists", () => {
    const overlayRoot = mkdtempSync(join(tmpdir(), "poracode-overlay-src-"));
    const prefix = mkdtempSync(join(tmpdir(), "poracode-overlay-prefix-"));
    dirs.push(overlayRoot, prefix);
    const result = applyServerNativeOverlay({ prefix, overlayRoot });
    expect(result.applied).toBe(true);
  });
});

describe("writeCurrentSymlink", () => {
  it("points prefix/current at a release directory", () => {
    const prefix = mkdtempSync(join(tmpdir(), "poracode-current-"));
    dirs.push(prefix);
    const release = join(prefix, "releases", "a");
    mkdirSync(release, { recursive: true });
    writeCurrentSymlink(prefix, release);
    writeFileSync(join(release, "marker"), "ok");
    expect(readFileSync(join(prefix, "current", "marker"), "utf8")).toBe("ok");
  });
});

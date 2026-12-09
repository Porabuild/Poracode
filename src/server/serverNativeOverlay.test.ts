import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyServerNativeOverlay, writeCurrentSymlink } from "./serverNativeOverlay";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const hostPlatform = process.platform;
const hostArch = process.arch;
const hostDir = `${hostPlatform}-${hostArch}`;

function sha(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function writeSqliteOverlay(overlayRoot: string, version: string, pinnedInPrefix?: string): string {
  const prefix = mkdtempSync(join(tmpdir(), "poracode-overlay-prefix-"));
  dirs.push(prefix);
  const sqlite = Buffer.from("sqlite-this-machine");
  mkdirSync(join(overlayRoot, "better-sqlite3"), { recursive: true });
  writeFileSync(join(overlayRoot, "better-sqlite3", `${hostDir}.node`), sqlite);
  writeFileSync(
    join(overlayRoot, "better-sqlite3", "overlay.json"),
    `${JSON.stringify({
      formatVersion: 1,
      package: "better-sqlite3",
      version,
      hostTarget: hostDir,
      targets: [
        {
          platform: hostPlatform,
          arch: hostArch,
          dir: hostDir,
          file: `better-sqlite3/${hostDir}.node`,
          sha256: sha(sqlite),
        },
      ],
    })}\n`,
  );
  if (pinnedInPrefix) {
    writeFileSync(
      join(prefix, "package.json"),
      `${JSON.stringify({ dependencies: { "better-sqlite3": pinnedInPrefix } })}\n`,
    );
  }
  return prefix;
}

describe("applyServerNativeOverlay", () => {
  it("validates the staged better-sqlite3 wrapper without copying its binding", () => {
    const overlayRoot = mkdtempSync(join(tmpdir(), "poracode-overlay-src-"));
    dirs.push(overlayRoot);
    const prefix = writeSqliteOverlay(overlayRoot, "13.0.3", "13.0.3");
    const result = applyServerNativeOverlay({ prefix, overlayRoot });
    expect(result.betterSqliteBinding).toBeUndefined();
    expect(existsSync(join(prefix, "lib", "better_sqlite3.node"))).toBe(false);
    expect(existsSync(join(prefix, "node_modules", "better-sqlite3"))).toBe(false);
  });

  it("refuses a better-sqlite3 wrapper version mismatch", () => {
    const overlayRoot = mkdtempSync(join(tmpdir(), "poracode-overlay-src-"));
    dirs.push(overlayRoot);
    const prefix = writeSqliteOverlay(overlayRoot, "13.0.3", "12.0.0");
    expect(() => applyServerNativeOverlay({ prefix, overlayRoot })).toThrow(
      /native overlay mismatch: staged better-sqlite3 13\.0\.3 but package\.json pins 12\.0\.0/u,
    );
  });

  it("applies cleanly when no stage package.json pins a wrapper", () => {
    const overlayRoot = mkdtempSync(join(tmpdir(), "poracode-overlay-src-"));
    dirs.push(overlayRoot);
    const prefix = writeSqliteOverlay(overlayRoot, "13.0.3");
    const result = applyServerNativeOverlay({ prefix, overlayRoot });
    expect(result.betterSqliteBinding).toBeUndefined();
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

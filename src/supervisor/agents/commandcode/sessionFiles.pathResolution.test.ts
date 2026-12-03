import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  commandCodeCwdKey,
  sanitizeCommandCodeCwd,
  sanitizeCommandCodeMcpCwd,
} from "./sessionFiles";

// Wrapper-level coverage for the realpath step the pure `commandCodeCwdKey`
// cases cannot reach: both public sanitizers must key the canonical target of
// a directory link, and fall back to the raw cwd when realpath fails. The
// expected keys come from the independently covered pure owner, never from a
// second slug implementation.

function freshTempDir(): string {
  return mkdtempSync(join(tmpdir(), "poracode-commandcode-slug-"));
}

function linkFixture(root: string): { alias: string; resolved: string } {
  const target = join(root, "canonical-target-dir");
  mkdirSync(target);
  const alias = join(root, "alias-link-dir");
  symlinkSync(target, alias, process.platform === "win32" ? "junction" : "dir");
  return { alias, resolved: realpathSync.native(target) };
}

describe("sanitizeCommandCodeCwd", () => {
  it("resolves a directory link to the canonical target key", () => {
    const root = freshTempDir();
    try {
      const { alias, resolved } = linkFixture(root);
      expect(basename(resolved)).toBe("canonical-target-dir");
      expect(basename(alias)).toBe("alias-link-dir");
      expect(sanitizeCommandCodeCwd(alias)).toBe(commandCodeCwdKey(resolved, "session"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("falls back to the raw path for a missing cwd", () => {
    const root = freshTempDir();
    try {
      const missing = join(root, "definitely-missing-cwd");
      expect(sanitizeCommandCodeCwd(missing)).toBe(commandCodeCwdKey(missing, "session"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("sanitizeCommandCodeMcpCwd", () => {
  it("resolves a directory link to the canonical target key", () => {
    const root = freshTempDir();
    try {
      const { alias, resolved } = linkFixture(root);
      expect(basename(resolved)).toBe("canonical-target-dir");
      expect(basename(alias)).toBe("alias-link-dir");
      expect(sanitizeCommandCodeMcpCwd(alias)).toBe(commandCodeCwdKey(resolved, "mcp"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

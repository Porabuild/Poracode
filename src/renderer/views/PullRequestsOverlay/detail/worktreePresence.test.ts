// @vitest-environment node

import { describe, expect, it } from "vitest";
import type { GitWorktreeInfo } from "@/shared/contracts";
import { isWorktreeMissing } from "./worktreePresence";

const WINDOWS_PATH = "C:\\Work\\Poracode-Fix\\";
const MAIN: GitWorktreeInfo = {
  path: "/work/poracode",
  branch: "main",
  commit: "a",
  isMain: true,
};
const LINKED: GitWorktreeInfo = {
  path: "/work/poracode-fix-pixels",
  branch: "fix/pixels",
  commit: "b",
  isMain: false,
};
const EXTRA: GitWorktreeInfo = {
  path: "/work/poracode-docs",
  branch: "docs/readme",
  commit: "c",
  isMain: false,
};

describe("isWorktreeMissing", () => {
  it("matches the path whatever its separators, case or trailing slash", () => {
    const worktrees: GitWorktreeInfo[] = [
      { path: "/work/poracode", branch: "main", commit: "a", isMain: true },
      { path: "c:/work/poracode-fix", branch: "fix/pixels", commit: "b", isMain: false },
    ];

    expect(isWorktreeMissing(WINDOWS_PATH, worktrees)).toBe(false);
  });

  it("keeps the path when the worktree path is undefined", () => {
    expect(isWorktreeMissing(undefined, [MAIN, LINKED])).toBe(false);
  });

  it("keeps the path while the worktree list is undefined", () => {
    expect(isWorktreeMissing(LINKED.path, undefined)).toBe(false);
  });

  it("keeps the path while the worktree list is empty", () => {
    expect(isWorktreeMissing(LINKED.path, [])).toBe(false);
  });

  it("reports missing when a populated list declares only other worktrees", () => {
    expect(isWorktreeMissing("/work/poracode-removed", [MAIN, LINKED, EXTRA])).toBe(true);
  });
});

import { describe, expect, it } from "vitest";
import { isIgnoredWorkTreeFile } from "./projectWatcherFilters";

describe("isIgnoredWorkTreeFile", () => {
  it("ignores node_modules inside a managed worktree", () => {
    expect(isIgnoredWorkTreeFile(".poracode/worktrees/feature/node_modules/react/index.js")).toBe(
      true,
    );
  });

  it("ignores source files inside a managed worktree", () => {
    expect(isIgnoredWorkTreeFile(".poracode/worktrees/feature/src/app.ts")).toBe(true);
  });

  it("ignores node_modules inside a package", () => {
    expect(isIgnoredWorkTreeFile("packages/cli/node_modules/chalk/index.js")).toBe(true);
  });

  it("ignores target debug output inside a native crate", () => {
    expect(isIgnoredWorkTreeFile("native/mcp-relay/target/debug/deps/lib.rmeta")).toBe(true);
  });

  it("ignores .tmp scratch files", () => {
    expect(isIgnoredWorkTreeFile(".tmp/scratch.txt")).toBe(true);
  });

  it("does not hide .poracode settings", () => {
    expect(isIgnoredWorkTreeFile(".poracode/settings.json")).toBe(false);
  });

  it("does not hide worktrees sources outside .poracode", () => {
    expect(isIgnoredWorkTreeFile("src/worktrees/create.ts")).toBe(false);
  });

  it("does not hide sources under a bare target directory", () => {
    expect(isIgnoredWorkTreeFile("src/target/router.ts")).toBe(false);
  });

  it("does not hide sources under a targeting directory", () => {
    expect(isIgnoredWorkTreeFile("src/targeting/router.ts")).toBe(false);
  });

  it.each([
    "target/x86_64-pc-windows-msvc/release/helper.exe",
    "native/helper/target/aarch64-apple-darwin/debug/helper",
    ".vite/deps/a.js",
    "packages/a/.vite/deps/a.js",
    ".cache/a",
    "packages/a/.cache/a",
    ".swc/a",
    "packages/a/.swc/a",
    ".parcel-cache/a",
    "packages/a/.parcel-cache/a",
  ])("ignores build/cache noise like the native watcher: %s", (path) => {
    expect(isIgnoredWorkTreeFile(path)).toBe(true);
  });
});

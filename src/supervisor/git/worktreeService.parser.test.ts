/**
 * Pure-parser tests for the worktree/branch list parsers. These functions
 * interpret raw `git branch --format` and `git worktree list --porcelain`
 * output — a format change in upstream git or a quoting regression would
 * silently truncate or scramble the result handed to the renderer.
 */

import { describe, expect, it } from "vitest";
import {
  buildBranchListArgs,
  parseBranchListOutput,
  parseWorktreeListOutput,
} from "./worktreeService";

describe("buildBranchListArgs", () => {
  it("emits format + sort flags and omits -a when includeRemote=false", () => {
    expect(buildBranchListArgs(false)).toEqual([
      "branch",
      "--format=%(refname)\t%(objectname)\t%(HEAD)\t%(symref)",
      "--sort=-HEAD",
    ]);
  });

  it("appends -a when includeRemote=true", () => {
    expect(buildBranchListArgs(true)).toEqual([
      "branch",
      "--format=%(refname)\t%(objectname)\t%(HEAD)\t%(symref)",
      "--sort=-HEAD",
      "-a",
    ]);
  });
});

describe("parseBranchListOutput", () => {
  describe("returns empty result for empty output", () => {
    it("empty string", () => {
      expect(parseBranchListOutput("")).toEqual({ current: "", branches: [] });
    });

    it("whitespace-only string", () => {
      expect(parseBranchListOutput("   \n  ")).toEqual({ current: "", branches: [] });
    });
  });

  it("strips refs/heads/ prefix and marks the current branch", () => {
    const output = ["refs/heads/main\tabc123\t*", "refs/heads/feature/x\tdef456\t"].join("\n");

    const result = parseBranchListOutput(output);
    expect(result).toEqual({
      current: "main",
      branches: [
        { name: "main", current: true, commit: "abc123", isRemote: false },
        { name: "feature/x", current: false, commit: "def456", isRemote: false },
      ],
    });
  });

  it("classifies refs/remotes/* as remote branches and records the remote name", () => {
    const output = [
      "refs/remotes/origin/main\tabc123\t",
      "refs/remotes/upstream/release/v2\tdef456\t",
    ].join("\n");

    const result = parseBranchListOutput(output);
    expect(result).toEqual({
      current: "",
      branches: [
        { name: "main", current: false, commit: "abc123", isRemote: true, remote: "origin" },
        {
          name: "release/v2",
          current: false,
          commit: "def456",
          isRemote: true,
          remote: "upstream",
        },
      ],
    });
  });

  it("skips refs/remotes/<remote>/HEAD pseudorefs", () => {
    const output = [
      "refs/remotes/origin/HEAD\tabc123\t",
      "refs/remotes/origin/main\tabc123\t",
    ].join("\n");

    const result = parseBranchListOutput(output);
    expect(result).toEqual({
      current: "",
      branches: [
        { name: "main", current: false, commit: "abc123", isRemote: true, remote: "origin" },
      ],
    });
  });

  it("reports the remote HEAD target as the default branch, preferring origin", () => {
    const output = [
      "refs/heads/feature/x\tdef456\t*\t",
      "refs/remotes/upstream/HEAD\tabc123\t \trefs/remotes/upstream/trunk",
      "refs/remotes/origin/HEAD\tabc123\t \trefs/remotes/origin/main",
      "refs/remotes/origin/main\tabc123\t \t",
    ].join("\n");

    const result = parseBranchListOutput(output);
    expect(result).toEqual({
      current: "feature/x",
      defaultBranch: "origin/main",
      branches: [
        { name: "feature/x", current: true, commit: "def456", isRemote: false },
        { name: "main", current: false, commit: "abc123", isRemote: true, remote: "origin" },
      ],
    });
  });

  it("ignores another remote's HEAD while origin exists without one", () => {
    const output = [
      "refs/remotes/origin/main\tabc123\t \t",
      "refs/remotes/upstream/HEAD\tabc123\t \trefs/remotes/upstream/trunk",
    ].join("\n");
    expect(parseBranchListOutput(output)).toStrictEqual({
      current: "",
      branches: [
        { name: "main", current: false, commit: "abc123", isRemote: true, remote: "origin" },
      ],
    });
  });

  it("uses a non-origin remote's HEAD when the repository has no origin", () => {
    const output = "refs/remotes/upstream/HEAD\tabc123\t \trefs/remotes/upstream/trunk\r\n";
    expect(parseBranchListOutput(output)).toEqual({
      current: "",
      branches: [],
      defaultBranch: "upstream/trunk",
    });
  });

  it("omits the default branch when no remote HEAD is known", () => {
    const result = parseBranchListOutput("refs/heads/main\tabc123\t*\t");
    expect(result).toStrictEqual({
      current: "main",
      branches: [{ name: "main", current: true, commit: "abc123", isRemote: false }],
    });
  });

  it("tolerates missing commit field", () => {
    const result = parseBranchListOutput("refs/heads/orphan\t\t");
    expect(result).toEqual({
      current: "",
      branches: [{ name: "orphan", current: false, commit: "", isRemote: false }],
    });
  });
});

describe("parseWorktreeListOutput", () => {
  it("returns empty list for empty input", () => {
    expect(parseWorktreeListOutput("", "posix")).toEqual({ worktrees: [] });
  });

  it("parses a single worktree block and flags it as isMain", () => {
    const raw = ["worktree /repos/proj", "HEAD abc123", "branch refs/heads/main", ""].join("\n");
    const result = parseWorktreeListOutput(raw, "posix");
    expect(result).toEqual({
      worktrees: [{ path: "/repos/proj", branch: "main", commit: "abc123", isMain: true }],
    });
  });

  it("only flags the first block as isMain in multi-worktree output", () => {
    const raw = [
      "worktree /repos/proj",
      "HEAD aaa",
      "branch refs/heads/main",
      "",
      "worktree /repos/proj-feature",
      "HEAD bbb",
      "branch refs/heads/feature/x",
      "",
      "worktree /repos/proj-detached",
      "HEAD ccc",
      "detached",
    ].join("\n");

    const result = parseWorktreeListOutput(raw, "posix");
    expect(result).toEqual({
      worktrees: [
        { path: "/repos/proj", branch: "main", commit: "aaa", isMain: true },
        { path: "/repos/proj-feature", branch: "feature/x", commit: "bbb", isMain: false },
        { path: "/repos/proj-detached", branch: "", commit: "ccc", isMain: false }, // detached HEAD
      ],
    });
  });

  it("keeps WSL Linux paths verbatim", () => {
    const raw = ["worktree /home/u/proj", "HEAD aaa", "branch refs/heads/main", ""].join("\n");
    const result = parseWorktreeListOutput(raw, "wsl");
    expect(result).toEqual({
      worktrees: [{ path: "/home/u/proj", branch: "main", commit: "aaa", isMain: true }],
    });
  });

  it("normalizes Windows paths via win32 normalize", () => {
    const raw = ["worktree C:/repos/proj/.", "HEAD aaa", "branch refs/heads/main", ""].join("\n");
    const result = parseWorktreeListOutput(raw, "windows");
    // win32.normalize collapses the trailing `/.`
    expect(result).toEqual({
      worktrees: [{ path: "C:\\repos\\proj", branch: "main", commit: "aaa", isMain: true }],
    });
  });

  it("keeps a non-refs/heads branch ref verbatim", () => {
    const raw = ["worktree /repos/proj", "HEAD aaa", "branch refs/tags/v1.0", ""].join("\n");
    const result = parseWorktreeListOutput(raw, "posix");
    expect(result).toEqual({
      worktrees: [{ path: "/repos/proj", branch: "refs/tags/v1.0", commit: "aaa", isMain: true }],
    });
  });

  it("tolerates CRLF line endings (Windows git output)", () => {
    const raw = [
      "worktree C:/repos/proj",
      "HEAD aaa",
      "branch refs/heads/main",
      "",
      "worktree C:/repos/proj-feature",
      "HEAD bbb",
      "branch refs/heads/feature",
      "",
    ].join("\r\n");

    const result = parseWorktreeListOutput(raw, "windows");
    expect(result).toEqual({
      worktrees: [
        { path: "C:\\repos\\proj", branch: "main", commit: "aaa", isMain: true },
        { path: "C:\\repos\\proj-feature", branch: "feature", commit: "bbb", isMain: false },
      ],
    });
  });

  it("ignores a block that has no `worktree` line", () => {
    const raw = [
      "HEAD aaa",
      "branch refs/heads/orphan",
      "",
      "worktree /repos/proj",
      "HEAD bbb",
      "branch refs/heads/main",
    ].join("\n");
    const result = parseWorktreeListOutput(raw, "posix");
    expect(result).toEqual({
      worktrees: [{ path: "/repos/proj", branch: "main", commit: "bbb", isMain: true }],
    });
  });
});

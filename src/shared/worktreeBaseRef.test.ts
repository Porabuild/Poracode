import { describe, expect, it } from "vitest";
import type { GitBranchInfo } from "./contracts";
import {
  isCurrentCheckoutRef,
  localBranchNameFromRef,
  qualifiedRemoteName,
  resolveWorktreeOriginRef,
} from "./worktreeBaseRef";

function local(name: string): GitBranchInfo {
  return { name, current: name === "master", commit: "abc", isRemote: false };
}

function remote(name: string, remoteName = "origin"): GitBranchInfo {
  return { name, current: false, commit: "def", isRemote: true, remote: remoteName };
}

describe("qualifiedRemoteName", () => {
  it("qualifies a remote branch with its remote name", () => {
    expect(qualifiedRemoteName(remote("topic", "upstream"))).toBe("upstream/topic");
  });

  it("returns undefined for a local branch", () => {
    expect(qualifiedRemoteName(local("topic"))).toBeUndefined();
  });

  it("returns undefined for a remote branch without a remote name", () => {
    expect(
      qualifiedRemoteName({ name: "topic", current: false, commit: "def", isRemote: true }),
    ).toBeUndefined();
  });
});

describe("localBranchNameFromRef", () => {
  // strips a known origin prefix even without a branch list.
  it("master on origin", () => {
    expect(localBranchNameFromRef("origin/master")).toBe("master");
  });

  it("a feature branch on origin", () => {
    expect(localBranchNameFromRef("origin/feature/x")).toBe("feature/x");
  });

  it("uses the remote field when the listed remote is not origin", () => {
    expect(localBranchNameFromRef("upstream/release", [remote("release", "upstream")])).toBe(
      "release",
    );
  });

  it("leaves a local name unchanged", () => {
    expect(localBranchNameFromRef("master", [local("master")])).toBe("master");
  });

  it("preserves an exact local branch when its name looks remote-qualified", () => {
    expect(
      localBranchNameFromRef("origin/release", [
        local("origin/release"),
        remote("release", "origin"),
      ]),
    ).toBe("origin/release");
  });
});

describe("resolveWorktreeOriginRef", () => {
  it("keeps an already-qualified remote ref", () => {
    expect(resolveWorktreeOriginRef("origin/master", [local("master"), remote("master")])).toBe(
      "origin/master",
    );
  });

  it("maps a local name to its tracking ref", () => {
    expect(
      resolveWorktreeOriginRef("master", [local("master"), remote("master")], "origin/master"),
    ).toBe("origin/master");
  });

  it("maps a local name to origin even without status.tracking when the remote exists", () => {
    expect(resolveWorktreeOriginRef("feature/x", [local("feature/x"), remote("feature/x")])).toBe(
      "origin/feature/x",
    );
  });

  it("uses tracking when the branch list has not loaded yet", () => {
    expect(resolveWorktreeOriginRef("master", [], "origin/master")).toBe("origin/master");
  });

  it("falls back to the local name when no remote counterpart exists", () => {
    expect(resolveWorktreeOriginRef("wip", [local("wip")])).toBe("wip");
  });

  it("prefers a non-origin remote when that is the only match", () => {
    expect(
      resolveWorktreeOriginRef("release", [local("release"), remote("release", "upstream")]),
    ).toBe("upstream/release");
  });

  it("uses the origin remote when tracking points at another branch", () => {
    expect(
      resolveWorktreeOriginRef("release", [local("release"), remote("release")], "origin/other"),
    ).toBe("origin/release");
  });
});

describe("isCurrentCheckoutRef", () => {
  // matches the local checkout or its tracking ref.
  it("the local checkout name", () => {
    expect(isCurrentCheckoutRef("master", "master", "origin/master")).toBe(true);
  });

  it("the tracking ref", () => {
    expect(isCurrentCheckoutRef("origin/master", "master", "origin/master")).toBe(true);
  });

  it("an unrelated ref", () => {
    expect(isCurrentCheckoutRef("develop", "master", "origin/master")).toBe(false);
  });

  it("rejects the tracking ref when there is no current branch", () => {
    expect(isCurrentCheckoutRef("origin/master", undefined, "origin/master")).toBe(false);
  });
});

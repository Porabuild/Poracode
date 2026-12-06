import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  GitReconcileTrackingRefPayload,
  GitRemoteInfo,
  ProjectLocation,
} from "@/shared/contracts";
import { execGit, parseRemoteUrl } from "./exec";
import {
  confirmedRemoteRepository,
  reconcileTrackingRef,
  sameRepositoryIdentity,
  type TrackingRefReconcileDeps,
} from "./trackingRefReconcile";

const TRACKING_REF = "refs/remotes/origin/feature";
const REPOSITORY = { host: "https://github.com", repository: "Owner/Repo" };
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

interface Fixture {
  bare: string;
  clone: string;
  location: ProjectLocation;
  /** Root commit of `main`, an ancestor of everything else. */
  base: string;
  /** Tip the stale remote-tracking ref still points at. */
  c1: string;
  /** Tip of `feature` locally and on the remote. */
  c2: string;
  commit(text: string): string;
  tracking(): string;
}

/**
 * `origin` is configured with the plain path, then `feature` advances through a
 * `file://` URL spelling of the same repository. That push does not update
 * `refs/remotes/origin/feature`, which is exactly how the tracking ref goes stale.
 */
function createFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "poracode-tracking-ref-"));
  roots.push(root);
  const bare = join(root, "remote.git");
  const clone = join(root, "clone");
  git(root, "init", "-q", "--bare", "-b", "main", bare);
  git(root, "clone", "-q", bare, clone);
  git(clone, "config", "user.name", "Poracode fixture");
  git(clone, "config", "user.email", "fixture@example.test");
  git(clone, "config", "commit.gpgsign", "false");
  git(clone, "config", "core.hooksPath", join(root, "empty-hooks"));
  const commit = (text: string) => {
    writeFileSync(join(clone, "file.txt"), text);
    git(clone, "add", "file.txt");
    git(clone, "commit", "-q", "-m", text);
    return git(clone, "rev-parse", "HEAD");
  };
  const base = commit("base");
  git(clone, "push", "-q", "-u", "origin", "main");
  git(clone, "checkout", "-q", "-b", "feature");
  const c1 = commit("one");
  git(clone, "push", "-q", "-u", "origin", "feature");
  const c2 = commit("two");
  git(clone, "push", "-q", `file://${bare}`, "feature");
  return {
    bare,
    clone,
    location: { kind: "posix", path: clone },
    base,
    c1,
    c2,
    commit,
    tracking: () => git(clone, "rev-parse", "--verify", TRACKING_REF),
  };
}

type PullRequestPayload = Extract<GitReconcileTrackingRefPayload, { mode: "pull-request" }>;
type BranchHeadPayload = Extract<GitReconcileTrackingRefPayload, { mode: "branch-head" }>;

function payload(
  fixture: Fixture,
  pr: Partial<PullRequestPayload["pr"]> = {},
  names: Partial<Pick<PullRequestPayload, "branch" | "remote">> = {},
): PullRequestPayload {
  return {
    mode: "pull-request",
    projectLocation: fixture.location,
    branch: "feature",
    remote: "origin",
    repository: REPOSITORY,
    ...names,
    pr: { state: "open", headSha: fixture.c2, isCrossRepository: false, ...pr },
  };
}

type Lookup = TrackingRefReconcileDeps["lookupRemoteBranchHead"];
type Exec = TrackingRefReconcileDeps["execGit"];
type Resolve = TrackingRefReconcileDeps["resolveRemoteRepository"];
type ResolveForge = TrackingRefReconcileDeps["resolveForgeRepository"];

function deps(
  lookup: Lookup = async () => undefined,
  exec: Exec = execGit,
  resolveRemoteRepository: Resolve = async () => REPOSITORY,
  resolveForgeRepository: ResolveForge = async () => REPOSITORY,
) {
  return {
    execGit: exec,
    lookupRemoteBranchHead: lookup,
    resolveRemoteRepository,
    resolveForgeRepository,
  } satisfies TrackingRefReconcileDeps;
}

function recordingExec() {
  const calls: string[][] = [];
  const exec: Exec = (location, args, options) => {
    calls.push(args);
    return execGit(location, args, options);
  };
  return { calls, exec };
}

/** Runs `race` once, right before the first `update-ref`, like a concurrent fetch would. */
function racingExec(race: () => void): Exec {
  let raced = false;
  return (location, args, options) => {
    if (args[0] === "update-ref" && !raced) {
      raced = true;
      race();
    }
    return execGit(location, args, options);
  };
}

const branchAhead = (fixture: Fixture) =>
  git(fixture.clone, "status", "--porcelain=v2", "-b")
    .split("\n")
    .find((line) => line.startsWith("# branch.ab"));

describe("reconcileTrackingRef — open and draft pull requests", () => {
  it.each(["open", "draft"] as const)(
    "fast-forwards a stale tracking ref to the %s PR head and clears the ahead count",
    async (state) => {
      const fixture = createFixture();
      expect(branchAhead(fixture)).toBe("# branch.ab +1 -0");

      const result = await reconcileTrackingRef(
        fixture.location,
        payload(fixture, { state }),
        deps(),
      );

      expect(result).toEqual({
        changed: true,
        action: "fast-forwarded",
        trackingRef: TRACKING_REF,
        from: fixture.c1,
        to: fixture.c2,
      });
      expect(fixture.tracking()).toBe(fixture.c2);
      expect(branchAhead(fixture)).toBe("# branch.ab +0 -0");
    },
  );

  it("creates a missing tracking ref guarded by the zero object id", async () => {
    const fixture = createFixture();
    git(fixture.clone, "update-ref", "-d", TRACKING_REF);

    const result = await reconcileTrackingRef(fixture.location, payload(fixture), deps());

    expect(result).toEqual({
      changed: true,
      action: "fast-forwarded",
      trackingRef: TRACKING_REF,
      from: null,
      to: fixture.c2,
    });
    expect(fixture.tracking()).toBe(fixture.c2);
  });

  it("changes nothing when the tracking ref already matches", async () => {
    const fixture = createFixture();
    git(fixture.clone, "push", "-q", "origin", "feature");
    expect(fixture.tracking()).toBe(fixture.c2);
    const { calls, exec } = recordingExec();

    const result = await reconcileTrackingRef(
      fixture.location,
      payload(fixture),
      deps(undefined, exec),
    );

    expect(result).toEqual({ changed: false, reason: "up-to-date" });
    expect(calls.some(([command]) => command === "update-ref")).toBe(false);
    expect(fixture.tracking()).toBe(fixture.c2);
  });

  it("refuses when the tracking ref is ahead of the PR head", async () => {
    const fixture = createFixture();
    git(fixture.clone, "push", "-q", "origin", "feature");

    const result = await reconcileTrackingRef(
      fixture.location,
      payload(fixture, { headSha: fixture.c1 }),
      deps(),
    );

    expect(result).toEqual({ changed: false, reason: "not-fast-forward" });
    expect(fixture.tracking()).toBe(fixture.c2);
  });

  it("refuses when the tracking ref and the PR head have diverged", async () => {
    const fixture = createFixture();
    const tree = git(fixture.clone, "rev-parse", `${fixture.base}^{tree}`);
    const diverged = git(fixture.clone, "commit-tree", "-p", fixture.base, "-m", "diverged", tree);

    const result = await reconcileTrackingRef(
      fixture.location,
      payload(fixture, { headSha: diverged }),
      deps(),
    );

    expect(result).toEqual({ changed: false, reason: "not-fast-forward" });
    expect(fixture.tracking()).toBe(fixture.c1);
  });

  it("never fetches for a PR head that is not a local commit", async () => {
    const fixture = createFixture();
    const { calls, exec } = recordingExec();

    const result = await reconcileTrackingRef(
      fixture.location,
      payload(fixture, { headSha: "a".repeat(40) }),
      deps(undefined, exec),
    );

    expect(result).toEqual({ changed: false, reason: "commit-missing" });
    expect(calls.map(([command]) => command)).not.toContain("fetch");
    expect(calls.map(([command]) => command)).not.toContain("update-ref");
    expect(fixture.tracking()).toBe(fixture.c1);
  });

  it("runs no git command at all for a cross-repository PR", async () => {
    const fixture = createFixture();
    const { calls, exec } = recordingExec();

    const result = await reconcileTrackingRef(
      fixture.location,
      payload(fixture, { isCrossRepository: true }),
      deps(undefined, exec),
    );

    expect(result).toEqual({ changed: false, reason: "cross-repository" });
    expect(calls).toEqual([]);
    expect(fixture.tracking()).toBe(fixture.c1);
  });

  it.each([
    ["merge points at another branch", ["config", "branch.feature.merge", "refs/heads/other"]],
    ["remote is another remote", ["config", "branch.feature.remote", "upstream"]],
    ["no upstream is configured", ["config", "--remove-section", "branch.feature"]],
  ])("reports an upstream mismatch when the %s", async (_name, change) => {
    const fixture = createFixture();
    git(fixture.clone, ...change);

    const result = await reconcileTrackingRef(fixture.location, payload(fixture), deps());

    expect(result).toEqual({ changed: false, reason: "upstream-mismatch" });
    expect(fixture.tracking()).toBe(fixture.c1);
  });

  it.each<[string, Resolve]>([
    ["another repository", async () => ({ host: REPOSITORY.host, repository: "Owner/Other" })],
    ["another host", async () => ({ host: "https://gitlab.com", repository: "Owner/Repo" })],
    [
      "the same host on another port",
      async () => ({ host: "https://github.com:8443", repository: "Owner/Repo" }),
    ],
    ["no resolvable repository", async () => undefined],
    [
      "a failing resolver",
      async () => {
        throw new Error("remote not found");
      },
    ],
  ])("reports a repository mismatch for %s and leaves the ref alone", async (_name, resolve) => {
    const fixture = createFixture();
    const { calls, exec } = recordingExec();

    const result = await reconcileTrackingRef(
      fixture.location,
      payload(fixture),
      deps(undefined, exec, resolve),
    );

    expect(result).toEqual({ changed: false, reason: "repository-mismatch" });
    expect(calls.some(([command]) => command === "update-ref")).toBe(false);
    expect(fixture.tracking()).toBe(fixture.c1);
  });

  it.each([
    ["a bare host, lowercase owner and a .git suffix", "github.com", "owner/repo.git"],
    ["a capitalised host and surrounding slashes", "https://GitHub.com", "/OWNER/REPO/"],
    ["an explicit default port", "https://github.com:443", "Owner/Repo"],
  ])("matches the repository ignoring case and spelling: %s", async (_name, host, repository) => {
    const fixture = createFixture();

    const result = await reconcileTrackingRef(
      fixture.location,
      payload(fixture),
      deps(undefined, execGit, async () => ({ host, repository })),
    );

    expect(result).toMatchObject({ changed: true, action: "fast-forwarded", to: fixture.c2 });
    expect(fixture.tracking()).toBe(fixture.c2);
  });

  it.each([
    ["a leading dash", { branch: "--upload-pack=x" }],
    ["parent segments", { branch: "a..b" }],
    ["a space", { remote: "my remote" }],
  ])("rejects a branch or remote name with %s without running git", async (_name, names) => {
    const fixture = createFixture();
    const { calls, exec } = recordingExec();

    const result = await reconcileTrackingRef(
      fixture.location,
      payload(fixture, {}, names),
      deps(undefined, exec),
    );

    expect(result).toEqual({ changed: false, reason: "error" });
    expect(calls).toEqual([]);
  });

  it("returns an error, not an exception, when a concurrent fetch moves the ref first", async () => {
    const fixture = createFixture();
    const exec = racingExec(() => git(fixture.clone, "update-ref", TRACKING_REF, fixture.base));

    const result = await reconcileTrackingRef(
      fixture.location,
      payload(fixture),
      deps(undefined, exec),
    );

    expect(result).toEqual({ changed: false, reason: "error" });
    expect(fixture.tracking()).toBe(fixture.base);
  });
});

describe("reconcileTrackingRef — merged and closed pull requests", () => {
  it("prunes the tracking ref once the remote branch is gone and the local tip is merged", async () => {
    const fixture = createFixture();
    git(fixture.clone, "push", "-q", "--delete", `file://${fixture.bare}`, "feature");
    expect(branchAhead(fixture)).toBe("# branch.ab +1 -0");

    const result = await reconcileTrackingRef(
      fixture.location,
      payload(fixture, { state: "merged" }),
      deps(async () => ({ exists: false })),
    );

    expect(result).toEqual({
      changed: true,
      action: "pruned",
      trackingRef: TRACKING_REF,
      from: fixture.c1,
      to: null,
    });
    expect(git(fixture.clone, "for-each-ref", TRACKING_REF)).toBe("");
    expect(branchAhead(fixture)).toBeUndefined();
    // Like `fetch --prune`, the upstream configuration stays.
    expect(git(fixture.clone, "config", "branch.feature.remote")).toBe("origin");
    expect(git(fixture.clone, "config", "branch.feature.merge")).toBe("refs/heads/feature");
  });

  it("prunes when the local tip is an ancestor of the merged head", async () => {
    const fixture = createFixture();
    const merged = fixture.commit("three");
    git(fixture.clone, "reset", "-q", "--hard", fixture.c2);

    const result = await reconcileTrackingRef(
      fixture.location,
      payload(fixture, { state: "merged", headSha: merged }),
      deps(async () => ({ exists: false })),
    );

    expect(result).toMatchObject({ changed: true, action: "pruned", from: fixture.c1 });
    expect(git(fixture.clone, "for-each-ref", TRACKING_REF)).toBe("");
  });

  it("keeps the ref of a closed, unmerged PR whose remote branch is gone", async () => {
    const fixture = createFixture();
    git(fixture.clone, "push", "-q", "--delete", `file://${fixture.bare}`, "feature");

    const result = await reconcileTrackingRef(
      fixture.location,
      payload(fixture, { state: "closed" }),
      deps(async () => ({ exists: false })),
    );

    expect(result).toEqual({ changed: false, reason: "not-merged" });
    expect(fixture.tracking()).toBe(fixture.c1);
  });

  it("still fast-forwards for a closed PR whose remote branch exists", async () => {
    const fixture = createFixture();

    const result = await reconcileTrackingRef(
      fixture.location,
      payload(fixture, { state: "closed" }),
      deps(async () => ({ exists: true, sha: fixture.c2 })),
    );

    expect(result).toMatchObject({ changed: true, action: "fast-forwarded", to: fixture.c2 });
  });

  it("keeps the ref when the local branch has commits beyond the merged head", async () => {
    const fixture = createFixture();
    fixture.commit("unpushed work");

    const result = await reconcileTrackingRef(
      fixture.location,
      payload(fixture, { state: "merged" }),
      deps(async () => ({ exists: false })),
    );

    expect(result).toEqual({ changed: false, reason: "local-not-in-merged-head" });
    expect(fixture.tracking()).toBe(fixture.c1);
  });

  it("keeps the ref when the merged head is not a local commit", async () => {
    const fixture = createFixture();

    const result = await reconcileTrackingRef(
      fixture.location,
      payload(fixture, { state: "merged", headSha: "b".repeat(40) }),
      deps(async () => ({ exists: false })),
    );

    expect(result).toEqual({ changed: false, reason: "local-not-in-merged-head" });
    expect(fixture.tracking()).toBe(fixture.c1);
  });

  it("reports there is nothing to prune when the tracking ref is already gone", async () => {
    const fixture = createFixture();
    git(fixture.clone, "update-ref", "-d", TRACKING_REF);

    const result = await reconcileTrackingRef(
      fixture.location,
      payload(fixture, { state: "merged" }),
      deps(async () => ({ exists: false })),
    );

    expect(result).toEqual({ changed: false, reason: "no-tracking-ref" });
  });

  it.each([
    ["the forge cannot answer", async () => undefined],
    [
      "the lookup throws",
      async () => {
        throw new Error("network down");
      },
    ],
  ] satisfies [string, Lookup][])("changes nothing when %s", async (_name, lookup) => {
    const fixture = createFixture();

    const result = await reconcileTrackingRef(
      fixture.location,
      payload(fixture, { state: "merged" }),
      deps(lookup),
    );

    expect(result).toEqual({ changed: false, reason: "head-unknown" });
    expect(fixture.tracking()).toBe(fixture.c1);
  });

  it("fast-forwards to the branch tip the forge reports, even beyond the PR head", async () => {
    const fixture = createFixture();

    const result = await reconcileTrackingRef(
      fixture.location,
      payload(fixture, { state: "merged", headSha: fixture.c1 }),
      deps(async () => ({ exists: true, sha: fixture.c2 })),
    );

    expect(result).toEqual({
      changed: true,
      action: "fast-forwarded",
      trackingRef: TRACKING_REF,
      from: fixture.c1,
      to: fixture.c2,
    });
    expect(branchAhead(fixture)).toBe("# branch.ab +0 -0");
  });

  it("treats a malformed forge object id as unknown", async () => {
    const fixture = createFixture();

    const result = await reconcileTrackingRef(
      fixture.location,
      payload(fixture, { state: "merged" }),
      deps(async () => ({ exists: true, sha: "--not-a-sha" })),
    );

    expect(result).toEqual({ changed: false, reason: "head-unknown" });
    expect(fixture.tracking()).toBe(fixture.c1);
  });

  it("returns an error, not an exception, when a concurrent fetch moves the ref before the prune", async () => {
    const fixture = createFixture();
    const exec = racingExec(() => git(fixture.clone, "update-ref", TRACKING_REF, fixture.c2));

    const result = await reconcileTrackingRef(
      fixture.location,
      payload(fixture, { state: "merged" }),
      deps(async () => ({ exists: false }), exec),
    );

    expect(result).toEqual({ changed: false, reason: "error" });
    expect(fixture.tracking()).toBe(fixture.c2);
  });

  it("refuses the prune when the local branch gained a commit just before it", async () => {
    const fixture = createFixture();
    const exec: Exec = (location, args, options) => {
      if (args[0] === "update-ref" && args[1] === "--stdin") fixture.commit("raced local work");
      return execGit(location, args, options);
    };

    const result = await reconcileTrackingRef(
      fixture.location,
      payload(fixture, { state: "merged" }),
      deps(async () => ({ exists: false }), exec),
    );

    expect(result).toEqual({ changed: false, reason: "error" });
    expect(fixture.tracking()).toBe(fixture.c1);
  });

  it("prunes on WSL through the update-ref --stdin transaction with its input forwarded", async () => {
    const fixture = createFixture();
    const wsl: ProjectLocation = {
      kind: "wsl",
      distro: "Ubuntu",
      linuxPath: fixture.clone,
      uncPath: `\\\\wsl.localhost\\Ubuntu${fixture.clone}`,
    };
    const transactions: Array<{ location: ProjectLocation; args: string[]; input?: string }> = [];
    // Answers every call from the real fixture repository, as the bridge would,
    // and records the WSL-located stdin transaction.
    const exec: Exec = (location, args, options) => {
      if (args[0] === "update-ref" && args[1] === "--stdin") {
        transactions.push({
          location,
          args,
          ...(options?.input !== undefined ? { input: options.input } : {}),
        });
      }
      return execGit(fixture.location, args, options);
    };

    const result = await reconcileTrackingRef(
      wsl,
      { ...payload(fixture, { state: "merged" }), projectLocation: wsl },
      deps(async () => ({ exists: false }), exec),
    );

    expect(result).toEqual({
      changed: true,
      action: "pruned",
      trackingRef: TRACKING_REF,
      from: fixture.c1,
      to: null,
    });
    expect(transactions).toEqual([
      {
        location: wsl,
        args: ["update-ref", "--stdin"],
        input: `verify refs/heads/feature ${fixture.c2}\ndelete ${TRACKING_REF} ${fixture.c1}\n`,
      },
    ]);
    expect(git(fixture.clone, "for-each-ref", TRACKING_REF)).toBe("");
  });

  it("still fast-forwards on WSL, which needs no stdin", async () => {
    const fixture = createFixture();
    const wsl: ProjectLocation = {
      kind: "wsl",
      distro: "Ubuntu",
      linuxPath: fixture.clone,
      uncPath: `\\\\wsl.localhost\\Ubuntu${fixture.clone}`,
    };
    const exec: Exec = (_location, args, options) => execGit(fixture.location, args, options);

    const result = await reconcileTrackingRef(
      wsl,
      { ...payload(fixture), projectLocation: wsl },
      deps(undefined, exec),
    );

    expect(result).toMatchObject({ changed: true, action: "fast-forwarded", to: fixture.c2 });
  });
});

function branchHeadPayload(
  fixture: Fixture,
  names: Partial<Pick<BranchHeadPayload, "branch" | "remote">> = {},
): BranchHeadPayload {
  return {
    mode: "branch-head",
    projectLocation: fixture.location,
    branch: "feature",
    remote: "origin",
    ...names,
  };
}

const reflogSubject = (fixture: Fixture) =>
  git(fixture.clone, "reflog", "show", "--format=%gs", "-n", "1", TRACKING_REF);

describe("reconcileTrackingRef — branch-head mode", () => {
  const exists =
    (sha: string): Lookup =>
    async () => ({ exists: true, sha });

  it("fast-forwards to the forge branch tip with its own reflog message", async () => {
    const fixture = createFixture();

    const result = await reconcileTrackingRef(
      fixture.location,
      branchHeadPayload(fixture),
      deps(exists(fixture.c2)),
    );

    expect(result).toEqual({
      changed: true,
      action: "fast-forwarded",
      trackingRef: TRACKING_REF,
      from: fixture.c1,
      to: fixture.c2,
    });
    expect(fixture.tracking()).toBe(fixture.c2);
    expect(reflogSubject(fixture)).toBe("poracode: reconcile tracking ref from forge branch");
    expect(branchAhead(fixture)).toBe("# branch.ab +0 -0");
  });

  it("changes nothing when the tracking ref already matches", async () => {
    const fixture = createFixture();
    git(fixture.clone, "push", "-q", "origin", "feature");

    await expect(
      reconcileTrackingRef(fixture.location, branchHeadPayload(fixture), deps(exists(fixture.c2))),
    ).resolves.toEqual({ changed: false, reason: "up-to-date" });
  });

  it("reports remote-branch-missing and leaves the ref untouched", async () => {
    const fixture = createFixture();

    await expect(
      reconcileTrackingRef(
        fixture.location,
        branchHeadPayload(fixture),
        deps(async () => ({ exists: false })),
      ),
    ).resolves.toEqual({ changed: false, reason: "remote-branch-missing" });
    expect(fixture.tracking()).toBe(fixture.c1);
  });

  it("never prunes when the remote branch is gone and the local tip is contained", async () => {
    const fixture = createFixture();
    const { calls, exec } = recordingExec();

    const result = await reconcileTrackingRef(
      fixture.location,
      branchHeadPayload(fixture),
      deps(async () => ({ exists: false }), exec),
    );

    expect(result).toEqual({ changed: false, reason: "remote-branch-missing" });
    expect(fixture.tracking()).toBe(fixture.c1);
    expect(calls.some((args) => args[0] === "update-ref")).toBe(false);
  });

  it.each([
    ["is undefined", async () => undefined],
    [
      "throws",
      async () => {
        throw new Error("forge unavailable");
      },
    ],
  ] satisfies Array<[string, ResolveForge]>)(
    "reports head-unknown when the forge identity %s",
    async (_name, resolveForge) => {
      const fixture = createFixture();
      const lookup = vi.fn<Lookup>(exists(fixture.c2));

      const result = await reconcileTrackingRef(
        fixture.location,
        branchHeadPayload(fixture),
        deps(lookup, execGit, async () => REPOSITORY, resolveForge),
      );

      expect(result).toEqual({ changed: false, reason: "head-unknown" });
      expect(lookup).not.toHaveBeenCalled();
      expect(fixture.tracking()).toBe(fixture.c1);
    },
  );

  it("reports head-unknown when the forge lookup answers nothing or throws", async () => {
    const fixture = createFixture();

    await expect(
      reconcileTrackingRef(
        fixture.location,
        branchHeadPayload(fixture),
        deps(async () => undefined),
      ),
    ).resolves.toEqual({ changed: false, reason: "head-unknown" });
    await expect(
      reconcileTrackingRef(
        fixture.location,
        branchHeadPayload(fixture),
        deps(async () => {
          throw new Error("boom");
        }),
      ),
    ).resolves.toEqual({ changed: false, reason: "head-unknown" });
    expect(fixture.tracking()).toBe(fixture.c1);
  });

  it("reports head-unknown for a malformed forge object id", async () => {
    const fixture = createFixture();

    await expect(
      reconcileTrackingRef(fixture.location, branchHeadPayload(fixture), deps(exists("not-a-sha"))),
    ).resolves.toEqual({ changed: false, reason: "head-unknown" });
  });

  it("refuses when the remote URL is not the forge repository of the checkout", async () => {
    const fixture = createFixture();
    const lookup = vi.fn<Lookup>(exists(fixture.c2));

    const result = await reconcileTrackingRef(
      fixture.location,
      branchHeadPayload(fixture),
      deps(lookup, execGit, async () => ({ host: REPOSITORY.host, repository: "Other/Repo" })),
    );

    expect(result).toEqual({ changed: false, reason: "repository-mismatch" });
    expect(lookup).not.toHaveBeenCalled();
    expect(fixture.tracking()).toBe(fixture.c1);
  });

  it("refuses when the remote URL identity cannot be resolved", async () => {
    const fixture = createFixture();

    await expect(
      reconcileTrackingRef(
        fixture.location,
        branchHeadPayload(fixture),
        deps(exists(fixture.c2), execGit, async () => undefined),
      ),
    ).resolves.toEqual({ changed: false, reason: "repository-mismatch" });
  });

  it("refuses when the upstream of the branch is not the remote", async () => {
    const fixture = createFixture();
    git(fixture.clone, "config", "branch.feature.remote", "other");

    await expect(
      reconcileTrackingRef(fixture.location, branchHeadPayload(fixture), deps(exists(fixture.c2))),
    ).resolves.toEqual({ changed: false, reason: "upstream-mismatch" });
  });

  it("refuses with commit-missing when the forge tip is not a local commit", async () => {
    const fixture = createFixture();

    await expect(
      reconcileTrackingRef(
        fixture.location,
        branchHeadPayload(fixture),
        deps(exists("a".repeat(40))),
      ),
    ).resolves.toEqual({ changed: false, reason: "commit-missing" });
    expect(fixture.tracking()).toBe(fixture.c1);
  });

  it("refuses with not-fast-forward when the tracking ref is ahead of the forge tip", async () => {
    const fixture = createFixture();

    await expect(
      reconcileTrackingRef(
        fixture.location,
        branchHeadPayload(fixture),
        deps(exists(fixture.base)),
      ),
    ).resolves.toEqual({ changed: false, reason: "not-fast-forward" });
    expect(fixture.tracking()).toBe(fixture.c1);
  });

  it("returns an error when a concurrent fetch moves the ref first", async () => {
    const fixture = createFixture();
    const exec = racingExec(() => git(fixture.clone, "update-ref", TRACKING_REF, fixture.base));

    await expect(
      reconcileTrackingRef(
        fixture.location,
        branchHeadPayload(fixture),
        deps(exists(fixture.c2), exec),
      ),
    ).resolves.toEqual({ changed: false, reason: "error" });
    expect(fixture.tracking()).toBe(fixture.base);
  });

  it("still fast-forwards on WSL, which needs no stdin", async () => {
    const fixture = createFixture();
    const wslLocation: ProjectLocation = {
      kind: "wsl",
      distro: "Ubuntu",
      linuxPath: fixture.clone,
      uncPath: `\\\\wsl.localhost\\Ubuntu${fixture.clone}`,
    };
    const exec: Exec = (_location, args, options) => execGit(fixture.location, args, options);

    const result = await reconcileTrackingRef(
      wslLocation,
      { ...branchHeadPayload(fixture), projectLocation: wslLocation },
      deps(exists(fixture.c2), exec),
    );

    expect(result).toMatchObject({ changed: true, action: "fast-forwarded", to: fixture.c2 });
  });

  it("rejects invalid branch and remote names without running git", async () => {
    const fixture = createFixture();
    const { calls, exec } = recordingExec();

    await expect(
      reconcileTrackingRef(
        fixture.location,
        branchHeadPayload(fixture, { branch: "--bad" }),
        deps(exists(fixture.c2), exec),
      ),
    ).resolves.toEqual({ changed: false, reason: "error" });
    expect(calls).toEqual([]);
  });
});

describe("sameRepositoryIdentity", () => {
  const identity = (host: string, repository = "Owner/Repo") => ({ host, repository });

  it.each([
    ["https://github.com", "github.com"],
    ["https://GitHub.com/", "github.com"],
    ["https://github.com:443", "github.com"],
    ["http://github.com:80", "github.com"],
  ])("treats %s and %s as the same authority", (a, b) => {
    expect(sameRepositoryIdentity(identity(a), identity(b))).toBe(true);
  });

  it.each([
    ["https://github.com:8443", "github.com"],
    ["https://github.com:8443", "https://github.com:9443"],
    ["https://github.com", "https://gitlab.com"],
    ["not a host", "github.com"],
  ])("treats %s and %s as different authorities", (a, b) => {
    expect(sameRepositoryIdentity(identity(a), identity(b))).toBe(false);
  });

  it("ignores repository case, slashes and a .git suffix but not a different path", () => {
    expect(
      sameRepositoryIdentity(
        identity("github.com", "OWNER/Repo.git"),
        identity("github.com", "/owner/repo/"),
      ),
    ).toBe(true);
    expect(
      sameRepositoryIdentity(identity("github.com", "owner/repo"), identity("github.com", "o/r")),
    ).toBe(false);
  });
});

describe("confirmedRemoteRepository", () => {
  const info = (url: string): GitRemoteInfo | null => parseRemoteUrl(url);

  it("returns the forge identity of a canonical HTTPS remote", () => {
    expect(confirmedRemoteRepository(info("https://github.com/Owner/Repo.git"), "origin")).toEqual({
      host: "https://github.com",
      repository: "Owner/Repo",
    });
  });

  it("keeps a non-default port in the identity", () => {
    expect(
      confirmedRemoteRepository(info("https://git.example:8443/team/app.git"), "origin"),
    ).toEqual({ host: "https://git.example:8443", repository: "team/app" });
  });

  it.each([
    ["an scp-style SSH url", "git@github.com:Owner/Repo.git"],
    ["an ssh:// url", "ssh://git@github.com/Owner/Repo.git"],
    ["a file path", "/srv/git/Owner/Repo.git"],
    ["a file:// url", "file:///srv/git/Owner/Repo.git"],
  ])("answers nothing for %s", (_name, url) => {
    expect(confirmedRemoteRepository(info(url), "origin")).toBeUndefined();
  });

  it("answers nothing without remote info or with an unparseable url", () => {
    expect(confirmedRemoteRepository(null, "origin")).toBeUndefined();
    expect(
      confirmedRemoteRepository(
        { url: "https://", platform: "unknown", owner: "o", repo: "r" },
        "origin",
      ),
    ).toBeUndefined();
  });
});

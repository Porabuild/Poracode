import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { GitStatusResult, ProjectLocation } from "@/shared/contracts";
import { GitService } from "../git";
import {
  COMMON_DIR_CACHE_TTL_MS,
  MAX_PROBLEM_ENTRIES,
  RemoteFetchProblemRegistry,
} from "./remoteFetchProblems";

const roots: string[] = [];
const BAD_URL = "http://user:supersecrettoken@127.0.0.1:1/owner/repo.git";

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

function createRepos() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "poracode-fetch-problem-")));
  roots.push(root);
  const bare = join(root, "remote.git");
  const clone = join(root, "clone");
  const linked = join(root, "linked");
  git(root, "init", "-q", "--bare", "-b", "main", bare);
  git(root, "clone", "-q", bare, clone);
  git(clone, "config", "user.name", "Poracode fixture");
  git(clone, "config", "user.email", "fixture@example.test");
  git(clone, "config", "commit.gpgsign", "false");
  writeFileSync(join(clone, "file.txt"), "base");
  git(clone, "add", "file.txt");
  git(clone, "commit", "-q", "-m", "base");
  git(clone, "push", "-q", "-u", "origin", "main");
  git(clone, "worktree", "add", "-q", "-b", "side", linked);
  git(clone, "push", "-q", "-u", "origin", "side");
  const posix = (path: string): ProjectLocation => ({ kind: "posix", path });
  return { clone: posix(clone), linked: posix(linked), clonePath: clone };
}

const breakRemote = (clonePath: string, remote = "origin") => {
  git(clonePath, "remote", remote === "origin" ? "set-url" : "add", remote, BAD_URL);
};

describe("GitService remote fetch problems", () => {
  it("attaches a redacted fetch failure to the project root and its linked worktree", async () => {
    const repos = createRepos();
    const service = new GitService();
    expect((await service.getStatus(repos.clone)).remoteFetchProblem).toBeUndefined();
    breakRemote(repos.clonePath);

    await expect(service.fetch(repos.clone, "origin", true)).rejects.toThrow(/fetch failed/u);

    for (const location of [repos.clone, repos.linked]) {
      const status = await service.getStatus(location);
      expect(status.remoteFetchProblem).toMatchObject({ remote: "origin" });
      const { message, failedAt } = status.remoteFetchProblem!;
      expect(message.length).toBeGreaterThan(0);
      expect(message).not.toContain("supersecrettoken");
      expect(message).toContain("<url>");
      expect(message).not.toContain("http://");
      expect(message).not.toContain("\0");
      expect(Number.isNaN(Date.parse(failedAt))).toBe(false);
    }
    const summary = await service.getStatus(repos.linked, "summary");
    expect(summary.remoteFetchProblem?.remote).toBe("origin");
    const batch = await service.getWorktreeStatusBatch(repos.clone, [
      (repos.clone as { path: string }).path,
      (repos.linked as { path: string }).path,
    ]);
    for (const status of Object.values(batch)) {
      expect(status.remoteFetchProblem?.remote).toBe("origin");
    }
  });

  it("clears the problem after a later successful fetch", async () => {
    const repos = createRepos();
    const service = new GitService();
    const goodUrl = git(repos.clonePath, "remote", "get-url", "origin");
    breakRemote(repos.clonePath);
    await expect(service.fetch(repos.clone, "origin", false)).rejects.toThrow(/fetch failed/u);
    expect((await service.getStatus(repos.linked)).remoteFetchProblem).toBeDefined();

    git(repos.clonePath, "remote", "set-url", "origin", goodUrl);
    await service.fetch(repos.linked, "origin", false);

    expect((await service.getStatus(repos.clone)).remoteFetchProblem).toBeUndefined();
    expect((await service.getStatus(repos.linked)).remoteFetchProblem).toBeUndefined();
  });

  it("does not attach a failure of another remote to an origin-tracking status", async () => {
    const repos = createRepos();
    const service = new GitService();
    breakRemote(repos.clonePath, "upstream");

    await expect(service.fetch(repos.clone, "upstream", false)).rejects.toThrow(/fetch failed/u);

    expect((await service.getStatus(repos.clone)).tracking).toMatch(/^origin\//u);
    expect((await service.getStatus(repos.clone)).remoteFetchProblem).toBeUndefined();
  });

  it("rethrows the original fetch error", async () => {
    const repos = createRepos();
    const service = new GitService();
    breakRemote(repos.clonePath);

    await expect(service.fetch(repos.clone, "origin", false)).rejects.toBeInstanceOf(Error);
  });
});

describe("RemoteFetchProblemRegistry", () => {
  const location: ProjectLocation = { kind: "posix", path: "/repo" };
  const status = (tracking: string): GitStatusResult => ({
    isRepo: true,
    branch: "main",
    tracking,
    hasRemote: true,
    remoteInfo: null,
    ahead: 0,
    behind: 0,
    staged: [],
    unstaged: [],
    totalInsertions: 0,
    totalDeletions: 0,
  });

  it("makes no git call and adds no field while no failure is recorded", async () => {
    const calls: string[][] = [];
    const registry = new RemoteFetchProblemRegistry(async (_location, args) => {
      calls.push(args);
      return "/repo/.git";
    });
    const input = status("origin/main");

    const result = await registry.attach(location, input);
    await registry.clear(location, "origin");

    expect(result).toBe(input);
    expect("remoteFetchProblem" in result).toBe(false);
    expect(calls).toEqual([]);
  });

  it("shares one record between locations that report the same common dir", async () => {
    const registry = new RemoteFetchProblemRegistry(async () => "/repo/.git\n");
    await registry.recordFailure(location, "origin", new Error("fatal: nope"));

    const other: ProjectLocation = { kind: "posix", path: "/repo-linked" };
    const attached = await registry.attach(other, status("origin/side"));

    expect(attached.remoteFetchProblem).toMatchObject({ remote: "origin", message: "fatal: nope" });
  });

  it("keeps git's diagnostic and drops the echoed command line", async () => {
    const registry = new RemoteFetchProblemRegistry(async () => "/repo/.git\n");
    await registry.recordFailure(
      location,
      "origin",
      new Error(
        "Git fetch failed: Command failed: git -c core.quotepath=false fetch --no-auto-gc origin --prune fatal: '/x.git' does not appear to be a git repository",
      ),
    );
    expect(
      (await registry.attach(location, status("origin/main"))).remoteFetchProblem?.message,
    ).toBe("fatal: '/x.git' does not appear to be a git repository");

    await registry.recordFailure(location, "origin", new Error("connection reset"));
    expect(
      (await registry.attach(location, status("origin/main"))).remoteFetchProblem?.message,
    ).toBe("connection reset");
  });

  it("falls back to the location key when the common dir cannot be read", async () => {
    const registry = new RemoteFetchProblemRegistry(async () => {
      throw new Error("not a repository");
    });
    await registry.recordFailure(location, "origin", new Error("boom"));

    expect(
      (await registry.attach(location, status("origin/main"))).remoteFetchProblem,
    ).toBeDefined();
    expect(
      (await registry.attach({ kind: "posix", path: "/elsewhere" }, status("origin/main")))
        .remoteFetchProblem,
    ).toBeUndefined();
  });

  it("uses origin when the status has no tracking branch", async () => {
    const registry = new RemoteFetchProblemRegistry(async () => "/repo/.git");
    await registry.recordFailure(location, "origin", new Error("boom"));

    expect((await registry.attach(location, status(""))).remoteFetchProblem?.remote).toBe("origin");
  });

  it("does not mutate the input status", async () => {
    const registry = new RemoteFetchProblemRegistry(async () => "/repo/.git");
    await registry.recordFailure(location, "origin", new Error("boom"));
    const input = status("origin/main");

    await registry.attach(location, input);

    expect("remoteFetchProblem" in input).toBe(false);
  });
  const wsl = (distro: string): ProjectLocation => ({
    kind: "wsl",
    distro,
    linuxPath: "/home/dev/repo",
    uncPath: `\\\\wsl.localhost\\${distro}\\home\\dev\\repo`,
  });

  it("keeps two WSL distros and a native path with the same common dir apart", async () => {
    const registry = new RemoteFetchProblemRegistry(async () => "/home/dev/repo/.git");
    const native: ProjectLocation = { kind: "posix", path: "/home/dev/repo" };
    const problemOf = async (at: ProjectLocation) =>
      (await registry.attach(at, status("origin/main"))).remoteFetchProblem;
    await registry.recordFailure(wsl("Ubuntu"), "origin", new Error("ubuntu failed"));

    expect((await problemOf(wsl("Ubuntu")))?.message).toBe("ubuntu failed");
    expect(await problemOf(wsl("Debian"))).toBeUndefined();
    expect(await problemOf(native)).toBeUndefined();

    await registry.clear(wsl("Debian"), "origin");
    await registry.clear(native, "origin");
    expect(await problemOf(wsl("Ubuntu"))).toBeDefined();

    await registry.clear(wsl("Ubuntu"), "origin");
    expect(await problemOf(wsl("Ubuntu"))).toBeUndefined();
  });

  it("keeps the fallback keys of two distros apart when the common dir cannot be read", async () => {
    const registry = new RemoteFetchProblemRegistry(async () => {
      throw new Error("not a repository");
    });
    await registry.recordFailure(wsl("Ubuntu"), "origin", new Error("boom"));

    expect(
      (await registry.attach(wsl("Debian"), status("origin/main"))).remoteFetchProblem,
    ).toBeUndefined();
  });

  describe("fallback key while the common dir cannot be resolved", () => {
    const flaky = () => {
      let failing = true;
      const registry = new RemoteFetchProblemRegistry(async () => {
        if (failing) throw new Error("git unavailable");
        return "/repo/.git";
      });
      return { registry, recover: () => (failing = false) };
    };
    const problemOf = async (registry: RemoteFetchProblemRegistry, at = location) =>
      (await registry.attach(at, status("origin/main"))).remoteFetchProblem;

    it("shows a failure recorded during the outage once resolution recovers", async () => {
      const { registry, recover } = flaky();
      await registry.recordFailure(location, "origin", new Error("outage failure"));
      expect((await problemOf(registry))?.message).toBe("outage failure");

      recover();

      expect((await problemOf(registry))?.message).toBe("outage failure");
      // Migrated: a linked worktree of the same repository now sees it too.
      const linked: ProjectLocation = { kind: "posix", path: "/repo-linked" };
      expect((await problemOf(registry, linked))?.message).toBe("outage failure");
    });

    it("clears it with a success after recovery, even before any read", async () => {
      const { registry, recover } = flaky();
      await registry.recordFailure(location, "origin", new Error("outage failure"));
      recover();

      await registry.clear(location, "origin");

      expect(await problemOf(registry)).toBeUndefined();
    });

    it("lets a newer canonical clear win over an older stranded fallback record", async () => {
      const { registry, recover } = flaky();
      await registry.recordFailure(location, "origin", new Error("outage failure"));
      recover();
      const linked: ProjectLocation = { kind: "posix", path: "/repo-linked" };
      await registry.recordFailure(linked, "origin", new Error("canonical failure"));
      await registry.clear(linked, "origin");

      expect(await problemOf(registry)).toBeUndefined();
    });

    it("lets a newer fallback failure replace an older canonical one", async () => {
      const registry = new RemoteFetchProblemRegistry(
        (() => {
          let calls = 0;
          return async (at: ProjectLocation) => {
            calls += 1;
            // The root's lookups fail until its third call; the linked worktree resolves.
            if (at.kind === "posix" && at.path === "/repo" && calls < 3) {
              throw new Error("git unavailable");
            }
            return "/repo/.git";
          };
        })(),
      );
      const linked: ProjectLocation = { kind: "posix", path: "/repo-linked" };
      await registry.recordFailure(linked, "origin", new Error("old canonical")); // call 1
      await registry.recordFailure(location, "origin", new Error("newer fallback")); // call 2 fails

      expect((await problemOf(registry))?.message).toBe("newer fallback"); // call 3 resolves
      expect((await problemOf(registry, linked))?.message).toBe("newer fallback");
    });
  });

  describe("common dir cache expiry", () => {
    it("re-reads the common dir after the TTL so a replaced worktree drops the old warning", async () => {
      let commonDir = "/repo-x/.git";
      let now = 1_000;
      const registry = new RemoteFetchProblemRegistry(
        async () => commonDir,
        () => now,
      );
      await registry.recordFailure(location, "origin", new Error("x failed"));
      commonDir = "/repo-y/.git";

      now += COMMON_DIR_CACHE_TTL_MS - 1;
      expect(
        (await registry.attach(location, status("origin/main"))).remoteFetchProblem?.message,
      ).toBe("x failed");

      now += 2;
      expect(
        (await registry.attach(location, status("origin/main"))).remoteFetchProblem,
      ).toBeUndefined();
    });
  });

  describe("remote names containing a slash", () => {
    const problemOf = async (registry: RemoteFetchProblemRegistry, tracking: string) =>
      (await registry.attach(location, status(tracking))).remoteFetchProblem;
    const newRegistry = () => new RemoteFetchProblemRegistry(async () => "/repo/.git");

    it("attaches a failure of remote team/origin to tracking team/origin/main", async () => {
      const registry = newRegistry();
      await registry.recordFailure(location, "team/origin", new Error("nested failed"));

      expect((await problemOf(registry, "team/origin/main"))?.remote).toBe("team/origin");
    });

    it("lets a recorded clear of team/origin hide a failure of team", async () => {
      const registry = newRegistry();
      await registry.recordFailure(location, "team", new Error("team failed"));
      await registry.clear(location, "team/origin");

      expect(await problemOf(registry, "team/origin/main")).toBeUndefined();
      expect((await problemOf(registry, "team/main"))?.remote).toBe("team");
    });

    it("attaches a failure of origin to a tracking branch that contains a slash", async () => {
      const registry = newRegistry();
      await registry.recordFailure(location, "origin", new Error("origin failed"));

      expect((await problemOf(registry, "origin/feature/x"))?.remote).toBe("origin");
    });
  });

  it("bounds the recorded problems and evicts the oldest first", async () => {
    const registry = new RemoteFetchProblemRegistry(async () => {
      throw new Error("not a repository");
    });
    const at = (index: number): ProjectLocation => ({ kind: "posix", path: `/repo-${index}` });
    for (let index = 0; index < MAX_PROBLEM_ENTRIES + 5; index += 1) {
      await registry.recordFailure(at(index), "origin", new Error(`failed ${index}`));
    }

    const problemOf = async (index: number) =>
      (await registry.attach(at(index), status("origin/main"))).remoteFetchProblem;
    expect(await problemOf(0)).toBeUndefined();
    expect(await problemOf(4)).toBeUndefined();
    expect((await problemOf(5))?.message).toBe("failed 5");
    expect((await problemOf(MAX_PROBLEM_ENTRIES + 4))?.message).toBe(
      `failed ${MAX_PROBLEM_ENTRIES + 4}`,
    );
  });

  describe("update ordering", () => {
    const root: ProjectLocation = { kind: "posix", path: "/repo" };
    const linked: ProjectLocation = { kind: "posix", path: "/repo-linked" };

    /** Lookups for the gated path stay pending until released; others answer at once. */
    function gatedExec(gatedPath: string) {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const exec = async (at: ProjectLocation) => {
        if (at.kind === "posix" && at.path === gatedPath) await gate;
        return "/repo/.git";
      };
      return { exec, release };
    }
    const problemOf = async (registry: RemoteFetchProblemRegistry) =>
      (await registry.attach(root, status("origin/main"))).remoteFetchProblem;

    it("lets a later success win over an earlier failure that is still resolving", async () => {
      const { exec, release } = gatedExec("/repo");
      const registry = new RemoteFetchProblemRegistry(exec);

      const failure = registry.recordFailure(root, "origin", new Error("early failure"));
      await registry.clear(linked, "origin");
      release();
      await failure;

      expect(await problemOf(registry)).toBeUndefined();
    });

    it("lets a later failure win over an earlier success that is still resolving", async () => {
      const { exec, release } = gatedExec("/repo-linked");
      const registry = new RemoteFetchProblemRegistry(exec);
      await registry.recordFailure(root, "origin", new Error("seed failure"));

      const success = registry.clear(linked, "origin");
      await registry.recordFailure(root, "origin", new Error("late failure"));
      release();
      await success;

      expect((await problemOf(registry))?.message).toBe("late failure");
    });

    it("does not skip a clear while an earlier failure is still resolving", async () => {
      const { exec, release } = gatedExec("/repo");
      const registry = new RemoteFetchProblemRegistry(exec);

      const failure = registry.recordFailure(root, "origin", new Error("early failure"));
      const success = registry.clear(linked, "origin");
      release();
      await Promise.all([failure, success]);

      expect(await problemOf(registry)).toBeUndefined();
    });
  });
});

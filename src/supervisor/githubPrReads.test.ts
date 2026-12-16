import { describe, expect, it } from "vitest";
import type { ProjectLocation } from "@/shared/contracts";
import { GitHubService, GhUnavailableError, type GitHubCommandRunner } from "./github";

const location = { kind: "windows" as const, path: "C:\\Users\\demo\\repo" };

const PR_LIST_ARGS = [
  "pr",
  "list",
  "--head",
  "feature/x",
  "--state",
  "all",
  "--limit",
  "20",
  "--json",
  "number,url,state,title,baseRefName,headRefOid,isDraft,reviewDecision,statusCheckRollup,updatedAt,mergeable,mergeStateStatus,author,isCrossRepository",
];
const VIEWER_LOGIN_ARGS = ["api", "user", "--jq", ".login"];
const PR_CHECKS_ARGS = [
  "pr",
  "checks",
  "feature/x",
  "--json",
  "name,state,bucket,link,startedAt,completedAt,workflow",
];

type ScriptedCall = { args: string[]; stdout: string } | { args: string[]; error: unknown };

class ScriptedCommandRunner implements GitHubCommandRunner {
  private readonly calls = new Map<string, ScriptedCall>();

  constructor(script: readonly ScriptedCall[]) {
    for (const call of script) {
      const key = JSON.stringify(call.args);
      if (this.calls.has(key)) {
        throw new Error(`duplicate scripted call: ${call.args.join(" ")}`);
      }
      this.calls.set(key, call);
    }
  }

  run(_location: ProjectLocation, args: string[]): Promise<string> {
    const call = this.calls.get(JSON.stringify(args));
    if (!call) {
      return Promise.reject(new Error(`unscripted gh call: ${args.join(" ")}`));
    }
    return "error" in call ? Promise.reject(call.error) : Promise.resolve(call.stdout);
  }
}

describe("GitHubService", () => {
  describe("getPrForBranch", () => {
    it("returns PR data when a matching PR exists", async () => {
      const runner = new ScriptedCommandRunner([
        {
          args: PR_LIST_ARGS,
          stdout: JSON.stringify([
            {
              number: 40,
              url: "https://github.com/owner/repo/pull/40",
              state: "MERGED",
              title: "Earlier merged attempt",
              baseRefName: "main",
              isDraft: false,
              reviewDecision: "CHANGES_REQUESTED",
              updatedAt: "2026-04-01T10:00:00Z",
            },
            {
              number: 42,
              url: "https://github.com/owner/repo/pull/42",
              state: "OPEN",
              title: "Add feature",
              baseRefName: "main",
              isDraft: false,
              reviewDecision: "APPROVED",
              updatedAt: "2026-04-03T10:00:00Z",
            },
            {
              number: 41,
              url: "https://github.com/owner/repo/pull/41",
              state: "CLOSED",
              title: "Closed duplicate",
              baseRefName: "main",
              isDraft: false,
              reviewDecision: "REVIEW_REQUIRED",
              updatedAt: "2026-04-04T10:00:00Z",
            },
          ]),
        },
        { args: VIEWER_LOGIN_ARGS, stdout: "" },
      ]);

      const result = await new GitHubService(runner).getPrForBranch(location, "feature/x");

      expect(result).toEqual({
        number: 42,
        state: "open",
        title: "Add feature",
        url: "https://github.com/owner/repo/pull/42",
        baseBranch: "main",
        isDraft: false,
        reviewDecision: "APPROVED",
        updatedAt: "2026-04-03T10:00:00Z",
      });
    });

    it("returns null when no PRs match", async () => {
      const runner = new ScriptedCommandRunner([
        { args: PR_LIST_ARGS, stdout: "[]" },
        { args: VIEWER_LOGIN_ARGS, stdout: "" },
      ]);

      const result = await new GitHubService(runner).getPrForBranch(location, "feature/x");

      expect(result).toBeNull();
    });

    it("returns null when the remote repo doesn't exist on GitHub", async () => {
      const runner = new ScriptedCommandRunner([
        {
          args: PR_LIST_ARGS,
          error: new Error(
            "Command failed: gh pr list\nGraphQL: Could not resolve to a Repository with the name 'owner/missing'. (repository)\n",
          ),
        },
        { args: VIEWER_LOGIN_ARGS, stdout: "" },
      ]);

      const result = await new GitHubService(runner).getPrForBranch(location, "feature/x");

      expect(result).toBeNull();
    });

    it("throws a classified error on auth failure", async () => {
      const runner = new ScriptedCommandRunner([
        { args: PR_LIST_ARGS, error: new Error("not logged in to any GitHub hosts") },
        { args: VIEWER_LOGIN_ARGS, stdout: "" },
      ]);

      const rejection = await new GitHubService(runner)
        .getPrForBranch(location, "feature/x")
        .catch((error: unknown) => error);

      if (!(rejection instanceof GhUnavailableError)) {
        throw new Error("expected a GhUnavailableError rejection");
      }
      expect(rejection.kind).toBe("authentication");
      expect(rejection.message).toBe(
        'GitHub CLI is not authenticated. Run "gh auth login" in the terminal.',
      );
    });

    it("throws a classified error when gh is not installed", async () => {
      const runner = new ScriptedCommandRunner([
        { args: PR_LIST_ARGS, error: new Error("ENOENT: command not found") },
        { args: VIEWER_LOGIN_ARGS, stdout: "" },
      ]);

      const rejection = await new GitHubService(runner)
        .getPrForBranch(location, "feature/x")
        .catch((error: unknown) => error);

      if (!(rejection instanceof GhUnavailableError)) {
        throw new Error("expected a GhUnavailableError rejection");
      }
      expect(rejection.kind).toBe("unavailable");
      expect(rejection.message).toBe(
        "GitHub CLI (gh) is not installed or not on PATH. Install it from https://cli.github.com",
      );
    });
  });

  describe("getPrChecks", () => {
    it("parses pending check JSON returned with gh exit code 8", async () => {
      const pendingJson = JSON.stringify([{ name: "Build", state: "PENDING", bucket: "pending" }]);
      const runner = new ScriptedCommandRunner([
        {
          args: PR_CHECKS_ARGS,
          error: Object.assign(new Error("Command failed with exit code 8"), {
            code: 8,
            stdout: pendingJson,
          }),
        },
      ]);

      const result = await new GitHubService(runner).getPrChecks(location, "feature/x");

      expect(result).toEqual({
        checks: [{ name: "Build", state: "PENDING", conclusion: "" }],
      });
    });

    it("returns empty checks when gh returns empty array", async () => {
      const runner = new ScriptedCommandRunner([{ args: PR_CHECKS_ARGS, stdout: "[]" }]);

      const result = await new GitHubService(runner).getPrChecks(location, "feature/x");

      expect(result).toEqual({ checks: [] });
    });

    it("returns empty checks while a new pull request has none reported", async () => {
      const runner = new ScriptedCommandRunner([
        {
          args: PR_CHECKS_ARGS,
          error: Object.assign(
            new Error(
              "Command failed: gh pr checks feature/x --json name\nno checks reported on the 'feature/x' branch\n",
            ),
            { code: 1, stdout: "", stderr: "no checks reported on the 'feature/x' branch\n" },
          ),
        },
      ]);

      const result = await new GitHubService(runner).getPrChecks(location, "feature/x");

      expect(result).toEqual({ checks: [] });
    });

    it("keeps unsupported gh field failures observable", async () => {
      const failure = new Error("Unknown JSON field: futureField");
      const runner = new ScriptedCommandRunner([{ args: PR_CHECKS_ARGS, error: failure }]);

      const rejection = await new GitHubService(runner)
        .getPrChecks(location, "feature/x")
        .catch((error: unknown) => error);

      if (!(rejection instanceof Error)) {
        throw new Error("expected an Error rejection");
      }
      expect(rejection).not.toBeInstanceOf(GhUnavailableError);
      expect(rejection.message).toBe("gh pr checks failed: Unknown JSON field: futureField");
      expect(rejection.cause).toBe(failure);
    });
  });

  describe("remoteBranchHead", () => {
    const SHA = "0123456789abcdef0123456789abcdef01234567";
    const refArgs = (branch: string) => [
      "api",
      "graphql",
      "-F",
      "owner={owner}",
      "-F",
      "name={repo}",
      "-f",
      `qualifiedName=refs/heads/${branch}`,
      "-f",
      "query=query($owner: String!, $name: String!, $qualifiedName: String!) { repository(owner: $owner, name: $name) { ref(qualifiedName: $qualifiedName) { target { oid } } } }",
    ];
    const data = (repository: unknown) => JSON.stringify({ data: { repository } });

    it("returns the branch tip from the exact ref lookup", async () => {
      const runner = new ScriptedCommandRunner([
        { args: refArgs("feature/x"), stdout: data({ ref: { target: { oid: SHA } } }) },
      ]);

      await expect(
        new GitHubService(runner).remoteBranchHead(location, "feature/x"),
      ).resolves.toEqual({ exists: true, sha: SHA });
    });

    it("queries the exact qualified ref name through GraphQL", async () => {
      const calls: string[][] = [];
      const runner: GitHubCommandRunner = {
        run: (_location, args) => {
          calls.push(args);
          return Promise.resolve(data({ ref: { target: { oid: SHA } } }));
        },
      };

      await new GitHubService(runner).remoteBranchHead(location, "feature/x");

      expect(calls).toHaveLength(1);
      expect(calls[0]).toContain("graphql");
      expect(calls[0]).toContain("qualifiedName=refs/heads/feature/x");
    });

    it("reports a deleted branch when the repository resolves and the ref is null", async () => {
      const runner = new ScriptedCommandRunner([
        { args: refArgs("feature/x"), stdout: data({ ref: null }) },
      ]);

      await expect(
        new GitHubService(runner).remoteBranchHead(location, "feature/x"),
      ).resolves.toEqual({ exists: false });
    });

    it.each<[string, (args: string[]) => ScriptedCall]>([
      ["a null repository", (args) => ({ args, stdout: data(null) })],
      ["a missing repository", (args) => ({ args, stdout: JSON.stringify({ data: {} }) })],
      [
        "an errors array",
        (args) => ({
          args,
          stdout: JSON.stringify({
            errors: [{ message: "Could not resolve to a Repository" }],
            data: { repository: { ref: null } },
          }),
        }),
      ],
      [
        "a malformed object id",
        (args) => ({ args, stdout: data({ ref: { target: { oid: "--oops" } } }) }),
      ],
      ["a ref without a target", (args) => ({ args, stdout: data({ ref: {} }) })],
      ["unparseable output", (args) => ({ args, stdout: "not json" })],
      ["an HTTP 404 failure", (args) => ({ args, error: new Error("gh: Not Found (HTTP 404)") })],
      ["a server error", (args) => ({ args, error: new Error("gh: Server Error (HTTP 500)") })],
      [
        "a missing credential",
        (args) => ({
          args,
          error: new Error("gh: To get started with GitHub CLI, run: gh auth login"),
        }),
      ],
    ])("answers nothing after %s", async (_name, outcome) => {
      const runner = new ScriptedCommandRunner([outcome(refArgs("feature/x"))]);

      await expect(
        new GitHubService(runner).remoteBranchHead(location, "feature/x"),
      ).resolves.toBeUndefined();
    });
  });
});

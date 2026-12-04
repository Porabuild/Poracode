import { describe, expect, it } from "vitest";
import { GitHubService, type GitHubCommandRunner } from "./github";

const location = { kind: "windows" as const, path: "C:\\Users\\demo\\repo" };

class RejectingCommandRunner implements GitHubCommandRunner {
  constructor(private readonly error: unknown) {}

  run(): Promise<string> {
    return Promise.reject(this.error);
  }
}

describe("GitHubService", () => {
  describe("listPrs", () => {
    it("preserves the underlying command's exit code through its user-facing wrapper", async () => {
      const original = Object.assign(
        new Error("Command failed: gh private-command\nprivate-stderr"),
        { code: 9 },
      );
      const runner = new RejectingCommandRunner(original);

      const rejection = await new GitHubService(runner)
        .listPrs(location)
        .catch((error: unknown) => error);

      expect(rejection).toBeInstanceOf(Error);
      if (!(rejection instanceof Error)) throw new Error("expected an Error rejection");
      expect(rejection.message).toBe(
        "gh pr list failed: Command failed: gh private-command\nprivate-stderr",
      );
      expect(rejection.cause).toBe(original);
    });

    it("returns an empty map when the remote repo doesn't exist on GitHub", async () => {
      const runner = new RejectingCommandRunner(
        new Error("GraphQL: Could not resolve to a Repository with the name 'owner/missing'."),
      );

      const result = await new GitHubService(runner).listPrs(location);

      expect(result).toEqual({});
    });

    it.each([
      "failed to run git: fatal: not a git repository (or any parent): .git",
      "no repository configured for this command",
    ])("returns an empty map for a non-repository project: %s", async (message) => {
      const runner = new RejectingCommandRunner(new Error(message));

      await expect(new GitHubService(runner).listPrs(location)).resolves.toEqual({});
    });

    it.each([
      "To get started with GitHub CLI, please run:  gh auth login",
      "HTTP 401: Requires authentication (https://api.github.com/graphql)\nTry authenticating with:  gh auth login -h github.com",
      "spawn gh ENOENT",
      "HTTP 401: Bad credentials (https://api.github.com/graphql)",
      "sh: 1: gh: not found",
    ])("returns an empty map when gh is missing or unauthenticated: %s", async (message) => {
      const runner = new RejectingCommandRunner(new Error(message));

      await expect(new GitHubService(runner).listPrs(location)).resolves.toEqual({});
    });

    it("does not hide unrelated gh failures", async () => {
      const original = new Error("GraphQL: API rate limit exceeded");
      const runner = new RejectingCommandRunner(original);

      const rejection = await new GitHubService(runner)
        .listPrs(location)
        .catch((error: unknown) => error);

      expect(rejection).toBeInstanceOf(Error);
      if (!(rejection instanceof Error)) throw new Error("expected an Error rejection");
      expect(rejection.message).toBe("gh pr list failed: GraphQL: API rate limit exceeded");
      expect(rejection.cause).toBe(original);
    });
  });
});

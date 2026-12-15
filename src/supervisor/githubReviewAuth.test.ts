import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ForgeRepository, ProjectLocation } from "@/shared/contracts";

const execFileAsyncMock = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => Promise<{ stdout: string }>>(),
);
const buildAgentCommandMock = vi.hoisted(() =>
  vi.fn<
    (
      location: ProjectLocation,
      command: string,
      args: string[],
    ) => { command: string; args: string[]; cwd?: string; env?: Record<string, string> }
  >(),
);

vi.mock("node:child_process", () => {
  const { promisify } = require("node:util") as typeof import("node:util");
  const mockExecFile = (...args: unknown[]) => execFileAsyncMock(...args);
  return {
    execFile: Object.assign(mockExecFile, {
      [promisify.custom]: execFileAsyncMock,
    }),
  };
});

vi.mock("./agents/base", () => ({
  buildAgentCommand: buildAgentCommandMock,
  primeProjectShellEnv: vi.fn<() => Promise<undefined>>(async () => undefined),
}));

vi.mock("./githubProjectEnvironment", () => ({
  loadProjectDirenv: vi.fn<() => Promise<undefined>>(async () => undefined),
}));

import { GitHubService, type GitHubCommandRunner } from "./github";
import { FORGE_CAPABILITIES } from "./forges/connection";
import { ForgeReviewService } from "./forges/service";

const windowsLocation: ProjectLocation = { kind: "windows", path: "C:\\Users\\demo\\repo" };
const posixLocation: ProjectLocation = { kind: "posix", path: "/Users/demo/repo" };

const githubSource: ForgeRepository = {
  forge: "github",
  host: "https://github.com",
  repository: "team/app",
  remote: "origin",
  capabilities: structuredClone(FORGE_CAPABILITIES.github),
};

function makeReviewService(runner: GitHubCommandRunner) {
  const github = new GitHubService(runner);
  return new ForgeReviewService(github, {
    connections: {
      resolve: async () => ({ source: structuredClone(githubSource) }),
    },
  });
}

describe("GitHub review auth resilience and Windows gh path preservation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    buildAgentCommandMock.mockImplementation((_loc, command, args) => ({ command, args }));
  });

  it("preserves resolved Windows gh.exe names for machine-readable commands while stripping shell wrapper args", async () => {
    execFileAsyncMock.mockResolvedValue({ stdout: "[]" });
    const listArgs = [
      "pr",
      "list",
      "--state",
      "all",
      "--limit",
      "100",
      "--json",
      expect.any(String),
    ];

    buildAgentCommandMock.mockReturnValueOnce({
      command: "C:\\Program Files\\GitHub CLI\\gh.exe",
      args: ["pr", "list", "--state", "all", "--limit", "100", "--json", "number"],
      cwd: windowsLocation.path,
    });
    await new GitHubService().listPrs(windowsLocation);
    expect(execFileAsyncMock.mock.calls[0]?.[0]).toBe("C:\\Program Files\\GitHub CLI\\gh.exe");
    expect(execFileAsyncMock.mock.calls[0]?.[1]).toEqual(listArgs);

    buildAgentCommandMock.mockReturnValueOnce({
      command: "gh.exe",
      args: ["ignored"],
      cwd: windowsLocation.path,
    });
    await new GitHubService().listPrs(windowsLocation);
    expect(execFileAsyncMock.mock.calls[1]?.[0]).toBe("gh.exe");
    expect(execFileAsyncMock.mock.calls[1]?.[1]).toEqual(listArgs);

    buildAgentCommandMock.mockReturnValueOnce({
      command: "powershell.exe",
      args: ["-NoLogo", "-NoProfile", "-EncodedCommand", "ignored"],
      cwd: windowsLocation.path,
    });
    await new GitHubService().listPrs(windowsLocation);
    expect(execFileAsyncMock.mock.calls[2]?.[0]).toBe("gh");
    expect(execFileAsyncMock.mock.calls[2]?.[1]).toEqual(listArgs);

    buildAgentCommandMock.mockReturnValueOnce({
      command: "/bin/zsh",
      args: ["-l", "-i", "-c", "gh"],
      cwd: posixLocation.path,
    });
    await new GitHubService().listPrs(posixLocation);
    expect(execFileAsyncMock.mock.calls[3]?.[0]).toBe("gh");
    expect(execFileAsyncMock.mock.calls[3]?.[1]).toEqual(listArgs);
  });

  it.each([
    {
      label: "ETIMEDOUT on gh api user",
      failApiUser: () => Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" }),
      failAuthToken: undefined,
    },
    {
      label: "killed timeout on gh api user",
      failApiUser: () => Object.assign(new Error("Command timed out"), { killed: true }),
      failAuthToken: undefined,
    },
    {
      label: "HTTP 502 from gh api user",
      failApiUser: () => new Error("gh: Bad Gateway (HTTP 502)"),
      failAuthToken: undefined,
    },
    {
      label: "timeout on gh auth token",
      failApiUser: undefined,
      failAuthToken: () => Object.assign(new Error("Command timed out"), { killed: true }),
    },
    {
      label: "WSL EUNAVAIL on gh auth token",
      failApiUser: undefined,
      failAuthToken: () =>
        Object.assign(new Error("WSL bridge connect failed"), { code: "EUNAVAIL" }),
    },
    {
      label: "direnv refusal on gh auth token",
      failApiUser: undefined,
      failAuthToken: () =>
        new Error(
          "Could not load the project's direnv environment. Check direnv status in the project directory.",
        ),
    },
  ])(
    "does not turn transient $label into a sticky authentication problem",
    async ({ failApiUser, failAuthToken }) => {
      let shouldFail = true;
      const runner: GitHubCommandRunner = {
        async run(_location, args) {
          if (args[0] === "repo" && args[1] === "view") {
            return JSON.stringify({
              nameWithOwner: "team/app",
              url: "https://github.com/team/app",
            });
          }
          if (args[0] === "auth" && args[1] === "token") {
            if (shouldFail && failAuthToken) throw failAuthToken();
            return "gho_valid_token\n";
          }
          if (args[0] === "api" && args[1] === "user") {
            if (shouldFail && failApiUser) throw failApiUser();
            return "octocat\n";
          }
          if (args[0] === "pr" && args[1] === "list") {
            return "[]";
          }
          throw new Error(`unexpected gh args: ${args.join(" ")}`);
        },
      };

      const service = makeReviewService(runner);
      await expect(
        service.pollPullRequests({ projectLocation: windowsLocation, branch: "main" }),
      ).rejects.toThrow(/gh (?:api user|auth token) failed:/);

      shouldFail = false;
      await expect(
        service.pollPullRequests({ projectLocation: windowsLocation, branch: "main" }),
      ).resolves.toMatchObject({ status: "ready", prs: {}, viewerLogin: "octocat" });
    },
  );

  it("blocks with authentication on real credential errors and unavailable on ENOENT", async () => {
    const authErrorRunner = (
      mode: "401" | "no-token" | "empty-login" | "enoent" | "wrapped-enoent",
    ): GitHubCommandRunner => ({
      async run(_location, args) {
        if (args[0] === "repo" && args[1] === "view") {
          return JSON.stringify({
            nameWithOwner: "team/app",
            url: "https://github.com/team/app",
          });
        }
        if (args[0] === "auth" && args[1] === "token") {
          if (mode === "enoent") {
            throw Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" });
          }
          if (mode === "wrapped-enoent") {
            throw new Error("failed to execute", {
              cause: Object.assign(new Error("spawn failed"), { code: "ENOENT" }),
            });
          }
          if (mode === "no-token") {
            throw new Error("no oauth token found for github.com");
          }
          return "gho_token\n";
        }
        if (args[0] === "api" && args[1] === "user") {
          if (mode === "401") {
            throw new Error("gh: Bad credentials (HTTP 401)");
          }
          if (mode === "empty-login") {
            return "\n";
          }
          return "octocat\n";
        }
        throw new Error(`unexpected gh args: ${args.join(" ")}`);
      },
    });

    await expect(
      makeReviewService(authErrorRunner("401")).pollPullRequests({
        projectLocation: windowsLocation,
        branch: "main",
      }),
    ).resolves.toMatchObject({ status: "blocked", problem: { kind: "authentication" } });

    await expect(
      makeReviewService(authErrorRunner("no-token")).pollPullRequests({
        projectLocation: windowsLocation,
        branch: "main",
      }),
    ).resolves.toMatchObject({ status: "blocked", problem: { kind: "authentication" } });

    await expect(
      makeReviewService(authErrorRunner("empty-login")).pollPullRequests({
        projectLocation: windowsLocation,
        branch: "main",
      }),
    ).resolves.toMatchObject({ status: "blocked", problem: { kind: "authentication" } });

    await expect(
      makeReviewService(authErrorRunner("enoent")).pollPullRequests({
        projectLocation: windowsLocation,
        branch: "main",
      }),
    ).resolves.toMatchObject({ status: "blocked", problem: { kind: "unavailable" } });

    await expect(
      makeReviewService(authErrorRunner("wrapped-enoent")).pollPullRequests({
        projectLocation: windowsLocation,
        branch: "main",
      }),
    ).resolves.toMatchObject({ status: "blocked", problem: { kind: "unavailable" } });
  });

  it("does not populate viewerLoginCache on empty api user login", async () => {
    const github = new GitHubService({
      async run() {
        return "\n";
      },
    }) as unknown as {
      readAuthenticatedViewerLogin: (loc: ProjectLocation) => Promise<string>;
      viewerLoginCache: Map<string, string | null>;
    };

    await expect(github.readAuthenticatedViewerLogin(windowsLocation)).rejects.toThrow(
      /credentials|sign in|authenticate/i,
    );
    expect(github.viewerLoginCache.size).toBe(0);
  });
});

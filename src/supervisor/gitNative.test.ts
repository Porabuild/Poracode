import { describe, expect, it } from "vitest";
import { parseStatusPorcelainV2, parseRemoteUrl } from "./git";
import { parseStatusPorcelainV2 as ownerParseStatusPorcelainV2 } from "./git/statusParsing";

// ── parseStatusPorcelainV2 ───────────────────────────────

describe("parseStatusPorcelainV2", () => {
  it("re-exports the ./git/statusParsing implementation", () => {
    expect(parseStatusPorcelainV2).toBe(ownerParseStatusPorcelainV2);
  });
});

describe("parseRemoteUrl", () => {
  it.each([
    {
      input: "https://github.com/owner/repo.git",
      expected: {
        url: "https://github.com/owner/repo.git",
        platform: "github",
        owner: "owner",
        repo: "repo",
      },
    },
    {
      input: "https://github.com/owner/repo",
      expected: {
        url: "https://github.com/owner/repo",
        platform: "github",
        owner: "owner",
        repo: "repo",
      },
    },
    {
      input: "git@github.com:owner/repo.git",
      expected: {
        url: "git@github.com:owner/repo.git",
        platform: "github",
        owner: "owner",
        repo: "repo",
      },
    },
    {
      input: "git@github.com:owner/repo",
      expected: {
        url: "git@github.com:owner/repo",
        platform: "github",
        owner: "owner",
        repo: "repo",
      },
    },
    {
      input: "https://github.mycompany.com/team/project.git",
      expected: {
        url: "https://github.mycompany.com/team/project.git",
        platform: "github",
        owner: "team",
        repo: "project",
      },
    },
    {
      input: "https://gitlab.com/org/project.git",
      expected: {
        url: "https://gitlab.com/org/project.git",
        platform: "gitlab",
        owner: "org",
        repo: "project",
      },
    },
    {
      input: "git@bitbucket.org:team/repo.git",
      expected: {
        url: "git@bitbucket.org:team/repo.git",
        platform: "bitbucket",
        owner: "team",
        repo: "repo",
      },
    },
    {
      input: "https://git.example.com/org/project.git",
      expected: {
        url: "https://git.example.com/org/project.git",
        platform: "unknown",
        owner: "org",
        repo: "project",
      },
    },
  ])("parses $input", ({ input, expected }) => {
    expect(parseRemoteUrl(input)).toEqual(expected);
  });

  it("returns null for an empty string", () => {
    expect(parseRemoteUrl("")).toBeNull();
  });

  it("returns null for a malformed string", () => {
    expect(parseRemoteUrl("not-a-url")).toBeNull();
  });

  it("returns null for an unsupported protocol", () => {
    expect(parseRemoteUrl("ftp://example.com/repo")).toBeNull();
  });
});

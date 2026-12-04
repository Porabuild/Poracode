import { describe, expect, it } from "vitest";
import { parseForgeRemote, parseGitRemoteFetchLine } from "./forgeRemote";

describe("parseGitRemoteFetchLine", () => {
  const url = "git@github.com:Porabuild/Poracode.git";

  it("parses a normal clone's fetch line", () => {
    expect(parseGitRemoteFetchLine(`origin\t${url} (fetch)`)).toEqual({ name: "origin", url });
  });

  it.each([
    "[blob:none]",
    "[tree:0]",
    "[blob:limit=1m]",
    "[combine:blob:none+tree:0]",
    "[sparse:oid=master]",
  ])("accepts the partial-clone filter suffix %s", (filter) => {
    expect(parseGitRemoteFetchLine(`origin\t${url} (fetch) ${filter}`)).toEqual({
      name: "origin",
      url,
    });
  });

  it("tolerates a trailing carriage return", () => {
    expect(parseGitRemoteFetchLine(`origin\t${url} (fetch) [blob:none]\r`)).toEqual({
      name: "origin",
      url,
    });
  });

  it.each([`origin\t${url} (push)`, `origin\t${url} (push) [blob:none]`, "", `origin\t${url}`])(
    "rejects a line that is not a fetch line: %j",
    (line) => {
      expect(parseGitRemoteFetchLine(line)).toBeNull();
    },
  );

  it("rejects a fetch line with unrelated trailing text", () => {
    expect(parseGitRemoteFetchLine(`origin\t${url} (fetch) extra`)).toBeNull();
  });
});

describe("parseForgeRemote", () => {
  it.each([
    ["git@gitlab.com:group/subgroup/app.git", "https://gitlab.com", "group/subgroup/app"],
    ["ssh://git@git.example:2222/group/app.git", "https://git.example", "group/app"],
    ["git@ssh.dev.azure.com:v3/org/project/app", "https://dev.azure.com/org", "project/app"],
    ["https://org@dev.azure.com/org/project/_git/app", "https://dev.azure.com/org", "project/app"],
    [
      "https://org.visualstudio.com/project/_git/app",
      "https://org.visualstudio.com",
      "project/app",
    ],
  ])("preserves the deployment and complete namespace for %s", (remote, host, path) => {
    expect(parseForgeRemote(remote, "origin")).toEqual({ host, path, remote: "origin" });
  });
  it.each([
    "https://git.example/team/%2fapp",
    "https://git.example/team/%00app",
    "file:///tmp/repo",
    "https://git.example/team/%2e%2e/app",
  ])("rejects malformed remote %s", (remote) => {
    expect(parseForgeRemote(remote, "origin")).toBeNull();
  });

  it("preserves a non-origin remote and an explicit HTTPS port", () => {
    expect(parseForgeRemote("https://git.example:8443/team/subgroup/app.git", "upstream")).toEqual({
      host: "https://git.example:8443",
      path: "team/subgroup/app",
      remote: "upstream",
    });
  });

  it("rejects an empty remote URL", () => {
    expect(parseForgeRemote("", "origin")).toBeNull();
  });

  it("rejects a repository path with only one segment", () => {
    expect(parseForgeRemote("https://git.example/team", "origin")).toBeNull();
  });

  it("rejects an invalid percent escape in a path segment", () => {
    expect(parseForgeRemote("https://git.example/team/%zz", "origin")).toBeNull();
  });

  it("rejects a Visual Studio remote missing its repository name", () => {
    expect(parseForgeRemote("https://org.visualstudio.com/project/_git", "origin")).toBeNull();
  });
});

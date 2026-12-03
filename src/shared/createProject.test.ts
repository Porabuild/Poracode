import { describe, expect, test } from "vitest";
import {
  buildScratchTargetPath,
  cloneFolderNameFromRepo,
  cloneFolderNameFromUrl,
  deriveLocationFromPath,
  parentDirOf,
  runtimeKeyForChoice,
  runtimeKeyForLocation,
  scratchKindForChoice,
  splitPathLeaf,
  validateProjectName,
  validateScratchParent,
  wslHomeDir,
  type RuntimeChoice,
} from "./createProject";

describe("deriveLocationFromPath", () => {
  test("derives a wsl location from a wsl.localhost UNC path", () => {
    expect(deriveLocationFromPath("\\\\wsl.localhost\\Ubuntu\\home\\me\\repo", "win32")).toEqual({
      kind: "wsl",
      distro: "Ubuntu",
      linuxPath: "/home/me/repo",
      uncPath: "\\\\wsl.localhost\\Ubuntu\\home\\me\\repo",
    });
  });

  test("derives a wsl location from a legacy wsl$ UNC path", () => {
    expect(deriveLocationFromPath("\\\\wsl$\\Debian\\srv\\app", "win32")).toEqual({
      kind: "wsl",
      distro: "Debian",
      linuxPath: "/srv/app",
      uncPath: "\\\\wsl$\\Debian\\srv\\app",
    });
  });

  test("derives a windows location for a native path on win32", () => {
    expect(deriveLocationFromPath("C:\\Users\\me\\repo", "win32")).toEqual({
      kind: "windows",
      path: "C:\\Users\\me\\repo",
    });
  });

  test("derives a posix location for a native path off win32", () => {
    expect(deriveLocationFromPath("/Users/me/repo", "darwin")).toEqual({
      kind: "posix",
      path: "/Users/me/repo",
    });
  });

  test("derives a wsl location for a bare distro-root UNC path", () => {
    expect(deriveLocationFromPath("\\\\wsl.localhost\\Ubuntu", "win32")).toEqual({
      kind: "wsl",
      distro: "Ubuntu",
      linuxPath: "/",
      uncPath: "\\\\wsl.localhost\\Ubuntu",
    });
  });
});

describe("validateProjectName", () => {
  test("accepts a normal name", () => {
    expect(validateProjectName("my-app")).toBeNull();
  });

  test.each([
    ["an empty name", ""],
    ["a whitespace-only name", "   "],
  ])("rejects %s", (_label, name) => {
    expect(validateProjectName(name)).toBe("Enter a project name.");
  });

  test.each([
    ["a forward slash", "a/b"],
    ["a backslash", "a\\b"],
    ["a colon", "bad:name"],
    ["an asterisk", "bad*name"],
    ["a question mark", "bad?name"],
    ["a double quote", 'bad"name'],
    ["an opening angle bracket", "bad<name"],
    ["a closing angle bracket", "bad>name"],
    ["a pipe", "bad|name"],
  ])("rejects a name containing %s", (_label, name) => {
    expect(validateProjectName(name)).toBe("A name can't contain / \\ : * ? \" < > or |.");
  });

  test.each([".", ".."])("rejects %s as a folder name", (name) => {
    expect(validateProjectName(name)).toBe("That name isn't allowed.");
  });

  test.each([254, 255])("accepts a name of %i characters", (length) => {
    expect(validateProjectName("x".repeat(length))).toBeNull();
  });

  test("rejects a name of 256 characters", () => {
    expect(validateProjectName("x".repeat(256))).toBe("That name is too long.");
  });

  test("applies the length limit after trimming surrounding spaces", () => {
    expect(validateProjectName(" " + "x".repeat(255) + " ")).toBeNull();
  });
});

describe("buildScratchTargetPath", () => {
  test("joins posix parent and name with a forward slash", () => {
    expect(buildScratchTargetPath("/Users/me/code", "new-app", "posix")).toBe(
      "/Users/me/code/new-app",
    );
  });

  test("joins windows parent and name with a backslash", () => {
    expect(buildScratchTargetPath("C:\\code", "new-app", "windows")).toBe("C:\\code\\new-app");
  });

  test("joins wsl UNC parent and name with a backslash", () => {
    expect(buildScratchTargetPath("\\\\wsl.localhost\\Ubuntu\\home\\me", "app", "wsl")).toBe(
      "\\\\wsl.localhost\\Ubuntu\\home\\me\\app",
    );
  });

  test("avoids a second slash after a POSIX parent", () => {
    expect(buildScratchTargetPath("/Users/me/code/", "app", "posix")).toBe("/Users/me/code/app");
  });

  test("avoids a second backslash after a Windows parent", () => {
    expect(buildScratchTargetPath("C:\\code\\", "app", "windows")).toBe("C:\\code\\app");
  });
});

describe("parentDirOf", () => {
  test("returns the parent of a posix path", () => {
    expect(parentDirOf("/Users/me/code/app", "posix")).toBe("/Users/me/code");
  });

  test("returns the parent of a windows path", () => {
    expect(parentDirOf("C:\\code\\app", "windows")).toBe("C:\\code");
  });

  test("returns the parent of a wsl UNC path", () => {
    expect(parentDirOf("\\\\wsl.localhost\\Ubuntu\\home\\me\\app", "wsl")).toBe(
      "\\\\wsl.localhost\\Ubuntu\\home\\me",
    );
  });

  test("returns the posix root for a project directly under it", () => {
    expect(parentDirOf("/proj", "posix")).toBe("/");
  });

  test("returns the windows drive root for a project directly under it", () => {
    expect(parentDirOf("C:\\proj", "windows")).toBe("C:\\");
  });
});

describe("splitPathLeaf", () => {
  test("splits a posix path into head and last segment", () => {
    expect(splitPathLeaf("/Users/me/work/scripts/url-thing")).toEqual({
      head: "/Users/me/work/scripts",
      tail: "/url-thing",
    });
  });

  test("splits a windows path on the last backslash", () => {
    expect(splitPathLeaf("C:\\code\\app")).toEqual({ head: "C:\\code", tail: "\\app" });
  });

  test("keeps the whole value as the tail when there is no separator", () => {
    expect(splitPathLeaf("noseparator")).toEqual({ head: "", tail: "noseparator" });
  });

  test("handles a root-adjacent leaf", () => {
    expect(splitPathLeaf("/leaf")).toEqual({ head: "", tail: "/leaf" });
  });
});

describe("runtimeKeyForChoice", () => {
  test("uses the native key for a native choice", () => {
    expect(runtimeKeyForChoice({ kind: "native" })).toBe("native");
  });

  test("uses the distro name for a WSL choice", () => {
    expect(runtimeKeyForChoice({ kind: "wsl", distro: "Ubuntu" })).toBe("Ubuntu");
  });
});

describe("runtimeKeyForLocation", () => {
  test("uses the native key for a Windows location", () => {
    expect(runtimeKeyForLocation({ kind: "windows", path: "C:\\x" })).toBe("native");
  });

  test("uses the native key for a POSIX location", () => {
    expect(runtimeKeyForLocation({ kind: "posix", path: "/x" })).toBe("native");
  });

  test("uses the distro name for a WSL location", () => {
    expect(
      runtimeKeyForLocation({
        kind: "wsl",
        distro: "Ubuntu",
        linuxPath: "/x",
        uncPath: "\\\\wsl.localhost\\Ubuntu\\x",
      }),
    ).toBe("Ubuntu");
  });
});

describe("scratchKindForChoice", () => {
  test("uses windows for native projects on win32", () => {
    expect(scratchKindForChoice({ kind: "native" }, "win32")).toBe("windows");
  });

  test("uses posix for native projects on darwin", () => {
    expect(scratchKindForChoice({ kind: "native" }, "darwin")).toBe("posix");
  });

  test("uses posix for native projects on linux", () => {
    expect(scratchKindForChoice({ kind: "native" }, "linux")).toBe("posix");
  });

  test("wsl always resolves to wsl", () => {
    expect(scratchKindForChoice({ kind: "wsl", distro: "Ubuntu" }, "win32")).toBe("wsl");
  });
});

describe("validateScratchParent", () => {
  const native: RuntimeChoice = { kind: "native" };
  const wsl: RuntimeChoice = { kind: "wsl", distro: "Ubuntu" };

  test("rejects a WSL UNC parent for the native runtime", () => {
    expect(validateScratchParent("\\\\wsl.localhost\\Ubuntu\\home", native)).toBe(
      "That folder is inside WSL. Switch the runtime to that distro, or pick a native folder.",
    );
  });

  test("accepts a Windows parent for the native runtime", () => {
    expect(validateScratchParent("C:\\code", native)).toBeNull();
  });

  test("accepts a POSIX parent for the native runtime", () => {
    expect(validateScratchParent("/Users/me/code", native)).toBeNull();
  });

  test("rejects a Windows parent for the WSL runtime", () => {
    expect(validateScratchParent("C:\\code", wsl)).toBe(
      "Choose a folder inside Ubuntu (a \\\\wsl.localhost path).",
    );
  });

  test("accepts a WSL UNC parent for the WSL runtime", () => {
    expect(validateScratchParent("\\\\wsl.localhost\\Ubuntu\\home", wsl)).toBeNull();
  });

  test("wsl accepts the bare distro root as a parent", () => {
    expect(validateScratchParent("\\\\wsl.localhost\\Ubuntu", wsl)).toBeNull();
  });

  test("rejects an empty parent", () => {
    expect(validateScratchParent("", native)).toBe("Choose a parent folder.");
  });
});

describe("wslHomeDir", () => {
  test("returns the distro home UNC path", () => {
    expect(wslHomeDir("Ubuntu")).toBe("\\\\wsl.localhost\\Ubuntu\\home");
  });
});

describe("cloneFolderNameFromRepo", () => {
  test("takes the bare repo name from owner/name", () => {
    expect(cloneFolderNameFromRepo("poracode/poracode")).toBe("poracode");
  });

  test("strips a trailing .git", () => {
    expect(cloneFolderNameFromRepo("owner/repo.git")).toBe("repo");
  });

  test("handles a value without an owner", () => {
    expect(cloneFolderNameFromRepo("repo")).toBe("repo");
  });
});

describe("cloneFolderNameFromUrl", () => {
  test("derives the name from an https URL", () => {
    expect(cloneFolderNameFromUrl("https://github.com/owner/repo.git")).toBe("repo");
  });

  test("derives the name from an scp-style URL", () => {
    expect(cloneFolderNameFromUrl("git@github.com:owner/repo.git")).toBe("repo");
  });

  test("ignores a trailing slash and missing .git", () => {
    expect(cloneFolderNameFromUrl("https://github.com/owner/repo/")).toBe("repo");
  });

  test("returns empty for an empty URL", () => {
    expect(cloneFolderNameFromUrl("   ")).toBe("");
  });

  test("ignores a query and fragment after a Git URL", () => {
    expect(cloneFolderNameFromUrl("https://github.com/owner/repo.git?view=files#readme")).toBe(
      "repo",
    );
  });

  test("ignores a fragment without a query after a Git URL", () => {
    expect(cloneFolderNameFromUrl("https://github.com/owner/repo.git#readme")).toBe("repo");
  });
});

// @vitest-environment node

import { describe, expect, it } from "vitest";
import { normalizeChatProjectPath, toProjectRelativeDisplayPath } from "./chatPathUtils";

describe("normalizeChatProjectPath", () => {
  describe("normalizes slash-prefixed Windows paths inside and outside the project", () => {
    it("Windows path inside the project", () => {
      const location = { kind: "windows", path: "E:/work/repo" } as const;
      expect(normalizeChatProjectPath("/E:/work/repo/src/app.ts", location)).toBe("src/app.ts");
    });

    it("Windows path outside the project", () => {
      const location = { kind: "windows", path: "E:/work/repo" } as const;
      expect(normalizeChatProjectPath("/D:/other/report.md", location)).toBe("D:/other/report.md");
    });
  });

  it.each([String.raw`\\server\share\report.pdf`, "//server/share/report.pdf"])(
    "preserves an out-of-project network root: %s",
    (path) => {
      expect(normalizeChatProjectPath(path, { kind: "windows", path: "C:/repo" })).toBe(
        "//server/share/report.pdf",
      );
    },
  );

  it("relativizes a file within a network project root", () => {
    expect(
      normalizeChatProjectPath(String.raw`\\server\share\repo\report.pdf`, {
        kind: "windows",
        path: "//server/share/repo",
      }),
    ).toBe("report.pdf");
  });

  it("normalizes Windows project-absolute paths to project-relative paths", () => {
    expect(
      normalizeChatProjectPath("C:/repo/src/supervisor/agents/acp/session.ts:945", {
        kind: "windows",
        path: "C:\\repo",
      }),
    ).toBe("src/supervisor/agents/acp/session.ts:945");
  });

  it("normalizes POSIX project-absolute paths to project-relative paths", () => {
    expect(
      normalizeChatProjectPath("/home/me/repo/src/supervisor/agents/acp/session.ts:945", {
        kind: "posix",
        path: "/home/me/repo",
      }),
    ).toBe("src/supervisor/agents/acp/session.ts:945");
  });

  it("normalizes POSIX file URIs to project-relative paths", () => {
    expect(
      normalizeChatProjectPath("file:///home/me/repo/src/supervisor/agents/acp/session.ts:945", {
        kind: "posix",
        path: "/home/me/repo",
      }),
    ).toBe("src/supervisor/agents/acp/session.ts:945");
  });

  it("preserves out-of-project absolute POSIX paths for external-file editor routing", () => {
    expect(
      normalizeChatProjectPath("/etc/hosts", {
        kind: "posix",
        path: "/home/me/repo",
      }),
    ).toBe("/etc/hosts");
  });

  it("preserves out-of-project file URIs as absolute paths", () => {
    expect(
      normalizeChatProjectPath("file:///etc/hosts", {
        kind: "posix",
        path: "/home/me/repo",
      }),
    ).toBe("/etc/hosts");
  });

  it("normalizes WSL Linux paths to project-relative paths", () => {
    expect(
      normalizeChatProjectPath("/home/me/repo/src/supervisor/agents/acp/session.ts:945", {
        kind: "wsl",
        distro: "Ubuntu",
        linuxPath: "/home/me/repo",
        uncPath: "\\\\wsl$\\Ubuntu\\home\\me\\repo",
      }),
    ).toBe("src/supervisor/agents/acp/session.ts:945");
  });

  it("normalizes WSL UNC paths to project-relative paths", () => {
    expect(
      normalizeChatProjectPath(
        "\\\\wsl$\\Ubuntu\\home\\me\\repo\\src\\supervisor\\agents\\acp\\session.ts:945",
        {
          kind: "wsl",
          distro: "Ubuntu",
          linuxPath: "/home/me/repo",
          uncPath: "\\\\wsl$\\Ubuntu\\home\\me\\repo",
        },
      ),
    ).toBe("src/supervisor/agents/acp/session.ts:945");
  });
});

describe("toProjectRelativeDisplayPath", () => {
  it("removes the URL-style slash from Windows display paths", () => {
    const location = { kind: "windows", path: "E:/work/repo" } as const;
    expect(toProjectRelativeDisplayPath("/E:/work/repo/src/app.ts", location)).toBe("src/app.ts");
    expect(toProjectRelativeDisplayPath(String.raw`/D:\other\report.md`, location)).toBe(
      String.raw`D:\other\report.md`,
    );
  });

  it("relativizes a Windows worktree-absolute path to a project-relative path", () => {
    expect(
      toProjectRelativeDisplayPath(
        "C:\\Users\\me\\.poracode\\worktrees\\repo-abc\\src\\renderer\\App.tsx",
        { kind: "windows", path: "C:\\Users\\me\\.poracode\\worktrees\\repo-abc" },
      ),
    ).toBe("src/renderer/App.tsx");
  });

  it("relativizes a POSIX project-absolute path", () => {
    expect(
      toProjectRelativeDisplayPath("/home/me/repo/packages/agents-usage/src/types.ts", {
        kind: "posix",
        path: "/home/me/repo",
      }),
    ).toBe("packages/agents-usage/src/types.ts");
  });

  describe("relativizes WSL Linux and UNC paths", () => {
    it("WSL Linux path", () => {
      const location = {
        kind: "wsl" as const,
        distro: "Ubuntu",
        linuxPath: "/home/me/repo",
        uncPath: "\\\\wsl$\\Ubuntu\\home\\me\\repo",
      };
      expect(toProjectRelativeDisplayPath("/home/me/repo/src/main.ts", location)).toBe(
        "src/main.ts",
      );
    });

    it("WSL UNC path", () => {
      const location = {
        kind: "wsl" as const,
        distro: "Ubuntu",
        linuxPath: "/home/me/repo",
        uncPath: "\\\\wsl$\\Ubuntu\\home\\me\\repo",
      };
      expect(
        toProjectRelativeDisplayPath("\\\\wsl$\\Ubuntu\\home\\me\\repo\\src\\main.ts", location),
      ).toBe("src/main.ts");
    });
  });

  it("keeps out-of-root Windows paths absolute with their original separators", () => {
    const outside = "C:\\Users\\me\\other-project\\notes.md";
    expect(
      toProjectRelativeDisplayPath(outside, {
        kind: "windows",
        path: "C:\\Users\\me\\.poracode\\worktrees\\repo-abc",
      }),
    ).toBe(outside);
  });

  it("keeps out-of-root POSIX paths absolute", () => {
    expect(
      toProjectRelativeDisplayPath("/etc/hosts", { kind: "posix", path: "/home/me/repo" }),
    ).toBe("/etc/hosts");
  });

  it("passes already-relative paths through unchanged", () => {
    expect(
      toProjectRelativeDisplayPath("src/renderer/App.tsx", {
        kind: "windows",
        path: "C:\\Users\\me\\repo",
      }),
    ).toBe("src/renderer/App.tsx");
  });

  it('renders the working dir itself as "."', () => {
    expect(
      toProjectRelativeDisplayPath("C:\\Users\\me\\repo", {
        kind: "windows",
        path: "C:\\Users\\me\\repo",
      }),
    ).toBe(".");
  });
});

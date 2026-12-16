import { describe, expect, it } from "vitest";
import {
  resolveMarkdownFileUrl,
  resolveMarkdownImageUrl,
  rewriteMarkdownLocalImageUrls,
} from "./markdownLocalImages";
import { resolveLocalFileUrlPath } from "./promptContent";

describe("resolveMarkdownImageUrl", () => {
  it("refuses relative path traversal", () => {
    expect(resolveMarkdownImageUrl("../secret.png", { projectRoot: "E:\\work\\repo" })).toBeNull();
  });

  describe("leaves remote and data URLs alone", () => {
    it("HTTP URL (26 chars)", () => {
      expect(resolveMarkdownImageUrl("https://example.test/a.png")).toBeNull();
    });

    it("path-like string (25 chars)", () => {
      expect(resolveMarkdownImageUrl("data:image/png;base64,abc")).toBeNull();
    });

    it("path-like string (35 chars)", () => {
      expect(resolveMarkdownImageUrl("poracode-local://local/C:/tmp/a.png")).toBeNull();
    });
  });

  it("does not promote non-image relative paths", () => {
    expect(resolveMarkdownImageUrl("notes.md", { projectRoot: "E:\\work\\repo" })).toBeNull();
  });

  it("converts Windows absolute paths to poracode-local URLs", () => {
    expect(resolveMarkdownImageUrl("C:\\Users\\me\\.grok\\sessions\\shot.png")).toBe(
      "poracode-local://local/C:/Users/me/.grok/sessions/shot.png",
    );
  });

  it("converts POSIX absolute paths to poracode-local URLs", () => {
    expect(resolveMarkdownImageUrl("/tmp/shot.png")).toBe("poracode-local://local/tmp/shot.png");
  });

  it("resolves project-relative image paths against the project root", () => {
    expect(
      resolveMarkdownImageUrl("verification-shots/01-collapsed.png", {
        projectRoot: "E:\\work\\repo",
      }),
    ).toBe("poracode-local://local/E:/work/repo/verification-shots/01-collapsed.png");
  });

  it("resolves Grok session-relative images/ paths via extraRoots first", () => {
    expect(
      resolveMarkdownImageUrl("images/4.jpg", {
        extraRoots: [
          "C:\\Users\\me\\.grok\\sessions\\E%3A%5Cwork%5Crepo\\019f6789-4fd1-7740-a828-9a42918d42e8",
        ],
        projectRoot: "E:\\work\\repo",
      }),
    ).toBe(
      "poracode-local://local/C:/Users/me/.grok/sessions/E%253A%255Cwork%255Crepo/019f6789-4fd1-7740-a828-9a42918d42e8/images/4.jpg",
    );
  });

  it("falls back to projectRoot for non-session relative images", () => {
    expect(
      resolveMarkdownImageUrl("verification-shots/01.png", {
        extraRoots: ["C:\\Users\\me\\.grok\\sessions\\x\\y"],
        projectRoot: "E:\\work\\repo",
      }),
    ).toBe("poracode-local://local/E:/work/repo/verification-shots/01.png");
  });

  describe("canonicalizes file:// image and video URLs to poracode-local://", () => {
    it("POSIX file:// image URL", () => {
      expect(resolveMarkdownImageUrl("file:///Users/me/shots/proposal_a.jpg")).toBe(
        "poracode-local://local/Users/me/shots/proposal_a.jpg",
      );
    });

    it("file:// video URL", () => {
      expect(resolveMarkdownImageUrl("file:///tmp/clip.mp4")).toBe(
        "poracode-local://local/tmp/clip.mp4",
      );
    });

    it("file:// URL with spaces and literal percent encoding", () => {
      expect(resolveMarkdownImageUrl("file:///Users/me/My%20Shots/100%25%20done.png")).toBe(
        "poracode-local://local/Users/me/My%20Shots/100%25%20done.png",
      );
    });

    it("Windows drive and localhost file:// image URLs", () => {
      expect(resolveMarkdownImageUrl("file:///C:/Users/me/shot.png")).toBe(
        "poracode-local://local/C:/Users/me/shot.png",
      );
      expect(resolveMarkdownImageUrl("file://localhost/tmp/shot.png")).toBe(
        "poracode-local://local/tmp/shot.png",
      );
    });

    it("WSL UNC file:// image URL", () => {
      expect(resolveMarkdownImageUrl("file://wsl.localhost/Ubuntu/home/me/shot.png")).toBe(
        "poracode-local://local//wsl.localhost/Ubuntu/home/me/shot.png",
      );
    });

    it("query string and uppercase scheme/extension", () => {
      expect(resolveMarkdownImageUrl("file:///tmp/shot.png?v=1")).toBe(
        "poracode-local://local/tmp/shot.png",
      );
      expect(resolveMarkdownImageUrl("FILE:///tmp/shot.JPG")).toBe(
        "poracode-local://local/tmp/shot.JPG",
      );
    });

    it.each([
      "file:///etc/passwd",
      "file:///tmp/notes.md",
      "file:///",
      "file:///tmp/bad%ZZ.png",
      "file:///tmp/a%00b.png",
      "file:/Users/me/shot.png",
      "file:shot.png",
      "cid:shot.png",
      "javascript:x.png",
    ])("returns null for non-image or malformed/non-file-slash URL %s", (url) => {
      expect(resolveMarkdownImageUrl(url, { projectRoot: "/repo" })).toBeNull();
    });
  });
});

describe("rewriteMarkdownLocalImageUrls", () => {
  it("leaves incomplete streaming image syntax untouched", () => {
    const partial = "![Before](C:\\Users\\me\\shot";
    expect(rewriteMarkdownLocalImageUrls(partial)).toBe(partial);
  });

  it("leaves remote markdown images untouched", () => {
    const remote = "![Remote](https://example.test/a.png)";
    expect(rewriteMarkdownLocalImageUrls(remote)).toBe(remote);
  });

  it("rewrites Windows backslash image targets before markdown can mangle them", () => {
    expect(
      rewriteMarkdownLocalImageUrls(
        "![Before](C:\\Users\\me\\.grok\\sessions\\E%3A%5Cwork\\assets\\image.png)",
      ),
    ).toBe(
      "![Before](<poracode-local://local/C:/Users/me/.grok/sessions/E%253A%255Cwork/assets/image.png>)",
    );
  });

  it("rewrites relative verification-shot paths when a project root is provided", () => {
    expect(
      rewriteMarkdownLocalImageUrls(
        "See ![After](verification-shots/01-collapsed-same-file-edits.png)",
        { projectRoot: "E:\\work\\lightcode\\.poracode\\worktrees\\poracode-brave-willow" },
      ),
    ).toBe(
      "See ![After](<poracode-local://local/E:/work/lightcode/.poracode/worktrees/poracode-brave-willow/verification-shots/01-collapsed-same-file-edits.png>)",
    );
  });

  it("round-trips the nightly Grok ACP verification markdown paths", () => {
    expect(
      rewriteMarkdownLocalImageUrls(
        "![Before: individual Edit rows](C:\\Users\\sdsle\\.grok\\sessions\\E%3A%5Cwork%5Clightcode%5C.poracode%5Cworktrees%5Cporacode-brave-willow-b4fc6c26\\019f66fb-2716-7c00-ac5a-85ca2c4e8b58\\assets\\image-ea056148-aef3-4592-a6b7-1b3ec77fe7bd.png)\n\n![After: collapsed](verification-shots/01-collapsed-same-file-edits.png)",
        {
          projectRoot: "E:\\work\\lightcode\\.poracode\\worktrees\\poracode-brave-willow-b4fc6c26",
        },
      ),
    ).toBe(
      "![Before: individual Edit rows](<poracode-local://local/C:/Users/sdsle/.grok/sessions/E%253A%255Cwork%255Clightcode%255C.poracode%255Cworktrees%255Cporacode-brave-willow-b4fc6c26/019f66fb-2716-7c00-ac5a-85ca2c4e8b58/assets/image-ea056148-aef3-4592-a6b7-1b3ec77fe7bd.png>)\n\n![After: collapsed](<poracode-local://local/E:/work/lightcode/.poracode/worktrees/poracode-brave-willow-b4fc6c26/verification-shots/01-collapsed-same-file-edits.png>)",
    );
  });

  it("rewrites Grok image_gen relative paths against the session media root", () => {
    expect(
      rewriteMarkdownLocalImageUrls(
        "![Modal PDF preview](images/4.jpg)\n\n![Editor mockup](images/1.jpg)",
        {
          extraRoots: [
            "C:\\Users\\sdsle\\.grok\\sessions\\E%3A%5Cwork%5Clightcode%5C.poracode%5Cworktrees%5Cporacode-warm-yak-d27ed350\\019f6789-4fd1-7740-a828-9a42918d42e8",
          ],
          projectRoot: "E:\\work\\lightcode\\.poracode\\worktrees\\poracode-warm-yak-d27ed350",
        },
      ),
    ).toBe(
      "![Modal PDF preview](<poracode-local://local/C:/Users/sdsle/.grok/sessions/E%253A%255Cwork%255Clightcode%255C.poracode%255Cworktrees%255Cporacode-warm-yak-d27ed350/019f6789-4fd1-7740-a828-9a42918d42e8/images/4.jpg>)\n\n![Editor mockup](<poracode-local://local/C:/Users/sdsle/.grok/sessions/E%253A%255Cwork%255Clightcode%255C.poracode%255Cworktrees%255Cporacode-warm-yak-d27ed350/019f6789-4fd1-7740-a828-9a42918d42e8/images/1.jpg>)",
    );
  });

  it("rewrites a Windows backslash artifact link before CommonMark escapes it", () => {
    expect(rewriteMarkdownLocalImageUrls("[Build](D:\\out\\.cache\\my build.zip)")).toBe(
      "[Build](<poracode-local://local/D:/out/.cache/my%20build.zip>)",
    );
  });

  it("rewrites project-relative and file:// artifact links", () => {
    expect(
      rewriteMarkdownLocalImageUrls("[Zip](dist/a b.zip) and [Doc](file:///tmp/s%20spec.pdf)", {
        projectRoot: "/repo",
      }),
    ).toBe(
      "[Zip](<poracode-local://local/repo/dist/a%20b.zip>) and [Doc](<poracode-local://local/tmp/s%20spec.pdf>)",
    );
  });

  it("rewrites angle-bracket destinations and Unicode filenames", () => {
    expect(rewriteMarkdownLocalImageUrls("[D](<C:\\out\\ünïcode.zip>)")).toBe(
      "[D](<poracode-local://local/C:/out/%C3%BCn%C3%AFcode.zip>)",
    );
  });

  it('leaves "[Src](src/file.ts)" untouched', () => {
    expect(rewriteMarkdownLocalImageUrls("[Src](src/file.ts)", { projectRoot: "/repo" })).toBe(
      "[Src](src/file.ts)",
    );
  });

  it('leaves "[Doc](README.md)" untouched', () => {
    expect(rewriteMarkdownLocalImageUrls("[Doc](README.md)", { projectRoot: "/repo" })).toBe(
      "[Doc](README.md)",
    );
  });

  it('leaves "[Web](https://example.test/a.zip)" untouched', () => {
    expect(
      rewriteMarkdownLocalImageUrls("[Web](https://example.test/a.zip)", { projectRoot: "/repo" }),
    ).toBe("[Web](https://example.test/a.zip)");
  });

  it('leaves "![Img](docs/a.zip)" untouched', () => {
    expect(rewriteMarkdownLocalImageUrls("![Img](docs/a.zip)", { projectRoot: "/repo" })).toBe(
      "![Img](docs/a.zip)",
    );
  });

  it('leaves "`[Code](dist/a.zip)`" untouched', () => {
    expect(rewriteMarkdownLocalImageUrls("`[Code](dist/a.zip)`", { projectRoot: "/repo" })).toBe(
      "`[Code](dist/a.zip)`",
    );
  });

  it('leaves "```\\n[Fenced](dist/a.zip)\\n```" untouched', () => {
    expect(
      rewriteMarkdownLocalImageUrls("```\n[Fenced](dist/a.zip)\n```", { projectRoot: "/repo" }),
    ).toBe("```\n[Fenced](dist/a.zip)\n```");
  });

  it('leaves "    [Indented](dist/a.zip)" untouched', () => {
    expect(
      rewriteMarkdownLocalImageUrls("    [Indented](dist/a.zip)", { projectRoot: "/repo" }),
    ).toBe("    [Indented](dist/a.zip)");
  });

  it('leaves "[Unsafe](javascript:alert(1))" untouched', () => {
    expect(
      rewriteMarkdownLocalImageUrls("[Unsafe](javascript:alert(1))", { projectRoot: "/repo" }),
    ).toBe("[Unsafe](javascript:alert(1))");
  });

  it('leaves "[Partial](dist/a.zip" untouched', () => {
    expect(rewriteMarkdownLocalImageUrls("[Partial](dist/a.zip", { projectRoot: "/repo" })).toBe(
      "[Partial](dist/a.zip",
    );
  });

  it("keeps video links on the video rewrite", () => {
    expect(
      rewriteMarkdownLocalImageUrls("[Watch](videos/demo.mp4)", { projectRoot: "/repo" }),
    ).toBe("[Watch](<poracode-local://local/repo/videos/demo.mp4>)");
  });

  it("rewrites file:// markdown image URLs (bare and angle-bracketed)", () => {
    expect(
      rewriteMarkdownLocalImageUrls(
        "![Option B](file:///Users/me/proposal_b.jpg)\n\n![Angle](<file:///Users/me/My%20Shot.png>)",
      ),
    ).toBe(
      "![Option B](<poracode-local://local/Users/me/proposal_b.jpg>)\n\n![Angle](<poracode-local://local/Users/me/My%20Shot.png>)",
    );
  });

  it("rewrites nested linked markdown images and bracketed alt text cleanly", () => {
    expect(
      rewriteMarkdownLocalImageUrls("[![Option B](file:///tmp/a.png)](https://example.test)"),
    ).toBe("[![Option B](<poracode-local://local/tmp/a.png>)](https://example.test)");
    expect(
      rewriteMarkdownLocalImageUrls("![Option [1]](images/a.png)", { projectRoot: "/repo" }),
    ).toBe("![Option [1]](<poracode-local://local/repo/images/a.png>)");
  });

  it("rewrites images inside list continuations, nested lists, and lazy continuations", () => {
    expect(
      rewriteMarkdownLocalImageUrls("1. Option B:\n\n    ![Option B](images/proposal_b.jpg)", {
        projectRoot: "/repo",
      }),
    ).toBe("1. Option B:\n\n    ![Option B](<poracode-local://local/repo/images/proposal_b.jpg>)");

    expect(
      rewriteMarkdownLocalImageUrls("- A\n  - B\n    - ![B](C:\\Users\\me\\.grok\\b.jpg)"),
    ).toBe("- A\n  - B\n    - ![B](<poracode-local://local/C:/Users/me/.grok/b.jpg>)");

    expect(
      rewriteMarkdownLocalImageUrls("Here:\n    ![Lazy](images/b.jpg)", { projectRoot: "/repo" }),
    ).toBe("Here:\n    ![Lazy](<poracode-local://local/repo/images/b.jpg>)");
  });

  it("skips true indented code and indented fences inside lists while keeping escaped backticks safe", () => {
    expect(
      rewriteMarkdownLocalImageUrls("- item\n\n      ![InListCode](images/a.png)", {
        projectRoot: "/repo",
      }),
    ).toBe("- item\n\n      ![InListCode](images/a.png)");

    expect(
      rewriteMarkdownLocalImageUrls("- item\n\n  ```md\n  ![InListFence](images/a.png)\n  ```", {
        projectRoot: "/repo",
      }),
    ).toBe("- item\n\n  ```md\n  ![InListFence](images/a.png)\n  ```");

    expect(
      rewriteMarkdownLocalImageUrls(
        "Use \\` to escape.\n\n![AfterStrayBacktick](images/b.jpg)\n\nThen `bun test`.",
        { projectRoot: "/repo" },
      ),
    ).toBe(
      "Use \\` to escape.\n\n![AfterStrayBacktick](<poracode-local://local/repo/images/b.jpg>)\n\nThen `bun test`.",
    );

    expect(
      rewriteMarkdownLocalImageUrls("Use \\` then ![SamePara](images/b.jpg) and `code`.", {
        projectRoot: "/repo",
      }),
    ).toBe("Use \\` then ![SamePara](<poracode-local://local/repo/images/b.jpg>) and `code`.");

    expect(
      rewriteMarkdownLocalImageUrls("\\\\`![InsideRealSpan](images/a.png)`", {
        projectRoot: "/repo",
      }),
    ).toBe("\\\\`![InsideRealSpan](images/a.png)`");
  });

  it("leaves non-slash file and custom URI schemes untouched even with a projectRoot", () => {
    expect(
      rewriteMarkdownLocalImageUrls("![Bad](file:/Users/me/shot.png)", { projectRoot: "/repo" }),
    ).toBe("![Bad](file:/Users/me/shot.png)");
  });

  it("keeps file:// markdown image syntax inside inline, fenced, and indented code untouched", () => {
    expect(rewriteMarkdownLocalImageUrls("`![Alt](file:///tmp/a.png)`")).toBe(
      "`![Alt](file:///tmp/a.png)`",
    );
    expect(rewriteMarkdownLocalImageUrls("```\n![Alt](file:///tmp/a.png)\n```")).toBe(
      "```\n![Alt](file:///tmp/a.png)\n```",
    );
    expect(rewriteMarkdownLocalImageUrls("    ![Alt](file:///tmp/a.png)")).toBe(
      "    ![Alt](file:///tmp/a.png)",
    );
  });
});

describe("resolveMarkdownFileUrl", () => {
  it("a file URL with an invalid escape", () => {
    expect(resolveMarkdownFileUrl("file:///foo%ZZ.zip")).toBeNull();
  });

  it("canonicalizes UNC shares without losing the host", () => {
    expect(resolveMarkdownFileUrl("\\\\nas\\share\\a.zip")).toBe(
      "poracode-local://local//nas/share/a.zip",
    );
  });

  it.each([
    "https://example.test/a.zip",
    "poracode-local://local/C:/out/a.zip",
    "javascript:alert(1)",
    "src/file.ts",
    "README.md",
    "folder/",
    "../escape.zip",
    "out/../escape.zip",
  ])("leaves non-artifact or unsafe %j unchanged", (url) => {
    expect(resolveMarkdownFileUrl(url, { projectRoot: "/repo" })).toBeNull();
  });

  it("leaves a relative artifact unchanged without a root", () => {
    expect(resolveMarkdownFileUrl("dist/app.zip")).toBeNull();
  });

  it.each([
    ["dist/my%20build.zip", "poracode-local://local/repo/dist/my%20build.zip"],
    ["dist/a%23b.zip", "poracode-local://local/repo/dist/a%23b.zip"],
    ["dist/a%3Fb.zip", "poracode-local://local/repo/dist/a%3Fb.zip"],
    ["dist/a%25b.zip", "poracode-local://local/repo/dist/a%25b.zip"],
    ["dist/%C3%BCn%C3%AFcode.zip", "poracode-local://local/repo/dist/%C3%BCn%C3%AFcode.zip"],
  ])("decodes a valid %s destination once", (url, expected) => {
    expect(resolveMarkdownFileUrl(url, { projectRoot: "/repo" })).toBe(expected);
  });

  describe("rejects encoded traversal after the single decode", () => {
    it("path-like string (17 chars), object with projectRoot", () => {
      expect(resolveMarkdownFileUrl("%2E%2E/escape.zip", { projectRoot: "/repo" })).toBeNull();
    });

    it("path-like string (24 chars), object with projectRoot", () => {
      expect(
        resolveMarkdownFileUrl("dist/%2E%2E%2Fescape.zip", { projectRoot: "/repo" }),
      ).toBeNull();
    });
  });

  describe("rejects malformed percent encoding", () => {
    it("path-like string (13 chars), object with projectRoot", () => {
      expect(resolveMarkdownFileUrl("dist/a%zz.zip", { projectRoot: "/repo" })).toBeNull();
    });

    it("path-like string (17 chars), object with projectRoot", () => {
      expect(resolveMarkdownFileUrl("dist/%E0%A4%A.zip", { projectRoot: "/repo" })).toBeNull();
    });
  });

  it("a Windows drive artifact path", () => {
    expect(resolveMarkdownFileUrl("D:\\out\\my build.zip")).toBe(
      "poracode-local://local/D:/out/my%20build.zip",
    );
  });

  it("a file URL with an escaped space", () => {
    expect(resolveMarkdownFileUrl("file:///C:/out/my%20build.zip")).toBe(
      "poracode-local://local/C:/out/my%20build.zip",
    );
  });

  it("an absolute POSIX artifact path", () => {
    expect(resolveMarkdownFileUrl("/tmp/out/a.pdf")).toBe("poracode-local://local/tmp/out/a.pdf");
  });

  it("a relative archive with a Windows project root", () => {
    expect(resolveMarkdownFileUrl("dist/app.zip", { projectRoot: "E:\\work\\repo" })).toBe(
      "poracode-local://local/E:/work/repo/dist/app.zip",
    );
  });

  it("a dot-relative archive with a POSIX project root", () => {
    expect(resolveMarkdownFileUrl("./dist/app.zip", { projectRoot: "/repo" })).toBe(
      "poracode-local://local/repo/dist/app.zip",
    );
  });

  it("keeps %2520 as a literal percent name and %25.. as literal percent", () => {
    expect(resolveMarkdownFileUrl("dist/my%2520build.zip", { projectRoot: "/repo" })).toBe(
      "poracode-local://local/repo/dist/my%2520build.zip",
    );
  });
});

describe("resolveLocalFileUrlPath", () => {
  it("a rewritten Windows image target", () => {
    expect(
      resolveLocalFileUrlPath(
        "poracode-local://local/C:/Users/me/.grok/sessions/E%253A%255Cwork/assets/image.png",
        "win32",
      ),
    ).toBe("C:/Users/me/.grok/sessions/E%3A%5Cwork/assets/image.png");
  });

  it("an ACP verification image URL (first)", () => {
    expect(
      resolveLocalFileUrlPath(
        "poracode-local://local/C:/Users/sdsle/.grok/sessions/E%253A%255Cwork%255Clightcode%255C.poracode%255Cworktrees%255Cporacode-brave-willow-b4fc6c26/019f66fb-2716-7c00-ac5a-85ca2c4e8b58/assets/image-ea056148-aef3-4592-a6b7-1b3ec77fe7bd.png",
        "win32",
      ),
    ).toBe(
      "C:/Users/sdsle/.grok/sessions/E%3A%5Cwork%5Clightcode%5C.poracode%5Cworktrees%5Cporacode-brave-willow-b4fc6c26/019f66fb-2716-7c00-ac5a-85ca2c4e8b58/assets/image-ea056148-aef3-4592-a6b7-1b3ec77fe7bd.png",
    );
  });

  it("an ACP verification image URL (second)", () => {
    expect(
      resolveLocalFileUrlPath(
        "poracode-local://local/E:/work/lightcode/.poracode/worktrees/poracode-brave-willow-b4fc6c26/verification-shots/01-collapsed-same-file-edits.png",
        "win32",
      ),
    ).toBe(
      "E:/work/lightcode/.poracode/worktrees/poracode-brave-willow-b4fc6c26/verification-shots/01-collapsed-same-file-edits.png",
    );
  });

  it("a session-rooted generated image URL (first)", () => {
    expect(
      resolveLocalFileUrlPath(
        "poracode-local://local/C:/Users/sdsle/.grok/sessions/E%253A%255Cwork%255Clightcode%255C.poracode%255Cworktrees%255Cporacode-warm-yak-d27ed350/019f6789-4fd1-7740-a828-9a42918d42e8/images/4.jpg",
        "win32",
      ),
    ).toBe(
      "C:/Users/sdsle/.grok/sessions/E%3A%5Cwork%5Clightcode%5C.poracode%5Cworktrees%5Cporacode-warm-yak-d27ed350/019f6789-4fd1-7740-a828-9a42918d42e8/images/4.jpg",
    );
  });

  it("a session-rooted generated image URL (second)", () => {
    expect(
      resolveLocalFileUrlPath(
        "poracode-local://local/C:/Users/sdsle/.grok/sessions/E%253A%255Cwork%255Clightcode%255C.poracode%255Cworktrees%255Cporacode-warm-yak-d27ed350/019f6789-4fd1-7740-a828-9a42918d42e8/images/1.jpg",
        "win32",
      ),
    ).toBe(
      "C:/Users/sdsle/.grok/sessions/E%3A%5Cwork%5Clightcode%5C.poracode%5Cworktrees%5Cporacode-warm-yak-d27ed350/019f6789-4fd1-7740-a828-9a42918d42e8/images/1.jpg",
    );
  });

  it("a rewritten Windows artifact URL", () => {
    expect(
      resolveLocalFileUrlPath("poracode-local://local/D:/out/.cache/my%20build.zip", "win32"),
    ).toBe("D:/out/.cache/my build.zip");
  });

  it("a rewritten archive URL (first)", () => {
    expect(resolveLocalFileUrlPath("poracode-local://local/repo/dist/a%20b.zip", "linux")).toBe(
      "/repo/dist/a b.zip",
    );
  });

  it("a rewritten archive URL (second)", () => {
    expect(resolveLocalFileUrlPath("poracode-local://local/tmp/s%20spec.pdf", "linux")).toBe(
      "/tmp/s spec.pdf",
    );
  });

  it("a rewritten Unicode artifact URL", () => {
    expect(
      resolveLocalFileUrlPath("poracode-local://local/C:/out/%C3%BCn%C3%AFcode.zip", "win32"),
    ).toBe("C:/out/ünïcode.zip");
  });
});

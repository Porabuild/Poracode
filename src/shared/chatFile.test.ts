import { describe, expect, it } from "vitest";
import {
  chatFileLocalPath,
  chatFileName,
  isChatDownloadPath,
  isChatDownloadSource,
  isChatFileSource,
} from "./chatFile";

describe("isChatFileSource", () => {
  it.each([
    "out/release.zip",
    "./dist/app.tar.gz",
    "C:\\Users\\me\\out\\a.zip",
    "D:/build/app.zip",
    "/tmp/out/a.zip",
    "\\\\server\\share\\a.zip",
    "//server/share/a.zip",
    "file:///C:/out/a%20b.zip",
    "file://server/share/a.zip",
    "poracode-local://local/C:/out/a.zip",
    "poracode-local://local/",
  ])("accepts safe local reference %s", (src) => {
    expect(isChatFileSource(src)).toBe(true);
  });

  it.each([
    "",
    "javascript:alert(1)",
    "data:application/zip;base64,xx",
    "blob:https://app/x",
    "custom-scheme://x/a.zip",
    "https://example.test/a.zip",
    "http://example.test/a.zip",
    "poracode-local://evil/a.zip",
    "poracode-local://locality/a.zip",
    "poracode-local://local.evil/a.zip",
    "a\nb.zip",
    "a\tb.zip",
    "a\x7fb.zip",
  ])("rejects unsafe or foreign reference %j", (src) => {
    expect(isChatFileSource(src)).toBe(false);
  });
});

describe("chatFileLocalPath", () => {
  describe("decodes file:// URL paths exactly once", () => {
    it("path-like string (29 chars)", () => {
      expect(chatFileLocalPath("file:///C:/out/my%20build.zip")).toBe("C:/out/my build.zip");
    });

    it("path-like string (23 chars)", () => {
      expect(chatFileLocalPath("file:///tmp/a%2520b.zip")).toBe("/tmp/a%20b.zip");
    });
  });

  it("decodes canonical local URLs and keeps literal percent names", () => {
    expect(chatFileLocalPath("poracode-local://local/C:/out/a%2520b.zip")).toBe("C:/out/a%20b.zip");
  });

  it("maps a file:// host to a UNC path", () => {
    expect(chatFileLocalPath("file://nas/share/a.zip")).toBe("//nas/share/a.zip");
  });

  describe("passes plain filesystem paths through unchanged", () => {
    it("path-like string (12 chars)", () => {
      expect(chatFileLocalPath("C:\\out\\a.zip")).toBe("C:\\out\\a.zip");
    });

    it("path-like string (10 chars)", () => {
      expect(chatFileLocalPath("/tmp/a.zip")).toBe("/tmp/a.zip");
    });
  });

  // keeps a literal percent and ?/# in a raw typed path.
  it('"/repo/a%20b.zip"', () => {
    expect(chatFileLocalPath("/repo/a%20b.zip")).toBe("/repo/a%20b.zip");
  });

  it.each(["poracode-local://local/a%ZZ.zip", "javascript:a.zip", ""])(
    "returns undefined for malformed or unsafe %j",
    (src) => {
      expect(chatFileLocalPath(src)).toBeUndefined();
    },
  );
});

describe("isChatDownloadPath / isChatDownloadSource", () => {
  describe("isChatDownloadPath", () => {
    it.each([
      "release.zip",
      "app.tar",
      "a.gz",
      "a.tgz",
      "a.bz2",
      "a.xz",
      "a.7z",
      "a.rar",
      "spec.PDF",
      "doc.docx",
      "a.odt",
      "a.rtf",
      "s.pptx",
      "t.ods",
      "s.xlsx",
      "a.csv",
      "a.tsv",
      "b.epub",
      "n.txt",
      "a.apk",
      "a.aab",
      "a.ipa",
      "a.dmg",
      "a.pkg",
      "a.exe",
      "a.msi",
      "a.deb",
      "a.rpm",
    ])("classifies artifact path %s", (path) => {
      expect(isChatDownloadPath(path)).toBe(true);
    });

    it.each([
      "src/file.ts",
      "app.js",
      "data.json",
      "README.md",
      "image.png",
      "clip.mp4",
      "no-extension",
      ".zip",
    ])("does not classify %s as a markdown artifact", (path) => {
      expect(isChatDownloadPath(path)).toBe(false);
    });

    describe("honors a binary mime hint", () => {
      it('"blob" / "application/octet-stream"', () => {
        expect(isChatDownloadPath("blob", "application/octet-stream")).toBe(true);
      });

      it('"doc" / "application/pdf"', () => {
        expect(isChatDownloadPath("doc", "application/pdf")).toBe(true);
      });
    });
  });

  describe("isChatDownloadSource", () => {
    describe("combines the safety gate with classification", () => {
      it('"poracode-local://local/C:/out/a.zip"', () => {
        expect(isChatDownloadSource("poracode-local://local/C:/out/a.zip")).toBe(true);
      });

      it('"poracode-local://local/C:/src/a.ts"', () => {
        expect(isChatDownloadSource("poracode-local://local/C:/src/a.ts")).toBe(false);
      });

      it('"https://example.test/a.zip"', () => {
        expect(isChatDownloadSource("https://example.test/a.zip")).toBe(false);
      });

      it('"file:///tmp/a.zip"', () => {
        expect(isChatDownloadSource("file:///tmp/a.zip")).toBe(true);
      });

      it('"out/../evil.zip"', () => {
        expect(isChatDownloadSource("out/../evil.zip")).toBe(true);
        // card is safe; the host rejects traversal
      });
    });
  });
});

describe("isChatDownloadPath", () => {
  // keeps a literal percent and ?/# in a raw typed path.
  it('"/repo/a?b.zip"', () => {
    expect(isChatDownloadPath("/repo/a?b.zip")).toBe(true);
  });
});

describe("chatFileName", () => {
  it("prefers the explicit name", () => {
    expect(chatFileName("/tmp/a.zip", "  Report.zip  ")).toBe("Report.zip");
  });
  // keeps a literal percent and ?/# in a raw typed path.
  it('"/repo/a%20b.zip"', () => {
    expect(chatFileName("/repo/a%20b.zip")).toBe("a%20b.zip");
  });

  describe("shows the decoded basename, not raw URL encoding", () => {
    it("path-like string (29 chars)", () => {
      expect(chatFileName("file:///C:/out/my%20build.zip")).toBe("my build.zip");
    });

    it("path-like string (38 chars)", () => {
      expect(chatFileName("poracode-local://local/tmp/ünïcode.zip")).toBe("ünïcode.zip");
    });
  });
});

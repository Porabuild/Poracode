import { describe, expect, it } from "vitest";
import { extractLeadingPath } from "./extractLeadingPath";

describe("extractLeadingPath", () => {
  it("extracts a repo-relative file path from a Gemini symbol-edit title", () => {
    expect(
      extractLeadingPath("src/renderer/notifications.ts: function showToast => function showToast"),
    ).toBe("src/renderer/notifications.ts");
  });

  it("extracts a Windows path without tripping on the drive-letter colon", () => {
    expect(extractLeadingPath(String.raw`C:\repo\src\foo.ts: rename symbol`)).toBe(
      String.raw`C:\repo\src\foo.ts`,
    );
  });

  it("accepts a single-file title", () => {
    expect(extractLeadingPath("README.md")).toBe("README.md");
  });

  it("rejects a glob scope", () => {
    expect(extractLeadingPath("'attachment' in src/renderer/**")).toBeUndefined();
  });

  it("rejects prose", () => {
    expect(extractLeadingPath("Searching the web for attachment")).toBeUndefined();
  });

  it("an absent null value", () => {
    expect(extractLeadingPath(null)).toBeUndefined();
  });

  it("an absent undefined value", () => {
    expect(extractLeadingPath(undefined)).toBeUndefined();
  });

  it("an empty string", () => {
    expect(extractLeadingPath("")).toBeUndefined();
  });

  it("a blank whitespace-only string", () => {
    expect(extractLeadingPath("   ")).toBeUndefined();
  });

  it("extracts a relative path from a title using the fat-arrow separator", () => {
    expect(extractLeadingPath("src/utils/format.ts => rename symbol")).toBe("src/utils/format.ts");
  });

  it("extracts a relative path from a title using the thin-arrow separator", () => {
    expect(extractLeadingPath("src/utils/format.ts -> rename symbol")).toBe("src/utils/format.ts");
  });

  it("trims a single path surrounded by whitespace", () => {
    expect(extractLeadingPath("  README.md  ")).toBe("README.md");
  });

  it("rejects a directory path ending in a separator", () => {
    expect(extractLeadingPath("src/renderer/")).toBeUndefined();
  });

  it("rejects a directory path ending in a backslash separator", () => {
    expect(extractLeadingPath("C:\\repo\\src\\")).toBeUndefined();
  });

  it("rejects a path containing a reserved character", () => {
    expect(extractLeadingPath("src/file?.ts")).toBeUndefined();
  });
});

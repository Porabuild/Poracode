import { posix, win32 } from "node:path";
import { describe, expect, it } from "vitest";
import { relativePathInside } from "./pathContainment";

describe("relativePathInside", () => {
  it("C:\\profile, D:\\outside\\Cookies, win32", () => {
    expect(relativePathInside("C:\\profile", "D:\\outside\\Cookies", win32)).toBeUndefined();
  });

  it("C:\\profile, C:\\other\\Cookies, win32", () => {
    expect(relativePathInside("C:\\profile", "C:\\other\\Cookies", win32)).toBeUndefined();
  });

  it("C:\\profile, C:\\profile\\Network\\Cookies, win32", () => {
    expect(relativePathInside("C:\\profile", "C:\\profile\\Network\\Cookies", win32)).toBe(
      "Network\\Cookies",
    );
  });

  it("C:\\profile, C:\\profile\\..cache\\file, win32", () => {
    expect(relativePathInside("C:\\profile", "C:\\profile\\..cache\\file", win32)).toBe(
      "..cache\\file",
    );
  });

  it("/profile, /profile, posix", () => {
    expect(relativePathInside("/profile", "/profile", posix)).toBeUndefined();
  });

  it("/profile, /profile-other/Cookies, posix", () => {
    expect(relativePathInside("/profile", "/profile-other/Cookies", posix)).toBeUndefined();
  });

  it("/profile, /profile/Network/Cookies, posix", () => {
    expect(relativePathInside("/profile", "/profile/Network/Cookies", posix)).toBe(
      "Network/Cookies",
    );
  });

  it("/profile, /profile/..cache/file, posix", () => {
    expect(relativePathInside("/profile", "/profile/..cache/file", posix)).toBe("..cache/file");
  });
});

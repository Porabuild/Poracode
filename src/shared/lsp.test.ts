import { describe, expect, it } from "vitest";
import type { ProjectLocation } from "./contracts";
import { createLspFileUri, createLspFileUriFromAbsolutePath, createLspRootUri } from "./lsp";

describe("LSP file URI helpers", () => {
  describe("createLspRootUri", () => {
    // builds POSIX project root and file URIs without double-prefixing slashes.
    it('kind "posix"', () => {
      const location: ProjectLocation = { kind: "posix", path: "/Users/demo/my repo" };

      expect(createLspRootUri(location)).toBe("file:///Users/demo/my%20repo");
    });

    // builds Windows file URIs with a leading drive slash.
    it('kind "windows"', () => {
      const location: ProjectLocation = { kind: "windows", path: "C:\\Users\\demo\\repo" };

      expect(createLspRootUri(location)).toBe("file:///C:/Users/demo/repo");
    });

    // uses the Linux path for WSL projects.
    it('kind "wsl"', () => {
      const location: ProjectLocation = {
        kind: "wsl",
        distro: "Ubuntu",
        linuxPath: "/home/demo/repo",
        uncPath: "\\\\wsl.localhost\\Ubuntu\\home\\demo\\repo",
      };

      expect(createLspRootUri(location)).toBe("file:///home/demo/repo");
    });
  });

  describe("createLspFileUri", () => {
    // builds POSIX project root and file URIs without double-prefixing slashes.
    it('kind "posix"', () => {
      const location: ProjectLocation = { kind: "posix", path: "/Users/demo/my repo" };

      expect(createLspFileUri(location, "src/app.ts")).toBe(
        "file:///Users/demo/my%20repo/src/app.ts",
      );
    });

    // builds Windows file URIs with a leading drive slash.
    it('kind "windows"', () => {
      const location: ProjectLocation = { kind: "windows", path: "C:\\Users\\demo\\repo" };

      expect(createLspFileUri(location, "src\\app.ts")).toBe(
        "file:///C:/Users/demo/repo/src/app.ts",
      );
    });

    // uses the Linux path for WSL projects.
    it('kind "wsl"', () => {
      const location: ProjectLocation = {
        kind: "wsl",
        distro: "Ubuntu",
        linuxPath: "/home/demo/repo",
        uncPath: "\\\\wsl.localhost\\Ubuntu\\home\\demo\\repo",
      };

      expect(createLspFileUri(location, "/src/app.ts")).toBe("file:///home/demo/repo/src/app.ts");
    });
  });

  describe("createLspFileUriFromAbsolutePath", () => {
    // encodes reserved path characters inside file URI path segments.
    it("a path containing a hash and a question mark", () => {
      expect(createLspFileUriFromAbsolutePath("/tmp/a#b/c?.ts")).toBe("file:///tmp/a%23b/c%3F.ts");
    });
  });
});

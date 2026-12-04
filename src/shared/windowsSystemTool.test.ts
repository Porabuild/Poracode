import { describe, expect, it } from "vitest";
import { windowsSystemTool } from "./windowsSystemTool";

describe("windowsSystemTool", () => {
  describe("resolves System32 tools from SystemRoot, never from PATH", () => {
    it("lowercase token (6 chars), object with SystemRoot", () => {
      expect(windowsSystemTool("whoami", { SystemRoot: "D:\\Win" })).toBe(
        "D:\\Win\\System32\\whoami.exe",
      );
    });

    it("lowercase token (10 chars), object with SystemRoot", () => {
      expect(windowsSystemTool("powershell", { SystemRoot: "D:\\Win" })).toBe(
        "D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      );
    });

    it("lowercase token (6 chars), empty object", () => {
      expect(windowsSystemTool("icacls", {})).toBe("C:\\Windows\\System32\\icacls.exe");
    });
  });
});

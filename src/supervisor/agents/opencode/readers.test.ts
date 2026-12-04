import { describe, expect, it } from "vitest";
import { readOpenCodeString } from "./readers";

describe("readOpenCodeString", () => {
  // treats whitespace-only strings as absent and falls through.
  it("whitespace falls through to the next key", () => {
    expect(readOpenCodeString({ command: "   ", cmd: "ls" }, "command", "cmd")).toBe("ls");
  });

  it("a whitespace-only value", () => {
    expect(readOpenCodeString({ command: "   " }, "command", "cmd")).toBeUndefined();
  });
});

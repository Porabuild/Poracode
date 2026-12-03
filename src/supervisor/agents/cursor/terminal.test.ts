import { describe, expect, it } from "vitest";
import { detectCursorTerminalStatus } from "./terminal";

describe("detectCursorTerminalStatus", () => {
  it("detects working from ctrl+c to stop", () => {
    expect(
      detectCursorTerminalStatus("○ Generating.\n→ Add a follow-up                ctrl+c to stop"),
    ).toEqual({ status: "working", attention: "working", corroborated: true });
  });

  it("detects working from Generating", () => {
    expect(detectCursorTerminalStatus("Generating...")).toEqual({
      status: "working",
      attention: "working",
      corroborated: true,
    });
  });

  it("detects working from Reading", () => {
    expect(detectCursorTerminalStatus("Reading files...")).toEqual({
      status: "working",
      attention: "working",
      corroborated: true,
    });
  });

  it("detects working from Thinking", () => {
    expect(detectCursorTerminalStatus("Thinking...")).toEqual({
      status: "working",
      attention: "working",
      corroborated: true,
    });
  });

  it("detects attention from Run this command?", () => {
    expect(
      detectCursorTerminalStatus(
        "Run this command?\nNot in allowlist: git status\n  → Run (once) (y)",
      ),
    ).toEqual({ status: "needs_approval", attention: "needs_approval", corroborated: true });
  });

  it("detects attention from Suggested Plan", () => {
    expect(detectCursorTerminalStatus("Suggested Plan\n→ Accept (y)")).toEqual({
      status: "needs_approval",
      attention: "needs_approval",
      corroborated: true,
    });
  });

  it("detects attention from Waiting for approval", () => {
    expect(detectCursorTerminalStatus("Waiting for approval...")).toEqual({
      status: "needs_approval",
      attention: "needs_approval",
      corroborated: true,
    });
  });

  it("detects idle from Add a follow-up without working indicators", () => {
    expect(detectCursorTerminalStatus("→ Add a follow-up\n/ commands · @ files")).toEqual({
      status: "idle",
      attention: "none",
      corroborated: true,
    });
  });

  it("returns null for unrecognized output", () => {
    expect(detectCursorTerminalStatus("some random text")).toBeNull();
  });

  it("detects working from Globbing", () => {
    expect(detectCursorTerminalStatus("Globbing files…")).toEqual({
      status: "working",
      attention: "working",
      corroborated: true,
    });
  });

  it("prefers a tail idle prompt over an earlier attention line", () => {
    expect(detectCursorTerminalStatus("Run this command?\nAdd a follow-up")).toEqual({
      status: "idle",
      attention: "none",
      corroborated: true,
    });
  });
});

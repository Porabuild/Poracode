import { describe, expect, it } from "vitest";
import { detectGeminiOscTitleStatus } from "./terminal";

describe("detectGeminiOscTitleStatus", () => {
  it("detects idle from ◇ Ready title bar indicator", () => {
    const text = "◇  Ready (my-project)";
    expect(detectGeminiOscTitleStatus(text)).toEqual({
      status: "idle",
      attention: "none",
      corroborated: true,
    });
  });

  it("detects working from ✦ Working title bar indicator", () => {
    const text = "✦  Working… (my-project)";
    expect(detectGeminiOscTitleStatus(text)).toEqual({
      status: "working",
      attention: "working",
      corroborated: true,
    });
  });

  it("detects needs_reply from ✋ Action Required title bar indicator", () => {
    const text = "✋  Action Required (my-project)";
    expect(detectGeminiOscTitleStatus(text)).toEqual({
      status: "needs_reply",
      attention: "needs_reply",
      corroborated: true,
    });
  });

  describe("returns null when no pattern matches", () => {
    it("message/path help", () => {
      expect(detectGeminiOscTitleStatus("Type your message or @path/to/file")).toBeNull();
    });

    it("shortcuts hint", () => {
      expect(detectGeminiOscTitleStatus("? for shortcuts")).toBeNull();
    });

    it("braille spinner", () => {
      expect(detectGeminiOscTitleStatus("⠋ Thinking... (esc to cancel, 2s)")).toBeNull();
    });
  });

  it("detects working from ⚙ Working title bar indicator", () => {
    const text = "⚙  Working… (my-project)";
    expect(detectGeminiOscTitleStatus(text)).toEqual({
      status: "working",
      attention: "working",
      corroborated: true,
    });
  });

  it("detects needs_reply from a title mixing all three markers", () => {
    const text = "◇  Ready (my-project) ✦  Working… ✋  Action Required";
    expect(detectGeminiOscTitleStatus(text)).toEqual({
      status: "needs_reply",
      attention: "needs_reply",
      corroborated: true,
    });
  });
});

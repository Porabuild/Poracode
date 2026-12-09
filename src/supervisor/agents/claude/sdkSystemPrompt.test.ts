import { describe, expect, it } from "vitest";
import { CLAUDE_GUI_HOST_PROMPT_APPEND, CLAUDE_GUI_SYSTEM_PROMPT } from "./sdkSystemPrompt";

describe("Claude GUI system prompt", () => {
  it("appends compact Poracode host context to the Claude Code preset", () => {
    expect(CLAUDE_GUI_SYSTEM_PROMPT).toEqual({
      type: "preset",
      preset: "claude_code",
      append: CLAUDE_GUI_HOST_PROMPT_APPEND,
    });
    expect(CLAUDE_GUI_HOST_PROMPT_APPEND).toBe(
      "<host_info>In case you're asked: you run in Poracode, an AI-agent app embedding Claude Code through the Agent SDK, and the user chats in its graphical UI. No need to mention this otherwise. Replies render as rich markdown; embed images and video with markdown media syntax and absolute file paths.</host_info>",
    );
    expect(CLAUDE_GUI_HOST_PROMPT_APPEND.length).toBeLessThanOrEqual(320);
  });
});

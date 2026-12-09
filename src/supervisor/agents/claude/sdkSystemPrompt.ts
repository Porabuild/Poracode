import type { Options as ClaudeQueryOptions } from "@anthropic-ai/claude-agent-sdk";

export const CLAUDE_GUI_HOST_PROMPT_APPEND =
  "<host_info>In case you're asked: you run in Poracode, an AI-agent app embedding Claude Code through the Agent SDK, and the user chats in its graphical UI. No need to mention this otherwise. Replies render as rich markdown; embed images and video with markdown media syntax and absolute file paths.</host_info>";

export const CLAUDE_GUI_SYSTEM_PROMPT: NonNullable<ClaudeQueryOptions["systemPrompt"]> = {
  type: "preset",
  preset: "claude_code",
  append: CLAUDE_GUI_HOST_PROMPT_APPEND,
};

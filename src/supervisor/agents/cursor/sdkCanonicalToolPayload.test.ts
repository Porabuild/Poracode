import { describe, expect, it } from "vitest";
import { classifyCursorSdkTool } from "./sdkCanonicalToolPayload";

describe("classifyCursorSdkTool", () => {
  it.each([
    ["shell", "command_execution"],
    ["bash_command", "command_execution"],
    ["write", "file_change"],
    ["edit", "file_change"],
    ["delete", "file_change"],
    ["mcp", "mcp_tool_call"],
    ["mcp__github__search", "mcp_tool_call"],
    ["webSearch", "web_search"],
    ["generateImage", "image_view"],
    ["createPlan", "plan"],
    ["updateTodos", "plan"],
    ["task", "tool_call"],
    ["read", "dynamic_tool_call"],
    ["glob", "dynamic_tool_call"],
    ["grep", "dynamic_tool_call"],
    ["ls", "dynamic_tool_call"],
    ["readLints", "dynamic_tool_call"],
    ["semSearch", "dynamic_tool_call"],
    ["recordScreen", "dynamic_tool_call"],
    ["futureTool", "dynamic_tool_call"],
    ["renderTodoList", "plan"],
    ["execCommand", "command_execution"],
    ["terminal_run", "command_execution"],
    ["multi_edit", "file_change"],
    ["apply_patch", "file_change"],
    ["replace_text", "file_change"],
    ["web_fetch", "web_search"],
    ["read_image", "image_view"],
    ["runSubAgent", "tool_call"],
    [" SHELL! ", "command_execution"],
    ["🐚", "dynamic_tool_call"],
    ["", "dynamic_tool_call"],
    ["commandTodo", "plan"],
    ["mcp__web_fetch", "mcp_tool_call"],
  ] as const)("classifies %s as %s", (name, expected) => {
    expect(classifyCursorSdkTool(name)).toBe(expected);
  });
});

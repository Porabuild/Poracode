import { describe, expect, it } from "vitest";
import { classifyToolItemType } from "./toolClassification";

describe("classifyToolItemType", () => {
  it.each([
    ["Agent", "tool_call"],
    ["Task", "tool_call"],
    ["ExitPlanMode", "tool_call"],
    ["Bash", "command_execution"],
    ["TaskOutput", "dynamic_tool_call"],
    ["Read", "dynamic_tool_call"],
    ["NotebookRead", "dynamic_tool_call"],
    ["LS", "dynamic_tool_call"],
    ["Grep", "dynamic_tool_call"],
    ["Glob", "dynamic_tool_call"],
    ["ListMcpResources", "mcp_tool_call"],
    ["ReadMcpResource", "mcp_tool_call"],
    ["mcp__github__search", "mcp_tool_call"],
    ["ToolSearch", "dynamic_tool_call"],
    ["WebSearch", "web_search"],
    ["WebFetch", "web_search"],
    ["TaskGet", "dynamic_tool_call"],
    ["TaskList", "dynamic_tool_call"],
    ["EnterWorktree", "dynamic_tool_call"],
    ["ExitWorktree", "dynamic_tool_call"],
    ["ViewImage", "image_view"],
    ["BashOutput", "command_execution"],
    ["KillBash", "command_execution"],
    ["KillShell", "command_execution"],
    ["Edit", "file_change"],
    ["Write", "file_change"],
    ["Patch", "file_change"],
    ["MultiEdit", "file_change"],
    ["NotebookEdit", "file_change"],
  ] as const)("classifies Claude %s tool_use blocks as %s", (name, itemType) => {
    expect(classifyToolItemType(name)).toBe(itemType);
  });
});

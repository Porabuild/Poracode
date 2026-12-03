import { describe, expect, it } from "vitest";
import { mapClaudePermissionRequest } from "./permissions";

describe("mapClaudePermissionRequest", () => {
  it("maps Bash permissions to command execution approvals", () => {
    expect(
      mapClaudePermissionRequest({
        threadId: "thread-1",
        requestId: "perm-1",
        toolName: "Bash",
        toolInput: { command: "pnpm test" },
      }),
    ).toEqual({
      type: "request.opened",
      threadId: "thread-1",
      requestId: "perm-1",
      requestType: "command_execution_approval",
      payload: {
        summary: "Bash: pnpm test",
        details: { toolName: "Bash", input: { command: "pnpm test" } },
        options: [
          { optionId: "accept", label: "Allow once" },
          { optionId: "decline", label: "Deny" },
        ],
      },
    });
  });

  it.each([
    ["Read", { file_path: "src/App.tsx" }, "file_read_approval", "Read: src/App.tsx"],
    [
      "NotebookRead",
      { notebook_path: "analysis.ipynb" },
      "file_read_approval",
      'NotebookRead: {"notebook_path":"analysis.ipynb"}',
    ],
    ["LS", { path: "src" }, "file_read_approval", "LS: src"],
    ["Grep", { pattern: "needle" }, "file_read_approval", 'Grep: {"pattern":"needle"}'],
    ["Glob", { pattern: "*.ts" }, "file_read_approval", 'Glob: {"pattern":"*.ts"}'],
    [
      "ListMcpResources",
      { server: "github" },
      "file_read_approval",
      'ListMcpResources: {"server":"github"}',
    ],
    [
      "ReadMcpResource",
      { uri: "repo://x" },
      "file_read_approval",
      'ReadMcpResource: {"uri":"repo://x"}',
    ],
    ["Bash", { command: "pnpm test" }, "command_execution_approval", "Bash: pnpm test"],
    [
      "KillShell",
      { shell_id: "shell-1" },
      "command_execution_approval",
      'KillShell: {"shell_id":"shell-1"}',
    ],
    [
      "Write",
      { file_path: "src/new.ts", content: "" },
      "file_change_approval",
      "Write: src/new.ts",
    ],
    ["Patch", { file_path: "src/App.tsx" }, "file_change_approval", "Patch: src/App.tsx"],
    ["ToolSearch", { query: "deploy" }, "file_read_approval", 'ToolSearch: {"query":"deploy"}'],
    [
      "mcp__github__search",
      { query: "deploy" },
      "file_read_approval",
      'mcp__github__search: {"query":"deploy"}',
    ],
    ["ViewImage", { path: "screen.png" }, "file_read_approval", "ViewImage: screen.png"],
    [
      "mcp__permission-fixture__guide",
      {},
      "tool_call_approval",
      "mcp__permission-fixture__guide: {}",
    ],
    [
      "WebFetch",
      { url: "https://example.com" },
      "tool_call_approval",
      'WebFetch: {"url":"https://example.com"}',
    ],
    ["CustomTool", {}, "tool_call_approval", "CustomTool: {}"],
  ] as const)("a %s permission request", (toolName, toolInput, requestType, summary) => {
    expect(
      mapClaudePermissionRequest({
        threadId: "thread-1",
        requestId: `perm-${toolName}`,
        toolName,
        toolInput,
      }),
    ).toEqual({
      type: "request.opened",
      threadId: "thread-1",
      requestId: `perm-${toolName}`,
      requestType,
      payload: {
        summary,
        details: { toolName, input: toolInput },
        options: [
          { optionId: "accept", label: "Allow once" },
          { optionId: "decline", label: "Deny" },
        ],
      },
    });
  });

  it("maps ExitPlanMode to plan-specific approval options", () => {
    expect(
      mapClaudePermissionRequest({
        threadId: "thread-1",
        requestId: "perm-plan",
        toolName: "ExitPlanMode",
        toolInput: {
          plan: "# Plan",
          planFilePath: "C:\\Users\\sdsle\\.claude\\plans\\plan.md",
        },
        title: 'ExitPlanMode: {"plan":"# Plan"}',
      }),
    ).toEqual({
      type: "request.opened",
      threadId: "thread-1",
      requestId: "perm-plan",
      requestType: "tool_call_approval",
      payload: {
        summary: "Proposed plan",
        details: {
          toolName: "ExitPlanMode",
          input: {
            plan: "# Plan",
            planFilePath: "C:\\Users\\sdsle\\.claude\\plans\\plan.md",
          },
        },
        options: [
          { optionId: "deny", label: "No, keep planning" },
          { optionId: "default", label: "Yes, and manually approve edits" },
          { optionId: "auto", label: "Yes, and switch to Auto" },
        ],
      },
    });
  });

  it("forwards displayName, blockedPath, decisionReason, and toolUseID into details", () => {
    expect(
      mapClaudePermissionRequest({
        threadId: "thread-1",
        requestId: "perm-2",
        toolName: "Read",
        toolInput: { file_path: "/tmp/x.txt" },
        displayName: "Read",
        description: "/tmp/x.txt",
        blockedPath: "/tmp",
        decisionReason: "Path is outside allowed working directories",
        toolUseID: "toolu_01",
      }),
    ).toEqual({
      type: "request.opened",
      threadId: "thread-1",
      requestId: "perm-2",
      requestType: "file_read_approval",
      payload: {
        summary: "/tmp/x.txt",
        details: {
          toolName: "Read",
          input: { file_path: "/tmp/x.txt" },
          displayName: "Read",
          description: "/tmp/x.txt",
          blockedPath: "/tmp",
          decisionReason: "Path is outside allowed working directories",
          toolUseID: "toolu_01",
        },
        options: [
          { optionId: "accept", label: "Allow once" },
          { optionId: "decline", label: "Deny" },
        ],
      },
    });
  });

  it("translates suggestions into one option per suggestion plus accept/decline", () => {
    expect(
      mapClaudePermissionRequest({
        threadId: "thread-1",
        requestId: "perm-3",
        toolName: "Bash",
        toolInput: { command: "ls /tmp" },
        suggestions: [
          {
            type: "addRules",
            rules: [{ toolName: "Bash", ruleContent: "ls /tmp" }],
            behavior: "allow",
            destination: "localSettings",
          },
          {
            type: "addDirectories",
            directories: ["/tmp"],
            destination: "session",
          },
        ],
      }),
    ).toEqual({
      type: "request.opened",
      threadId: "thread-1",
      requestId: "perm-3",
      requestType: "command_execution_approval",
      payload: {
        summary: "Bash: ls /tmp",
        details: {
          toolName: "Bash",
          input: { command: "ls /tmp" },
          suggestions: [
            {
              type: "addRules",
              rules: [{ toolName: "Bash", ruleContent: "ls /tmp" }],
              behavior: "allow",
              destination: "localSettings",
            },
            {
              type: "addDirectories",
              directories: ["/tmp"],
              destination: "session",
            },
          ],
        },
        options: [
          { optionId: "accept", label: "Allow once" },
          {
            optionId: "accept-suggestion-0",
            label: "Always allow Bash (local)",
            description: "ls /tmp",
          },
          { optionId: "accept-suggestion-1", label: "Allow directories /tmp" },
          { optionId: "decline", label: "Deny" },
        ],
      },
    });
  });

  describe.each(["addDirectories", "removeDirectories"] as const)("%s", (type) => {
    it.each([
      ["/proj/notes", "/proj", "notes/", "/proj/notes"],
      ["/proj", "/proj", "./", "/proj"],
      ["/proj/..cache", "/proj", "..cache/", "/proj/..cache"],
      ["/proj2/notes", "/proj", "/proj2/notes", undefined],
      ["/Users/me/other/deep/cache", "/proj", "/Users/me/other/deep/cache", undefined],
      ["/tmp", undefined, "/tmp", undefined],
      ["C:\\proj\\src", "C:\\proj", "src\\", "C:\\proj\\src"],
      ["D:\\proj\\src", "C:\\proj", "D:\\proj\\src", undefined],
    ] as const)(
      "labels directory %s relative to cwd %s as %s",
      (directory, cwd, label, description) => {
        expect(
          mapClaudePermissionRequest({
            threadId: "thread-1",
            requestId: "perm-dirs",
            toolName: "Bash",
            toolInput: { command: "ls" },
            suggestions: [{ type, directories: [directory], destination: "session" }],
            ...(cwd ? { cwd } : {}),
          }),
        ).toEqual({
          type: "request.opened",
          threadId: "thread-1",
          requestId: "perm-dirs",
          requestType: "command_execution_approval",
          payload: {
            summary: "Bash: ls",
            details: {
              toolName: "Bash",
              input: { command: "ls" },
              suggestions: [{ type, directories: [directory], destination: "session" }],
            },
            options: [
              { optionId: "accept", label: "Allow once" },
              {
                optionId: "accept-suggestion-0",
                label: `${type === "addDirectories" ? "Allow" : "Block"} directories ${label}`,
                ...(description ? { description } : {}),
              },
              { optionId: "decline", label: "Deny" },
            ],
          },
        });
      },
    );
  });

  it("keeps every directory inspectable when the label lists only three", () => {
    expect(
      mapClaudePermissionRequest({
        threadId: "thread-1",
        requestId: "perm-dirs",
        toolName: "Bash",
        toolInput: { command: "ls" },
        suggestions: [
          {
            type: "addDirectories",
            directories: ["/a", "/b", "/c", "/d"],
            destination: "session",
          },
        ],
      }),
    ).toEqual({
      type: "request.opened",
      threadId: "thread-1",
      requestId: "perm-dirs",
      requestType: "command_execution_approval",
      payload: {
        summary: "Bash: ls",
        details: {
          toolName: "Bash",
          input: { command: "ls" },
          suggestions: [
            {
              type: "addDirectories",
              directories: ["/a", "/b", "/c", "/d"],
              destination: "session",
            },
          ],
        },
        options: [
          { optionId: "accept", label: "Allow once" },
          {
            optionId: "accept-suggestion-0",
            label: "Allow directories /a, /b, /c (+1 more)",
            description: "/a\n/b\n/c\n/d",
          },
          { optionId: "decline", label: "Deny" },
        ],
      },
    });
  });

  it("offers only one-time approval when the SDK provides no persistent permission update", () => {
    expect(
      mapClaudePermissionRequest({
        threadId: "thread-1",
        requestId: "perm-4",
        toolName: "Bash",
        toolInput: { command: "echo hi" },
      }),
    ).toEqual({
      type: "request.opened",
      threadId: "thread-1",
      requestId: "perm-4",
      requestType: "command_execution_approval",
      payload: {
        summary: "Bash: echo hi",
        details: { toolName: "Bash", input: { command: "echo hi" } },
        options: [
          { optionId: "accept", label: "Allow once" },
          { optionId: "decline", label: "Deny" },
        ],
      },
    });
  });
});

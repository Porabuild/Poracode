import { describe, expect, it } from "vitest";
import { mapAcpPermissionRequest } from "./permissions";
import { createAcpMapperState } from "./state";

describe("mapAcpPermissionRequest", () => {
  it("a Kimi Bash approval with only text", () => {
    const state = createAcpMapperState("t-perm-kimi");

    const event = mapAcpPermissionRequest(
      {
        sessionId: "s1",
        toolCall: {
          toolCallId: "tool-kimi-1",
          title: "Bash",
          content: [
            {
              type: "content",
              content: { type: "text", text: "Requesting approval to Running: pwd" },
            },
          ],
        },
        options: [
          { optionId: "approve_once", name: "Approve once", kind: "allow_once" },
          {
            optionId: "approve_always",
            name: "Approve for this session",
            kind: "allow_always",
          },
          { optionId: "reject", name: "Reject", kind: "reject_once" },
        ],
      } as Parameters<typeof mapAcpPermissionRequest>[0],
      state,
      "acp-perm-kimi-0",
    );

    expect(event).toEqual({
      type: "request.opened",
      threadId: "t-perm-kimi",
      requestId: "acp-perm-kimi-0",
      requestType: "command_execution_approval",
      payload: {
        summary: "Bash",
        details: {
          toolName: "Bash",
          displayName: "command",
          input: { command: "pwd" },
        },
        options: [
          { optionId: "approve_once", label: "Approve once", description: undefined },
          {
            optionId: "approve_always",
            label: "Approve for this session",
            description: undefined,
          },
          { optionId: "reject", label: "Reject", description: undefined },
        ],
      },
    });
  });

  it("an exit plan with a saved path", () => {
    const state = createAcpMapperState("t-perm-plan");

    const event = mapAcpPermissionRequest(
      {
        sessionId: "s1",
        toolCall: {
          toolCallId: "tool-plan-1",
          title: "ExitPlanMode",
          content: [
            {
              type: "content",
              content: {
                type: "text",
                text: "Plan saved to: /home/me/.kimi-code/sessions/ws/sid/agents/main/plans/p.md\n\n# KIMI_PLAN_SMOKE\n\n1. Step one\n2. Step two",
              },
            },
            {
              type: "content",
              content: {
                type: "text",
                text: "Requesting approval to Presenting plan and exiting plan mode",
              },
            },
          ],
        },
        options: [
          { optionId: "plan_approve", name: "Approve", kind: "allow_once" },
          { optionId: "plan_revise", name: "Revise", kind: "reject_once" },
          { optionId: "plan_reject_and_exit", name: "Reject and Exit", kind: "reject_once" },
        ],
      } as Parameters<typeof mapAcpPermissionRequest>[0],
      state,
      "acp-perm-plan-0",
    );

    expect(event).toEqual({
      type: "request.opened",
      threadId: "t-perm-plan",
      requestId: "acp-perm-plan-0",
      requestType: "tool_call_approval",
      payload: {
        summary: "Proposed plan",
        details: {
          toolName: "ExitPlanMode",
          input: {
            plan: "# KIMI_PLAN_SMOKE\n\n1. Step one\n2. Step two",
            planFilePath: "/home/me/.kimi-code/sessions/ws/sid/agents/main/plans/p.md",
          },
        },
        options: [
          { optionId: "plan_approve", label: "Approve", description: undefined },
          { optionId: "plan_revise", label: "Revise", description: undefined },
          { optionId: "plan_reject_and_exit", label: "Reject and Exit", description: undefined },
        ],
      },
    });
  });

  it("an exit plan without a saved path", () => {
    const state = createAcpMapperState("t-perm-plan-bare");

    const event = mapAcpPermissionRequest(
      {
        sessionId: "s1",
        toolCall: {
          toolCallId: "tool-plan-2",
          title: "exit_plan_mode",
          content: [
            {
              type: "content",
              content: { type: "text", text: "Just the plan body" },
            },
          ],
        },
        options: [{ optionId: "plan_approve", name: "Approve", kind: "allow_once" }],
      } as Parameters<typeof mapAcpPermissionRequest>[0],
      state,
      "acp-perm-plan-1",
    );

    expect(event).toEqual({
      type: "request.opened",
      threadId: "t-perm-plan-bare",
      requestId: "acp-perm-plan-1",
      requestType: "tool_call_approval",
      payload: {
        summary: "Proposed plan",
        details: {
          toolName: "exit_plan_mode",
          input: {
            plan: "Just the plan body",
          },
        },
        options: [
          {
            optionId: "plan_approve",
            label: "Approve",
            description: undefined,
          },
        ],
      },
    });
  });

  it("a plan with provider option ids", () => {
    const state = createAcpMapperState("t-perm-plan-opts");

    const event = mapAcpPermissionRequest(
      {
        sessionId: "s1",
        toolCall: {
          toolCallId: "3:tool-plan",
          title: "ExitPlanMode",
          content: [
            {
              type: "content",
              content: {
                type: "text",
                text: "Plan saved to: /repo/.kimi-code/plans/p.md\n\n# Plan\n\n1. Step one",
              },
            },
            {
              type: "content",
              content: {
                type: "text",
                text: "Requesting approval to Presenting plan and exiting plan mode",
              },
            },
          ],
        },
        options: [
          { optionId: "plan_opt_0", name: "Use REST", kind: "allow_once" },
          { optionId: "plan_opt_1", name: "Use GraphQL", kind: "allow_once" },
          { optionId: "plan_revise", name: "Revise", kind: "reject_once" },
          { optionId: "plan_reject_and_exit", name: "Reject and Exit", kind: "reject_once" },
        ],
      } as Parameters<typeof mapAcpPermissionRequest>[0],
      state,
      "acp-perm-plan-2",
    );

    expect(event).toEqual({
      type: "request.opened",
      threadId: "t-perm-plan-opts",
      requestId: "acp-perm-plan-2",
      requestType: "tool_call_approval",
      payload: {
        summary: "Proposed plan",
        details: {
          toolName: "ExitPlanMode",
          input: {
            plan: "# Plan\n\n1. Step one",
            planFilePath: "/repo/.kimi-code/plans/p.md",
          },
        },
        options: [
          {
            optionId: "plan_opt_0",
            label: "Use REST",
            description: undefined,
          },
          {
            optionId: "plan_opt_1",
            label: "Use GraphQL",
            description: undefined,
          },
          {
            optionId: "plan_revise",
            label: "Revise",
            description: undefined,
          },
          {
            optionId: "plan_reject_and_exit",
            label: "Reject and Exit",
            description: undefined,
          },
        ],
      },
    });
  });

  it("a command with explicit cwd and text", () => {
    const state = createAcpMapperState("t-perm-command");

    const event = mapAcpPermissionRequest(
      {
        sessionId: "s1",
        toolCall: {
          title: "Run command: cd /repo && pnpm run typecheck 2>&1",
          kind: "execute",
          rawInput: {
            command: "cd /repo && pnpm run typecheck 2>&1",
            cwd: "/repo",
          },
        },
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "reject", name: "Skip", kind: "reject_once" },
        ],
      } as Parameters<typeof mapAcpPermissionRequest>[0],
      state,
      "acp-perm-0",
    );

    expect(event).toEqual({
      type: "request.opened",
      threadId: "t-perm-command",
      requestId: "acp-perm-0",
      requestType: "command_execution_approval",
      payload: {
        summary: "Run command",
        details: {
          toolName: "execute",
          displayName: "command",
          input: {
            command: "cd /repo && pnpm run typecheck 2>&1",
            cwd: "/repo",
          },
        },
        options: [
          { optionId: "allow", label: "Allow", description: undefined },
          { optionId: "reject", label: "Skip", description: undefined },
        ],
      },
    });
  });

  it("a generic tool with nested input", () => {
    const state = createAcpMapperState("t-perm-tool");

    const event = mapAcpPermissionRequest(
      {
        sessionId: "s1",
        toolCall: {
          title: "browser__new_tab",
          kind: "other",
          rawInput: {
            variant: "UseTool",
            tool_name: "browser__new_tab",
            tool_input: { url: "https://www.bing.com", activate: true },
          },
        },
        options: [
          { optionId: "always-allow", name: "always allow", kind: "allow_always" },
          { optionId: "allow-once", name: "allow once", kind: "allow_once" },
          { optionId: "reject-once", name: "reject once", kind: "reject_once" },
        ],
      } as Parameters<typeof mapAcpPermissionRequest>[0],
      state,
      "acp-perm-tool-0",
    );

    expect(event).toEqual({
      type: "request.opened",
      threadId: "t-perm-tool",
      requestId: "acp-perm-tool-0",
      requestType: "tool_call_approval",
      payload: {
        summary: "browser__new_tab",
        details: {
          toolName: "browser__new_tab",
          input: { url: "https://www.bing.com", activate: true },
        },
        options: [
          { optionId: "always-allow", label: "always allow", description: undefined },
          { optionId: "allow-once", label: "allow once", description: undefined },
          { optionId: "reject-once", label: "reject once", description: undefined },
        ],
      },
    });
  });

  it("an ApplyPatch request", () => {
    const state = createAcpMapperState("t-perm-applypatch");

    const event = mapAcpPermissionRequest(
      {
        sessionId: "s1",
        toolCall: {
          title: "ApplyPatch",
          kind: "other",
          rawInput: {
            patch: "*** Begin Patch\n*** Update File: src/foo.ts\n@@\n-old\n+new\n*** End Patch",
          },
        },
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "reject", name: "Reject", kind: "reject_once" },
        ],
      } as Parameters<typeof mapAcpPermissionRequest>[0],
      state,
      "acp-perm-applypatch-0",
    );

    expect(event).toEqual({
      type: "request.opened",
      threadId: "t-perm-applypatch",
      requestId: "acp-perm-applypatch-0",
      requestType: "apply_patch_approval",
      payload: {
        summary: "ApplyPatch",
        details: {
          patch: "*** Begin Patch\n*** Update File: src/foo.ts\n@@\n-old\n+new\n*** End Patch",
        },
        options: [
          {
            optionId: "allow",
            label: "Allow",
            description: undefined,
          },
          {
            optionId: "reject",
            label: "Reject",
            description: undefined,
          },
        ],
      },
    });
  });
});

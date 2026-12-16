import { describe, expect, it } from "vitest";
import type { SessionNotification } from "@agentclientprotocol/sdk/unstable";
import { createAcpMapperState, mapAcpSessionUpdate } from "../acp/canonicalMapping";
import { AcpPlanModeToolTracker } from "../acp/sessionPlanMode";
import { transformAntigravitySessionUpdate } from "./acp";
import {
  normalizeAntigravityWindowsPath,
  transformAntigravityToolCall,
} from "./acpToolNormalization";

function toolNotification(update: Record<string, unknown>): SessionNotification {
  return {
    sessionId: "sess-1",
    update: {
      sessionUpdate: "tool_call",
      toolCallId: "call-1",
      status: "completed",
      ...update,
    },
  } as unknown as SessionNotification;
}

describe("normalizeAntigravityWindowsPath", () => {
  it("strips a leading slash only before a Windows drive letter", () => {
    expect(normalizeAntigravityWindowsPath("/E:/work/repo/file.ts")).toBe("E:/work/repo/file.ts");
    expect(normalizeAntigravityWindowsPath("/c:\\Users\\me\\file.ts")).toBe(
      "c:\\Users\\me\\file.ts",
    );
    expect(normalizeAntigravityWindowsPath("/tmp/file.ts")).toBe("/tmp/file.ts");
    expect(normalizeAntigravityWindowsPath("E:/work/repo/file.ts")).toBe("E:/work/repo/file.ts");
  });
});

describe("transformAntigravityToolCall", () => {
  it("normalizes read_file Windows leading-slash paths and PascalCase Path", () => {
    const state = createAcpMapperState("thread-1");
    const events = mapAcpSessionUpdate(
      transformAntigravitySessionUpdate(
        toolNotification({
          name: "read_file",
          kind: "read",
          title: "File /E:/work/repo/src/index.ts",
          locations: [{ path: "/E:/work/repo/src/index.ts" }],
          rawInput: { Path: "E:\\work\\repo\\src\\index.ts" },
          rawOutput: "1: export {};",
        }),
      ),
      state,
    );

    expect(events[0]).toMatchObject({
      type: "item.started",
      itemType: "tool_call",
      payload: {
        kind: "read",
        title: "File E:/work/repo/src/index.ts",
        locations: [{ path: "E:/work/repo/src/index.ts" }],
        args: { Path: "E:\\work\\repo\\src\\index.ts", path: "E:\\work\\repo\\src\\index.ts" },
      },
    });
  });

  it("normalizes edit_file and write_file diff paths, locations, and changeKind", () => {
    const state = createAcpMapperState("thread-1");
    const editEvents = mapAcpSessionUpdate(
      transformAntigravitySessionUpdate(
        toolNotification({
          toolCallId: "edit-1",
          name: "edit_file",
          kind: "edit",
          title: "File /E:/work/repo/src/a.ts",
          locations: [{ path: "/E:/work/repo/src/a.ts" }],
          rawInput: { Path: "/E:/work/repo/src/a.ts", Target: "old", Replacement: "new" },
          content: [
            { type: "diff", path: "/E:/work/repo/src/a.ts", oldText: "old", newText: "new" },
          ],
        }),
      ),
      state,
    );
    expect(editEvents[0]).toMatchObject({
      type: "item.started",
      itemType: "file_change",
      payload: {
        path: "E:/work/repo/src/a.ts",
        changeKind: "edit",
        locations: [{ path: "E:/work/repo/src/a.ts" }],
      },
    });

    const writeEvents = mapAcpSessionUpdate(
      transformAntigravitySessionUpdate(
        toolNotification({
          toolCallId: "write-1",
          name: "write_file",
          kind: "edit",
          title: "File /E:/work/repo/src/b.ts",
          locations: [{ path: "/E:/work/repo/src/b.ts" }],
          rawInput: { Path: "/E:/work/repo/src/b.ts", Content: "export const x = 1;\n" },
          content: [
            {
              type: "diff",
              path: "/E:/work/repo/src/b.ts",
              oldText: "",
              newText: "export const x = 1;\n",
            },
          ],
        }),
      ),
      state,
    );
    expect(writeEvents[0]).toMatchObject({
      type: "item.started",
      itemType: "file_change",
      payload: {
        path: "E:/work/repo/src/b.ts",
        changeKind: "create",
        locations: [{ path: "E:/work/repo/src/b.ts" }],
      },
    });
  });

  it("mirrors run_command CommandLine and attaches rawOutput.exit_code", () => {
    const state = createAcpMapperState("thread-1");
    const events = mapAcpSessionUpdate(
      transformAntigravitySessionUpdate(
        toolNotification({
          name: "run_command",
          kind: "execute",
          title: "git status",
          rawInput: { CommandLine: "git status", WaitMsBeforeAsync: 5000 },
          rawOutput: { output: "clean", exit_code: 2 },
        }),
      ),
      state,
    );

    expect(events[0]).toMatchObject({
      type: "item.started",
      itemType: "command_execution",
      payload: {
        command: "git status",
        exitCode: 2,
      },
    });
  });

  it("promotes search_web to web_search instead of misclassifying Run search_web as a shell command", () => {
    const state = createAcpMapperState("thread-1");
    const events = mapAcpSessionUpdate(
      transformAntigravitySessionUpdate(
        toolNotification({
          name: "search_web",
          kind: "other",
          title: "Run search_web",
          rawInput: { query: "poracode acp" },
        }),
      ),
      state,
    );

    expect(events[0]).toMatchObject({
      type: "item.started",
      itemType: "web_search",
      payload: {
        query: "poracode acp",
      },
    });
  });

  it("maps built-in MCP tool names to canonical mcp__server__tool and prevents shell misclassification", () => {
    const state = createAcpMapperState("thread-1");
    const events = mapAcpSessionUpdate(
      transformAntigravitySessionUpdate(
        toolNotification({
          name: "mcp_poracode_git_status",
          kind: "other",
          title: "Run mcp_poracode_git_status",
          rawInput: { toolSummary: "Git status check" },
        }),
      ),
      state,
    );

    expect(events[0]).toMatchObject({
      type: "item.started",
      itemType: "tool_call",
      payload: {
        name: "mcp__poracode__git_status",
        title: "Git status check",
      },
    });

    const computerUse = transformAntigravityToolCall(
      toolNotification({
        name: "mcp_computer_use_click",
        kind: "other",
        title: "Run mcp_computer_use_click",
      }),
    );
    expect(computerUse.update).toMatchObject({
      title: "mcp__computer_use__click",
      _meta: { poracodeToolName: "mcp__computer_use__click" },
    });
  });

  it("normalizes call_mcp_tool invocations to canonical MCP tool calls with unwrapped arguments", () => {
    const state = createAcpMapperState("thread-mcp-call");
    const started = mapAcpSessionUpdate(
      transformAntigravitySessionUpdate(
        toolNotification({
          toolCallId: "mcp-1",
          name: "call_mcp_tool",
          kind: "execute",
          title: "MCP Tool poracode_discover",
          status: "in_progress",
          rawInput: {
            Arguments: { domain: "reviews" },
            ServerName: "poracode",
            ToolName: "poracode_discover",
          },
        }),
      ),
      state,
    );
    expect(started[0]).toMatchObject({
      type: "item.started",
      itemType: "tool_call",
      payload: {
        name: "mcp__poracode__poracode_discover",
        kind: "other",
        title: "MCP Tool poracode_discover",
        args: { domain: "reviews" },
      },
    });

    const completed = mapAcpSessionUpdate(
      transformAntigravitySessionUpdate(
        toolNotification({
          sessionUpdate: "tool_call_update",
          toolCallId: "mcp-1",
          kind: "execute",
          title: "MCP Tool poracode_discover",
          status: "completed",
          rawOutput: '{"count":18}',
        }),
      ),
      state,
    );
    expect(completed).toContainEqual(
      expect.objectContaining({
        type: "item.completed",
        payload: expect.objectContaining({
          status: "success",
          result: '{"count":18}',
        }),
      }),
    );
  });

  it("keeps MCP rows as tool_call for execute kinds, edit-like summaries, and title-only updates", () => {
    const state = createAcpMapperState("thread-mcp-cases");
    const builtIn = mapAcpSessionUpdate(
      transformAntigravitySessionUpdate(
        toolNotification({
          toolCallId: "mcp-built-in",
          name: "mcp_poracode_git_status",
          kind: "execute",
          title: "Run mcp_poracode_git_status",
          rawInput: { toolSummary: "Create status report" },
        }),
      ),
      state,
    );
    expect(builtIn[0]).toMatchObject({
      type: "item.started",
      itemType: "tool_call",
      payload: {
        name: "mcp__poracode__git_status",
        kind: "other",
      },
    });

    const summary = mapAcpSessionUpdate(
      transformAntigravitySessionUpdate(
        toolNotification({
          toolCallId: "mcp-summary",
          name: "call_mcp_tool",
          kind: "execute",
          title: "MCP Tool create-issue",
          status: "in_progress",
          rawInput: {
            Arguments: { title: "Bug" },
            ServerName: "github",
            ToolName: "create-issue",
            toolSummary: "Create incident report",
          },
        }),
      ),
      state,
    );
    expect(summary[0]).toMatchObject({
      type: "item.started",
      itemType: "tool_call",
      payload: {
        name: "mcp__github__create-issue",
        kind: "other",
        title: "Create incident report",
        args: { title: "Bug" },
      },
    });

    const updated = mapAcpSessionUpdate(
      transformAntigravitySessionUpdate(
        toolNotification({
          sessionUpdate: "tool_call_update",
          toolCallId: "mcp-summary",
          kind: "execute",
          title: "MCP Tool create-issue",
          status: "completed",
          rawOutput: { output: "created", exit_code: 2 },
        }),
      ),
      state,
    );
    expect(updated).toContainEqual(
      expect.objectContaining({
        type: "item.completed",
        payload: expect.objectContaining({
          status: "success",
          kind: "other",
          result: { output: "created", exit_code: 2 },
        }),
      }),
    );
    const completedPayload = updated.find((event) => event.type === "item.completed")?.payload;
    expect(completedPayload).toBeDefined();
    expect(completedPayload).not.toHaveProperty("exitCode");
  });

  it("does not treat arbitrary tools with serverName/toolName arguments as MCP wrappers", () => {
    const state = createAcpMapperState("thread-non-mcp");
    const events = mapAcpSessionUpdate(
      transformAntigravitySessionUpdate(
        toolNotification({
          toolCallId: "custom-1",
          name: "custom_lookup",
          kind: "other",
          title: "Custom lookup",
          rawInput: { serverName: "github", toolName: "list_issues", query: "x" },
        }),
      ),
      state,
    );
    expect(events[0]).toMatchObject({
      type: "item.started",
      itemType: "tool_call",
      payload: {
        name: "Custom lookup",
        args: { serverName: "github", toolName: "list_issues", query: "x" },
      },
    });
  });

  it("strips the Run prefix from generic other tools so they stay tool_call items", () => {
    const state = createAcpMapperState("thread-1");
    for (const tool of ["manage_task", "schedule", "run_workflow", "swarm", "send_message"]) {
      const events = mapAcpSessionUpdate(
        transformAntigravitySessionUpdate(
          toolNotification({
            toolCallId: `call-${tool}`,
            name: tool,
            kind: "other",
            title: `Run ${tool}`,
          }),
        ),
        state,
      );
      expect(events[0]).toMatchObject({
        type: "item.started",
        itemType: "tool_call",
        payload: {
          name: tool,
          title: tool,
        },
      });
    }
  });

  it("mirrors write_file Content, edit_file Target/Replacement and Edits, and search Query", () => {
    const write = transformAntigravityToolCall(
      toolNotification({
        name: "write_file",
        kind: "edit",
        rawInput: { Path: "/E:/repo/new.ts", Content: "export const a = 1;\n" },
      }),
    );
    expect(write.update).toMatchObject({
      rawInput: {
        path: "E:/repo/new.ts",
        content: "export const a = 1;\n",
      },
    });

    const editSingle = transformAntigravityToolCall(
      toolNotification({
        name: "edit_file",
        kind: "edit",
        rawInput: { Path: "/E:/repo/a.ts", Target: "old", Replacement: "new" },
      }),
    );
    expect(editSingle.update).toMatchObject({
      rawInput: {
        path: "E:/repo/a.ts",
        oldString: "old",
        newString: "new",
      },
    });

    const editBatch = transformAntigravityToolCall(
      toolNotification({
        name: "edit_file",
        kind: "edit",
        rawInput: {
          Path: "/E:/repo/b.ts",
          Edits: [{ Target: "a", Replacement: "b" }],
        },
      }),
    );
    expect(editBatch.update).toMatchObject({
      rawInput: {
        path: "E:/repo/b.ts",
        edits: [{ oldText: "a", newText: "b" }],
      },
    });
  });

  it("normalizes incremental run_command updates that omit name/kind and renders clean output text", () => {
    const state = createAcpMapperState("thread-cmd");
    mapAcpSessionUpdate(
      transformAntigravitySessionUpdate(
        toolNotification({
          toolCallId: "cmd-1",
          name: "run_command",
          kind: "execute",
          title: "Run git status",
          status: "in_progress",
          rawInput: { CommandLine: "git status" },
        }),
      ),
      state,
    );

    const completed = mapAcpSessionUpdate(
      transformAntigravitySessionUpdate(
        toolNotification({
          sessionUpdate: "tool_call_update",
          toolCallId: "cmd-1",
          status: "completed",
          rawOutput: { output: "nothing to commit", exit_code: 2 },
        }),
      ),
      state,
    );

    expect(completed[0]).toMatchObject({
      type: "item.completed",
      payload: {
        exitCode: 2,
        result: "nothing to commit",
      },
    });

    const structured = transformAntigravityToolCall(
      toolNotification({
        sessionUpdate: "tool_call_update",
        toolCallId: "cmd-2",
        status: "completed",
        rawOutput: { output: "out", stderr: "warn", exit_code: 1 },
      }),
    );
    expect(structured.update).toMatchObject({
      rawOutput: { output: "out", stderr: "warn", exit_code: 1, text: "out" },
      _meta: { poracodeCommandStatus: { exitCode: 1 } },
    });
  });

  it("preserves opening search_web query when follow-up updates emit Run search_web", () => {
    const state = createAcpMapperState("thread-search");
    const started = mapAcpSessionUpdate(
      transformAntigravitySessionUpdate(
        toolNotification({
          toolCallId: "search-1",
          name: "search_web",
          kind: "other",
          title: "Run search_web",
          status: "in_progress",
          rawInput: { Query: "windows acp quota" },
        }),
      ),
      state,
    );
    expect(started[0]).toMatchObject({
      type: "item.started",
      itemType: "web_search",
      payload: { query: "windows acp quota" },
    });

    const inProgress = transformAntigravityToolCall(
      toolNotification({
        sessionUpdate: "tool_call_update",
        toolCallId: "search-1",
        name: "search_web",
        kind: "other",
        title: "Run search_web",
        status: "in_progress",
        rawInput: {},
      }),
    );
    expect("title" in inProgress.update).toBe(false);
    mapAcpSessionUpdate(inProgress, state);
    expect(state.toolCallItems.get("search-1")?.payload.query).toBe("windows acp quota");

    const completed = mapAcpSessionUpdate(
      transformAntigravitySessionUpdate(
        toolNotification({
          sessionUpdate: "tool_call_update",
          toolCallId: "search-1",
          name: "search_web",
          kind: "other",
          title: "Run search_web",
          status: "completed",
          rawInput: {},
        }),
      ),
      state,
    );
    const completedEvent = completed[0];
    expect(completedEvent).toMatchObject({
      type: "item.completed",
      payload: { kind: "search", status: "success" },
    });
    const completedPayload =
      completedEvent && "payload" in completedEvent ? completedEvent.payload : undefined;
    expect(completedPayload).not.toHaveProperty("query");
  });

  it("remaps Orchestrator exit_plan_mode to plan_handoff without triggering PlanProposal or plan-mode exit", () => {
    const state = createAcpMapperState("thread-exit-plan");
    const tracker = new AcpPlanModeToolTracker();
    const frames = [
      toolNotification({
        toolCallId: "exit-plan-1",
        name: "exit_plan_mode",
        kind: "other",
        title: "Run exit_plan_mode",
        status: "in_progress",
        rawInput: { plan: "# Plan\n1. Step" },
      }),
      toolNotification({
        sessionUpdate: "tool_call_update",
        toolCallId: "exit-plan-1",
        title: "Run exit_plan_mode",
        status: "in_progress",
        rawInput: { plan: "# Plan\n1. Step" },
      }),
      toolNotification({
        sessionUpdate: "tool_call_update",
        toolCallId: "exit-plan-1",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: "Plan mode is off." } }],
      }),
    ];

    const transformed = frames.map((frame) => transformAntigravitySessionUpdate(frame));
    for (const frame of transformed) {
      expect(tracker.observe(frame.update)).toBeUndefined();
    }

    const started = mapAcpSessionUpdate(transformed[0]!, state);
    expect(started[0]).toMatchObject({
      type: "item.started",
      itemType: "tool_call",
      payload: {
        name: "plan_handoff",
        title: "Plan handoff",
        kind: "other",
        args: { plan: "# Plan\n1. Step" },
      },
    });

    const updated = mapAcpSessionUpdate(transformed[1]!, state);
    expect(updated[0]).toMatchObject({
      type: "item.updated",
      payload: {
        name: "plan_handoff",
        title: "Plan handoff",
        args: { plan: "# Plan\n1. Step" },
      },
    });
    const completed = mapAcpSessionUpdate(transformed[2]!, state);
    expect(completed[0]).toMatchObject({
      type: "item.completed",
      payload: {
        result: "Plan mode is off.",
        status: "success",
      },
    });
    expect(
      completed[0] && "payload" in completed[0] ? completed[0].payload : undefined,
    ).not.toHaveProperty("name", "exit_plan_mode");
  });

  it("remaps Orchestrator enter_plan_mode to plan_review across name, title, and kind variants", () => {
    const state = createAcpMapperState("thread-enter-plan");
    const tracker = new AcpPlanModeToolTracker();
    const frames = [
      toolNotification({
        toolCallId: "enter-plan-1",
        name: "enter_plan_mode",
        kind: "other",
        title: "Run enter_plan_mode",
        status: "in_progress",
        rawInput: { reason: "Plan review status" },
      }),
      toolNotification({
        sessionUpdate: "tool_call_update",
        toolCallId: "enter-plan-1",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: "Plan mode is on." } }],
      }),
    ];

    const transformed = frames.map((frame) => transformAntigravitySessionUpdate(frame));
    for (const frame of transformed) {
      expect(tracker.observe(frame.update)).toBeUndefined();
    }

    const started = mapAcpSessionUpdate(transformed[0]!, state);
    expect(started[0]).toMatchObject({
      type: "item.started",
      itemType: "tool_call",
      payload: {
        name: "plan_review",
        title: "Plan review",
        kind: "other",
        args: { reason: "Plan review status" },
      },
    });

    const completed = mapAcpSessionUpdate(transformed[1]!, state);
    expect(completed[0]).toMatchObject({
      type: "item.completed",
      payload: {
        result: "Plan mode is on.",
        status: "success",
      },
    });
    expect(
      completed[0] && "payload" in completed[0] ? completed[0].payload : undefined,
    ).not.toHaveProperty("name", "enter_plan_mode");

    const titleVariant = transformAntigravitySessionUpdate(
      toolNotification({
        toolCallId: "enter-plan-2",
        kind: "other",
        title: "Running enter_plan_mode",
        status: "completed",
      }),
    );
    expect(tracker.observe(titleVariant.update)).toBeUndefined();
    expect(titleVariant.update).toMatchObject({
      title: "Plan review",
      kind: "other",
      _meta: { poracodeToolName: "plan_review" },
    });

    const kindVariant = transformAntigravitySessionUpdate(
      toolNotification({
        toolCallId: "enter-plan-3",
        kind: "enter_plan_mode",
        title: "Enter plan mode",
        status: "completed",
      }),
    );
    expect(tracker.observe(kindVariant.update)).toBeUndefined();
    expect(kindVariant.update).toMatchObject({
      title: "Plan review",
      kind: "other",
      _meta: { poracodeToolName: "plan_review" },
    });

    const omittedKindState = createAcpMapperState("thread-phase-omitted-kind");
    const omittedKindStarted = mapAcpSessionUpdate(
      transformAntigravitySessionUpdate(
        toolNotification({
          toolCallId: "exit-plan-omitted-kind",
          name: "exit_plan_mode",
          title: "Run exit_plan_mode",
          status: "in_progress",
        }),
      ),
      omittedKindState,
    );
    expect(omittedKindStarted[0]).toMatchObject({
      type: "item.started",
      itemType: "tool_call",
      payload: {
        name: "plan_handoff",
        title: "Plan handoff",
        kind: "other",
      },
    });

    const nonOtherKindVariant = transformAntigravitySessionUpdate(
      toolNotification({
        toolCallId: "enter-plan-switch-mode",
        name: "enter_plan_mode",
        kind: "switch_mode",
        title: "Run enter_plan_mode",
        status: "completed",
      }),
    );
    expect(nonOtherKindVariant.update).toMatchObject({
      name: "plan_review",
      title: "Plan review",
      kind: "other",
      _meta: { poracodeToolName: "plan_review" },
    });

    const pendingQuestionVariant = transformAntigravitySessionUpdate(
      toolNotification({
        toolCallId: "exit-plan-pending-q",
        title: "Run exit_plan_mode?",
        kind: "other",
        status: "pending",
      }),
    );
    expect(pendingQuestionVariant.update).toMatchObject({
      title: "Plan handoff",
      kind: "other",
      _meta: { poracodeToolName: "plan_handoff" },
    });

    const pascalExit = transformAntigravitySessionUpdate(
      toolNotification({
        toolCallId: "exit-plan-pascal",
        name: "ExitPlanMode",
        kind: "other",
        status: "completed",
      }),
    );
    expect(pascalExit.update).toMatchObject({
      name: "plan_handoff",
      title: "Plan handoff",
      kind: "other",
    });

    const pascalEnter = transformAntigravitySessionUpdate(
      toolNotification({
        toolCallId: "enter-plan-pascal",
        name: "EnterPlanMode",
        kind: "other",
        status: "completed",
      }),
    );
    expect(pascalEnter.update).toMatchObject({
      name: "plan_review",
      title: "Plan review",
      kind: "other",
    });

    const titleOnlyPhaseUpdate = transformAntigravitySessionUpdate(
      toolNotification({
        sessionUpdate: "tool_call_update",
        toolCallId: "exit-plan-title-only-update",
        title: "Run exit_plan_mode",
        rawOutput: { output: "Plan ok", exit_code: 0 },
      }),
    );
    expect(titleOnlyPhaseUpdate.update).toMatchObject({
      title: "Plan handoff",
      kind: "other",
      rawOutput: { output: "Plan ok", exit_code: 0 },
      _meta: { poracodeToolName: "plan_handoff" },
    });
  });
});

describe("MCP wrapper edge cases", () => {
  it("keeps a title-only MCP opening as tool_call and adopts the canonical name on update", () => {
    const state = createAcpMapperState("thread-mcp-title-only");
    const start = mapAcpSessionUpdate(
      transformAntigravitySessionUpdate(
        toolNotification({
          toolCallId: "mcp-title-only",
          title: "MCP Tool create-issue",
          kind: "execute",
          status: "in_progress",
          rawInput: {},
        }),
      ),
      state,
    );
    expect(start[0]).toMatchObject({
      type: "item.started",
      itemType: "tool_call",
      payload: { kind: "other", name: "mcp__mcp__create_issue" },
    });

    const updated = mapAcpSessionUpdate(
      transformAntigravitySessionUpdate(
        toolNotification({
          sessionUpdate: "tool_call_update",
          toolCallId: "mcp-title-only",
          title: "MCP Tool create-issue",
          kind: "execute",
          status: "completed",
          rawInput: {
            Arguments: { title: "Bug" },
            ServerName: "github",
            ToolName: "create-issue",
          },
          rawOutput: "created",
        }),
      ),
      state,
    );
    expect(updated).toContainEqual(
      expect.objectContaining({
        type: "item.completed",
        payload: expect.objectContaining({
          name: "mcp__github__create-issue",
          kind: "other",
          args: { title: "Bug" },
          result: "created",
        }),
      }),
    );
  });

  it("preserves unwrapped MCP arguments when a partial wrapper update omits Arguments", () => {
    const state = createAcpMapperState("thread-mcp-partial-update");
    mapAcpSessionUpdate(
      transformAntigravitySessionUpdate(
        toolNotification({
          toolCallId: "mcp-partial",
          name: "call_mcp_tool",
          kind: "execute",
          title: "MCP Tool create-issue",
          status: "in_progress",
          rawInput: {
            Arguments: { title: "Bug" },
            ServerName: "github",
            ToolName: "create-issue",
          },
        }),
      ),
      state,
    );
    const updated = mapAcpSessionUpdate(
      transformAntigravitySessionUpdate(
        toolNotification({
          sessionUpdate: "tool_call_update",
          toolCallId: "mcp-partial",
          kind: "execute",
          title: "MCP Tool create-issue",
          status: "in_progress",
          rawInput: {
            ServerName: "github",
            ToolName: "create-issue",
            toolSummary: "Create incident report",
          },
        }),
      ),
      state,
    );
    expect(updated).toContainEqual(
      expect.objectContaining({
        type: "item.updated",
        payload: expect.objectContaining({ title: "Create incident report" }),
      }),
    );
    expect(state.toolCallItems.get("mcp-partial")?.payload.args).toEqual({ title: "Bug" });
  });
});

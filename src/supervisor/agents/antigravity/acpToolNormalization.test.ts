import { describe, expect, it } from "vitest";
import type { SessionNotification } from "@agentclientprotocol/sdk/unstable";
import { createAcpMapperState, mapAcpSessionUpdate } from "../acp/canonicalMapping";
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
});

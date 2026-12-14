import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import type { ProviderTransportProcess } from "@/shared/native/providerTransportClient";
import { DiagnosticError } from "@/shared/diagnostics/sentryPolicy";
import { classifySupervisorIpcFailure } from "@/supervisor/diagnostics/sentry";
import { createCodexAdapter, deriveCodexStructuredState, parseCodexSocketMessage } from "./index";
import {
  codexDefaultCapabilities,
  parseCodexLoginStatusOutput,
  probeResultToCapabilityPartial,
} from "./detection";
import { CodexStructuredSession } from "./acp";
import { CodexLiveVoice } from "./liveVoice";
import {
  CodexRpcResponseError,
  type CodexAppServerRpc,
  type CodexAppServerRpcListener,
} from "./appServerRpc";
import {
  createCodexMapperState,
  CodexUsageScopeTracker,
  mapCodexNotification,
} from "./canonicalMapping";
import type { CodexThreadStatus } from "./acpProtocol";
import type { OscNotification, OscTitle } from "@/shared/osc";
import type { RuntimeEvent, ToolCallPayload } from "@/shared/contracts";

import { codexIntentFor } from "./plugin/intentMap";
import { resolveUpdateCommand } from "../updateAgent";
import {
  mapCodexModels,
  mapCodexDisabledSkillNames,
  mapCodexRequirements,
  mapCodexSkillsToSlashCommands,
  mapCodexSlashCommands,
} from "./probe";
import { buildCodexTurnInput } from "./acpTurn";
import { CodexStdioTransport } from "./stdioTransport";
import { CodexSubAgentRouter } from "./subAgentRouting";
import {
  clearExecutablePathCache,
  primeWslLaunchEnvironment,
  type StructuredSessionUpdate,
} from "../base";

/** These focused fixtures bypass the private constructor; install owned helpers centrally. */
function createSessionShell(): Record<string, unknown> {
  const session = Object.create(CodexStructuredSession.prototype) as Record<string, unknown>;
  const request: CodexAppServerRpc["request"] = (method, params, timeoutMs) =>
    (session["rpc"] as CodexAppServerRpc).request(method, params, timeoutMs);
  session["liveVoice"] = new CodexLiveVoice(
    { request },
    "local-thread",
    () => {},
    () => {},
  );
  return session;
}

describe("createCodexAdapter skill roots", () => {
  it("declares Codex's native shared .agents root", () => {
    const support = createCodexAdapter().skillSupport;

    expect(support?.roots.map((root) => root.id)).toEqual(["codex", "agents"]);
    expect(support?.projectionRoots).toBeUndefined();
  });
});

describe("createCodexAdapter updates", () => {
  const adapter = createCodexAdapter();
  const status = {
    kind: "codex",
    label: "Codex",
    installed: true,
    authState: "unknown" as const,
    capabilities: codexDefaultCapabilities,
    executablePath: "E:\\dev\\pnpm\\bin\\codex.cmd",
  };

  it("updates the detected Windows pnpm installation directly", () => {
    expect(resolveUpdateCommand(adapter, status, { envKind: "windows" })).toEqual({
      binary: "pnpm",
      args: ["add", "-g", "@openai/codex@latest"],
      strategy: "pnpm-global",
    });
  });

  it("retains the self-updater for a native Windows executable", () => {
    expect(
      resolveUpdateCommand(
        adapter,
        { ...status, executablePath: "C:\\Users\\me\\.local\\bin\\codex.exe" },
        { envKind: "windows" },
      ),
    ).toEqual({
      binary: "codex",
      args: ["update"],
      strategy: "built-in",
    });
  });

  it("verifies the launcher still starts after an update", () => {
    // The npm launcher resolves its native binary from an optional platform
    // package that an update can silently drop, leaving `codex` unable to run.
    expect(adapter.postUpdateHealthArgs).toEqual(["--version"]);
  });

  it.each(["posix", "wsl"] as const)("keeps the built-in updater on %s", (envKind) => {
    expect(resolveUpdateCommand(adapter, status, { envKind })).toEqual({
      binary: "codex",
      args: ["update"],
      strategy: "built-in",
    });
  });
});

describe("deriveCodexStructuredState", () => {
  it("maps not loaded state to inactive", () => {
    expect(deriveCodexStructuredState({ type: "notLoaded" })).toEqual({
      status: "inactive",
      attention: "none",
    });
  });

  it("prioritizes approval when user input and approval are both pending", () => {
    expect(
      deriveCodexStructuredState({
        type: "active",
        activeFlags: ["waitingOnUserInput", "waitingOnApproval"],
      }),
    ).toEqual({
      status: "needs_approval",
      attention: "needs_approval",
    });
  });

  it("maps active approval state to needs_approval", () => {
    expect(
      deriveCodexStructuredState({
        type: "active",
        activeFlags: ["waitingOnApproval"],
      }),
    ).toEqual({
      status: "needs_approval",
      attention: "needs_approval",
    });
  });

  it("maps active user input state to needs_reply", () => {
    expect(
      deriveCodexStructuredState({
        type: "active",
        activeFlags: ["waitingOnUserInput"],
      }),
    ).toEqual({
      status: "needs_reply",
      attention: "needs_reply",
    });
  });

  it("maps active work with no flags to working", () => {
    expect(
      deriveCodexStructuredState({
        type: "active",
        activeFlags: [],
      }),
    ).toEqual({
      status: "working",
      attention: "working",
    });
  });

  it("ignores unknown active flags from newer app-server versions", () => {
    const status = {
      type: "active",
      activeFlags: ["newerUnknownFlag"],
    } as unknown as CodexThreadStatus;

    expect(deriveCodexStructuredState(status)).toEqual({
      status: "working",
      attention: "working",
    });
  });

  it("maps idle state to idle", () => {
    expect(deriveCodexStructuredState({ type: "idle" })).toEqual({
      status: "idle",
      attention: "none",
    });
  });

  it("maps system errors to error", () => {
    expect(deriveCodexStructuredState({ type: "systemError" })).toEqual({
      status: "error",
      attention: "error",
    });
  });

  it("treats method messages with ids as server requests, not client responses", () => {
    expect(
      parseCodexSocketMessage(
        {
          jsonrpc: "2.0",
          id: "req-1",
          method: "item/tool/requestUserInput",
          params: {
            threadId: "provider-thread",
            turnId: "turn-1",
            itemId: "item-1",
            questions: [],
            autoResolutionMs: null,
          },
        },
        "request",
      ),
    ).toEqual({
      kind: "request",
      id: "req-1",
      method: "item/tool/requestUserInput",
      params: {
        threadId: "provider-thread",
        turnId: "turn-1",
        itemId: "item-1",
        questions: [],
        autoResolutionMs: null,
      },
    });
  });

  it("preserves numeric server request ids", () => {
    expect(
      parseCodexSocketMessage(
        {
          jsonrpc: "2.0",
          id: 0,
          method: "item/commandExecution/requestApproval",
          params: {
            command: "pnpm test",
          },
        },
        "request",
      ),
    ).toEqual({
      kind: "request",
      id: 0,
      method: "item/commandExecution/requestApproval",
      params: {
        command: "pnpm test",
      },
    });
  });

  it("uses the Rust classification for versionless envelopes while preserving raw fields", () => {
    const raw = { id: 0, method: "item/commandExecution/requestApproval", vendorField: { x: 1 } };
    expect(parseCodexSocketMessage(raw, "request")).toEqual({
      kind: "request",
      id: 0,
      method: "item/commandExecution/requestApproval",
    });
    expect(
      parseCodexSocketMessage({ id: "opaque", result: null, vendorField: true }, "response"),
    ).toEqual({ kind: "response", id: "opaque", result: null });
    expect(
      parseCodexSocketMessage({ method: "thread/started", params: {} }, "notification"),
    ).toEqual({ kind: "notification", method: "thread/started", params: {} });
  });

  it("treats id-only messages as JSON-RPC responses", () => {
    expect(
      parseCodexSocketMessage(
        {
          jsonrpc: "2.0",
          id: "poracode-1",
          result: {
            ok: true,
          },
        },
        "response",
      ),
    ).toEqual({
      kind: "response",
      id: "poracode-1",
      result: {
        ok: true,
      },
    });
  });
});

function createTransportHarness() {
  const child = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    requestMessages: PassThrough;
    messages: PassThrough;
    stderr: PassThrough;
  };
  child.stdin = new PassThrough();
  child.requestMessages = new PassThrough({ objectMode: true });
  child.messages = new PassThrough({ objectMode: true });
  child.stderr = new PassThrough();

  const writes: unknown[] = [];
  child.requestMessages.on("data", (message) => writes.push(message));

  const messages: unknown[] = [];
  const errors: Error[] = [];
  let closed = false;
  const classifications: Array<string | undefined> = [];
  const transport = new CodexStdioTransport(child as unknown as ProviderTransportProcess);
  transport.setListener({
    onMessage: (message, classification) => {
      messages.push(message);
      classifications.push(classification);
    },
    onClose: () => {
      closed = true;
    },
    onError: (error) => errors.push(error),
  });

  return {
    child,
    transport,
    messages,
    classifications,
    errors,
    writes,
    get closed() {
      return closed;
    },
  };
}

describe("CodexStdioTransport", () => {
  it("passes Rust-classified versionless envelopes without reparsing JSON-RPC in Node", () => {
    const { child, messages, classifications } = createTransportHarness();
    const response = { id: "1", result: { ok: true }, vendorField: 3 };
    const notification = { method: "turn/started", params: { threadId: "thread-1" } };

    child.messages.write({ classification: "response", raw: response });
    child.messages.write({ classification: "notification", raw: notification });

    expect(messages).toEqual([response, notification]);
    expect(classifications).toEqual(["response", "notification"]);
  });

  it("keeps stderr out of protocol parsing and records it for diagnostics", () => {
    const { child, messages, transport } = createTransportHarness();

    child.stderr.write("warning from app-server\n");
    child.messages.write({ classification: "response", raw: { id: "1", result: null } });

    expect(messages).toEqual([{ id: "1", result: null }]);
    expect(transport.formatOutput()).toContain("warning from app-server");
  });

  it("passes outgoing JSON-RPC objects to Rust for validation and serialization", async () => {
    const { transport, writes } = createTransportHarness();

    transport.write({ jsonrpc: "2.0", method: "initialized" });
    await new Promise((resolve) => setImmediate(resolve));

    expect(writes).toEqual([{ jsonrpc: "2.0", method: "initialized" }]);
  });
});

describe("CodexSubAgentRouter", () => {
  it("completes a child thought before its parent overlay while preserving a live child command", () => {
    const router = createRouterWithChild();
    const notify = (method: string, params: Record<string, unknown>) =>
      router.routeChildNotification(
        method,
        { threadId: "child-thread", ...params },
        "provider-thread",
      );
    const startedThought = notify("item/started", {
      item: { id: "child-thought", type: "reasoning" },
    })?.find((event) => event.type === "item.started");
    const startedCommand = notify("item/started", {
      item: { id: "child-command", type: "commandExecution", command: "long-running-command" },
    })?.find((event) => event.type === "item.started");
    expect(startedThought).toMatchObject({ itemType: "reasoning", parentItemId: "parent-item" });
    expect(startedCommand).toMatchObject({
      itemType: "command_execution",
      parentItemId: "parent-item",
    });

    const completed = notify("turn/completed", {
      turn: { id: "child-turn", status: "completed" },
    });
    expect(completed).toEqual([
      { type: "item.completed", threadId: "local-thread", itemId: startedThought?.itemId },
      {
        type: "item.completed",
        threadId: "local-thread",
        itemId: "parent-item",
        payload: { status: "success" },
      },
    ]);
    expect(
      notify("item/commandExecution/outputDelta", {
        itemId: "child-command",
        delta: "late child output",
      }),
    ).toEqual([
      {
        type: "content.delta",
        threadId: "local-thread",
        itemId: startedCommand?.itemId,
        stream: "command_output",
        delta: "late child output",
      },
    ]);
    expect(
      notify("item/completed", {
        item: { id: "child-command", type: "commandExecution", status: "completed", exitCode: 0 },
      }),
    ).toEqual([
      {
        type: "item.completed",
        threadId: "local-thread",
        itemId: startedCommand?.itemId,
        payload: { status: "success", exitCode: 0 },
      },
    ]);
  });

  it("creates the subagent parent from app-server activity and flushes buffered child output", () => {
    const router = new CodexSubAgentRouter("local-thread");
    router.setDefaultModelSettings("gpt-5.6-sol", "medium");

    expect(
      router.routeChildNotification(
        "thread/started",
        {
          thread: {
            id: "child-thread",
            parentThreadId: "provider-thread",
            status: { type: "active", activeFlags: [] },
          },
        },
        "provider-thread",
      ),
    ).toEqual([]);
    expect(
      router.routeChildNotification(
        "item/started",
        {
          threadId: "child-thread",
          item: { id: "child-message", type: "agentMessage", text: "Found a race." },
        },
        "provider-thread",
      ),
    ).toEqual([]);

    const events = router.observeMainNotification(
      "item/completed",
      {
        threadId: "provider-thread",
        item: {
          id: "spawn-call",
          type: "subAgentActivity",
          kind: "started",
          agentThreadId: "child-thread",
          agentPath: "/root/game_logic",
        },
      },
      [
        {
          type: "item.started",
          threadId: "local-thread",
          itemId: "generic-activity",
          itemType: "tool_call",
          payload: { name: "subAgentActivity", status: "running" },
        },
        {
          type: "item.completed",
          threadId: "local-thread",
          itemId: "generic-activity",
          payload: { status: "success" },
        },
      ],
    );
    const parent = events.find(
      (event): event is Extract<RuntimeEvent, { type: "item.started" }> =>
        event.type === "item.started" &&
        event.itemType === "tool_call" &&
        (event.payload as ToolCallPayload | undefined)?.isSubAgent === true,
    );

    expect(parent?.payload).toMatchObject({
      name: "spawnAgent",
      status: "running",
      isSubAgent: true,
      args: {
        description: "game logic",
        agentPath: "/root/game_logic",
        receiverThreadIds: ["child-thread"],
      },
      progress: {
        description: "game logic",
        model: "gpt-5.6-sol",
        effort: "medium",
        stepCount: 0,
      },
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "item.updated",
        itemId: parent?.itemId,
        payload: expect.objectContaining({
          progress: expect.objectContaining({ stepCount: 1 }),
        }),
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "item.started",
        itemType: "assistant_message",
        parentItemId: parent?.itemId,
      }),
    );
    expect(events).not.toContainEqual(expect.objectContaining({ itemId: "generic-activity" }));

    const completionEvents = router.routeChildNotification(
      "turn/completed",
      { threadId: "child-thread", turn: { id: "child-turn", status: "completed" } },
      "provider-thread",
    );
    expect(
      completionEvents?.some(
        (event) => event.type === "item.completed" && event.itemId !== parent?.itemId,
      ),
    ).toBe(true);
    expect(completionEvents).toContainEqual({
      type: "item.completed",
      threadId: "local-thread",
      itemId: parent?.itemId,
      payload: { status: "success", result: "Found a race." },
    });
  });

  it("suppresses wait coordination items instead of presenting them as subagents", () => {
    const router = new CodexSubAgentRouter("local-thread");
    const waitItem = {
      id: "wait-call",
      type: "collabAgentToolCall",
      tool: "wait",
      status: "completed",
      senderThreadId: "provider-thread",
      receiverThreadIds: [],
      agentsStates: {},
    };

    expect(
      router.observeMainNotification(
        "item/completed",
        { threadId: "provider-thread", item: waitItem },
        [
          {
            type: "item.started",
            threadId: "local-thread",
            itemId: "wait-item",
            itemType: "tool_call",
            payload: { name: "wait", status: "running" },
          },
          {
            type: "item.completed",
            threadId: "local-thread",
            itemId: "wait-item",
            payload: { status: "success" },
          },
        ],
      ),
    ).toEqual([]);
  });

  it("suppresses provisional spawn items that never create a child thread", () => {
    const router = new CodexSubAgentRouter("local-thread");

    expect(
      router.observeMainNotification(
        "item/started",
        {
          threadId: "provider-thread",
          item: {
            id: "failed-spawn",
            type: "collabAgentToolCall",
            tool: "spawnAgent",
            status: "inProgress",
            senderThreadId: "provider-thread",
            receiverThreadIds: [],
            agentsStates: {},
            prompt: "Inspect the renderer",
          },
        },
        [
          {
            type: "item.started",
            threadId: "local-thread",
            itemId: "provisional-parent",
            itemType: "tool_call",
            payload: {
              name: "spawnAgent",
              status: "running",
              isSubAgent: true,
              progress: { stepCount: 0 },
            },
          },
        ],
      ),
    ).toEqual([]);
  });

  it("routes child-thread items under the parent and keeps the composer tile active", () => {
    const router = new CodexSubAgentRouter("local-thread");
    router.setDefaultModelSettings("gpt-5.4", "medium");
    const collabItem = {
      id: "collab-1",
      type: "collabAgentToolCall",
      tool: "spawnAgent",
      status: "inProgress",
      senderThreadId: "provider-thread",
      receiverThreadIds: [],
      prompt: "Inspect the protocol",
      model: null,
      reasoningEffort: null,
      agentsStates: {
        "child-thread": { status: "running", message: null },
      },
    };
    const parentEvents = router.observeMainNotification(
      "item/started",
      { threadId: "provider-thread", item: collabItem },
      [
        {
          type: "item.started",
          threadId: "local-thread",
          itemId: "parent-item",
          itemType: "tool_call",
          payload: {
            name: "spawnAgent",
            status: "running",
            isSubAgent: true,
            progress: {},
          },
        },
      ],
    );

    expect(parentEvents[0]).toMatchObject({
      type: "item.started",
      itemId: "parent-item",
      payload: {
        status: "running",
        isSubAgent: true,
        progress: { model: "gpt-5.4", effort: "medium" },
      },
    });

    expect(
      router.routeChildNotification(
        "thread/started",
        {
          thread: {
            id: "child-thread",
            parentThreadId: "provider-thread",
            status: { type: "active", activeFlags: [] },
          },
        },
        "provider-thread",
      ),
    ).toEqual([]);
    expect(
      router.routeChildNotification(
        "item/started",
        {
          threadId: "child-thread",
          turnId: "child-turn",
          item: { id: "child-message", type: "agentMessage", text: "Child result" },
        },
        "provider-thread",
      ),
    ).toEqual([]);

    const completedCollabItem = {
      ...collabItem,
      status: "completed",
      receiverThreadIds: ["child-thread"],
    };
    const prematureCompletion = router.observeMainNotification(
      "item/completed",
      { threadId: "provider-thread", item: completedCollabItem },
      [
        {
          type: "item.completed",
          threadId: "local-thread",
          itemId: "parent-item",
          payload: { status: "success" },
        },
      ],
    );
    expect(prematureCompletion).toContainEqual(
      expect.objectContaining({
        type: "item.updated",
        itemId: "parent-item",
        payload: expect.objectContaining({ status: "running", isSubAgent: true }),
      }),
    );
    expect(prematureCompletion).toContainEqual(
      expect.objectContaining({
        type: "item.started",
        threadId: "local-thread",
        parentItemId: "parent-item",
        itemType: "user_message",
        payload: { content: [{ kind: "text", text: "Inspect the protocol" }] },
      }),
    );
    expect(prematureCompletion).toContainEqual(
      expect.objectContaining({
        type: "item.started",
        threadId: "local-thread",
        parentItemId: "parent-item",
        itemType: "assistant_message",
      }),
    );
    expect(prematureCompletion).toContainEqual(
      expect.objectContaining({
        type: "item.updated",
        itemId: "parent-item",
        payload: expect.objectContaining({
          progress: expect.objectContaining({ stepCount: 1 }),
        }),
      }),
    );

    expect(
      router.observeMainNotification(
        "item/started",
        {
          threadId: "provider-thread",
          item: {
            id: "activity-1",
            type: "subAgentActivity",
            kind: "interacted",
            agentThreadId: "child-thread",
            agentPath: "/root/audit",
          },
        },
        [
          {
            type: "item.started",
            threadId: "local-thread",
            itemId: "generic-activity",
            itemType: "tool_call",
          },
        ],
      ),
    ).toEqual([
      expect.objectContaining({
        type: "item.updated",
        itemId: "parent-item",
        payload: expect.objectContaining({ status: "running", isSubAgent: true }),
      }),
    ]);

    expect(
      router.routeChildNotification(
        "thread/settings/updated",
        {
          threadId: "child-thread",
          threadSettings: { model: "gpt-5.4", effort: "medium" },
        },
        "provider-thread",
      ),
    ).toEqual([
      expect.objectContaining({
        type: "item.updated",
        itemId: "parent-item",
        payload: expect.objectContaining({
          progress: expect.objectContaining({ model: "gpt-5.4", effort: "medium" }),
        }),
      }),
    ]);

    const completionEvents = router.routeChildNotification(
      "turn/completed",
      { threadId: "child-thread", turn: { id: "child-turn", status: "completed" } },
      "provider-thread",
    );
    expect(
      completionEvents?.some(
        (event) => event.type === "item.completed" && event.itemId !== "parent-item",
      ),
    ).toBe(true);
    expect(completionEvents).toContainEqual({
      type: "item.completed",
      threadId: "local-thread",
      itemId: "parent-item",
      payload: { status: "success", result: "Child result" },
    });

    const lateEvents = router.routeChildNotification(
      "item/started",
      {
        threadId: "child-thread",
        turnId: "late-child-turn",
        item: { id: "late-child-message", type: "agentMessage", text: "Late output" },
      },
      "provider-thread",
    );
    expect(lateEvents).toContainEqual(
      expect.objectContaining({
        type: "item.updated",
        itemId: "parent-item",
        payload: expect.objectContaining({ status: "success", result: "Child result" }),
      }),
    );
    expect(lateEvents).not.toContainEqual(
      expect.objectContaining({
        itemId: "parent-item",
        payload: expect.objectContaining({ status: "running" }),
      }),
    );
  });

  it("suppresses notifications from unrelated app-server threads", () => {
    const router = new CodexSubAgentRouter("local-thread");
    expect(
      router.routeChildNotification(
        "item/started",
        { threadId: "unrelated-thread", item: { id: "wrong", type: "agentMessage" } },
        "provider-thread",
      ),
    ).toEqual([]);
  });

  it("routes turn notifications whose thread id is nested under turn", () => {
    const router = createRouterWithChild();

    expect(
      router.routeChildNotification(
        "turn/started",
        { turn: { id: "child-turn", threadId: "child-thread" } },
        "provider-thread",
      ),
    ).toEqual([
      expect.objectContaining({
        type: "item.updated",
        itemId: "parent-item",
        payload: expect.objectContaining({ status: "running" }),
      }),
    ]);
  });

  it("shows the parent delegation prompt as the first child user message", () => {
    const router = createRouterWithChild();

    expect(
      router.routeChildNotification(
        "item/started",
        {
          threadId: "child-thread",
          item: { id: "child-prompt", type: "userMessage", text: "Inspect the renderer." },
        },
        "provider-thread",
      ),
    ).toEqual([
      expect.objectContaining({
        type: "item.started",
        threadId: "local-thread",
        itemType: "user_message",
        parentItemId: "parent-item",
        payload: { content: [{ kind: "text", text: "Inspect the renderer." }] },
      }),
    ]);
  });

  it("copies streamed child assistant text into the parent result", () => {
    const router = createRouterWithChild();
    router.routeChildNotification(
      "item/started",
      {
        threadId: "child-thread",
        item: { id: "child-message", type: "agentMessage", text: "" },
      },
      "provider-thread",
    );
    router.routeChildNotification(
      "item/agentMessage/delta",
      { threadId: "child-thread", itemId: "child-message", delta: "Final child report" },
      "provider-thread",
    );

    expect(
      router.routeChildNotification(
        "turn/completed",
        { turn: { id: "child-turn", threadId: "child-thread", status: "completed" } },
        "provider-thread",
      ),
    ).toContainEqual({
      type: "item.completed",
      threadId: "local-thread",
      itemId: "parent-item",
      payload: { status: "success", result: "Final child report" },
    });
  });

  it("marks a status-less child turn/aborted notification as an error", () => {
    const router = createRouterWithChild();

    expect(
      router.routeChildNotification(
        "turn/aborted",
        { turn: { id: "child-turn", threadId: "child-thread" } },
        "provider-thread",
      ),
    ).toContainEqual({
      type: "item.completed",
      threadId: "local-thread",
      itemId: "parent-item",
      payload: { status: "error" },
    });
  });

  it("completes the subagent parent when the child thread reports an error", () => {
    const router = createRouterWithChild();

    expect(
      router.routeChildNotification(
        "thread/error",
        { threadId: "child-thread", error: { message: "Child failed" } },
        "provider-thread",
      ),
    ).toEqual([
      {
        type: "item.completed",
        threadId: "local-thread",
        itemId: "parent-item",
        payload: { status: "error", result: "Child failed" },
      },
    ]);
  });

  it("replays child output that completed before the parent spawn item arrived", () => {
    const router = new CodexSubAgentRouter("local-thread");

    expect(
      router.routeChildNotification(
        "thread/started",
        {
          thread: {
            id: "child-thread",
            parentThreadId: "provider-thread",
            status: { type: "active", activeFlags: [] },
          },
        },
        "provider-thread",
      ),
    ).toEqual([]);
    expect(
      router.routeChildNotification(
        "item/started",
        {
          threadId: "child-thread",
          item: { id: "child-message", type: "agentMessage", text: "Finished early" },
        },
        "provider-thread",
      ),
    ).toEqual([]);
    expect(
      router.routeChildNotification(
        "turn/completed",
        { turn: { id: "child-turn", threadId: "child-thread", status: "completed" } },
        "provider-thread",
      ),
    ).toEqual([]);

    const events = router.observeMainNotification(
      "item/completed",
      {
        threadId: "provider-thread",
        item: {
          id: "spawn-call",
          type: "subAgentActivity",
          kind: "started",
          agentThreadId: "child-thread",
          agentPath: "/root/early",
        },
      },
      [
        {
          type: "item.started",
          threadId: "local-thread",
          itemId: "activity-item",
          itemType: "tool_call",
        },
      ],
    );

    expect(events).toContainEqual(
      expect.objectContaining({
        type: "item.started",
        itemType: "assistant_message",
        parentItemId: expect.any(String),
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "item.completed",
        payload: { status: "success", result: "Finished early" },
      }),
    );
  });

  it("routes child tokenUsage as usage.spent in the child scope, dropping context.updated", () => {
    const router = createRouterWithChild();
    router.setDefaultModelSettings("gpt-5.3-codex", "high");
    router.routeChildNotification(
      "thread/settings/updated",
      {
        threadId: "child-thread",
        threadSettings: { model: "gpt-5.4" },
      },
      "provider-thread",
    );

    const events = router.routeChildNotification(
      "thread/tokenUsage/updated",
      {
        threadId: "child-thread",
        tokenUsage: {
          total: {
            inputTokens: 900,
            cachedInputTokens: 0,
            outputTokens: 100,
            reasoningOutputTokens: 0,
            totalTokens: 1_000,
          },
          last: {
            inputTokens: 40,
            cachedInputTokens: 0,
            outputTokens: 10,
            reasoningOutputTokens: 0,
            totalTokens: 50,
          },
          modelContextWindow: 258_400,
        },
      },
      "provider-thread",
    );

    expect(events?.filter((event) => event.type === "usage.spent")).toEqual([
      {
        type: "usage.spent",
        threadId: "local-thread",
        usage: {
          counterKind: "cumulative",
          counter: 1_000,
          model: "gpt-5.4",
          scopeId: "child-thread",
          epoch: 0,
          fresh: true,
          sampleId: "child-thread:0:1000",
          occurredAt: expect.any(Number),
          tokens: { input: 900, output: 100, cacheRead: 0, cacheWrite: 0 },
        },
      },
    ]);
    // Child context.updated stays dropped — the dock keeps the main thread's occupancy.
    expect(events?.some((event) => event.type === "context.updated")).toBe(false);

    router.routeChildNotification(
      "model/rerouted",
      { threadId: "child-thread", fromModel: "gpt-5.4", toModel: "gpt-5.3-codex" },
      "provider-thread",
    );

    const next = router.routeChildNotification(
      "thread/tokenUsage/updated",
      {
        threadId: "child-thread",
        tokenUsage: {
          total: {
            inputTokens: 1_400,
            cachedInputTokens: 0,
            outputTokens: 100,
            reasoningOutputTokens: 0,
            totalTokens: 1_500,
          },
          last: {
            inputTokens: 40,
            cachedInputTokens: 0,
            outputTokens: 10,
            reasoningOutputTokens: 0,
            totalTokens: 50,
          },
          modelContextWindow: 258_400,
        },
      },
      "provider-thread",
    );
    expect(next?.find((event) => event.type === "usage.spent")).toMatchObject({
      usage: { counter: 1_500, scopeId: "child-thread", epoch: 0 },
    });
    expect(next?.find((event) => event.type === "usage.spent")?.usage).not.toHaveProperty("model");
  });
});

function createRouterWithChild(): CodexSubAgentRouter {
  const router = new CodexSubAgentRouter("local-thread");
  router.observeMainNotification(
    "item/started",
    {
      threadId: "provider-thread",
      item: {
        id: "spawn-call",
        type: "collabAgentToolCall",
        tool: "spawnAgent",
        status: "inProgress",
        receiverThreadIds: ["child-thread"],
        agentsStates: { "child-thread": { status: "running" } },
      },
    },
    [
      {
        type: "item.started",
        threadId: "local-thread",
        itemId: "parent-item",
        itemType: "tool_call",
        payload: { name: "spawnAgent", status: "running", isSubAgent: true },
      },
    ],
  );
  return router;
}

describe("CodexStructuredSession", () => {
  type CodexRequestRecord = {
    method: string;
    params: Record<string, unknown> | null;
    timeoutMs?: number;
  };

  function makeStructuredSession(requests: CodexRequestRecord[]): CodexStructuredSession {
    const session = createSessionShell();

    session["threadId"] = "local-thread";
    session["remoteThreadId"] = "provider-thread";
    session["launchOptions"] = {};
    session["bufferedRuntimeEvents"] = [];
    session["isDisposed"] = false;
    session["currentThreadStatus"] = { type: "idle" };
    session["currentConfig"] = { model: "gpt-5.4" };
    session["seenErrorMessages"] = new Set<string>();
    session["activeTurnIds"] = new Set<string>();
    session["interruptedTurnIds"] = new Set<string>();
    session["interruptRequestedTurnIds"] = new Set<string>();
    session["interruptedTurnCleanupRuns"] = new Set<string>();
    session["activeInterruptRequests"] = 0;
    session["resumeActiveStatusSuppressionUntil"] = new Map();
    session["rpc"] = {
      claimThread: () => {},
      ownsThread: (threadId: string) => threadId === "provider-thread",
      request: async (
        method: string,
        params: Record<string, unknown> | null,
        timeoutMs?: number,
      ) => {
        requests.push({
          method,
          params,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        });
        if (method === "turn/start") {
          return { turn: { id: "turn-1", items: [], status: "inProgress" } };
        }
        if (method === "thread/start") {
          return { thread: { id: "provider-thread" } };
        }
        return {};
      },
    };

    return session as unknown as CodexStructuredSession;
  }

  function dispatchNotification(session: CodexStructuredSession, payload: unknown): void {
    const message = parseCodexSocketMessage(payload, "notification");
    if (message.kind !== "notification") {
      throw new Error("Expected a Codex notification payload.");
    }
    (
      session as unknown as {
        handleNotification(method: string, params: Record<string, unknown> | undefined): void;
      }
    ).handleNotification(message.method, message.params);
  }

  it("exposes provider-thread ownership for shared Crossagents routing", () => {
    const structuredSession = makeStructuredSession([]);

    expect(structuredSession.ownsProviderSession("provider-thread")).toBe(true);
    expect(structuredSession.ownsProviderSession("unrelated-thread")).toBe(false);
  });

  it("rejects voice setup while an execution turn is active without changing settings", async () => {
    const requests: CodexRequestRecord[] = [];
    const session = makeStructuredSession(requests);
    (session as unknown as { activeTurnIds: Set<string> }).activeTurnIds.add("active-turn");
    await expect(
      session.connectVoice({
        connectionId: "1d15cb50-19ab-481d-9bea-a40fa1f50e54",
        offerSdp: "offer",
        config: { model: "example" },
      }),
    ).rejects.toThrow("unavailable");
    expect(requests).toEqual([]);
  });

  it("interrupts its provider turn and releases its shared-server lease once", async () => {
    const structuredSession = makeStructuredSession([]);
    const requests: Array<{
      method: string;
      params: Record<string, unknown>;
      timeoutMs?: number;
    }> = [];
    const rpcDispose = vi.fn<(error: Error) => void>();
    const releaseAppServer = vi.fn<() => void>();
    (structuredSession as unknown as Record<string, unknown>)["activeTurnId"] = "turn-1";
    (structuredSession as unknown as Record<string, unknown>)["releaseAppServer"] =
      releaseAppServer;
    (structuredSession as unknown as Record<string, unknown>)["rpc"] = {
      ownsThread: () => true,
      request: (method: string, params: Record<string, unknown>, timeoutMs?: number) => {
        requests.push({ method, params, ...(timeoutMs !== undefined ? { timeoutMs } : {}) });
        return Promise.resolve(
          method === "thread/read" ? { thread: { status: { type: "idle" }, turns: [] } } : {},
        );
      },
      dispose: rpcDispose,
    };

    await structuredSession.dispose();
    await structuredSession.dispose();

    expect(requests).toEqual([
      {
        method: "turn/interrupt",
        params: { threadId: "provider-thread", turnId: "turn-1" },
        timeoutMs: 2_000,
      },
      {
        method: "thread/read",
        params: { threadId: "provider-thread", includeTurns: false },
        timeoutMs: 2_000,
      },
      {
        method: "thread/unsubscribe",
        params: { threadId: "provider-thread" },
        timeoutMs: 2_000,
      },
    ]);
    expect(rpcDispose).toHaveBeenCalledOnce();
    expect(releaseAppServer).toHaveBeenCalledOnce();
  });

  it("keeps provider turn ids available for disposal after local force-completion", async () => {
    const structuredSession = makeStructuredSession([]);
    const requests: CodexRequestRecord[] = [];
    const mapperState = createCodexMapperState("local-thread");
    mapperState.currentTurnId = "turn-1";
    (structuredSession as unknown as Record<string, unknown>)["mapperState"] = mapperState;
    (structuredSession as unknown as Record<string, unknown>)["activeTurnId"] = "turn-1";
    (structuredSession as unknown as Record<string, unknown>)["activeTurnIds"] = new Set([
      "turn-1",
    ]);
    (structuredSession as unknown as Record<string, unknown>)["currentThreadStatus"] = {
      type: "active",
      activeFlags: [],
    };
    (structuredSession as unknown as Record<string, unknown>)["releaseAppServer"] = () => {};
    (structuredSession as unknown as Record<string, unknown>)["rpc"] = {
      ownsThread: () => true,
      request: (method: string, params: Record<string, unknown>, timeoutMs?: number) => {
        requests.push({ method, params, ...(timeoutMs !== undefined ? { timeoutMs } : {}) });
        if (method === "thread/read") {
          if (!requests.some((request) => request.method === "turn/interrupt")) {
            return Promise.reject(new Error("read unavailable"));
          }
          return Promise.resolve({ thread: { status: { type: "idle" }, turns: [] } });
        }
        return Promise.resolve({});
      },
      dispose: () => {},
    };

    structuredSession.forceCompleteTurn();
    await structuredSession.dispose();

    expect(requests).toContainEqual({
      method: "turn/interrupt",
      params: { threadId: "provider-thread", turnId: "turn-1" },
      timeoutMs: 2_000,
    });
  });

  it("force-completes only the current turn's commands and retains earlier background output", () => {
    const structuredSession = makeStructuredSession([]);
    const state = createCodexMapperState("local-thread");
    const events: RuntimeEvent[] = [];
    Object.assign(structuredSession, {
      mapperState: state,
      activeTurnId: "current-turn",
      listener: { onRuntimeEvent: (event: RuntimeEvent) => events.push(event) },
    });
    for (const [id, turnId] of [
      ["background", "previous-turn"],
      ["foreground", "current-turn"],
    ]) {
      state.itemIdMap.set(id!, id!);
      state.itemTypeMap.set(id!, "command_execution");
      state.itemTurnIdMap.set(id!, turnId!);
    }

    structuredSession.forceCompleteTurn();

    expect(events).toEqual([
      {
        type: "item.completed",
        threadId: "local-thread",
        itemId: "foreground",
        payload: { status: "error" },
      },
      {
        type: "turn.completed",
        threadId: "local-thread",
        turnId: "current-turn",
        state: "interrupted",
      },
    ]);
    expect(state.itemIdMap.get("background")).toBe("background");
    expect(state.itemTurnIdMap.get("background")).toBe("previous-turn");
    expect(state.settledItemIds.has("foreground")).toBe(true);
    expect(state.settledItemIds.has("background")).toBe(false);
  });

  it("preserves a force-completed command's late native success outcome", () => {
    const structuredSession = makeStructuredSession([]);
    const state = createCodexMapperState("local-thread");
    const events: RuntimeEvent[] = [];
    Object.assign(structuredSession, {
      mapperState: state,
      activeTurnId: "current-turn",
      listener: { onRuntimeEvent: (event: RuntimeEvent) => events.push(event) },
    });
    state.itemIdMap.set("stopped", "stopped");
    state.itemTypeMap.set("stopped", "command_execution");
    state.itemTurnIdMap.set("stopped", "current-turn");

    structuredSession.forceCompleteTurn();
    dispatchNotification(structuredSession, {
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: { id: "stopped", type: "commandExecution", status: "completed", exitCode: 0 },
      },
    });

    expect(events.at(-1)).toMatchObject({
      type: "item.completed",
      itemId: "stopped",
      payload: { status: "success", exitCode: 0 },
    });
    expect(state.itemIdMap.has("stopped")).toBe(false);
  });

  it("merges tracked and authoritative active provider turns during dispose", async () => {
    const structuredSession = makeStructuredSession([]);
    const requests: Array<{
      method: string;
      params: Record<string, unknown>;
      timeoutMs?: number;
    }> = [];
    (structuredSession as unknown as Record<string, unknown>)["currentThreadStatus"] = {
      type: "active",
      activeFlags: [],
    };
    (structuredSession as unknown as Record<string, unknown>)["activeTurnId"] = "turn-live-1";
    (structuredSession as unknown as Record<string, unknown>)["activeTurnIds"] = new Set([
      "turn-live-1",
    ]);
    (structuredSession as unknown as Record<string, unknown>)["releaseAppServer"] = () => {};
    (structuredSession as unknown as Record<string, unknown>)["rpc"] = {
      ownsThread: () => true,
      request: (method: string, params: Record<string, unknown>, timeoutMs?: number) => {
        requests.push({ method, params, ...(timeoutMs !== undefined ? { timeoutMs } : {}) });
        if (method === "thread/read")
          return Promise.resolve({ thread: { status: { type: "idle" }, turns: [] } });
        if (method === "thread/turns/list") {
          if (requests.some((request) => request.method === "turn/interrupt")) {
            return Promise.resolve({ thread: { status: { type: "idle" }, turns: [] } });
          }
          return Promise.resolve({
            data: [
              { id: "turn-complete", status: "completed" },
              { id: "turn-live-1", status: "inProgress" },
              { id: "turn-live-2", status: "inProgress" },
            ],
            nextCursor: null,
          });
        }
        return Promise.resolve({});
      },
      dispose: () => {},
    };

    await structuredSession.dispose();

    expect(requests).toEqual([
      {
        method: "thread/turns/list",
        params: {
          threadId: "provider-thread",
          cursor: null,
          limit: 100,
          sortDirection: "desc",
          itemsView: "notLoaded",
        },
        timeoutMs: 2_000,
      },
      {
        method: "turn/interrupt",
        params: { threadId: "provider-thread", turnId: "turn-live-1" },
        timeoutMs: 2_000,
      },
      {
        method: "turn/interrupt",
        params: { threadId: "provider-thread", turnId: "turn-live-2" },
        timeoutMs: 2_000,
      },
      {
        method: "thread/read",
        params: { threadId: "provider-thread", includeTurns: false },
        timeoutMs: 2_000,
      },
      {
        method: "thread/unsubscribe",
        params: { threadId: "provider-thread" },
        timeoutMs: 2_000,
      },
    ]);
  });

  it("does not interrupt a replacement that claims the thread during the active-turn read", async () => {
    const structuredSession = makeStructuredSession([]);
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    let ownsThread = true;
    let resolveRead!: (result: unknown) => void;
    (structuredSession as unknown as Record<string, unknown>)["currentThreadStatus"] = {
      type: "active",
      activeFlags: [],
    };
    (structuredSession as unknown as Record<string, unknown>)["releaseAppServer"] = () => {};
    (structuredSession as unknown as Record<string, unknown>)["rpc"] = {
      ownsThread: () => ownsThread,
      request: (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params });
        if (method === "thread/turns/list") {
          return new Promise((resolve) => {
            resolveRead = resolve;
          });
        }
        return Promise.resolve({});
      },
      dispose: () => {},
    };

    const dispose = structuredSession.dispose();
    await vi.waitFor(() =>
      expect(requests.map((request) => request.method)).toEqual(["thread/turns/list"]),
    );
    ownsThread = false;
    resolveRead({ data: [{ id: "replacement-turn", status: "inProgress" }], nextCursor: null });
    await dispose;

    expect(requests.map((request) => request.method)).toEqual(["thread/turns/list"]);
  });

  it("keeps a replacement session subscribed when a superseded session disposes", async () => {
    const structuredSession = makeStructuredSession([]);
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    (structuredSession as unknown as Record<string, unknown>)["activeTurnId"] = "turn-1";
    (structuredSession as unknown as Record<string, unknown>)["releaseAppServer"] = () => {};
    (structuredSession as unknown as Record<string, unknown>)["rpc"] = {
      // The replacement session claims the provider thread while this teardown
      // waits on its interrupt round-trip.
      ownsThread: () => requests.length === 0,
      request: (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params });
        return Promise.resolve({});
      },
      dispose: () => {},
    };

    await structuredSession.dispose();

    expect(requests.map((request) => request.method)).toEqual(["turn/interrupt"]);
  });

  it("does not retry an interrupt after a replacement claims the thread", async () => {
    const structuredSession = makeStructuredSession([]);
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    let ownsThread = true;
    let rejectInterrupt!: (error: Error) => void;
    (structuredSession as unknown as Record<string, unknown>)["activeTurnId"] = "turn-stale";
    (structuredSession as unknown as Record<string, unknown>)["releaseAppServer"] = () => {};
    (structuredSession as unknown as Record<string, unknown>)["rpc"] = {
      ownsThread: () => ownsThread,
      request: (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params });
        if (method === "turn/interrupt") {
          return new Promise((_, reject) => {
            rejectInterrupt = reject;
          });
        }
        return Promise.resolve({});
      },
      dispose: () => {},
    };

    const dispose = structuredSession.dispose();
    await vi.waitFor(() =>
      expect(requests.map((request) => request.method)).toEqual(["turn/interrupt"]),
    );
    ownsThread = false;
    rejectInterrupt(new Error("expected active turn id replacement-turn but found turn-stale"));
    await dispose;

    expect(requests).toEqual([
      {
        method: "turn/interrupt",
        params: { threadId: "provider-thread", turnId: "turn-stale" },
      },
    ]);
  });

  it("interrupts the active Codex app-server turn", async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const structuredSession = makeStructuredSession(requests);

    await structuredSession.startTurn("hello", { model: "gpt-5.4" });
    await structuredSession.interruptTurn();

    expect(requests.at(-1)).toEqual({
      method: "turn/interrupt",
      params: {
        threadId: "provider-thread",
        turnId: "turn-1",
      },
    });
  });

  it("interrupts after turn/start when stop was requested before the turn id arrived", async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const structuredSession = makeStructuredSession(requests);

    await structuredSession.interruptTurn();
    await structuredSession.startTurn("hello", { model: "gpt-5.4" });

    expect(requests.map((request) => request.method)).toEqual(["turn/start", "turn/interrupt"]);
    expect(requests.at(-1)?.params).toEqual({
      threadId: "provider-thread",
      turnId: "turn-1",
    });
  });

  it("retries turn/interrupt with the live id after a stale-id mismatch", async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const structuredSession = makeStructuredSession(requests);
    (structuredSession as unknown as Record<string, unknown>)["activeTurnId"] = "turn-stale";
    (structuredSession as unknown as Record<string, unknown>)["rpc"] = {
      claimThread: () => {},
      ownsThread: () => true,
      request: (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params });
        if (method === "turn/interrupt" && params.turnId === "turn-stale") {
          return Promise.reject(
            new Error("expected active turn id turn-live but found turn-stale"),
          );
        }
        return Promise.resolve({});
      },
    };

    await structuredSession.interruptTurn();

    expect(requests).toEqual([
      {
        method: "turn/interrupt",
        params: { threadId: "provider-thread", turnId: "turn-stale" },
      },
      {
        method: "turn/interrupt",
        params: { threadId: "provider-thread", turnId: "turn-live" },
      },
    ]);
    expect((structuredSession as unknown as Record<string, unknown>)["activeTurnId"]).toBe(
      "turn-live",
    );
  });

  it("targets only the interrupted turn's exact command items during Stop cleanup", async () => {
    const requests: Array<{ method: string; params: Record<string, unknown>; timeoutMs?: number }> =
      [];
    const structuredSession = makeStructuredSession([]);
    const state = createCodexMapperState("local-thread");
    state.itemIdMap.set("cmd-owned", "row-owned");
    state.itemIdMap.set("cmd-other", "row-other");
    state.itemTypeMap.set("cmd-owned", "command_execution");
    state.itemTypeMap.set("cmd-other", "command_execution");
    state.itemTurnIdMap.set("cmd-owned", "turn-1");
    state.itemTurnIdMap.set("cmd-other", "turn-2");
    Object.assign(structuredSession, {
      mapperState: state,
      activeTurnId: "turn-1",
      activeTurnIds: new Set(["turn-1"]),
      interruptedTurnIds: new Set(["turn-1"]),
      interruptRequestedTurnIds: new Set<string>(),
      interruptedTurnCleanupRuns: new Set<string>(),
      activeInterruptRequests: 0,
    });
    (structuredSession as unknown as Record<string, unknown>)["rpc"] = {
      claimThread: () => {},
      ownsThread: () => true,
      request: (method: string, params: Record<string, unknown>, timeoutMs?: number) => {
        requests.push({ method, params, ...(timeoutMs ? { timeoutMs } : {}) });
        if (method === "turn/interrupt") return Promise.resolve({});
        if (method === "thread/backgroundTerminals/list") {
          if (!params.cursor) {
            return Promise.resolve({
              data: [
                { itemId: "cmd-owned", processId: "proc-owned" },
                { itemId: "cmd-other", processId: "proc-other" },
                { itemId: "cmd-foreign", processId: "proc-foreign" },
              ],
              nextCursor: "page-2",
            });
          }
          return Promise.resolve({
            data: [{ itemId: "cmd-owned", processId: "proc-owned" }],
            nextCursor: null,
          });
        }
        if (method === "thread/backgroundTerminals/terminate") {
          return Promise.resolve({ terminated: true });
        }
        return Promise.resolve({});
      },
    };

    await structuredSession.interruptTurn();

    const listParams = requests
      .filter((request) => request.method === "thread/backgroundTerminals/list")
      .map((request) => request.params);
    expect(listParams).toEqual([
      { threadId: "provider-thread", limit: 100 },
      { threadId: "provider-thread", limit: 100, cursor: "page-2" },
    ]);
    expect(
      requests.filter((request) => request.method === "thread/backgroundTerminals/terminate"),
    ).toEqual([
      {
        method: "thread/backgroundTerminals/terminate",
        params: { threadId: "provider-thread", processId: "proc-owned" },
        timeoutMs: expect.any(Number),
      },
    ]);
    expect(state.itemIdMap.get("cmd-owned")).toBe("row-owned");
  });

  it("rejects a repeated background-terminal cursor instead of looping", async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const structuredSession = makeStructuredSession([]);
    const state = createCodexMapperState("local-thread");
    state.itemIdMap.set("cmd", "row");
    state.itemTypeMap.set("cmd", "command_execution");
    state.itemTurnIdMap.set("cmd", "turn-1");
    Object.assign(structuredSession, {
      mapperState: state,
      activeTurnId: "turn-1",
      activeTurnIds: new Set(["turn-1"]),
      interruptedTurnIds: new Set(["turn-1"]),
      interruptRequestedTurnIds: new Set<string>(),
      interruptedTurnCleanupRuns: new Set<string>(),
      activeInterruptRequests: 0,
    });
    (structuredSession as unknown as Record<string, unknown>)["rpc"] = {
      claimThread: () => {},
      ownsThread: () => true,
      request: (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params });
        if (method === "turn/interrupt") return Promise.resolve({});
        if (method === "thread/backgroundTerminals/list") {
          return Promise.resolve({
            data: [{ itemId: "cmd", processId: "proc" }],
            nextCursor: "same-cursor",
          });
        }
        if (method === "thread/backgroundTerminals/terminate") {
          return Promise.resolve({ terminated: true });
        }
        return Promise.resolve({});
      },
    };

    await structuredSession.interruptTurn();

    expect(
      requests.filter((request) => request.method === "thread/backgroundTerminals/list"),
    ).toHaveLength(2);
    expect(
      requests.filter((request) => request.method === "thread/backgroundTerminals/terminate"),
    ).toHaveLength(1);
  });

  it("keeps Stop successful when background-terminal cleanup is unsupported", async () => {
    const structuredSession = makeStructuredSession([]);
    const state = createCodexMapperState("local-thread");
    state.itemIdMap.set("cmd", "row");
    state.itemTypeMap.set("cmd", "command_execution");
    state.itemTurnIdMap.set("cmd", "turn-1");
    Object.assign(structuredSession, {
      mapperState: state,
      activeTurnId: "turn-1",
      activeTurnIds: new Set(["turn-1"]),
      interruptedTurnIds: new Set(["turn-1"]),
      interruptRequestedTurnIds: new Set<string>(),
      interruptedTurnCleanupRuns: new Set<string>(),
      activeInterruptRequests: 0,
    });
    const requests: string[] = [];
    (structuredSession as unknown as Record<string, unknown>)["rpc"] = {
      claimThread: () => {},
      ownsThread: () => true,
      request: (method: string) => {
        requests.push(method);
        if (method === "turn/interrupt") return Promise.resolve({});
        if (
          method === "thread/backgroundTerminals/list" ||
          method === "thread/backgroundTerminals/terminate"
        ) {
          return Promise.reject(new CodexRpcResponseError("Method not found", -32601));
        }
        return Promise.resolve({});
      },
    };

    await expect(structuredSession.interruptTurn()).resolves.toBeUndefined();

    expect(requests).toContain("thread/backgroundTerminals/list");
    expect(requests).not.toContain("thread/backgroundTerminals/terminate");
  });

  it("does not retarget an interrupt onto a known sibling turn", async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const structuredSession = makeStructuredSession([]);
    Object.assign(structuredSession, {
      activeTurnId: "turn-a",
      activeTurnIds: new Set(["turn-a", "turn-b"]),
    });
    (structuredSession as unknown as Record<string, unknown>)["rpc"] = {
      claimThread: () => {},
      ownsThread: () => true,
      request: (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params });
        if (method === "turn/interrupt" && params.turnId === "turn-a") {
          return Promise.reject(new Error("expected active turn id turn-b but found turn-a"));
        }
        return Promise.resolve({});
      },
    };

    await structuredSession.interruptTurn();

    expect(requests).toEqual([
      { method: "turn/interrupt", params: { threadId: "provider-thread", turnId: "turn-a" } },
    ]);
  });

  it("stops cleanup after another session claims the provider thread", async () => {
    const requests: string[] = [];
    const structuredSession = makeStructuredSession([]);
    const state = createCodexMapperState("local-thread");
    state.itemIdMap.set("cmd", "row");
    state.itemTypeMap.set("cmd", "command_execution");
    state.itemTurnIdMap.set("cmd", "turn-1");
    let owns = true;
    Object.assign(structuredSession, {
      mapperState: state,
      activeTurnId: "turn-1",
      activeTurnIds: new Set(["turn-1"]),
      interruptedTurnIds: new Set(["turn-1"]),
      interruptRequestedTurnIds: new Set<string>(),
      interruptedTurnCleanupRuns: new Set<string>(),
      activeInterruptRequests: 0,
    });
    (structuredSession as unknown as Record<string, unknown>)["rpc"] = {
      claimThread: () => {},
      ownsThread: () => owns,
      request: (method: string) => {
        requests.push(method);
        if (method === "thread/backgroundTerminals/list") {
          owns = false;
          return Promise.resolve({
            data: [{ itemId: "cmd", processId: "proc" }],
            nextCursor: null,
          });
        }
        return Promise.resolve({ terminated: true });
      },
    };

    await structuredSession.interruptTurn();

    expect(requests).toEqual(["turn/interrupt", "thread/backgroundTerminals/list"]);
  });

  it("settles both A and B plan maps on force completion", () => {
    const structuredSession = makeStructuredSession([]);
    const state = createCodexMapperState("local-thread");
    const events: RuntimeEvent[] = [];
    const plan = (turnId: string) =>
      mapCodexNotification(
        "turn/plan/updated",
        { turnId, plan: [{ step: "plan", status: "inProgress" }] },
        state,
      )[0] as { type: string; itemId: string };
    const a = plan("turn-a");
    const b = plan("turn-b");
    const aAgain = plan("turn-a");
    expect(aAgain).toMatchObject({ type: "item.updated", itemId: a.itemId });
    Object.assign(structuredSession, {
      mapperState: state,
      activeTurnId: "turn-a",
      listener: { onRuntimeEvent: (event: RuntimeEvent) => events.push(event) },
    });

    structuredSession.forceCompleteTurn();

    expect(events.filter((event) => event.type === "item.completed")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ itemId: a.itemId }),
        expect.objectContaining({ itemId: b.itemId }),
      ]),
    );
  });

  it("catches a command item that registers after the interrupt request", async () => {
    const structuredSession = makeStructuredSession([]);
    const state = createCodexMapperState("local-thread");
    Object.assign(structuredSession, {
      mapperState: state,
      activeTurnId: "turn-1",
      activeTurnIds: new Set(["turn-1"]),
      interruptedTurnIds: new Set(["turn-1"]),
      interruptRequestedTurnIds: new Set<string>(),
      interruptedTurnCleanupRuns: new Set<string>(),
      activeInterruptRequests: 0,
    });
    const terminated: string[] = [];
    (structuredSession as unknown as Record<string, unknown>)["rpc"] = {
      claimThread: () => {},
      ownsThread: () => true,
      request: (method: string, params: Record<string, unknown>) => {
        if (method === "turn/interrupt") {
          setTimeout(() => {
            state.itemIdMap.set("late-cmd", "late-row");
            state.itemTypeMap.set("late-cmd", "command_execution");
            state.itemTurnIdMap.set("late-cmd", "turn-1");
          }, 20);
          return Promise.resolve({});
        }
        if (method === "thread/backgroundTerminals/list") {
          return Promise.resolve({
            data: [{ itemId: "late-cmd", processId: "late-proc" }],
            nextCursor: null,
          });
        }
        if (method === "thread/backgroundTerminals/terminate") {
          terminated.push(String(params.processId));
          return Promise.resolve({ terminated: true });
        }
        return Promise.resolve({});
      },
    };

    await structuredSession.interruptTurn();

    expect(terminated).toEqual(["late-proc"]);
  });

  it("does not terminate a candidate that completed naturally during the scan", async () => {
    const structuredSession = makeStructuredSession([]);
    const state = createCodexMapperState("local-thread");
    state.itemIdMap.set("cmd", "row");
    state.itemTypeMap.set("cmd", "command_execution");
    state.itemTurnIdMap.set("cmd", "turn-1");
    Object.assign(structuredSession, {
      mapperState: state,
      activeTurnId: "turn-1",
      activeTurnIds: new Set(["turn-1"]),
      interruptedTurnIds: new Set(["turn-1"]),
      interruptRequestedTurnIds: new Set<string>(),
      interruptedTurnCleanupRuns: new Set<string>(),
      activeInterruptRequests: 0,
    });
    const methods: string[] = [];
    (structuredSession as unknown as Record<string, unknown>)["rpc"] = {
      claimThread: () => {},
      ownsThread: () => true,
      request: (method: string) => {
        methods.push(method);
        if (method === "turn/interrupt") return Promise.resolve({});
        if (method === "thread/backgroundTerminals/list") {
          // Native completion wins the race between list and terminate.
          state.itemIdMap.delete("cmd");
          state.itemTypeMap.delete("cmd");
          state.itemTurnIdMap.delete("cmd");
          return Promise.resolve({
            data: [{ itemId: "cmd", processId: "proc" }],
            nextCursor: null,
          });
        }
        return Promise.resolve({ terminated: true });
      },
    };

    await structuredSession.interruptTurn();

    expect(methods).not.toContain("thread/backgroundTerminals/terminate");
  });

  it("treats an unsupported terminate method as nonfatal", async () => {
    const structuredSession = makeStructuredSession([]);
    const state = createCodexMapperState("local-thread");
    state.itemIdMap.set("cmd", "row");
    state.itemTypeMap.set("cmd", "command_execution");
    state.itemTurnIdMap.set("cmd", "turn-1");
    Object.assign(structuredSession, {
      mapperState: state,
      activeTurnId: "turn-1",
      activeTurnIds: new Set(["turn-1"]),
      interruptedTurnIds: new Set(["turn-1"]),
      interruptRequestedTurnIds: new Set<string>(),
      interruptedTurnCleanupRuns: new Set<string>(),
      activeInterruptRequests: 0,
    });
    const methods: string[] = [];
    (structuredSession as unknown as Record<string, unknown>)["rpc"] = {
      claimThread: () => {},
      ownsThread: () => true,
      request: (method: string) => {
        methods.push(method);
        if (method === "turn/interrupt") return Promise.resolve({});
        if (method === "thread/backgroundTerminals/list") {
          return Promise.resolve({
            data: [{ itemId: "cmd", processId: "proc" }],
            nextCursor: null,
          });
        }
        return Promise.reject(new CodexRpcResponseError("Method not found", -32601));
      },
    };

    await expect(structuredSession.interruptTurn()).resolves.toBeUndefined();

    expect(methods).toContain("thread/backgroundTerminals/terminate");
  });

  it("does no thread-wide cleanup when no tracked command belongs to the interrupted turn", async () => {
    const structuredSession = makeStructuredSession([]);
    const state = createCodexMapperState("local-thread");
    state.itemIdMap.set("sibling", "sibling-row");
    state.itemTypeMap.set("sibling", "command_execution");
    state.itemTurnIdMap.set("sibling", "turn-2");
    Object.assign(structuredSession, {
      mapperState: state,
      activeTurnId: "turn-1",
      activeTurnIds: new Set(["turn-1"]),
      interruptedTurnIds: new Set(["turn-1"]),
      interruptRequestedTurnIds: new Set<string>(),
      interruptedTurnCleanupRuns: new Set<string>(),
      activeInterruptRequests: 0,
    });
    const requests: string[] = [];
    (structuredSession as unknown as Record<string, unknown>)["rpc"] = {
      claimThread: () => {},
      ownsThread: () => true,
      request: (method: string) => {
        requests.push(method);
        return Promise.resolve({});
      },
    };

    await structuredSession.interruptTurn();

    expect(requests).toEqual(["turn/interrupt"]);
  });

  it("does not drop the live turn id when a previous turn completes late", async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const structuredSession = makeStructuredSession(requests);
    (structuredSession as unknown as Record<string, unknown>)["activeTurnId"] = "turn-live";
    const updates: StructuredSessionUpdate[] = [];
    (structuredSession as unknown as Record<string, unknown>)["listener"] = {
      onUpdate: (update: StructuredSessionUpdate) => updates.push(update),
    };

    dispatchNotification(structuredSession, {
      jsonrpc: "2.0",
      method: "turn/completed",
      params: {
        threadId: "provider-thread",
        turn: { id: "turn-old", status: "completed" },
      },
    });

    expect((structuredSession as unknown as Record<string, unknown>)["activeTurnId"]).toBe(
      "turn-live",
    );
    expect(updates).toEqual([]);

    await structuredSession.interruptTurn();

    expect(requests.at(-1)).toEqual({
      method: "turn/interrupt",
      params: { threadId: "provider-thread", turnId: "turn-live" },
    });
  });

  it("interrupts a turn that starts after stop was requested without a known id", async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const structuredSession = makeStructuredSession(requests);

    await structuredSession.interruptTurn();
    dispatchNotification(structuredSession, {
      jsonrpc: "2.0",
      method: "turn/started",
      params: {
        threadId: "provider-thread",
        turn: { id: "turn-live", items: [], status: "inProgress" },
      },
    });

    await vi.waitFor(() => {
      expect(requests).toContainEqual({
        method: "turn/interrupt",
        params: { threadId: "provider-thread", turnId: "turn-live" },
      });
    });
  });

  it("does not carry a pending interrupt into the next turn after turn/start fails", async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const structuredSession = makeStructuredSession(requests);
    let rejectFirstStart!: (error: Error) => void;
    let startCount = 0;
    (structuredSession as unknown as Record<string, unknown>)["rpc"] = {
      claimThread: () => {},
      ownsThread: () => true,
      request: (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params });
        if (method !== "turn/start") return Promise.resolve({});
        startCount += 1;
        if (startCount === 1) {
          return new Promise((_, reject) => {
            rejectFirstStart = reject;
          });
        }
        return Promise.resolve({ turn: { id: "turn-2", items: [], status: "inProgress" } });
      },
    };

    const firstTurn = structuredSession.startTurn("first", { model: "gpt-5.4" });
    const firstTurnError = firstTurn.catch((error: unknown) => error);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    await structuredSession.interruptTurn();
    rejectFirstStart(new Error("turn start failed"));
    expect(await firstTurnError).toEqual(new Error("turn start failed"));

    await structuredSession.startTurn("second", { model: "gpt-5.4" });

    expect(requests.map((request) => request.method)).toEqual(["turn/start", "turn/start"]);
  });

  it("forks Codex app-server threads with the current rollback config", async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const structuredSession = makeStructuredSession(requests);
    (structuredSession as unknown as Record<string, unknown>)["currentConfig"] = {
      model: "gpt-5.4",
      effort: "low",
      approvalPolicy: "never",
      sandboxMode: "danger-full-access",
    };
    const rollbackConfig = {
      model: "gpt-5.6-terra",
      effort: "high",
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      sandboxMode: "workspace-write",
    };
    const runtimeEvents: RuntimeEvent[] = [];
    (structuredSession as unknown as Record<string, unknown>)["listener"] = {
      onRuntimeEvent: (event: RuntimeEvent) => runtimeEvents.push(event),
    };
    (structuredSession as unknown as Record<string, unknown>)["rpc"] = {
      claimThread: () => {},
      request: (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params });
        if (method === "thread/turns/list") {
          return Promise.resolve({
            data: ["turn-4", "turn-3", "turn-2", "turn-1"].map((id) => ({ id })),
            nextCursor: null,
          });
        }
        if (method === "thread/fork") {
          const response = Promise.resolve({ thread: { id: "forked-thread" } });
          dispatchNotification(structuredSession, {
            jsonrpc: "2.0",
            method: "thread/tokenUsage/updated",
            params: {
              threadId: "forked-thread",
              turnId: "turn-2",
              tokenUsage: {
                total: {
                  inputTokens: 100,
                  cachedInputTokens: 0,
                  outputTokens: 20,
                  reasoningOutputTokens: 5,
                  totalTokens: 120,
                },
                last: {
                  inputTokens: 80,
                  cachedInputTokens: 0,
                  outputTokens: 15,
                  reasoningOutputTokens: 5,
                  totalTokens: 100,
                },
                modelContextWindow: 258_400,
              },
            },
          });
          return response;
        }
        return Promise.resolve({ thread: { status: { type: "idle" } } });
      },
    };

    const history = await structuredSession.rollbackThread(2, rollbackConfig);

    expect(requests).toEqual([
      {
        method: "thread/turns/list",
        params: {
          threadId: "provider-thread",
          cursor: null,
          limit: 3,
          sortDirection: "desc",
          itemsView: "notLoaded",
        },
      },
      {
        method: "thread/fork",
        params: {
          excludeTurns: true,
          model: "gpt-5.6-terra",
          approvalPolicy: "on-request",
          approvalsReviewer: "user",
          sandbox: "workspace-write",
          config: {
            model_reasoning_effort: "high",
            model_reasoning_summary: "auto",
            model_context_window: 400_000,
            model_auto_compact_token_limit: 380_000,
          },
          threadId: "provider-thread",
          lastTurnId: "turn-2",
        },
      },
      {
        method: "thread/unsubscribe",
        params: {
          threadId: "provider-thread",
        },
      },
      {
        method: "thread/read",
        params: {
          threadId: "forked-thread",
          includeTurns: false,
        },
      },
    ]);
    expect(history).toEqual({ providerSessionId: "forked-thread", messages: [] });
    expect((structuredSession as unknown as { remoteThreadId: string }).remoteThreadId).toBe(
      "forked-thread",
    );
    expect(structuredSession.launchOptions.resumeThreadId).toBe("forked-thread");
    expect(runtimeEvents).toContainEqual({
      type: "context.updated",
      threadId: "local-thread",
      usage: {
        usedTokens: 100,
        maxTokens: 258_400,
        breakdown: [
          { id: "input", label: "Input", tokens: 80 },
          { id: "output", label: "Output", tokens: 15 },
          { id: "reasoning", label: "Reasoning", tokens: 5 },
        ],
      },
    });
  });

  it("createRevertAnchor plans the absolute fork target without mutating anything", async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const structuredSession = makeStructuredSession(requests);
    (structuredSession as unknown as Record<string, unknown>)["rpc"] = {
      claimThread: () => {},
      request: async (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params });
        if (method === "thread/turns/list") {
          return Promise.resolve({
            data: ["turn-4", "turn-3", "turn-2", "turn-1"].map((id) => ({ id })),
            nextCursor: null,
          });
        }
        return Promise.resolve({ thread: { status: { type: "idle" } } });
      },
    };

    await expect(structuredSession.createRevertAnchor(2)).resolves.toEqual({
      version: 1,
      data: {
        variant: "fork",
        sourceThreadId: "provider-thread",
        lastTurnId: "turn-2",
        numTurns: 2,
      },
    });
    // Pure planning: exactly one bounded turn page — no fork, no unsubscribe.
    expect(requests).toEqual([
      {
        method: "thread/turns/list",
        params: {
          threadId: "provider-thread",
          cursor: null,
          limit: 3,
          sortDirection: "desc",
          itemsView: "notLoaded",
        },
      },
    ]);
  });

  it("restoreToRevertAnchor forks directly at the journalled anchor without re-planning", async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const structuredSession = makeStructuredSession(requests);
    (structuredSession as unknown as Record<string, unknown>)["rpc"] = {
      claimThread: () => {},
      request: async (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params });
        if (method === "thread/fork") {
          return Promise.resolve({ thread: { id: "forked-thread" } });
        }
        return Promise.resolve({ thread: { status: { type: "idle" } } });
      },
    };

    const disconnect = vi.fn<() => Promise<void>>(async () => {
      expect(requests).toEqual([]);
    });
    (structuredSession as unknown as { liveVoice: { disconnect: typeof disconnect } }).liveVoice = {
      disconnect,
    };
    const anchor = {
      version: 1 as const,
      data: {
        variant: "fork",
        sourceThreadId: "provider-thread",
        lastTurnId: "turn-2",
        numTurns: 2,
      },
    };
    await expect(structuredSession.restoreToRevertAnchor(anchor)).resolves.toEqual({
      providerSessionId: "forked-thread",
      messages: [],
    });
    expect(disconnect).toHaveBeenCalledOnce();
    // No thread/read re-plan: the journalled anchor is authoritative.
    expect(requests[0]).toEqual({
      method: "thread/fork",
      params: expect.objectContaining({ threadId: "provider-thread", lastTurnId: "turn-2" }),
    });
    expect((structuredSession as unknown as { remoteThreadId: string }).remoteThreadId).toBe(
      "forked-thread",
    );
  });

  it("starts a new usage scope epoch on fork and replays buffered tokenUsage into it", async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const structuredSession = makeStructuredSession(requests);
    const runtimeEvents: RuntimeEvent[] = [];
    (structuredSession as unknown as Record<string, unknown>)["listener"] = {
      onRuntimeEvent: (event: RuntimeEvent) => runtimeEvents.push(event),
    };
    const mapperState = createCodexMapperState("local-thread");
    mapperState.usageScope = new CodexUsageScopeTracker("provider-thread", false);
    (structuredSession as unknown as Record<string, unknown>)["mapperState"] = mapperState;
    (structuredSession as unknown as Record<string, unknown>)["rpc"] = {
      claimThread: () => {},
      request: (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params });
        if (method === "thread/turns/list") {
          return Promise.resolve({
            data: ["turn-3", "turn-2", "turn-1"].map((id) => ({ id })),
            nextCursor: null,
          });
        }
        if (method === "thread/fork") {
          const response = Promise.resolve({ thread: { id: "forked-thread" } });
          // Arrives mid-fork (buffered), carrying the forked thread's inherited history.
          dispatchNotification(structuredSession, {
            jsonrpc: "2.0",
            method: "thread/tokenUsage/updated",
            params: {
              threadId: "forked-thread",
              turnId: "turn-2",
              tokenUsage: {
                total: {
                  inputTokens: 4_800,
                  cachedInputTokens: 0,
                  outputTokens: 200,
                  reasoningOutputTokens: 0,
                  totalTokens: 5_000,
                },
                last: {
                  inputTokens: 80,
                  cachedInputTokens: 0,
                  outputTokens: 15,
                  reasoningOutputTokens: 5,
                  totalTokens: 100,
                },
                modelContextWindow: 258_400,
              },
            },
          });
          return response;
        }
        return Promise.resolve({ thread: { status: { type: "idle" } } });
      },
    };

    const history = await structuredSession.rollbackThread(1);

    expect(history).toEqual({ providerSessionId: "forked-thread", messages: [] });
    // The buffered tokenUsage replayed into the new scope: epoch 1, baseline
    // sample (no fresh — forked threads carry inherited history).
    expect(runtimeEvents).toContainEqual({
      type: "usage.spent",
      threadId: "local-thread",
      usage: {
        counterKind: "cumulative",
        counter: 5_000,
        scopeId: "forked-thread",
        epoch: 1,
        sampleId: "forked-thread:1:5000",
        occurredAt: expect.any(Number),
        tokens: { input: 4800, output: 200, cacheRead: 0, cacheWrite: 0 },
      },
    });
  });

  it("falls back to thread/rollback when thread/fork is unavailable", async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const structuredSession = makeStructuredSession(requests);
    (structuredSession as unknown as Record<string, unknown>)["rpc"] = {
      claimThread: () => {},
      request: async (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params });
        if (method === "thread/turns/list") {
          return { data: [{ id: "turn-2" }, { id: "turn-1" }], nextCursor: null };
        }
        if (method === "thread/fork") {
          throw new CodexRpcResponseError("Method not found", -32601);
        }
        return { thread: { status: { type: "idle" } } };
      },
    };

    const history = await structuredSession.rollbackThread(1);

    expect(requests.map((request) => request.method)).toEqual([
      "thread/turns/list",
      "thread/fork",
      "thread/rollback",
      "thread/read",
    ]);
    expect(requests[2]).toEqual({
      method: "thread/rollback",
      params: {
        threadId: "provider-thread",
        numTurns: 1,
      },
    });
    expect(requests.map((request) => request.method)).not.toContain("thread/unsubscribe");
    expect(history).toEqual({ providerSessionId: "provider-thread", messages: [] });
  });

  it("does not fall back to thread/rollback when thread/fork rejects its parameters", async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const structuredSession = makeStructuredSession(requests);
    (structuredSession as unknown as Record<string, unknown>)["rpc"] = {
      claimThread: () => {},
      request: async (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params });
        if (method === "thread/turns/list") {
          return { data: [{ id: "turn-2" }, { id: "turn-1" }], nextCursor: null };
        }
        if (method === "thread/fork") {
          throw new CodexRpcResponseError("Invalid params: lastTurnId is in progress", -32602);
        }
        return { thread: { status: { type: "idle" } } };
      },
    };

    await expect(structuredSession.rollbackThread(1)).rejects.toThrow(
      "Invalid params: lastTurnId is in progress",
    );

    expect(requests.map((request) => request.method)).toEqual(["thread/turns/list", "thread/fork"]);
  });

  it("clears buffered notifications when thread/fork fails", async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const structuredSession = makeStructuredSession(requests);
    const runtimeEvents: RuntimeEvent[] = [];
    (structuredSession as unknown as Record<string, unknown>)["listener"] = {
      onRuntimeEvent: (event: RuntimeEvent) => runtimeEvents.push(event),
    };
    (structuredSession as unknown as Record<string, unknown>)["rpc"] = {
      request: async (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params });
        if (method === "thread/turns/list") {
          return { data: [{ id: "turn-2" }, { id: "turn-1" }], nextCursor: null };
        }
        dispatchNotification(structuredSession, {
          jsonrpc: "2.0",
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "failed-fork-thread",
            turnId: "turn-1",
            tokenUsage: {
              total: {},
              last: { totalTokens: 25 },
              modelContextWindow: 258_400,
            },
          },
        });
        throw new Error("fork failed");
      },
    };

    await expect(structuredSession.rollbackThread(1)).rejects.toThrow("fork failed");

    expect(
      (structuredSession as unknown as { forkNotificationBuffer?: unknown }).forkNotificationBuffer,
    ).toBeUndefined();
    expect(runtimeEvents).toEqual([]);
    expect(requests.map((request) => request.method)).not.toContain("thread/unsubscribe");
  });

  it("uses legacy rollback when dropping every turn leaves nothing to fork through", async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const structuredSession = makeStructuredSession(requests);
    (structuredSession as unknown as Record<string, unknown>)["rpc"] = {
      request: async (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params });
        if (method === "thread/turns/list") {
          return { data: [{ id: "turn-2" }, { id: "turn-1" }], nextCursor: null };
        }
        return { thread: { status: { type: "idle" } } };
      },
    };

    const history = await structuredSession.rollbackThread(2);

    expect(requests.map((request) => request.method)).toEqual([
      "thread/turns/list",
      "thread/rollback",
      "thread/read",
    ]);
    expect(history).toEqual({ providerSessionId: "provider-thread", messages: [] });
  });

  it("requests Codex reasoning summaries for GUI turns", async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const structuredSession = makeStructuredSession(requests);

    await structuredSession.startTurn("hello", { model: "gpt-5.4", effort: "high" });

    expect(requests[0]).toMatchObject({
      method: "turn/start",
      params: {
        effort: "high",
        summary: "auto",
      },
    });
  });

  it("passes the approvals reviewer override to Codex app-server threads and turns", async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const structuredSession = makeStructuredSession(requests);
    const config = {
      model: "gpt-5.4",
      approvalPolicy: "on-request",
      approvalsReviewer: "auto_review",
      sandboxMode: "workspace-write",
    };

    await structuredSession.openThread(config);
    await structuredSession.startTurn("hello", config);

    expect(requests[0]).toMatchObject({
      method: "thread/start",
      params: {
        approvalPolicy: "on-request",
        approvalsReviewer: "auto_review",
        sandbox: "workspace-write",
      },
    });
    expect(requests[0]?.params).not.toHaveProperty("persistExtendedHistory");
    expect(requests[0]?.params).not.toHaveProperty("experimentalRawEvents");
    expect(requests[1]).toMatchObject({
      method: "turn/start",
      params: {
        approvalPolicy: "on-request",
        approvalsReviewer: "auto_review",
      },
    });
  });

  it.each([undefined, "", "auto_review"])(
    "clears auto-review on full-access turns and steers with saved reviewer %j",
    async (approvalsReviewer) => {
      const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
      const structuredSession = makeStructuredSession(requests);
      await structuredSession.startTurn("review", {
        model: "gpt-5.4",
        approvalPolicy: "on-request",
        approvalsReviewer: "auto_review",
        sandboxMode: "workspace-write",
      });
      const config = {
        model: "gpt-5.4",
        approvalPolicy: "never",
        sandboxMode: "danger-full-access",
        ...(approvalsReviewer !== undefined ? { approvalsReviewer } : {}),
      };

      await structuredSession.startTurn("full access", config);
      dispatchNotification(structuredSession, {
        jsonrpc: "2.0",
        method: "turn/started",
        params: {
          threadId: "provider-thread",
          turn: { id: "turn-live", threadId: "provider-thread" },
        },
      });
      await structuredSession.steerTurn("continue", config);

      expect(requests[0]?.params.approvalsReviewer).toBe("auto_review");
      for (const method of ["turn/start", "thread/settings/update"]) {
        expect(
          requests.slice(1).find((request) => request.method === method)?.params,
        ).toMatchObject({
          approvalPolicy: "never",
          approvalsReviewer: "user",
          sandboxPolicy: { type: "dangerFullAccess" },
        });
      }
    },
  );

  it("forces serviceTier each turn: null when Fast is off (incl. the first turn), 'fast' when on", async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const structuredSession = makeStructuredSession(requests);

    // Off on the first turn → force null rather than preserving a config.toml tier.
    await structuredSession.startTurn("normal", { model: "gpt-5.4", fast: false });
    expect(requests[0]?.method).toBe("turn/start");
    expect(requests[0]?.params?.serviceTier).toBeNull();

    // On → force "fast".
    await structuredSession.startTurn("go fast", { model: "gpt-5.4", fast: true });
    expect(requests[1]?.params?.serviceTier).toBe("fast");

    // Back off → force null again to clear the sticky server-side override.
    await structuredSession.startTurn("back to normal", { model: "gpt-5.4", fast: false });
    expect(requests[2]?.params?.serviceTier).toBeNull();
  });

  it("steers the active turn without interrupting it", async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const structuredSession = makeStructuredSession(requests);
    const runtimeEvents: RuntimeEvent[] = [];
    (structuredSession as unknown as Record<string, unknown>)["listener"] = {
      onRuntimeEvent: (event: RuntimeEvent) => runtimeEvents.push(event),
      onUpdate: () => {},
    };
    dispatchNotification(structuredSession, {
      jsonrpc: "2.0",
      method: "turn/started",
      params: {
        threadId: "provider-thread",
        turn: { id: "turn-live", threadId: "provider-thread" },
      },
    });
    runtimeEvents.length = 0;

    const submitted = vi.fn<() => void>();
    await structuredSession.steerTurn("focus on tests first", { model: "gpt-5.4" }, undefined, {
      userMessageItemId: "user-steer",
      onPromptSubmitted: submitted,
    });
    expect(submitted).toHaveBeenCalledOnce();

    expect(requests).toEqual([
      {
        method: "thread/settings/update",
        params: {
          threadId: "provider-thread",
          model: "gpt-5.4",
          summary: "auto",
          collaborationMode: expect.objectContaining({
            mode: "default",
            settings: expect.objectContaining({ model: "gpt-5.4", reasoning_effort: "medium" }),
          }),
          serviceTier: null,
        },
        // Best-effort in latency too: a wedged app-server must not delay the steer.
        timeoutMs: 3_000,
      },
      {
        method: "turn/steer",
        params: {
          threadId: "provider-thread",
          input: [
            {
              type: "text",
              text: "focus on tests first",
              text_elements: [],
            },
          ],
          expectedTurnId: "turn-live",
          clientUserMessageId: "user-steer",
        },
      },
    ]);
    // Only the local user-message paint: no turn lifecycle, no status change —
    // the steered turn keeps its own lifecycle.
    expect(runtimeEvents.map((event) => event.type)).toEqual(["item.started", "item.completed"]);
    const userStart = runtimeEvents.find(
      (event): event is Extract<RuntimeEvent, { type: "item.started" }> =>
        event.type === "item.started",
    );
    expect(userStart).toMatchObject({ itemId: "user-steer" });
  });

  it("falls back to a fresh turn when the steered turn is no longer active", async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const structuredSession = makeStructuredSession(requests);
    const runtimeEvents: RuntimeEvent[] = [];
    (structuredSession as unknown as Record<string, unknown>)["listener"] = {
      onRuntimeEvent: (event: RuntimeEvent) => runtimeEvents.push(event),
      onUpdate: () => {},
    };
    dispatchNotification(structuredSession, {
      jsonrpc: "2.0",
      method: "turn/started",
      params: {
        threadId: "provider-thread",
        turn: { id: "turn-ended", threadId: "provider-thread" },
      },
    });
    (structuredSession as unknown as Record<string, unknown>)["rpc"] = {
      claimThread: () => {},
      ownsThread: () => true,
      request: (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params });
        if (method === "turn/steer") {
          return Promise.reject(
            new CodexRpcResponseError("Invalid request: no active turn", -32600),
          );
        }
        if (method === "turn/start") {
          return Promise.resolve({ turn: { id: "turn-fresh", items: [], status: "inProgress" } });
        }
        return Promise.resolve({});
      },
    };

    await structuredSession.steerTurn("still relevant?", { model: "gpt-5.4" }, undefined, {
      userMessageItemId: "user-steer",
    });

    expect(requests.map((request) => request.method)).toEqual([
      "thread/settings/update",
      "turn/steer",
      "turn/start",
    ]);
    // Exactly one user row: the fallback reuses the id painted before the RPC.
    const userStarts = runtimeEvents.filter(
      (event): event is Extract<RuntimeEvent, { type: "item.started" }> =>
        event.type === "item.started" && event.itemType === "user_message",
    );
    expect(userStarts).toHaveLength(2); // steer paint + startTurn echo (deduped by id downstream)
    expect(new Set(userStarts.map((event) => event.itemId))).toEqual(new Set(["user-steer"]));
  });

  it("applies mid-turn composer changes to the thread before steering", async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const structuredSession = makeStructuredSession(requests);
    const subAgentRouter = new CodexSubAgentRouter("local-thread");
    const setDefaultModelSettings = vi.spyOn(subAgentRouter, "setDefaultModelSettings");
    (structuredSession as unknown as Record<string, unknown>)["subAgentRouter"] = subAgentRouter;
    dispatchNotification(structuredSession, {
      jsonrpc: "2.0",
      method: "turn/started",
      params: {
        threadId: "provider-thread",
        turn: { id: "turn-live", threadId: "provider-thread" },
      },
    });

    await structuredSession.steerTurn("lower the effort", {
      model: "gpt-5.6-sol",
      effort: "medium",
      fast: true,
      approvalPolicy: "never",
      sandboxMode: "workspace-write",
    });

    // `turn/steer` carries no settings, so the full `turn/start` override set
    // rides through `thread/settings/update` first: subagents spawned later in
    // the running turn inherit the thread's current effort (embedded in
    // collaborationMode.settings), sandbox, and approval policy.
    expect(requests).toEqual([
      {
        method: "thread/settings/update",
        params: {
          threadId: "provider-thread",
          model: "gpt-5.6-sol",
          effort: "medium",
          summary: "auto",
          approvalPolicy: "never",
          approvalsReviewer: "user",
          sandboxPolicy: { type: "workspaceWrite" },
          collaborationMode: expect.objectContaining({
            mode: "default",
            settings: expect.objectContaining({ model: "gpt-5.6-sol", reasoning_effort: "medium" }),
          }),
          serviceTier: "fast",
        },
        timeoutMs: 3_000,
      },
      { method: "turn/steer", params: expect.objectContaining({ threadId: "provider-thread" }) },
    ]);
    // Spawned-subagent rows mirror the new selection immediately…
    expect(setDefaultModelSettings).toHaveBeenCalledWith("gpt-5.6-sol", "medium");
    // …and later config consumers (e.g. rollback fork overrides) see it too.
    expect(
      (structuredSession as unknown as { currentConfig: unknown }).currentConfig,
    ).toMatchObject({ model: "gpt-5.6-sol", effort: "medium" });
  });

  it("steers anyway when the mid-turn settings update fails", async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const structuredSession = makeStructuredSession(requests);
    dispatchNotification(structuredSession, {
      jsonrpc: "2.0",
      method: "turn/started",
      params: {
        threadId: "provider-thread",
        turn: { id: "turn-live", threadId: "provider-thread" },
      },
    });
    (structuredSession as unknown as Record<string, unknown>)["rpc"] = {
      claimThread: () => {},
      ownsThread: () => true,
      request: (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params });
        if (method === "thread/settings/update") {
          return Promise.reject(new CodexRpcResponseError("unsupported", -32601));
        }
        if (method === "turn/steer") {
          return Promise.resolve({ turnId: "turn-live" });
        }
        return Promise.resolve({});
      },
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      await structuredSession.steerTurn("still steering", { model: "gpt-5.4", effort: "low" });
    } finally {
      warn.mockRestore();
    }

    expect(requests.map((request) => request.method)).toEqual([
      "thread/settings/update",
      "turn/steer",
    ]);
  });

  it("steerTurn with no active turn routes through startTurn", async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const structuredSession = makeStructuredSession(requests);

    await structuredSession.steerTurn("hello", { model: "gpt-5.4" });

    expect(requests.map((request) => request.method)).toEqual(["turn/start"]);
  });

  it("keeps goal slash-commands on the goal dispatch path when steering", async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const structuredSession = makeStructuredSession(requests);
    dispatchNotification(structuredSession, {
      jsonrpc: "2.0",
      method: "turn/started",
      params: {
        threadId: "provider-thread",
        turn: { id: "turn-live", threadId: "provider-thread" },
      },
    });

    await structuredSession.steerTurn("/goal pause", { model: "gpt-5.4" });

    expect(requests).toEqual([
      { method: "thread/goal/set", params: { threadId: "provider-thread", status: "paused" } },
    ]);
    expect(requests.map((request) => request.method)).not.toContain("turn/steer");
  });

  it("keeps /goal <objective> working until the model turn completes", async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const structuredSession = makeStructuredSession(requests);
    const runtimeEvents: RuntimeEvent[] = [];
    const updates: unknown[] = [];
    (structuredSession as unknown as Record<string, unknown>)["listener"] = {
      onRuntimeEvent: (event: RuntimeEvent) => runtimeEvents.push(event),
      onUpdate: (update: unknown) => updates.push(update),
    };
    (structuredSession as unknown as Record<string, unknown>)["rpc"] = {
      request: async (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params });
        dispatchNotification(structuredSession, {
          jsonrpc: "2.0",
          method: "turn/started",
          params: {
            threadId: "provider-thread",
            turn: { id: "goal-turn", threadId: "provider-thread" },
          },
        });
        return {};
      },
    };

    await structuredSession.startTurn("/goal ship unified GUI goal support", { model: "gpt-5.4" });

    expect(requests).toEqual([
      {
        method: "thread/goal/set",
        params: {
          threadId: "provider-thread",
          objective: "ship unified GUI goal support",
          status: "active",
        },
      },
    ]);
    // The goal item itself is produced by the canonical mapper from the
    // `thread/goal/updated` notification. Only the user message is emitted
    // locally — the turn lifecycle comes from the server's own `turn/started`
    // for the auto-started goal turn, so nothing local can be orphaned.
    expect(runtimeEvents.map((event) => event.type)).toEqual([
      "item.started",
      "item.completed",
      "turn.started",
    ]);
    expect(updates.at(-1)).toEqual({ status: "working", attention: "working" });
  });

  it("does not settle /goal <objective> before a delayed model turn starts", async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const structuredSession = makeStructuredSession(requests);
    const runtimeEvents: RuntimeEvent[] = [];
    const updates: unknown[] = [];
    (structuredSession as unknown as Record<string, unknown>)["listener"] = {
      onRuntimeEvent: (event: RuntimeEvent) => runtimeEvents.push(event),
      onUpdate: (update: unknown) => updates.push(update),
    };

    await structuredSession.startTurn("/goal continue when idle", { model: "gpt-5.4" });

    expect(runtimeEvents).not.toContainEqual(expect.objectContaining({ type: "turn.completed" }));
    expect(updates).not.toContainEqual({ status: "idle", attention: "none" });
  });

  it("clears an existing goal before /goal replaces it", async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const structuredSession = makeStructuredSession(requests);
    dispatchNotification(structuredSession, {
      jsonrpc: "2.0",
      method: "thread/goal/updated",
      params: {
        threadId: "provider-thread",
        turnId: null,
        goal: {
          threadId: "provider-thread",
          objective: "previous goal",
          status: "active",
          tokenBudget: null,
          tokensUsed: 7_900_000,
          timeUsedSeconds: 29_580,
          createdAt: 1778570000,
          updatedAt: 1778599580,
        },
      },
    });

    await structuredSession.startTurn("/goal start fresh", { model: "gpt-5.4" });

    expect(requests).toEqual([
      {
        method: "thread/goal/clear",
        params: { threadId: "provider-thread" },
      },
      {
        method: "thread/goal/set",
        params: {
          threadId: "provider-thread",
          objective: "start fresh",
          status: "active",
        },
      },
    ]);
  });

  it("settles /goal <objective> when Codex does not start a model turn", async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const structuredSession = makeStructuredSession(requests);
    const runtimeEvents: RuntimeEvent[] = [];
    const updates: unknown[] = [];
    (structuredSession as unknown as Record<string, unknown>)["listener"] = {
      onRuntimeEvent: (event: RuntimeEvent) => runtimeEvents.push(event),
      onUpdate: (update: unknown) => updates.push(update),
    };

    await structuredSession.startTurn("/goal plan without continuing", {
      model: "gpt-5.4",
      mode: "plan",
    });

    // No local turn lifecycle is emitted for a goal command without a model
    // turn — a locally-minted turn.started would be orphaned.
    expect(runtimeEvents.map((event) => event.type)).toEqual(["item.started", "item.completed"]);
    expect(updates.at(-1)).toEqual({ status: "idle", attention: "none" });
  });

  it("rejects a failed goal RPC without reporting admission or emitting a duplicate error", async () => {
    const structuredSession = makeStructuredSession([]);
    const events: RuntimeEvent[] = [];
    (structuredSession as unknown as Record<string, unknown>)["listener"] = {
      onRuntimeEvent: (event: RuntimeEvent) => events.push(event),
      onUpdate: () => {},
    };
    (structuredSession as unknown as Record<string, unknown>)["rpc"] = {
      claimThread: () => {},
      ownsThread: () => true,
      request: async () => {
        throw new Error("goal rejected");
      },
    };
    const submitted = vi.fn<() => void>();
    await expect(
      structuredSession.startTurn("/goal reject", { model: "gpt-5.4" }, undefined, {
        onPromptSubmitted: submitted,
      }),
    ).rejects.toThrow("goal rejected");
    expect(submitted).not.toHaveBeenCalled();
    expect(events.filter((event) => event.type === "error")).toEqual([]);
  });

  it("does not force idle when a goal command runs while a turn is still active", async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const structuredSession = makeStructuredSession(requests);
    const runtimeEvents: RuntimeEvent[] = [];
    const updates: unknown[] = [];
    (structuredSession as unknown as Record<string, unknown>)["listener"] = {
      onRuntimeEvent: (event: RuntimeEvent) => runtimeEvents.push(event),
      onUpdate: (update: unknown) => updates.push(update),
    };

    // A goal turn is already running when the user runs /goal pause.
    dispatchNotification(structuredSession, {
      jsonrpc: "2.0",
      method: "turn/started",
      params: {
        threadId: "provider-thread",
        turn: { id: "goal-turn", threadId: "provider-thread" },
      },
    });
    updates.length = 0;

    await structuredSession.startTurn("/goal pause", { model: "gpt-5.4" });

    expect(requests).toEqual([
      { method: "thread/goal/set", params: { threadId: "provider-thread", status: "paused" } },
    ]);
    // Status must stay working: the goal turn is still running, and a forced
    // idle would close the visible turn while the agent keeps streaming.
    expect(updates).toEqual([]);
    expect(runtimeEvents.filter((event) => event.type === "turn.completed")).toEqual([]);
  });

  it("maps /goal clear to thread/goal/clear", async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const structuredSession = makeStructuredSession(requests);

    await structuredSession.startTurn("/goal clear", { model: "gpt-5.4" });

    expect(requests).toEqual([
      {
        method: "thread/goal/clear",
        params: { threadId: "provider-thread" },
      },
    ]);
  });

  it("does not carry a pending interrupt past a goal command without a model turn", async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const structuredSession = makeStructuredSession(requests);
    let resolveGoalClear!: () => void;
    (structuredSession as unknown as Record<string, unknown>)["rpc"] = {
      claimThread: () => {},
      ownsThread: () => true,
      request: (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params });
        if (method === "thread/goal/clear") {
          return new Promise<void>((resolve) => {
            resolveGoalClear = resolve;
          });
        }
        if (method === "turn/start") {
          return Promise.resolve({ turn: { id: "turn-2", items: [], status: "inProgress" } });
        }
        return Promise.resolve({});
      },
    };

    const goalTurn = structuredSession.startTurn("/goal clear", { model: "gpt-5.4" });
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    await structuredSession.interruptTurn();
    resolveGoalClear();
    await goalTurn;

    await structuredSession.startTurn("next", { model: "gpt-5.4" });

    expect(requests.map((request) => request.method)).toEqual(["thread/goal/clear", "turn/start"]);
  });

  it("maps /goal pause and /goal resume to thread/goal/set status changes", async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const structuredSession = makeStructuredSession(requests);

    await structuredSession.startTurn("/goal pause", { model: "gpt-5.4" });
    await structuredSession.startTurn("/goal resume", { model: "gpt-5.4" });

    expect(requests).toEqual([
      {
        method: "thread/goal/set",
        params: { threadId: "provider-thread", status: "paused" },
      },
      {
        method: "thread/goal/set",
        params: { threadId: "provider-thread", status: "active" },
      },
    ]);
  });

  it("controls a goal directly through the app-server lifecycle", async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const structuredSession = makeStructuredSession(requests);

    await structuredSession.controlGoal({ action: "pause" });
    await structuredSession.controlGoal({ action: "resume" });
    await structuredSession.controlGoal({ action: "edit", objective: "ship edited goal" });
    await structuredSession.controlGoal({ action: "clear" });

    expect(requests).toEqual([
      {
        method: "thread/goal/set",
        params: { threadId: "provider-thread", status: "paused" },
      },
      {
        method: "thread/goal/set",
        params: { threadId: "provider-thread", status: "active" },
      },
      {
        method: "thread/goal/set",
        params: {
          threadId: "provider-thread",
          objective: "ship edited goal",
          status: "active",
        },
      },
      {
        method: "thread/goal/clear",
        params: { threadId: "provider-thread" },
      },
    ]);
  });

  it("hydrates the current goal when resuming a Codex thread", async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const structuredSession = makeStructuredSession(requests);
    const runtimeEvents: RuntimeEvent[] = [];
    structuredSession.setListener({
      onClose: () => {},
      onError: () => {},
      onUpdate: () => {},
      onRuntimeEvent: (event) => runtimeEvents.push(event),
    });
    (structuredSession as unknown as Record<string, unknown>)["rpc"] = {
      claimThread: () => {},
      request: async (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params });
        if (method === "thread/goal/get") {
          return {
            goal: {
              threadId: "provider-thread",
              objective: "finish resumed goal",
              status: "paused",
              tokenBudget: null,
              tokensUsed: 42,
              timeUsedSeconds: 8,
              createdAt: 1778570000,
              updatedAt: 1778570008,
            },
          };
        }
        if (method === "thread/read") {
          return { thread: { id: "provider-thread", status: { type: "idle" } } };
        }
        return {};
      },
    };

    await structuredSession.openThread(
      { model: "gpt-5.4" },
      {
        providerSessionId: "provider-thread",
        discoveredAt: "2026-05-10T12:00:00.000Z",
      },
    );

    expect(requests.slice(0, 2)).toEqual([
      expect.objectContaining({ method: "thread/resume" }),
      {
        method: "thread/goal/get",
        params: { threadId: "provider-thread" },
      },
    ]);
    expect(runtimeEvents[0]).toMatchObject({
      type: "item.started",
      itemType: "goal",
      payload: {
        objective: "finish resumed goal",
        status: "paused",
        availableActions: ["edit", "resume", "clear"],
      },
    });
  });

  it("treats /goal with no args as a no-op acknowledgement", async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const structuredSession = makeStructuredSession(requests);

    await structuredSession.startTurn("/goal", { model: "gpt-5.4" });

    expect(requests).toEqual([]);
  });

  it("surfaces Codex app-server commands as slash commands during initialize", async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const structuredSession = makeStructuredSession(requests);
    const updates: unknown[] = [];
    (structuredSession as unknown as Record<string, unknown>)["listener"] = {
      onUpdate: (update: unknown) => updates.push(update),
    };
    (structuredSession as unknown as Record<string, unknown>)["rpc"] = {
      request: async (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params });
        return {
          commands: [
            {
              name: "review",
              description: "Review changes",
              argumentHint: "<scope>",
            },
          ],
        };
      },
      notify: () => {},
    };

    await (structuredSession as unknown as { initialize(): Promise<void> }).initialize();

    expect(requests[0]).toMatchObject({
      method: "initialize",
      params: {
        capabilities: { experimentalApi: true, requestAttestation: false },
      },
    });
    expect(updates).toContainEqual(
      expect.objectContaining({
        slashCommands: [
          {
            id: "review",
            label: "review — Review changes",
            description: "Review changes",
            argumentHint: "<scope>",
          },
        ],
      }),
    );
  });

  it("starts turns without reloading launch-time MCP servers", async () => {
    const requests: CodexRequestRecord[] = [];
    const structuredSession = makeStructuredSession(requests);
    (structuredSession as unknown as Record<string, unknown>)["rpc"] = {
      claimThread: () => {},
      request: async (
        method: string,
        params: Record<string, unknown> | null,
        timeoutMs?: number,
      ) => {
        requests.push({
          method,
          params,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        });
        if (method === "thread/start") {
          return { thread: { id: "provider-thread" } };
        }
        return {};
      },
      notify: () => {},
    };

    await structuredSession.openThread({ model: "gpt-5.5" });

    expect(requests).toEqual([expect.objectContaining({ method: "thread/start" })]);

    await structuredSession.startTurn("hello", { model: "gpt-5.5" });
    await structuredSession.startTurn("continue", { model: "gpt-5.5" });

    expect(requests).toEqual([
      expect.objectContaining({ method: "thread/start" }),
      expect.objectContaining({ method: "turn/start" }),
      expect.objectContaining({ method: "turn/start" }),
    ]);
    expect(requests.map((request) => request.method)).not.toContain("config/mcpServer/reload");
  });

  it("wires RPC notifications and transport lifecycle callbacks into the session", () => {
    const session = createSessionShell();
    let rpcListener: CodexAppServerRpcListener | undefined;
    const handleNotification =
      vi.fn<(method: string, params: Record<string, unknown> | undefined) => void>();
    const emitRuntimeEvents = vi.fn<(events: RuntimeEvent[]) => void>();
    const logCodexEventDebug = vi.fn<(direction: string, payload: unknown) => void>();
    const onClose = vi.fn<() => void>();
    const onError = vi.fn<(message: string) => void>();
    session["rpc"] = {
      setListener: (listener: CodexAppServerRpcListener) => {
        rpcListener = listener;
      },
    };
    session["isDisposed"] = false;
    session["handleNotification"] = handleNotification;
    session["emitRuntimeEvents"] = emitRuntimeEvents;
    session["logCodexEventDebug"] = logCodexEventDebug;
    session["listener"] = { onClose, onError };

    (session["attachRpcHandlers"] as () => void).call(session);
    if (!rpcListener) throw new Error("RPC listener was not attached.");

    rpcListener.onNotification("turn/started", { threadId: "provider-thread" });
    rpcListener.onRuntimeEvents([{ type: "error", threadId: "local-thread", message: "boom" }]);
    rpcListener.onDebug?.("transport", { event: "close" });
    rpcListener.onClose();
    rpcListener.onError(new Error("stdio failed"));

    expect(handleNotification).toHaveBeenCalledWith("turn/started", {
      threadId: "provider-thread",
    });
    expect(emitRuntimeEvents).toHaveBeenCalledWith([
      { type: "error", threadId: "local-thread", message: "boom" },
    ]);
    expect(logCodexEventDebug).toHaveBeenCalledWith("transport", { event: "close" });
    expect(onClose).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledExactlyOnceWith("Codex app-server connection failed.");

    session["isDisposed"] = true;
    rpcListener.onClose();
    rpcListener.onError(new Error("ignored after dispose"));
    expect(onClose).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledTimes(1);
  });

  function makeNotificationSession(): {
    onMessage: (message: unknown) => void;
    runtimeEvents: RuntimeEvent[];
    updates: Array<Record<string, unknown>>;
  } {
    const session = createSessionShell();
    const runtimeEvents: RuntimeEvent[] = [];
    const updates: Array<Record<string, unknown>> = [];
    session["threadId"] = "local-thread";
    session["remoteThreadId"] = "provider-thread";
    session["isDisposed"] = false;
    session["currentThreadStatus"] = { type: "idle" };
    session["seenErrorMessages"] = new Set<string>();
    session["activeTurnIds"] = new Set<string>();
    session["interruptedTurnIds"] = new Set<string>();
    session["interruptRequestedTurnIds"] = new Set<string>();
    session["interruptedTurnCleanupRuns"] = new Set<string>();
    session["activeInterruptRequests"] = 0;
    session["resumeActiveStatusSuppressionUntil"] = new Map();
    session["bufferedRuntimeEvents"] = [];
    const subAgentRouter = new CodexSubAgentRouter("local-thread");
    subAgentRouter.setDefaultModelSettings("gpt-5.6-sol", "medium");
    session["subAgentRouter"] = subAgentRouter;
    session["listener"] = {
      onRuntimeEvent: (event: RuntimeEvent) => runtimeEvents.push(event),
      onUpdate: (update: Record<string, unknown>) => updates.push(update),
    };
    const structuredSession = session as unknown as CodexStructuredSession;
    return {
      onMessage: (message) => dispatchNotification(structuredSession, message),
      runtimeEvents,
      updates,
    };
  }

  it("does not settle idle while a concurrent sibling turn is still running", () => {
    const { onMessage, runtimeEvents, updates } = makeNotificationSession();

    onMessage({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: "provider-thread", turn: { id: "turn-a", status: "inProgress" } },
    });
    onMessage({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: "provider-thread", turn: { id: "turn-b", status: "inProgress" } },
    });
    updates.length = 0;

    // The server accepts concurrent turn/starts; the first completion (e.g.
    // the auto-compact task's turn) must not settle the visible turn.
    onMessage({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: {
        threadId: "provider-thread",
        turn: { id: "turn-a", status: "completed", items: [] },
      },
    });

    expect(updates).toEqual([]);
    const completed = runtimeEvents.filter((event) => event.type === "turn.completed");
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ turnId: "turn-a", state: "completed" });

    // The surviving turn keeps streaming items with mapper state intact.
    onMessage({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "provider-thread",
        turnId: "turn-b",
        item: { id: "msg-b", type: "agentMessage", text: "" },
      },
    });
    onMessage({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: {
        threadId: "provider-thread",
        turnId: "turn-b",
        itemId: "msg-b",
        delta: "partial answer",
      },
    });
    // A late completion for an already-completed turn id must not settle the
    // thread while turn-b is live either.
    onMessage({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: {
        threadId: "provider-thread",
        turn: { id: "turn-a", status: "completed", items: [] },
      },
    });
    expect(updates).toEqual([]);

    // The final completion settles the thread idle.
    onMessage({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: {
        threadId: "provider-thread",
        turn: { id: "turn-b", status: "completed", items: [] },
      },
    });
    expect(updates).toContainEqual({ status: "idle", attention: "none" });
  });

  it("keeps a background command live while completing thoughts after overlapping turns", () => {
    const { onMessage, runtimeEvents, updates } = makeNotificationSession();
    const notify = (method: string, params: Record<string, unknown>) =>
      onMessage({ jsonrpc: "2.0", method, params: { threadId: "provider-thread", ...params } });

    notify("turn/started", { turn: { id: "turn-a", status: "inProgress" } });
    notify("turn/started", { turn: { id: "turn-b", status: "inProgress" } });
    notify("item/started", {
      turnId: "turn-b",
      item: { id: "thought-b", type: "reasoning" },
    });
    notify("item/started", {
      turnId: "turn-b",
      item: { id: "command-b", type: "commandExecution", command: "long-running-command" },
    });
    const started = runtimeEvents.filter((event) => event.type === "item.started");
    expect(started.map((event) => event.itemType)).toEqual(["reasoning", "command_execution"]);
    const thoughtId = started[0]!.itemId;
    const commandId = started[1]!.itemId;
    updates.length = 0;

    notify("turn/completed", { turn: { id: "turn-a", status: "completed" } });
    // A duplicate stale completion must also leave the surviving turn alone.
    notify("turn/completed", { turn: { id: "turn-a", status: "completed" } });
    expect(runtimeEvents.filter((event) => event.type === "item.completed")).toEqual([]);
    expect(updates).toEqual([]);
    notify("item/reasoning/summaryTextDelta", {
      turnId: "turn-b",
      itemId: "thought-b",
      delta: "Still checking",
    });
    expect(runtimeEvents.at(-1)).toMatchObject({
      type: "content.delta",
      itemId: thoughtId,
      stream: "reasoning_text",
      delta: "Still checking",
    });

    notify("turn/completed", { turn: { id: "turn-b", status: "completed" } });
    expect(runtimeEvents.filter((event) => event.type === "item.completed")).toEqual([
      { type: "item.completed", threadId: "local-thread", itemId: thoughtId },
    ]);

    notify("item/commandExecution/outputDelta", { itemId: "command-b", delta: "late output" });
    expect(runtimeEvents.at(-1)).toEqual({
      type: "content.delta",
      threadId: "local-thread",
      itemId: commandId,
      stream: "command_output",
      delta: "late output",
    });
    notify("item/completed", {
      item: { id: "command-b", type: "commandExecution", status: "completed", exitCode: 0 },
    });
    expect(runtimeEvents.at(-1)).toMatchObject({
      type: "item.completed",
      itemId: commandId,
      payload: { status: "success", exitCode: 0 },
    });
    expect(runtimeEvents.filter((event) => event.type === "item.started")).toHaveLength(2);
  });

  it("settles idle on a server-authoritative idle status even if a completion was missed", () => {
    const { onMessage, updates } = makeNotificationSession();

    onMessage({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: "provider-thread", turn: { id: "stuck-turn", status: "inProgress" } },
    });
    updates.length = 0;

    onMessage({
      jsonrpc: "2.0",
      method: "thread/status/changed",
      params: { threadId: "provider-thread", status: { type: "idle" } },
    });

    expect(updates).toContainEqual({ status: "idle", attention: "none" });
  });

  it("renders contextCompaction as a ContextCompaction row across its internal turn", () => {
    const { onMessage, runtimeEvents } = makeNotificationSession();

    onMessage({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "provider-thread",
        turnId: "turn-compact",
        item: { id: "compact-1", type: "contextCompaction" },
      },
    });
    // The internal compaction turn settles before the item completes.
    onMessage({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "provider-thread", turn: { id: "turn-compact", status: "completed" } },
    });
    onMessage({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "provider-thread",
        turnId: "turn-compact",
        item: { id: "compact-1", type: "contextCompaction" },
      },
    });

    const itemEvents = runtimeEvents.filter((event) => event.type.startsWith("item."));
    expect(itemEvents).toHaveLength(2);
    const [started, completed] = itemEvents;
    expect(started).toMatchObject({
      type: "item.started",
      itemType: "tool_call",
      payload: { name: "ContextCompaction", status: "running" },
    });
    expect(completed).toMatchObject({
      type: "item.completed",
      itemId: (started as Extract<RuntimeEvent, { type: "item.started" }>).itemId,
      payload: { name: "ContextCompaction", status: "success" },
    });
  });

  it("synthesizes one completed ContextCompaction row when the start was missed", () => {
    const { onMessage, runtimeEvents } = makeNotificationSession();
    onMessage({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "provider-thread",
        turnId: "turn-a",
        item: { id: "compact-2", type: "contextCompaction" },
      },
    });

    const itemEvents = runtimeEvents.filter((event) => event.type.startsWith("item."));
    expect(itemEvents.map((event) => event.type)).toEqual(["item.started", "item.completed"]);
    expect(itemEvents[1]).toMatchObject({ payload: { name: "ContextCompaction" } });
  });

  it("skips internal sleep items without synthesizing rows", () => {
    const { onMessage, runtimeEvents } = makeNotificationSession();
    onMessage({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "provider-thread",
        turnId: "turn-a",
        item: { id: "sleep-1", type: "sleep", durationMs: 30_000 },
      },
    });

    expect(runtimeEvents.filter((event) => event.type.startsWith("item."))).toEqual([]);
  });

  it("keeps Codex child-thread messages out of the main timeline", () => {
    const { onMessage, runtimeEvents } = makeNotificationSession();
    onMessage({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "provider-thread",
        turnId: "main-turn",
        item: {
          id: "collab-1",
          type: "collabAgentToolCall",
          tool: "spawnAgent",
          status: "inProgress",
          senderThreadId: "provider-thread",
          receiverThreadIds: ["child-thread"],
          prompt: "Inspect the protocol",
          model: "gpt-5.4-mini",
          reasoningEffort: "high",
          agentsStates: { "child-thread": { status: "running", message: null } },
        },
      },
    });
    const parent = runtimeEvents.find(
      (event): event is Extract<RuntimeEvent, { type: "item.started" }> =>
        event.type === "item.started" && event.itemType === "tool_call",
    );
    expect(parent?.payload).toMatchObject({
      isSubAgent: true,
      progress: { model: "gpt-5.4-mini", effort: "high" },
    });

    onMessage({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "child-thread",
        turnId: "child-turn",
        item: { id: "child-message", type: "agentMessage", text: "Child-only message" },
      },
    });

    expect(runtimeEvents).toContainEqual(
      expect.objectContaining({
        type: "item.started",
        itemType: "assistant_message",
        parentItemId: parent?.itemId,
      }),
    );
    expect(
      runtimeEvents
        .filter(
          (event): event is Extract<RuntimeEvent, { type: "item.started" }> =>
            event.type === "item.started" && event.itemType === "assistant_message",
        )
        .every((event) => event.parentItemId === parent?.itemId),
    ).toBe(true);
  });

  it("builds Codex subagents from activity events and hides wait coordination", () => {
    const { onMessage, runtimeEvents } = makeNotificationSession();

    onMessage({
      jsonrpc: "2.0",
      method: "thread/started",
      params: {
        thread: {
          id: "child-thread",
          parentThreadId: "provider-thread",
          status: { type: "active", activeFlags: [] },
        },
      },
    });
    onMessage({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "child-thread",
        turnId: "child-turn",
        item: { id: "child-message", type: "agentMessage", text: "Found a race." },
      },
    });
    onMessage({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "provider-thread",
        turnId: "main-turn",
        item: {
          id: "spawn-activity",
          type: "subAgentActivity",
          kind: "started",
          agentThreadId: "child-thread",
          agentPath: "/root/game_logic",
        },
      },
    });
    onMessage({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "provider-thread",
        turnId: "main-turn",
        item: {
          id: "wait-call",
          type: "collabAgentToolCall",
          tool: "wait",
          status: "completed",
          senderThreadId: "provider-thread",
          agentsStates: {},
        },
      },
    });

    const parent = runtimeEvents.find(
      (event): event is Extract<RuntimeEvent, { type: "item.started" }> =>
        event.type === "item.started" &&
        event.itemType === "tool_call" &&
        (event.payload as ToolCallPayload | undefined)?.isSubAgent === true,
    );
    expect(parent?.payload).toMatchObject({
      name: "spawnAgent",
      args: { description: "game logic", receiverThreadIds: ["child-thread"] },
      progress: {
        description: "game logic",
        model: "gpt-5.6-sol",
        effort: "medium",
      },
    });
    expect(runtimeEvents).toContainEqual(
      expect.objectContaining({
        type: "item.started",
        itemType: "assistant_message",
        parentItemId: parent?.itemId,
      }),
    );
    expect(runtimeEvents).not.toContainEqual(
      expect.objectContaining({
        payload: expect.objectContaining({ name: "wait" }),
      }),
    );
  });

  it("explains a resume refused because another Codex app holds the session", async () => {
    const session = createSessionShell();
    session["threadId"] = "local-thread";
    session["remoteThreadId"] = undefined;
    session["launchOptions"] = {};
    session["activated"] = true;
    session["isDisposed"] = false;
    session["resumeActiveStatusSuppressionUntil"] = new Map();
    const requests: string[] = [];
    session["rpc"] = {
      claimThread: () => {},
      request: async (method: string) => {
        requests.push(method);
        if (method === "thread/resume") {
          throw new Error(
            "failed to acquire thread writer lock: thread 01a0 already has an active writer",
          );
        }
        return {};
      },
    };

    const error = await (session as unknown as CodexStructuredSession)
      .openThread(
        { model: "gpt-5.4" },
        { providerSessionId: "01a0", discoveredAt: "2026-05-10T12:00:00.000Z" },
      )
      .catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(DiagnosticError);
    expect(error).toMatchObject({
      message: expect.stringMatching(/open in another Codex app/u),
      diagnostic: {
        failureClass: "expected-operational",
        domain: "codex.acp",
        errorClass: "session-in-use",
      },
    });
    expect(classifySupervisorIpcFailure(error, "startThread")).toMatchObject({
      failureClass: "expected-operational",
      treatment: "drop",
      domain: "codex.acp",
      errorClass: "session-in-use",
    });
    // Unlike a missing thread, a held lock must not fall back to a fresh thread:
    // that would silently start the conversation over.
    expect(requests).toEqual(["thread/resume"]);
  });

  it("keeps an unrelated Codex resume failure reportable", async () => {
    const session = createSessionShell();
    session["threadId"] = "local-thread";
    session["remoteThreadId"] = undefined;
    session["launchOptions"] = {};
    session["activated"] = true;
    session["isDisposed"] = false;
    session["resumeActiveStatusSuppressionUntil"] = new Map();
    const cause = new Error("unexpected resume failure");
    session["rpc"] = {
      claimThread: () => {},
      request: async (method: string) => {
        if (method === "thread/resume") throw cause;
        return {};
      },
    };

    const error = await (session as unknown as CodexStructuredSession)
      .openThread(
        { model: "gpt-5.4" },
        { providerSessionId: "01a0", discoveredAt: "2026-05-10T12:00:00.000Z" },
      )
      .catch((failure: unknown) => failure);
    expect(error).toBe(cause);
    expect(classifySupervisorIpcFailure(error, "startThread")).toMatchObject({
      failureClass: "unknown",
      treatment: "capture",
    });
  });

  it("does not surface resume-time active status as new work", async () => {
    const session = createSessionShell();
    const updates: StructuredSessionUpdate[] = [];
    const runtimeEvents: RuntimeEvent[] = [];
    const requests: CodexRequestRecord[] = [];
    const onMessage = (message: unknown) =>
      dispatchNotification(session as unknown as CodexStructuredSession, message);
    let resolveThreadRead: (value: unknown) => void = () => {};
    const threadRead = new Promise<unknown>((resolve) => {
      resolveThreadRead = resolve;
    });

    session["threadId"] = "local-thread";
    session["remoteThreadId"] = undefined;
    session["launchOptions"] = {};
    session["activated"] = true;
    session["isDisposed"] = false;
    session["currentThreadStatus"] = { type: "idle" };
    session["seenErrorMessages"] = new Set<string>();
    session["activeTurnIds"] = new Set<string>();
    session["interruptedTurnIds"] = new Set<string>();
    session["interruptRequestedTurnIds"] = new Set<string>();
    session["interruptedTurnCleanupRuns"] = new Set<string>();
    session["activeInterruptRequests"] = 0;
    session["bufferedRuntimeEvents"] = [];
    session["resumeActiveStatusSuppressionUntil"] = new Map();
    session["rpc"] = {
      claimThread: () => {},
      request: async (method: string, params: Record<string, unknown>, timeoutMs?: number) => {
        requests.push({
          method,
          params,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        });
        if (method === "thread/resume") {
          onMessage({
            jsonrpc: "2.0",
            method: "thread/started",
            params: {
              thread: {
                id: "provider-thread",
                status: { type: "active", activeFlags: [] },
              },
            },
          });
          return {};
        }
        if (method === "thread/read") {
          return threadRead;
        }
        return {};
      },
    };

    const opened = (session as unknown as CodexStructuredSession).openThread(
      { model: "gpt-5.4" },
      {
        providerSessionId: "provider-thread",
        discoveredAt: "2026-05-10T12:00:00.000Z",
      },
    );
    (session as unknown as CodexStructuredSession).setListener({
      onClose: () => {},
      onError: () => {},
      onUpdate: (update) => updates.push(update),
      onRuntimeEvent: (event) => runtimeEvents.push(event),
    });

    let ready = false;
    void opened.then(() => {
      ready = true;
    });
    await vi.waitFor(() =>
      expect(requests.map((request) => request.method)).toContain("thread/read"),
    );
    expect(ready).toBe(false);

    expect(updates).toEqual([]);

    onMessage?.({
      jsonrpc: "2.0",
      method: "turn/started",
      params: {
        threadId: "provider-thread",
        turn: { id: "old-turn", threadId: "provider-thread" },
      },
    });
    onMessage?.({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "provider-thread",
        item: {
          id: "old-assistant",
          type: "assistant_message",
          text: "history",
        },
      },
    });

    resolveThreadRead({ thread: { status: { type: "idle" } } });
    await opened;
    expect(ready).toBe(true);

    onMessage?.({
      jsonrpc: "2.0",
      method: "thread/started",
      params: {
        thread: {
          id: "provider-thread",
          status: { type: "active", activeFlags: [] },
        },
      },
    });
    onMessage?.({
      jsonrpc: "2.0",
      method: "turn/started",
      params: {
        threadId: "provider-thread",
        turn: { id: "late-old-turn", threadId: "provider-thread" },
      },
    });

    expect(requests.map((request) => request.method)).toContain("thread/read");
    expect(runtimeEvents).toEqual([]);
    expect(updates).not.toContainEqual(
      expect.objectContaining({
        status: "working",
        attention: "working",
      }),
    );
  });

  it("keeps live status on lifecycle notifications instead of startup thread/read", async () => {
    const session = createSessionShell();
    const updates: StructuredSessionUpdate[] = [];
    const runtimeEvents: RuntimeEvent[] = [];
    const requests: CodexRequestRecord[] = [];
    const onMessage = (message: unknown) =>
      dispatchNotification(session as unknown as CodexStructuredSession, message);
    let resolveTurnStart: (value: unknown) => void = () => {};
    const turnStart = new Promise<unknown>((resolve) => {
      resolveTurnStart = resolve;
    });

    session["threadId"] = "local-thread";
    session["remoteThreadId"] = "provider-thread";
    session["isDisposed"] = false;
    session["currentThreadStatus"] = { type: "idle" };
    session["seenErrorMessages"] = new Set<string>();
    session["activeTurnIds"] = new Set<string>();
    session["interruptedTurnIds"] = new Set<string>();
    session["interruptRequestedTurnIds"] = new Set<string>();
    session["interruptedTurnCleanupRuns"] = new Set<string>();
    session["activeInterruptRequests"] = 0;
    session["bufferedRuntimeEvents"] = [];
    session["resumeActiveStatusSuppressionUntil"] = new Map();
    session["rpc"] = {
      request: async (method: string, params: Record<string, unknown>, timeoutMs?: number) => {
        requests.push({
          method,
          params,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        });
        if (method === "turn/start") {
          return turnStart;
        }
        return {};
      },
    };

    (session as unknown as CodexStructuredSession).setListener({
      onClose: () => {},
      onError: () => {},
      onUpdate: (update) => updates.push(update),
      onRuntimeEvent: (event) => runtimeEvents.push(event),
    });

    onMessage?.({
      jsonrpc: "2.0",
      method: "thread/started",
      params: {
        thread: {
          id: "provider-thread",
          status: { type: "idle" },
        },
      },
    });

    expect(updates).toEqual([]);
    expect(requests).toEqual([]);

    const initialTurn = (session as unknown as CodexStructuredSession).startTurn("hi", {
      model: "gpt-5.4",
    });
    await Promise.resolve();

    expect(updates.at(-1)).toEqual({ status: "working", attention: "working" });
    expect(requests.map((request) => request.method)).toEqual(["turn/start"]);

    resolveTurnStart({ turn: { id: "turn-1", status: "inProgress" } });
    await initialTurn;

    onMessage?.({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: {
        threadId: "provider-thread",
        turn: { id: "turn-1", status: "completed" },
      },
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(requests.map((request) => request.method)).toEqual(["turn/start"]);
    expect(runtimeEvents).toContainEqual({
      type: "turn.completed",
      threadId: "local-thread",
      turnId: "turn-1",
      state: "completed",
    });
    expect(updates.at(-1)).toEqual({ status: "idle", attention: "none" });
  });

  it("emits completion idle even when a status idle already arrived", () => {
    const session = createSessionShell();
    const updates: StructuredSessionUpdate[] = [];
    const runtimeEvents: RuntimeEvent[] = [];
    const onMessage = (message: unknown) =>
      dispatchNotification(session as unknown as CodexStructuredSession, message);

    session["threadId"] = "local-thread";
    session["remoteThreadId"] = "provider-thread";
    session["isDisposed"] = false;
    session["currentThreadStatus"] = { type: "active", activeFlags: [] };
    session["seenErrorMessages"] = new Set<string>();
    session["activeTurnIds"] = new Set<string>();
    session["interruptedTurnIds"] = new Set<string>();
    session["interruptRequestedTurnIds"] = new Set<string>();
    session["interruptedTurnCleanupRuns"] = new Set<string>();
    session["activeInterruptRequests"] = 0;
    session["bufferedRuntimeEvents"] = [];
    session["resumeActiveStatusSuppressionUntil"] = new Map();
    session["listener"] = {
      onClose: () => {},
      onError: () => {},
      onUpdate: (update: StructuredSessionUpdate) => updates.push(update),
      onRuntimeEvent: (event: RuntimeEvent) => runtimeEvents.push(event),
    };

    onMessage?.({
      jsonrpc: "2.0",
      method: "thread/status/changed",
      params: { threadId: "provider-thread", status: { type: "idle" } },
    });
    onMessage?.({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: {
        threadId: "provider-thread",
        turn: { id: "turn-1", status: "completed" },
      },
    });

    expect(runtimeEvents).toContainEqual({
      type: "turn.completed",
      threadId: "local-thread",
      turnId: "turn-1",
      state: "completed",
    });
    expect(updates).toEqual([
      { status: "idle", attention: "none" },
      { status: "idle", attention: "none" },
    ]);
  });

  it("emits completion idle for Codex turn completion notifications without params", () => {
    const session = createSessionShell();
    const updates: StructuredSessionUpdate[] = [];
    const onMessage = (message: unknown) =>
      dispatchNotification(session as unknown as CodexStructuredSession, message);

    session["threadId"] = "local-thread";
    session["remoteThreadId"] = "provider-thread";
    session["isDisposed"] = false;
    session["currentThreadStatus"] = { type: "active", activeFlags: [] };
    session["seenErrorMessages"] = new Set<string>();
    session["activeTurnIds"] = new Set<string>();
    session["interruptedTurnIds"] = new Set<string>();
    session["interruptRequestedTurnIds"] = new Set<string>();
    session["interruptedTurnCleanupRuns"] = new Set<string>();
    session["activeInterruptRequests"] = 0;
    session["bufferedRuntimeEvents"] = [];
    session["resumeActiveStatusSuppressionUntil"] = new Map();
    session["listener"] = {
      onClose: () => {},
      onError: () => {},
      onUpdate: (update: StructuredSessionUpdate) => updates.push(update),
      onRuntimeEvent: () => {},
    };

    onMessage?.({
      jsonrpc: "2.0",
      method: "turn/completed",
    });

    expect(updates).toEqual([{ status: "idle", attention: "none" }]);
  });

  it("collapses a single usage-limit failure into one error event", () => {
    vi.useFakeTimers();
    try {
      const { onMessage, runtimeEvents } = makeNotificationSession();
      const usageLimit =
        "Error running remote compact task You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits.";

      // Observed ordering: the bare systemError status change lands first, then
      // Codex reports the real reason via turn/completed(failed) and a
      // duplicate thread/error notification. The specific message must preempt
      // the generic system-error fallback, and the duplicate must be dropped.
      onMessage({
        jsonrpc: "2.0",
        method: "thread/status/changed",
        params: { threadId: "provider-thread", status: { type: "systemError" } },
      });
      onMessage({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: {
          threadId: "provider-thread",
          turn: { id: "turn-1", status: "failed", error: { message: usageLimit } },
        },
      });
      onMessage({
        jsonrpc: "2.0",
        method: "thread/error",
        params: { message: usageLimit },
      });

      vi.advanceTimersByTime(1000);

      expect(runtimeEvents.filter((event) => event.type === "error")).toEqual([
        { type: "error", threadId: "local-thread", message: usageLimit },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("still surfaces the generic system-error fallback when no specific error follows", () => {
    vi.useFakeTimers();
    try {
      const { onMessage, runtimeEvents } = makeNotificationSession();

      onMessage({
        jsonrpc: "2.0",
        method: "thread/status/changed",
        params: { threadId: "provider-thread", status: { type: "systemError" } },
      });

      // The fallback is deferred — nothing is emitted synchronously.
      expect(runtimeEvents.filter((event) => event.type === "error")).toEqual([]);

      vi.advanceTimersByTime(1000);

      expect(runtimeEvents.filter((event) => event.type === "error")).toEqual([
        {
          type: "error",
          threadId: "local-thread",
          message:
            "Codex reported a system error. The session may be out of usage or otherwise unable to continue.",
        },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("mapCodexSlashCommands", () => {
  it("retains built-in terminal commands when the probe reports only skills", () => {
    const skill = { id: "review-code", label: "Review code", section: "skills" as const };
    const commands = probeResultToCapabilityPartial({ slashCommands: [skill] }).slashCommands;
    expect(commands).toContainEqual(skill);
    expect(commands?.map((command) => command.id)).toEqual(
      expect.arrayContaining(["status", "model", "daybreak"]),
    );
    expect(commands?.map((command) => command.id)).not.toContain("personality");
  });

  it("uses an authoritative probed terminal catalog without adding fallback commands", () => {
    const commands = [{ id: "native-command", label: "Native command" }];
    expect(probeResultToCapabilityPartial({ slashCommands: commands }).slashCommands).toEqual(
      commands,
    );
  });

  it("keeps built-in Codex 0.167 slash commands available and drops retired commands", () => {
    const ids = codexDefaultCapabilities.slashCommands?.map((cmd) => cmd.id) ?? [];
    expect(ids).toEqual(
      expect.arrayContaining([
        "status",
        "model",
        "presets",
        "daybreak",
        "review",
        "compact",
        "permissions",
        "agents",
        "subagents",
        "voice",
        "worktree",
        "memories",
      ]),
    );
    expect(ids).not.toContain("personality");
    expect(ids).not.toContain("sandbox-add-read-dir");
    expect(ids).not.toContain("fast");
    expect(ids).not.toContain("agent");
  });

  it("advertises 272k, 400k, and 1M context windows with a 400k default", () => {
    expect(codexDefaultCapabilities.defaultContextSize).toBe("400k");
    expect(codexDefaultCapabilities.contextSizes?.map((size) => size.id)).toEqual([
      "272k",
      "400k",
      "1m",
    ]);
  });

  it("normalizes Codex app-server command metadata", () => {
    expect(
      mapCodexSlashCommands([
        { name: "review", description: "Review changes", argumentHint: " <scope> " },
        { id: "  " },
      ]),
    ).toEqual([
      {
        id: "review",
        label: "review — Review changes",
        description: "Review changes",
        argumentHint: "<scope>",
      },
    ]);
  });
});

describe("Codex skills", () => {
  it("normalizes enabled app-server skills into composer commands", () => {
    const result = {
      data: [
        {
          skills: [
            {
              name: "review-code",
              path: "/home/me/.agents/skills/review-code/SKILL.md",
              shortDescription: "Review a patch",
              enabled: true,
              scope: "repo",
            },
            {
              name: "disabled-skill",
              path: "/tmp/disabled/SKILL.md",
              enabled: false,
            },
          ],
        },
      ],
    };
    expect(mapCodexSkillsToSlashCommands(result)).toEqual([
      {
        id: "review-code",
        label: "review-code — Review a patch",
        description: "Review a patch",
        section: "skills",
        skillName: "review-code",
        skillPath: "/home/me/.agents/skills/review-code/SKILL.md",
        skillInvocation: "$review-code",
        skillProvider: "Codex",
        skillScope: "project",
      },
    ]);
    expect(mapCodexDisabledSkillNames(result)).toEqual(["disabled-skill"]);
  });

  it("sends structured skill input without duplicating its display invocation", () => {
    expect(
      buildCodexTurnInput("$review-code focus on security", [
        {
          kind: "skill",
          name: "review-code",
          path: "/home/me/.agents/skills/review-code/SKILL.md",
          invocation: "$review-code",
          provider: "Codex",
          scope: "global",
        },
        { kind: "text", content: " focus on security" },
      ]),
    ).toEqual([
      {
        type: "skill",
        name: "review-code",
        path: "/home/me/.agents/skills/review-code/SKILL.md",
      },
      { type: "text", text: "focus on security", text_elements: [] },
    ]);
  });

  it("keeps diff comments in the text sent alongside a structured skill", () => {
    expect(
      buildCodexTurnInput("$review-code", [
        {
          kind: "skill",
          name: "review-code",
          path: "/home/me/.agents/skills/review-code/SKILL.md",
          invocation: "$review-code",
          provider: "Codex",
          scope: "global",
        },
        { kind: "text", content: "\n\n" },
        {
          kind: "diff_comment",
          path: "src/app.ts",
          lineNumber: 42,
          side: "new",
          staged: false,
          body: "Handle the empty state.",
        },
      ]),
    ).toEqual([
      {
        type: "skill",
        name: "review-code",
        path: "/home/me/.agents/skills/review-code/SKILL.md",
      },
      {
        type: "text",
        text: "Review comment on src/app.ts:+42 (unstaged):\nHandle the empty state.",
        text_elements: [],
      },
    ]);
  });

  it("keeps an MCP mention directive in the text when a skill segment is also present", () => {
    expect(
      buildCodexTurnInput("$review-code @Browser check the page", [
        {
          kind: "skill",
          name: "review-code",
          path: "/home/me/.agents/skills/review-code/SKILL.md",
          invocation: "$review-code",
          provider: "Codex",
          scope: "global",
        },
        { kind: "text", content: " " },
        { kind: "mcp", id: "browser", name: "Browser" },
        { kind: "text", content: " check the page" },
      ]),
    ).toEqual([
      {
        type: "skill",
        name: "review-code",
        path: "/home/me/.agents/skills/review-code/SKILL.md",
      },
      { type: "text", text: "@Browser check the page", text_elements: [] },
    ]);
  });
});

describe("mapCodexRequirements", () => {
  it("offers the restored untrusted approval policy by default", () => {
    // Current Codex releases accept `untrusted` again (live probe: thread/start
    // succeeds), so the composer must not hide the capability.
    expect(mapCodexRequirements(null).approvalPolicies?.map((policy) => policy.id)).toEqual([
      "on-request",
      "never",
      "untrusted",
    ]);
  });

  it("still labels a managed requirement that explicitly allows a policy", () => {
    expect(
      mapCodexRequirements({ allowedApprovalPolicies: ["on-request", "untrusted"] })
        .approvalPolicies,
    ).toEqual([
      { id: "on-request", label: "On Request" },
      { id: "untrusted", label: "Untrusted" },
    ]);
  });
});

describe("parseCodexLoginStatusOutput", () => {
  it("extracts the login method when Codex reports it", () => {
    expect(parseCodexLoginStatusOutput("Logged in using ChatGPT")).toEqual({
      authState: "authenticated",
      providerMetadata: {
        authMethod: "ChatGPT",
      },
    });
  });

  // A confirmed "Not logged in" CLI message must report `missing`, not
  // `unknown` — the composer's Sign-in dock gate is `authState === "missing"`,
  // so reporting `unknown` here would hide the dock until the user hit a
  // runtime 401.
  it("reports missing when Codex explicitly says the user is not logged in", () => {
    expect(parseCodexLoginStatusOutput("Not logged in")).toEqual({ authState: "missing" });
  });
});

describe("createCodexAdapter buildAcpLogoutCommand", () => {
  it("returns `codex logout` so the Settings logout button can drive it", async () => {
    const adapter = createCodexAdapter();
    const command = await adapter.buildAcpLogoutCommand?.();
    expect(command).toBeDefined();
    const args = command?.args ?? [];
    // Include the resolved command itself: when the binary resolves to an
    // absolute path it is direct-spawned (`command` = /…/codex, `args` =
    // ["logout"]); when unresolved it is shell-wrapped (`exec 'codex' 'logout'`
    // lives in args). Inspecting both keeps the assertion correct either way.
    const rendered = args.includes("-EncodedCommand")
      ? Buffer.from(args.at(-1) ?? "", "base64").toString("utf16le")
      : `${command?.command ?? ""} ${args.join(" ")}`;
    expect(rendered).toMatch(/codex/i);
    expect(rendered).toContain("logout");
  });
});

describe("createCodexAdapter pluginLaunchExtras", () => {
  it("points CODEX_HOME at the private WSL home once the home is resolved", async () => {
    const distro = `PoracodeCodexHome${process.pid}`;
    clearExecutablePathCache();
    primeWslLaunchEnvironment(distro, { shellPath: "/bin/bash", home: "/home/probe" });

    const extras = await createCodexAdapter().pluginLaunchExtras?.({
      envKind: "wsl",
      wslDistro: distro,
    });

    expect(extras?.env?.CODEX_HOME).toBe("/home/probe/.poracode/agent-plugins/codex/home");
  });

  it("never pins an empty CODEX_HOME when the WSL home cannot be resolved", async () => {
    const distro = `PoracodeCodexCold${process.pid}`;
    clearExecutablePathCache();

    const extras = await createCodexAdapter().pluginLaunchExtras?.({
      envKind: "wsl",
      wslDistro: distro,
    });

    expect(extras?.env?.CODEX_HOME).toBeUndefined();
  });
});

function oscTitle(text: string, code: 0 | 1 | 2 = 0): OscTitle {
  return { code, text };
}

describe("createCodexAdapter handleOscTitle", () => {
  const adapter = createCodexAdapter();

  it("maps braille-prefixed titles to working (Codex spinner glyphs)", () => {
    expect(adapter.handleOscTitle?.(oscTitle("⠋ Working (5s • esc to interrupt)"))).toEqual({
      status: "working",
      attention: "working",
      corroborated: true,
    });
    expect(adapter.handleOscTitle?.(oscTitle("⠸ Thinking"))).toEqual({
      status: "working",
      attention: "working",
      corroborated: true,
    });
  });

  it("accepts any glyph in the braille range (U+2800–U+28FF)", () => {
    for (const glyph of ["⠀", "⠁", "⠂", "⠐", "⣾", "⣿"]) {
      expect(adapter.handleOscTitle?.(oscTitle(`${glyph} anything`))?.status).toBe("working");
    }
  });

  it("returns null for the idle title with no spinner prefix", () => {
    expect(adapter.handleOscTitle?.(oscTitle("codex"))).toBeNull();
    expect(adapter.handleOscTitle?.(oscTitle("Codex"))).toBeNull();
  });

  it("returns null when the braille glyph is not leading", () => {
    // A braille glyph mid-string is not Codex's working spinner — don't match.
    expect(adapter.handleOscTitle?.(oscTitle("codex ⠸"))).toBeNull();
  });

  it("returns null for OSC 1 (icon name) with a plain app name", () => {
    expect(adapter.handleOscTitle?.(oscTitle("codex", 1))).toBeNull();
  });
});

function osc(body: string, title = ""): OscNotification {
  return { code: 9, title, body, payload: undefined };
}

describe("createCodexAdapter handleOscNotification", () => {
  const adapter = createCodexAdapter();

  it("maps approval notifications to needs_approval", () => {
    expect(adapter.handleOscNotification?.(osc("approval-requested"))).toEqual({
      status: "needs_approval",
      attention: "needs_approval",
      corroborated: true,
    });
  });

  it("maps agent-turn-complete to idle", () => {
    expect(adapter.handleOscNotification?.(osc("agent-turn-complete"))).toEqual({
      status: "idle",
      attention: "none",
      corroborated: true,
    });
  });

  it("maps generic turn complete phrasing to idle", () => {
    expect(adapter.handleOscNotification?.(osc("Turn complete"))).toEqual({
      status: "idle",
      attention: "none",
      corroborated: true,
    });
  });

  it("maps plan-mode prompt OSC notify to needs_approval", () => {
    // Codex emits OSC 9 with body "Plan mode prompt: <title>" when it has
    // presented a plan and is waiting on the user to approve / edit / reject.
    expect(adapter.handleOscNotification?.(osc("Plan mode prompt: Plan Target"))).toEqual({
      status: "needs_approval",
      attention: "needs_approval",
      corroborated: true,
    });
  });

  it("maps non-approval OSC notify (notify-as-turn-complete) to idle", () => {
    // Codex 0.122+ emits OSC 9 per Growl/notify semantics: the body is the
    // assistant's response text (e.g. "Hi."), not a lifecycle keyword. Any
    // such notification corresponds to turn-complete → idle.
    expect(adapter.handleOscNotification?.(osc("Hi."))).toEqual({
      status: "idle",
      attention: "none",
      corroborated: true,
    });
    expect(adapter.handleOscNotification?.(osc("Hi! What should we work on?"))).toEqual({
      status: "idle",
      attention: "none",
      corroborated: true,
    });
  });

  it("returns null for empty OSC bodies", () => {
    expect(adapter.handleOscNotification?.(osc(""))).toBeNull();
  });

  it("maps status from JSON payload slugs in OSC body", () => {
    const n9: OscNotification = {
      code: 9,
      title: "",
      body: '{"type":"agent_turn_complete","v":1}',
      payload: { type: "agent_turn_complete", v: 1 },
    };
    expect(adapter.handleOscNotification?.(n9)).toEqual({
      status: "idle",
      attention: "none",
      corroborated: true,
    });
    const nOk: OscNotification = {
      code: 9,
      title: "",
      body: '{"event":"exec_approval_requested"}',
      payload: { event: "exec_approval_requested" },
    };
    expect(adapter.handleOscNotification?.(nOk)?.status).toBe("needs_approval");
  });
});

describe("codexIntentFor", () => {
  it("maps hook events to Poracode intents", () => {
    expect(codexIntentFor("SessionStart", { hook_event_name: "SessionStart" }, false)).toBe(
      "session.started",
    );
    expect(codexIntentFor("UserPromptSubmit", { hook_event_name: "UserPromptSubmit" }, false)).toBe(
      "session.turn_started",
    );
    expect(
      codexIntentFor("PermissionRequest", { hook_event_name: "PermissionRequest" }, false),
    ).toBe("session.needs_approval");
    expect(codexIntentFor("Stop", { hook_event_name: "Stop" }, false)).toBe(
      "session.turn_finished",
    );
    expect(codexIntentFor("PreToolUse", { hook_event_name: "PreToolUse" }, false)).toBeUndefined();
    expect(codexIntentFor("PreToolUse", { hook_event_name: "PreToolUse" }, true)).toBe(
      "session.turn_started",
    );
  });
});

describe("mapCodexModels", () => {
  it("promotes GPT-5.5 to the Codex default model when available", () => {
    expect(
      mapCodexModels([
        {
          id: "gpt-5.4",
          model: "gpt-5.4",
          displayName: "gpt-5.4",
          hidden: false,
          isDefault: true,
          defaultReasoningEffort: "medium",
          supportedReasoningEfforts: [
            { reasoningEffort: "low", description: "Low" },
            { reasoningEffort: "medium", description: "Medium" },
          ],
        },
        {
          id: "gpt-5.5",
          model: "gpt-5.5",
          displayName: "gpt-5.5",
          hidden: false,
          isDefault: false,
          defaultReasoningEffort: "medium",
          supportedReasoningEfforts: [
            { reasoningEffort: "medium", description: "Medium" },
            { reasoningEffort: "high", description: "High" },
          ],
        },
      ]),
    ).toMatchObject({
      models: [
        { id: "gpt-5.5", label: "5.5" },
        { id: "gpt-5.4", label: "5.4" },
      ],
      defaultEffort: "high",
    });
  });

  it("prefers high as the default effort when the default model supports it", () => {
    expect(
      mapCodexModels([
        {
          id: "gpt-5.4",
          model: "gpt-5.4",
          displayName: "gpt-5.4",
          hidden: false,
          isDefault: true,
          defaultReasoningEffort: "medium",
          supportedReasoningEfforts: [
            { reasoningEffort: "low", description: "Low" },
            { reasoningEffort: "medium", description: "Medium" },
            { reasoningEffort: "high", description: "High" },
          ],
        },
      ]),
    ).toMatchObject({
      defaultEffort: "high",
      efforts: ["low", "medium", "high"],
    });
  });

  it("advertises Fast only for models whose additionalSpeedTiers include 'fast'", () => {
    const result = mapCodexModels([
      {
        id: "gpt-5.5",
        model: "gpt-5.5",
        displayName: "gpt-5.5",
        hidden: false,
        isDefault: false,
        defaultReasoningEffort: "medium",
        supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Medium" }],
        additionalSpeedTiers: ["fast"],
        serviceTiers: [{ id: "priority" }],
      },
      {
        id: "gpt-5.4",
        model: "gpt-5.4",
        displayName: "gpt-5.4",
        hidden: false,
        isDefault: true,
        defaultReasoningEffort: "medium",
        supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Medium" }],
        additionalSpeedTiers: ["fast"],
        serviceTiers: [{ id: "priority" }],
      },
      {
        id: "gpt-5.4-mini",
        model: "gpt-5.4-mini",
        displayName: "gpt-5.4-mini",
        hidden: false,
        isDefault: false,
        defaultReasoningEffort: "medium",
        supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Medium" }],
        additionalSpeedTiers: [],
        serviceTiers: [],
      },
      {
        id: "gpt-5.3-codex-spark",
        model: "gpt-5.3-codex-spark",
        displayName: "gpt-5.3-codex-spark",
        hidden: false,
        isDefault: false,
        defaultReasoningEffort: "medium",
        supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Medium" }],
        additionalSpeedTiers: [],
        serviceTiers: [],
      },
    ]);
    expect(result.fastModels).toEqual(["gpt-5.5", "gpt-5.4"]);
  });

  it("treats every visible model as fast-capable when the CLI omits tier fields", () => {
    const result = mapCodexModels([
      {
        id: "gpt-5.4",
        model: "gpt-5.4",
        displayName: "gpt-5.4",
        hidden: false,
        isDefault: true,
        defaultReasoningEffort: "medium",
        supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Medium" }],
      },
      {
        id: "gpt-5.4-mini",
        model: "gpt-5.4-mini",
        displayName: "gpt-5.4-mini",
        hidden: false,
        isDefault: false,
        defaultReasoningEffort: "medium",
        supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Medium" }],
      },
    ]);
    expect(result.fastModels).toEqual(["gpt-5.4", "gpt-5.4-mini"]);
  });

  it("falls back to serviceTiers presence when additionalSpeedTiers is missing", () => {
    const result = mapCodexModels([
      {
        id: "gpt-5.5",
        model: "gpt-5.5",
        displayName: "gpt-5.5",
        hidden: false,
        isDefault: true,
        defaultReasoningEffort: "medium",
        supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Medium" }],
        serviceTiers: [{ id: "priority" }],
      },
      {
        id: "gpt-5.4-mini",
        model: "gpt-5.4-mini",
        displayName: "gpt-5.4-mini",
        hidden: false,
        isDefault: false,
        defaultReasoningEffort: "medium",
        supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Medium" }],
        serviceTiers: [],
      },
    ]);
    expect(result.fastModels).toEqual(["gpt-5.5"]);
  });

  it("treats 'priority' in additionalSpeedTiers as fast-capable (renamed tier id)", () => {
    const result = mapCodexModels([
      {
        id: "gpt-5.6-sol",
        model: "gpt-5.6-sol",
        displayName: "gpt-5.6-sol",
        hidden: false,
        isDefault: true,
        defaultReasoningEffort: "medium",
        supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Medium" }],
        additionalSpeedTiers: ["priority"],
        serviceTiers: [{ id: "priority" }],
      },
      {
        id: "gpt-5.4-mini",
        model: "gpt-5.4-mini",
        displayName: "gpt-5.4-mini",
        hidden: false,
        isDefault: false,
        defaultReasoningEffort: "medium",
        supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Medium" }],
        additionalSpeedTiers: ["fast"],
        serviceTiers: [{ id: "fast" }],
      },
    ]);
    expect(result.fastModels).toEqual(["gpt-5.6-sol", "gpt-5.4-mini"]);
  });
});

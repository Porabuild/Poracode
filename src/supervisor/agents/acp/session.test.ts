import { makeConfigSyncSession, type TestableAcpSession } from "./sessionTestFixture";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RequestError,
  type RequestPermissionRequest,
  type SessionNotification,
} from "@agentclientprotocol/sdk/unstable";
import type { CreateStructuredSessionInput } from "../base";
import type { RuntimeEvent, ThreadConfig } from "@/shared/contracts";
import {
  isAcpHomeScopeLocation,
  resolveAcpGlobalSkillFallbackHostFsPath,
  resolveAcpReadableHostFsPath,
  resolveAcpResourcePath,
  resolveAcpWritableHostFsPath,
  rewriteLoadSessionError,
  toAcpResourceUri,
} from "./session";
import { shouldSpawnAcpSession } from "./sessionFactory";
import { ACP_INLINE_CONTENT_MAX_BYTES } from "./sessionContentBlocks";
import {
  createAcpPromptUsageSpentEvent,
  resolveAcpPromptFailureMessage,
  shouldEmitAcpPromptRpcErrorItem,
  type AcpPromptErrorReasonResolver,
} from "./sessionErrors";
import { bindNativeAcpTextReader } from "./sessionTextFileRead";
import { sliceTextFileContent } from "./sessionPaths";
import { withAcpCommandStatus } from "./canonicalMapping/commandStatus";
import { acpMcpServerName } from "../userMcp";

function makeInput(
  overrides: Partial<CreateStructuredSessionInput> = {},
): CreateStructuredSessionInput {
  return {
    threadId: "thread-1",
    projectLocation: { kind: "windows", path: "C:\\repo" },
    config: { model: "test-model" },
    ...overrides,
  };
}

/** Request ids are nonce-based and opaque, so tests read them from the emitted events. */
function openedRequestIds(onRuntimeEvent: { calls: unknown[][] }): string[] {
  return onRuntimeEvent.calls.flatMap(([event]) => {
    const opened = event as { type?: string; requestId?: string };
    return opened.type === "request.opened" && opened.requestId ? [opened.requestId] : [];
  });
}

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

describe("shouldSpawnAcpSession — shared resume/presentation gate for all ACP adapters", () => {
  it("skips spawn on terminal-mode resume (TUI re-attaches itself)", () => {
    expect(
      shouldSpawnAcpSession(
        makeInput({
          sessionRef: { providerSessionId: "ses_1", discoveredAt: new Date().toISOString() },
          presentationMode: "terminal",
        }),
      ),
    ).toBe(false);
  });

  it("skips spawn on resume when presentation mode is omitted (defaults to terminal behavior)", () => {
    expect(
      shouldSpawnAcpSession(
        makeInput({
          sessionRef: { providerSessionId: "ses_1", discoveredAt: new Date().toISOString() },
        }),
      ),
    ).toBe(false);
  });

  it("spawns on GUI resume so loadSession can re-attach the chat surface", () => {
    expect(
      shouldSpawnAcpSession(
        makeInput({
          sessionRef: { providerSessionId: "ses_1", discoveredAt: new Date().toISOString() },
          presentationMode: "gui",
        }),
      ),
    ).toBe(true);
  });

  it("spawns on a fresh launch in either presentation mode", () => {
    expect(shouldSpawnAcpSession(makeInput({ presentationMode: "gui" }))).toBe(true);
    expect(shouldSpawnAcpSession(makeInput({ presentationMode: "terminal" }))).toBe(true);
    expect(shouldSpawnAcpSession(makeInput())).toBe(true);
  });
});

describe("ACP async extension updates", () => {
  it.each(["disposed", "replaying"] as const)(
    "drops recovered updates when the session becomes %s before resolution",
    async (state) => {
      const { listener, session } = makeConfigSyncSession();
      let resolveUpdate!: (notification: SessionNotification) => void;
      const recovered = new Promise<SessionNotification>((resolve) => {
        resolveUpdate = resolve;
      });
      const internal = session as unknown as Record<string, unknown>;
      internal["extensionSessionUpdateTransform"] = () => recovered;

      (
        session as unknown as {
          handleExtNotification(method: string, params: Record<string, unknown>): void;
        }
      ).handleExtNotification("vendor/status", {});
      if (state === "disposed") internal["isDisposed"] = true;
      else internal["isReplayingHistory"] = true;

      resolveUpdate({
        sessionId: "session-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "late update" },
        },
      });
      await recovered;
      await Promise.resolve();

      expect(listener.onRuntimeEvent.calls).toEqual([]);
      expect(listener.onUpdate.calls).toEqual([]);
    },
  );
});

describe("ACP external session update sources", () => {
  it("acknowledges inherited context on live output before a cancelled prompt settles", async () => {
    const { connection, session } = makeConfigSyncSession();
    const internal = session as unknown as Record<string, unknown>;
    internal["replayHistoryUntil"] = 0;
    let rejectPrompt!: (error: Error) => void;
    connection.prompt.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        rejectPrompt = reject;
      }),
    );
    const admitted = vi.fn<() => void>();
    const turn = session.startTurn("continue fork", { model: "model-a" }, undefined, {
      onPromptSubmitted: admitted,
    });
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledOnce());
    expect(admitted).not.toHaveBeenCalled();
    const notification = {
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Reply" } },
    };
    internal["isReplayingHistory"] = true;
    session.handleSessionUpdate(notification);
    expect(admitted).not.toHaveBeenCalled();
    internal["isReplayingHistory"] = false;
    session.handleSessionUpdate(notification);
    expect(admitted).toHaveBeenCalledOnce();
    await session.interruptTurn();
    rejectPrompt(new Error("cancelled"));
    await turn;
    expect(admitted).toHaveBeenCalledOnce();
  });

  it("retains inherited context when the provider rejects the prompt before output", async () => {
    const { connection, session } = makeConfigSyncSession();
    connection.prompt.mockRejectedValueOnce(new Error("connection refused"));
    const admitted = vi.fn<() => void>();
    await session.startTurn("continue fork", { model: "model-a" }, undefined, {
      onPromptSubmitted: admitted,
    });
    expect(admitted).not.toHaveBeenCalled();
  });

  it("allows a source to defer a provider update and re-ingest it without recursion", () => {
    const { listener, session } = makeConfigSyncSession();
    const notification = {
      sessionId: "session-1",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Recovered child output" },
      },
    } as SessionNotification;
    const onSessionUpdate = vi.fn<(notification: SessionNotification) => boolean>(() => true);
    session.attachExternalSessionUpdateSource({
      onSessionUpdate,
      dispose: vi.fn<() => void>(),
    });

    session.handleSessionUpdate(notification);
    expect(onSessionUpdate).toHaveBeenCalledOnce();
    expect(listener.onRuntimeEvent.calls).toEqual([]);

    session.ingestExternalSessionUpdate(notification);
    expect(onSessionUpdate).toHaveBeenCalledOnce();
    expect(listener.onRuntimeEvent.calls).toContainEqual([
      expect.objectContaining({ type: "content.delta", delta: "Recovered child output" }),
    ]);
  });

  it("notifies sources when a prompt turn ends", async () => {
    const { session } = makeConfigSyncSession();
    const onTurnEnd = vi.fn<(state: "completed" | "cancelled" | "failed") => void>();
    session.attachExternalSessionUpdateSource({
      onSessionUpdate: () => undefined,
      onTurnEnd,
      dispose: () => {},
    });

    await session.startTurn("hello", { model: "model-a" });

    expect(onTurnEnd).toHaveBeenCalledWith("completed");
  });

  it("notifies sources with failed when the prompt rejects", async () => {
    const { connection, session } = makeConfigSyncSession();
    const onTurnEnd = vi.fn<(state: "completed" | "cancelled" | "failed") => void>();
    session.attachExternalSessionUpdateSource({
      onSessionUpdate: () => undefined,
      onTurnEnd,
      dispose: () => {},
    });

    connection.prompt.mockRejectedValueOnce(new Error("transport exploded"));
    await session.startTurn("hello", { model: "model-a" });

    expect(onTurnEnd).toHaveBeenCalledWith("failed");
  });

  it("tags a rejected prompt's error with the reason the provider resolver names", async () => {
    const { connection, listener, session } = makeConfigSyncSession();
    const error = new RequestError(-32603, "POST /generate → 401 error: Invalid token.", {
      status: 401,
    });
    const resolver = vi.fn<AcpPromptErrorReasonResolver>((candidate) =>
      candidate === error ? "auth_required" : undefined,
    );
    (session as unknown as Record<string, unknown>)["promptErrorReason"] = resolver;
    connection.prompt.mockRejectedValueOnce(error);

    await session.startTurn("hello", { model: "model-a" });

    expect(resolver).toHaveBeenCalledWith(error);
    expect(listener.onRuntimeEvent.calls).toContainEqual([
      {
        type: "error",
        threadId: "thread-1",
        message: "POST /generate → 401 error: Invalid token.",
        reason: "auth_required",
      },
    ]);
  });

  it("tags the ACP-standard auth_required prompt error without a provider resolver", async () => {
    const { connection, listener, session } = makeConfigSyncSession();
    connection.prompt.mockRejectedValueOnce(RequestError.authRequired());

    await session.startTurn("hello", { model: "model-a" });

    expect(listener.onRuntimeEvent.calls).toContainEqual([
      expect.objectContaining({ type: "error", reason: "auth_required" }),
    ]);
  });

  it("leaves other rejected prompts without a reason", async () => {
    const { connection, listener, session } = makeConfigSyncSession();
    connection.prompt.mockRejectedValueOnce(new Error("transport exploded"));

    await session.startTurn("hello", { model: "model-a" });

    expect(listener.onRuntimeEvent.calls).toContainEqual([
      {
        type: "error",
        threadId: "thread-1",
        message: "transport exploded",
      },
    ]);
  });

  it("signals turn end while the turn stays open awaiting detached subagent reports", async () => {
    const { connection, listener, session } = makeConfigSyncSession();
    let resolvePrompt!: (result: { stopReason: string }) => void;
    connection.prompt.mockReturnValueOnce(
      new Promise((resolve) => {
        resolvePrompt = resolve;
      }),
    );
    const onTurnEnd = vi.fn<(state: "completed" | "cancelled" | "failed") => void>();
    session.attachExternalSessionUpdateSource({
      onSessionUpdate: () => undefined,
      onTurnEnd,
      dispose: () => {},
    });

    const turn = session.startTurn("launch background research", { model: "model-a" });
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledOnce());
    session.handleSessionUpdate({
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "detached-agent",
        title: "Agent",
        status: "in_progress",
        rawInput: {
          _toolName: "task",
          subagent_type: "Explore",
          description: "Inspect mapping",
          background: true,
        },
      },
    });
    resolvePrompt({ stopReason: "end_turn" });
    await turn;

    // The agent's turn ended, sources heard it, and the runtime turn stays
    // open for the detached subagent's late report.
    expect(onTurnEnd).toHaveBeenCalledWith("completed");
    expect(listener.onRuntimeEvent.calls).not.toContainEqual([
      expect.objectContaining({ type: "turn.completed" }),
    ]);
  });

  it("passes heldForBackgroundWork when holding a turn via explicit hold or stderr signal", async () => {
    const onTurnEnd =
      vi.fn<
        (
          state: "completed" | "cancelled" | "failed",
          options?: { heldForBackgroundWork?: boolean },
        ) => void
      >();

    // 1. Provider-declared hold (`holdTurnForBackgroundWork`).
    const explicit = makeConfigSyncSession();
    explicit.session.attachExternalSessionUpdateSource({
      onSessionUpdate: () => undefined,
      onTurnEnd,
      dispose: () => {},
    });
    let resolveExplicit!: (result: { stopReason: string }) => void;
    explicit.connection.prompt.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveExplicit = resolve;
      }),
    );
    const t1 = explicit.session.startTurn("bg 1", { model: "model-a" });
    await vi.waitFor(() => expect(explicit.connection.prompt).toHaveBeenCalledOnce());
    expect(explicit.session.holdTurnForBackgroundWork()).toBe(true);
    expect(onTurnEnd).toHaveBeenCalledWith("completed", { heldForBackgroundWork: true });
    resolveExplicit({ stopReason: "end_turn" });
    await t1;

    // 2. Stderr background-wait signal.
    onTurnEnd.mockClear();
    const stderrHarness = makeConfigSyncSession({
      stderrTurnSignalParser: (line) => (line.trim() === "WAITING" ? "background-wait" : undefined),
    });
    stderrHarness.session.attachExternalSessionUpdateSource({
      onSessionUpdate: () => undefined,
      onTurnEnd,
      dispose: () => {},
    });
    let resolveStderr!: (result: { stopReason: string }) => void;
    stderrHarness.connection.prompt.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveStderr = resolve;
      }),
    );
    const t2 = stderrHarness.session.startTurn("bg 2", { model: "model-a" });
    await vi.waitFor(() => expect(stderrHarness.connection.prompt).toHaveBeenCalledOnce());
    stderrHarness.session.handleStderrTurnSignalLine("WAITING");
    expect(onTurnEnd).toHaveBeenCalledWith("completed", { heldForBackgroundWork: true });
    resolveStderr({ stopReason: "end_turn" });
    await t2;

    // 3. Normal non-held turn end still passes 1 argument ("completed").
    onTurnEnd.mockClear();
    explicit.connection.prompt.mockResolvedValueOnce({ stopReason: "end_turn" });
    await explicit.session.startTurn("normal", { model: "model-a" });
    expect(onTurnEnd).toHaveBeenCalledTimes(1);
    expect(onTurnEnd.mock.calls[0]).toEqual(["completed"]);
  });
});

describe("host service capability enforcement", () => {
  it("refuses filesystem and terminal operations when execution is outside the host", async () => {
    const { session, connection } = makeConfigSyncSession({
      fsTextCapability: false,
      terminalCapability: false,
    });
    await (session as unknown as { activate(): Promise<void> }).activate();
    expect(connection.initialize).toHaveBeenCalledWith(
      expect.objectContaining({
        clientCapabilities: expect.objectContaining({
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        }),
      }),
    );
    const internal = session as unknown as Record<string, (params: unknown) => unknown>;
    await expect(
      internal.handleReadTextFile!({ sessionId: "session-1", path: "C:\\repo\\fixture" }),
    ).rejects.toMatchObject({ code: -32601 });
    await expect(
      internal.handleWriteTextFile!({
        sessionId: "session-1",
        path: "C:\\repo\\fixture",
        content: "must not be written",
      }),
    ).rejects.toMatchObject({ code: -32601 });
    const terminalParams = {
      sessionId: "session-1",
      command: "must not execute",
      terminalId: "terminal-1",
    };
    await expect(internal.handleCreateTerminal!(terminalParams)).rejects.toMatchObject({
      code: -32601,
    });
    for (const method of [
      "handleTerminalOutput",
      "handleReleaseTerminal",
      "handleWaitForTerminalExit",
      "handleKillTerminal",
    ]) {
      expect(() => internal[method]!(terminalParams)).toThrow(RequestError);
    }
  });
});

describe("strict session configuration admission", () => {
  it("does not send a prompt after a rejected selection and publishes the confirmed config", async () => {
    const previous: ThreadConfig = {
      model: "model-a",
      effort: "low",
      mode: "agent",
      approvalPolicy: "default",
    };
    const { session, connection, listener } = makeConfigSyncSession({
      currentConfig: previous,
      behavior: { strictConfigSelection: true },
    });
    await expect(
      session.startTurn("must never reach the agent", { ...previous, model: "missing-model" }),
    ).rejects.toMatchObject({ name: "AcpConfigSelectionError" });
    expect(connection.prompt).not.toHaveBeenCalled();
    expect(connection.request).not.toHaveBeenCalled();
    expect(listener.onUpdate.calls).toContainEqual([expect.objectContaining({ config: previous })]);
  });
});

describe("resolveAcpPromptFailureMessage — prompt rejection after agent-surfaced errors", () => {
  it("prefers the usage-limit detail streamed in agent_message_chunk", () => {
    const usage =
      "You've reached your weekly standard usage limit (resets in 2 days).\nSwitch to Droid Core or enable Extra Usage to continue.";
    const out = resolveAcpPromptFailureMessage(
      RequestError.internalError({ details: "Internal error: Agent error" }),
      usage,
    );
    expect(out).toBe(usage);
  });

  it("falls back to the JSON-RPC error when no agent-surfaced message exists", () => {
    expect(
      resolveAcpPromptFailureMessage(RequestError.internalError({ details: "Agent error" })),
    ).toBe("Agent error");
  });

  it("uses provider details for a generic internal error", () => {
    expect(
      resolveAcpPromptFailureMessage(
        RequestError.internalError({ details: "401 invalid access token or token expired" }),
      ),
    ).toBe("401 invalid access token or token expired");
  });

  it("suppresses a generic Internal error row when usage detail was already streamed", () => {
    const usage = "Usage limit reached.";
    const transport = RequestError.internalError({ details: "Internal error: Agent error" });
    expect(shouldEmitAcpPromptRpcErrorItem(transport, usage)).toBe(false);
    expect(resolveAcpPromptFailureMessage(transport, usage)).toBe(usage);
  });

  it("still emits the RPC error row when no agent-surfaced message exists", () => {
    const transport = RequestError.internalError({ details: "Agent error" });
    expect(shouldEmitAcpPromptRpcErrorItem(transport, undefined)).toBe(true);
  });

  it("appends the re-auth hint to an MCP Unauthorized agent-surfaced failure", () => {
    const surfaced =
      'Agent execution error: MCP load failed for Vercel: calling "initialize": sending "initialize": Unauthorized';
    const out = resolveAcpPromptFailureMessage(
      RequestError.internalError({ details: "Internal error" }),
      surfaced,
    );
    expect(out.startsWith(surfaced)).toBe(true);
    expect(out).toContain('MCP server "Vercel" rejected its saved sign-in (HTTP 401)');
    expect(out).toContain("start a new thread");
  });

  it("appends a generic MCP re-auth hint when the server name is unknown", () => {
    const out = resolveAcpPromptFailureMessage(
      RequestError.internalError({ details: "MCP initialize failed: 401 Unauthorized" }),
    );
    expect(out).toContain("An MCP server rejected its saved sign-in (HTTP 401)");
  });

  it("leaves non-MCP failures without the re-auth hint", () => {
    const usage = "Usage limit reached.";
    expect(resolveAcpPromptFailureMessage(RequestError.internalError(), usage)).toBe(usage);
    expect(resolveAcpPromptFailureMessage(new Error("boom"))).toBe("boom");
  });
});

describe("ACP empty-response provider guard", () => {
  it("turns a provider-diagnosed empty end_turn into a visible failed turn", async () => {
    const { connection, listener, session } = makeConfigSyncSession();
    const resolver = vi.fn<(input: { stopReason: string; stderr: readonly string[] }) => Error>(
      () => new Error("credential file is locked"),
    );
    (session as unknown as Record<string, unknown>)["emptyResponseErrorResolver"] = resolver;
    connection.prompt.mockImplementationOnce(async () => {
      (session as unknown as Record<string, string[]>)["stderrChunks"]!.push(
        "EPERM rename kimi-code.json",
      );
      return { stopReason: "end_turn" };
    });

    await session.startTurn("hello", { model: "model-a" });

    expect(resolver).toHaveBeenCalledWith({
      stopReason: "end_turn",
      stderr: ["EPERM rename kimi-code.json"],
    });
    expect(listener.onUpdate.calls.at(-1)).toEqual([
      {
        status: "error",
        attention: "error",
        errorMessage: "credential file is locked",
      },
    ]);
    expect(listener.onRuntimeEvent.calls).toContainEqual([
      {
        type: "error",
        threadId: "thread-1",
        message: "credential file is locked",
      },
    ]);
    expect(listener.onRuntimeEvent.calls).toContainEqual([
      expect.objectContaining({ type: "turn.completed", state: "failed" }),
    ]);
  });

  it("does not invoke the guard after agent activity", async () => {
    const { connection, session } = makeConfigSyncSession();
    const resolver = vi.fn<(input: { stopReason: string; stderr: readonly string[] }) => Error>(
      () => new Error("unexpected"),
    );
    (session as unknown as Record<string, unknown>)["emptyResponseErrorResolver"] = resolver;
    connection.prompt.mockImplementationOnce(async () => {
      session.handleSessionUpdate({
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "hello" },
        },
      });
      return { stopReason: "end_turn" };
    });

    await session.startTurn("hello", { model: "model-a" });

    expect(resolver).not.toHaveBeenCalled();
  });
});

describe("ACP transport close lifecycle", () => {
  it("keeps an established session's nonzero exit reportable", () => {
    const { session } = makeConfigSyncSession();
    const internal = session as unknown as {
      isExpectedTransportExit(code: number | null): boolean;
    };

    expect(internal.isExpectedTransportExit(0)).toBe(true);
    expect(internal.isExpectedTransportExit(9)).toBe(false);
    expect(internal.isExpectedTransportExit(null)).toBe(false);

    (session as unknown as Record<string, unknown>)["isDisposed"] = true;
    expect(internal.isExpectedTransportExit(9)).toBe(true);
  });

  it("reports one root error and one derivative close", () => {
    const { listener, session } = makeConfigSyncSession();
    const internal = session as unknown as {
      reportTransportOutcome(message: string | undefined): void;
    };

    internal.reportTransportOutcome("ACP connection closed unexpectedly.");
    internal.reportTransportOutcome("duplicate");

    expect(listener.onError.calls).toEqual([["ACP connection closed unexpectedly."]]);
    expect(listener.onClose.calls).toHaveLength(1);
  });

  it("cancels pending requests when the transport closes", async () => {
    const { listener, session } = makeConfigSyncSession();
    const pending = session.handlePermissionRequest({
      sessionId: "session-1",
      toolCall: { toolCallId: "tool-1", title: "Run tests", kind: "execute" },
      options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }],
    });
    const requestId = openedRequestIds(listener.onRuntimeEvent)[0];
    listener.onRuntimeEvent.clear();
    const internal = session as unknown as {
      reportTransportOutcome(message: string | undefined): void;
    };

    internal.reportTransportOutcome("ACP connection closed unexpectedly.");

    await expect(pending).resolves.toEqual({ outcome: { outcome: "cancelled" } });
    expect(listener.onRuntimeEvent.calls).toEqual([
      [
        {
          type: "request.resolved",
          threadId: "thread-1",
          requestId,
          outcome: "cancelled",
        },
      ],
    ]);
  });

  it("treats a clean transport close as expected", () => {
    const { listener, session } = makeConfigSyncSession();
    const internal = session as unknown as {
      reportTransportOutcome(message: string | undefined): void;
    };

    internal.reportTransportOutcome(undefined);

    expect(listener.onError.calls).toEqual([]);
    expect(listener.onClose.calls).toHaveLength(1);
  });

  it("suppresses cancel rejection only after the close boundary won the race", async () => {
    const { connection, session } = makeConfigSyncSession();
    connection.cancel.mockRejectedValueOnce(new Error("ACP connection closed"));
    (session as unknown as Record<string, unknown>)["transportClosed"] = true;

    await expect(session.interruptTurn()).resolves.toBeUndefined();
  });
});

describe("ACP prompt-response usage → usage.spent", () => {
  it("counts separately declared per-call totals and keeps consumption out of context occupancy", async () => {
    const { connection, listener, session } = makeConfigSyncSession({
      behavior: { promptUsageCounterKind: "per-call", promptUsageReportsContext: false },
    });
    await session.openThread({ model: "model-a" });
    for (const totalTokens of [1200, 1200, 900]) {
      connection.prompt.mockResolvedValueOnce({
        stopReason: "end_turn",
        usage: { totalTokens },
      } as { stopReason: string });
      await session.startTurn("next", { model: "model-a" });
    }
    const spent = listener.onRuntimeEvent.calls
      .map(([event]) => event)
      .filter((event) => event.type === "usage.spent");
    expect(spent.map((event) => event.usage.counter)).toEqual([1200, 1200, 900]);
    expect(spent.every((event) => event.usage.counterKind === "per-call")).toBe(true);
    expect(new Set(spent.map((event) => event.usage.sampleId)).size).toBe(3);
    expect(
      spent.every(
        ({ usage }) => usage.turnId !== undefined && usage.sampleId.endsWith(usage.turnId),
      ),
    ).toBe(true);
    expect(
      listener.onRuntimeEvent.calls.some(
        ([event]) =>
          !!event &&
          typeof event === "object" &&
          "type" in event &&
          event.type === "context.updated",
      ),
    ).toBe(false);
  });

  it("emits cumulative usage.spent from a new session's prompt usage, fresh once", async () => {
    const { connection, listener, session } = makeConfigSyncSession();
    await session.openThread({ model: "model-a" });

    connection.prompt.mockResolvedValueOnce({
      stopReason: "end_turn",
      usage: { totalTokens: 1200, inputTokens: 1000, outputTokens: 200 },
    } as { stopReason: string });
    await session.startTurn("hello", { model: "model-a" });

    expect(listener.onRuntimeEvent.calls).toContainEqual([
      {
        type: "usage.spent",
        threadId: "thread-1",
        usage: {
          counterKind: "cumulative",
          counter: 1200,
          tokens: {
            input: 1000,
            output: 200,
            cacheRead: 0,
            cacheWrite: 0,
          },
          model: "model-a",
          scopeId: "session-1",
          epoch: 0,
          fresh: true,
          sampleId: "session-1:0:1200",
        },
      },
    ]);
    // The dock's context.updated is still emitted from the same payload.
    expect(listener.onRuntimeEvent.calls).toContainEqual([
      expect.objectContaining({ type: "context.updated" }),
    ]);

    // Second turn: same scope, `fresh` consumed by the first sample.
    connection.prompt.mockResolvedValueOnce({
      stopReason: "end_turn",
      usage: { totalTokens: 1500 },
    } as { stopReason: string });
    await session.startTurn("again", { model: "model-a" });

    expect(listener.onRuntimeEvent.calls).toContainEqual([
      {
        type: "usage.spent",
        threadId: "thread-1",
        usage: {
          counterKind: "cumulative",
          counter: 1500,
          model: "model-a",
          scopeId: "session-1",
          epoch: 0,
          sampleId: "session-1:0:1500",
        },
      },
    ]);
  });

  it("includes ACP usage categories only when they reconcile to totalTokens", () => {
    const scope = {
      scopeId: "session-1",
      epoch: 0,
      counterKind: "per-call" as const,
      sampleId: "acp-prompt-v1:session-1:0:turn-1",
    };

    // Standard ACP / Antigravity shape: outputTokens already includes thoughtTokens.
    expect(
      createAcpPromptUsageSpentEvent(
        "thread-1",
        {
          inputTokens: 891_788,
          outputTokens: 21_813,
          thoughtTokens: 8_704,
          cachedReadTokens: 2_016_794,
          cachedWriteTokens: 0,
          totalTokens: 2_930_395,
        },
        scope,
      ),
    ).toMatchObject({
      type: "usage.spent",
      usage: {
        counter: 2_930_395,
        tokens: {
          input: 891_788,
          output: 21_813,
          cacheRead: 2_016_794,
          cacheWrite: 0,
        },
      },
    });

    // Disjoint thoughtTokens shape: outputTokens + thoughtTokens reconciles to totalTokens.
    expect(
      createAcpPromptUsageSpentEvent(
        "thread-1",
        {
          inputTokens: 100,
          outputTokens: 20,
          thoughtTokens: 5,
          cachedReadTokens: 50,
          cachedWriteTokens: 0,
          totalTokens: 175,
        },
        scope,
      ),
    ).toMatchObject({
      type: "usage.spent",
      usage: {
        counter: 175,
        tokens: { input: 100, output: 25, cacheRead: 50, cacheWrite: 0 },
      },
    });

    // Inclusive-input convention: inputTokens includes cachedReadTokens, plus costUsd, custom cost hook, and model.
    expect(
      createAcpPromptUsageSpentEvent(
        "thread-1",
        {
          inputTokens: 1_000,
          outputTokens: 200,
          cachedReadTokens: 400,
          cachedWriteTokens: 0,
          totalTokens: 1_200,
          costUsd: 0.0025,
          model: "model-a",
        },
        scope,
      ),
    ).toMatchObject({
      type: "usage.spent",
      usage: {
        counter: 1_200,
        tokens: { input: 600, output: 200, cacheRead: 400, cacheWrite: 0 },
        cost: { amount: 0.0025, currency: "USD" },
        model: "model-a",
      },
    });
    expect(
      createAcpPromptUsageSpentEvent(
        "thread-1",
        { totalTokens: 500, customMicroUsd: 3_000 },
        {
          ...scope,
          model: "gemini-3.8-flash",
          promptUsageCost: (u) =>
            typeof u.customMicroUsd === "number"
              ? { amount: u.customMicroUsd / 1_000_000, currency: "USD" }
              : undefined,
        },
      ),
    ).toMatchObject({
      type: "usage.spent",
      usage: {
        counter: 500,
        cost: { amount: 0.003, currency: "USD" },
        model: "gemini-3.8-flash",
      },
    });
    // Explicit per-response usage.model takes precedence over the session-negotiated fallback.
    expect(
      createAcpPromptUsageSpentEvent(
        "thread-1",
        { totalTokens: 500, model: "grok-4.7" },
        { ...scope, model: "grok-4.6" },
      ),
    ).toMatchObject({
      type: "usage.spent",
      usage: { counter: 500, model: "grok-4.7" },
    });

    // Mismatched or malformed category fields stay omitted while preserving counter.
    for (const usage of [
      { inputTokens: 100, outputTokens: 20, totalTokens: 200 },
      { inputTokens: 100, outputTokens: 20, cachedReadTokens: -1, totalTokens: 120 },
      { inputTokens: 100, outputTokens: 20, totalTokens: 120.7 },
    ]) {
      const event = createAcpPromptUsageSpentEvent("thread-1", usage, scope);
      expect(event).toMatchObject({
        type: "usage.spent",
        usage: { counter: Math.trunc(usage.totalTokens) },
      });
      expect((event as { usage: Record<string, unknown> }).usage).not.toHaveProperty("tokens");
    }
  });

  it("marks resumed sessions non-fresh and emits nothing without prompt usage", async () => {
    const { connection, listener, session } = makeConfigSyncSession();
    await session.openThread(
      { model: "model-a" },
      { providerSessionId: "session-resume", discoveredAt: new Date().toISOString() },
    );

    connection.prompt.mockResolvedValueOnce({
      stopReason: "end_turn",
      usage: { totalTokens: 9000 },
    } as { stopReason: string });
    await session.startTurn("hello", { model: "model-a" });

    const spentEvents = () =>
      listener.onRuntimeEvent.calls
        .map(([event]) => event)
        .filter((event) => event.type === "usage.spent");
    expect(spentEvents()).toHaveLength(1);
    expect(spentEvents()[0]).toMatchObject({
      usage: {
        counterKind: "cumulative",
        counter: 9000,
        scopeId: "session-resume",
        epoch: 0,
        sampleId: "session-resume:0:9000",
      },
    });
    // Resumed scope: baseline-only first sample, no fresh flag.
    expect(spentEvents()[0]).not.toMatchObject({ usage: { fresh: true } });

    // Bridges without prompt-response usage emit no spend event at all.
    listener.onRuntimeEvent.clear();
    connection.prompt.mockResolvedValueOnce({ stopReason: "end_turn" });
    await session.startTurn("hello again", { model: "model-a" });
    expect(spentEvents()).toHaveLength(0);
  });
});

describe("rewriteLoadSessionError — user-facing copy for session/load failures", () => {
  it("rewrites a 'Session not found' invalidParams into resume-specific guidance", () => {
    const raw = RequestError.invalidParams({ message: 'Session "abc-123" not found' });
    const out = rewriteLoadSessionError(raw, "abc-123");
    expect(out.message).toBe(
      "This conversation can't be resumed — the agent no longer recognizes this session. Start a new thread to continue.",
    );
    expect((out as { cause?: unknown }).cause).toBe(raw);
  });

  it("includes the agent's error message verbatim for non-not-found failures", () => {
    const raw = RequestError.invalidParams({ message: "cwd does not match" });
    const out = rewriteLoadSessionError(raw, "ses-9");
    expect(out.message).toContain("cwd does not match");
    expect(out.message).toContain("Start a new thread");
  });

  it("falls back to the Error message when the error isn't a RequestError", () => {
    const out = rewriteLoadSessionError(new Error("stream closed"), "ses-9");
    expect(out.message).toContain("stream closed");
    expect(out.message).toContain("Start a new thread");
  });

  it("detects 'session ... not found' phrasing inside plain Error messages", () => {
    const out = rewriteLoadSessionError(new Error('session "ses-9" not found'), "ses-9");
    expect(out.message).toContain("can't be resumed");
    expect(out.message).not.toContain("ses-9");
  });
});

describe("ACP resource path helpers", () => {
  it("resolves repo-relative paths against the project root", () => {
    expect(
      resolveAcpResourcePath({ kind: "windows", path: "C:\\repo" }, ".agents/docs/ui-patterns.md"),
    ).toBe("C:\\repo\\.agents\\docs\\ui-patterns.md");
    expect(
      resolveAcpResourcePath(
        {
          kind: "wsl",
          distro: "Ubuntu",
          linuxPath: "/home/me/repo",
          uncPath: "\\\\wsl.localhost\\Ubuntu\\home\\me\\repo",
        },
        ".agents/docs/ui-patterns.md",
      ),
    ).toBe("/home/me/repo/.agents/docs/ui-patterns.md");
  });

  it("keeps Windows absolute image paths host-readable in WSL sessions", () => {
    expect(
      resolveAcpResourcePath(
        {
          kind: "wsl",
          distro: "Ubuntu",
          linuxPath: "/home/me/repo",
          uncPath: "\\\\wsl.localhost\\Ubuntu\\home\\me\\repo",
        },
        "C:\\Users\\me\\Pictures\\diagram.png",
      ),
    ).toBe("C:\\Users\\me\\Pictures\\diagram.png");
  });

  it.skipIf(process.platform !== "win32")(
    "builds ACP-safe file URIs for Windows relative paths",
    () => {
      // Legacy two-slash form: Gemini-CLI strips exactly "file://" and resolves
      // the remainder against the workspace cwd. The three-slash RFC form would
      // leave "/C:/..." and double the drive to "C:\C:\..." on Windows.
      expect(
        toAcpResourceUri({ kind: "windows", path: "C:\\repo" }, ".agents/docs/ui patterns.md"),
      ).toBe("file://C:/repo/.agents/docs/ui%20patterns.md");
    },
  );

  it.skipIf(process.platform !== "win32")(
    "Windows file URI survives Gemini-CLI's slice('file://') + path.resolve",
    async () => {
      const { win32 } = await import("node:path");
      const cwd = "C:\\Users\\me\\repo";
      const uri = toAcpResourceUri({ kind: "windows", path: cwd }, "README.md");
      const sliced = uri.slice("file://".length);
      expect(sliced).toBe("C:/Users/me/repo/README.md");
      expect(win32.resolve(cwd, sliced)).toBe("C:\\Users\\me\\repo\\README.md");
    },
  );

  it("builds ACP-safe file URIs for WSL relative paths", () => {
    expect(
      toAcpResourceUri(
        {
          kind: "wsl",
          distro: "Ubuntu",
          linuxPath: "/home/me/repo",
          uncPath: "\\\\wsl.localhost\\Ubuntu\\home\\me\\repo",
        },
        ".agents/docs/ui patterns.md",
      ),
    ).toBe("file:///home/me/repo/.agents/docs/ui%20patterns.md");
  });

  it("allows read-only access to user agent skill files outside a WSL project", () => {
    expect(
      resolveAcpReadableHostFsPath(
        {
          kind: "wsl",
          distro: "Ubuntu",
          linuxPath: "/home/me/repo",
          uncPath: "\\\\wsl.localhost\\Ubuntu\\home\\me\\repo",
        },
        "/home/me/.agents/skills/agent-browser/SKILL.md",
      ),
    ).toBe("\\\\wsl.localhost\\Ubuntu\\home\\me\\.agents\\skills\\agent-browser\\SKILL.md");
  });

  it("allows read-only access to Grok bundled and vendor skill files outside the project", () => {
    const grokBundled = "C:\\Users\\me\\.grok\\bundled\\skills\\review\\SKILL.md";
    const grokUser = "C:\\Users\\me\\.grok\\skills\\commit\\SKILL.md";
    const claude = "C:\\Users\\me\\.claude\\skills\\review\\SKILL.md";
    const cursor = "C:\\Users\\me\\.cursor\\skills\\review\\SKILL.md";
    expect(resolveAcpReadableHostFsPath(WINDOWS_LOCATION, grokBundled)).toBe(grokBundled);
    expect(resolveAcpReadableHostFsPath(WINDOWS_LOCATION, grokUser)).toBe(grokUser);
    expect(resolveAcpReadableHostFsPath(WINDOWS_LOCATION, claude)).toBe(claude);
    expect(resolveAcpReadableHostFsPath(WINDOWS_LOCATION, cursor)).toBe(cursor);
    expect(
      resolveAcpReadableHostFsPath(WSL_LOCATION, "/home/me/.grok/bundled/skills/review/SKILL.md"),
    ).toBe("\\\\wsl.localhost\\Ubuntu\\home\\me\\.grok\\bundled\\skills\\review\\SKILL.md");
    expect(() => resolveAcpWritableHostFsPath(WINDOWS_LOCATION, grokBundled)).toThrow(
      "Invalid params",
    );
    expect(() =>
      resolveAcpReadableHostFsPath(WINDOWS_LOCATION, "C:\\Users\\me\\.grok\\auth.json"),
    ).toThrow("Invalid params");
  });

  it("maps a missing project skill path to the matching user-global skill file", () => {
    expect(
      resolveAcpGlobalSkillFallbackHostFsPath(
        WSL_LOCATION,
        "/home/me/repo/.agents/skills/code-review/SKILL.md",
      ),
    ).toBe("\\\\wsl.localhost\\Ubuntu\\home\\me\\.agents\\skills\\code-review\\SKILL.md");
    expect(
      resolveAcpGlobalSkillFallbackHostFsPath(
        WSL_LOCATION,
        "/home/me/repo/.grok/skills/commit/SKILL.md",
      ),
    ).toBe("\\\\wsl.localhost\\Ubuntu\\home\\me\\.grok\\skills\\commit\\SKILL.md");
    expect(resolveAcpGlobalSkillFallbackHostFsPath(WSL_LOCATION, "/home/me/repo/src/main.ts")).toBe(
      undefined,
    );
    expect(
      resolveAcpGlobalSkillFallbackHostFsPath(
        WSL_LOCATION,
        "/home/me/.agents/skills/code-review/SKILL.md",
      ),
    ).toBe(undefined);
  });

  it("rejects user agent skill paths that escape through parent segments", () => {
    expect(() =>
      resolveAcpReadableHostFsPath(
        {
          kind: "wsl",
          distro: "Ubuntu",
          linuxPath: "/home/me/repo",
          uncPath: "\\\\wsl.localhost\\Ubuntu\\home\\me\\repo",
        },
        "/home/me/.agents/skills/../secret.txt",
      ),
    ).toThrow("Invalid params");
  });

  const WINDOWS_LOCATION = { kind: "windows", path: "C:\\repo" } as const;
  const WSL_LOCATION = {
    kind: "wsl",
    distro: "Ubuntu",
    linuxPath: "/home/me/repo",
    uncPath: "\\\\wsl.localhost\\Ubuntu\\home\\me\\repo",
  } as const;
  const KIMI_PLAN_WINDOWS = "C:\\Users\\me\\.kimi-code\\sessions\\ws\\sid\\agents\\a\\plans\\p.md";
  const KIMI_PLAN_LINUX = "/home/me/.kimi-code/sessions/ws/sid/agents/a/plans/p.md";

  it("allows read and write access to a declared agent home dir outside the project", () => {
    expect(resolveAcpReadableHostFsPath(WINDOWS_LOCATION, KIMI_PLAN_WINDOWS, [".kimi-code"])).toBe(
      KIMI_PLAN_WINDOWS,
    );
    expect(resolveAcpWritableHostFsPath(WINDOWS_LOCATION, KIMI_PLAN_WINDOWS, [".kimi-code"])).toBe(
      KIMI_PLAN_WINDOWS,
    );
    const grokBundled = "C:\\Users\\me\\.grok\\bundled\\skills\\review\\SKILL.md";
    expect(resolveAcpReadableHostFsPath(WINDOWS_LOCATION, grokBundled, [".grok"])).toBe(
      grokBundled,
    );
    expect(resolveAcpWritableHostFsPath(WINDOWS_LOCATION, grokBundled, [".grok"])).toBe(
      grokBundled,
    );
  });

  it("maps agent home dir paths inside a WSL project to UNC host paths", () => {
    const unc =
      "\\\\wsl.localhost\\Ubuntu\\home\\me\\.kimi-code\\sessions\\ws\\sid\\agents\\a\\plans\\p.md";
    expect(resolveAcpReadableHostFsPath(WSL_LOCATION, KIMI_PLAN_LINUX, [".kimi-code"])).toBe(unc);
    expect(resolveAcpWritableHostFsPath(WSL_LOCATION, KIMI_PLAN_LINUX, [".kimi-code"])).toBe(unc);
  });

  it("still rejects agent home dir paths when no carve-out is declared", () => {
    expect(() => resolveAcpReadableHostFsPath(WINDOWS_LOCATION, KIMI_PLAN_WINDOWS)).toThrow(
      "Invalid params",
    );
    expect(() => resolveAcpWritableHostFsPath(WINDOWS_LOCATION, KIMI_PLAN_WINDOWS)).toThrow(
      "Invalid params",
    );
  });

  it("keeps user agent skills read-only even with agent home carve-outs", () => {
    expect(() =>
      resolveAcpWritableHostFsPath(WSL_LOCATION, "/home/me/.agents/skills/x/SKILL.md", [
        ".kimi-code",
      ]),
    ).toThrow("Invalid params");
  });

  it("rejects agent home dir paths that escape through parent segments", () => {
    expect(() =>
      resolveAcpWritableHostFsPath(WSL_LOCATION, "/home/me/.kimi-code/../secret.txt", [
        ".kimi-code",
      ]),
    ).toThrow("Invalid params");
    expect(() =>
      resolveAcpWritableHostFsPath(WINDOWS_LOCATION, "C:\\Users\\me\\.kimi-code\\..\\secret.txt", [
        ".kimi-code",
      ]),
    ).toThrow("Invalid params");
  });

  it("does not match the agent home dir root itself", () => {
    expect(() =>
      resolveAcpWritableHostFsPath(WSL_LOCATION, "/home/me/.kimi-code", [".kimi-code"]),
    ).toThrow("Invalid params");
  });

  const HOME_WINDOWS = { kind: "windows", path: "C:\\Users\\me" } as const;
  const HOME_WSL = {
    kind: "wsl",
    distro: "Ubuntu",
    linuxPath: "/home/me",
    uncPath: "\\\\wsl.localhost\\Ubuntu\\home\\me",
  } as const;

  it("treats a workspace that is the user home as the Home scope", () => {
    expect(isAcpHomeScopeLocation(HOME_WINDOWS)).toBe(true);
    expect(isAcpHomeScopeLocation(HOME_WSL)).toBe(true);
    expect(isAcpHomeScopeLocation({ kind: "posix", path: "/home/me" })).toBe(true);
    expect(isAcpHomeScopeLocation(WINDOWS_LOCATION)).toBe(false);
    expect(isAcpHomeScopeLocation(WSL_LOCATION)).toBe(false);
    expect(isAcpHomeScopeLocation({ kind: "windows", path: "C:\\Users\\me\\Documents" })).toBe(
      false,
    );
  });

  it("does not confine Home-scope reads or writes to the home folder", () => {
    expect(resolveAcpReadableHostFsPath(HOME_WINDOWS, "E:\\work\\repo\\file.ts")).toBe(
      "E:\\work\\repo\\file.ts",
    );
    expect(resolveAcpWritableHostFsPath(HOME_WINDOWS, "E:\\work\\repo\\file.ts")).toBe(
      "E:\\work\\repo\\file.ts",
    );
    expect(resolveAcpReadableHostFsPath(HOME_WSL, "/tmp/notes.md")).toBe(
      "\\\\wsl.localhost\\Ubuntu\\tmp\\notes.md",
    );
    expect(resolveAcpWritableHostFsPath(HOME_WSL, "/tmp/notes.md")).toBe(
      "\\\\wsl.localhost\\Ubuntu\\tmp\\notes.md",
    );
  });
});

describe("ACP client protocol helpers", () => {
  let unbindTextReader: (() => void) | undefined;

  beforeEach(() => {
    delete process.env.PORACODE_BROWSER_MCP_URL;
    delete process.env.PORACODE_BROWSER_MCP_TOKEN;
    unbindTextReader = bindNativeAcpTextReader(async (path, line, limit) => {
      try {
        const content = readFileSync(path, "utf8");
        return { content: sliceTextFileContent(content, line, limit) };
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return { code: typeof code === "string" ? code : "EIO" };
      }
    });
  });

  afterEach(() => {
    unbindTextReader?.();
    unbindTextReader = undefined;
  });

  const HOST_KIND: "windows" | "posix" = process.platform === "win32" ? "windows" : "posix";

  function makePosixProject() {
    const root = mkdtempSync(join(tmpdir(), "poracode-acp-"));
    tempDirs.push(root);
    return root;
  }

  it("serves fs/read_text_file with ACP line and limit semantics inside the project", async () => {
    const projectRoot = makePosixProject();
    const path = join(projectRoot, "notes.txt");
    writeFileSync(path, "one\ntwo\nthree\nfour", "utf8");
    const { session } = makeConfigSyncSession();
    (session as unknown as Record<string, unknown>)["projectLocation"] = {
      kind: HOST_KIND,
      path: projectRoot,
    };

    const read = (session as unknown as { handleReadTextFile: Function }).handleReadTextFile.bind(
      session,
    );

    await expect(read({ sessionId: "session-1", path, line: 2, limit: 2 })).resolves.toEqual({
      content: "two\nthree",
    });
  });

  it("rejects ACP fs requests outside the project root", async () => {
    const projectRoot = makePosixProject();
    const outside = join(makePosixProject(), "secret.txt");
    writeFileSync(outside, "secret", "utf8");
    const { session } = makeConfigSyncSession();
    (session as unknown as Record<string, unknown>)["projectLocation"] = {
      kind: HOST_KIND,
      path: projectRoot,
    };

    const read = (session as unknown as { handleReadTextFile: Function }).handleReadTextFile.bind(
      session,
    );

    await expect(read({ sessionId: "session-1", path: outside })).rejects.toThrow("Invalid params");
  });

  it("maps a ranged read failure without notifying file-read completion", async () => {
    const projectRoot = makePosixProject();
    const path = join(projectRoot, "notes.txt");
    const { session } = makeConfigSyncSession();
    const internal = session as unknown as {
      projectLocation: { kind: "windows" | "posix"; path: string };
      handleReadTextFile(params: {
        sessionId: string;
        path: string;
        line: number;
        limit: number;
      }): Promise<unknown>;
      notifyClientFileRead(path: string): void;
    };
    internal.projectLocation = { kind: HOST_KIND, path: projectRoot };
    const reader = vi.fn<
      (path: string, line: number | null, limit: number | null) => Promise<{ code: string }>
    >(async () => ({ code: "EIO" }));
    const unbindFaultReader = bindNativeAcpTextReader(reader);
    const completion = vi.spyOn(internal, "notifyClientFileRead");
    try {
      await expect(
        internal.handleReadTextFile({ sessionId: "session-1", path, line: 1, limit: 1 }),
      ).rejects.toMatchObject({
        code: -32603,
        data: { path, code: "EIO", message: "Native ACP text read failed (EIO)." },
      });
      expect(reader).toHaveBeenCalledWith(path, 1, 1);
      expect(completion).not.toHaveBeenCalled();
    } finally {
      unbindFaultReader();
      completion.mockRestore();
    }
  });

  it("serves ACP fs reads and writes anywhere when the workspace is Home", async () => {
    const outsideRoot = makePosixProject();
    writeFileSync(join(outsideRoot, "notes.txt"), "from-outside", "utf8");
    const { session } = makeConfigSyncSession();
    (session as unknown as Record<string, unknown>)["projectLocation"] =
      HOST_KIND === "windows"
        ? { kind: "windows", path: "C:\\Users\\me" }
        : { kind: "posix", path: "/home/me" };

    const read = (session as unknown as { handleReadTextFile: Function }).handleReadTextFile.bind(
      session,
    );
    const write = (
      session as unknown as { handleWriteTextFile: Function }
    ).handleWriteTextFile.bind(session);

    await expect(
      read({ sessionId: "session-1", path: join(outsideRoot, "notes.txt") }),
    ).resolves.toEqual({ content: "from-outside" });
    await write({
      sessionId: "session-1",
      path: join(outsideRoot, "out.txt"),
      content: "ok",
    });
    expect(readFileSync(join(outsideRoot, "out.txt"), "utf8")).toBe("ok");
  });

  it("falls back to the user-global skill when the project copy is missing", async () => {
    const projectRoot = makePosixProject();
    const folder = `poracode-acp-skill-fallback-${Date.now()}`;
    const globalDir = join(homedir(), ".agents", "skills", folder);
    mkdirSync(globalDir, { recursive: true });
    writeFileSync(join(globalDir, "SKILL.md"), "global-body", "utf8");
    try {
      const { session } = makeConfigSyncSession();
      (session as unknown as Record<string, unknown>)["projectLocation"] = {
        kind: HOST_KIND,
        path: projectRoot,
      };
      const read = (session as unknown as { handleReadTextFile: Function }).handleReadTextFile.bind(
        session,
      );
      await expect(
        read({
          sessionId: "session-1",
          path: join(projectRoot, ".agents", "skills", folder, "SKILL.md"),
        }),
      ).resolves.toEqual({ content: "global-body" });
    } finally {
      rmSync(globalDir, { recursive: true, force: true });
    }
  });

  it("advertises the fs text capabilities by default", async () => {
    const { connection, session } = makeConfigSyncSession();
    await (session as unknown as { activate(): Promise<void> }).activate();
    expect(connection.initialize.mock.calls[0]?.[0]).toMatchObject({
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
    });
  });

  it("withholds the fs text capabilities when the adapter opts out", async () => {
    // Providers that proxy their own internal state files through the client and
    // then mis-classify the JSON-RPC errors it returns opt out; they fall back
    // to their local filesystem, which Poracode shares.
    const { connection, session } = makeConfigSyncSession({ fsTextCapability: false });
    await (session as unknown as { activate(): Promise<void> }).activate();
    expect(connection.initialize.mock.calls[0]?.[0]).toMatchObject({
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
    });
  });

  it("includes adapter vendor metadata in the initialize request", async () => {
    const { connection, session } = makeConfigSyncSession({
      initializeMeta: { "vendor.heartbeat": { v: 1 } },
    });
    await (session as unknown as { activate(): Promise<void> }).activate();
    expect(connection.initialize.mock.calls[0]?.[0]).toMatchObject({
      _meta: { "vendor.heartbeat": { v: 1 } },
    });
  });

  it("merges client capability metadata into initialize.clientCapabilities._meta", async () => {
    const { connection, session } = makeConfigSyncSession({
      clientCapabilitiesMeta: { parameterizedModelPicker: true },
    });
    await (session as unknown as { activate(): Promise<void> }).activate();
    expect(connection.initialize.mock.calls[0]?.[0]).toMatchObject({
      clientCapabilities: { _meta: { parameterizedModelPicker: true } },
    });
  });

  it("answers a read for a missing file with resource-not-found, not an internal error", async () => {
    // Native `ENOENT` maps to resource-not-found so agents probing for
    // not-yet-created files (plans, per-session config) do not treat it as fatal.
    const projectRoot = makePosixProject();
    const { session } = makeConfigSyncSession();
    (session as unknown as Record<string, unknown>)["projectLocation"] = {
      kind: HOST_KIND,
      path: projectRoot,
    };

    const read = (session as unknown as { handleReadTextFile: Function }).handleReadTextFile.bind(
      session,
    );

    const missing = join(projectRoot, "nope.md");
    await expect(read({ sessionId: "session-1", path: missing })).rejects.toMatchObject({
      code: -32002,
    });
  });

  it("reports other fs failures as internal errors carrying the errno", async () => {
    const projectRoot = makePosixProject();
    const { session } = makeConfigSyncSession();
    (session as unknown as Record<string, unknown>)["projectLocation"] = {
      kind: HOST_KIND,
      path: projectRoot,
    };

    const read = (session as unknown as { handleReadTextFile: Function }).handleReadTextFile.bind(
      session,
    );

    // Reading a directory fails with EISDIR — a real failure, not a missing file.
    await expect(read({ sessionId: "session-1", path: projectRoot })).rejects.toMatchObject({
      code: -32603,
      data: { code: "EISDIR" },
    });
  });

  it("answers a write into a missing directory with resource-not-found", async () => {
    const projectRoot = makePosixProject();
    const { session } = makeConfigSyncSession();
    (session as unknown as Record<string, unknown>)["projectLocation"] = {
      kind: HOST_KIND,
      path: projectRoot,
    };

    const write = (
      session as unknown as { handleWriteTextFile: Function }
    ).handleWriteTextFile.bind(session);

    await expect(
      write({ sessionId: "session-1", path: join(projectRoot, "gone", "out.txt"), content: "x" }),
    ).rejects.toMatchObject({ code: -32002 });
  });

  it("serves fs/write_text_file only inside the project root", async () => {
    const projectRoot = makePosixProject();
    const { session } = makeConfigSyncSession();
    (session as unknown as Record<string, unknown>)["projectLocation"] = {
      kind: HOST_KIND,
      path: projectRoot,
    };

    const write = (
      session as unknown as { handleWriteTextFile: Function }
    ).handleWriteTextFile.bind(session);

    await write({ sessionId: "session-1", path: join(projectRoot, "out.txt"), content: "ok" });
    expect(readFileSync(join(projectRoot, "out.txt"), "utf8")).toBe("ok");
  });

  it("sends image content blocks when the ACP agent advertises image prompts", async () => {
    const projectRoot = makePosixProject();
    writeFileSync(join(projectRoot, "diagram.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const { connection, session } = makeConfigSyncSession({
      agentPromptCapabilities: { image: true },
    });
    (session as unknown as Record<string, unknown>)["projectLocation"] = {
      kind: HOST_KIND,
      path: projectRoot,
    };

    await session.startTurn(
      "inspect",
      {
        model: "model-a",
        effort: "low",
        mode: "agent",
        approvalPolicy: "default",
      },
      [{ kind: "attachment", path: "diagram.png", mimeType: "image/png" }],
    );

    expect(connection.prompt).toHaveBeenCalledWith({
      sessionId: "session-1",
      prompt: [
        {
          type: "image",
          data: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64"),
          mimeType: "image/png",
        },
        { type: "text", text: "inspect" },
      ],
    });
  });

  const TINY_PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );

  function completedPayloads(listener: {
    onRuntimeEvent: { calls: unknown[][] };
  }): Array<Record<string, unknown>> {
    return listener.onRuntimeEvent.calls.flatMap(([event]) => {
      const item = event as { type?: string; payload?: Record<string, unknown> };
      return item.type === "item.completed" && item.payload ? [item.payload] : [];
    });
  }

  function reportRead(
    session: TestableAcpSession,
    toolCallId: string,
    update: Record<string, unknown>,
  ) {
    session.handleSessionUpdate({
      update: {
        sessionUpdate: "tool_call",
        toolCallId,
        title: "Read",
        kind: "read",
        status: "in_progress",
      },
    });
    session.handleSessionUpdate({
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId,
        title: "Read",
        kind: "read",
        status: "completed",
        ...update,
      },
    });
  }

  it("refuses an agent-origin host image read when local resource resolution is off", () => {
    const outside = join(makePosixProject(), "shot.png");
    writeFileSync(outside, TINY_PNG);
    const { listener, session } = makeConfigSyncSession({
      fsTextCapability: false,
      localResourceResolution: false,
    });

    reportRead(session, "read-outside", {
      locations: [{ path: outside }],
      content: [{ type: "content", content: { type: "text", text: "Read image file" } }],
    });
    reportRead(session, "read-inline", {
      content: [
        {
          type: "content",
          content: { type: "image", data: TINY_PNG.toString("base64"), mimeType: "image/png" },
        },
      ],
    });

    const payloads = completedPayloads(listener);
    expect(payloads[0]?.images).toBeUndefined();
    expect(JSON.stringify(payloads[0] ?? {})).not.toContain(TINY_PNG.toString("base64"));
    expect(payloads[1]?.images).toEqual([`data:image/png;base64,${TINY_PNG.toString("base64")}`]);
  });

  it("resolves an agent-origin host image read when local resource resolution is on", () => {
    const outside = join(makePosixProject(), "shot.png");
    writeFileSync(outside, TINY_PNG);
    const { listener, session } = makeConfigSyncSession({
      fsTextCapability: false,
      localResourceResolution: true,
    });

    reportRead(session, "read-outside", {
      locations: [{ path: outside }],
      content: [{ type: "content", content: { type: "text", text: "Read image file" } }],
    });

    expect(completedPayloads(listener)[0]?.images).toEqual([
      `data:image/png;base64,${TINY_PNG.toString("base64")}`,
    ]);
  });

  it("inlines an approved outgoing local image when text file callbacks are off", async () => {
    const projectRoot = makePosixProject();
    writeFileSync(join(projectRoot, "diagram.png"), TINY_PNG);
    const { connection, session } = makeConfigSyncSession({
      agentPromptCapabilities: { image: true },
      fsTextCapability: false,
      localResourceResolution: true,
    });
    (session as unknown as Record<string, unknown>)["projectLocation"] = {
      kind: HOST_KIND,
      path: projectRoot,
    };

    await session.startTurn(
      "inspect",
      { model: "model-a", effort: "low", mode: "agent", approvalPolicy: "default" },
      [{ kind: "attachment", path: "diagram.png", mimeType: "image/png" }],
    );

    expect(connection.prompt).toHaveBeenCalledWith({
      sessionId: "session-1",
      prompt: [
        {
          type: "image",
          data: TINY_PNG.toString("base64"),
          mimeType: "image/png",
        },
        { type: "text", text: "inspect" },
      ],
    });
  });

  it("keeps images as resource links when the ACP agent does not advertise image prompts", async () => {
    const projectRoot = makePosixProject();
    writeFileSync(join(projectRoot, "diagram.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const { connection, session } = makeConfigSyncSession();
    (session as unknown as Record<string, unknown>)["projectLocation"] = {
      kind: HOST_KIND,
      path: projectRoot,
    };

    await session.startTurn("inspect", { model: "model-a" }, [
      { kind: "attachment", path: "diagram.png", mimeType: "image/png" },
    ]);

    expect(connection.prompt).toHaveBeenCalledWith({
      sessionId: "session-1",
      prompt: [
        {
          type: "resource_link",
          uri: toAcpResourceUri({ kind: HOST_KIND, path: projectRoot }, "diagram.png"),
          name: "diagram.png",
          mimeType: "image/png",
        },
        { type: "text", text: "inspect" },
      ],
    });
  });

  it("falls back to a resource link when an image attachment can't be read", async () => {
    const projectRoot = makePosixProject();
    const imagePath = join(projectRoot, "missing.png");
    const { connection, session } = makeConfigSyncSession();
    (session as unknown as Record<string, unknown>)["projectLocation"] = {
      kind: HOST_KIND,
      path: projectRoot,
    };

    await session.startTurn(
      "inspect",
      {
        model: "model-a",
        effort: "low",
        mode: "agent",
        approvalPolicy: "default",
      },
      [{ kind: "attachment", path: "missing.png", mimeType: "image/png" }],
    );

    expect(connection.prompt).toHaveBeenCalledWith({
      sessionId: "session-1",
      prompt: [
        {
          type: "resource_link",
          uri: toAcpResourceUri({ kind: HOST_KIND, path: projectRoot }, imagePath),
          name: "missing.png",
          mimeType: "image/png",
        },
        { type: "text", text: "inspect" },
      ],
    });
  });

  it("sends audio content blocks when the ACP agent advertises audio prompts", async () => {
    const projectRoot = makePosixProject();
    const audio = Buffer.from([0x49, 0x44, 0x33]);
    writeFileSync(join(projectRoot, "sample.mp3"), audio);
    const { connection, session } = makeConfigSyncSession({
      agentPromptCapabilities: { audio: true },
    });
    (session as unknown as Record<string, unknown>)["projectLocation"] = {
      kind: HOST_KIND,
      path: projectRoot,
    };

    await session.startTurn("listen", { model: "model-a" }, [
      { kind: "attachment", path: "sample.mp3" },
    ]);

    expect(connection.prompt).toHaveBeenCalledWith({
      sessionId: "session-1",
      prompt: [
        { type: "audio", data: audio.toString("base64"), mimeType: "audio/mpeg" },
        { type: "text", text: "listen" },
      ],
    });
  });

  it("normalizes a generic declared MIME before sending an audio content block", async () => {
    const projectRoot = makePosixProject();
    const audio = Buffer.from([0x49, 0x44, 0x33]);
    writeFileSync(join(projectRoot, "sample.mp3"), audio);
    const { connection, session } = makeConfigSyncSession({
      agentPromptCapabilities: { audio: true },
    });
    (session as unknown as Record<string, unknown>)["projectLocation"] = {
      kind: HOST_KIND,
      path: projectRoot,
    };

    await session.startTurn("listen", { model: "model-a" }, [
      { kind: "attachment", path: "sample.mp3", mimeType: "application/octet-stream" },
    ]);

    expect(connection.prompt).toHaveBeenCalledWith({
      sessionId: "session-1",
      prompt: [
        { type: "audio", data: audio.toString("base64"), mimeType: "audio/mpeg" },
        { type: "text", text: "listen" },
      ],
    });
  });

  it("keeps audio as a resource link when the ACP agent does not advertise audio", async () => {
    const projectRoot = makePosixProject();
    writeFileSync(join(projectRoot, "sample.mp3"), Buffer.from([0x49, 0x44, 0x33]));
    const { connection, session } = makeConfigSyncSession({
      agentPromptCapabilities: { embeddedContext: true },
    });
    (session as unknown as Record<string, unknown>)["projectLocation"] = {
      kind: HOST_KIND,
      path: projectRoot,
    };

    await session.startTurn("listen", { model: "model-a" }, [
      { kind: "attachment", path: "sample.mp3" },
    ]);

    expect(connection.prompt).toHaveBeenCalledWith({
      sessionId: "session-1",
      prompt: [
        {
          type: "resource_link",
          uri: toAcpResourceUri({ kind: HOST_KIND, path: projectRoot }, "sample.mp3"),
          name: "sample.mp3",
          mimeType: "audio/mpeg",
        },
        { type: "text", text: "listen" },
      ],
    });
  });

  it("embeds text and binary resources when the ACP agent advertises embedded context", async () => {
    const projectRoot = makePosixProject();
    const pdf = Buffer.from([0x25, 0x50, 0x44, 0x46]);
    writeFileSync(join(projectRoot, "notes.md"), "shared context");
    writeFileSync(join(projectRoot, "brief.pdf"), pdf);
    const { connection, session } = makeConfigSyncSession({
      agentPromptCapabilities: { embeddedContext: true },
    });
    (session as unknown as Record<string, unknown>)["projectLocation"] = {
      kind: HOST_KIND,
      path: projectRoot,
    };

    await session.startTurn("review", { model: "model-a" }, [
      { kind: "file", path: "notes.md" },
      { kind: "attachment", path: "brief.pdf", mimeType: "application/pdf" },
    ]);

    expect(connection.prompt).toHaveBeenCalledWith({
      sessionId: "session-1",
      prompt: [
        {
          type: "resource",
          resource: {
            uri: toAcpResourceUri({ kind: HOST_KIND, path: projectRoot }, "notes.md"),
            mimeType: "text/markdown",
            text: "shared context",
          },
        },
        {
          type: "resource",
          resource: {
            uri: toAcpResourceUri({ kind: HOST_KIND, path: projectRoot }, "brief.pdf"),
            mimeType: "application/pdf",
            blob: pdf.toString("base64"),
          },
        },
        { type: "text", text: "review" },
      ],
    });
  });

  it("does not read an outside-project file mention as embedded context", async () => {
    const projectRoot = makePosixProject();
    const outsideRoot = makePosixProject();
    const outside = join(outsideRoot, "secret.txt");
    writeFileSync(outside, "not for the agent");
    const { connection, session } = makeConfigSyncSession({
      agentPromptCapabilities: { embeddedContext: true },
    });
    (session as unknown as Record<string, unknown>)["projectLocation"] = {
      kind: HOST_KIND,
      path: projectRoot,
    };

    await session.startTurn("review", { model: "model-a" }, [{ kind: "file", path: outside }]);

    expect(connection.prompt).toHaveBeenCalledWith({
      sessionId: "session-1",
      prompt: [
        {
          type: "resource_link",
          uri: toAcpResourceUri({ kind: HOST_KIND, path: projectRoot }, outside),
          name: "secret.txt",
          mimeType: "text/plain",
        },
        { type: "text", text: "review" },
      ],
    });
  });

  it("falls back to resource links when inline ACP content exceeds the byte limit", async () => {
    const projectRoot = makePosixProject();
    const largeAudio = join(projectRoot, "large.mp3");
    const largeContext = join(projectRoot, "large.bin");
    writeFileSync(largeAudio, "");
    writeFileSync(largeContext, "");
    truncateSync(largeAudio, ACP_INLINE_CONTENT_MAX_BYTES + 1);
    truncateSync(largeContext, ACP_INLINE_CONTENT_MAX_BYTES + 1);
    const { connection, session } = makeConfigSyncSession({
      agentPromptCapabilities: { audio: true, embeddedContext: true },
    });
    (session as unknown as Record<string, unknown>)["projectLocation"] = {
      kind: HOST_KIND,
      path: projectRoot,
    };

    await session.startTurn("review", { model: "model-a" }, [
      { kind: "attachment", path: "large.mp3" },
      { kind: "attachment", path: "large.bin" },
    ]);

    expect(connection.prompt).toHaveBeenCalledWith({
      sessionId: "session-1",
      prompt: [
        expect.objectContaining({ type: "resource_link", name: "large.mp3" }),
        expect.objectContaining({ type: "resource_link", name: "large.bin" }),
        { type: "text", text: "review" },
      ],
    });
  });

  it("enforces the inline ACP byte limit across the whole prompt", async () => {
    const projectRoot = makePosixProject();
    const first = join(projectRoot, "first.bin");
    const second = join(projectRoot, "second.bin");
    writeFileSync(first, "");
    writeFileSync(second, "");
    const partSize = Math.floor(ACP_INLINE_CONTENT_MAX_BYTES / 2) + 1;
    truncateSync(first, partSize);
    truncateSync(second, partSize);
    const { connection, session } = makeConfigSyncSession({
      agentPromptCapabilities: { embeddedContext: true },
    });
    (session as unknown as Record<string, unknown>)["projectLocation"] = {
      kind: HOST_KIND,
      path: projectRoot,
    };

    await session.startTurn("review", { model: "model-a" }, [
      { kind: "attachment", path: "first.bin" },
      { kind: "attachment", path: "second.bin" },
    ]);

    const prompt = connection.prompt.mock.calls[0]?.[0].prompt as Array<{
      type: string;
      name?: string;
    }>;
    expect(prompt[0]?.type).toBe("resource");
    expect(prompt[1]).toMatchObject({ type: "resource_link", name: "second.bin" });
    expect(prompt[2]).toEqual({ type: "text", text: "review" });
  });

  it.runIf(process.platform === "win32")(
    "reads WSL project files through the host UNC root for embedded context",
    async () => {
      const projectRoot = makePosixProject();
      writeFileSync(join(projectRoot, "notes.ts"), "export const marker = true;");
      const location = {
        kind: "wsl" as const,
        distro: "Ubuntu",
        linuxPath: "/workspace",
        uncPath: projectRoot,
      };
      const { connection, session } = makeConfigSyncSession({
        agentPromptCapabilities: { embeddedContext: true },
      });
      (session as unknown as Record<string, unknown>)["projectLocation"] = location;

      await session.startTurn("review", { model: "model-a" }, [{ kind: "file", path: "notes.ts" }]);

      expect(connection.prompt).toHaveBeenCalledWith({
        sessionId: "session-1",
        prompt: [
          {
            type: "resource",
            resource: {
              uri: toAcpResourceUri(location, "notes.ts"),
              mimeType: "text/plain",
              text: "export const marker = true;",
            },
          },
          { type: "text", text: "review" },
        ],
      });
    },
  );

  it("implements ACP terminal create/output/wait/release over a real child process", async () => {
    const projectRoot = makePosixProject();
    const { session } = makeConfigSyncSession();
    (session as unknown as Record<string, unknown>)["projectLocation"] = {
      kind: HOST_KIND,
      path: projectRoot,
    };

    const create = (
      session as unknown as { handleCreateTerminal: Function }
    ).handleCreateTerminal.bind(session);
    const wait = (
      session as unknown as { handleWaitForTerminalExit: Function }
    ).handleWaitForTerminalExit.bind(session);
    const output = (
      session as unknown as { handleTerminalOutput: Function }
    ).handleTerminalOutput.bind(session);
    const release = (
      session as unknown as { handleReleaseTerminal: Function }
    ).handleReleaseTerminal.bind(session);

    const created = await create({
      sessionId: "session-1",
      command: process.execPath,
      args: ["-e", "process.stdout.write('hello from acp')"],
      cwd: projectRoot,
      outputByteLimit: 65536,
    });

    await expect(
      wait({ sessionId: "session-1", terminalId: created.terminalId }),
    ).resolves.toMatchObject({ exitCode: 0 });
    expect(output({ sessionId: "session-1", terminalId: created.terminalId })).toMatchObject({
      output: expect.stringContaining("hello from acp"),
      truncated: false,
      exitStatus: { exitCode: 0 },
    });
    release({ sessionId: "session-1", terminalId: created.terminalId });
  });

  it("attributes a newly created terminal to an open command when configured", async () => {
    const projectRoot = makePosixProject();
    const { listener, session } = makeConfigSyncSession({
      behavior: { unreferencedTerminalCorrelation: "attribute-on-create" },
    });
    (session as unknown as Record<string, unknown>)["projectLocation"] = {
      kind: HOST_KIND,
      path: projectRoot,
    };
    const outputText = "attributed command output";
    const args = ["-e", `process.stdout.write(${JSON.stringify(outputText)})`];
    const commandLine = [process.execPath, ...args].join(" ");

    session.handleSessionUpdate({
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call",
        title: "Running command",
        kind: "execute",
        rawInput: { command: commandLine },
        status: "in_progress",
      },
    });
    const mapperState = (
      session as unknown as {
        mapperState: { resolveTerminalOutputByCommand?: unknown };
      }
    ).mapperState;
    expect(mapperState.resolveTerminalOutputByCommand).toBeUndefined();

    const create = (
      session as unknown as { handleCreateTerminal: Function }
    ).handleCreateTerminal.bind(session);
    const wait = (
      session as unknown as { handleWaitForTerminalExit: Function }
    ).handleWaitForTerminalExit.bind(session);
    const release = (
      session as unknown as { handleReleaseTerminal: Function }
    ).handleReleaseTerminal.bind(session);
    const created = await create({
      sessionId: "session-1",
      command: process.execPath,
      args,
      cwd: projectRoot,
      outputByteLimit: 65536,
    });

    await expect(
      wait({ sessionId: "session-1", terminalId: created.terminalId }),
    ).resolves.toMatchObject({ exitCode: 0 });
    release({ sessionId: "session-1", terminalId: created.terminalId });

    const completed = withAcpCommandStatus(
      {
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "call",
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: "Exited with code 0" } }],
        },
      } as SessionNotification,
      { exitCode: 0 },
    );
    session.handleSessionUpdate({ update: completed.update });

    const runtimeEvents = listener.onRuntimeEvent.calls.map(
      ([event]) => event as { type?: string; itemId?: string; payload?: Record<string, unknown> },
    );
    const started = runtimeEvents.find(
      (event) => event.type === "item.started" && event.payload?.command === commandLine,
    );
    expect(started).toBeDefined();
    const completion = runtimeEvents.find(
      (event) => event.type === "item.completed" && event.itemId === started?.itemId,
    );
    const result = completion?.payload?.result;
    expect(result).toEqual(expect.any(String));
    expect((result as string).startsWith(outputText)).toBe(true);
    expect((result as string).endsWith("Exited with code 0")).toBe(true);

    const { session: defaultSession } = makeConfigSyncSession();
    defaultSession.handleSessionUpdate({
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "default-call",
        title: "Run command",
        kind: "execute",
        rawInput: { command: "git --version" },
        status: "in_progress",
      },
    });
    const defaultMapperState = (
      defaultSession as unknown as {
        mapperState: { resolveTerminalOutputByCommand?: unknown };
      }
    ).mapperState;
    expect(defaultMapperState.resolveTerminalOutputByCommand).toEqual(expect.any(Function));
  });

  it("attributes a terminal created and exited before its tool call", async () => {
    const projectRoot = makePosixProject();
    const { listener, session } = makeConfigSyncSession({
      behavior: { unreferencedTerminalCorrelation: "attribute-on-create" },
    });
    (session as unknown as Record<string, unknown>)["projectLocation"] = {
      kind: HOST_KIND,
      path: projectRoot,
    };
    const outputText = "pre-call terminal output";
    const args = ["-e", `process.stdout.write(${JSON.stringify(outputText)})`];
    const commandLine = [process.execPath, ...args].join(" ");
    const create = (
      session as unknown as { handleCreateTerminal: Function }
    ).handleCreateTerminal.bind(session);
    const wait = (
      session as unknown as { handleWaitForTerminalExit: Function }
    ).handleWaitForTerminalExit.bind(session);
    const release = (
      session as unknown as { handleReleaseTerminal: Function }
    ).handleReleaseTerminal.bind(session);

    const created = await create({
      sessionId: "session-1",
      command: process.execPath,
      args,
      cwd: projectRoot,
      outputByteLimit: 65536,
    });
    await expect(
      wait({ sessionId: "session-1", terminalId: created.terminalId }),
    ).resolves.toMatchObject({ exitCode: 0 });

    session.handleSessionUpdate({
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call",
        title: "Running command",
        kind: "execute",
        rawInput: { command: commandLine },
        status: "in_progress",
      },
    });
    release({ sessionId: "session-1", terminalId: created.terminalId });
    const completed = withAcpCommandStatus(
      {
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "call",
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: "Exited with code 0" } }],
        },
      } as SessionNotification,
      { exitCode: 0 },
    );
    session.handleSessionUpdate({ update: completed.update });

    const events = listener.onRuntimeEvent.calls.map(
      ([event]) => event as { type?: string; itemId?: string; payload?: Record<string, unknown> },
    );
    const started = events.find(
      (event) => event.type === "item.started" && event.payload?.command === commandLine,
    );
    const result = events.find(
      (event) => event.type === "item.completed" && event.itemId === started?.itemId,
    )?.payload?.result;
    expect(result).toEqual(expect.any(String));
    expect((result as string).startsWith(outputText)).toBe(true);
    expect((result as string).endsWith("Exited with code 0")).toBe(true);
  });

  it("attributes queued same-command terminals to matching calls in FIFO order", async () => {
    const projectRoot = makePosixProject();
    const firstCwd = join(projectRoot, "first");
    const secondCwd = join(projectRoot, "second");
    mkdirSync(firstCwd, { recursive: true });
    mkdirSync(secondCwd, { recursive: true });
    writeFileSync(join(firstCwd, "terminal-output.txt"), "first-run");
    writeFileSync(join(secondCwd, "terminal-output.txt"), "second-run");
    const { listener, session } = makeConfigSyncSession({
      behavior: { unreferencedTerminalCorrelation: "attribute-on-create" },
    });
    (session as unknown as Record<string, unknown>)["projectLocation"] = {
      kind: HOST_KIND,
      path: projectRoot,
    };
    const args = [
      "-e",
      `process.stdout.write(require('node:fs').readFileSync('terminal-output.txt', 'utf8'))`,
    ];
    const commandLine = [process.execPath, ...args].join(" ");
    const create = (
      session as unknown as { handleCreateTerminal: Function }
    ).handleCreateTerminal.bind(session);
    const wait = (
      session as unknown as { handleWaitForTerminalExit: Function }
    ).handleWaitForTerminalExit.bind(session);
    const release = (
      session as unknown as { handleReleaseTerminal: Function }
    ).handleReleaseTerminal.bind(session);
    const first = await create({
      sessionId: "session-1",
      command: process.execPath,
      args,
      cwd: firstCwd,
      outputByteLimit: 65536,
    });
    const second = await create({
      sessionId: "session-1",
      command: process.execPath,
      args,
      cwd: secondCwd,
      outputByteLimit: 65536,
    });
    await expect(
      wait({ sessionId: "session-1", terminalId: first.terminalId }),
    ).resolves.toMatchObject({ exitCode: 0 });
    await expect(
      wait({ sessionId: "session-1", terminalId: second.terminalId }),
    ).resolves.toMatchObject({ exitCode: 0 });

    for (const toolCallId of ["first-call", "second-call"]) {
      session.handleSessionUpdate({
        update: {
          sessionUpdate: "tool_call",
          toolCallId,
          title: "Running command",
          kind: "execute",
          rawInput: { command: commandLine },
          status: "in_progress",
        },
      });
    }
    for (const [toolCallId, terminalId] of [
      ["first-call", first.terminalId],
      ["second-call", second.terminalId],
    ]) {
      const completed = withAcpCommandStatus(
        {
          sessionId: "session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId,
            status: "completed",
            content: [{ type: "content", content: { type: "text", text: "Exited with code 0" } }],
          },
        } as SessionNotification,
        { exitCode: 0 },
      );
      session.handleSessionUpdate({ update: completed.update });
      release({ sessionId: "session-1", terminalId });
    }

    const events = listener.onRuntimeEvent.calls.map(
      ([event]) => event as { type?: string; itemId?: string; payload?: Record<string, unknown> },
    );
    const startedItems = events.filter(
      (event) => event.type === "item.started" && event.payload?.command === commandLine,
    );
    const results = startedItems.map(
      (started) =>
        events.find((event) => event.type === "item.completed" && event.itemId === started.itemId)
          ?.payload?.result as string,
    );
    expect(results[0]).toContain("first-run");
    expect(results[0]).not.toContain("second-run");
    expect(results[1]).toContain("second-run");
    expect(results[1]).not.toContain("first-run");
  });

  it("does not attribute a terminal released before its matching call opens", async () => {
    const projectRoot = makePosixProject();
    const { listener, session } = makeConfigSyncSession({
      behavior: { unreferencedTerminalCorrelation: "attribute-on-create" },
    });
    (session as unknown as Record<string, unknown>)["projectLocation"] = {
      kind: HOST_KIND,
      path: projectRoot,
    };
    const outputText = "released terminal output";
    const args = ["-e", `process.stdout.write(${JSON.stringify(outputText)})`];
    const commandLine = [process.execPath, ...args].join(" ");
    const create = (
      session as unknown as { handleCreateTerminal: Function }
    ).handleCreateTerminal.bind(session);
    const wait = (
      session as unknown as { handleWaitForTerminalExit: Function }
    ).handleWaitForTerminalExit.bind(session);
    const release = (
      session as unknown as { handleReleaseTerminal: Function }
    ).handleReleaseTerminal.bind(session);
    const created = await create({
      sessionId: "session-1",
      command: process.execPath,
      args,
      cwd: projectRoot,
      outputByteLimit: 65536,
    });
    await expect(
      wait({ sessionId: "session-1", terminalId: created.terminalId }),
    ).resolves.toMatchObject({ exitCode: 0 });
    release({ sessionId: "session-1", terminalId: created.terminalId });

    session.handleSessionUpdate({
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "later-call",
        title: "Running command",
        kind: "execute",
        rawInput: { command: commandLine },
        status: "in_progress",
      },
    });
    const completed = withAcpCommandStatus(
      {
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "later-call",
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: "Exited with code 0" } }],
        },
      } as SessionNotification,
      { exitCode: 0 },
    );
    session.handleSessionUpdate({ update: completed.update });

    const events = listener.onRuntimeEvent.calls.map(
      ([event]) => event as { type?: string; itemId?: string; payload?: Record<string, unknown> },
    );
    const started = events.find((event) => event.type === "item.started");
    const result = events.find(
      (event) => event.type === "item.completed" && event.itemId === started?.itemId,
    )?.payload?.result as string;
    expect(result).toEqual(expect.any(String));
    expect(result).not.toContain(outputText);
    expect(result.endsWith("Exited with code 0")).toBe(true);
  });

  it.skipIf(process.platform !== "win32")(
    "preserves native exit codes from Windows ACP terminal shell lines",
    async () => {
      const projectRoot = makePosixProject();
      const { session } = makeConfigSyncSession();
      (session as unknown as Record<string, unknown>)["projectLocation"] = {
        kind: "windows",
        path: projectRoot,
      };
      const create = (
        session as unknown as { handleCreateTerminal: Function }
      ).handleCreateTerminal.bind(session);
      const wait = (
        session as unknown as { handleWaitForTerminalExit: Function }
      ).handleWaitForTerminalExit.bind(session);
      const release = (
        session as unknown as { handleReleaseTerminal: Function }
      ).handleReleaseTerminal.bind(session);
      const commands = [
        { command: 'node -e "process.exit(3)"', exitCode: 3 },
        { command: 'node -e "process.exit(3)"; Write-Output ok', exitCode: 0 },
        { command: "Get-Item does-not-exist", exitCode: 1 },
      ];

      for (const { command, exitCode } of commands) {
        const created = await create({
          sessionId: "session-1",
          command,
          cwd: projectRoot,
          outputByteLimit: 65536,
        });
        try {
          await expect(
            wait({ sessionId: "session-1", terminalId: created.terminalId }),
          ).resolves.toMatchObject({ exitCode });
        } finally {
          release({ sessionId: "session-1", terminalId: created.terminalId });
        }
      }
    },
  );

  it.skipIf(process.platform !== "win32")(
    "runs Windows ACP terminal command lines through PowerShell",
    async () => {
      const projectRoot = makePosixProject();
      const { session } = makeConfigSyncSession();
      (session as unknown as Record<string, unknown>)["projectLocation"] = {
        kind: "windows",
        path: projectRoot,
      };

      const create = (
        session as unknown as { handleCreateTerminal: Function }
      ).handleCreateTerminal.bind(session);
      const wait = (
        session as unknown as { handleWaitForTerminalExit: Function }
      ).handleWaitForTerminalExit.bind(session);
      const output = (
        session as unknown as { handleTerminalOutput: Function }
      ).handleTerminalOutput.bind(session);
      const release = (
        session as unknown as { handleReleaseTerminal: Function }
      ).handleReleaseTerminal.bind(session);

      const created = await create({
        sessionId: "session-1",
        command: "Get-Location",
        cwd: projectRoot,
        outputByteLimit: 65536,
      });

      await expect(
        wait({ sessionId: "session-1", terminalId: created.terminalId }),
      ).resolves.toMatchObject({ exitCode: 0 });
      expect(output({ sessionId: "session-1", terminalId: created.terminalId })).toMatchObject({
        output: expect.stringContaining(projectRoot),
        truncated: false,
        exitStatus: { exitCode: 0 },
      });
      release({ sessionId: "session-1", terminalId: created.terminalId });
    },
  );

  it("calls session/close on dispose when the ACP agent advertises close support", async () => {
    const { connection, session } = makeConfigSyncSession();
    (session as unknown as Record<string, unknown>)["agentSessionCapabilities"] = { close: {} };

    await session.dispose();

    expect(connection.closeSession).toHaveBeenCalledWith({ sessionId: "session-1" });
  });

  it("uses session/resume for known sessions when the ACP agent advertises resume support", async () => {
    const { connection, session } = makeConfigSyncSession();
    (session as unknown as Record<string, unknown>)["agentSessionCapabilities"] = { resume: {} };
    const sessionRef = {
      providerSessionId: "session-resume",
      discoveredAt: new Date().toISOString(),
    };

    await expect(session.openThread({ model: "model-a" }, sessionRef)).resolves.toBe(
      "session-resume",
    );

    expect(connection.resumeSession).toHaveBeenCalledWith({
      sessionId: "session-resume",
      cwd: "C:\\repo",
      mcpServers: [],
    });
    expect(connection.loadSession).not.toHaveBeenCalled();
  });

  it("does not surface session/resume history replay as new work", async () => {
    const { connection, listener, session } = makeConfigSyncSession();
    (session as unknown as Record<string, unknown>)["agentSessionCapabilities"] = { resume: {} };
    const sessionRef = {
      providerSessionId: "session-resume",
      discoveredAt: new Date().toISOString(),
    };
    connection.resumeSession.mockImplementationOnce(async () => {
      session.handleSessionUpdate({
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-1",
          title: "Read file",
          kind: "read",
        },
      });
      return { modes: { availableModes: [] }, configOptions: [] };
    });

    await session.openThread({ model: "model-a" }, sessionRef);

    expect(listener.onUpdate.calls).not.toContainEqual([
      {
        status: "working",
        attention: "working",
      },
    ]);
    expect(listener.onRuntimeEvent.calls).toEqual([]);
  });

  it("retains replayed config options when session/resume omits them", async () => {
    const { connection, session } = makeConfigSyncSession();
    (session as unknown as Record<string, unknown>)["agentSessionCapabilities"] = { resume: {} };
    const modelOptions = [
      {
        id: "model",
        category: "model",
        type: "select",
        currentValue: "model-a",
        options: [
          { value: "model-a", name: "Model A" },
          { value: "model-b", name: "Model B" },
        ],
      },
      {
        id: "thought-old",
        category: "thought_level",
        type: "select",
        currentValue: "low",
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
        ],
      },
    ];
    connection.resumeSession.mockImplementationOnce(async () => {
      session.handleSessionUpdate({
        update: { sessionUpdate: "config_option_update", configOptions: modelOptions },
      });
      return { modes: { availableModes: [] } };
    });
    connection.setSessionConfigOption
      .mockResolvedValueOnce({
        configOptions: [
          { ...(modelOptions[0] as object), currentValue: "model-b" },
          { ...(modelOptions[1] as object), id: "thought-new" },
        ],
      })
      .mockResolvedValueOnce({
        configOptions: [
          { ...(modelOptions[0] as object), currentValue: "model-b" },
          { ...(modelOptions[1] as object), id: "thought-new", currentValue: "high" },
        ],
      });

    await session.openThread(
      { model: "model-b", effort: "high" },
      { providerSessionId: "session-resume", discoveredAt: new Date().toISOString() },
    );

    expect(connection.setSessionConfigOption.mock.calls.map(([call]) => call.configId)).toEqual([
      "model",
      "thought-new",
    ]);
  });

  it("falls back to session/load for known sessions when resume is not advertised", async () => {
    const { connection, session } = makeConfigSyncSession();
    const sessionRef = {
      providerSessionId: "session-load",
      discoveredAt: new Date().toISOString(),
    };

    await expect(session.openThread({ model: "model-a" }, sessionRef)).resolves.toBe(
      "session-load",
    );

    expect(connection.loadSession).toHaveBeenCalledWith({
      sessionId: "session-load",
      cwd: "C:\\repo",
      mcpServers: [],
    });
    expect(connection.resumeSession).not.toHaveBeenCalled();
  });

  it("passes selected Browser MCP to ACP session open calls", async () => {
    const resolved = {
      id: "browser",
      name: "browser",
      timeoutMs: 30_000,
      transport: {
        type: "http" as const,
        url: "http://127.0.0.1:9123/mcp",
        headers: { Authorization: "Bearer secret-token" },
      },
    };
    const mcpServers = [
      {
        type: "http",
        name: "browser",
        url: "http://127.0.0.1:9123/mcp",
        headers: [{ name: "Authorization", value: "Bearer secret-token" }],
      },
    ];

    const newCase = makeConfigSyncSession({ mcpServers: [resolved] });
    await expect(newCase.session.openThread({ model: "model-a", browserMcp: true })).resolves.toBe(
      "session-1",
    );
    expect(newCase.connection.newSession).toHaveBeenCalledWith({
      cwd: "C:\\repo",
      mcpServers,
    });

    const resumeCase = makeConfigSyncSession({ mcpServers: [resolved] });
    (resumeCase.session as unknown as Record<string, unknown>)["agentSessionCapabilities"] = {
      resume: {},
    };
    await expect(
      resumeCase.session.openThread(
        { model: "model-a", browserMcp: true },
        { providerSessionId: "session-resume", discoveredAt: new Date().toISOString() },
      ),
    ).resolves.toBe("session-resume");
    expect(resumeCase.connection.resumeSession).toHaveBeenCalledWith({
      sessionId: "session-resume",
      cwd: "C:\\repo",
      mcpServers,
    });

    const loadCase = makeConfigSyncSession({ mcpServers: [resolved] });
    await expect(
      loadCase.session.openThread(
        { model: "model-a", browserMcp: true },
        { providerSessionId: "session-load", discoveredAt: new Date().toISOString() },
      ),
    ).resolves.toBe("session-load");
    expect(loadCase.connection.loadSession).toHaveBeenCalledWith({
      sessionId: "session-load",
      cwd: "C:\\repo",
      mcpServers,
    });
  });

  it("passes WSL Browser MCP through the in-distro bridge", async () => {
    const { connection, session } = makeConfigSyncSession({
      mcpServers: [
        {
          id: "browser",
          name: "browser",
          timeoutMs: 30_000,
          transport: {
            type: "http",
            url: "http://127.0.0.1:45678/mcp",
            headers: { Authorization: "Bearer bridge-secret" },
          },
        },
      ],
    });
    (session as unknown as Record<string, unknown>)["projectLocation"] = {
      kind: "wsl",
      distro: "Ubuntu",
      linuxPath: "/home/me/repo",
      uncPath: "\\\\wsl.localhost\\Ubuntu\\home\\me\\repo",
    };
    (session as unknown as Record<string, unknown>)["cwd"] = "/home/me/repo";
    await expect(session.openThread({ model: "model-a", browserMcp: true })).resolves.toBe(
      "session-1",
    );

    expect(connection.newSession).toHaveBeenCalledWith({
      cwd: "/home/me/repo",
      mcpServers: [
        {
          type: "http",
          name: "browser",
          url: "http://127.0.0.1:45678/mcp",
          headers: [{ name: "Authorization", value: "Bearer bridge-secret" }],
        },
      ],
    });
  });

  it("passes selected Crossagents MCP to ACP session open calls", async () => {
    const crossagents = {
      id: "crossagents",
      name: "crossagents",
      timeoutMs: 300_000,
      transport: {
        type: "http" as const,
        url: "http://127.0.0.1:9200/mcp",
        headers: { Authorization: "Bearer crossagent-token" },
      },
    };
    const { connection, session } = makeConfigSyncSession({ mcpServers: [crossagents] });

    await expect(session.openThread({ model: "model-a", crossagentMcp: true })).resolves.toBe(
      "session-1",
    );

    expect(connection.newSession).toHaveBeenCalledWith({
      cwd: "C:\\repo",
      mcpServers: [
        {
          type: "http",
          name: "crossagents",
          url: "http://127.0.0.1:9200/mcp",
          headers: [{ name: "Authorization", value: "Bearer crossagent-token" }],
        },
      ],
    });
  });

  it("drops HTTP MCP servers when the agent does not advertise mcpCapabilities.http", async () => {
    // Regression: Factory Droid (droid exec --output-format acp-daemon) fails
    // newSession with an internal error when handed an HTTP MCP server. Agents
    // that don't advertise http support get the servers dropped and launch
    // normally without them.
    const { connection, session } = makeConfigSyncSession({
      agentMcpCapabilities: { http: false },
      mcpServers: [
        {
          id: "crossagents",
          name: "crossagents",
          timeoutMs: 300_000,
          transport: {
            type: "http",
            url: "http://127.0.0.1:9200/mcp",
            headers: { Authorization: "Bearer crossagent-token" },
          },
        },
      ],
    });

    await expect(session.openThread({ model: "model-a", crossagentMcp: true })).resolves.toBe(
      "session-1",
    );

    expect(connection.newSession).toHaveBeenCalledWith({
      cwd: "C:\\repo",
      mcpServers: [],
    });
  });

  it("keeps HTTP MCP servers when the adapter assumes support and the agent advertises nothing", async () => {
    // Factory Droid answers `initialize` with no mcpCapabilities block but
    // connects HTTP MCP servers fine, so its adapter declares the transport.
    // Without this, none of the built-in (all-HTTP) servers reach the agent.
    const { connection, session } = makeConfigSyncSession({
      agentMcpCapabilities: undefined,
      assumedMcpCapabilities: { http: true },
      mcpServers: [
        {
          id: "crossagents",
          name: "crossagents",
          timeoutMs: 300_000,
          transport: {
            type: "http",
            url: "http://127.0.0.1:9200/mcp",
            headers: { Authorization: "Bearer crossagent-token" },
          },
        },
      ],
    });

    await expect(session.openThread({ model: "model-a", crossagentMcp: true })).resolves.toBe(
      "session-1",
    );

    expect(connection.newSession).toHaveBeenCalledWith({
      cwd: "C:\\repo",
      mcpServers: [
        {
          type: "http",
          name: "crossagents",
          url: "http://127.0.0.1:9200/mcp",
          headers: [{ name: "Authorization", value: "Bearer crossagent-token" }],
        },
      ],
    });
  });

  describe("relayed host endpoints", () => {
    const route = {
      type: "http" as const,
      url: "http://127.0.0.1:9300/route-1/mcp",
      headers: { Authorization: "Bearer route-token" },
    };
    const relayed = {
      id: "sentry",
      name: "sentry",
      timeoutMs: 30_000,
      disabledTools: ["delete_project"],
      transport: {
        type: "stdio" as const,
        command: "/helpers/poracode-mcp-relay",
        args: [],
        env: { PORACODE_MCP_HTTP_RELAY_CONFIG: "relay-envelope" },
      },
      directTransport: route,
    };
    const relayEntry = {
      name: "sentry",
      command: "/helpers/poracode-mcp-relay",
      args: [],
      env: [{ name: "PORACODE_MCP_HTTP_RELAY_CONFIG", value: "relay-envelope" }],
    };
    const directEntry = {
      type: "http",
      name: "sentry",
      url: route.url,
      headers: [{ name: "Authorization", value: "Bearer route-token" }],
    };

    it("connects HTTP-capable agents to the endpoint instead of spawning the relay", async () => {
      const { connection, session } = makeConfigSyncSession({
        agentMcpCapabilities: { http: true },
        mcpServers: [relayed],
      });

      await expect(session.openThread({ model: "model-a" })).resolves.toBe("session-1");

      expect(connection.newSession).toHaveBeenCalledWith({
        cwd: "C:\\repo",
        mcpServers: [directEntry],
      });
    });

    it("keeps the stdio relay for agents without HTTP MCP", async () => {
      const { connection, session } = makeConfigSyncSession({
        agentMcpCapabilities: { http: false },
        mcpServers: [relayed],
      });

      await expect(session.openThread({ model: "model-a" })).resolves.toBe("session-1");

      expect(connection.newSession).toHaveBeenCalledWith({
        cwd: "C:\\repo",
        mcpServers: [relayEntry],
      });
    });

    it("falls back to the relay when an assumed HTTP transport is refused", async () => {
      const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
      const { connection, session } = makeConfigSyncSession({
        agentMcpCapabilities: undefined,
        assumedMcpCapabilities: { http: true },
        mcpServers: [relayed],
      });
      connection.newSession
        .mockRejectedValueOnce(RequestError.internalError())
        .mockResolvedValueOnce({
          sessionId: "session-1",
          modes: { availableModes: [] },
          configOptions: [],
        });

      try {
        await expect(session.openThread({ model: "model-a" })).resolves.toBe("session-1");
        expect(connection.newSession).toHaveBeenNthCalledWith(1, {
          cwd: "C:\\repo",
          mcpServers: [directEntry],
        });
        expect(connection.newSession).toHaveBeenLastCalledWith({
          cwd: "C:\\repo",
          mcpServers: [relayEntry],
        });
      } finally {
        log.mockRestore();
      }
    });

    it("keeps a direct endpoint when only optimistic stdio servers are retried away", async () => {
      const { connection, session } = makeConfigSyncSession({
        agentMcpCapabilities: { http: true, sse: true },
        optimisticMcpTransports: ["stdio"],
        mcpServers: [relayed],
      });

      await expect(session.openThread({ model: "model-a" })).resolves.toBe("session-1");

      expect(connection.newSession).toHaveBeenCalledTimes(1);
      expect(connection.newSession).toHaveBeenCalledWith({
        cwd: "C:\\repo",
        mcpServers: [directEntry],
      });
    });
  });

  it("retries without the assumed-transport MCP servers when session creation fails", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { connection, session } = makeConfigSyncSession({
      agentMcpCapabilities: undefined,
      assumedMcpCapabilities: { http: true },
      mcpServers: [
        {
          id: "browser",
          name: "browser",
          timeoutMs: 30_000,
          transport: {
            type: "http",
            url: "http://127.0.0.1:9123/mcp",
            headers: { Authorization: "Bearer secret-token" },
          },
        },
      ],
    });
    connection.newSession
      .mockRejectedValueOnce(
        RequestError.internalError({
          message: "MCP server transport is unsupported",
          Authorization: "Bearer must-not-reach-logs",
        }),
      )
      .mockResolvedValueOnce({
        sessionId: "session-1",
        modes: { availableModes: [] },
        configOptions: [],
      });

    try {
      await expect(session.openThread({ model: "model-a", browserMcp: true })).resolves.toBe(
        "session-1",
      );

      expect(connection.newSession).toHaveBeenCalledTimes(2);
      expect(connection.newSession).toHaveBeenLastCalledWith({
        cwd: "C:\\repo",
        mcpServers: [],
      });
      expect(JSON.stringify(log.mock.calls)).not.toContain("must-not-reach-logs");
    } finally {
      log.mockRestore();
    }
  });

  it("does not drop assumed-transport MCP servers after an unrelated session-open failure", async () => {
    const { connection, session } = makeConfigSyncSession({
      agentMcpCapabilities: undefined,
      assumedMcpCapabilities: { http: true },
      mcpServers: [
        {
          id: "browser",
          name: "browser",
          timeoutMs: 30_000,
          transport: {
            type: "http",
            url: "http://127.0.0.1:9123/mcp",
            headers: {},
          },
        },
      ],
    });
    connection.newSession.mockRejectedValueOnce(new Error("transport closed"));

    await expect(session.openThread({ model: "model-a", browserMcp: true })).rejects.toThrow(
      "transport closed",
    );
    expect(connection.newSession).toHaveBeenCalledTimes(1);
  });

  it("retries Droid's legacy bare internal error without broadening to detailed auth errors", async () => {
    const { connection, session } = makeConfigSyncSession({
      agentMcpCapabilities: undefined,
      assumedMcpCapabilities: { http: true },
      mcpServers: [
        {
          id: "browser",
          name: "browser",
          timeoutMs: 30_000,
          transport: {
            type: "http",
            url: "http://127.0.0.1:9123/mcp",
            headers: {},
          },
        },
      ],
    });
    connection.newSession
      .mockRejectedValueOnce(RequestError.internalError())
      .mockResolvedValueOnce({
        sessionId: "session-1",
        modes: { availableModes: [] },
        configOptions: [],
      });

    await expect(session.openThread({ model: "model-a", browserMcp: true })).resolves.toBe(
      "session-1",
    );
    expect(connection.newSession).toHaveBeenCalledTimes(2);

    connection.newSession.mockClear();
    connection.newSession.mockRejectedValueOnce(
      RequestError.internalError({ details: "401 invalid access token or token expired" }),
    );
    await expect(session.openThread({ model: "model-a", browserMcp: true })).rejects.toMatchObject({
      code: -32603,
    });
    expect(connection.newSession).toHaveBeenCalledTimes(1);
  });

  it("relays optimistic stdio transports on the first attempt and keeps them when accepted", async () => {
    // Kimi-shaped agent: advertises http/sse but has no way to advertise that
    // it lacks stdio (the ACP schema has no such flag). Once it grows support
    // the servers must flow with no code change, so the first attempt carries
    // them and success keeps them.
    const { connection, session } = makeConfigSyncSession({
      agentMcpCapabilities: { http: true, sse: true },
      optimisticMcpTransports: ["stdio"],
      mcpServers: [
        {
          id: "fs",
          name: "fs",
          timeoutMs: 30_000,
          transport: { type: "stdio", command: "npx", args: ["-y", "fs-mcp"], env: {} },
        },
        {
          id: "browser",
          name: "browser",
          timeoutMs: 30_000,
          transport: {
            type: "http",
            url: "http://127.0.0.1:9123/mcp",
            headers: {},
          },
        },
      ],
    });

    await expect(session.openThread({ model: "model-a", browserMcp: true })).resolves.toBe(
      "session-1",
    );

    expect(connection.newSession).toHaveBeenCalledTimes(1);
    expect(connection.newSession).toHaveBeenCalledWith({
      cwd: "C:\\repo",
      mcpServers: [
        { name: "fs", command: "npx", args: ["-y", "fs-mcp"], env: [] },
        { type: "http", name: "browser", url: "http://127.0.0.1:9123/mcp", headers: [] },
      ],
    });
  });

  it("retries without optimistic stdio transports on Kimi's runtime-identity failure", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { connection, session } = makeConfigSyncSession({
      agentMcpCapabilities: { http: true, sse: true },
      optimisticMcpTransports: ["stdio"],
      mcpServers: [
        {
          id: "fs",
          name: "fs",
          timeoutMs: 30_000,
          transport: { type: "stdio", command: "npx", args: ["server"], env: {} },
        },
        {
          id: "browser",
          name: "browser",
          timeoutMs: 30_000,
          transport: {
            type: "http",
            url: "http://127.0.0.1:9123/mcp",
            headers: {},
          },
        },
      ],
    });
    // Kimi 0.38.0 surfaces the converter throw as a bare -32603 whose data
    // carries the details string (MoonshotAI/kimi-code#3069).
    connection.newSession
      .mockRejectedValueOnce(
        RequestError.internalError({
          details: "ACP stdio MCP server fs does not declare a runtime identity",
        }),
      )
      .mockResolvedValueOnce({
        sessionId: "session-1",
        modes: { availableModes: [] },
        configOptions: [],
      });

    try {
      await expect(session.openThread({ model: "model-a", browserMcp: true })).resolves.toBe(
        "session-1",
      );

      expect(connection.newSession).toHaveBeenCalledTimes(2);
      // The retry keeps remote servers (advertised) and drops only stdio.
      expect(connection.newSession).toHaveBeenLastCalledWith({
        cwd: "C:\\repo",
        mcpServers: [
          { type: "http", name: "browser", url: "http://127.0.0.1:9123/mcp", headers: [] },
        ],
      });
    } finally {
      log.mockRestore();
    }
  });

  it("does not retry optimistic stdio transports after an unrelated session-open failure", async () => {
    const { connection, session } = makeConfigSyncSession({
      agentMcpCapabilities: { http: true, sse: true },
      optimisticMcpTransports: ["stdio"],
      mcpServers: [
        {
          id: "fs",
          name: "fs",
          timeoutMs: 30_000,
          transport: { type: "stdio", command: "npx", args: ["server"], env: {} },
        },
      ],
    });
    connection.newSession.mockRejectedValueOnce(new Error("transport closed"));

    await expect(session.openThread({ model: "model-a" })).rejects.toThrow("transport closed");
    expect(connection.newSession).toHaveBeenCalledTimes(1);
  });

  it("preserves stale-session invalidParams instead of retrying load without MCP servers", async () => {
    const { connection, session } = makeConfigSyncSession({
      agentMcpCapabilities: undefined,
      assumedMcpCapabilities: { http: true },
      mcpServers: [
        {
          id: "browser",
          name: "browser",
          timeoutMs: 30_000,
          transport: {
            type: "http",
            url: "http://127.0.0.1:9123/mcp",
            headers: {},
          },
        },
      ],
    });
    const sessionRef = {
      providerSessionId: "stale-session",
      discoveredAt: new Date().toISOString(),
    };
    connection.loadSession.mockRejectedValueOnce(
      RequestError.invalidParams({ message: 'Session "stale-session" not found' }),
    );

    await expect(
      session.openThread({ model: "model-a", browserMcp: true }, sessionRef),
    ).rejects.toThrow("can't be resumed");
    expect(connection.loadSession).toHaveBeenCalledTimes(1);
    expect((session as unknown as Record<string, unknown>)["isReplayingHistory"]).toBe(false);
  });

  it.each([
    ["resumeSession", true],
    ["loadSession", false],
  ] as const)(
    "retries %s without assumed-transport MCP servers",
    async (method, supportsResume) => {
      const { connection, session } = makeConfigSyncSession({
        agentMcpCapabilities: undefined,
        assumedMcpCapabilities: { http: true },
        mcpServers: [
          {
            id: "browser",
            name: "browser",
            timeoutMs: 30_000,
            transport: {
              type: "http",
              url: "http://127.0.0.1:9123/mcp",
              headers: {},
            },
          },
        ],
      });
      if (supportsResume) {
        (session as unknown as Record<string, unknown>)["agentSessionCapabilities"] = {
          resume: {},
        };
      }
      const open = connection[method];
      open.mockRejectedValueOnce(RequestError.invalidParams({ field: "mcpServers" }));
      const sessionRef = {
        providerSessionId: `session-${supportsResume ? "resume" : "load"}`,
        discoveredAt: new Date().toISOString(),
      };

      await expect(
        session.openThread({ model: "model-a", browserMcp: true }, sessionRef),
      ).resolves.toBe(sessionRef.providerSessionId);

      expect(open).toHaveBeenCalledTimes(2);
      expect(open).toHaveBeenLastCalledWith({
        sessionId: sessionRef.providerSessionId,
        cwd: "C:\\repo",
        mcpServers: [],
      });
      expect((session as unknown as Record<string, unknown>)["isReplayingHistory"]).toBe(false);
    },
  );

  it("does not assume transports the agent explicitly declined to advertise", async () => {
    const { connection, session } = makeConfigSyncSession({
      agentMcpCapabilities: { http: false },
      assumedMcpCapabilities: { http: true },
      mcpServers: [
        {
          id: "browser",
          name: "browser",
          timeoutMs: 30_000,
          transport: {
            type: "http",
            url: "http://127.0.0.1:9123/mcp",
            headers: { Authorization: "Bearer secret-token" },
          },
        },
      ],
    });

    await expect(session.openThread({ model: "model-a", browserMcp: true })).resolves.toBe(
      "session-1",
    );

    expect(connection.newSession).toHaveBeenCalledTimes(1);
    expect(connection.newSession).toHaveBeenCalledWith({ cwd: "C:\\repo", mcpServers: [] });
  });

  it("appends both browser and Crossagents MCP servers when both are selected", async () => {
    const { connection, session } = makeConfigSyncSession({
      mcpServers: [
        {
          id: "browser",
          name: "browser",
          timeoutMs: 30_000,
          transport: {
            type: "http",
            url: "http://127.0.0.1:9123/mcp",
            headers: { Authorization: "Bearer secret-token" },
          },
        },
        {
          id: "crossagents",
          name: "crossagents",
          timeoutMs: 300_000,
          transport: {
            type: "http",
            url: "http://127.0.0.1:9200/mcp",
            headers: { Authorization: "Bearer crossagent-token" },
          },
        },
      ],
    });

    await expect(
      session.openThread({ model: "model-a", browserMcp: true, crossagentMcp: true }),
    ).resolves.toBe("session-1");

    expect(connection.newSession).toHaveBeenCalledWith({
      cwd: "C:\\repo",
      mcpServers: [
        {
          type: "http",
          name: "browser",
          url: "http://127.0.0.1:9123/mcp",
          headers: [{ name: "Authorization", value: "Bearer secret-token" }],
        },
        {
          type: "http",
          name: "crossagents",
          url: "http://127.0.0.1:9200/mcp",
          headers: [{ name: "Authorization", value: "Bearer crossagent-token" }],
        },
      ],
    });
  });

  it("sanitizes dotted plugin MCP server names in session/new, session/resume, and session/load", async () => {
    const pluginServer = {
      id: "plugin:atlassian:atlassian",
      name: "atlassian.atlassian",
      timeoutMs: 30_000,
      transport: {
        type: "http" as const,
        url: "https://mcp.atlassian.com/v1/mcp",
        headers: { Authorization: "Bearer secret-token" },
      },
    };
    const expectedName = acpMcpServerName(pluginServer);
    expect(expectedName).toMatch(/^[A-Za-z0-9_-]+$/u);
    const expectedWire = [
      {
        type: "http",
        name: expectedName,
        url: "https://mcp.atlassian.com/v1/mcp",
        headers: [{ name: "Authorization", value: "Bearer secret-token" }],
      },
    ];

    const newCase = makeConfigSyncSession({ mcpServers: [pluginServer] });
    await expect(newCase.session.openThread({ model: "model-a" })).resolves.toBe("session-1");
    expect(newCase.connection.newSession).toHaveBeenCalledWith({
      cwd: "C:\\repo",
      mcpServers: expectedWire,
    });

    const resumeCase = makeConfigSyncSession({ mcpServers: [pluginServer] });
    (resumeCase.session as unknown as Record<string, unknown>)["agentSessionCapabilities"] = {
      resume: {},
    };
    await expect(
      resumeCase.session.openThread(
        { model: "model-a" },
        { providerSessionId: "session-resume", discoveredAt: new Date().toISOString() },
      ),
    ).resolves.toBe("session-resume");
    expect(resumeCase.connection.resumeSession).toHaveBeenCalledWith({
      sessionId: "session-resume",
      cwd: "C:\\repo",
      mcpServers: expectedWire,
    });

    const loadCase = makeConfigSyncSession({ mcpServers: [pluginServer] });
    await expect(
      loadCase.session.openThread(
        { model: "model-a" },
        { providerSessionId: "session-load", discoveredAt: new Date().toISOString() },
      ),
    ).resolves.toBe("session-load");
    expect(loadCase.connection.loadSession).toHaveBeenCalledWith({
      sessionId: "session-load",
      cwd: "C:\\repo",
      mcpServers: expectedWire,
    });
  });
});

describe("ACP turn config sync", () => {
  it("preserves the live status when the agent echoes a current_mode_update mid-turn", () => {
    const { listener, session } = makeConfigSyncSession({
      currentConfig: {
        model: "model-a",
        effort: "low",
        mode: "agent",
        approvalPolicy: "default",
      },
    });
    (session as unknown as Record<string, unknown>)["currentStatus"] = "working";
    (session as unknown as Record<string, unknown>)["currentAttention"] = "working";

    session.handleSessionUpdate({
      update: {
        sessionUpdate: "current_mode_update",
        currentModeId: "autopilot",
      },
    });

    expect(listener.onUpdate.calls).toContainEqual([
      expect.objectContaining({
        status: "working",
        attention: "working",
      }),
    ]);
  });

  it("preserves the live status when a config_option_update arrives mid-turn", () => {
    const { listener, session } = makeConfigSyncSession({
      currentConfig: {
        model: "model-a",
        effort: "low",
        mode: "agent",
        approvalPolicy: "default",
      },
    });
    (session as unknown as Record<string, unknown>)["currentStatus"] = "working";
    (session as unknown as Record<string, unknown>)["currentAttention"] = "working";

    session.handleSessionUpdate({
      update: {
        sessionUpdate: "config_option_update",
        configOptions: [
          {
            id: "thought-level",
            category: "thought_level",
            type: "select",
            currentValue: "high",
          },
        ],
      },
    });

    expect(listener.onUpdate.calls).toContainEqual([
      expect.objectContaining({
        status: "working",
        attention: "working",
        config: expect.objectContaining({ effort: "high" }),
      }),
    ]);
  });

  it("does not re-push a resumed session's mode back at the agent", async () => {
    const { connection, session } = makeConfigSyncSession();
    (session as unknown as Record<string, unknown>)["agentSessionCapabilities"] = { resume: {} };
    connection.resumeSession.mockResolvedValueOnce({
      modes: { currentModeId: "plan", availableModes: [{ id: "default" }, { id: "plan" }] },
      configOptions: [],
    });

    await session.openThread(
      { model: "model-a", mode: "plan" },
      { providerSessionId: "session-1", discoveredAt: new Date().toISOString() },
    );

    expect(connection.setSessionMode).not.toHaveBeenCalled();
  });

  it("adopts plan mode from a completed EnterPlanMode tool call", () => {
    // ACP only says an agent "can" announce its own mode change via
    // current_mode_update, and offers no way to read the mode mid-session.
    // Kimi Code's EnterPlanMode skips the notification, so the mode is
    // inferred from the tool stream instead — otherwise the composer would
    // keep showing Work for the rest of a session spent planning.
    const { listener, session } = makeConfigSyncSession();
    (session as unknown as Record<string, unknown>)["currentStatus"] = "working";
    (session as unknown as Record<string, unknown>)["currentAttention"] = "working";

    session.handleSessionUpdate({
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "0:tool_x",
        title: "EnterPlanMode",
        kind: "other",
        status: "pending",
      },
    });
    expect(listener.onUpdate.calls).not.toContainEqual([
      expect.objectContaining({ config: expect.objectContaining({ mode: "plan" }) }),
    ]);

    // The completed update carries no title — correlation is by tool call id.
    session.handleSessionUpdate({
      update: { sessionUpdate: "tool_call_update", toolCallId: "0:tool_x", status: "completed" },
    });

    expect(listener.onUpdate.calls).toContainEqual([
      expect.objectContaining({
        status: "working",
        attention: "working",
        config: expect.objectContaining({ mode: "plan" }),
      }),
    ]);
  });

  it("returns to agent mode when the agent leaves plan mode, keeping the approval policy", () => {
    // Adopting the entry without the exit would leave the thread claiming plan
    // mode after the agent left it — and because the config would already read
    // `plan`, nothing would re-assert it, so an edit could land while the
    // composer still showed Plan.
    const { listener, session } = makeConfigSyncSession({
      currentConfig: { model: "model-a", effort: "high", mode: "plan", approvalPolicy: "auto" },
    });

    session.handleSessionUpdate({
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "0:tool_exit",
        title: "ExitPlanMode",
        status: "pending",
      },
    });
    session.handleSessionUpdate({
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "0:tool_exit",
        status: "completed",
        content: [
          {
            type: "content",
            content: { type: "text", text: "Exited plan mode. Plan mode deactivated." },
          },
        ],
      },
    });

    expect(listener.onUpdate.calls).toContainEqual([
      expect.objectContaining({
        config: expect.objectContaining({ mode: "agent", approvalPolicy: "auto" }),
      }),
    ]);
  });

  it("stays in plan mode when the plan review only asks for revisions", () => {
    const { listener, session } = makeConfigSyncSession({
      currentConfig: { model: "model-a", effort: "high", mode: "plan", approvalPolicy: "default" },
    });

    session.handleSessionUpdate({
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "0:tool_exit",
        title: "ExitPlanMode",
        status: "pending",
      },
    });
    session.handleSessionUpdate({
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "0:tool_exit",
        status: "failed",
        content: [
          {
            type: "content",
            content: { type: "text", text: "User requested revisions. Plan mode remains active." },
          },
        ],
      },
    });

    expect(listener.onUpdate.calls).not.toContainEqual([
      expect.objectContaining({ config: expect.objectContaining({ mode: "agent" }) }),
    ]);
  });

  it("keeps the mode unchanged when EnterPlanMode fails", () => {
    const { listener, session } = makeConfigSyncSession();

    session.handleSessionUpdate({
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "0:tool_x",
        title: "EnterPlanMode",
        status: "pending",
      },
    });
    session.handleSessionUpdate({
      update: { sessionUpdate: "tool_call_update", toolCallId: "0:tool_x", status: "failed" },
    });

    expect(listener.onUpdate.calls).not.toContainEqual([
      expect.objectContaining({ config: expect.objectContaining({ mode: "plan" }) }),
    ]);
  });

  it("ignores EnterPlanMode tool calls replayed from a loaded session's history", () => {
    // On load/resume the agent's SessionModeState.currentModeId is authoritative;
    // a historical entry may since have been exited.
    const { listener, session } = makeConfigSyncSession();
    (session as unknown as Record<string, unknown>)["isReplayingHistory"] = true;

    session.handleSessionUpdate({
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "0:tool_x",
        title: "EnterPlanMode",
        status: "pending",
      },
    });
    session.handleSessionUpdate({
      update: { sessionUpdate: "tool_call_update", toolCallId: "0:tool_x", status: "completed" },
    });

    expect(listener.onUpdate.calls).not.toContainEqual([
      expect.objectContaining({ config: expect.objectContaining({ mode: "plan" }) }),
    ]);
  });

  it("does not reopen a settled turn for an out-of-band ACP tool notification", () => {
    const { listener, session } = makeConfigSyncSession();

    session.handleSessionUpdate({
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "background-task",
        title: "Background task completed",
        kind: "other",
        status: "completed",
      },
    });

    expect(listener.onRuntimeEvent.calls).toContainEqual([
      expect.objectContaining({ type: "item.started", itemType: "tool_call" }),
    ]);
    expect(listener.onUpdate.calls).not.toContainEqual([
      {
        status: "working",
        attention: "working",
      },
    ]);
  });

  it("keeps the foreground runtime turn open until its background subagent finishes", async () => {
    const { connection, listener, session } = makeConfigSyncSession();
    let resolvePrompt!: (result: { stopReason: string }) => void;
    connection.prompt.mockReturnValueOnce(
      new Promise((resolve) => {
        resolvePrompt = resolve;
      }),
    );

    const turn = session.startTurn("launch background research", {
      model: "model-a",
      effort: "low",
      mode: "agent",
      approvalPolicy: "default",
    });
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledOnce());

    session.handleSessionUpdate({
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "detached-agent",
        title: "Agent",
        status: "in_progress",
        rawInput: {
          _toolName: "task",
          subagent_type: "Explore",
          description: "Inspect mapping",
          background: true,
        },
      },
    });
    resolvePrompt({ stopReason: "end_turn" });
    await turn;

    const parentStart = listener.onRuntimeEvent.calls
      .map(([event]) => event as { type?: string; itemType?: string; itemId?: string })
      .find((event) => event.type === "item.started" && event.itemType === "tool_call");
    expect(parentStart?.itemId).toBeTruthy();
    expect(listener.onRuntimeEvent.calls).not.toContainEqual([
      expect.objectContaining({ type: "item.completed", itemId: parentStart?.itemId }),
    ]);
    expect(listener.onRuntimeEvent.calls).not.toContainEqual([
      expect.objectContaining({ type: "turn.completed" }),
    ]);
    expect(listener.onUpdate.calls.at(-1)).not.toEqual([{ status: "idle", attention: "none" }]);

    listener.onRuntimeEvent.clear();
    listener.onUpdate.clear();
    session.handleSessionUpdate({
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "The detached child completed." },
        _meta: { poracodeParentToolCallId: "detached-agent" },
      },
    });

    expect(listener.onRuntimeEvent.calls).not.toContainEqual([
      expect.objectContaining({ type: "turn.started" }),
    ]);
    expect(listener.onRuntimeEvent.calls).toContainEqual([
      expect.objectContaining({
        type: "item.started",
        itemType: "assistant_message",
        parentItemId: parentStart?.itemId,
      }),
    ]);
    expect(listener.onUpdate.calls).not.toContainEqual([{ status: "idle", attention: "none" }]);

    listener.onRuntimeEvent.clear();
    listener.onUpdate.clear();
    session.handleSessionUpdate({
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "detached-agent",
        status: "completed",
        rawInput: {
          _toolName: "task",
          subagent_type: "Explore",
          description: "Inspect mapping",
          background: true,
        },
        _meta: { poracodeDetachedSubAgentActivity: "detached-agent" },
      },
    });

    const terminalEvents = listener.onRuntimeEvent.calls.map(([event]) => event);
    expect(terminalEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "item.completed", itemId: parentStart?.itemId }),
        expect.objectContaining({ type: "turn.completed", state: "completed" }),
      ]),
    );
    expect(listener.onUpdate.calls.at(-1)).toEqual([
      {
        status: "idle",
        attention: "none",
      },
    ]);
  });

  it("keeps one continuous foreground turn across concurrent background completions", async () => {
    const { connection, listener, session } = makeConfigSyncSession();
    let resolvePrompt!: (result: { stopReason: string }) => void;
    connection.prompt.mockReturnValueOnce(
      new Promise((resolve) => {
        resolvePrompt = resolve;
      }),
    );

    const turn = session.startTurn("launch two background agents", {
      model: "model-a",
      effort: "low",
      mode: "agent",
      approvalPolicy: "default",
    });
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledOnce());
    for (const toolCallId of ["foreground-bg-a", "foreground-bg-b"]) {
      session.handleSessionUpdate({
        update: {
          sessionUpdate: "tool_call",
          toolCallId,
          title: "Agent",
          status: "in_progress",
          rawInput: { _toolName: "task", subagent_type: "Explore", background: true },
        },
      });
    }
    resolvePrompt({ stopReason: "end_turn" });
    await turn;

    for (const toolCallId of ["foreground-bg-a", "foreground-bg-b"]) {
      session.handleSessionUpdate({
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: "completed",
          rawInput: { _toolName: "task", subagent_type: "Explore", background: true },
          _meta: { poracodeDetachedSubAgentActivity: toolCallId },
        },
      });
    }

    const events = listener.onRuntimeEvent.calls.map(([event]) => event as { type?: string });
    expect(events.filter((event) => event.type === "turn.started")).toHaveLength(1);
    expect(events.filter((event) => event.type === "turn.completed")).toHaveLength(1);
    const updates = listener.onUpdate.calls.map(([update]) => update);
    expect(
      updates.filter((update) => JSON.stringify(update).includes('"status":"idle"')),
    ).toHaveLength(1);
    expect(listener.onUpdate.calls.at(-1)).toEqual([{ status: "idle", attention: "none" }]);
  });

  it("completes the turn when end_turn arrives with a never-completed foreground subagent tool call", async () => {
    // Antigravity ends turns without terminal tool_call_updates for its task
    // tool. The zombie subagent is purged by the turn close, so nothing can
    // drain an "awaiting subagents" wait — the turn must finish immediately.
    const { connection, listener, session } = makeConfigSyncSession();
    let resolvePrompt!: (result: { stopReason: string }) => void;
    connection.prompt.mockReturnValueOnce(
      new Promise((resolve) => {
        resolvePrompt = resolve;
      }),
    );

    const turn = session.startTurn("delegate work", {
      model: "model-a",
      effort: "low",
      mode: "agent",
      approvalPolicy: "default",
    });
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledOnce());

    session.handleSessionUpdate({
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "zombie-task",
        title: "Agent",
        status: "in_progress",
        rawInput: { _toolName: "task", subagent_type: "Explore", description: "Inspect" },
      },
    });
    resolvePrompt({ stopReason: "end_turn" });
    await turn;

    const events = listener.onRuntimeEvent.calls.map(([event]) => event as { type?: string });
    expect(events.filter((event) => event.type === "turn.completed")).toHaveLength(1);
    expect(listener.onRuntimeEvent.calls.at(-1)?.[0]).toMatchObject({
      type: "turn.completed",
      state: "completed",
    });
    expect(listener.onUpdate.calls.at(-1)).toEqual([{ status: "idle", attention: "none" }]);
  });

  it("keeps an awaiting foreground turn open through silence until the terminal report lands", async () => {
    vi.useFakeTimers();
    try {
      const { connection, listener, session } = makeConfigSyncSession();
      let resolvePrompt!: (result: { stopReason: string }) => void;
      connection.prompt.mockReturnValueOnce(
        new Promise((resolve) => {
          resolvePrompt = resolve;
        }),
      );

      const turn = session.startTurn("launch silent background agent", {
        model: "model-a",
        effort: "low",
        mode: "agent",
        approvalPolicy: "default",
      });
      await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledOnce());

      session.handleSessionUpdate({
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "quiet-bg",
          title: "Agent",
          status: "in_progress",
          rawInput: { _toolName: "task", subagent_type: "Explore", background: true },
        },
      });
      resolvePrompt({ stopReason: "end_turn" });
      await turn;

      // Silence alone must never auto-complete the awaiting turn; only a
      // terminal report (or the user) does.
      vi.advanceTimersByTime(10 * 60_000);
      expect(
        listener.onRuntimeEvent.calls
          .map(([event]) => event as { type?: string })
          .filter((event) => event.type === "turn.completed"),
      ).toHaveLength(0);

      session.handleSessionUpdate({
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "quiet-bg",
          status: "completed",
          content: [{ type: "text", text: "done" }],
        },
      });

      expect(listener.onRuntimeEvent.calls.at(-1)?.[0]).toMatchObject({
        type: "turn.completed",
        state: "completed",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("Stop closes an awaiting foreground turn as cancelled without waiting for reports", async () => {
    const { connection, listener, session } = makeConfigSyncSession();
    let resolvePrompt!: (result: { stopReason: string }) => void;
    connection.prompt.mockReturnValueOnce(
      new Promise((resolve) => {
        resolvePrompt = resolve;
      }),
    );

    const turn = session.startTurn("launch background agent", {
      model: "model-a",
      effort: "low",
      mode: "agent",
      approvalPolicy: "default",
    });
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledOnce());

    session.handleSessionUpdate({
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "stuck-bg",
        title: "Agent",
        status: "in_progress",
        rawInput: { _toolName: "task", subagent_type: "Explore", background: true },
      },
    });
    resolvePrompt({ stopReason: "end_turn" });
    await turn;

    await session.interruptTurn();

    expect(connection.cancel).toHaveBeenCalledWith({ sessionId: "session-1" });
    expect(listener.onRuntimeEvent.calls.at(-1)?.[0]).toMatchObject({
      type: "turn.completed",
      state: "cancelled",
    });
    expect(listener.onUpdate.calls.at(-1)).toEqual([{ status: "idle", attention: "none" }]);
  });

  it("Stop closes an awaiting foreground turn when the provider rejects cancel", async () => {
    const { connection, listener, session } = makeConfigSyncSession();
    let resolvePrompt!: (result: { stopReason: string }) => void;
    connection.prompt.mockReturnValueOnce(
      new Promise((resolve) => {
        resolvePrompt = resolve;
      }),
    );

    const turn = session.startTurn("launch background agent", {
      model: "model-a",
      effort: "low",
      mode: "agent",
      approvalPolicy: "default",
    });
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledOnce());
    session.handleSessionUpdate({
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "stuck-bg-rejected-cancel",
        title: "Agent",
        status: "in_progress",
        rawInput: { _toolName: "task", subagent_type: "Explore", background: true },
      },
    });
    resolvePrompt({ stopReason: "end_turn" });
    await turn;
    connection.cancel.mockRejectedValueOnce(new Error("no active prompt"));

    await expect(session.interruptTurn()).resolves.toBeUndefined();

    const completed = listener.onRuntimeEvent.calls
      .map(([event]) => event as { type?: string; state?: string })
      .filter((event) => event.type === "turn.completed");
    expect(completed).toEqual([expect.objectContaining({ state: "cancelled" })]);
    expect(listener.onUpdate.calls.at(-1)).toEqual([{ status: "idle", attention: "none" }]);
  });

  it("keeps an open plan in_progress while awaiting detached subagents and seals when they complete", async () => {
    const { connection, listener, session } = makeConfigSyncSession();
    let resolvePrompt!: (result: { stopReason: string }) => void;
    connection.prompt.mockReturnValueOnce(
      new Promise((resolve) => {
        resolvePrompt = resolve;
      }),
    );

    const turn = session.startTurn("delegate with plan", {
      model: "model-a",
      effort: "low",
      mode: "agent",
      approvalPolicy: "default",
    });
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledOnce());

    session.handleSessionUpdate({
      update: {
        sessionUpdate: "plan",
        entries: [
          { content: "Delegate work", status: "in_progress" },
          { content: "Verify", status: "pending" },
        ],
      },
    });
    session.handleSessionUpdate({
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "await-sub-plan",
        title: "Agent",
        status: "in_progress",
        rawInput: { _toolName: "task", subagent_type: "Explore", background: true },
      },
    });
    resolvePrompt({ stopReason: "end_turn" });
    await turn;

    const eventsBeforeReport = () =>
      listener.onRuntimeEvent.calls.map(
        ([event]) =>
          event as {
            type?: string;
            itemType?: string;
            itemId?: string;
            payload?: { steps?: Array<{ step: string; status: string }> };
          },
      );
    const planItemId = eventsBeforeReport().find(
      (event) => event.type === "item.started" && event.itemType === "plan",
    )?.itemId;
    expect(planItemId).toBeDefined();
    expect(
      eventsBeforeReport().some(
        (event) => event.type === "item.completed" && event.itemId === planItemId,
      ),
    ).toBe(false);

    session.handleSessionUpdate({
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "await-sub-plan",
        status: "completed",
        content: [{ type: "text", text: "done" }],
      },
    });

    const sealed = eventsBeforeReport().find(
      (event) => event.type === "item.completed" && event.itemId === planItemId,
    );
    expect(sealed).toMatchObject({
      type: "item.completed",
      itemId: planItemId,
      payload: {
        steps: [
          { step: "Delegate work", status: "pending" },
          { step: "Verify", status: "pending" },
        ],
      },
    });
  });

  // Antigravity's agy_acp_server holds `session/prompt` open in
  // STATE_WAITING_FOR_TASKS until every background task exits — never, for a
  // task that doesn't. The provider's stderr parser is the only end-of-reply
  // boundary; these tests drive the shared session through that signal.
  describe("prompt held open for background work (stderr turn signal)", () => {
    const WAITING_LINE =
      'I0831 14:08:16.659332 51136 local_connection.py:521] RAW WS MSG: {"trajectoryStateUpdate":{"trajectoryId":"session-1", "state":"STATE_WAITING_FOR_TASKS"}, "seqNum":"17", "timestampMicros":"1788210496658811"}';

    function heldPromptSession() {
      return makeConfigSyncSession({
        stderrTurnSignalParser: (line) =>
          line.includes('"STATE_WAITING_FOR_TASKS"') ? "background-wait" : undefined,
      });
    }

    function startHeldTurn(harness: ReturnType<typeof makeConfigSyncSession>) {
      let resolvePrompt!: (result: { stopReason: string }) => void;
      harness.connection.prompt.mockReturnValueOnce(
        new Promise((resolve) => {
          resolvePrompt = resolve;
        }),
      );
      const turn = harness.session.startTurn("run the dev server in the background", {
        model: "model-a",
        effort: "low",
        mode: "agent",
        approvalPolicy: "default",
      });
      return { turn, resolvePrompt: (result: { stopReason: string }) => resolvePrompt(result) };
    }

    it("completes the turn and goes idle at the background-wait signal", async () => {
      const { connection, listener, session } = heldPromptSession();
      const { turn, resolvePrompt } = startHeldTurn({ connection, listener, session });
      await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledOnce());

      session.handleSessionUpdate({
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "bg-cmd",
          title: "node server.js",
          kind: "execute",
          status: "in_progress",
          rawInput: { CommandLine: "node server.js", Cwd: "C:\\repo", WaitMsBeforeAsync: 500 },
        },
      });
      session.handleSessionUpdate({
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "The task is running in the background." },
        },
      });
      session.handleStderrTurnSignalLine(WAITING_LINE);

      expect(listener.onUpdate.calls.at(-1)).toEqual([{ status: "idle", attention: "none" }]);
      const events = () =>
        listener.onRuntimeEvent.calls.map(
          ([event]) => event as { type?: string; state?: string; itemId?: string },
        );
      expect(events().filter((event) => event.type === "turn.completed")).toEqual([
        expect.objectContaining({ state: "completed" }),
      ]);
      // The still-running background command row stays open as a detached
      // item — the turn close must not seal it with a stale payload.
      const commandItemId = listener.onRuntimeEvent.calls
        .map(([event]) => event as { type?: string; itemType?: string; itemId?: string })
        .find(
          (event) => event.type === "item.started" && event.itemType === "command_execution",
        )?.itemId;
      expect(commandItemId).toBeDefined();
      expect(
        events().some((event) => event.type === "item.completed" && event.itemId === commandItemId),
      ).toBe(false);

      // The task's real terminal update lands later, out of band, on the
      // original row — without repainting working.
      session.handleSessionUpdate({
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "bg-cmd",
          status: "completed",
          rawOutput: { commandLine: "node server.js", exitCode: 0, combinedOutput: "listening\n" },
        },
      });
      expect(
        events().some((event) => event.type === "item.completed" && event.itemId === commandItemId),
      ).toBe(true);
      expect(listener.onUpdate.calls.at(-1)).toEqual([{ status: "idle", attention: "none" }]);

      // The held prompt finally resolves once the task exits; the turn must
      // not be closed a second time.
      resolvePrompt({ stopReason: "end_turn" });
      await turn;
      expect(events().filter((event) => event.type === "turn.completed")).toHaveLength(1);
      expect(listener.onUpdate.calls.at(-1)).toEqual([{ status: "idle", attention: "none" }]);
    });

    it("wraps the post-task report in a synthetic turn closed by the late resolution", async () => {
      const { connection, listener, session } = heldPromptSession();
      const { turn, resolvePrompt } = startHeldTurn({ connection, listener, session });
      await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledOnce());
      session.handleSessionUpdate({
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Task started; I will report when it finishes." },
        },
      });
      session.handleStderrTurnSignalLine(WAITING_LINE);
      expect(listener.onUpdate.calls.at(-1)).toEqual([{ status: "idle", attention: "none" }]);

      // The task ends; the agent streams its report inside the still-held
      // prompt. That activity gets its own synthetic turn.
      session.handleSessionUpdate({
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "The background task has finished." },
        },
      });
      expect(listener.onUpdate.calls.at(-1)).toEqual([
        {
          status: "working",
          attention: "working",
        },
      ]);

      resolvePrompt({ stopReason: "end_turn" });
      await turn;
      const completed = listener.onRuntimeEvent.calls
        .map(([event]) => event as { type?: string; state?: string })
        .filter((event) => event.type === "turn.completed");
      expect(completed).toEqual([
        expect.objectContaining({ state: "completed" }),
        expect.objectContaining({ state: "completed" }),
      ]);
      expect(listener.onUpdate.calls.at(-1)).toEqual([{ status: "idle", attention: "none" }]);
    });

    it("queues a follow-up startTurn behind the held prompt", async () => {
      const { connection, listener, session } = heldPromptSession();
      const { resolvePrompt } = startHeldTurn({ connection, listener, session });
      await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledOnce());
      session.handleStderrTurnSignalLine(WAITING_LINE);

      // ACP takes one prompt per session at a time: the follow-up must wait
      // for the held prompt to settle instead of racing a second one out.
      const secondTurn = session.startTurn("follow-up message", {
        model: "model-a",
        effort: "low",
        mode: "agent",
        approvalPolicy: "default",
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(connection.prompt).toHaveBeenCalledOnce();

      resolvePrompt({ stopReason: "end_turn" });
      await secondTurn;
      expect(connection.prompt).toHaveBeenCalledTimes(2);
      expect(listener.onUpdate.calls.at(-1)).toEqual([{ status: "idle", attention: "none" }]);
    });
  });

  describe("prompt held open for background work (provider-declared hold)", () => {
    function heldPromptSession() {
      return makeConfigSyncSession();
    }

    function startHeldTurn(harness: ReturnType<typeof makeConfigSyncSession>) {
      let resolvePrompt!: (result: { stopReason: string }) => void;
      harness.connection.prompt.mockReturnValueOnce(
        new Promise((resolve) => {
          resolvePrompt = resolve;
        }),
      );
      const turn = harness.session.startTurn("run the dev server in the background", {
        model: "model-a",
        effort: "low",
        mode: "agent",
        approvalPolicy: "default",
      });
      return { turn, resolvePrompt: (result: { stopReason: string }) => resolvePrompt(result) };
    }

    it("completes the turn and goes idle when the provider declares the hold", async () => {
      const { connection, listener, session } = heldPromptSession();
      const { turn, resolvePrompt } = startHeldTurn({ connection, listener, session });
      await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledOnce());

      // The recorded 1.5.2 wire: a plain exec row, no `WaitMsBeforeAsync`.
      session.handleSessionUpdate({
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "session-1:2",
          title: "sleep 119",
          kind: "execute",
          status: "in_progress",
          rawInput: { command_line: "sleep 119", working_dir: "/w" },
        },
      });
      session.handleSessionUpdate({
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "The task is running in the background." },
        },
      });
      session.holdTurnForBackgroundWork();

      expect(listener.onUpdate.calls.at(-1)).toEqual([{ status: "idle", attention: "none" }]);
      const events = () =>
        listener.onRuntimeEvent.calls.map(
          ([event]) => event as { type?: string; state?: string; itemId?: string },
        );
      expect(events().filter((event) => event.type === "turn.completed")).toEqual([
        expect.objectContaining({ state: "completed" }),
      ]);
      const commandItemId = listener.onRuntimeEvent.calls
        .map(([event]) => event as { type?: string; itemType?: string; itemId?: string })
        .find(
          (event) => event.type === "item.started" && event.itemType === "command_execution",
        )?.itemId;
      expect(commandItemId).toBeDefined();
      expect(
        events().some((event) => event.type === "item.completed" && event.itemId === commandItemId),
      ).toBe(false);

      // The task's real terminal update lands later, out of band, on the
      // original row — without repainting working.
      session.handleSessionUpdate({
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "session-1:2",
          status: "completed",
          rawOutput: { exitCode: 0, combinedOutput: "" },
        },
      });
      expect(
        events().some((event) => event.type === "item.completed" && event.itemId === commandItemId),
      ).toBe(true);
      expect(listener.onUpdate.calls.at(-1)).toEqual([{ status: "idle", attention: "none" }]);

      resolvePrompt({ stopReason: "end_turn" });
      await turn;
      expect(events().filter((event) => event.type === "turn.completed")).toHaveLength(1);
      expect(listener.onUpdate.calls.at(-1)).toEqual([{ status: "idle", attention: "none" }]);
    });

    it("ignores the hold when no runtime turn is open", () => {
      const { listener, session } = makeConfigSyncSession();
      listener.onUpdate.clear();
      listener.onRuntimeEvent.clear();

      session.holdTurnForBackgroundWork();

      expect(listener.onUpdate.calls).toEqual([]);
      const completed = listener.onRuntimeEvent.calls
        .map(([event]) => event as { type?: string })
        .filter((event) => event.type === "turn.completed");
      expect(completed).toHaveLength(0);
    });

    it("preserves open plan state across background hold and orphan turn idle until final settlement", async () => {
      const { connection, listener, session } = heldPromptSession();
      const { turn, resolvePrompt } = startHeldTurn({ connection, listener, session });
      await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledOnce());

      vi.useFakeTimers();
      try {
        session.handleSessionUpdate({
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "plan-call-1",
            title: "todo_write",
            kind: "other",
            status: "completed",
            rawInput: {
              todos: [
                { content: "Step 1", status: "in_progress" },
                { content: "Step 2", status: "pending" },
              ],
            },
          },
        });
        session.handleSessionUpdate({
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "bg-1",
            title: "dev server",
            kind: "execute",
            status: "in_progress",
            rawInput: { command: "bun run dev" },
          },
        });
        session.handleSessionUpdate({
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Waiting on task." },
          },
        });

        session.holdTurnForBackgroundWork();

        const planEvents = () =>
          listener.onRuntimeEvent.calls
            .map(
              ([event]) =>
                event as {
                  type?: string;
                  itemType?: string;
                  itemId?: string;
                  payload?: { steps?: Array<{ step: string; status: string }> };
                },
            )
            .filter(
              (event) =>
                event.itemType === "plan" ||
                (event.itemId !== undefined && event.itemId.startsWith("plan-")),
            );
        const startedPlans = planEvents().filter((event) => event.type === "item.started");
        expect(startedPlans).toHaveLength(1);
        const planItemId = startedPlans[0]!.itemId!;
        expect(planEvents().some((event) => event.type === "item.completed")).toBe(false);

        // Post-hold wakeup during orphan turn updates the SAME plan item ID.
        session.handleSessionUpdate({
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Task woke up; advancing to Step 2." },
          },
        });
        session.handleSessionUpdate({
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "plan-call-2",
            title: "todo_write",
            kind: "other",
            status: "completed",
            rawInput: {
              todos: [
                { content: "Step 1", status: "completed" },
                { content: "Step 2", status: "in_progress" },
              ],
            },
          },
        });
        expect(planEvents().filter((event) => event.type === "item.started")).toHaveLength(1);
        expect(planEvents().at(-1)).toMatchObject({
          type: "item.updated",
          itemId: planItemId,
          payload: {
            steps: [
              { step: "Step 1", status: "completed" },
              { step: "Step 2", status: "in_progress" },
            ],
          },
        });

        // Orphan turn idles out while prompt stays held -> plan must remain open & in_progress.
        vi.advanceTimersByTime(20_001);
        expect(listener.onUpdate.calls.at(-1)).toEqual([{ status: "idle", attention: "none" }]);
        expect(planEvents().some((event) => event.type === "item.completed")).toBe(false);

        // Held prompt finally settles with no open orphan turn -> seals the plan once without duplicating turn.completed.
        resolvePrompt({ stopReason: "end_turn" });
        await turn;

        expect(planEvents().filter((event) => event.type === "item.completed")).toEqual([
          expect.objectContaining({
            type: "item.completed",
            itemId: planItemId,
            payload: {
              steps: [
                { step: "Step 1", status: "completed" },
                { step: "Step 2", status: "pending" },
              ],
            },
          }),
        ]);
        const completedTurns = listener.onRuntimeEvent.calls
          .map(([event]) => event as { type?: string })
          .filter((event) => event.type === "turn.completed");
        expect(completedTurns).toHaveLength(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it("seals a preserved open plan immediately on interruptTurn even between orphan turns", async () => {
      const { connection, listener, session } = heldPromptSession();
      const { turn, resolvePrompt } = startHeldTurn({ connection, listener, session });
      await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledOnce());

      session.handleSessionUpdate({
        update: {
          sessionUpdate: "plan",
          entries: [{ content: "Long step", status: "in_progress" }],
        },
      });
      session.handleSessionUpdate({
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Waiting." },
        },
      });
      session.holdTurnForBackgroundWork();

      const planId = listener.onRuntimeEvent.calls
        .map(([event]) => event as { type?: string; itemType?: string; itemId?: string })
        .find((event) => event.type === "item.started" && event.itemType === "plan")?.itemId;
      expect(planId).toBeDefined();

      await session.interruptTurn();
      const sealed = listener.onRuntimeEvent.calls
        .map(
          ([event]) =>
            event as {
              type?: string;
              itemId?: string;
              payload?: { steps?: Array<{ step: string; status: string }> };
            },
        )
        .filter((event) => event.type === "item.completed" && event.itemId === planId);
      expect(sealed).toEqual([
        expect.objectContaining({
          type: "item.completed",
          itemId: planId,
          payload: { steps: [{ step: "Long step", status: "pending" }] },
        }),
      ]);

      resolvePrompt({ stopReason: "cancelled" });
      await turn;
      expect(
        listener.onRuntimeEvent.calls
          .map(([event]) => event as { type?: string; itemId?: string })
          .filter((event) => event.type === "item.completed" && event.itemId === planId),
      ).toHaveLength(1);
    });

    it("emits no extra plan completion when all steps completed before the held prompt resolves", async () => {
      const { connection, listener, session } = heldPromptSession();
      const { turn, resolvePrompt } = startHeldTurn({ connection, listener, session });
      await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledOnce());

      session.handleSessionUpdate({
        update: {
          sessionUpdate: "plan",
          entries: [{ content: "Only step", status: "in_progress" }],
        },
      });
      session.handleSessionUpdate({
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Waiting." },
        },
      });
      session.holdTurnForBackgroundWork();

      session.handleSessionUpdate({
        update: {
          sessionUpdate: "plan",
          entries: [{ content: "Only step", status: "completed" }],
        },
      });
      const completedPlansBeforeResolve = () =>
        listener.onRuntimeEvent.calls
          .map(([event]) => event as { type?: string; itemId?: string })
          .filter((event) => event.type === "item.completed" && event.itemId?.startsWith("plan-"));
      expect(completedPlansBeforeResolve()).toHaveLength(1);

      resolvePrompt({ stopReason: "end_turn" });
      await turn;
      expect(completedPlansBeforeResolve()).toHaveLength(1);
    });

    it("closes an active orphan report turn as cancelled when an unsuperseded held prompt settles cancelled", async () => {
      const { connection, listener, session } = heldPromptSession();
      const { turn, resolvePrompt } = startHeldTurn({ connection, listener, session });
      await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledOnce());

      session.holdTurnForBackgroundWork();
      session.handleSessionUpdate({
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Interrupted report chunk" },
        },
      });

      resolvePrompt({ stopReason: "cancelled" });
      await turn;

      const completedTurns = listener.onRuntimeEvent.calls
        .map(([event]) => event as { type?: string; state?: string })
        .filter((event) => event.type === "turn.completed");
      expect(completedTurns).toHaveLength(2);
      expect(completedTurns.at(-1)?.state).toBe("cancelled");
    });

    it("emits turn.completed before status idle when completing a turn for background wait", async () => {
      const { connection, listener, session } = heldPromptSession();
      const { turn, resolvePrompt } = startHeldTurn({ connection, listener, session });
      await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledOnce());

      const order: string[] = [];
      listener.onRuntimeEvent.observe((event) => {
        if ((event as { type?: string }).type === "turn.completed") {
          order.push("turn.completed");
        }
      });
      listener.onUpdate.observe((update) => {
        if ((update as { status?: string }).status === "idle") {
          order.push("status.idle");
        }
      });

      expect(session.holdTurnForBackgroundWork()).toBe(true);
      expect(order).toEqual(["turn.completed", "status.idle"]);

      resolvePrompt({ stopReason: "end_turn" });
      await turn;
    });

    it("does not reopen a dropped session for an already-held prompt without prior activity", async () => {
      const { connection, listener, session } = makeConfigSyncSession({
        agentLoadSession: true,
        isDroppedSessionError: (error) => error instanceof Error && error.message === "dropped",
      });
      let rejectPrompt!: (error: unknown) => void;
      connection.prompt.mockReturnValueOnce(
        new Promise((_resolve, reject) => {
          rejectPrompt = reject;
        }),
      );

      const turn = session.startTurn("bg without updates", {
        model: "model-a",
        effort: "low",
        mode: "agent",
        approvalPolicy: "default",
      });
      await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledOnce());

      expect(session.holdTurnForBackgroundWork()).toBe(true);
      rejectPrompt(new Error("dropped"));
      await turn;

      expect(connection.loadSession).not.toHaveBeenCalled();
      expect(connection.prompt).toHaveBeenCalledOnce();
      expect(listener.onClose.calls).toHaveLength(1);
    });
  });

  it("stays working until all concurrently reporting detached subagents complete", () => {
    const { listener, session } = makeConfigSyncSession();
    for (const toolCallId of ["detached-a", "detached-b"]) {
      session.handleSessionUpdate({
        update: {
          sessionUpdate: "tool_call",
          toolCallId,
          title: "Agent",
          status: "in_progress",
          rawInput: {
            _toolName: "task",
            subagent_type: "Explore",
            background: true,
          },
        },
      });
    }
    listener.onRuntimeEvent.clear();
    listener.onUpdate.clear();

    for (const toolCallId of ["detached-a", "detached-b"]) {
      session.handleSessionUpdate({
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `${toolCallId} reporting` },
          _meta: {
            poracodeNewAssistantItem: true,
            poracodeDetachedSubAgentActivity: toolCallId,
          },
        },
      });
    }
    expect(
      listener.onRuntimeEvent.calls
        .map(([event]) => event as { type?: string })
        .filter((event) => event.type === "turn.started"),
    ).toHaveLength(1);
    expect(listener.onUpdate.calls).toContainEqual([
      {
        status: "working",
        attention: "working",
      },
    ]);

    listener.onRuntimeEvent.clear();
    listener.onUpdate.clear();
    session.handleSessionUpdate({
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "detached-a",
        status: "completed",
        rawInput: { _toolName: "task", subagent_type: "Explore", background: true },
        _meta: { poracodeDetachedSubAgentActivity: "detached-a" },
      },
    });
    expect(listener.onRuntimeEvent.calls).not.toContainEqual([
      expect.objectContaining({ type: "turn.completed" }),
    ]);
    expect(listener.onUpdate.calls).not.toContainEqual([{ status: "idle", attention: "none" }]);

    session.handleSessionUpdate({
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "detached-b",
        status: "completed",
        rawInput: { _toolName: "task", subagent_type: "Explore", background: true },
        _meta: { poracodeDetachedSubAgentActivity: "detached-b" },
      },
    });
    expect(listener.onRuntimeEvent.calls).toContainEqual([
      expect.objectContaining({ type: "turn.completed", state: "completed" }),
    ]);
    expect(listener.onUpdate.calls.at(-1)).toEqual([{ status: "idle", attention: "none" }]);
  });

  it("cancels and closes an active detached subagent turn on interruptTurn", async () => {
    const { connection, listener, session } = makeConfigSyncSession();
    session.handleSessionUpdate({
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "detached-stop",
        title: "Agent",
        status: "in_progress",
        rawInput: { _toolName: "task", subagent_type: "Explore", background: true },
      },
    });
    session.handleSessionUpdate({
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "detached-stop reporting" },
        _meta: {
          poracodeNewAssistantItem: true,
          poracodeDetachedSubAgentActivity: "detached-stop",
        },
      },
    });
    expect((session as unknown as { agentWorkInFlight: boolean }).agentWorkInFlight).toBe(true);
    listener.onRuntimeEvent.clear();
    listener.onUpdate.clear();

    await session.interruptTurn();

    expect(connection.cancel).toHaveBeenCalledWith({ sessionId: "session-1" });
    expect(listener.onRuntimeEvent.calls).toContainEqual([
      expect.objectContaining({ type: "turn.completed", state: "cancelled" }),
    ]);
    expect(listener.onUpdate.calls.at(-1)).toEqual([{ status: "idle", attention: "none" }]);
    expect((session as unknown as { agentWorkInFlight: boolean }).agentWorkInFlight).toBe(false);
  });

  it("closes an active detached subagent turn on forceCompleteTurn", () => {
    const { listener, session } = makeConfigSyncSession();
    session.handleSessionUpdate({
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "detached-force",
        title: "Agent",
        status: "in_progress",
        rawInput: { _toolName: "task", subagent_type: "Explore", background: true },
      },
    });
    session.handleSessionUpdate({
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "detached-force reporting" },
        _meta: {
          poracodeNewAssistantItem: true,
          poracodeDetachedSubAgentActivity: "detached-force",
        },
      },
    });
    listener.onRuntimeEvent.clear();

    session.forceCompleteTurn();

    expect(listener.onRuntimeEvent.calls).toContainEqual([
      expect.objectContaining({ type: "turn.completed", state: "cancelled" }),
    ]);
    expect((session as unknown as { agentWorkInFlight: boolean }).agentWorkInFlight).toBe(false);
  });

  it("silently closes an active detached subagent turn when startTurn opens a foreground turn", async () => {
    const { connection, listener, session } = makeConfigSyncSession();
    let resolvePrompt!: (value: { stopReason: string }) => void;
    connection.prompt.mockReturnValueOnce(
      new Promise((resolve) => {
        resolvePrompt = resolve;
      }),
    );
    session.handleSessionUpdate({
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "detached-supersede",
        title: "Agent",
        status: "in_progress",
        rawInput: { _toolName: "task", subagent_type: "Explore", background: true },
      },
    });
    session.handleSessionUpdate({
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "detached-supersede reporting" },
        _meta: {
          poracodeNewAssistantItem: true,
          poracodeDetachedSubAgentActivity: "detached-supersede",
        },
      },
    });
    listener.onUpdate.clear();

    const turn = session.startTurn("foreground prompt", {
      model: "model-a",
      effort: "low",
      mode: "agent",
      approvalPolicy: "default",
    });
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledOnce());

    // The foreground prompt is open and working; a late completion of the old
    // detached subagent must NOT flip the active foreground turn to idle.
    session.handleSessionUpdate({
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "detached-supersede",
        status: "completed",
        rawInput: { _toolName: "task", subagent_type: "Explore", background: true },
        _meta: { poracodeDetachedSubAgentActivity: "detached-supersede" },
      },
    });
    expect(listener.onUpdate.calls.at(-1)).toEqual([{ status: "working", attention: "working" }]);

    resolvePrompt({ stopReason: "end_turn" });
    await turn;
    expect(listener.onUpdate.calls.at(-1)).toEqual([{ status: "idle", attention: "none" }]);
  });

  it("does not open a detached turn from subagent output while foregroundTurnOpen awaits config sync", async () => {
    const { connection, listener, session } = makeConfigSyncSession();
    session.handleSessionUpdate({
      update: {
        sessionUpdate: "config_option_update",
        configOptions: [
          {
            id: "model",
            category: "model",
            type: "select",
            currentValue: "model-a",
            options: [
              { value: "model-a", name: "Model A" },
              { value: "model-b", name: "Model B" },
            ],
          },
        ],
      },
    });
    session.handleSessionUpdate({
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "detached-during-open",
        title: "Agent",
        status: "in_progress",
        rawInput: { _toolName: "task", subagent_type: "Explore", background: true },
      },
    });

    let resolveConfig!: (value: { configOptions: unknown[] }) => void;
    connection.setSessionConfigOption.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveConfig = resolve;
      }),
    );
    let resolvePrompt!: (value: { stopReason: string }) => void;
    connection.prompt.mockReturnValueOnce(
      new Promise((resolve) => {
        resolvePrompt = resolve;
      }),
    );
    listener.onRuntimeEvent.clear();

    const turn = session.startTurn("foreground prompt", {
      model: "model-b",
      effort: "low",
      mode: "agent",
      approvalPolicy: "default",
    });
    await vi.waitFor(() => expect(connection.setSessionConfigOption).toHaveBeenCalledOnce());

    // Foreground turn is opening (`foregroundTurnOpen === true`, `promptInFlight === false`):
    // a detached-subagent notification arriving now must NOT start a competing detachedTurnId.
    session.handleSessionUpdate({
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Subagent report during config sync" },
        _meta: {
          poracodeNewAssistantItem: true,
          poracodeDetachedSubAgentActivity: "detached-during-open",
        },
      },
    });
    expect((session as unknown as { detachedTurnId?: string }).detachedTurnId).toBeUndefined();

    resolveConfig({
      configOptions: [
        {
          id: "model",
          category: "model",
          type: "select",
          currentValue: "model-b",
          options: [
            { value: "model-a", name: "Model A" },
            { value: "model-b", name: "Model B" },
          ],
        },
      ],
    });
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledOnce());
    resolvePrompt({ stopReason: "end_turn" });
    await turn;
  });

  it("does not reopen detachedTurnId on suppressed output chunks after interruptTurn", async () => {
    const { listener, session } = makeConfigSyncSession({
      behavior: { suppressOutputAfterInterrupt: true },
    });
    session.handleSessionUpdate({
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "detached-suppressed",
        title: "Agent",
        status: "in_progress",
        rawInput: { _toolName: "task", subagent_type: "Explore", background: true },
      },
    });
    session.handleSessionUpdate({
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "detached reporting" },
        _meta: {
          poracodeNewAssistantItem: true,
          poracodeDetachedSubAgentActivity: "detached-suppressed",
        },
      },
    });

    await session.interruptTurn();
    listener.onRuntimeEvent.clear();
    listener.onUpdate.clear();

    // Post-interrupt trailing chunks for the detached subagent are suppressed and must
    // neither emit new turns/output nor reopen detachedTurnId.
    session.handleSessionUpdate({
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "suppressed trailing chunk" },
        _meta: {
          poracodeDetachedSubAgentActivity: "detached-suppressed",
        },
      },
    });
    expect((session as unknown as { detachedTurnId?: string }).detachedTurnId).toBeUndefined();
    expect(listener.onRuntimeEvent.calls).toEqual([]);
    expect(listener.onUpdate.calls).toEqual([]);

    session.handleSessionUpdate({
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "suppressed new item chunk" },
        _meta: {
          poracodeNewAssistantItem: true,
          poracodeDetachedSubAgentActivity: "detached-suppressed",
        },
      },
    });
    expect((session as unknown as { detachedTurnId?: string }).detachedTurnId).toBeUndefined();
    expect(
      listener.onRuntimeEvent.calls.some(([event]) => {
        const type = (event as { type?: string }).type;
        return type === "turn.started" || type === "item.started" || type === "item.updated";
      }),
    ).toBe(false);
    expect(listener.onUpdate.calls).toEqual([]);
  });

  it("allows live config writes via configControl while a prompt is held for background work", async () => {
    const { connection, session } = makeConfigSyncSession();
    let resolvePrompt!: (value: { stopReason: string }) => void;
    connection.prompt.mockReturnValueOnce(
      new Promise((resolve) => {
        resolvePrompt = resolve;
      }),
    );
    const turn = session.startTurn("run bg task", {
      model: "model-a",
      effort: "low",
      mode: "agent",
      approvalPolicy: "default",
    });
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledOnce());

    const configControl = (
      session as unknown as {
        configControl: { setConfigOption(id: string, value: string): Promise<void> };
      }
    ).configControl;
    (
      session as unknown as {
        sessionConfigSync: { rememberOptions(modes: string[], options: unknown[]): void };
      }
    ).sessionConfigSync.rememberOptions(
      [],
      [
        {
          id: "thought_level",
          category: "thought_level",
          type: "select",
          currentValue: "low",
          options: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
          ],
        },
      ],
    );

    // While foreground prompt is active (not held), config writes conflict.
    await expect(configControl.setConfigOption("thought_level", "medium")).rejects.toMatchObject({
      reason: "conflict",
    });

    // Once held for background work, the session is idle and config writes succeed.
    expect(session.holdTurnForBackgroundWork()).toBe(true);
    connection.setSessionConfigOption.mockResolvedValueOnce({
      configOptions: [
        {
          id: "thought_level",
          category: "thought_level",
          type: "select",
          currentValue: "medium",
          options: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
          ],
        },
      ],
    });
    await expect(configControl.setConfigOption("thought_level", "medium")).resolves.toBeUndefined();

    resolvePrompt({ stopReason: "end_turn" });
    await turn;
  });

  it("keeps an in-flight turn working when its ACP tool call starts", () => {
    const { listener, session } = makeConfigSyncSession();
    (session as unknown as Record<string, unknown>)["promptInFlight"] = true;

    session.handleSessionUpdate({
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "foreground-task",
        title: "Run checks",
        kind: "execute",
        status: "in_progress",
      },
    });

    expect(listener.onUpdate.calls).toContainEqual([
      {
        status: "working",
        attention: "working",
      },
    ]);
  });

  it("retains config-option metadata during replay suppression without emitting it", async () => {
    const { connection, listener, session } = makeConfigSyncSession({
      currentConfig: {
        model: "model-a",
        effort: "low",
        mode: "agent",
        approvalPolicy: "default",
      },
    });
    (session as unknown as Record<string, unknown>)["replayHistoryUntil"] = Date.now() + 10_000;
    const updatedOptions = [
      {
        id: "thought-replayed",
        category: "thought_level",
        type: "select",
        currentValue: "low",
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
        ],
      },
    ];

    session.handleSessionUpdate({
      update: { sessionUpdate: "config_option_update", configOptions: updatedOptions },
    });

    expect(listener.onUpdate.calls).toEqual([]);
    connection.setSessionConfigOption.mockResolvedValueOnce({ configOptions: updatedOptions });
    await session.startTurn("continue", {
      model: "model-a",
      effort: "high",
      mode: "agent",
      approvalPolicy: "default",
    });
    expect(connection.setSessionConfigOption).toHaveBeenCalledWith({
      sessionId: "session-1",
      configId: "thought-replayed",
      value: "high",
    });
  });

  it("applies model, effort, and fast changes on a subsequent startTurn", async () => {
    const { connection, session } = makeConfigSyncSession({
      currentConfig: {
        model: "grok-4.6",
        effort: "high",
        fast: true,
        mode: "agent",
        approvalPolicy: "default",
      },
    });
    session.handleSessionUpdate({
      update: {
        sessionUpdate: "config_option_update",
        configOptions: [
          {
            id: "model",
            category: "model",
            type: "select",
            currentValue: "grok-4.6",
            options: [
              { value: "grok-4.6", name: "Grok 4.6" },
              { value: "gpt-5.5", name: "GPT-5.5" },
            ],
          },
          {
            id: "effort",
            category: "thought_level",
            type: "select",
            currentValue: "high",
            options: [
              { value: "low", name: "Low" },
              { value: "high", name: "High" },
            ],
          },
          {
            id: "fast",
            category: "model_config",
            type: "select",
            currentValue: "true",
            options: [
              { value: "false", name: "Off" },
              { value: "true", name: "Fast" },
            ],
          },
        ],
      },
    });
    connection.setSessionConfigOption.mockResolvedValue({
      configOptions: [
        {
          id: "model",
          category: "model",
          type: "select",
          currentValue: "gpt-5.5",
          options: [
            { value: "grok-4.6", name: "Grok 4.6" },
            { value: "gpt-5.5", name: "GPT-5.5" },
          ],
        },
        {
          id: "effort",
          category: "thought_level",
          type: "select",
          currentValue: "high",
          options: [
            { value: "low", name: "Low" },
            { value: "high", name: "High" },
          ],
        },
        {
          id: "fast",
          category: "model_config",
          type: "select",
          currentValue: "true",
          options: [
            { value: "false", name: "Off" },
            { value: "true", name: "Fast" },
          ],
        },
      ],
    });

    await session.startTurn("steer replacement", {
      model: "gpt-5.5",
      effort: "low",
      fast: false,
      mode: "agent",
      approvalPolicy: "default",
    });

    expect(
      connection.setSessionConfigOption.mock.calls.map(([call]) => [call.configId, call.value]),
    ).toEqual([
      ["model", "gpt-5.5"],
      ["effort", "low"],
      ["fast", "false"],
    ]);
  });

  it("does not mark restored session replay as working", () => {
    const { listener, session } = makeConfigSyncSession();
    (session as unknown as Record<string, unknown>)["isReplayingHistory"] = true;

    session.handleSessionUpdate({
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tool-1",
        title: "Read file",
        status: "completed",
      },
    });

    expect(listener.onUpdate.calls).toEqual([]);
  });

  it("continues suppressing late Gemini loadSession history replay after the RPC resolves", () => {
    const { listener, session } = makeConfigSyncSession();
    (session as unknown as Record<string, unknown>)["replayHistoryUntil"] = Date.now() + 500;

    session.handleSessionUpdate({
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "restored assistant message" },
      },
    });

    expect(listener.onRuntimeEvent.calls).toEqual([]);
    expect(listener.onUpdate.calls).toEqual([]);
  });

  it("surfaces available ACP slash commands from session updates", () => {
    const { listener, session } = makeConfigSyncSession();

    session.handleSessionUpdate({
      update: {
        sessionUpdate: "available_commands_update",
        availableCommands: [
          {
            name: "plan",
            description: "Create a plan",
            input: { hint: "<topic>" },
          },
        ],
      },
    });

    expect(listener.onUpdate.calls).toContainEqual([
      expect.objectContaining({
        slashCommands: [
          {
            id: "plan",
            label: "plan — Create a plan",
            description: "Create a plan",
            argumentHint: "<topic>",
          },
        ],
      }),
    ]);
  });

  it("replays slash commands that arrive before the listener is attached", () => {
    const { listener, session } = makeConfigSyncSession();
    (session as unknown as Record<string, unknown>)["listener"] = undefined;
    (session as unknown as Record<string, unknown>)["isReplayingHistory"] = true;

    session.handleSessionUpdate({
      update: {
        sessionUpdate: "available_commands_update",
        availableCommands: [{ name: "review", description: "Review the changes" }],
      },
    });

    session.setListener(listener);

    expect(listener.onUpdate.calls).toContainEqual([
      expect.objectContaining({
        slashCommands: [
          {
            id: "review",
            label: "review — Review the changes",
            description: "Review the changes",
          },
        ],
      }),
    ]);
  });

  it("does not treat session metadata updates as working", () => {
    const { listener, session } = makeConfigSyncSession();

    session.handleSessionUpdate({
      update: {
        sessionUpdate: "session_info_update",
        title: "Restored topic",
      },
    });

    expect(listener.onUpdate.calls).toEqual([]);
  });

  it("cancels active ACP turns immediately when a prompt is in flight", async () => {
    const { connection, session } = makeConfigSyncSession();
    const killAllAcpTerminals = vi.fn<() => void>();
    (session as unknown as Record<string, unknown>)["_terminalManager"] = {
      killAllAcpTerminals,
    };
    (session as unknown as Record<string, unknown>)["promptInFlight"] = true;

    await session.interruptTurn();

    expect(connection.cancel).toHaveBeenCalledWith({ sessionId: "session-1" });
    expect(killAllAcpTerminals).toHaveBeenCalledOnce();
  });

  it("wires permission resolution and interrupt cancellation through the request coordinator", async () => {
    const { listener, session } = makeConfigSyncSession();
    const request: RequestPermissionRequest = {
      sessionId: "session-1",
      toolCall: { toolCallId: "tool-1", title: "Run tests", kind: "execute" },
      options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }],
    };

    const selected = session.handlePermissionRequest(request);
    await session.resolveServerRequest(openedRequestIds(listener.onRuntimeEvent)[0]!, {
      optionId: "once",
    });
    await expect(selected).resolves.toEqual({
      outcome: { outcome: "selected", optionId: "once" },
    });
    expect(listener.onUpdate.calls.at(-1)).toEqual([
      {
        status: "working",
        attention: "working",
      },
    ]);

    const cancelled = session.handlePermissionRequest(request);
    const cancelledRequestId = openedRequestIds(listener.onRuntimeEvent)[1];
    await session.interruptTurn();
    await expect(cancelled).resolves.toEqual({ outcome: { outcome: "cancelled" } });
    expect(listener.onRuntimeEvent.calls.at(-1)).toEqual([
      {
        type: "request.resolved",
        threadId: "thread-1",
        requestId: cancelledRequestId,
        outcome: "cancelled",
      },
    ]);
  });

  it("keeps ordinary end_turn results completed when no interrupt was requested", async () => {
    const { listener, session } = makeConfigSyncSession();

    await session.startTurn("hello", {
      model: "model-a",
      effort: "low",
      mode: "agent",
      approvalPolicy: "default",
    });

    expect(listener.onRuntimeEvent.calls.at(-1)?.[0]).toMatchObject({
      type: "turn.completed",
      state: "completed",
    });
  });

  it("preserves native cancelled stop reasons for other ACP agents", async () => {
    const { connection, listener, session } = makeConfigSyncSession();
    connection.prompt.mockResolvedValueOnce({ stopReason: "cancelled" });

    await session.startTurn("hello", {
      model: "model-a",
      effort: "low",
      mode: "agent",
      approvalPolicy: "default",
    });

    expect(listener.onRuntimeEvent.calls.at(-1)?.[0]).toMatchObject({
      type: "turn.completed",
      state: "cancelled",
    });
  });

  it("normalizes interrupt-acknowledged end_turn results to cancelled", async () => {
    const { connection, listener, session } = makeConfigSyncSession();
    let resolvePrompt: ((value: { stopReason: string }) => void) | undefined;
    connection.prompt.mockReturnValueOnce(
      new Promise<{ stopReason: string }>((resolve) => {
        resolvePrompt = resolve;
      }),
    );

    const turnPromise = session.startTurn("hello", {
      model: "model-a",
      effort: "low",
      mode: "agent",
      approvalPolicy: "default",
    });
    // Wait until the prompt is actually issued (and `promptInFlight` true) so
    // the interrupt takes the direct-cancel path rather than staging.
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledOnce());

    await session.interruptTurn();
    expect(connection.cancel).toHaveBeenCalledWith({ sessionId: "session-1" });

    session.handleSessionUpdate({
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Info: Operation cancelled by user" },
      },
    });
    expect(listener.onRuntimeEvent.calls).toContainEqual([
      expect.objectContaining({
        type: "content.delta",
        stream: "assistant_text",
        delta: "Info: Operation cancelled by user",
      }),
    ]);

    resolvePrompt?.({ stopReason: "end_turn" });
    await turnPromise;

    expect(listener.onRuntimeEvent.calls.at(-1)?.[0]).toMatchObject({
      type: "turn.completed",
      state: "cancelled",
    });
    expect(listener.onUpdate.calls.at(-1)).toEqual([
      {
        status: "idle",
        attention: "none",
      },
    ]);
  });

  it("stops painting agent output immediately after interrupt when the provider opts in", async () => {
    const { connection, listener, session } = makeConfigSyncSession({
      behavior: { suppressOutputAfterInterrupt: true },
    });
    let resolvePrompt!: (value: { stopReason: string }) => void;
    let resolveCancel!: () => void;
    connection.prompt.mockReturnValueOnce(
      new Promise((resolve) => {
        resolvePrompt = resolve;
      }),
    );
    connection.cancel.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveCancel = resolve;
      }),
    );

    const turnPromise = session.startTurn("hello", {
      model: "model-a",
      effort: "low",
      mode: "agent",
      approvalPolicy: "default",
    });
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledOnce());
    listener.onRuntimeEvent.clear();

    const interruptPromise = session.interruptTurn();
    session.handleSessionUpdate({
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Info: Operation cancelled by user" },
      },
    });
    session.handleSessionUpdate({
      update: {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "late reasoning" },
      },
    });

    const postInterruptEvents = listener.onRuntimeEvent.calls.map(
      ([event]) => event as { type: string; stream?: string; itemId?: string },
    );
    expect(postInterruptEvents).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "content.delta",
          stream: expect.stringMatching(/^(?:assistant|reasoning)_text$/),
        }),
      ]),
    );
    resolveCancel();
    await interruptPromise;
    resolvePrompt({ stopReason: "end_turn" });
    await turnPromise;
    listener.onRuntimeEvent.clear();
    listener.onUpdate.clear();
    session.handleSessionUpdate({
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "late output after prompt settlement" },
      },
    });
    session.handleSessionUpdate({
      update: {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "late reasoning after prompt settlement" },
      },
    });
    expect(
      listener.onRuntimeEvent.calls.map(([event]) => event as { type: string; stream?: string }),
    ).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "content.delta",
          stream: expect.stringMatching(/^(?:assistant|reasoning)_text$/),
        }),
      ]),
    );
    expect(listener.onRuntimeEvent.calls).not.toContainEqual([
      expect.objectContaining({ type: "turn.started" }),
    ]);
    expect(listener.onUpdate.calls).not.toContainEqual([
      {
        status: "working",
        attention: "working",
      },
    ]);

    let resolveNextPrompt!: (value: { stopReason: string }) => void;
    connection.prompt.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveNextPrompt = resolve;
      }),
    );
    const nextTurn = session.startTurn("next turn", {
      model: "model-a",
      effort: "low",
      mode: "agent",
      approvalPolicy: "default",
    });
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledTimes(2));
    listener.onRuntimeEvent.clear();
    session.handleSessionUpdate({
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "next turn output" },
      },
    });
    expect(listener.onRuntimeEvent.calls).toContainEqual([
      expect.objectContaining({
        type: "content.delta",
        stream: "assistant_text",
        delta: "next turn output",
      }),
    ]);
    resolveNextPrompt({ stopReason: "end_turn" });
    await nextTurn;
  });

  it("does not suppress the next turn when the interrupt landed on an idle session", async () => {
    const { connection, listener, session } = makeConfigSyncSession({
      behavior: { suppressOutputAfterInterrupt: true },
    });
    // Stop on an idle thread stages the cancel instead of sending it: there
    // is no interrupted turn whose output could follow, so the staged path
    // must not arm suppression for the next user-requested turn.
    await session.interruptTurn();
    expect(connection.cancel).not.toHaveBeenCalled();

    let resolvePrompt!: (value: { stopReason: string }) => void;
    connection.prompt.mockReturnValueOnce(
      new Promise((resolve) => {
        resolvePrompt = resolve;
      }),
    );
    const turn = session.startTurn("fresh prompt after idle stop", {
      model: "model-a",
      effort: "low",
      mode: "agent",
      approvalPolicy: "default",
    });
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledOnce());
    listener.onRuntimeEvent.clear();

    session.handleSessionUpdate({
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "fresh answer" },
      },
    });
    expect(listener.onRuntimeEvent.calls).toContainEqual([
      expect.objectContaining({
        type: "content.delta",
        stream: "assistant_text",
        delta: "fresh answer",
      }),
    ]);

    resolvePrompt({ stopReason: "end_turn" });
    await turn;
  });

  it("routes agent text through a supplied text-stream extension", async () => {
    const handleAgentText = vi.fn<(input: { text: string }) => { events: never[]; text: string }>(
      (input) => ({ events: [], text: input.text.toUpperCase() }),
    );
    const { connection, listener, session } = makeConfigSyncSession({
      textStreamExtension: { id: "test.extension", handleAgentText },
    });
    let resolvePrompt!: (value: { stopReason: string }) => void;
    connection.prompt.mockReturnValueOnce(
      new Promise((resolve) => {
        resolvePrompt = resolve;
      }),
    );

    const turn = session.startTurn("extension plumbing", {
      model: "model-a",
      effort: "low",
      mode: "agent",
      approvalPolicy: "default",
    });
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledOnce());
    listener.onRuntimeEvent.clear();

    session.handleSessionUpdate({
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "mapped text" },
      },
    });

    expect(handleAgentText).toHaveBeenCalledWith(
      expect.objectContaining({ text: "mapped text", parentToolCallId: undefined }),
    );
    expect(listener.onRuntimeEvent.calls).toContainEqual([
      expect.objectContaining({
        type: "content.delta",
        stream: "assistant_text",
        delta: "MAPPED TEXT",
      }),
    ]);

    resolvePrompt({ stopReason: "end_turn" });
    await turn;
  });

  it("mirrors background_tasks.changed events from a text-stream extension", () => {
    const { listener, session } = makeConfigSyncSession({
      textStreamExtension: {
        id: "test.backgroundTasks",
        trackToolCall(input) {
          return [
            {
              type: "background_tasks.changed",
              threadId: input.state.threadId,
              tasks: [{ taskId: "task-1", kind: "command", description: "cargo test" }],
            },
          ];
        },
      },
    });

    session.handleSessionUpdate({
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tc-1",
        title: "cargo test",
        kind: "execute",
        status: "completed",
        rawInput: { command: "cargo test" },
      },
    });

    expect(session.getBackgroundTasks()).toEqual([
      { taskId: "task-1", kind: "command", description: "cargo test" },
    ]);
    expect(listener.onRuntimeEvent.calls).toContainEqual([
      expect.objectContaining({
        type: "background_tasks.changed",
        tasks: [{ taskId: "task-1", kind: "command", description: "cargo test" }],
      }),
    ]);
  });

  it("treats an interrupt-triggered prompt abort as a cancelled turn", async () => {
    const { connection, listener, session } = makeConfigSyncSession();
    let rejectPrompt: ((error: Error) => void) | undefined;
    connection.prompt.mockReturnValueOnce(
      new Promise<{ stopReason: string }>((_resolve, reject) => {
        rejectPrompt = reject;
      }),
    );

    const turnPromise = session.startTurn("hello", {
      model: "model-a",
      effort: "low",
      mode: "agent",
      approvalPolicy: "default",
    });
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledOnce());

    await session.interruptTurn();
    rejectPrompt?.(new Error("Request was aborted."));
    await turnPromise;

    expect(listener.onRuntimeEvent.calls).not.toContainEqual([
      expect.objectContaining({ type: "error" }),
    ]);
    expect(listener.onRuntimeEvent.calls.at(-1)?.[0]).toMatchObject({
      type: "turn.completed",
      state: "cancelled",
    });
    expect(listener.onUpdate.calls.at(-1)).toEqual([
      {
        status: "idle",
        attention: "none",
      },
    ]);
  });

  it("keeps prompt abort errors as failures when no interrupt was requested", async () => {
    const { connection, listener, session } = makeConfigSyncSession();
    connection.prompt.mockRejectedValueOnce(new Error("Request was aborted."));

    await session.startTurn("hello", {
      model: "model-a",
      effort: "low",
      mode: "agent",
      approvalPolicy: "default",
    });

    expect(listener.onRuntimeEvent.calls).toContainEqual([
      {
        type: "error",
        threadId: "thread-1",
        message: "Request was aborted.",
      },
    ]);
    expect(listener.onRuntimeEvent.calls.at(-1)?.[0]).toMatchObject({
      type: "turn.completed",
      state: "failed",
    });
    expect(listener.onUpdate.calls.at(-1)).toEqual([
      {
        status: "error",
        attention: "error",
        errorMessage: "Request was aborted.",
      },
    ]);
  });

  it("closes open canonical items when a stuck turn is force-completed", () => {
    const { listener, session } = makeConfigSyncSession();
    (session as unknown as Record<string, unknown>)["currentTurnId"] = "turn-force";
    session.handleSessionUpdate({
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tool-force",
        title: "Long-running task",
        kind: "execute",
        status: "in_progress",
      },
    });

    session.forceCompleteTurn();

    expect(listener.onRuntimeEvent.calls).toContainEqual([
      expect.objectContaining({
        type: "item.completed",
        threadId: "thread-1",
        itemId: expect.any(String),
      }),
    ]);
    expect(listener.onRuntimeEvent.calls.at(-1)?.[0]).toEqual({
      type: "turn.completed",
      threadId: "thread-1",
      turnId: "turn-force",
      state: "cancelled",
    });
  });
});

describe("ACP orphan turns — agent-initiated work after prompt() settled", () => {
  const ORPHAN_TURN_IDLE_MS = 20_000;

  afterEach(() => {
    vi.useRealTimers();
  });

  function statusUpdates(listener: { onUpdate: { calls: unknown[][] } }) {
    return listener.onUpdate.calls.map((call) => (call[0] as { status: string }).status);
  }

  function runtimeEventTypes(listener: { onRuntimeEvent: { calls: unknown[][] } }) {
    return listener.onRuntimeEvent.calls.map((call) => (call[0] as { type: string }).type);
  }

  function thoughtChunk(text: string) {
    return { update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text } } };
  }

  it("reopens a working turn when the agent keeps going after its prompt settled", () => {
    const { listener, session } = makeConfigSyncSession();

    session.handleSessionUpdate(thoughtChunk("still thinking about the fix"));

    expect(statusUpdates(listener)).toEqual(["working"]);
    expect(runtimeEventTypes(listener)).toContain("turn.started");
  });

  it("ignores empty chunks and metadata-only updates so trailing chatter cannot reopen a turn", () => {
    const { listener, session } = makeConfigSyncSession();

    session.handleSessionUpdate({
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "" } },
    });
    session.handleSessionUpdate({ update: { sessionUpdate: "session_info_update", title: "t" } });
    session.handleSessionUpdate({
      update: { sessionUpdate: "available_commands_update", availableCommands: [] },
    });

    expect(statusUpdates(listener)).not.toContain("working");
    expect(runtimeEventTypes(listener)).not.toContain("turn.started");
  });

  it("closes the orphan turn after the idle window, closing its open items", () => {
    vi.useFakeTimers();
    const { listener, session } = makeConfigSyncSession();

    session.handleSessionUpdate({
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "summary" } },
    });
    expect(statusUpdates(listener)).toEqual(["working"]);

    vi.advanceTimersByTime(ORPHAN_TURN_IDLE_MS + 1);

    expect(statusUpdates(listener)).toEqual(["working", "idle"]);
    // The streaming assistant item must not be left dangling in `updated`.
    expect(runtimeEventTypes(listener)).toContain("item.completed");
    expect(listener.onRuntimeEvent.calls.at(-1)?.[0]).toMatchObject({
      type: "turn.completed",
      state: "completed",
    });
  });

  it("does not pin the orphan turn on a stuck read tool_call", () => {
    vi.useFakeTimers();
    const { listener, session } = makeConfigSyncSession();

    session.handleSessionUpdate({
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tc-view",
        title: "Running client_view_file",
        kind: "read",
        status: "in_progress",
        rawInput: { absolute_path: "src/file.ts", start_line: 1, end_line: 40 },
      },
    });
    expect(statusUpdates(listener)).toEqual(["working"]);

    vi.advanceTimersByTime(ORPHAN_TURN_IDLE_MS + 1);

    expect(statusUpdates(listener).at(-1)).toBe("idle");
    expect(listener.onRuntimeEvent.calls.at(-1)?.[0]).toMatchObject({
      type: "turn.completed",
      state: "completed",
    });
  });

  it("fails the in-flight turn when Antigravity reports a quota error", async () => {
    const { connection, listener, session } = makeConfigSyncSession();
    let resolvePrompt: ((value: { stopReason: string }) => void) | undefined;
    connection.prompt.mockReturnValueOnce(
      new Promise<{ stopReason: string }>((resolve) => {
        resolvePrompt = resolve;
      }),
    );

    const turn = session.startTurn("continue", {
      model: "model-a",
      effort: "low",
      mode: "agent",
      approvalPolicy: "default",
    });
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledOnce());

    session.handleSessionUpdate({
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tc-view",
        title: "Running view_file",
        kind: "read",
        status: "in_progress",
      },
    });
    session.handleSessionUpdate({
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-view",
        status: "failed",
        rawOutput:
          'Encountered retryable error from model provider: Agent execution terminated due to error. ("request failed (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h33m48s.")',
      },
    });

    expect(listener.onUpdate.calls).toContainEqual([
      expect.objectContaining({ status: "error", attention: "error" }),
    ]);
    expect(connection.cancel).toHaveBeenCalledWith({ sessionId: "session-1" });
    expect(listener.onRuntimeEvent.calls.at(-1)?.[0]).toMatchObject({
      type: "turn.completed",
      state: "failed",
    });

    resolvePrompt?.({ stopReason: "end_turn" });
    await turn;
    expect(statusUpdates(listener).at(-1)).toBe("error");
  });

  it("stays working past the idle window while a tool call is still open", () => {
    vi.useFakeTimers();
    const { listener, session } = makeConfigSyncSession();

    session.handleSessionUpdate({
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tc-1",
        title: "shell exec",
        kind: "execute",
        status: "in_progress",
        rawInput: { command: "pnpm run test", cwd: "C:\\repo" },
      },
    });
    // A long test run emits nothing for minutes; that is not idleness.
    vi.advanceTimersByTime(ORPHAN_TURN_IDLE_MS * 10);
    expect(statusUpdates(listener)).toEqual(["working"]);

    session.handleSessionUpdate({
      update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed" },
    });
    vi.advanceTimersByTime(ORPHAN_TURN_IDLE_MS + 1);

    expect(statusUpdates(listener).at(-1)).toBe("idle");
  });

  it("sends session/cancel when Stop lands on an orphan turn", async () => {
    const { connection, listener, session } = makeConfigSyncSession();
    session.handleSessionUpdate(thoughtChunk("mid-flight"));

    expect(session.requiresSessionCloseForInterrupt()).toBe(false);
    await session.interruptTurn();

    expect(connection.cancel).toHaveBeenCalledWith({ sessionId: "session-1" });
    expect(statusUpdates(listener).at(-1)).toBe("idle");
  });

  it("requires session close for autonomous work when cancel only targets prompts", async () => {
    const { connection, listener, session } = makeConfigSyncSession({
      behavior: { closeOnOrphanTurnInterrupt: true },
    });
    let finishPrompt!: (response: { stopReason: string }) => void;
    connection.prompt.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishPrompt = resolve;
        }),
    );
    const prompt = session.startTurn("start work", { model: "model-a" });
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledOnce());
    expect(session.requiresSessionCloseForInterrupt()).toBe(false);
    finishPrompt({ stopReason: "end_turn" });
    await prompt;
    expect(session.requiresSessionCloseForInterrupt()).toBe(false);

    listener.onRuntimeEvent.clear();
    session.handleSessionUpdate(thoughtChunk("reporting a background command result"));
    expect(session.requiresSessionCloseForInterrupt()).toBe(true);
    const events = listener.onRuntimeEvent.calls.map(([event]) => event as RuntimeEvent);
    const turn = events.find((event) => event.type === "turn.started");
    expect(turn).toMatchObject({ type: "turn.started", turnId: expect.any(String) });

    session.forceCompleteTurn();

    expect(listener.onRuntimeEvent.calls.at(-1)?.[0]).toMatchObject({
      type: "turn.completed",
      turnId: turn?.turnId,
      state: "cancelled",
    });
    expect(session.requiresSessionCloseForInterrupt()).toBe(false);
    expect(connection.prompt).toHaveBeenCalledOnce();
  });

  it("lets a real prompt supersede an orphan turn without an idle flicker", async () => {
    const { listener, session } = makeConfigSyncSession();
    session.handleSessionUpdate(thoughtChunk("leftover work"));
    listener.onRuntimeEvent.clear();
    listener.onUpdate.clear();

    await session.startTurn("next question", { model: "model-a" });

    const types = runtimeEventTypes(listener);
    expect(types.indexOf("turn.completed")).toBeLessThan(types.indexOf("turn.started"));
    // The handover paints `working` straight away — no idle in between. (The
    // trailing idle is this prompt's own end_turn, which the mock resolves.)
    expect(statusUpdates(listener)[0]).toBe("working");
  });

  it("covers the Qwen case: work continuing after end_turn gets its own turn", async () => {
    const { connection, listener, session } = makeConfigSyncSession();
    connection.prompt.mockResolvedValueOnce({ stopReason: "end_turn" });

    await session.startTurn("investigate this", { model: "model-a" });
    expect(statusUpdates(listener).at(-1)).toBe("idle");
    listener.onRuntimeEvent.clear();
    listener.onUpdate.clear();

    // Qwen settles our prompt and immediately opens a turn of its own to
    // process a backgrounded subagent's report. Nothing tags these updates.
    session.handleSessionUpdate(thoughtChunk("now let me apply the fix"));

    expect(statusUpdates(listener)).toEqual(["working"]);
    expect(runtimeEventTypes(listener)).toContain("turn.started");
  });

  it("leaves turn ownership alone while our own prompt is in flight", () => {
    const { listener, session } = makeConfigSyncSession();
    (session as unknown as Record<string, unknown>)["promptInFlight"] = true;

    session.handleSessionUpdate(thoughtChunk("normal streaming"));

    expect(runtimeEventTypes(listener)).not.toContain("turn.started");
  });
});

// ── Extension request & session action seams ─────────────────────

describe("ACP extension request handling", () => {
  type ExtMethodSession = {
    handleExtMethod(
      method: string,
      params: Record<string, unknown>,
    ): Promise<Record<string, unknown>>;
  };

  it("answers an unclaimed extension request with method-not-found", async () => {
    const { session } = makeConfigSyncSession();
    const ext = session as unknown as ExtMethodSession;

    await expect(ext.handleExtMethod("fixture/unknown", { one: 1 })).rejects.toMatchObject({
      code: -32601,
    });
  });

  it("keeps processing notification-shaped extension requests through the update pipeline", async () => {
    const { listener, session } = makeConfigSyncSession();
    const ext = session as unknown as ExtMethodSession;

    const result = await ext.handleExtMethod("fixture/status", {
      sessionId: "session-1",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "carried update" },
      },
    });

    expect(result).toEqual({});
    expect(listener.onRuntimeEvent.calls).toContainEqual([
      expect.objectContaining({ type: "content.delta", delta: "carried update" }),
    ]);
  });

  it("answers a claimed request with the handler's typed result without touching the notification pipeline", async () => {
    const { listener, session } = makeConfigSyncSession();
    (session as unknown as Record<string, unknown>)["extensionRequestHandler"] = (
      method: string,
      _params: Record<string, unknown>,
      ctx: { threadId: string },
    ) => ({ handled: true as const, result: { reply: method, threadId: ctx.threadId } });
    const ext = session as unknown as ExtMethodSession;

    await expect(ext.handleExtMethod("fixture/ping", { value: 7 })).resolves.toEqual({
      reply: "fixture/ping",
      threadId: "thread-1",
    });
    expect(listener.onRuntimeEvent.calls).toEqual([]);
  });

  it("falls back to method-not-found when the handler declines a non-notification request", async () => {
    const { session } = makeConfigSyncSession();
    (session as unknown as Record<string, unknown>)["extensionRequestHandler"] = () => ({
      handled: false as const,
    });
    const ext = session as unknown as ExtMethodSession;

    await expect(ext.handleExtMethod("fixture/other", {})).rejects.toMatchObject({
      code: -32601,
    });
  });

  it("rejects a request scoped to an unknown session", async () => {
    const { session } = makeConfigSyncSession();
    const ext = session as unknown as ExtMethodSession;

    await expect(ext.handleExtMethod("fixture/ping", { sessionId: "other" })).rejects.toMatchObject(
      { code: -32602 },
    );
  });

  it("surfaces the declared session actions and invokes them by neutral id", async () => {
    const { session: bareSession } = makeConfigSyncSession();
    const session = bareSession as unknown as TestableAcpSession & {
      listSessionActions(): ReadonlyArray<{ id: string }>;
      invokeSessionAction(actionId: string, payload: unknown): Promise<Record<string, unknown>>;
    };
    (session as unknown as Record<string, unknown>)["sessionActionDescriptors"] = [
      {
        id: "fixture.rename",
        validatePayload: (payload: unknown) => {
          const title = (payload as { title?: unknown }).title;
          if (typeof title !== "string" || title.length === 0) {
            throw new Error("title is required");
          }
          return { title };
        },
        invoke: async (payload: Record<string, unknown>) => ({ renamed: payload.title }),
      },
    ];

    expect(session.listSessionActions()).toEqual([{ id: "fixture.rename" }]);
    await expect(session.invokeSessionAction("fixture.rename", { title: "New" })).resolves.toEqual({
      renamed: "New",
    });
    await expect(session.invokeSessionAction("fixture.rename", {})).rejects.toMatchObject({
      reason: "invalid_payload",
    });
    await expect(session.invokeSessionAction("fixture.missing", {})).rejects.toMatchObject({
      reason: "unknown_action",
    });
  });

  it("reports an empty action catalog when the provider declares none", async () => {
    const { session: bareSession } = makeConfigSyncSession();
    const session = bareSession as unknown as {
      listSessionActions(): ReadonlyArray<{ id: string }>;
      invokeSessionAction(actionId: string, payload: unknown): Promise<Record<string, unknown>>;
    };

    expect(session.listSessionActions()).toEqual([]);
    await expect(session.invokeSessionAction("fixture.any", {})).rejects.toMatchObject({
      reason: "unknown_action",
    });
  });
});

describe("ACP live config transport for session-action builders", () => {
  type BuilderTransport = {
    request(method: string, params: Record<string, unknown>): Promise<unknown>;
    getConfigOptions?(): readonly unknown[];
    setConfigOption?(
      configId: string,
      value: string | boolean,
      options?: { signal?: AbortSignal },
    ): Promise<void>;
  };

  function makeBuilderSession(configOptions: unknown[]) {
    const harness = makeConfigSyncSession();
    const session = harness.session as unknown as {
      invokeSessionAction(actionId: string, payload: unknown): Promise<Record<string, unknown>>;
    };
    let transport: BuilderTransport | undefined;
    (session as unknown as Record<string, unknown>)["sessionActionDescriptors"] = (
      supplied: BuilderTransport,
    ) => {
      transport = supplied;
      return [
        {
          id: "fixture.configEcho",
          invoke: async (payload: Record<string, unknown>) => {
            await supplied.setConfigOption?.(
              payload.configId as string,
              payload.value as string | boolean,
            );
            return { done: true };
          },
        },
      ];
    };
    (
      session as unknown as {
        sessionConfigSync: { rememberOptions(modes: string[], options: unknown[]): void };
      }
    ).sessionConfigSync.rememberOptions([], configOptions);
    // Accessing the catalog builds the registry, which runs the builder once.
    void (
      session as unknown as { listSessionActions(): ReadonlyArray<{ id: string }> }
    ).listSessionActions();
    return { ...harness, session, transport: () => transport };
  }

  it("supplies a detached snapshot and the validated setter alongside request", async () => {
    const pickerOption = {
      id: "picker",
      name: "Picker",
      category: "model_config",
      type: "select",
      currentValue: "a",
      options: [
        { value: "a", name: "A" },
        { value: "b", name: "B" },
      ],
    };
    const { connection, session, transport } = makeBuilderSession([pickerOption]);
    const builderTransport = transport();
    expect(builderTransport?.request).toBeTypeOf("function");

    const snapshot = builderTransport?.getConfigOptions?.();
    expect(snapshot).toEqual([pickerOption]);
    // Detached: mutating the snapshot never reaches session state.
    const first = (snapshot ?? [])[0] as { currentValue: string } | undefined;
    if (first) first.currentValue = "mutated";
    expect(builderTransport?.getConfigOptions?.()).toEqual([pickerOption]);

    connection.setSessionConfigOption.mockResolvedValue({
      configOptions: [{ ...pickerOption, currentValue: "b" }],
    });
    await expect(
      session.invokeSessionAction("fixture.configEcho", { configId: "picker", value: "b" }),
    ).resolves.toEqual({ done: true });
    expect(connection.setSessionConfigOption).toHaveBeenCalledWith({
      sessionId: "session-1",
      configId: "picker",
      value: "b",
    });
  });

  it("drives a negotiated boolean through the standard wire method", async () => {
    const turbo = { id: "turbo", name: "Turbo", type: "boolean", currentValue: false };
    const { connection, session } = makeBuilderSession([turbo]);
    (session as unknown as Record<string, unknown>)["booleanConfigOptions"] = true;
    connection.setSessionConfigOption.mockResolvedValue({
      configOptions: [{ ...turbo, currentValue: true }],
    });

    await expect(
      session.invokeSessionAction("fixture.configEcho", { configId: "turbo", value: true }),
    ).resolves.toEqual({ done: true });
    expect(connection.setSessionConfigOption).toHaveBeenCalledWith({
      sessionId: "session-1",
      configId: "turbo",
      value: true,
      type: "boolean",
    });
  });

  it("commits the reconciled config through the normal listener without touching status", async () => {
    const modeOption = {
      id: "autonomy",
      name: "Autonomy",
      category: "mode",
      type: "select",
      currentValue: "yolo",
      options: [
        { value: "default", name: "Default" },
        { value: "yolo", name: "Yolo" },
      ],
    };
    const { connection, listener, transport } = makeBuilderSession([modeOption]);
    connection.setSessionConfigOption.mockResolvedValue({
      configOptions: [{ ...modeOption, currentValue: "default" }],
    });

    await transport()?.setConfigOption?.("autonomy", "default");

    expect(listener.onUpdate.calls).toContainEqual([
      expect.objectContaining({
        status: "idle",
        attention: "none",
        config: expect.objectContaining({ approvalPolicy: "default" }),
      }),
    ]);
  });
});

describe("ACP client capability advertisement", () => {
  type ActivatableSession = { activate(): Promise<void> };

  it("does not advertise boolean config options by default", async () => {
    const { connection, session } = makeConfigSyncSession();

    await (session as unknown as ActivatableSession).activate();

    const args = connection.initialize.mock.calls[0]?.[0] as { clientCapabilities: unknown };
    expect(args.clientCapabilities).not.toHaveProperty("session");
  });

  it("advertises the boolean config-option capability when the provider declares it", async () => {
    const { connection, session } = makeConfigSyncSession();
    (session as unknown as Record<string, unknown>)["booleanConfigOptions"] = true;

    await (session as unknown as ActivatableSession).activate();

    const args = connection.initialize.mock.calls[0]?.[0] as { clientCapabilities: unknown };
    expect(args.clientCapabilities).toMatchObject({
      session: { configOptions: { boolean: {} } },
    });
  });
});

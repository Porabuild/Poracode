import { describe, expect, it, vi } from "vitest";
import type {
  ExecdTerminalAutoResponseFrame,
  ExecdTerminalOscFrame,
  ExecdTerminalStatusFrame,
} from "@/shared/contracts/execd";
import type { OscProgramStatus, OscShellEvent, OscTitle } from "@/shared/osc";
import { applyTerminalHintToConfig, programStatusOscHint } from "../agents/base";
import {
  EXECUTOR_TRANSCRIPT_TAIL_MAX_CHARS,
  ThreadOutputPipeline,
  resolveThreadStatusSource,
} from "./threadOutputPipeline";
import type { SessionRuntime } from "./sessionTypes";

function pipeline(emit = vi.fn<() => void>()) {
  return new ThreadOutputPipeline({
    emit,
    isDev: false,
    logWriter: { append: vi.fn<() => void>() } as never,
    resolveLogPath: () => "",
    resolveHintLogPath: () => "",
    readDisableCliHookPlugin: () => false,
    onRecoverInvalidSessionRef: vi.fn<() => void>(),
    onStartQueuedLaunchPrompt: vi.fn<() => void>(),
    onStartSessionRefDiscovery: vi.fn<() => void>(),
  });
}

describe("resolveThreadStatusSource", () => {
  it("returns server when presentation is not terminal", () => {
    expect(
      resolveThreadStatusSource({
        adapter: { capabilities: { presentationMode: "gui" } },
      } as never),
    ).toBe("server");
  });

  it("returns cli_hook when the CLI hook plugin has posted", () => {
    expect(
      resolveThreadStatusSource({
        hasCliHookPluginActivity: true,
        adapter: { capabilities: { presentationMode: "terminal" } },
      } as never),
    ).toBe("cli_hook");
  });

  it("returns terminal_parse for terminal without hook activity", () => {
    expect(
      resolveThreadStatusSource({
        hasCliHookPluginActivity: false,
        adapter: { capabilities: { presentationMode: "terminal" } },
      } as never),
    ).toBe("terminal_parse");
  });

  it("returns cli_hook when PORACODE_HOOK_URL was injected at spawn (before any hook POST)", () => {
    expect(
      resolveThreadStatusSource({
        cliHookEnvInjected: true,
        hasCliHookPluginActivity: false,
        adapter: { capabilities: { presentationMode: "terminal" } },
      } as never),
    ).toBe("cli_hook");
  });

  it("returns terminal_parse when dev toggle disables L1, even with hook env injected", () => {
    expect(
      resolveThreadStatusSource(
        {
          cliHookEnvInjected: true,
          hasCliHookPluginActivity: true,
          adapter: { capabilities: { presentationMode: "terminal" } },
        } as never,
        true,
      ),
    ).toBe("terminal_parse");
  });

  it("returns terminal_parse after a silent hook spawn falls back to terminal status", () => {
    expect(
      resolveThreadStatusSource({
        cliHookEnvInjected: true,
        cliHookTerminalFallbackActive: true,
        hasCliHookPluginActivity: false,
        adapter: { capabilities: { presentationMode: "terminal" } },
      } as never),
    ).toBe("terminal_parse");
  });

  it("returns cli_hook when a real hook arrives after terminal fallback was active", () => {
    expect(
      resolveThreadStatusSource({
        cliHookEnvInjected: true,
        cliHookTerminalFallbackActive: true,
        hasCliHookPluginActivity: true,
        adapter: { capabilities: { presentationMode: "terminal" } },
      } as never),
    ).toBe("cli_hook");
  });
});

describe("ThreadOutputPipeline error reason", () => {
  it("retains an error reason only while the session remains in error", () => {
    const p = pipeline();
    const session = {
      threadId: "t1",
      status: "idle",
      attention: "none",
      agentKind: "codex",
      config: {},
      canResumeWithConfig: false,
      adapter: { capabilities: { presentationMode: "gui" } },
    } as unknown as SessionRuntime;

    p.updateState(session, "error", "error", "boom");
    expect(session.errorMessage).toBe("boom");

    p.updateState(session, "error", "error");
    expect(session.errorMessage).toBe("boom");

    p.updateState(session, "idle", "none");
    expect(session).not.toHaveProperty("errorMessage");
  });
});

describe("ThreadOutputPipeline / CLI hook disables L2", () => {
  it("getLatestTerminalStatusHint returns null without calling detectTerminalStatus when hook is active", () => {
    const p = pipeline();
    const detectTerminalStatus = vi.fn<
      () => { status: "working"; attention: "working"; corroborated: true }
    >(() => ({
      status: "working",
      attention: "working",
      corroborated: true,
    }));
    const session = {
      hasCliHookPluginActivity: true,
      prevChunk: "x",
      adapter: {
        capabilities: { presentationMode: "terminal" },
        detectTerminalStatus,
      },
    } as unknown as SessionRuntime;
    expect(p.getLatestTerminalStatusHint(session)).toBeNull();
    expect(detectTerminalStatus).not.toHaveBeenCalled();
  });

  it("handlePtyData skips detectTerminalStatus when hook is active", () => {
    const p = pipeline();
    const detectTerminalStatus = vi.fn<
      () => { status: "working"; attention: "working"; corroborated: true }
    >(() => ({
      status: "working",
      attention: "working",
      corroborated: true,
    }));
    const session = {
      threadId: "t1",
      status: "idle",
      attention: "none",
      config: {},
      hasCliHookPluginActivity: true,
      prevChunk: "",
      outputLength: 0,
      adapter: {
        capabilities: { presentationMode: "terminal" },
        detectTerminalStatus,
        isReadyForInitialPrompt: () => false,
      },
      pty: { write: vi.fn<(data: string) => void>() },
    } as unknown as SessionRuntime;
    p.handlePtyData(session, "tty");
    expect(detectTerminalStatus).not.toHaveBeenCalled();
  });

  it("observes columns from the PTY for each output span", () => {
    const emit = vi.fn<() => void>();
    const p = pipeline(emit);
    const pty = { cols: 48, write: vi.fn<(data: string) => void>() };
    const session = {
      threadId: "t1",
      instanceId: "generation-1",
      status: "idle",
      attention: "none",
      config: {},
      hasCliHookPluginActivity: true,
      prevChunk: "",
      outputLength: 0,
      adapter: {
        capabilities: { presentationMode: "terminal" },
        isReadyForInitialPrompt: () => false,
      },
      pty,
    } as unknown as SessionRuntime;

    p.handlePtyData(session, "🐱");
    pty.cols = 100;
    p.handlePtyData(session, "ok");

    expect(emit).toHaveBeenCalledWith({
      type: "thread-output",
      threadId: "t1",
      terminalInstanceId: "generation-1",
      data: "🐱",
      outputLength: 2,
      terminalColumns: 48,
    });
    expect(emit).toHaveBeenCalledWith({
      type: "thread-output",
      threadId: "t1",
      terminalInstanceId: "generation-1",
      data: "ok",
      outputLength: 4,
      terminalColumns: 100,
    });
    expect(session.outputTranscript?.readColumnChanges(0, 4)).toEqual([
      { fromCursor: 0, columns: 48 },
      { fromCursor: 2, columns: 100 },
    ]);
  });

  it("runs terminal readiness and terminal status detection for dual-mode providers opened in terminal mode", () => {
    const onStartQueuedLaunchPrompt = vi.fn<(session: SessionRuntime) => void>();
    const p = new ThreadOutputPipeline({
      emit: vi.fn<() => void>(),
      isDev: false,
      logWriter: { append: vi.fn<() => void>() } as never,
      resolveLogPath: () => "",
      resolveHintLogPath: () => "",
      readDisableCliHookPlugin: () => false,
      onRecoverInvalidSessionRef: vi.fn<() => void>(),
      onStartQueuedLaunchPrompt,
      onStartSessionRefDiscovery: vi.fn<() => void>(),
    });
    const detectTerminalStatus = vi.fn<
      () => { status: "needs_reply"; attention: "needs_reply"; corroborated: true }
    >(() => ({
      status: "needs_reply",
      attention: "needs_reply",
      corroborated: true,
    }));
    const session = {
      threadId: "t1",
      status: "launching",
      attention: "none",
      presentationMode: "terminal",
      config: {},
      pendingLaunchPrompt: "Hello from CLI",
      prevChunk: "",
      outputLength: 0,
      adapter: {
        capabilities: { presentationMode: "gui" },
        isReadyForInitialPrompt: () => true,
        detectTerminalStatus,
      },
      pty: { write: vi.fn<(data: string) => void>() },
    } as unknown as SessionRuntime;

    p.handlePtyData(session, "Ask anything");

    expect(onStartQueuedLaunchPrompt).toHaveBeenCalledExactlyOnceWith(session);
    expect(detectTerminalStatus).toHaveBeenCalled();
    expect(session.status).toBe("needs_reply");
  });

  it("allows hook-active terminal fallback when the adapter opts into an attention hint", () => {
    const p = pipeline();
    const detectTerminalStatus = vi.fn<
      () => { status: "needs_reply"; attention: "needs_reply"; corroborated: true }
    >(() => ({
      status: "needs_reply",
      attention: "needs_reply",
      corroborated: true,
    }));
    const session = {
      threadId: "t1",
      status: "working",
      attention: "working",
      config: {},
      cliHookEnvInjected: true,
      hasCliHookPluginActivity: true,
      prevChunk: "",
      outputLength: 0,
      adapter: {
        capabilities: { presentationMode: "terminal" },
        detectTerminalStatus,
        shouldApplyTerminalStatusWhileHookActive: (hint: { status: string }) =>
          hint.status === "needs_reply" || hint.status === "needs_approval",
        isReadyForInitialPrompt: () => false,
      },
      pty: { write: vi.fn<(data: string) => void>() },
    } as unknown as SessionRuntime;

    p.handlePtyData(session, "Enter to select");

    expect(detectTerminalStatus).toHaveBeenCalled();
    expect(session.status).toBe("needs_reply");
    expect(session.attention).toBe("needs_reply");
  });

  it("does not apply hook-active terminal fallback for disallowed hints", () => {
    const p = pipeline();
    const detectTerminalStatus = vi.fn<
      () => { status: "idle"; attention: "none"; corroborated: true }
    >(() => ({
      status: "idle",
      attention: "none",
      corroborated: true,
    }));
    const session = {
      threadId: "t1",
      status: "working",
      attention: "working",
      config: {},
      cliHookEnvInjected: true,
      hasCliHookPluginActivity: true,
      prevChunk: "",
      outputLength: 0,
      adapter: {
        capabilities: { presentationMode: "terminal" },
        detectTerminalStatus,
        shouldApplyTerminalStatusWhileHookActive: (hint: { status: string }) =>
          hint.status === "needs_reply" || hint.status === "needs_approval",
        isReadyForInitialPrompt: () => false,
      },
      pty: { write: vi.fn<(data: string) => void>() },
    } as unknown as SessionRuntime;

    p.handlePtyData(session, "◇ Ready");

    expect(detectTerminalStatus).toHaveBeenCalled();
    expect(session.status).toBe("working");
    expect(session.attention).toBe("working");
  });

  it("suppresses OSC-derived status transitions when hook is active and adapter opts in", () => {
    const emit = vi.fn<() => void>();
    const p = new ThreadOutputPipeline({
      emit,
      isDev: false,
      logWriter: { append: vi.fn<() => void>() } as never,
      resolveLogPath: () => "",
      resolveHintLogPath: () => "",
      readDisableCliHookPlugin: () => false,
      onRecoverInvalidSessionRef: vi.fn<() => void>(),
      onStartQueuedLaunchPrompt: vi.fn<() => void>(),
      onStartSessionRefDiscovery: vi.fn<() => void>(),
    });
    const handleOscNotification = vi.fn<
      () => { status: "idle"; attention: "none"; corroborated: true }
    >(() => ({ status: "idle", attention: "none", corroborated: true }));
    const session = {
      threadId: "t1",
      status: "working",
      attention: "working",
      config: {},
      hasCliHookPluginActivity: true,
      prevChunk: "",
      outputLength: 0,
      outputTranscript: { append: vi.fn<() => void>() },
      ptyOscCarry: undefined,
      adapter: {
        capabilities: { presentationMode: "terminal" },
        handleOscNotification,
        oscHintsDeferToHookPlugin: true,
        isReadyForInitialPrompt: () => false,
      },
      pty: { write: vi.fn<(data: string) => void>() },
    } as unknown as SessionRuntime;
    p.handlePtyData(session, "\x1b]9;agent-turn-complete\x07");
    expect(handleOscNotification).toHaveBeenCalled();
    expect(session.status).toBe("working");
    const emittedStates = (emit.mock.calls as unknown as Array<[{ type: string }]>)
      .map((c) => c[0])
      .filter((e) => e.type === "thread-state");
    expect(emittedStates).toHaveLength(0);
  });

  it("suppresses OSC-derived status transitions when hook is active even without adapter opt-in", () => {
    const emit = vi.fn<() => void>();
    const p = new ThreadOutputPipeline({
      emit,
      isDev: false,
      logWriter: { append: vi.fn<() => void>() } as never,
      resolveLogPath: () => "",
      resolveHintLogPath: () => "",
      readDisableCliHookPlugin: () => false,
      onRecoverInvalidSessionRef: vi.fn<() => void>(),
      onStartQueuedLaunchPrompt: vi.fn<() => void>(),
      onStartSessionRefDiscovery: vi.fn<() => void>(),
    });
    const handleOscNotification = vi.fn<
      () => { status: "idle"; attention: "none"; corroborated: true }
    >(() => ({ status: "idle", attention: "none", corroborated: true }));
    const session = {
      threadId: "t1",
      status: "working",
      attention: "working",
      config: {},
      hasCliHookPluginActivity: true,
      prevChunk: "",
      outputLength: 0,
      outputTranscript: { append: vi.fn<() => void>() },
      ptyOscCarry: undefined,
      adapter: {
        capabilities: { presentationMode: "terminal" },
        handleOscNotification,
        isReadyForInitialPrompt: () => false,
      },
      pty: { write: vi.fn<(data: string) => void>() },
    } as unknown as SessionRuntime;
    p.handlePtyData(session, "\x1b]9;agent-turn-complete\x07");
    expect(handleOscNotification).toHaveBeenCalled();
    expect(session.status).toBe("working");
    const emittedStates = (emit.mock.calls as unknown as Array<[{ type: string }]>)
      .map((c) => c[0])
      .filter((e) => e.type === "thread-state");
    expect(emittedStates).toHaveLength(0);
  });

  it("applies OSC-derived status before the first hook POST but keeps the source as cli_hook", () => {
    const emit = vi.fn<() => void>();
    const p = new ThreadOutputPipeline({
      emit,
      isDev: false,
      logWriter: { append: vi.fn<() => void>() } as never,
      resolveLogPath: () => "",
      resolveHintLogPath: () => "",
      readDisableCliHookPlugin: () => false,
      onRecoverInvalidSessionRef: vi.fn<() => void>(),
      onStartQueuedLaunchPrompt: vi.fn<() => void>(),
      onStartSessionRefDiscovery: vi.fn<() => void>(),
    });
    const handleOscNotification = vi.fn<
      () => { status: "idle"; attention: "none"; corroborated: true }
    >(() => ({ status: "idle", attention: "none", corroborated: true }));
    const session = {
      threadId: "t1",
      status: "working",
      attention: "working",
      config: {},
      cliHookEnvInjected: true,
      prevChunk: "",
      outputLength: 0,
      outputTranscript: { append: vi.fn<() => void>() },
      ptyOscCarry: "",
      adapter: {
        capabilities: { presentationMode: "terminal" },
        handleOscNotification,
        handleOscTitle: () => null,
        isReadyForInitialPrompt: () => false,
      },
      pty: { write: vi.fn<(data: string) => void>() },
    } as unknown as SessionRuntime;

    p.handlePtyData(session, "\x1b]9;agent-turn-complete\x07");

    expect(handleOscNotification).toHaveBeenCalled();
    expect(session.status).toBe("idle");
    const emittedStates = (emit.mock.calls as unknown as Array<[{ type: string }]>)
      .map((c) => c[0])
      .filter((e) => e.type === "thread-state");
    expect(emittedStates.at(-1)).toMatchObject({
      type: "thread-state",
      status: "idle",
      attention: "none",
      threadStatusSource: "cli_hook",
    });
  });

  it("ignores launch-time working titles for empty resumes so the restored thread can settle idle", () => {
    const p = pipeline();
    const session = {
      threadId: "t1",
      status: "launching",
      attention: "none",
      config: {},
      launchPrompt: "",
      prevChunk: "",
      outputLength: 0,
      ptyOscCarry: "",
      adapter: {
        capabilities: { presentationMode: "terminal" },
        handleOscTitle: () => ({
          status: "working" as const,
          attention: "working" as const,
          corroborated: true,
        }),
      },
      pty: { write: vi.fn<(data: string) => void>() },
    } as unknown as SessionRuntime;

    p.handlePtyData(session, "\x1b]0;⠋ Working (2s • esc to interrupt)\x07OpenAI Codex");

    expect(session.status).toBe("idle");
    expect(session.attention).toBe("none");
  });

  it("still allows launch-time working titles when the launch already has queued work", () => {
    const p = pipeline();
    const session = {
      threadId: "t1",
      status: "launching",
      attention: "none",
      config: {},
      launchPrompt: "",
      pendingLaunchPrompt: "Fix the bug",
      prevChunk: "",
      outputLength: 0,
      ptyOscCarry: "",
      adapter: {
        capabilities: { presentationMode: "terminal" },
        handleOscTitle: () => ({
          status: "working" as const,
          attention: "working" as const,
          corroborated: true,
        }),
      },
      pty: { write: vi.fn<(data: string) => void>() },
    } as unknown as SessionRuntime;

    p.handlePtyData(session, "\x1b]0;⠋ Working (2s • esc to interrupt)\x07OpenAI Codex");

    expect(session.status).toBe("working");
    expect(session.attention).toBe("working");
  });

  it("uses OSC 7501 program status to move a terminal thread to working", () => {
    const p = pipeline();
    const session = {
      threadId: "t1",
      status: "idle",
      attention: "none",
      config: {},
      launchPrompt: "",
      prevChunk: "",
      outputLength: 0,
      ptyOscCarry: "",
      adapter: {
        capabilities: { presentationMode: "terminal" },
        handleOscProgramStatus: programStatusOscHint,
      },
      pty: { write: vi.fn<(data: string) => void>() },
    } as unknown as SessionRuntime;

    p.handlePtyData(session, "\x1b]7501;state=working:app=demo\x1b\\");

    expect(session.status).toBe("working");
    expect(session.attention).toBe("working");
  });

  it("uses OSC 7501 blocked/permission to move a terminal thread to needs_approval", () => {
    const p = pipeline();
    const session = {
      threadId: "t1",
      status: "working",
      attention: "working",
      config: {},
      launchPrompt: "",
      prevChunk: "",
      outputLength: 0,
      ptyOscCarry: "",
      adapter: {
        capabilities: { presentationMode: "terminal" },
        handleOscProgramStatus: programStatusOscHint,
      },
      pty: { write: vi.fn<(data: string) => void>() },
    } as unknown as SessionRuntime;

    p.handlePtyData(session, "\x1b]7501;state=blocked:kind=permission:app=demo\x1b\\");

    expect(session.status).toBe("needs_approval");
    expect(session.attention).toBe("needs_approval");
  });

  it("uses executor-extracted OSC events without rescanning raw PTY data", () => {
    const p = pipeline();
    const handleOscNotification = vi.fn<
      (notification: { code: number; body: string }) => {
        status: "idle";
        attention: "none";
        corroborated: true;
      }
    >(() => ({ status: "idle", attention: "none", corroborated: true }));
    const takeTerminalOscEvents = vi.fn<() => ExecdTerminalOscFrame[]>(() => [
      {
        type: "terminal-osc",
        events: [
          {
            kind: "notification",
            code: 9,
            title: "",
            body: "from-rust",
            payload: null,
          },
        ],
        latestTitle: null,
        latestCwd: null,
      } as unknown as ExecdTerminalOscFrame,
    ]);
    const session = {
      threadId: "t1",
      status: "working",
      attention: "working",
      config: {},
      prevChunk: "",
      outputLength: 0,
      ptyOscCarry: "",
      adapter: {
        capabilities: { presentationMode: "terminal" },
        handleOscNotification,
        isReadyForInitialPrompt: () => false,
      },
      pty: {
        write: vi.fn<(data: string) => void>(),
        terminalOscExtracted: true,
        takeTerminalOscEvents,
      },
    } as unknown as SessionRuntime;

    p.handlePtyData(session, "text\x1b]9;raw-only\x07more");

    expect(takeTerminalOscEvents).toHaveBeenCalledTimes(1);
    // The raw OSC 9 in `data` was not parsed again; only the executor event
    // reached the adapter.
    expect(handleOscNotification).toHaveBeenCalledTimes(1);
    expect(handleOscNotification.mock.calls[0]?.[0]).toMatchObject({
      code: 9,
      body: "from-rust",
    });
    expect(session.status).toBe("idle");
  });

  it("strips a split OSC carry on executor-extracted streams", () => {
    const p = pipeline();
    const detectTerminalStatus = vi.fn<(data: string) => null>(() => null);
    const takeTerminalOscEvents = vi.fn<() => ExecdTerminalOscFrame[]>(() => []);
    const session = {
      threadId: "t1",
      status: "working",
      attention: "working",
      config: {},
      prevChunk: "",
      outputLength: 0,
      ptyOscCarry: "\x1b]9;split-body-",
      adapter: {
        capabilities: { presentationMode: "terminal" },
        detectTerminalStatus,
      },
      pty: {
        write: vi.fn<(data: string) => void>(),
        terminalOscExtracted: true,
        takeTerminalOscEvents,
      },
    } as unknown as SessionRuntime;

    p.handlePtyData(session, "tail\x07visible\n");

    expect(takeTerminalOscEvents).toHaveBeenCalledTimes(1);
    // The carry's completion never reaches status detection or prevChunk.
    expect(session.lastStrippedPtyChunk).toBe("visible\n");
    expect(session.prevChunk).toBe("visible\n");
    expect(detectTerminalStatus).toHaveBeenCalledWith("visible\n");
    expect(session.ptyOscCarry).toBe("");
  });

  it("keeps raw-stream extraction for executors that never proved OSC extraction", () => {
    const p = pipeline();
    const handleOscNotification = vi.fn<
      (notification: { code: number; body: string }) => {
        status: "idle";
        attention: "none";
        corroborated: true;
      }
    >(() => ({ status: "idle", attention: "none", corroborated: true }));
    const takeTerminalOscEvents = vi.fn<() => ExecdTerminalOscFrame[]>(() => []);
    const session = {
      threadId: "t1",
      status: "working",
      attention: "working",
      config: {},
      prevChunk: "",
      outputLength: 0,
      ptyOscCarry: "",
      adapter: {
        capabilities: { presentationMode: "terminal" },
        handleOscNotification,
        isReadyForInitialPrompt: () => false,
      },
      pty: {
        write: vi.fn<(data: string) => void>(),
        terminalOscExtracted: false,
        takeTerminalOscEvents,
      },
    } as unknown as SessionRuntime;

    p.handlePtyData(session, "\x1b]9;from-node\x07");

    expect(takeTerminalOscEvents).toHaveBeenCalledTimes(1);
    expect(handleOscNotification).toHaveBeenCalledTimes(1);
    expect(handleOscNotification.mock.calls[0]?.[0]).toMatchObject({ code: 9, body: "from-node" });
    expect(session.status).toBe("idle");
  });

  it("maps executor OSC frames into the shared hint handlers", () => {
    const p = pipeline();
    const handleOscTitle = vi.fn<(title: OscTitle) => null>(() => null);
    const handleOscShellEvent = vi.fn<(event: OscShellEvent) => null>(() => null);
    const handleOscProgramStatus = vi.fn<(status: OscProgramStatus) => null>(() => null);
    const session = {
      threadId: "t1",
      status: "idle",
      attention: "none",
      config: {},
      prevChunk: "",
      outputLength: 0,
      ptyOscCarry: "",
      adapter: {
        capabilities: { presentationMode: "terminal" },
        handleOscTitle,
        handleOscShellEvent,
        handleOscProgramStatus,
      },
      pty: { write: vi.fn<(data: string) => void>() },
    } as unknown as SessionRuntime;

    p.handlePreExtractedOscEvents(session, [
      {
        type: "terminal-osc",
        events: [
          { kind: "title", code: 0, text: "Build" },
          {
            kind: "shell",
            code: 633,
            event: { kind: "command-finished", exitCode: 0 },
          },
          {
            kind: "program-status",
            code: 7501,
            state: "working",
            reason: null,
            app: "demo",
          },
        ],
        latestTitle: "Build",
        latestCwd: null,
      } as unknown as ExecdTerminalOscFrame,
    ]);

    expect(handleOscTitle).toHaveBeenCalledWith({ code: 0, text: "Build" });
    expect(handleOscShellEvent).toHaveBeenCalledWith({
      code: 633,
      kind: "command-finished",
      exitCode: 0,
    });
    expect(handleOscProgramStatus).toHaveBeenCalledWith({
      code: 7501,
      state: "working",
      kind: undefined,
      app: "demo",
    });
  });

  it("uses Codex spinner titles as L2 fallback when hook env is present but hooks stay silent", async () => {
    vi.useFakeTimers();
    try {
      const emit = vi.fn<() => void>();
      const p = new ThreadOutputPipeline({
        emit,
        isDev: false,
        logWriter: { append: vi.fn<() => void>() } as never,
        resolveLogPath: () => "",
        resolveHintLogPath: () => "",
        readDisableCliHookPlugin: () => false,
        onRecoverInvalidSessionRef: vi.fn<() => void>(),
        onStartQueuedLaunchPrompt: vi.fn<() => void>(),
        onStartSessionRefDiscovery: vi.fn<() => void>(),
      });
      const session = {
        threadId: "t1",
        status: "idle",
        attention: "none",
        config: {},
        cliHookEnvInjected: true,
        launchPrompt: "",
        prevChunk: "",
        outputLength: 0,
        ptyOscCarry: "",
        adapter: {
          capabilities: { presentationMode: "terminal" },
          handleOscTitle: () => ({
            status: "working" as const,
            attention: "working" as const,
            corroborated: true,
          }),
        },
        pty: { write: vi.fn<(data: string) => void>() },
      } as unknown as SessionRuntime;

      p.handlePtyData(session, "\x1b]0;⠴ poracode\x07");

      expect(session.status).toBe("working");
      expect(session.attention).toBe("working");
      expect(resolveThreadStatusSource(session)).toBe("cli_hook");

      await vi.advanceTimersByTimeAsync(600);

      expect(session.cliHookTerminalFallbackActive).toBe(true);
      expect(session.status).toBe("working");
      expect(session.attention).toBe("working");
      expect(resolveThreadStatusSource(session)).toBe("terminal_parse");
      const emittedStates = (emit.mock.calls as unknown as Array<[{ type: string }]>)
        .map((c) => c[0])
        .filter((e) => e.type === "thread-state");
      expect(emittedStates.at(-1)).toMatchObject({
        type: "thread-state",
        status: "working",
        attention: "working",
        threadStatusSource: "terminal_parse",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps hooks authoritative when a hook arrives before the title fallback grace expires", async () => {
    vi.useFakeTimers();
    try {
      const emit = vi.fn<() => void>();
      const p = new ThreadOutputPipeline({
        emit,
        isDev: false,
        logWriter: { append: vi.fn<() => void>() } as never,
        resolveLogPath: () => "",
        resolveHintLogPath: () => "",
        readDisableCliHookPlugin: () => false,
        onRecoverInvalidSessionRef: vi.fn<() => void>(),
        onStartQueuedLaunchPrompt: vi.fn<() => void>(),
        onStartSessionRefDiscovery: vi.fn<() => void>(),
      });
      const session = {
        threadId: "t1",
        status: "idle",
        attention: "none",
        config: {},
        cliHookEnvInjected: true,
        launchPrompt: "",
        prevChunk: "",
        outputLength: 0,
        ptyOscCarry: "",
        adapter: {
          capabilities: { presentationMode: "terminal" },
          handleOscTitle: () => ({
            status: "working" as const,
            attention: "working" as const,
            corroborated: true,
          }),
        },
        pty: { write: vi.fn<(data: string) => void>() },
      } as unknown as SessionRuntime;

      p.handlePtyData(session, "\x1b]0;⠴ poracode\x07");
      session.hasCliHookPluginActivity = true;
      p.applyCliHookPluginState(session, { status: "idle", attention: "none" });

      await vi.advanceTimersByTimeAsync(600);

      expect(session.cliHookTerminalFallbackActive).toBe(false);
      expect(session.cliHookTerminalFallbackTimer).toBeUndefined();
      expect(session.status).toBe("idle");
      expect(session.attention).toBe("none");
      expect(resolveThreadStatusSource(session)).toBe("cli_hook");
    } finally {
      vi.useRealTimers();
    }
  });

  it("restores L1 source when a bookkeeping hook arrives after L2 fallback activated", async () => {
    vi.useFakeTimers();
    try {
      const emit = vi.fn<() => void>();
      const p = new ThreadOutputPipeline({
        emit,
        isDev: false,
        logWriter: { append: vi.fn<() => void>() } as never,
        resolveLogPath: () => "",
        resolveHintLogPath: () => "",
        readDisableCliHookPlugin: () => false,
        onRecoverInvalidSessionRef: vi.fn<() => void>(),
        onStartQueuedLaunchPrompt: vi.fn<() => void>(),
        onStartSessionRefDiscovery: vi.fn<() => void>(),
      });
      const session = {
        threadId: "t1",
        status: "idle",
        attention: "none",
        config: {},
        cliHookEnvInjected: true,
        prevChunk: "",
        outputLength: 0,
        ptyOscCarry: "",
        adapter: {
          capabilities: { presentationMode: "terminal" },
          handleOscTitle: () => ({
            status: "working" as const,
            attention: "working" as const,
            corroborated: true,
          }),
        },
        pty: { write: vi.fn<(data: string) => void>() },
      } as unknown as SessionRuntime;

      p.handlePtyData(session, "\x1b]0;⠴ poracode\x07");
      await vi.advanceTimersByTimeAsync(600);
      expect(resolveThreadStatusSource(session)).toBe("terminal_parse");

      session.hasCliHookPluginActivity = true;
      p.noteCliHookPluginActivity(session);

      expect(session.cliHookTerminalFallbackActive).toBe(false);
      expect(resolveThreadStatusSource(session)).toBe("cli_hook");
      const emittedStates = (emit.mock.calls as unknown as Array<[{ type: string }]>)
        .map((c) => c[0])
        .filter((e) => e.type === "thread-state");
      expect(emittedStates.at(-1)).toMatchObject({
        type: "thread-state",
        status: "working",
        attention: "working",
        threadStatusSource: "cli_hook",
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("ThreadOutputPipeline / invalid session-ref detection on launch", () => {
  function recoveryPipeline() {
    const onRecoverInvalidSessionRef = vi.fn<(session: SessionRuntime) => void>();
    const p = new ThreadOutputPipeline({
      emit: vi.fn<() => void>(),
      isDev: false,
      logWriter: { append: vi.fn<() => void>() } as never,
      resolveLogPath: () => "",
      resolveHintLogPath: () => "",
      readDisableCliHookPlugin: () => false,
      onRecoverInvalidSessionRef,
      onStartQueuedLaunchPrompt: vi.fn<() => void>(),
      onStartSessionRefDiscovery: vi.fn<() => void>(),
    });
    return { p, onRecoverInvalidSessionRef };
  }

  function launchingSession(overrides: Record<string, unknown> = {}): SessionRuntime {
    return {
      threadId: "t1",
      status: "launching",
      attention: "none",
      config: {},
      sessionRef: { value: "sess-1", source: "hook", discoveredAt: "2026-01-01T00:00:00.000Z" },
      launchPrompt: "",
      prevChunk: "",
      outputLength: 0,
      ptyOscCarry: "",
      adapter: {
        capabilities: { presentationMode: "terminal" },
        detectInvalidSessionRef: (text: string) => text.includes("No conversation found"),
      },
      pty: { write: vi.fn<(data: string) => void>() },
      ...overrides,
    } as unknown as SessionRuntime;
  }

  it("recovers and skips the launching→idle flip when the resume error lands", () => {
    const { p, onRecoverInvalidSessionRef } = recoveryPipeline();
    const session = launchingSession();

    p.handlePtyData(session, "Error: No conversation found with session ID sess-1\r\n");

    expect(onRecoverInvalidSessionRef).toHaveBeenCalledExactlyOnceWith(session);
    // The recovery path must return before the launching→idle flip — a session
    // flipped idle here would spawn the replacement from the wrong state.
    expect(session.status).toBe("launching");
  });

  it("recovers when a dual-mode provider defaults to GUI but the session is opened in terminal mode", () => {
    const { p, onRecoverInvalidSessionRef } = recoveryPipeline();
    const session = launchingSession({
      presentationMode: "terminal",
      adapter: {
        capabilities: { presentationMode: "gui" },
        detectInvalidSessionRef: (text: string) => text.includes("No conversation found"),
      },
    });

    p.handlePtyData(session, "Error: No conversation found with session ID sess-1\r\n");

    expect(onRecoverInvalidSessionRef).toHaveBeenCalledExactlyOnceWith(session);
    expect(session.status).toBe("launching");
  });

  it("flips launching→idle without recovery when the output is clean", () => {
    const { p, onRecoverInvalidSessionRef } = recoveryPipeline();
    const session = launchingSession();

    p.handlePtyData(session, "Welcome back!\r\n");

    expect(onRecoverInvalidSessionRef).not.toHaveBeenCalled();
    expect(session.status).toBe("idle");
  });

  it("does not recover when the session has no sessionRef to invalidate", () => {
    const { p, onRecoverInvalidSessionRef } = recoveryPipeline();
    const session = launchingSession({ sessionRef: undefined });

    p.handlePtyData(session, "No conversation found\r\n");

    expect(onRecoverInvalidSessionRef).not.toHaveBeenCalled();
    expect(session.status).toBe("idle");
  });

  it("does not recover when the adapter has no detector", () => {
    const { p, onRecoverInvalidSessionRef } = recoveryPipeline();
    const session = launchingSession({
      adapter: { capabilities: { presentationMode: "terminal" } },
    });

    p.handlePtyData(session, "No conversation found\r\n");

    expect(onRecoverInvalidSessionRef).not.toHaveBeenCalled();
    expect(session.status).toBe("idle");
  });

  it("does not recover once the session has left launching", () => {
    const { p, onRecoverInvalidSessionRef } = recoveryPipeline();
    const session = launchingSession({ status: "idle" });

    p.handlePtyData(session, "No conversation found\r\n");

    expect(onRecoverInvalidSessionRef).not.toHaveBeenCalled();
  });

  it("combines prevChunk with the new data when the error is split across chunks", () => {
    const { p, onRecoverInvalidSessionRef } = recoveryPipeline();
    const session = launchingSession({ prevChunk: "Error: No conversation " });

    p.handlePtyData(session, "found with session ID sess-1");

    expect(onRecoverInvalidSessionRef).toHaveBeenCalledExactlyOnceWith(session);
  });

  it("only inspects output after the last home-cursor sequence (TUI repaint)", () => {
    const { p, onRecoverInvalidSessionRef } = recoveryPipeline();
    const session = launchingSession();

    // The error text precedes a full-screen repaint; the repainted frame is
    // clean, so recovery must not fire on the stale pre-repaint content.
    p.handlePtyData(session, "No conversation found\x1b[H\x1b[2JWelcome back!");

    expect(onRecoverInvalidSessionRef).not.toHaveBeenCalled();
    expect(session.status).toBe("idle");
  });
});

describe("ThreadOutputPipeline / user-interrupt recovery timer", () => {
  function busySession(): SessionRuntime {
    return {
      threadId: "t1",
      status: "working",
      attention: "working",
      config: {},
      hasCliHookPluginActivity: true,
      adapter: { capabilities: { presentationMode: "terminal" } },
      pty: { write: vi.fn<(data: string) => void>() },
    } as unknown as SessionRuntime;
  }

  it("applyCliHookPluginState clears userInterruptRecoveryTimer so a real hook wins the race", () => {
    const p = pipeline();
    const session = busySession();
    const timer = setTimeout(() => {
      throw new Error("timer must be cancelled by applyCliHookPluginState");
    }, 10_000);
    session.userInterruptRecoveryTimer = timer;

    p.applyCliHookPluginState(session, { status: "idle", attention: "none" });

    expect(session.userInterruptRecoveryTimer).toBeUndefined();
    expect(session.status).toBe("idle");
  });

  it("clearSessionTimers clears userInterruptRecoveryTimer", () => {
    const p = pipeline();
    const session = busySession();
    session.userInterruptRecoveryTimer = setTimeout(() => {
      throw new Error("timer must be cancelled by clearSessionTimers");
    }, 10_000);

    p.clearSessionTimers(session);

    expect(session.userInterruptRecoveryTimer).toBeUndefined();
  });
});

describe("ThreadOutputPipeline / emitState", () => {
  function sessionWithMentionTools(threadMentionToolsAvailable: boolean | undefined) {
    return {
      threadId: "t1",
      status: "idle",
      attention: "none",
      agentKind: "claude",
      config: {},
      canResumeWithConfig: false,
      adapter: { capabilities: { presentationMode: "gui" } },
      ...(threadMentionToolsAvailable !== undefined ? { threadMentionToolsAvailable } : {}),
    } as unknown as SessionRuntime;
  }

  function emittedState(emit: ReturnType<typeof vi.fn<() => void>>) {
    const states = (emit.mock.calls as unknown as Array<[Record<string, unknown>]>)
      .map((call) => call[0])
      .filter((event) => event.type === "thread-state");
    expect(states).toHaveLength(1);
    return states[0]!;
  }

  it("carries the session's read_thread availability on every live state event", () => {
    const emit = vi.fn<() => void>();
    const p = pipeline(emit);

    p.emitState(sessionWithMentionTools(true));
    expect(emittedState(emit)).toMatchObject({ threadMentionToolsAvailable: true });

    emit.mockClear();
    p.emitState(sessionWithMentionTools(false));
    expect(emittedState(emit)).toMatchObject({ threadMentionToolsAvailable: false });
  });

  it("omits the flag when the session never resolved its MCP set, leaving client state alone", () => {
    const emit = vi.fn<() => void>();
    const p = pipeline(emit);

    p.emitState(sessionWithMentionTools(undefined));
    expect(emittedState(emit)).not.toHaveProperty("threadMentionToolsAvailable");
  });
});

describe("ThreadOutputPipeline / emitState session config options", () => {
  function emittedInventoryState(emit: ReturnType<typeof vi.fn<() => void>>) {
    const states = (emit.mock.calls as unknown as Array<[Record<string, unknown>]>)
      .map((call) => call[0])
      .filter((event) => event.type === "thread-state");
    expect(states).toHaveLength(1);
    return states[0]!;
  }

  function sessionWithInventory(sessionConfigOptions: unknown) {
    return {
      threadId: "t1",
      status: "idle",
      attention: "none",
      agentKind: "acp-agent",
      config: {},
      canResumeWithConfig: false,
      adapter: { capabilities: { presentationMode: "gui" } },
      ...(sessionConfigOptions !== undefined ? { sessionConfigOptions } : {}),
    } as unknown as SessionRuntime;
  }

  it("carries a negotiated inventory on thread-state", () => {
    const emit = vi.fn<() => void>();
    const p = pipeline(emit);
    const inventory = [
      {
        type: "select",
        id: "thought_level",
        category: "thought_level",
        role: "effort",
        currentValue: "low",
        values: [{ value: "low", name: "Low" }],
        groups: [],
      },
    ];

    p.emitState(sessionWithInventory(inventory));
    expect(emittedInventoryState(emit)).toHaveProperty("sessionConfigOptions", inventory);
  });

  it("carries an explicit null retirement on thread-state", () => {
    const emit = vi.fn<() => void>();
    const p = pipeline(emit);

    p.emitState(sessionWithInventory(null));
    expect(emittedInventoryState(emit)).toHaveProperty("sessionConfigOptions", null);
  });

  it("omits the field when the incarnation never stated an inventory", () => {
    const emit = vi.fn<() => void>();
    const p = pipeline(emit);

    p.emitState(sessionWithInventory(undefined));
    expect(emittedInventoryState(emit)).not.toHaveProperty("sessionConfigOptions");
  });
});

describe("ThreadOutputPipeline / cut-off turn marker", () => {
  function liveSession(overrides: Record<string, unknown> = {}) {
    return {
      threadId: "t1",
      status: "working",
      attention: "working",
      agentKind: "claude",
      config: {},
      canResumeWithConfig: true,
      adapter: { capabilities: { presentationMode: "gui" } },
      ...overrides,
    } as unknown as SessionRuntime;
  }

  function states(emit: ReturnType<typeof vi.fn<() => void>>) {
    return (emit.mock.calls as unknown as Array<[Record<string, unknown>]>)
      .map((call) => call[0])
      .filter((event) => event.type === "thread-state");
  }

  it("marks a turn that ended in an error", () => {
    const emit = vi.fn<() => void>();
    pipeline(emit).updateState(liveSession(), "error", "error", "Rate limited");
    expect(states(emit).at(-1)).toMatchObject({ status: "error", interruptedTurn: "error" });
  });

  it("never marks a turn the user stopped", () => {
    const emit = vi.fn<() => void>();
    const p = pipeline(emit);
    const session = liveSession({ structuredTurnInterruptRequested: true });
    p.noteTurnFailed(session);
    p.updateState(session, "error", "error");
    expect(states(emit)).toHaveLength(1);
    expect(states(emit)[0]).not.toHaveProperty("interruptedTurn");
  });

  it("keeps a stopped turn unmarked after its stop request settled", () => {
    const emit = vi.fn<() => void>();
    const p = pipeline(emit);
    // ACP reports the error status first; the failed turn event follows it.
    const session = liveSession({ presentationMode: "gui", turnStopRequested: true });
    p.updateState(session, "error", "error", "Quota exceeded");
    p.noteTurnFailed(session);
    expect(states(emit)).toHaveLength(1);
    expect(states(emit)[0]).toMatchObject({ interruptedTurn: null, turnStopRequested: true });

    // The next turn is the user's again: its failure marks it.
    p.updateState(session, "working", "working");
    p.updateState(session, "error", "error", "Quota exceeded");
    expect(states(emit).at(-1)).toMatchObject({ status: "error", interruptedTurn: "error" });
  });

  it("carries a failed turn that settles idle, then clears it when the next turn starts", () => {
    const emit = vi.fn<() => void>();
    const p = pipeline(emit);
    const session = liveSession();
    // Claude reports the failed turn before its idle status.
    p.noteTurnFailed(session);
    expect(states(emit)).toHaveLength(0);
    p.updateState(session, "idle", "none");
    expect(states(emit).at(-1)).toMatchObject({ status: "idle", interruptedTurn: "error" });
    p.updateState(session, "working", "working");
    expect(states(emit).at(-1)).toMatchObject({ status: "working", interruptedTurn: null });
  });

  it("tells the host about the marker only when it changes", () => {
    const emit = vi.fn<() => void>();
    const p = pipeline(emit);
    const session = liveSession();
    p.updateState(session, "error", "error", "Rate limited");
    // A later state change must not restore a marker the host retired.
    p.updateState(session, "idle", "none");
    expect(states(emit).at(-1)).not.toHaveProperty("interruptedTurn");
    p.updateState(session, "working", "working");
    expect(states(emit).at(-1)).toMatchObject({ interruptedTurn: null });
  });

  it("emits a failure reported after the turn already settled", () => {
    const emit = vi.fn<() => void>();
    const p = pipeline(emit);
    const session = liveSession({ status: "idle", attention: "none" });
    p.noteTurnFailed(session);
    p.noteTurnFailed(session);
    expect(states(emit)).toHaveLength(1);
    expect(states(emit)[0]).toMatchObject({ status: "idle", interruptedTurn: "error" });
  });
});

describe("ThreadOutputPipeline / executor-evaluated terminal rules", () => {
  function executorSession(overrides: Record<string, unknown> = {}) {
    return {
      threadId: "t1",
      status: "idle",
      attention: "none",
      config: { model: "gpt-4.1", effort: "low", mode: "agent", approvalPolicy: "default" },
      prevChunk: "",
      outputLength: 0,
      ptyOscCarry: "",
      adapter: {
        capabilities: { presentationMode: "terminal" },
        isReadyForInitialPrompt: () => false,
      },
      pty: { write: vi.fn<(data: string) => void>() },
      ...overrides,
    } as unknown as SessionRuntime;
  }

  function statusFrame(overrides: Record<string, unknown> = {}) {
    return {
      type: "terminal-status",
      ruleId: "working",
      status: "working",
      attention: "working",
      line: "• Working (esc to interrupt)",
      ...overrides,
    } as unknown as ExecdTerminalStatusFrame;
  }

  function autoResponseFrame(overrides: Record<string, unknown> = {}) {
    return {
      type: "terminal-auto-response",
      ruleId: "continue",
      response: "\r",
      line: "Press Enter to continue",
      ...overrides,
    } as unknown as ExecdTerminalAutoResponseFrame;
  }

  it("applies an executor terminal-status match with config sync and skips Node detection for its chunk", async () => {
    vi.useFakeTimers();
    try {
      const detectTerminalStatus = vi.fn<(text: string) => null>(() => null);
      const syncConfigFromTerminalState =
        vi.fn<typeof applyTerminalHintToConfig>(applyTerminalHintToConfig);
      const p = pipeline();
      const session = executorSession({
        adapter: {
          capabilities: { presentationMode: "terminal" },
          detectTerminalStatus,
          syncConfigFromTerminalState,
        },
      });

      p.handleExecutorTerminalStatus(
        session,
        statusFrame({
          planMode: true,
          approvalPolicy: "on-request",
          model: "gpt-5.2",
          effort: "high",
          corroborated: true,
        }),
      );

      // The match belongs to the output chunk that follows it on the wire.
      expect(session.status).toBe("idle");
      p.handlePtyData(session, "• Working (esc to interrupt)\n");
      await vi.advanceTimersByTimeAsync(150);

      expect(syncConfigFromTerminalState).toHaveBeenCalledWith(
        expect.objectContaining({
          hint: {
            status: "working",
            attention: "working",
            planMode: true,
            approvalPolicy: "on-request",
            model: "gpt-5.2",
            effort: "high",
            corroborated: true,
          },
        }),
      );
      expect(session.config).toMatchObject({
        model: "gpt-5.2",
        effort: "high",
        mode: "plan",
        approvalPolicy: "on-request",
      });
      expect(session.status).toBe("working");
      expect(session.attention).toBe("working");
      expect(detectTerminalStatus).not.toHaveBeenCalled();

      // The next chunk carries no executor match, so Node detection resumes.
      p.handlePtyData(session, "plain output\n");
      expect(detectTerminalStatus).toHaveBeenCalledExactlyOnceWith("plain output\n");
    } finally {
      vi.useRealTimers();
    }
  });

  it("applies an executor match after the launching→idle flip so its transition survives", async () => {
    vi.useFakeTimers();
    try {
      const p = pipeline();
      const session = executorSession({ status: "launching" });

      p.handleExecutorTerminalStatus(session, statusFrame({ corroborated: true }));
      p.handlePtyData(session, "banner\n");
      // The flip settled idle first; the buffered working hint is now pending.
      expect(session.status).toBe("idle");

      // The freshly-idle guard stretches the working delay to 800ms.
      await vi.advanceTimersByTimeAsync(800);
      expect(session.status).toBe("working");
      expect(session.attention).toBe("working");
    } finally {
      vi.useRealTimers();
    }
  });

  it("applies executor matches while hooks own status only when the adapter opts the hint in", () => {
    const p = pipeline();
    const session = executorSession({
      status: "working",
      attention: "working",
      hasCliHookPluginActivity: true,
      cliHookEnvInjected: true,
      adapter: {
        capabilities: { presentationMode: "terminal" },
        isReadyForInitialPrompt: () => false,
        shouldApplyTerminalStatusWhileHookActive: (hint: { status: string }) =>
          hint.status === "needs_reply",
      },
    });

    p.handleExecutorTerminalStatus(session, statusFrame({ status: "idle", attention: "none" }));
    p.handlePtyData(session, "chunk\n");
    expect(session.status).toBe("working");

    p.handleExecutorTerminalStatus(
      session,
      statusFrame({ status: "needs_reply", attention: "needs_reply" }),
    );
    p.handlePtyData(session, "next chunk\n");
    expect(session.status).toBe("needs_reply");
    expect(session.attention).toBe("needs_reply");
  });

  it("writes an executor auto-response once and latches the shared generation guard", () => {
    const p = pipeline();
    const write = vi.fn<(data: string) => void>();
    const detectAutoResponse = vi.fn<(text: string) => string | null>(() => "\r");
    const session = executorSession({
      adapter: {
        capabilities: { presentationMode: "terminal" },
        detectAutoResponse,
        isReadyForInitialPrompt: () => false,
      },
      pty: { write },
    });

    p.handleExecutorAutoResponse(session, autoResponseFrame());
    expect(write).toHaveBeenCalledExactlyOnceWith("\r");
    expect(session.autoResponseEmitted).toBe(true);

    p.handleExecutorAutoResponse(session, autoResponseFrame({ ruleId: "continue-again" }));
    expect(write).toHaveBeenCalledTimes(1);

    p.handlePtyData(session, "Press Enter to continue\n");
    expect(detectAutoResponse).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("keeps the Node-detected auto-response latch authoritative over executor frames", () => {
    const p = pipeline();
    const write = vi.fn<(data: string) => void>();
    const session = executorSession({
      adapter: {
        capabilities: { presentationMode: "terminal" },
        detectAutoResponse: () => "\r",
        isReadyForInitialPrompt: () => false,
      },
      pty: { write },
    });

    p.handlePtyData(session, "Press Enter to continue\n");
    expect(write).toHaveBeenCalledExactlyOnceWith("\r");

    p.handleExecutorAutoResponse(session, autoResponseFrame());
    expect(write).toHaveBeenCalledTimes(1);
  });
});

describe("ThreadOutputPipeline / executor-owned transcript retention", () => {
  function executorPty() {
    return {
      cols: 80,
      write: vi.fn<(data: string) => void>(),
      streamCommit: () => ({
        executionGenerationId: "execution-1",
        streamGenerationId: "stream-1",
        scopeKey: "scope-1",
        rootId: "root-1",
        highWaterByte: 0,
      }),
    };
  }

  function legacyPty() {
    return { cols: 80, write: vi.fn<(data: string) => void>() };
  }

  function transcriptSession(pty: object): SessionRuntime {
    return {
      threadId: "t1",
      instanceId: "generation-1",
      status: "idle",
      attention: "none",
      config: {},
      hasCliHookPluginActivity: false,
      prevChunk: "",
      lastStrippedPtyChunk: "",
      ptyOscCarry: "",
      outputLength: 0,
      adapter: {
        capabilities: { presentationMode: "terminal" },
        isReadyForInitialPrompt: () => false,
      },
      pty,
    } as unknown as SessionRuntime;
  }

  /** `TranscriptBuffer` keeps its cap in a runtime-private field. */
  function transcriptCapacity(session: SessionRuntime): number {
    return (session.outputTranscript as unknown as { maxLength: number }).maxLength;
  }

  it("caps an executor-backed terminal transcript to the short tail budget", () => {
    const p = pipeline();
    const session = transcriptSession(executorPty());

    p.handlePtyData(session, "x".repeat(20_000));

    expect(transcriptCapacity(session)).toBe(EXECUTOR_TRANSCRIPT_TAIL_MAX_CHARS);
    expect(EXECUTOR_TRANSCRIPT_TAIL_MAX_CHARS).toBe(16_384);
    // 200 KB legacy tail minus the executor tail: the per-live-terminal saving.
    expect(200_000 - EXECUTOR_TRANSCRIPT_TAIL_MAX_CHARS).toBe(183_616);
    expect(session.outputTranscript?.readTail(100_000)).toBe(
      "x".repeat(EXECUTOR_TRANSCRIPT_TAIL_MAX_CHARS),
    );
  });

  it("keeps the full 200 KB transcript for a legacy PTY", () => {
    const p = pipeline();
    const session = transcriptSession(legacyPty());

    p.handlePtyData(session, "x".repeat(20_000));

    expect(transcriptCapacity(session)).toBe(200_000);
    expect(session.outputTranscript?.readTail(100_000)).toBe("x".repeat(20_000));
  });

  it("releases transcript and parse carries when the session closes", () => {
    const p = pipeline();
    const session = transcriptSession(executorPty());
    p.handlePtyData(session, "tail");
    session.prevChunk = "previous";
    session.lastStrippedPtyChunk = "stripped";
    session.ptyOscCarry = "\x1b]777";
    expect(session.outputTranscript).toBeDefined();

    p.updateState(session, "inactive", "none");

    expect(session.status).toBe("inactive");
    expect(session.outputTranscript).toBeUndefined();
    expect(session.prevChunk).toBe("");
    expect(session.lastStrippedPtyChunk).toBe("");
    expect(session.ptyOscCarry).toBe("");
    expect(p.readTerminalScrollback(session)).toBe("");
  });

  it("releases the same state when a session is disposed directly", () => {
    const p = pipeline();
    const session = transcriptSession(legacyPty());
    p.handlePtyData(session, "tail");
    session.prevChunk = "previous";
    session.lastStrippedPtyChunk = "stripped";
    session.ptyOscCarry = "\x1b]777";

    p.releaseSessionBuffers(session);
    // A repeated release stays clean.
    p.releaseSessionBuffers(session);

    expect(session.outputTranscript).toBeUndefined();
    expect(session.prevChunk).toBe("");
    expect(session.lastStrippedPtyChunk).toBe("");
    expect(session.ptyOscCarry).toBe("");
  });
});

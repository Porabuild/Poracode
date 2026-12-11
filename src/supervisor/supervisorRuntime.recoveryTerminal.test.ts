import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type {
  ExecdTerminalAutoResponseFrame,
  ExecdTerminalOscFrame,
  ExecdTerminalStatusFrame,
} from "@/shared/contracts/execd";
import type { ExecutorTerminalCallbacks } from "./pty/ptyFactory";
import type { SessionRuntime } from "./runtime/sessionTypes";
import { SupervisorRuntime } from "./supervisorRuntime";

const THREAD_AGENT = "neutral";

function harness() {
  const threadId = "thread-recovered";
  const generation = randomUUID();
  const execution = {
    operationId: generation,
    operationSeq: 1,
    executionGenerationId: generation,
    leaseId: randomUUID(),
    scopeKey: threadId,
  };
  const sessions = new Map<string, SessionRuntime>();
  let recoveredSession: SessionRuntime | undefined;
  const pipeline = {
    handlePreExtractedOscEvents:
      vi.fn<(session: SessionRuntime, frames: readonly ExecdTerminalOscFrame[]) => void>(),
    handleExecutorTerminalStatus:
      vi.fn<(session: SessionRuntime, frame: ExecdTerminalStatusFrame) => void>(),
    handleExecutorAutoResponse:
      vi.fn<(session: SessionRuntime, frame: ExecdTerminalAutoResponseFrame) => void>(),
  };
  const attachRecoveredExecution = vi.fn<
    (input: { threadId: string }, pty: unknown, execution: unknown, generation: string) => void
  >((input, _pty, _execution, _generation) => {
    recoveredSession = { threadId: input.threadId } as SessionRuntime;
    sessions.set(input.threadId, recoveredSession);
  });
  const pty = {
    cols: 80,
    rows: 24,
    onOscEvent: vi.fn<(listener: (frame: ExecdTerminalOscFrame) => void) => { dispose(): void }>(
      () => ({ dispose: () => {} }),
    ),
  };
  const attachPty = vi.fn<(...args: unknown[]) => typeof pty>((..._args: unknown[]) => pty);
  const releaseAdoption = vi.fn<(executionGenerationId: string) => void>();
  const executorService = {
    adoption: vi.fn<
      () => {
        request: never;
        result: never;
        execution: typeof execution;
      }
    >(() => ({
      request: {} as never,
      result: {
        cols: 80,
        rows: 24,
        streamGenerationId: generation,
      } as never,
      execution,
    })),
    attachPty,
    releaseAdoption,
    fail: vi.fn<(error: Error) => void>(),
  };
  const adapter = {
    buildLaunchArgv: vi.fn<() => { binary: string; args: string[]; preferShell: boolean }>(() => ({
      binary: "sh",
      args: [],
      preferShell: true,
    })),
    buildResumeArgv: vi.fn<() => { binary: string; args: string[]; preferShell: boolean }>(() => ({
      binary: "sh",
      args: [],
      preferShell: true,
    })),
  };
  const runtime = Object.assign(Object.create(SupervisorRuntime.prototype), {
    executorService,
    adapters: new Map([[THREAD_AGENT, adapter]]),
    threadSessionManager: {
      sessions,
      outputPipeline: pipeline,
      attachRecoveredExecution,
    },
    sessions,
  }) as SupervisorRuntime;
  return {
    runtime,
    threadId,
    generation,
    execution,
    sessions,
    pipeline,
    pty,
    attachPty,
    attachRecoveredExecution,
    releaseAdoption,
    recoveredSession: () => recoveredSession,
  };
}

describe("SupervisorRuntime execd re-adoption terminal callbacks", () => {
  it("passes terminal callbacks to attachPty and forwards frames into the session pipeline", async () => {
    const f = harness();

    await expect(
      f.runtime.executionAuthority({
        version: 2,
        action: "attach",
        executionGenerationId: f.generation,
        session: {
          threadId: f.threadId,
          agentKind: THREAD_AGENT,
          projectLocation: { kind: "posix", path: "/repo" },
          config: { model: "test" },
          status: "working",
          attention: "working",
          canResumeWithConfig: false,
          scrollback: "",
          outputLength: 0,
        },
      }),
    ).resolves.toEqual({ version: 2, attached: true });

    const terminal = f.attachPty.mock.calls[0]?.[6] as ExecutorTerminalCallbacks;
    expect(terminal).toMatchObject({
      onOscEvent: expect.any(Function),
      onTerminalStatus: expect.any(Function),
      onTerminalAutoResponse: expect.any(Function),
    });
    expect(f.attachRecoveredExecution).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: f.threadId }),
      f.pty,
      f.execution,
      f.generation,
    );
    expect(f.releaseAdoption).toHaveBeenCalledWith(f.generation);

    const session = f.recoveredSession();
    expect(session).toBeDefined();

    const oscFrame = { type: "terminal-osc", events: [] } as unknown as ExecdTerminalOscFrame;
    const oscListener = f.pty.onOscEvent.mock.calls[0]?.[0];
    expect(oscListener).toBeDefined();
    oscListener!(oscFrame);
    expect(f.pipeline.handlePreExtractedOscEvents).toHaveBeenCalledWith(session, [oscFrame]);

    const statusFrame = {
      type: "terminal-status",
      ruleId: "rule",
      status: "idle",
      attention: "none",
      line: "done",
    } as unknown as ExecdTerminalStatusFrame;
    terminal.onTerminalStatus!(statusFrame);
    expect(f.pipeline.handleExecutorTerminalStatus).toHaveBeenCalledWith(session, statusFrame);

    const autoResponseFrame = {
      type: "terminal-auto-response",
      ruleId: "rule",
      response: "\r",
      line: "continue",
    } as unknown as ExecdTerminalAutoResponseFrame;
    terminal.onTerminalAutoResponse!(autoResponseFrame);
    expect(f.pipeline.handleExecutorAutoResponse).toHaveBeenCalledWith(session, autoResponseFrame);
  });
});

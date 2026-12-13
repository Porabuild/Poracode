import type { ProjectLocation, TerminalSize } from "@/shared/contracts";
import { assertAgentLaunchAllowed } from "@/supervisor/agentLaunchGuard";
import {
  type AgentAdapter,
  type CommandSpec,
  injectWslEnv,
  mergeSpawnEnv,
} from "../../agents/base";
import { agentSettingsEnvironment } from "../../agents/base/settingEnvironment";
import { spawnExecdPty } from "../../pty/execdPtySpawn";
import {
  managedPtyCustody,
  type ControlledPtyExecution,
  type IPty,
  type ManagedPtyCustody,
} from "../../pty/managedPty";
import {
  type ExecutorTerminalCallbacks,
  type TerminalPtyFactoryWithCallbacks,
} from "../../pty/ptyFactory";
import type { SessionRuntime } from "../sessionTypes";
import type { ThreadOutputPipeline } from "../threadOutputPipeline";
import type { ThreadSessionManagerOptions } from "./managerOptions";
import { describeSpawnFailure, sanitizeEnv, sanitizedProcessEnv } from "./spawnDiagnostics";
import { getIterm2StatusL2TerminalEnv, resolveTerminalColorEnv } from "./terminalEnv";

/** The slice of `SpawnPipelineContext` the PTY/executor launch wiring needs. */
export interface SpawnPipelinePtyContext {
  options: Pick<ThreadSessionManagerOptions, "createPty" | "readDisableCliHookPlugin">;
  outputPipeline: Pick<
    ThreadOutputPipeline,
    "handlePreExtractedOscEvents" | "handleExecutorTerminalStatus" | "handleExecutorAutoResponse"
  >;
  resolveAgentSettings(
    adapter: AgentAdapter,
    location?: ProjectLocation,
  ): Record<string, boolean | string>;
  isExecutionControlled(threadId: string): boolean;
  getControlledPtyExecution(threadId: string): ControlledPtyExecution | undefined;
  markExecutorStartAttempted(threadId: string): void;
  attachControlledPty(threadId: string, custody: ManagedPtyCustody): void;
}

export interface SpawnPtyLaunchInput {
  threadId: string;
  adapter: AgentAdapter;
  projectLocation: ProjectLocation;
  initialSize: TerminalSize;
  command?: CommandSpec;
  extraEnv?: Record<string, string>;
}

/**
 * Executor control frames arrive only after the PTY handle exists, but the
 * session is published a few synchronous statements later. Route them through
 * this holder so they always reach the live pipeline session, never a stale
 * predecessor.
 */
export interface TerminalSessionHolder {
  current?: SessionRuntime;
}

export interface SpawnPtyLaunch {
  pty?: IPty;
  terminalSession: TerminalSessionHolder;
  cliHookEnvInjected: boolean;
  /** Best-effort cleanup owned by the launched PTY, when one was created. */
  launchCleanup?: CommandSpec["cleanup"];
}

/** Provider-specific settings that must become PTY environment variables. */
function resolveAgentProcessEnv(
  ctx: SpawnPipelinePtyContext,
  adapter: AgentAdapter,
  location?: ProjectLocation,
): Record<string, string> {
  const settingDefs = adapter.capabilities.settingDefs ?? [];
  if (settingDefs.length === 0) {
    return {};
  }

  // PTY setting definitions use the host platform, including WSL-routed launches.
  return agentSettingsEnvironment(
    settingDefs,
    ctx.resolveAgentSettings(adapter, location),
    process.platform,
  );
}

/**
 * Build and spawn the executor-backed PTY for a terminal-presentation launch:
 * env resolution, WSL injection, terminal rule callbacks, controlled-execution
 * custody, and spawn-failure diagnostics.
 */
export function spawnPtyLaunch(
  ctx: SpawnPipelinePtyContext,
  input: SpawnPtyLaunchInput,
): SpawnPtyLaunch {
  const agentEnv = resolveAgentProcessEnv(ctx, input.adapter, input.projectLocation);
  const cliHookEnvInjected = Boolean(input.extraEnv?.PORACODE_HOOK_URL);
  // `baseSpawnEnv` underlies every lane; the location-specific `spawnEnv`
  // layers on top so a provider can still override per platform.
  const providerEnv = mergeSpawnEnv(
    input.adapter.baseSpawnEnv,
    input.projectLocation.kind === "wsl"
      ? input.adapter.spawnEnv?.wsl
      : input.adapter.spawnEnv?.native,
  );
  if (providerEnv) {
    Object.assign(agentEnv, providerEnv);
  }
  if (input.extraEnv) {
    Object.assign(agentEnv, input.extraEnv);
  }
  Object.assign(
    agentEnv,
    getIterm2StatusL2TerminalEnv({
      adapter: input.adapter,
      disableCliHookPlugin: ctx.options.readDisableCliHookPlugin(),
      cliHookEnvInjected,
    }),
  );
  const terminalEnv = resolveTerminalColorEnv(input.projectLocation);
  const terminalAgentEnv = { ...agentEnv, ...terminalEnv };
  const command = input.command
    ? injectWslEnv(input.command, input.projectLocation, terminalAgentEnv)
    : undefined;
  const terminalSession: TerminalSessionHolder = {};
  const terminalRules: ExecutorTerminalCallbacks = {
    // Provider-declared rule tables travel with the executor `start` frame;
    // absent tables leave the request byte-identical to the hook-only path.
    ...(input.adapter.terminalStatusRules?.length
      ? { statusRules: [...input.adapter.terminalStatusRules] }
      : {}),
    ...(input.adapter.terminalAutoResponseRules?.length
      ? { autoResponseRules: [...input.adapter.terminalAutoResponseRules] }
      : {}),
    onOscEvent: (frame) => {
      const session = terminalSession.current;
      if (session) ctx.outputPipeline.handlePreExtractedOscEvents(session, [frame]);
    },
    onTerminalStatus: (frame) => {
      const session = terminalSession.current;
      if (session) ctx.outputPipeline.handleExecutorTerminalStatus(session, frame);
    },
    onTerminalAutoResponse: (frame) => {
      const session = terminalSession.current;
      if (session) ctx.outputPipeline.handleExecutorAutoResponse(session, frame);
    },
  };
  let pty: IPty | undefined;
  if (command) {
    // Mock-QA enforcement: mock sessions must never execute a real provider
    // CLI — their sandboxed HOME/mock keychain do not extend to spawned
    // processes. See `agentLaunchGuard`.
    assertAgentLaunchAllowed("thread-pty");
    const ptyEnv = {
      ...sanitizedProcessEnv,
      ...(command.env ?? {}),
      ...agentEnv,
      ...terminalEnv,
    };
    try {
      const createPty = (ctx.options.createPty ??
        ((file, args, options) =>
          spawnExecdPty(file, args, options))) as TerminalPtyFactoryWithCallbacks;
      const controlled = ctx.isExecutionControlled(input.threadId);
      const execution = controlled ? ctx.getControlledPtyExecution(input.threadId) : undefined;
      if (controlled) ctx.markExecutorStartAttempted(input.threadId);
      pty = createPty(
        command.command,
        command.args,
        {
          name: process.platform === "win32" ? "xterm-color" : terminalEnv.TERM,
          cols: input.initialSize.cols,
          rows: input.initialSize.rows,
          cwd: command.cwd ?? process.cwd(),
          env: ptyEnv,
        },
        input.projectLocation,
        controlled,
        execution,
        terminalRules,
      );
      const custody = managedPtyCustody(pty);
      if (controlled && custody) ctx.attachControlledPty(input.threadId, custody);
    } catch (error) {
      try {
        void Promise.resolve(command.cleanup?.()).catch(() => {
          // Best-effort cleanup must not hide the spawn failure.
        });
      } catch {
        // Best-effort cleanup must not hide the spawn failure.
      }
      throw new Error(
        describeSpawnFailure(
          "agent",
          {
            command: command.command,
            args: command.args,
            ...(command.cwd ? { cwd: command.cwd } : {}),
          },
          sanitizeEnv(ptyEnv),
          error,
        ),
        { cause: error },
      );
    }
  }
  return {
    ...(pty ? { pty } : {}),
    terminalSession,
    cliHookEnvInjected,
    ...(pty && command?.cleanup ? { launchCleanup: command.cleanup } : {}),
  };
}

import {
  createAcpStructuredSession,
  createSharedAcpStructuredSession,
  shutdownSharedAcpProcesses,
} from "../acp";
import { AcpStructuredSession } from "../acp/session";
import type { AgentInstanceConfig } from "@/shared/contracts";
import { createAcpGenericAdapter } from "../acp-generic";
import {
  assertOneShotControlsMapped,
  resolveCheckedOneShotBuilderSelection,
  detectAgentInstall,
  detectProbeLocation,
  type AgentAdapter,
  type AgentEnvContext,
  type CreateStructuredSessionInput,
  inheritBaseSpawnEnv,
  prepareAgentLocationEnvironment,
} from "../base";
import { resolveAgentBinaryPath } from "../binaryResolver";
import {
  buildFactoryCommand,
  extractFactoryModelThoughtLevels,
  FACTORY_ACP_ARGS,
  factoryDefaultCapabilities,
  factoryDetectionSpec,
  normalizeFactoryModels,
} from "./detection";
import { attachFactorySubagentTranscripts } from "./subagentTranscripts";
import {
  mapFactoryElicitationResponse,
  projectFactoryElicitationPresentation,
} from "./elicitation";
import { FACTORY_ACP_PROMPT_STEERING } from "./promptSteering";

// Droid 1.21.1 can run again on background command completion. Its ACP cancel
// handler only interrupts work associated with a pending session/prompt.
const factorySessionBehavior = { closeOnOrphanTurnInterrupt: true };

export function createFactoryAcpRegistryAdapter(instance: AgentInstanceConfig): AgentAdapter {
  const adapter = createAcpGenericAdapter(instance, {
    sessionBehavior: factorySessionBehavior,
    extractModelThoughtLevels: extractFactoryModelThoughtLevels,
    promptSteering: FACTORY_ACP_PROMPT_STEERING,
    projectElicitationPresentation: projectFactoryElicitationPresentation,
    mapElicitationResponse: mapFactoryElicitationResponse,
    normalizeProbeResult: (result) => ({
      ...result,
      ...(result.models ? { models: normalizeFactoryModels(result.models) } : {}),
    }),
  });
  const createSession = adapter.createStructuredSession!;
  return {
    ...adapter,
    async createStructuredSession(input) {
      const session = await createSession(input);
      if (session instanceof AcpStructuredSession) {
        attachFactorySubagentTranscripts(session, input.projectLocation);
      }
      return session;
    },
  };
}

export function createFactoryAdapter(): AgentAdapter {
  let capabilities = factoryDefaultCapabilities;

  return {
    kind: factoryDetectionSpec.kind,
    label: factoryDetectionSpec.label,
    binary: factoryDetectionSpec.binary,
    skillSupport: {
      roots: [
        {
          id: "factory",
          label: factoryDetectionSpec.label,
          globalPath: ".factory/skills",
          projectPath: ".factory/skills",
        },
        {
          id: "agent",
          label: "Agent-compatible skills",
          projectPath: ".agent/skills",
        },
      ],
      projectionRoots: [
        {
          id: "factory",
          label: factoryDetectionSpec.label,
          globalPath: ".factory/skills",
          projectPath: ".factory/skills",
          linkProjectionFromVersion: "0.56.0",
        },
      ],
      invocation: "slash",
      precedence: {
        global: ["factory"],
        project: ["factory", "agent"],
      },
    },
    ...(factoryDetectionSpec.update ? { update: factoryDetectionSpec.update } : {}),
    ...inheritBaseSpawnEnv(factoryDetectionSpec),
    get capabilities() {
      return capabilities;
    },
    async detectInstall(ctx) {
      const status = await detectAgentInstall(ctx, factoryDetectionSpec);
      capabilities = status.capabilities;
      return status;
    },
    buildLaunchArgv() {
      return {
        binary: "droid",
        args: [...FACTORY_ACP_ARGS],
      };
    },
    buildResumeArgv() {
      return {
        binary: "droid",
        args: [...FACTORY_ACP_ARGS],
      };
    },
    createInitialSessionRef() {
      return undefined;
    },
    async createStructuredSession(input: CreateStructuredSessionInput) {
      await prepareAgentLocationEnvironment(input.projectLocation);
      const command = buildFactoryCommand(
        input.projectLocation,
        resolveAgentBinaryPath(input.projectLocation, "droid"),
      );
      // Droid answers `initialize` without an `mcpCapabilities` block even
      // though `session/new` connects HTTP MCP servers fine (verified against
      // droid 0.188.0, `exec --output-format acp`). Left to the advertised
      // capabilities alone it would receive none of Poracode's built-in MCP
      // servers, which are all HTTP. The override is kept for pre-1.30
      // builds; 1.30.0 advertises `mcpCapabilities: { http: true, sse: true }`.
      const overrides = {
        assumedMcpCapabilities: { http: true },
        behavior: factorySessionBehavior,
        promptSteering: FACTORY_ACP_PROMPT_STEERING,
        projectElicitationPresentation: projectFactoryElicitationPresentation,
        mapElicitationResponse: mapFactoryElicitationResponse,
      };
      const session =
        input.projectLocation.kind === "wsl"
          ? createAcpStructuredSession(command, input, overrides)
          : await createSharedAcpStructuredSession(
              command,
              input,
              { scope: factoryDetectionSpec.kind },
              overrides,
            );
      if (session) attachFactorySubagentTranscripts(session, input.projectLocation);
      return session;
    },
    shutdown: () => shutdownSharedAcpProcesses(factoryDetectionSpec.kind),
    async buildAcpAuthCommand(ctx?: AgentEnvContext) {
      const location = detectProbeLocation(ctx);
      await prepareAgentLocationEnvironment(location, { signal: ctx?.signal });
      return buildFactoryCommand(location, resolveAgentBinaryPath(location, "droid"));
    },
    defaultOneShotModel: "auto",
    buildOneShotCommand(model, effort, prompt, _location, fast, oneShotOptions) {
      const selection = resolveCheckedOneShotBuilderSelection(
        { model, effort, fast },
        oneShotOptions,
      );
      // Reasoning effort maps natively (`--reasoning-effort`); the droid CLI
      // has no Fast lane, so false Fast is the declared-inactive legacy carrier
      // and meaningful Fast refuses instead of being silently dropped.
      assertOneShotControlsMapped(selection, { effort: true, fast: { inactive: [false] } });
      if (!prompt) return undefined;
      const args = ["exec", "--output-format", "text"];
      if (model) args.push("--model", model);
      if (effort) args.push("--reasoning-effort", effort);
      return {
        command: "droid",
        args,
      };
    },
  };
}

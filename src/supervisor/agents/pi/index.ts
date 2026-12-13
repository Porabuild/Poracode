import type { PromptSegment } from "@/shared/contracts";
import { inlinePromptSegmentText } from "@/shared/promptContent";
import {
  assertOneShotControlsMapped,
  detectAgentInstall,
  resolveCheckedOneShotBuilderSelection,
  type AgentAdapter,
} from "../base";
import { buildPiArgs, buildPiOneShotArgs, PI_THINKING_LEVELS } from "./argv";
import { piDefaultCapabilities, piDetectionSpec } from "./detection";
import { piMcpLaunch } from "./mcp";
import { PiRpcSession } from "./rpcSession";
import {
  discoverPiSessionRef,
  snapshotPiPreSpawnSessions,
  watchPiSessionRef,
} from "./sessionFiles";
import { detectPiTerminalStatus } from "./terminal";

export function createPiAdapter(): AgentAdapter {
  let capabilities = piDefaultCapabilities;

  return {
    kind: piDetectionSpec.kind,
    label: piDetectionSpec.label,
    binary: piDetectionSpec.binary,
    ...(piDetectionSpec.update ? { update: piDetectionSpec.update } : {}),
    skillSupport: {
      roots: [
        {
          id: "pi",
          label: piDetectionSpec.label,
          globalPath: ".pi/agent/skills",
          projectPath: ".pi/skills",
          globalOverride: { env: "PI_CODING_AGENT_DIR", path: "skills" },
        },
        {
          id: "agents",
          label: "Shared agent skills",
          globalPath: ".agents/skills",
          projectPath: ".agents/skills",
        },
      ],
      invocation: "skill",
      precedence: {
        global: ["pi", "agents"],
        project: ["pi", "agents"],
      },
    },
    get capabilities() {
      return capabilities;
    },

    async detectInstall(ctx) {
      const status = await detectAgentInstall(ctx, piDetectionSpec);
      capabilities = status.capabilities;
      return status;
    },

    async buildLaunchArgv(location, config, prompt, _sessionRef, options) {
      const mcp = await piMcpLaunch(location, options?.mcpServers);
      void snapshotPiPreSpawnSessions(location);
      return { ...mcp, binary: "pi", args: [...mcp.args, ...buildPiArgs(config, prompt)] };
    },

    async buildResumeArgv(location, config, prompt, sessionRef, options) {
      const mcp = await piMcpLaunch(location, options?.mcpServers);
      return {
        ...mcp,
        binary: "pi",
        args: [...mcp.args, ...buildPiArgs(config, prompt, sessionRef.providerSessionId)],
      };
    },

    async createStructuredSession(input) {
      if (input.presentationMode !== "gui") return undefined;
      return PiRpcSession.create(input);
    },

    createInitialSessionRef() {
      return undefined;
    },
    initialSessionRefDiscoveryDelayMs: 1_000,
    discoverSessionRef: discoverPiSessionRef,
    watchSessionRef: watchPiSessionRef,

    buildDirectInput(prompt) {
      return [prompt, "@wait:150", "\r"];
    },

    formatPromptSegments(segments: PromptSegment[]) {
      const attachments = segments.filter((segment) => segment.kind === "attachment");
      const content = segments
        .filter((segment) => segment.kind !== "attachment")
        .map(inlinePromptSegmentText)
        .join("");
      const paths = attachments.map((segment) => `@${segment.path}`).join(" ");
      return paths ? `${content}\n\n${paths}` : content;
    },

    isReadyForInitialPrompt(text) {
      return /\bpi\b|\/\s+for\s+commands|ctrl-p\s+to\s+switch/i.test(text);
    },
    detectTerminalStatus: detectPiTerminalStatus,
    // Declarative mirror of `detectPiTerminalStatus` for executor-backed
    // terminals. Priorities preserve the Node function's first-match order
    // (aborted/cancelled, error/failed, working, idle metrics) across lines.
    terminalStatusRules: [
      {
        id: "pi-aborted",
        status: "idle",
        attention: "none",
        priority: 40,
        condition: "always",
        kind: "regex",
        pattern: "(?i)\\b(?:aborted|cancelled)\\b",
        hints: { corroborated: true },
      },
      {
        id: "pi-error",
        status: "idle",
        attention: "none",
        priority: 30,
        condition: "always",
        kind: "regex",
        pattern: "(?i)\\b(?:error|failed)\\b",
      },
      {
        id: "pi-working",
        status: "working",
        attention: "none",
        priority: 20,
        condition: "always",
        kind: "regex",
        pattern: "(?i)esc\\s+to\\s+(?:abort|cancel)|ctrl-c\\s+to\\s+(?:abort|cancel)",
      },
      {
        id: "pi-idle-metrics",
        status: "idle",
        attention: "none",
        priority: 10,
        condition: "always",
        kind: "regex",
        pattern: "(?i)\\b(?:tokens?|cost)\\b[^\\n]*(?:/|\\||\\$)",
      },
    ],

    buildOneShotCommand(model, effort, prompt, _location, fast, oneShotOptions) {
      const selection = resolveCheckedOneShotBuilderSelection(
        { model, effort, fast },
        oneShotOptions,
      );
      // Effort maps natively through buildPiOneShotArgs; the pi CLI has no
      // Fast lane, so false Fast is the declared-inactive legacy carrier and
      // meaningful Fast refuses instead of being silently dropped.
      assertOneShotControlsMapped(selection, {
        effort: PI_THINKING_LEVELS.some((level) => level === selection.effort)
          ? true
          : { inactive: [""] },
        fast: { inactive: [false] },
      });
      if (!prompt) return undefined;
      return {
        command: "pi",
        args: buildPiOneShotArgs({ model, ...(effort ? { effort } : {}) }, prompt, {
          textOnly: true,
        }),
        stdin: "",
      };
    },

    buildTextOnlyOneShotCommand(model, effort, prompt, _location, fast, oneShotOptions) {
      const selection = resolveCheckedOneShotBuilderSelection(
        { model, effort, fast },
        oneShotOptions,
      );
      // Same native carrier mapping as the general lane.
      assertOneShotControlsMapped(selection, {
        effort: PI_THINKING_LEVELS.some((level) => level === selection.effort)
          ? true
          : { inactive: [""] },
        fast: { inactive: [false] },
      });
      if (!prompt) return undefined;
      return {
        command: "pi",
        args: buildPiOneShotArgs({ model, ...(effort ? { effort } : {}) }, prompt, {
          textOnly: true,
        }),
        stdin: "",
      };
    },

    buildSubagentOneShotCommand(input) {
      return {
        command: "pi",
        args: buildPiOneShotArgs(
          { model: input.model, ...(input.effort ? { effort: input.effort } : {}) },
          input.prompt,
        ),
        stdin: "",
      };
    },
  };
}

export { piDefaultCapabilities, piDetectionSpec } from "./detection";

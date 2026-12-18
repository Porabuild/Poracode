import { describe, expect, it } from "vitest";
import { screen } from "@testing-library/react";
import type { AgentStatus, Thread } from "@/shared/contracts";
import { renderWithI18n } from "@/renderer/testUtils/i18n";
import { ComposerCompactSummary } from "./ComposerCompactSummary";

describe("ComposerCompactSummary", () => {
  it("resolves model label from runtimeVariant and sessionConfigOptions", () => {
    const agentStatus: AgentStatus = {
      kind: "grok",
      label: "Grok Build",
      installed: true,
      authState: "authenticated",
      capabilities: {
        models: [{ id: "root-model", label: "Root Model" }],
        efforts: [],
        modelEfforts: {},
        modes: ["agent"],
        approvalPolicies: [],
        sandboxModes: [],
        supportsResume: true,
        supportsDirectInput: true,
        liveInputMode: "server",
        presentationMode: "gui",
        presentationModes: ["gui"],
        mcpScope: { gui: "launch", terminal: "none" },
        settingDefs: [],
      },
      runtimeVariants: {
        sdk: {
          installed: true,
          authState: "authenticated",
          authUsesProviderLogin: false,
          presentationMode: "gui",
          capabilities: {
            models: [{ id: "variant-model", label: "Variant Model Display" }],
            efforts: [],
            modelEfforts: {},
            modes: ["agent"],
            approvalPolicies: [],
            sandboxModes: [],
            supportsResume: true,
            supportsDirectInput: true,
            liveInputMode: "server",
            presentationMode: "gui",
            presentationModes: ["gui"],
            mcpScope: { gui: "launch", terminal: "none" },
            settingDefs: [],
          },
        },
      },
    };

    const thread: Thread = {
      id: "t-1",
      projectId: "p-1",
      agentKind: "grok",
      presentationMode: "gui",
      config: { model: "session-model", runtimeVariant: "sdk" },
      sessionConfigOptions: [
        {
          id: "model",
          role: "model",
          name: "Model",
          type: "select",
          currentValue: "session-model",
          groups: [],
          values: [{ value: "session-model", name: "Session Negotiated Display" }],
        },
      ],
      title: "Compact test",
      status: "idle",
      attention: "none",
      canResumeWithConfig: false,
      archived: false,
      done: false,
      starred: false,
      createdAt: "2026-09-01T00:00:00.000Z",
      updatedAt: "2026-09-01T00:00:00.000Z",
    };

    renderWithI18n(<ComposerCompactSummary thread={thread} agentStatus={agentStatus} />);
    expect(screen.getByText("Session Negotiated Display")).toBeInTheDocument();

    const variantThread: Thread = {
      ...thread,
      config: { model: "variant-model", runtimeVariant: "sdk" },
      sessionConfigOptions: undefined,
    };
    renderWithI18n(<ComposerCompactSummary thread={variantThread} agentStatus={agentStatus} />);
    expect(screen.getByText("Variant Model Display")).toBeInTheDocument();
  });
});

import { describe, expect, it } from "vitest";
import {
  defaultMachineScopeModes,
  effectiveAgentSettings,
  effectiveDisabledAgents,
  effectiveHiddenModels,
  effectiveProviderOrder,
} from "./machineSettings";

const base = {
  machineScopeModes: defaultMachineScopeModes,
  machineSettings: {},
  providerOrder: ["claude", "codex"],
  hiddenModels: { cursor: ["auto"] },
  disabledAgents: ["gemini"],
  agentSettings: { cursor: { structuredRuntime: "acp" as const } },
};

describe("effectiveProviderOrder", () => {
  it("returns the global order while synced, even with overrides present", () => {
    const settings = {
      ...base,
      machineSettings: { "local/wsl:Ubuntu": { providerOrder: ["codex"] } },
    };
    expect(effectiveProviderOrder(settings, "local/wsl:Ubuntu")).toEqual(["claude", "codex"]);
  });

  it("settings, local/wsl:Ubuntu", () => {
    const settings = {
      ...base,
      machineScopeModes: { ...defaultMachineScopeModes, providerOrder: "per-machine" as const },
      machineSettings: { "local/wsl:Ubuntu": { providerOrder: ["codex"] } },
    };
    expect(effectiveProviderOrder(settings, "local/wsl:Ubuntu")).toEqual(["codex"]);
  });

  it("settings, local", () => {
    const settings = {
      ...base,
      machineScopeModes: { ...defaultMachineScopeModes, providerOrder: "per-machine" as const },
      machineSettings: { "local/wsl:Ubuntu": { providerOrder: ["codex"] } },
    };
    expect(effectiveProviderOrder(settings, "local")).toEqual(["claude", "codex"]);
  });
});

describe("effectiveHiddenModels / effectiveDisabledAgents", () => {
  describe("effectiveHiddenModels", () => {
    it("settings, local, cursor", () => {
      const settings = {
        ...base,
        machineSettings: {
          local: { hiddenModels: { cursor: ["gpt"] }, disabledAgents: ["codex"] },
        },
      };
      expect(effectiveHiddenModels(settings, "local", "cursor")).toEqual(["auto"]);
    });

    it("perMachine, local, cursor", () => {
      const settings = {
        ...base,
        machineSettings: {
          local: { hiddenModels: { cursor: ["gpt"] }, disabledAgents: ["codex"] },
        },
      };
      const perMachine = {
        ...settings,
        machineScopeModes: {
          providerOrder: "synced" as const,
          hiddenModels: "per-machine" as const,
          disabledAgents: "per-machine" as const,
        },
      };
      expect(effectiveHiddenModels(perMachine, "local", "cursor")).toEqual(["gpt"]);
    });
  });

  describe("effectiveDisabledAgents", () => {
    it("settings, local", () => {
      const settings = {
        ...base,
        machineSettings: {
          local: { hiddenModels: { cursor: ["gpt"] }, disabledAgents: ["codex"] },
        },
      };
      expect(effectiveDisabledAgents(settings, "local")).toEqual(["gemini"]);
    });

    it("perMachine, local", () => {
      const settings = {
        ...base,
        machineSettings: {
          local: { hiddenModels: { cursor: ["gpt"] }, disabledAgents: ["codex"] },
        },
      };
      const perMachine = {
        ...settings,
        machineScopeModes: {
          providerOrder: "synced" as const,
          hiddenModels: "per-machine" as const,
          disabledAgents: "per-machine" as const,
        },
      };
      expect(effectiveDisabledAgents(perMachine, "local")).toEqual(["codex"]);
    });
  });
});

describe("effectiveAgentSettings", () => {
  it("settings, local/wsl:Ubuntu, cursor", () => {
    const settings = {
      ...base,
      machineSettings: {
        "local/wsl:Ubuntu": { agentSettings: { cursor: { structuredRuntime: "sdk" } } },
      },
    };
    expect(effectiveAgentSettings(settings, "local/wsl:Ubuntu", "cursor")).toEqual({
      structuredRuntime: "sdk",
    });
  });

  it("settings, local, cursor", () => {
    const settings = {
      ...base,
      machineSettings: {
        "local/wsl:Ubuntu": { agentSettings: { cursor: { structuredRuntime: "sdk" } } },
      },
    };
    expect(effectiveAgentSettings(settings, "local", "cursor")).toEqual({
      structuredRuntime: "acp",
    });
  });

  it("settings, local, codex", () => {
    const settings = {
      ...base,
      machineSettings: {
        "local/wsl:Ubuntu": { agentSettings: { cursor: { structuredRuntime: "sdk" } } },
      },
    };
    expect(effectiveAgentSettings(settings, "local", "codex")).toEqual({});
  });

  it("never lets a machine override decide the model-training consent", () => {
    // The opt-in is one preference per owning host: a saved machine `true`
    // must not override a host `false`, and vice versa.
    const hostDeclined = {
      ...base,
      agentSettings: { muse: { allowModelTraining: false, other: "kept" } },
      machineSettings: {
        local: { agentSettings: { muse: { allowModelTraining: true } } },
      },
    };
    expect(effectiveAgentSettings(hostDeclined, "local", "muse")).toEqual({
      allowModelTraining: false,
      other: "kept",
    });

    const hostDefault = {
      ...base,
      agentSettings: {},
      machineSettings: {
        local: { agentSettings: { muse: { allowModelTraining: true } } },
      },
    };
    expect(effectiveAgentSettings(hostDefault, "local", "muse")).toEqual({});

    // Every other key keeps its existing machine-over-global merge.
    const mixed = {
      ...base,
      agentSettings: { muse: { allowModelTraining: false } },
      machineSettings: {
        local: {
          agentSettings: { muse: { allowModelTraining: true, structuredRuntime: "sdk" } },
        },
      },
    };
    expect(effectiveAgentSettings(mixed, "local", "muse")).toEqual({
      allowModelTraining: false,
      structuredRuntime: "sdk",
    });
  });
});

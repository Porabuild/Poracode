import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentStatus, ProjectLocation } from "@/shared/contracts";
import {
  isDetectingAgentsForLocation,
  isDiscoveryActiveForLocation,
  applyAgentStatusSupervisorEvent,
  applyPartialAgentStatuses,
  useAgentStatusesStore,
} from "./agentStatusesStore";

function makeStatus(overrides: Partial<AgentStatus> = {}): AgentStatus {
  return {
    kind: "unaffected",
    label: "Unaffected",
    installed: true,
    authState: "authenticated",
    capabilities: {
      models: [{ id: "gpt-5.5", label: "5.5" }],
      efforts: ["low", "medium"],
      modelEfforts: {},
      modes: ["agent", "plan"],
      approvalPolicies: [],
      sandboxModes: [],
      supportsResume: true,
      supportsDirectInput: true,
      liveInputMode: "terminal",
      presentationMode: "terminal",
      presentationModes: ["terminal", "gui"],
      settingDefs: [],
    },
    ...overrides,
  };
}

function reset() {
  useAgentStatusesStore.setState({
    agentStatuses: [],
    wslAgentStatuses: [],
    windowsLoaded: false,
    wslLoaded: false,
    nativeRevision: 0,
    wslRevision: 0,
    hasCompletedDiscovery: false,
    inFirstLaunchDiscovery: false,
    discoveryScanning: false,
    discoveryAutoHideCancelled: false,
    discoveryScope: undefined,
    discoveredAgents: [],
  });
}

beforeEach(reset);

describe("persisted agent status cache", () => {
  it.each(["claude", "claude:z-ai"])(
    "refreshes v78 %s working windows without repeating discovery onboarding",
    async (kind) => {
      // Host v82 published no working window for a profile's `[1m]` picker model.
      const stale = makeStatus({ kind, label: "Claude Z.AI" });
      stale.capabilities.models = [{ id: "glm-5.4[1m]", label: "GLM 5.4" }];
      const unaffected = makeStatus();
      localStorage.setItem(
        "poracode-agent-statuses-v1",
        JSON.stringify({
          version: 78,
          state: {
            agentStatuses: [stale, unaffected],
            wslAgentStatuses: [{ ...stale, envKind: "wsl", envDistro: "Ubuntu" }],
            windowsLoaded: true,
            wslLoaded: true,
          },
        }),
      );
      await useAgentStatusesStore.persist.rehydrate();
      expect(useAgentStatusesStore.getState()).toMatchObject({
        agentStatuses: [unaffected],
        wslAgentStatuses: [],
        windowsLoaded: false,
        wslLoaded: false,
        hasCompletedDiscovery: true,
      });
    },
  );

  it.each(["codex", "codex:work"])(
    "refreshes v77 %s model labels without repeating discovery onboarding",
    async (kind) => {
      const stale = makeStatus({ kind, label: "Codex" });
      stale.capabilities.models = [{ id: "gpt-6.1-terra", label: "GPT-6.1 Terra" }];
      const unaffected = makeStatus();
      localStorage.setItem(
        "poracode-agent-statuses-v1",
        JSON.stringify({
          version: 77,
          state: {
            agentStatuses: [stale, unaffected],
            wslAgentStatuses: [{ ...stale, envKind: "wsl", envDistro: "Ubuntu" }],
            windowsLoaded: true,
            wslLoaded: true,
          },
        }),
      );
      await useAgentStatusesStore.persist.rehydrate();
      expect(useAgentStatusesStore.getState()).toMatchObject({
        agentStatuses: [unaffected],
        wslAgentStatuses: [],
        windowsLoaded: false,
        wslLoaded: false,
        hasCompletedDiscovery: true,
      });
    },
  );

  it("keeps a newly requested WSL distro loading in the background after cache hydration", () => {
    const ubuntu: ProjectLocation = {
      kind: "wsl",
      distro: "Ubuntu",
      linuxPath: "/project",
      uncPath: "\\\\wsl$\\Ubuntu\\project",
    };
    useAgentStatusesStore.getState().hydrateFromCache({ windows: [makeStatus()], wsl: [] });
    useAgentStatusesStore.getState().beginStartupDiscovery({ kind: "wsl", distro: "Ubuntu" });

    expect(useAgentStatusesStore.getState()).toMatchObject({
      windowsLoaded: true,
      wslLoaded: false,
      inFirstLaunchDiscovery: false,
    });
    expect(isDetectingAgentsForLocation(useAgentStatusesStore.getState(), ubuntu)).toBe(true);

    useAgentStatusesStore
      .getState()
      .setWslAgentStatuses([makeStatus({ envKind: "wsl", envDistro: "Ubuntu" })]);
    expect(isDetectingAgentsForLocation(useAgentStatusesStore.getState(), ubuntu)).toBe(false);
    expect(useAgentStatusesStore.getState().inFirstLaunchDiscovery).toBe(false);
  });

  it.each(["posix", "windows"] as const)(
    "retains a compatible %s upgrade cache without repeating fullscreen discovery",
    async (envKind) => {
      localStorage.setItem(
        "poracode-agent-statuses-v1",
        JSON.stringify({
          version: 64,
          state: {
            agentStatuses: [makeStatus({ envKind })],
            wslAgentStatuses: [],
            windowsLoaded: true,
            wslLoaded: true,
          },
        }),
      );
      await useAgentStatusesStore.persist.rehydrate();
      const state = useAgentStatusesStore.getState();
      expect(state).toMatchObject({
        agentStatuses: [makeStatus({ envKind })],
        windowsLoaded: false,
        hasCompletedDiscovery: true,
      });
      state.beginStartupDiscovery();
      // An invalidated WSL cache must not reopen onboarding either.
      state.beginStartupDiscovery({ kind: "wsl", distro: "Ubuntu" });
      expect(useAgentStatusesStore.getState().inFirstLaunchDiscovery).toBe(false);
      const fresh = makeStatus({ envKind, version: "new" });
      state.setAgentStatuses([fresh]);
      expect(useAgentStatusesStore.getState().agentStatuses).toEqual([fresh]);

      // Explicit Settings refresh still opens the discovery screen.
      state.beginFirstLaunchDiscovery({ kind: "all", wslDistros: [] });
      expect(useAgentStatusesStore.getState().inFirstLaunchDiscovery).toBe(true);
    },
  );

  it("keeps current-version cached agents and infers discovery history from older writers", async () => {
    const status = makeStatus();
    localStorage.setItem(
      "poracode-agent-statuses-v1",
      JSON.stringify({
        version: 84,
        state: {
          agentStatuses: [status],
          wslAgentStatuses: [],
          windowsLoaded: true,
          wslLoaded: true,
        },
      }),
    );
    await useAgentStatusesStore.persist.rehydrate();
    expect(useAgentStatusesStore.getState()).toMatchObject({
      agentStatuses: [status],
      windowsLoaded: true,
      hasCompletedDiscovery: true,
    });
  });

  it.each(["devin", "devin:backup"])(
    "re-probes v75 %s account observations while retaining other cached providers",
    async (kind) => {
      const stale = makeStatus({ kind, label: "Devin", envKind: "windows" });
      const unaffected = makeStatus();
      const unaffectedWsl = makeStatus({ envKind: "wsl", envDistro: "Ubuntu" });
      localStorage.setItem(
        "poracode-agent-statuses-v1",
        JSON.stringify({
          version: 75,
          state: {
            agentStatuses: [stale, unaffected],
            wslAgentStatuses: [{ ...stale, envKind: "wsl", envDistro: "Ubuntu" }, unaffectedWsl],
            windowsLoaded: true,
            wslLoaded: true,
          },
        }),
      );
      await useAgentStatusesStore.persist.rehydrate();
      expect(useAgentStatusesStore.getState()).toMatchObject({
        agentStatuses: [unaffected],
        wslAgentStatuses: [unaffectedWsl],
        windowsLoaded: false,
        wslLoaded: false,
        hasCompletedDiscovery: true,
      });
      useAgentStatusesStore.getState().beginStartupDiscovery();
      expect(useAgentStatusesStore.getState().inFirstLaunchDiscovery).toBe(false);
    },
  );

  it.each(["antigravity", "antigravity:profile"])(
    "refreshes v82 %s statuses on persist rehydrate while keeping other providers",
    async (kind) => {
      const stale = makeStatus({ kind, label: "Antigravity", envKind: "windows" });
      const unaffected = makeStatus();
      const unaffectedWsl = makeStatus({ envKind: "wsl", envDistro: "Ubuntu" });
      localStorage.setItem(
        "poracode-agent-statuses-v1",
        JSON.stringify({
          version: 82,
          state: {
            agentStatuses: [stale, unaffected],
            wslAgentStatuses: [{ ...stale, envKind: "wsl", envDistro: "Ubuntu" }, unaffectedWsl],
            windowsLoaded: true,
            wslLoaded: true,
          },
        }),
      );
      await useAgentStatusesStore.persist.rehydrate();
      expect(useAgentStatusesStore.getState()).toMatchObject({
        agentStatuses: [unaffected],
        wslAgentStatuses: [unaffectedWsl],
        windowsLoaded: false,
        wslLoaded: false,
        hasCompletedDiscovery: true,
      });
    },
  );

  it.each(["cursor", "cursor:work"])(
    "re-probes v79 %s observations while retaining other cached providers",
    async (kind) => {
      const stale = makeStatus({ kind, label: "Cursor", envKind: "windows" });
      const unaffected = makeStatus();
      const unaffectedWsl = makeStatus({ envKind: "wsl", envDistro: "Ubuntu" });
      localStorage.setItem(
        "poracode-agent-statuses-v1",
        JSON.stringify({
          version: 79,
          state: {
            agentStatuses: [stale, unaffected],
            wslAgentStatuses: [{ ...stale, envKind: "wsl", envDistro: "Ubuntu" }, unaffectedWsl],
            windowsLoaded: true,
            wslLoaded: true,
          },
        }),
      );
      await useAgentStatusesStore.persist.rehydrate();
      expect(useAgentStatusesStore.getState()).toMatchObject({
        agentStatuses: [unaffected],
        wslAgentStatuses: [unaffectedWsl],
        windowsLoaded: false,
        wslLoaded: false,
        hasCompletedDiscovery: true,
      });
      useAgentStatusesStore.getState().beginStartupDiscovery();
      expect(useAgentStatusesStore.getState().inFirstLaunchDiscovery).toBe(false);
    },
  );

  it.each(["antigravity", "antigravity:profile"])(
    "refreshes v82 %s statuses on persist rehydrate while keeping other providers",
    async (kind) => {
      const stale = makeStatus({ kind, label: "Antigravity", envKind: "windows" });
      const unaffected = makeStatus();
      const unaffectedWsl = makeStatus({ envKind: "wsl", envDistro: "Ubuntu" });
      localStorage.setItem(
        "poracode-agent-statuses-v1",
        JSON.stringify({
          version: 82,
          state: {
            agentStatuses: [stale, unaffected],
            wslAgentStatuses: [{ ...stale, envKind: "wsl", envDistro: "Ubuntu" }, unaffectedWsl],
            windowsLoaded: true,
            wslLoaded: true,
          },
        }),
      );
      await useAgentStatusesStore.persist.rehydrate();
      expect(useAgentStatusesStore.getState()).toMatchObject({
        agentStatuses: [unaffected],
        wslAgentStatuses: [unaffectedWsl],
        windowsLoaded: false,
        wslLoaded: false,
        hasCompletedDiscovery: true,
      });
    },
  );

  it.each(["kimi", "kimi:external-profile"])(
    "refreshes v74 %s capabilities in both environments without repeating onboarding",
    async (kind) => {
      const stale = makeStatus({ kind, label: "Kimi Code" });
      const unaffected = makeStatus();
      localStorage.setItem(
        "poracode-agent-statuses-v1",
        JSON.stringify({
          version: 74,
          state: {
            agentStatuses: [stale, unaffected],
            wslAgentStatuses: [{ ...stale, envKind: "wsl", envDistro: "Ubuntu" }],
            windowsLoaded: true,
            wslLoaded: true,
          },
        }),
      );
      await useAgentStatusesStore.persist.rehydrate();
      expect(useAgentStatusesStore.getState()).toMatchObject({
        agentStatuses: [unaffected],
        wslAgentStatuses: [],
        hasCompletedDiscovery: true,
        windowsLoaded: false,
        wslLoaded: false,
      });
    },
  );

  it.each(["codex", "codex:profile"])(
    "refreshes v72 %s terminal commands in both environments without repeating onboarding",
    async (kind) => {
      const stale = makeStatus({ kind, label: "Codex" });
      const unaffected = makeStatus();
      localStorage.setItem(
        "poracode-agent-statuses-v1",
        JSON.stringify({
          version: 72,
          state: {
            agentStatuses: [stale, unaffected],
            wslAgentStatuses: [{ ...stale, envKind: "wsl", envDistro: "Ubuntu" }],
            windowsLoaded: true,
            wslLoaded: true,
          },
        }),
      );
      await useAgentStatusesStore.persist.rehydrate();
      expect(useAgentStatusesStore.getState()).toMatchObject({
        agentStatuses: [unaffected],
        wslAgentStatuses: [],
        hasCompletedDiscovery: true,
        windowsLoaded: false,
        wslLoaded: false,
      });
    },
  );

  it.each(["commandcode", "commandcode:profile"])(
    "refreshes v71 %s reasoning capabilities in both environments",
    async (kind) => {
      const stale = makeStatus({ kind, label: "Command Code" });
      const unaffected = makeStatus({ kind: "unaffected" });
      localStorage.setItem(
        "poracode-agent-statuses-v1",
        JSON.stringify({
          version: 71,
          state: {
            agentStatuses: [stale, unaffected],
            wslAgentStatuses: [{ ...stale, envKind: "wsl", envDistro: "Ubuntu" }],
            windowsLoaded: true,
            wslLoaded: true,
          },
        }),
      );
      await useAgentStatusesStore.persist.rehydrate();
      expect(useAgentStatusesStore.getState()).toMatchObject({
        agentStatuses: [unaffected],
        wslAgentStatuses: [],
        hasCompletedDiscovery: true,
        windowsLoaded: false,
        wslLoaded: false,
      });
    },
  );

  it.each(["pi", "pi:custom"])(
    "refreshes v68 %s scoped models in both environments",
    async (kind) => {
      const stale = makeStatus({ kind, label: "Pi" });
      const unaffected = makeStatus({ kind: "unaffected" });
      localStorage.setItem(
        "poracode-agent-statuses-v1",
        JSON.stringify({
          version: 68,
          state: {
            agentStatuses: [stale, unaffected],
            wslAgentStatuses: [{ ...stale, envKind: "wsl", envDistro: "Ubuntu" }],
            windowsLoaded: true,
            wslLoaded: true,
          },
        }),
      );
      await useAgentStatusesStore.persist.rehydrate();
      expect(useAgentStatusesStore.getState()).toMatchObject({
        agentStatuses: [unaffected],
        wslAgentStatuses: [],
        hasCompletedDiscovery: true,
        windowsLoaded: false,
        wslLoaded: false,
      });
    },
  );

  it("preserves discovery history across another invalidation before a rescan completes", async () => {
    const options = useAgentStatusesStore.persist.getOptions();
    localStorage.setItem(
      "poracode-agent-statuses-v1",
      JSON.stringify({
        version: 64,
        state: { hasCompletedDiscovery: true, windowsLoaded: false, agentStatuses: [] },
      }),
    );
    await useAgentStatusesStore.persist.rehydrate();
    expect(useAgentStatusesStore.getState()).toMatchObject({
      hasCompletedDiscovery: true,
      windowsLoaded: false,
    });
    const persisted = options.partialize!(useAgentStatusesStore.getState());
    expect(persisted).toHaveProperty("hasCompletedDiscovery", true);
  });

  it("shows fullscreen startup discovery for a new profile and remembers an empty completed scan", async () => {
    localStorage.removeItem("poracode-agent-statuses-v1");
    await useAgentStatusesStore.persist.rehydrate();
    useAgentStatusesStore.getState().beginStartupDiscovery();
    expect(useAgentStatusesStore.getState().inFirstLaunchDiscovery).toBe(true);
    useAgentStatusesStore.getState().setAgentStatuses([]);
    expect(useAgentStatusesStore.getState().hasCompletedDiscovery).toBe(true);
    useAgentStatusesStore.getState().resetDiscoveredAgents();
    await useAgentStatusesStore.persist.rehydrate();
    useAgentStatusesStore.getState().beginStartupDiscovery();
    expect(useAgentStatusesStore.getState().inFirstLaunchDiscovery).toBe(false);
  });

  it("does not persist manual discovery refresh cancellation", () => {
    useAgentStatusesStore.setState({ discoveryAutoHideCancelled: true });
    const persisted = useAgentStatusesStore.persist.getOptions().partialize!(
      useAgentStatusesStore.getState(),
    );
    expect(persisted).not.toHaveProperty("discoveryAutoHideCancelled");
    expect(persisted).not.toHaveProperty("nativeRevision");
    expect(persisted).not.toHaveProperty("wslRevision");
  });

  it("does not persist slash-command catalogs", () => {
    const catalog = [{ id: "review", label: "Review", description: "Review the diff." }];
    const base = makeStatus().capabilities;
    const status = makeStatus({
      kind: "claude",
      label: "Claude Code",
      capabilities: { ...base, slashCommands: catalog },
      runtimeVariants: {
        gui: {
          presentationMode: "gui",
          installed: true,
          authState: "authenticated",
          authUsesProviderLogin: false,
          capabilities: { ...base, slashCommands: catalog },
        },
      },
    });
    useAgentStatusesStore.getState().setAgentStatuses([status]);
    // The live store keeps the catalogs for the composer.
    expect(useAgentStatusesStore.getState().agentStatuses[0]).toBe(status);
    const persisted = useAgentStatusesStore.persist.getOptions().partialize!(
      useAgentStatusesStore.getState(),
    ) as ReturnType<typeof useAgentStatusesStore.getState>;
    expect(persisted.agentStatuses[0]?.capabilities.slashCommands).toBeUndefined();
    expect(persisted.agentStatuses[0]?.capabilities.models).toEqual(base.models);
    expect(
      persisted.agentStatuses[0]?.runtimeVariants?.gui?.capabilities.slashCommands,
    ).toBeUndefined();
    const stored = localStorage.getItem("poracode-agent-statuses-v1")!;
    expect(stored).not.toContain("slashCommands");
    expect(JSON.parse(stored).state.agentStatuses[0].kind).toBe("claude");
  });

  it("keeps persisting when a stored status carries no capabilities", () => {
    const bare = {
      kind: "claude",
      label: "Claude Code",
      installed: true,
      authState: "authenticated",
    } as unknown as AgentStatus;
    expect(() => useAgentStatusesStore.getState().setAgentStatuses([bare])).not.toThrow();
    const persisted = useAgentStatusesStore.persist.getOptions().partialize!(
      useAgentStatusesStore.getState(),
    ) as ReturnType<typeof useAgentStatusesStore.getState>;
    expect(persisted.agentStatuses).toEqual([bare]);
    expect(localStorage.getItem("poracode-agent-statuses-v1")).toContain("Claude Code");
  });

  it("loads a pre-upgrade snapshot with catalogs and rewrites it without them", async () => {
    // A previous writer can still have persisted its full slash command catalog.
    const catalog = [{ id: "review", label: "Review", description: "x".repeat(2000) }];
    const legacy = makeStatus({
      kind: "claude",
      label: "Claude Code",
      capabilities: { ...makeStatus().capabilities, slashCommands: catalog },
    });
    const legacySnapshot = JSON.stringify({
      version: 83,
      state: {
        agentStatuses: [legacy],
        wslAgentStatuses: [],
        windowsLoaded: true,
        wslLoaded: true,
        hasCompletedDiscovery: true,
      },
    });
    localStorage.setItem("poracode-agent-statuses-v1", legacySnapshot);
    await useAgentStatusesStore.persist.rehydrate();
    expect(useAgentStatusesStore.getState()).toMatchObject({
      agentStatuses: [legacy],
      windowsLoaded: false,
      wslLoaded: false,
      hasCompletedDiscovery: true,
    });
    useAgentStatusesStore.getState().setAgentStatuses([legacy]);
    const stored = localStorage.getItem("poracode-agent-statuses-v1")!;
    expect(stored.length).toBeLessThan(legacySnapshot.length);
    expect(stored).not.toContain("slashCommands");
    expect(JSON.parse(stored).version).toBe(84);
    expect(JSON.parse(stored).state.agentStatuses[0].label).toBe("Claude Code");
  });

  it("keeps working when localStorage rejects the status write", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    });
    try {
      const status = makeStatus({ kind: "claude", label: "Claude Code" });
      expect(() => useAgentStatusesStore.getState().setAgentStatuses([status])).not.toThrow();
      expect(useAgentStatusesStore.getState().agentStatuses).toEqual([status]);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      setItem.mockRestore();
      warn.mockRestore();
    }
  });

  it("stays the same size across a long session of catalog-bearing updates", () => {
    const catalog = [{ id: "review", label: "Review", description: "x".repeat(2000) }];
    const base = makeStatus().capabilities;
    const a = makeStatus({
      kind: "claude",
      label: "Claude Code",
      capabilities: { ...base, slashCommands: catalog },
    });
    const b = makeStatus({
      kind: "codex",
      label: "Codex",
      capabilities: { ...base, slashCommands: catalog },
    });
    useAgentStatusesStore.getState().setAgentStatuses([a, b]);
    const stored = () => localStorage.getItem("poracode-agent-statuses-v1") ?? "";
    const firstSize = stored().length;
    for (let index = 0; index < 1000; index += 1) {
      useAgentStatusesStore.getState().setAgentStatuses(index % 2 === 0 ? [b] : [a, b]);
      expect(stored().length).toBeLessThanOrEqual(firstSize);
    }
    expect(stored().length).toBe(firstSize);
    expect(firstSize).toBeLessThan(2000);
    expect(stored()).not.toContain("slashCommands");
  });

  it("migrates v65 persisted statuses with 1M as the Claude default window", async () => {
    const staleClaude = makeStatus({
      kind: "claude",
      label: "Claude Code",
      capabilities: {
        ...makeStatus().capabilities,
        modelContextSizes: { "claude-opus-5": ["1m", "400k"] },
      },
    });
    localStorage.setItem(
      "poracode-agent-statuses-v1",
      JSON.stringify({
        version: 65,
        state: {
          agentStatuses: [staleClaude],
          wslAgentStatuses: [],
          windowsLoaded: true,
          wslLoaded: true,
        },
      }),
    );

    await useAgentStatusesStore.persist.rehydrate();

    expect(useAgentStatusesStore.persist.getOptions().version).toBe(84);
    expect(useAgentStatusesStore.getState()).toMatchObject({
      agentStatuses: [],
      wslAgentStatuses: [],
      windowsLoaded: false,
      wslLoaded: false,
    });
  });

  it("migrates v66 Claude statuses that list ultracode as an effort tier", async () => {
    const staleClaude = makeStatus({
      kind: "claude",
      label: "Claude Code",
      capabilities: {
        ...makeStatus().capabilities,
        efforts: ["high", "xHigh", "ultracode"],
        modelEfforts: { "claude-opus-5": ["high", "xHigh", "ultracode"] },
      },
    });
    const other = makeStatus({ kind: "opencode", label: "OpenCode" });
    localStorage.setItem(
      "poracode-agent-statuses-v1",
      JSON.stringify({
        version: 66,
        state: {
          agentStatuses: [staleClaude, other],
          wslAgentStatuses: [],
          windowsLoaded: true,
          wslLoaded: true,
        },
      }),
    );

    await useAgentStatusesStore.persist.rehydrate();

    expect(useAgentStatusesStore.persist.getOptions().version).toBe(84);
    expect(useAgentStatusesStore.getState().agentStatuses.map((status) => status.kind)).toEqual([
      "opencode",
    ]);
  });

  it.each(["gemini", "gemini:work"])(
    "re-probes v76 %s observations across native and WSL while retaining other cached providers",
    async (kind) => {
      const stale = makeStatus({ kind, label: "Gemini", envKind: "windows" });
      const unaffected = makeStatus();
      const staleWsl = makeStatus({ kind, label: "Gemini", envKind: "wsl", envDistro: "Ubuntu" });
      const unaffectedWsl = makeStatus({ envKind: "wsl", envDistro: "Ubuntu" });
      localStorage.setItem(
        "poracode-agent-statuses-v1",
        JSON.stringify({
          version: 76,
          state: {
            agentStatuses: [stale, unaffected],
            wslAgentStatuses: [staleWsl, unaffectedWsl],
            windowsLoaded: true,
            wslLoaded: true,
          },
        }),
      );

      await useAgentStatusesStore.persist.rehydrate();

      expect(useAgentStatusesStore.getState()).toMatchObject({
        agentStatuses: [unaffected],
        wslAgentStatuses: [unaffectedWsl],
        windowsLoaded: false,
        wslLoaded: false,
      });
    },
  );

  it("migrates v64 persisted statuses without Devin goal title commands", async () => {
    const staleDevin = makeStatus({ kind: "devin", label: "Devin" });
    localStorage.setItem(
      "poracode-agent-statuses-v1",
      JSON.stringify({
        version: 64,
        state: {
          agentStatuses: [staleDevin],
          wslAgentStatuses: [],
          windowsLoaded: true,
          wslLoaded: true,
        },
      }),
    );

    await useAgentStatusesStore.persist.rehydrate();

    expect(useAgentStatusesStore.persist.getOptions().version).toBe(84);
    expect(useAgentStatusesStore.getState()).toMatchObject({
      agentStatuses: [],
      wslAgentStatuses: [],
      windowsLoaded: false,
      wslLoaded: false,
    });
  });

  it("migrates v70 persisted Devin statuses before the catalog-backed Fusion relation", async () => {
    const staleDevin = makeStatus({ kind: "devin", label: "Devin" });
    localStorage.setItem(
      "poracode-agent-statuses-v1",
      JSON.stringify({
        version: 70,
        state: {
          agentStatuses: [staleDevin],
          wslAgentStatuses: [],
          windowsLoaded: true,
          wslLoaded: true,
        },
      }),
    );

    await useAgentStatusesStore.persist.rehydrate();

    expect(useAgentStatusesStore.getState()).toMatchObject({
      agentStatuses: [],
      wslAgentStatuses: [],
      windowsLoaded: false,
      wslLoaded: false,
    });
  });

  it.each([36, 37, 43])(
    "invalidates v%i catalogs that omitted confirmed empty effort ladders",
    async (version) => {
      const options = useAgentStatusesStore.persist.getOptions();
      const stale = makeStatus({
        capabilities: {
          ...makeStatus().capabilities,
          models: [{ id: "plain", label: "Plain" }],
          efforts: ["high"],
          modelEfforts: {},
        },
      });
      const migrated = await options.migrate!(
        { agentStatuses: [stale], wslAgentStatuses: [], windowsLoaded: true, wslLoaded: true },
        version,
      );

      expect(options.version).toBe(84);
      expect(migrated).toMatchObject({
        agentStatuses: [],
        wslAgentStatuses: [],
        windowsLoaded: false,
        wslLoaded: false,
      });
    },
  );

  it.each([
    30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53,
    54, 55, 56, 57, 58, 59,
  ])("invalidates stored v%i provider inventories during rehydration", async (version) => {
    const staleStatus = makeStatus({ kind: "example", label: "Example", installed: false });
    localStorage.setItem(
      "poracode-agent-statuses-v1",
      JSON.stringify({
        version,
        state: {
          agentStatuses: [staleStatus],
          wslAgentStatuses: [staleStatus],
          windowsLoaded: true,
          wslLoaded: true,
        },
      }),
    );

    await useAgentStatusesStore.persist.rehydrate();

    expect(useAgentStatusesStore.getState()).toMatchObject({
      agentStatuses: [],
      wslAgentStatuses: [],
      windowsLoaded: false,
      wslLoaded: false,
    });
  });

  it("invalidates v30 snapshots carrying a Cursor SDK install derived from PATH", async () => {
    // Mirrors supervisor STATUS_CACHE_VERSION 34: a v30 SDK variant could report
    // `installed: false` for a package that was intact on disk but unresolvable
    // from the probing process. Re-probing lets the resolved root be recorded.
    const options = useAgentStatusesStore.persist.getOptions();
    const { capabilities } = makeStatus();
    const staleCursor = makeStatus({
      kind: "cursor",
      label: "Cursor",
      installed: true,
      runtimeVariants: {
        acp: {
          presentationMode: "gui",
          installed: true,
          authState: "authenticated",
          authUsesProviderLogin: true,
          capabilities,
        },
        sdk: {
          presentationMode: "gui",
          installed: false,
          authState: "unknown",
          authUsesProviderLogin: false,
          capabilities,
        },
      },
    });
    const migrated = await options.migrate!(
      {
        agentStatuses: [staleCursor],
        wslAgentStatuses: [staleCursor],
        windowsLoaded: true,
        wslLoaded: true,
      },
      30,
    );
    expect(options.version).toBe(84);
    expect(migrated).toMatchObject({
      agentStatuses: [],
      wslAgentStatuses: [],
      windowsLoaded: false,
      wslLoaded: false,
    });
  });

  it("invalidates v29 snapshots so merged catalog and MCP capabilities are re-probed", async () => {
    const options = useAgentStatusesStore.persist.getOptions();
    const stale = makeStatus({ kind: "example", label: "Example" });
    const migrated = await options.migrate!(
      {
        agentStatuses: [stale],
        wslAgentStatuses: [stale],
        windowsLoaded: true,
        wslLoaded: true,
      },
      29,
    );
    expect(options.version).toBe(84);
    expect(migrated).toMatchObject({
      agentStatuses: [],
      wslAgentStatuses: [],
      windowsLoaded: false,
      wslLoaded: false,
    });
  });
  it("invalidates v30 snapshots so skill invocations are re-probed", async () => {
    const options = useAgentStatusesStore.persist.getOptions();
    // Persisted while skills were sent as a "Use the review skill." sentence.
    const stale = makeStatus({ kind: "example", label: "Example" });
    stale.capabilities.slashCommands = [
      {
        id: "review",
        label: "review",
        section: "skills",
        skillName: "review",
        skillInvocation: "Use the review skill.",
        skillProvider: "Example",
        skillScope: "global",
      },
    ];
    const migrated = await options.migrate!(
      {
        agentStatuses: [stale],
        wslAgentStatuses: [stale],
        windowsLoaded: true,
        wslLoaded: true,
      },
      30,
    );
    expect(options.version).toBe(84);
    expect(migrated).toMatchObject({
      agentStatuses: [],
      wslAgentStatuses: [],
      windowsLoaded: false,
      wslLoaded: false,
    });
  });
  it("invalidates v21 terminal auth environments in both persisted environments", async () => {
    const options = useAgentStatusesStore.persist.getOptions();
    const staleStatus = makeStatus({
      kind: "acp-generic:example",
      authMethods: [
        { type: "terminal", id: "login", name: "Login", env: { DISABLE_AUTO_UPDATE: "1" } },
      ],
    });
    const migrated = await options.migrate!(
      {
        agentStatuses: [staleStatus],
        wslAgentStatuses: [{ ...staleStatus, envKind: "wsl", envDistro: "Ubuntu" }],
        windowsLoaded: true,
        wslLoaded: true,
      },
      21,
    );
    expect(options.version).toBe(84);
    expect(migrated).toMatchObject({
      agentStatuses: [],
      wslAgentStatuses: [],
      windowsLoaded: false,
      wslLoaded: false,
    });
  });

  it("invalidates v19 native terminal-only Muse statuses", async () => {
    const options = useAgentStatusesStore.persist.getOptions();
    const migrated = await options.migrate!(
      {
        agentStatuses: [
          makeStatus({
            kind: "muse",
            label: "Muse Code",
            installed: false,
            envKind: "windows",
            capabilities: {
              ...makeStatus().capabilities,
              presentationModes: ["terminal"],
            },
          }),
        ],
        wslAgentStatuses: [
          makeStatus({
            kind: "muse",
            label: "Muse Code",
            installed: true,
            envKind: "wsl",
            envDistro: "Ubuntu",
            capabilities: {
              ...makeStatus().capabilities,
              presentationModes: ["terminal"],
            },
          }),
        ],
        windowsLoaded: true,
        wslLoaded: true,
      },
      19,
    );

    expect(options.version).toBe(84);
    expect(migrated).toMatchObject({
      agentStatuses: [],
      wslAgentStatuses: [],
      windowsLoaded: false,
      wslLoaded: false,
    });
  });

  it("invalidates v32 Muse statuses cached under WSL-routed Windows detection", async () => {
    // Mirrors supervisor STATUS_CACHE_VERSION 36: a v32 Windows status could
    // report `installed: false` for a natively installed Muse because
    // detection routed through WSL. Re-probing lets the host install surface.
    const options = useAgentStatusesStore.persist.getOptions();
    const migrated = await options.migrate!(
      {
        agentStatuses: [
          makeStatus({
            kind: "muse",
            label: "Muse Code",
            installed: false,
            authState: "missing",
            envKind: "windows",
          }),
        ],
        wslAgentStatuses: [
          makeStatus({
            kind: "muse",
            label: "Muse Code",
            installed: true,
            envKind: "wsl",
            envDistro: "Ubuntu",
          }),
        ],
        windowsLoaded: true,
        wslLoaded: true,
      },
      32,
    );

    expect(options.version).toBe(84);
    expect(migrated).toMatchObject({
      agentStatuses: [],
      wslAgentStatuses: [],
      windowsLoaded: false,
      wslLoaded: false,
    });
  });

  it("invalidates v34 statuses before derived model capability refresh", async () => {
    const options = useAgentStatusesStore.persist.getOptions();
    const migrated = await options.migrate!(
      {
        agentStatuses: [makeStatus({ kind: "example" })],
        wslAgentStatuses: [],
        windowsLoaded: true,
        wslLoaded: true,
      },
      34,
    );
    expect(options.version).toBe(84);
    expect(migrated).toMatchObject({
      agentStatuses: [],
      wslAgentStatuses: [],
      windowsLoaded: false,
      wslLoaded: false,
    });
  });

  it("invalidates v39 statuses holding the raw flat composite inventory and legacy composite Fast declaration", async () => {
    // Mirrors supervisor STATUS_CACHE_VERSION 44: family-relation projection
    // derives from fresh capability data, so a v39 store snapshot carrying the
    // flat composite rows and the legacy composite Fast declaration must not
    // hydrate as current.
    const options = useAgentStatusesStore.persist.getOptions();
    expect(options.version).toBe(84);
    const stale = makeStatus({
      kind: "example",
      label: "Example",
      capabilities: {
        ...makeStatus().capabilities,
        models: [
          { id: "regular-a", label: "Regular A" },
          { id: "pair-a-medium-fast-b-high", label: "Pair A Medium + B High" },
          { id: "pair-a-high-b-high", label: "Pair A High + B High" },
          { id: "pair-a-medium-fast-b-low", label: "Pair A Medium + B Low" },
        ],
        fastModels: ["pair-a-medium-fast-b-high", "pair-a-medium-fast-b-low"],
      },
    });
    const persisted = {
      agentStatuses: [stale],
      wslAgentStatuses: [stale],
      windowsLoaded: true,
      wslLoaded: true,
      // Any non-status persisted key must survive invalidation untouched —
      // the migrate only discards the derived status inventory.
      unrelatedPersistedField: { savedAt: "2026-10-08" },
    };
    const migrated = await options.migrate!(persisted, 39);
    expect(migrated).toEqual({
      ...persisted,
      hasCompletedDiscovery: true,
      agentStatuses: [],
      wslAgentStatuses: [],
      windowsLoaded: false,
      wslLoaded: false,
    });
  });

  it.each([40, 41])(
    "invalidates v%s fallback inventories without dropping unrelated persisted state",
    async (version) => {
      const options = useAgentStatusesStore.persist.getOptions();
      const relation = {
        model: "pair-one",
        label: "Pair",
        selectors: [
          {
            id: "mate",
            labelKey: "modelSelection.sidekick" as const,
            options: [{ id: "one", label: "One" }],
          },
        ],
        bindings: { effort: "model" as const, fast: "model" as const },
        members: [
          { model: "pair-one", selections: { mate: "one" }, effort: "medium", fast: false },
        ],
      };
      const stale = makeStatus({
        capabilities: {
          ...makeStatus().capabilities,
          modelFamilies: [relation],
          presentationCapabilities: {
            gui: { models: [{ id: "pair-one", label: "Pair One" }], modelFamilies: [relation] },
          },
        },
      });
      const persisted = {
        agentStatuses: [stale],
        wslAgentStatuses: [stale],
        windowsLoaded: true,
        wslLoaded: true,
        unrelatedPersistedField: { savedChoice: "pair-one" },
      };
      expect(await options.migrate!(persisted, version)).toEqual({
        ...persisted,
        hasCompletedDiscovery: true,
        agentStatuses: [],
        wslAgentStatuses: [],
        windowsLoaded: false,
        wslLoaded: false,
      });
    },
  );

  it("invalidates v33 Cursor ACP statuses cached before parameterized picker", async () => {
    // Mirrors supervisor STATUS_CACHE_VERSION 37: a v33 snapshot could still
    // advertise one bracketed default variant per model and must be re-probed.
    const options = useAgentStatusesStore.persist.getOptions();
    const migrated = await options.migrate!(
      {
        agentStatuses: [
          makeStatus({
            kind: "cursor",
            label: "Cursor",
            capabilities: {
              ...makeStatus().capabilities,
              models: [{ id: "gpt-5.5[context=272k,reasoning=medium]", label: "GPT-5.5" }],
            },
          }),
        ],
        wslAgentStatuses: [],
        windowsLoaded: true,
        wslLoaded: true,
      },
      33,
    );

    expect(options.version).toBe(84);
    expect(migrated).toMatchObject({
      agentStatuses: [],
      wslAgentStatuses: [],
      windowsLoaded: false,
      wslLoaded: false,
    });
  });

  it("invalidates v17 terminal-only Antigravity statuses", async () => {
    const options = useAgentStatusesStore.persist.getOptions();
    const migrated = await options.migrate!(
      {
        agentStatuses: [
          makeStatus({
            kind: "antigravity",
            label: "Antigravity",
            capabilities: {
              ...makeStatus().capabilities,
              presentationModes: ["terminal"],
            },
          }),
        ],
        wslAgentStatuses: [],
        windowsLoaded: true,
        wslLoaded: true,
      },
      17,
    );

    expect(options.version).toBe(84);
    expect(migrated).toMatchObject({
      agentStatuses: [],
      wslAgentStatuses: [],
      windowsLoaded: false,
      wslLoaded: false,
    });
  });

  it("invalidates v15 statuses cached before Command Code's live-only model discovery", async () => {
    const options = useAgentStatusesStore.persist.getOptions();
    expect(options.version).toBe(84);
    const staleCommandCode = makeStatus({
      kind: "commandcode",
      label: "Command Code",
      capabilities: {
        ...makeStatus().capabilities,
        models: [
          { id: "deepseek/deepseek-v4-pro", label: "DeepSeek V4 Pro" },
          { id: "deepseek/deepseek-v4-flash", label: "DeepSeek V4 Flash" },
        ],
        modelSubProvider: { "deepseek/deepseek-v4-pro": "deepseek" },
      },
    });
    const migrated = await options.migrate!(
      {
        agentStatuses: [staleCommandCode],
        wslAgentStatuses: [],
        windowsLoaded: true,
        wslLoaded: true,
      },
      15,
    );
    expect(migrated).toMatchObject({
      agentStatuses: [],
      wslAgentStatuses: [],
      windowsLoaded: false,
      wslLoaded: false,
    });
  });

  it("invalidates v10 statuses whose terminal auth methods lack baseSpawnEnv-derived env", async () => {
    const options = useAgentStatusesStore.persist.getOptions();
    expect(options.version).toBe(84);
    const staleLogin = makeStatus({
      kind: "antigravity",
      label: "Antigravity",
      authState: "missing",
      authMethods: [{ id: "antigravity-login", name: "Antigravity login", type: "terminal" }],
      capabilities: { ...makeStatus().capabilities },
    });
    const migrated = await options.migrate!(
      {
        agentStatuses: [staleLogin],
        wslAgentStatuses: [],
        windowsLoaded: true,
        wslLoaded: true,
      },
      10,
    );
    expect(migrated).toMatchObject({
      agentStatuses: [],
      wslAgentStatuses: [],
      windowsLoaded: false,
      wslLoaded: false,
    });
  });

  it("invalidates v14 statuses that grouped Cursor Grok under Other models", async () => {
    const options = useAgentStatusesStore.persist.getOptions();
    expect(options.version).toBe(84);
    const staleCursor = makeStatus({
      kind: "cursor",
      label: "Cursor",
      capabilities: {
        ...makeStatus().capabilities,
        models: [{ id: "grok-4.6", label: "Cursor Grok 4.6" }],
        subProviders: [
          { id: "cursor", label: "Cursor Models" },
          { id: "other", label: "Other models" },
        ],
        modelSubProvider: { "grok-4.6": "other" },
      },
    });
    const migrated = await options.migrate!(
      {
        agentStatuses: [staleCursor],
        wslAgentStatuses: [],
        windowsLoaded: true,
        wslLoaded: true,
      },
      14,
    );
    expect(migrated).toMatchObject({
      agentStatuses: [],
      wslAgentStatuses: [],
      windowsLoaded: false,
      wslLoaded: false,
    });
  });

  it("invalidates v8 statuses cached before successful ACP sessions established auth", async () => {
    const options = useAgentStatusesStore.persist.getOptions();
    expect(options.version).toBe(84);
    const staleAcp = makeStatus({
      kind: "acp-generic:example",
      label: "Example ACP",
      authState: "missing",
      authMethods: [{ id: "login", name: "Login" }],
      capabilities: { ...makeStatus().capabilities },
    });
    const migrated = await options.migrate!(
      {
        agentStatuses: [staleAcp],
        wslAgentStatuses: [],
        windowsLoaded: true,
        wslLoaded: true,
      },
      8,
    );
    expect(migrated).toMatchObject({
      agentStatuses: [],
      wslAgentStatuses: [],
      windowsLoaded: false,
      wslLoaded: false,
    });
  });

  it("invalidates v6 statuses produced without the Grok login-shell environment", async () => {
    const options = useAgentStatusesStore.persist.getOptions();
    expect(options.version).toBe(84);
    expect(options.migrate).toBeTypeOf("function");

    const grok = makeStatus({
      kind: "grok",
      label: "Grok Build",
      capabilities: { ...makeStatus().capabilities, models: [] },
    });
    const migrated = await options.migrate!(
      {
        agentStatuses: [grok],
        wslAgentStatuses: [],
        windowsLoaded: true,
        wslLoaded: true,
      },
      6,
    );

    expect(migrated).toMatchObject({
      agentStatuses: [],
      wslAgentStatuses: [],
      windowsLoaded: false,
      wslLoaded: false,
    });
  });
});

it("invalidates v20 ACP labels in both persisted environments", async () => {
  const options = useAgentStatusesStore.persist.getOptions();
  const staleStatus = makeStatus({
    kind: "acp-generic:example",
    capabilities: {
      ...makeStatus().capabilities,
      models: [{ id: "gemini-2.5-pro", label: "2.5 Pro" }],
    },
  });
  const migrated = await options.migrate!(
    {
      agentStatuses: [staleStatus],
      wslAgentStatuses: [{ ...staleStatus, envKind: "wsl", wslDistro: "Ubuntu" }],
      windowsLoaded: true,
      wslLoaded: true,
    },
    20,
  );
  expect(options.version).toBe(84);
  expect(migrated).toMatchObject({
    agentStatuses: [],
    wslAgentStatuses: [],
    windowsLoaded: false,
    wslLoaded: false,
  });
});

describe("setAgentStatuses", () => {
  it.each(["contextSizeChangeReloadsSession", "contextSizeReloadStopsSubagents"] as const)(
    "refreshes an added %s consequence even when the provider and context catalog stay the same",
    (field) => {
      const cached = makeStatus();
      useAgentStatusesStore.setState({ agentStatuses: [cached] });
      const fresh = {
        ...cached,
        capabilities: { ...cached.capabilities, [field]: true },
      };
      useAgentStatusesStore.getState().setAgentStatuses([fresh]);
      expect(useAgentStatusesStore.getState().agentStatuses[0]?.capabilities[field]).toBe(true);
    },
  );

  it("preserves the existing array reference when statuses are identity-equal", () => {
    const initial = [makeStatus({ kind: "claude", label: "Claude" })];
    useAgentStatusesStore.setState({ agentStatuses: initial, windowsLoaded: true });
    useAgentStatusesStore
      .getState()
      .setAgentStatuses([makeStatus({ kind: "claude", label: "Claude" })]);
    expect(useAgentStatusesStore.getState().agentStatuses).toBe(initial);
  });

  it("replaces the array when capabilities change (e.g. new slash commands)", () => {
    const cached = makeStatus();
    const fresh = makeStatus({
      capabilities: {
        ...cached.capabilities,
        slashCommands: [{ id: "status", label: "status", description: "Show config" }],
      },
    });
    useAgentStatusesStore.getState().hydrateFromCache({ windows: [cached], wsl: [] });
    useAgentStatusesStore.getState().setAgentStatuses([fresh]);
    expect(useAgentStatusesStore.getState().agentStatuses[0]?.capabilities.slashCommands).toEqual(
      fresh.capabilities.slashCommands,
    );
  });

  it("replaces the array when ACP thinking capabilities change", () => {
    const cached = makeStatus();
    const fresh = makeStatus({
      capabilities: {
        ...cached.capabilities,
        modelEfforts: { "gpt-5.5": [] },
        modelDefaultEfforts: { "gpt-5.5": "default" },
        thinkingModels: ["gpt-5.5"],
      },
    });
    useAgentStatusesStore.getState().hydrateFromCache({ windows: [cached], wsl: [] });
    useAgentStatusesStore.getState().setAgentStatuses([fresh]);

    expect(useAgentStatusesStore.getState().agentStatuses[0]?.capabilities).toMatchObject({
      modelEfforts: { "gpt-5.5": [] },
      modelDefaultEfforts: { "gpt-5.5": "default" },
      thinkingModels: ["gpt-5.5"],
    });
  });

  it("replaces the array when only workflow-mode capabilities change", () => {
    const cached = makeStatus({
      capabilities: { ...makeStatus().capabilities, workflowModels: ["gpt-5.5"] },
    });
    const fresh = makeStatus({
      capabilities: { ...cached.capabilities, workflowModels: [], workflowLabel: "Mode" },
    });
    useAgentStatusesStore.getState().hydrateFromCache({ windows: [cached], wsl: [] });
    useAgentStatusesStore.getState().setAgentStatuses([fresh]);

    expect(useAgentStatusesStore.getState().agentStatuses[0]?.capabilities).toMatchObject({
      workflowModels: [],
      workflowLabel: "Mode",
    });
  });

  it("replaces the array when only Codex context-window capabilities change", () => {
    const cached = makeStatus({
      kind: "codex",
      capabilities: {
        ...makeStatus().capabilities,
        contextSizes: [
          { id: "272k", label: "272k" },
          { id: "400k", label: "400k" },
          { id: "1m", label: "1M" },
        ],
        defaultContextSize: "400k",
      },
    });
    const fresh = makeStatus({
      kind: "codex",
      capabilities: {
        ...cached.capabilities,
        contextSizes: [
          { id: "400k", label: "400k" },
          { id: "512k", label: "512k" },
        ],
        defaultContextSize: "400k",
        modelContextSizes: { "gpt-5.6-sol": ["400k", "512k"] },
      },
    });
    useAgentStatusesStore.getState().hydrateFromCache({ windows: [cached], wsl: [] });
    useAgentStatusesStore.getState().setAgentStatuses([fresh]);
    expect(useAgentStatusesStore.getState().agentStatuses[0]?.capabilities.contextSizes).toEqual(
      fresh.capabilities.contextSizes,
    );
  });

  it("replaces the array when ACP session readiness changes", () => {
    const cached = makeStatus({ authState: "unknown" });
    const fresh = makeStatus({ authState: "unknown", acpSessionEstablished: true });
    useAgentStatusesStore.setState({ agentStatuses: [cached], windowsLoaded: true });

    useAgentStatusesStore.getState().setAgentStatuses([fresh]);

    expect(useAgentStatusesStore.getState().agentStatuses).toEqual([fresh]);
  });

  it("replaces the array when the displayed login command changes", () => {
    const cached = makeStatus({ loginCommand: "wrapped", loginCommandDisplay: "old login" });
    const fresh = makeStatus({ loginCommand: "wrapped", loginCommandDisplay: "new login" });
    useAgentStatusesStore.setState({ agentStatuses: [cached], windowsLoaded: true });

    useAgentStatusesStore.getState().setAgentStatuses([fresh]);

    expect(useAgentStatusesStore.getState().agentStatuses).toEqual([fresh]);
  });

  it("replaces the array when only a presentation capability catalog changes", () => {
    const cached = makeStatus({
      capabilities: {
        ...makeStatus().capabilities,
        presentationCapabilities: {
          gui: {
            models: [{ id: "old-gui-model", label: "Old GUI model" }],
          },
        },
      },
    });
    const fresh = makeStatus({
      capabilities: {
        ...cached.capabilities,
        presentationCapabilities: {
          gui: {
            models: [{ id: "new-gui-model", label: "New GUI model" }],
          },
        },
      },
    });

    useAgentStatusesStore.getState().hydrateFromCache({ windows: [cached], wsl: [] });
    useAgentStatusesStore.getState().setAgentStatuses([fresh]);

    expect(
      useAgentStatusesStore.getState().agentStatuses[0]?.capabilities.presentationCapabilities?.gui
        ?.models,
    ).toEqual([{ id: "new-gui-model", label: "New GUI model" }]);
  });

  it("replaces the array when only a pinned runtime variant changes", () => {
    const base = makeStatus();
    const cached = makeStatus({
      runtimeVariants: {
        sdk: {
          presentationMode: "gui",
          installed: true,
          authState: "authenticated",
          authUsesProviderLogin: false,
          capabilities: {
            ...base.capabilities,
            models: [{ id: "old-sdk-model", label: "Old SDK model" }],
          },
        },
      },
      sessionRuntimeRouting: { prefixes: { "sdk:": "sdk" } },
    });
    const fresh = makeStatus({
      ...cached,
      runtimeVariants: {
        sdk: {
          ...cached.runtimeVariants!.sdk!,
          capabilities: {
            ...cached.runtimeVariants!.sdk!.capabilities,
            models: [{ id: "new-sdk-model", label: "New SDK model" }],
          },
        },
      },
    });

    useAgentStatusesStore.getState().hydrateFromCache({ windows: [cached], wsl: [] });
    useAgentStatusesStore.getState().setAgentStatuses([fresh]);

    expect(
      useAgentStatusesStore.getState().agentStatuses[0]?.runtimeVariants?.sdk?.capabilities.models,
    ).toEqual([{ id: "new-sdk-model", label: "New SDK model" }]);
  });

  it("replaces the array when only session runtime routing changes", () => {
    const cached = makeStatus({
      sessionRuntimeRouting: { prefixes: { "sdk:": "sdk" }, fallbackRuntime: "acp" },
    });
    const fresh = makeStatus({
      ...cached,
      sessionRuntimeRouting: { prefixes: { "sdk:": "sdk", "acp:": "acp" } },
    });

    useAgentStatusesStore.getState().hydrateFromCache({ windows: [cached], wsl: [] });
    useAgentStatusesStore.getState().setAgentStatuses([fresh]);

    expect(useAgentStatusesStore.getState().agentStatuses[0]?.sessionRuntimeRouting).toEqual({
      prefixes: { "sdk:": "sdk", "acp:": "acp" },
    });
  });

  it.each(["supportsOneShot", "supportsReadOnlyOneShotWorkspace"] as const)(
    "replaces the array when only %s flips (post-upgrade flag backfill)",
    (capability) => {
      // A status persisted before the flag existed lacks supportsOneShot; the
      // freshly-detected one sets it. The store must adopt the fresh status so the
      // one-shot AI selectors stop hiding a one-shot-capable provider.
      const cached = makeStatus();
      expect(cached.capabilities[capability]).toBeUndefined();
      const fresh = makeStatus({
        capabilities: { ...cached.capabilities, [capability]: true },
      });
      useAgentStatusesStore.getState().hydrateFromCache({ windows: [cached], wsl: [] });
      useAgentStatusesStore.getState().setAgentStatuses([fresh]);
      expect(useAgentStatusesStore.getState().agentStatuses[0]?.capabilities[capability]).toBe(
        true,
      );
    },
  );

  it("flips windowsLoaded to true on first apply, completing the scan but keeping results open", () => {
    useAgentStatusesStore.setState({ inFirstLaunchDiscovery: true, discoveryScanning: true });
    useAgentStatusesStore.getState().setAgentStatuses([]);
    const state = useAgentStatusesStore.getState();
    expect(state.windowsLoaded).toBe(true);
    expect(state.discoveryScanning).toBe(false);
    expect(state.inFirstLaunchDiscovery).toBe(true);
    expect(state.discoveryScope).toBeUndefined();
  });
});

describe("setWslAgentStatuses", () => {
  it("routes statuses into wslAgentStatuses (not agentStatuses)", () => {
    useAgentStatusesStore
      .getState()
      .setWslAgentStatuses([makeStatus({ envKind: "wsl", envDistro: "Ubuntu" })]);
    const state = useAgentStatusesStore.getState();
    expect(state.wslAgentStatuses).toHaveLength(1);
    expect(state.agentStatuses).toHaveLength(0);
    expect(state.wslLoaded).toBe(true);
  });

  it("completes a WSL scan when WSL statuses arrive, keeping results open", () => {
    useAgentStatusesStore.setState({
      inFirstLaunchDiscovery: true,
      discoveryScanning: true,
      discoveryScope: { kind: "wsl", distro: "Ubuntu" },
      wslLoaded: false,
    });
    useAgentStatusesStore
      .getState()
      .setWslAgentStatuses([makeStatus({ envKind: "wsl", envDistro: "Ubuntu" })]);
    const state = useAgentStatusesStore.getState();
    expect(state.wslLoaded).toBe(true);
    expect(state.discoveryScanning).toBe(false);
    expect(state.inFirstLaunchDiscovery).toBe(true);
    expect(state.discoveryScope).toEqual({ kind: "wsl", distro: "Ubuntu" });
  });

  it("preserves reference when re-applying identical statuses", () => {
    const initial = [makeStatus({ envKind: "wsl", envDistro: "Ubuntu" })];
    useAgentStatusesStore.setState({ wslAgentStatuses: initial, wslLoaded: true });
    useAgentStatusesStore
      .getState()
      .setWslAgentStatuses([makeStatus({ envKind: "wsl", envDistro: "Ubuntu" })]);
    expect(useAgentStatusesStore.getState().wslAgentStatuses).toBe(initial);
  });
});

describe("hydrateFromCache", () => {
  it("populates both lists, marks both scopes loaded, and ends discovery", () => {
    useAgentStatusesStore.setState({ inFirstLaunchDiscovery: true, discoveryScanning: true });
    useAgentStatusesStore.getState().hydrateFromCache({
      windows: [makeStatus({ kind: "claude" })],
      wsl: [makeStatus({ kind: "gemini", envKind: "wsl", envDistro: "Ubuntu" })],
    });
    const state = useAgentStatusesStore.getState();
    expect(state.agentStatuses).toHaveLength(1);
    expect(state.wslAgentStatuses).toHaveLength(1);
    expect(state.windowsLoaded).toBe(true);
    expect(state.wslLoaded).toBe(true);
    expect(state.inFirstLaunchDiscovery).toBe(false);
    expect(state.discoveryScanning).toBe(false);
    expect(state.discoveryScope).toBeUndefined();
  });
});

describe("beginFirstLaunchDiscovery", () => {
  it("turns on discovery and clears discovered list when not yet loaded", () => {
    useAgentStatusesStore.setState({
      discoveredAgents: [makeStatus({ kind: "stale" as never })],
    });
    useAgentStatusesStore.getState().beginFirstLaunchDiscovery();
    const state = useAgentStatusesStore.getState();
    expect(state.inFirstLaunchDiscovery).toBe(true);
    expect(state.discoveryScanning).toBe(true);
    expect(state.discoveryScope).toEqual({ kind: "native" });
    expect(state.discoveredAgents).toEqual([]);
  });

  it("is a no-op once windowsLoaded=true", () => {
    useAgentStatusesStore.setState({ windowsLoaded: true });
    useAgentStatusesStore.getState().beginFirstLaunchDiscovery();
    expect(useAgentStatusesStore.getState().inFirstLaunchDiscovery).toBe(false);
    expect(useAgentStatusesStore.getState().discoveryScanning).toBe(false);
  });

  it("can start WSL discovery after native statuses loaded", () => {
    useAgentStatusesStore.setState({ windowsLoaded: true, wslLoaded: true });
    useAgentStatusesStore.getState().beginFirstLaunchDiscovery({ kind: "wsl", distro: "Ubuntu" });
    const state = useAgentStatusesStore.getState();
    expect(state.inFirstLaunchDiscovery).toBe(true);
    expect(state.discoveryScanning).toBe(true);
    expect(state.discoveryScope).toEqual({ kind: "wsl", distro: "Ubuntu" });
    expect(state.wslLoaded).toBe(false);
  });

  it("can start combined discovery after statuses are already loaded", () => {
    useAgentStatusesStore.setState({ windowsLoaded: true, wslLoaded: true });
    useAgentStatusesStore
      .getState()
      .beginFirstLaunchDiscovery({ kind: "all", wslDistros: ["Ubuntu"] });
    const state = useAgentStatusesStore.getState();
    expect(state.inFirstLaunchDiscovery).toBe(true);
    expect(state.discoveryScanning).toBe(true);
    expect(state.discoveryScope).toEqual({ kind: "all", wslDistros: ["Ubuntu"] });
  });
});

describe("pushDiscoveredAgent", () => {
  it("ignores streamed results after discovery has been cancelled", () => {
    useAgentStatusesStore.getState().beginFirstLaunchDiscovery();
    useAgentStatusesStore.getState().resetDiscoveredAgents();
    useAgentStatusesStore.getState().pushDiscoveredAgent(makeStatus());
    expect(useAgentStatusesStore.getState().discoveredAgents).toEqual([]);
  });

  it("appends a windows agent and dedupes by kind", () => {
    useAgentStatusesStore.getState().beginFirstLaunchDiscovery();
    useAgentStatusesStore.getState().pushDiscoveredAgent(makeStatus({ kind: "claude" }));
    useAgentStatusesStore.getState().pushDiscoveredAgent(makeStatus({ kind: "claude" }));
    expect(useAgentStatusesStore.getState().discoveredAgents).toHaveLength(1);
  });

  it("replaces an already-listed row in place when a fresher status streams in", () => {
    useAgentStatusesStore.getState().beginFirstLaunchDiscovery();
    useAgentStatusesStore.getState().pushDiscoveredAgent(makeStatus({ kind: "claude" }));
    useAgentStatusesStore.getState().pushDiscoveredAgent(makeStatus({ kind: "gemini" }));
    const fresher = makeStatus({ kind: "claude", authState: "missing" });
    useAgentStatusesStore.getState().pushDiscoveredAgent(fresher);
    const discovered = useAgentStatusesStore.getState().discoveredAgents;
    expect(discovered.map((status) => status.kind)).toEqual(["claude", "gemini"]);
    expect(discovered[0]).toBe(fresher);
  });

  it("ignores WSL agents during native discovery", () => {
    useAgentStatusesStore.getState().beginFirstLaunchDiscovery();
    useAgentStatusesStore
      .getState()
      .pushDiscoveredAgent(makeStatus({ kind: "gemini", envKind: "wsl", envDistro: "Ubuntu" }));
    expect(useAgentStatusesStore.getState().discoveredAgents).toEqual([]);
  });

  it("appends matching WSL agents during WSL discovery", () => {
    useAgentStatusesStore.getState().beginFirstLaunchDiscovery({ kind: "wsl", distro: "Ubuntu" });
    useAgentStatusesStore
      .getState()
      .pushDiscoveredAgent(makeStatus({ kind: "gemini", envKind: "wsl", envDistro: "Ubuntu" }));
    useAgentStatusesStore
      .getState()
      .pushDiscoveredAgent(makeStatus({ kind: "claude", envKind: "wsl", envDistro: "Debian" }));
    expect(useAgentStatusesStore.getState().discoveredAgents.map((status) => status.kind)).toEqual([
      "gemini",
    ]);
  });

  it("appends native and matching WSL agents during combined discovery", () => {
    useAgentStatusesStore
      .getState()
      .beginFirstLaunchDiscovery({ kind: "all", wslDistros: ["Ubuntu"] });
    useAgentStatusesStore.getState().pushDiscoveredAgent(makeStatus({ kind: "codex" }));
    useAgentStatusesStore
      .getState()
      .pushDiscoveredAgent(makeStatus({ kind: "codex", envKind: "wsl", envDistro: "Ubuntu" }));
    useAgentStatusesStore
      .getState()
      .pushDiscoveredAgent(makeStatus({ kind: "gemini", envKind: "wsl", envDistro: "Debian" }));
    expect(
      useAgentStatusesStore.getState().discoveredAgents.map((status) => status.envKind),
    ).toEqual([undefined, "wsl"]);
  });
});

describe("resetDiscoveredAgents", () => {
  it("clears the discovered list and ends first-launch discovery", () => {
    useAgentStatusesStore.setState({
      discoveredAgents: [makeStatus({ kind: "claude" })],
      inFirstLaunchDiscovery: true,
    });
    useAgentStatusesStore.getState().resetDiscoveredAgents();
    const state = useAgentStatusesStore.getState();
    expect(state.discoveredAgents).toEqual([]);
    expect(state.inFirstLaunchDiscovery).toBe(false);
    expect(state.discoveryScanning).toBe(false);
    expect(state.discoveryScope).toBeUndefined();
  });

  it("is a no-op when there is nothing to clear", () => {
    const before = useAgentStatusesStore.getState();
    useAgentStatusesStore.getState().resetDiscoveredAgents();
    expect(useAgentStatusesStore.getState()).toBe(before);
  });
});

describe("mergeAgentStatus", () => {
  it("appends a new posix entry", () => {
    useAgentStatusesStore
      .getState()
      .mergeAgentStatus(makeStatus({ kind: "claude", envKind: "posix" }));
    expect(useAgentStatusesStore.getState().agentStatuses).toHaveLength(1);
    expect(useAgentStatusesStore.getState().windowsLoaded).toBe(true);
  });

  it("updates the matching posix entry in place by (kind, envKind, envDistro)", () => {
    const initial = makeStatus({ kind: "claude", authState: "missing" });
    useAgentStatusesStore.setState({ agentStatuses: [initial], windowsLoaded: true });
    const updated = makeStatus({ kind: "claude", authState: "authenticated" });
    useAgentStatusesStore.getState().mergeAgentStatus(updated);
    const state = useAgentStatusesStore.getState();
    expect(state.agentStatuses).toHaveLength(1);
    expect(state.agentStatuses[0]?.authState).toBe("authenticated");
  });

  it("routes WSL statuses into wslAgentStatuses and keeps posix list untouched", () => {
    const wsl = makeStatus({ kind: "gemini", envKind: "wsl", envDistro: "Ubuntu" });
    useAgentStatusesStore.getState().mergeAgentStatus(wsl);
    const state = useAgentStatusesStore.getState();
    expect(state.wslAgentStatuses).toHaveLength(1);
    expect(state.agentStatuses).toHaveLength(0);
    expect(state.wslLoaded).toBe(true);
  });

  it("treats different envDistro values as distinct entries", () => {
    useAgentStatusesStore
      .getState()
      .mergeAgentStatus(makeStatus({ kind: "gemini", envKind: "wsl", envDistro: "Ubuntu" }));
    useAgentStatusesStore
      .getState()
      .mergeAgentStatus(makeStatus({ kind: "gemini", envKind: "wsl", envDistro: "Debian" }));
    expect(useAgentStatusesStore.getState().wslAgentStatuses).toHaveLength(2);
  });

  it("updates a listed discovery row without appending unlisted ones", () => {
    const listed = makeStatus({ kind: "claude", authState: "missing" });
    useAgentStatusesStore.setState({ discoveredAgents: [listed] });
    useAgentStatusesStore
      .getState()
      .mergeAgentStatus(makeStatus({ kind: "claude", authState: "authenticated" }));
    useAgentStatusesStore.getState().mergeAgentStatus(makeStatus({ kind: "gemini" }));
    const discovered = useAgentStatusesStore.getState().discoveredAgents;
    expect(discovered).toHaveLength(1);
    expect(discovered[0]?.authState).toBe("authenticated");
  });
});

describe("removeAgentStatus", () => {
  it("removes matching statuses from native, WSL, and discovery lists", () => {
    const profile = makeStatus({ kind: "claude:glm" });
    const wslProfile = makeStatus({ kind: "claude:glm", envKind: "wsl", envDistro: "Ubuntu" });
    const codex = makeStatus({ kind: "codex" });
    useAgentStatusesStore.setState({
      agentStatuses: [profile, codex],
      wslAgentStatuses: [wslProfile],
      discoveredAgents: [profile],
    });

    useAgentStatusesStore.getState().removeAgentStatus("claude:glm");

    const state = useAgentStatusesStore.getState();
    expect(state.agentStatuses.map((status) => status.kind)).toEqual(["codex"]);
    expect(state.wslAgentStatuses).toEqual([]);
    expect(state.discoveredAgents).toEqual([]);
  });
});

describe("isDetectingAgentsForLocation", () => {
  it("returns true for a windows location when windowsLoaded is false", () => {
    const loc: ProjectLocation = { kind: "windows", path: "C:\\tmp" };
    expect(isDetectingAgentsForLocation({ windowsLoaded: false, wslLoaded: true }, loc)).toBe(true);
  });

  it("returns false for a windows location once windowsLoaded flips true", () => {
    const loc: ProjectLocation = { kind: "windows", path: "C:\\tmp" };
    expect(isDetectingAgentsForLocation({ windowsLoaded: true, wslLoaded: false }, loc)).toBe(
      false,
    );
  });

  it("uses wslLoaded for a WSL location", () => {
    const loc: ProjectLocation = {
      kind: "wsl",
      distro: "Ubuntu",
      linuxPath: "/home/u/p",
      uncPath: "\\\\wsl.localhost\\Ubuntu\\home\\u\\p",
    };
    expect(isDetectingAgentsForLocation({ windowsLoaded: true, wslLoaded: false }, loc)).toBe(true);
    expect(isDetectingAgentsForLocation({ windowsLoaded: false, wslLoaded: true }, loc)).toBe(
      false,
    );
  });
});

describe("isDiscoveryActiveForLocation", () => {
  it("matches native discovery to native projects", () => {
    const loc: ProjectLocation = { kind: "windows", path: "C:\\tmp" };
    expect(
      isDiscoveryActiveForLocation(
        { inFirstLaunchDiscovery: true, discoveryScope: { kind: "native" } },
        loc,
      ),
    ).toBe(true);
  });

  it("matches WSL discovery only to the same distro", () => {
    const loc: ProjectLocation = {
      kind: "wsl",
      distro: "Ubuntu",
      linuxPath: "/home/u/p",
      uncPath: "\\\\wsl.localhost\\Ubuntu\\home\\u\\p",
    };
    expect(
      isDiscoveryActiveForLocation(
        { inFirstLaunchDiscovery: true, discoveryScope: { kind: "wsl", distro: "Ubuntu" } },
        loc,
      ),
    ).toBe(true);
    expect(
      isDiscoveryActiveForLocation(
        { inFirstLaunchDiscovery: true, discoveryScope: { kind: "wsl", distro: "Debian" } },
        loc,
      ),
    ).toBe(false);
  });

  it("matches combined discovery to every project location", () => {
    const loc: ProjectLocation = { kind: "windows", path: "C:\\tmp" };
    expect(
      isDiscoveryActiveForLocation(
        { inFirstLaunchDiscovery: true, discoveryScope: { kind: "all", wslDistros: ["Ubuntu"] } },
        loc,
      ),
    ).toBe(true);
  });
});

it("invalidates v25 model catalogs in both persisted environments", async () => {
  const options = useAgentStatusesStore.persist.getOptions();
  const stale = makeStatus();
  const migrated = await options.migrate!(
    {
      agentStatuses: [stale],
      wslAgentStatuses: [stale],
      windowsLoaded: true,
      wslLoaded: true,
    },
    25,
  );
  expect(options.version).toBe(84);
  expect(migrated).toMatchObject({
    agentStatuses: [],
    wslAgentStatuses: [],
    windowsLoaded: false,
    wslLoaded: false,
  });
});

it("refreshes model pricing metadata when model IDs and provider version stay the same", () => {
  const original = makeStatus();
  original.capabilities.models = [{ id: "model", label: "Model", description: "old price" }];
  useAgentStatusesStore.setState({ agentStatuses: [original] });
  const fresh = {
    ...original,
    capabilities: {
      ...original.capabilities,
      models: [{ id: "model", label: "Model", description: "new price" }],
    },
  };
  useAgentStatusesStore.getState().setAgentStatuses([fresh]);
  expect(
    useAgentStatusesStore.getState().agentStatuses[0]?.capabilities.models[0]?.description,
  ).toBe("new price");
});

// The newly integrated native-account discovery must invalidate both old parents.
it.each([29, 32, 33, 44, 51, 52, 53, 54, 55, 60, 61, 62])(
  "re-probes v%s account catalogs while preserving unrelated state",
  async (version) => {
    const options = useAgentStatusesStore.persist.getOptions();
    const stale = makeStatus({ kind: "example", label: "Example" });
    const previous = {
      agentStatuses: [stale],
      wslAgentStatuses: [stale],
      windowsLoaded: true,
      wslLoaded: true,
      unrelatedPersistedField: { savedChoice: "preserved" },
    };
    expect(options.version).toBe(84);
    expect(await options.migrate!(previous, version)).toEqual({
      ...previous,
      hasCompletedDiscovery: true,
      agentStatuses: [],
      wslAgentStatuses: [],
      windowsLoaded: false,
      wslLoaded: false,
    });
  },
);

it.each(["devin", "devin:cached-profile"])(
  "refreshes v69 %s effort ownership in native and WSL caches",
  async (kind) => {
    const stale = makeStatus({
      kind,
      capabilities: {
        ...makeStatus().capabilities,
        models: [{ id: "adaptive", label: "Adaptive" }],
        efforts: ["medium"],
        modelEfforts: {},
      },
    });
    const unaffected = makeStatus({ kind: "unchanged", label: "Unchanged" });
    const previous = {
      agentStatuses: [stale, unaffected],
      wslAgentStatuses: [{ ...stale, envKind: "wsl", envDistro: "Ubuntu" }],
      windowsLoaded: true,
      wslLoaded: true,
    };
    const migrated = await useAgentStatusesStore.persist.getOptions().migrate!(previous, 69);
    expect(migrated).toMatchObject({
      agentStatuses: [unaffected],
      wslAgentStatuses: [],
      windowsLoaded: false,
      wslLoaded: false,
    });
  },
);

it.each([63, 64, 65, 69])(
  "retains unchanged v%s inventories in both environments",
  async (version) => {
    const native = makeStatus({ kind: "example", label: "Example", envKind: "posix" });
    const wsl = { ...native, envKind: "wsl" as const, envDistro: "Ubuntu" };
    const previous = {
      agentStatuses: [native],
      wslAgentStatuses: [wsl],
      windowsLoaded: true,
      wslLoaded: true,
      unrelatedPersistedField: { savedChoice: "preserved" },
    };
    expect(await useAgentStatusesStore.persist.getOptions().migrate!(previous, version)).toEqual({
      ...previous,
      hasCompletedDiscovery: true,
      windowsLoaded: false,
      wslLoaded: false,
    });
  },
);

it("publishes fresh background discovery rows before a stalled peer finishes", () => {
  useAgentStatusesStore.setState({ hasCompletedDiscovery: true });
  useAgentStatusesStore.getState().beginStartupDiscovery();
  const fresh = makeStatus();
  applyAgentStatusSupervisorEvent({ type: "agent-detected", status: fresh });
  expect(useAgentStatusesStore.getState()).toMatchObject({
    agentStatuses: [fresh],
    windowsLoaded: false,
    inFirstLaunchDiscovery: false,
  });
  // WSL observations remain scoped and do not finish either environment.
  const wsl = { ...fresh, envKind: "wsl" as const, envDistro: "Ubuntu" };
  applyAgentStatusSupervisorEvent({ type: "agent-detected", status: wsl });
  expect(useAgentStatusesStore.getState()).toMatchObject({
    agentStatuses: [fresh],
    wslAgentStatuses: [wsl],
    windowsLoaded: false,
    wslLoaded: false,
  });
  applyAgentStatusSupervisorEvent({ type: "windows-agent-statuses", statuses: [fresh] });
  expect(useAgentStatusesStore.getState().windowsLoaded).toBe(true);
  expect(useAgentStatusesStore.getState().wslLoaded).toBe(false);
});

it("keeps first-launch discovery open while its streamed rows become usable", () => {
  useAgentStatusesStore.getState().beginStartupDiscovery();
  const fresh = makeStatus();
  applyAgentStatusSupervisorEvent({ type: "agent-detected", status: fresh });
  expect(useAgentStatusesStore.getState()).toMatchObject({
    agentStatuses: [fresh],
    discoveredAgents: [fresh],
    windowsLoaded: false,
    hasCompletedDiscovery: false,
    inFirstLaunchDiscovery: true,
    discoveryScanning: true,
  });
});

it("uses partial RPC observations without rolling back fresher events or completing startup", () => {
  const before = useAgentStatusesStore.getState();
  const stale = makeStatus({ version: "old" });
  const fresh = makeStatus({ version: "fresh" });
  const peer = makeStatus({ kind: "peer", label: "Peer" });
  applyAgentStatusSupervisorEvent({ type: "agent-detected", status: fresh });
  applyPartialAgentStatuses({ windows: [stale, peer], wsl: [], fromCache: false }, before);
  expect(useAgentStatusesStore.getState()).toMatchObject({
    agentStatuses: [fresh, peer],
    windowsLoaded: false,
  });
  // A delayed response also cannot restore a row removed by a terminal event.
  const pending = useAgentStatusesStore.getState();
  applyAgentStatusSupervisorEvent({ type: "windows-agent-statuses", statuses: [fresh] });
  applyPartialAgentStatuses({ windows: [stale, peer], wsl: [], fromCache: false }, pending);
  expect(useAgentStatusesStore.getState().agentStatuses).toEqual([fresh]);
});

it.each(["posix", "windows"] as const)(
  "replaces retained legacy native rows with fresh %s observations",
  async (envKind) => {
    const stale = makeStatus({ version: "old" });
    localStorage.setItem(
      "poracode-agent-statuses-v1",
      JSON.stringify({
        version: 65,
        state: { agentStatuses: [stale], windowsLoaded: true },
      }),
    );
    await useAgentStatusesStore.persist.rehydrate();
    const before = useAgentStatusesStore.getState();
    const fresh = makeStatus({ envKind, version: "fresh" });
    applyAgentStatusSupervisorEvent({ type: "agent-detected", status: fresh });
    expect(useAgentStatusesStore.getState().agentStatuses).toEqual([fresh]);
    applyPartialAgentStatuses({ windows: [stale], wsl: [], fromCache: false }, before);
    expect(useAgentStatusesStore.getState().agentStatuses).toEqual([fresh]);
  },
);

it.each([false, true])(
  "rejects partial responses crossing terminal events when already loaded (wsl=%s)",
  (isWsl) => {
    useAgentStatusesStore.setState({ windowsLoaded: true, wslLoaded: true });
    const before = useAgentStatusesStore.getState();
    const removed = makeStatus(isWsl ? { envKind: "wsl", envDistro: "Ubuntu" } : {});
    applyAgentStatusSupervisorEvent({
      type: isWsl ? "wsl-agent-statuses" : "windows-agent-statuses",
      statuses: [],
    });
    applyPartialAgentStatuses(
      { windows: isWsl ? [] : [removed], wsl: isWsl ? [removed] : [], fromCache: false },
      before,
    );
    expect(useAgentStatusesStore.getState().agentStatuses).toEqual([]);
    expect(useAgentStatusesStore.getState().wslAgentStatuses).toEqual([]);
  },
);

it("publishes a progressive observation atomically to the composer and discovery list", () => {
  useAgentStatusesStore.getState().beginStartupDiscovery();
  let publications = 0;
  const unsubscribe = useAgentStatusesStore.subscribe(() => {
    publications++;
  });
  try {
    const fresh = makeStatus();
    applyAgentStatusSupervisorEvent({ type: "agent-detected", status: fresh });
    expect(useAgentStatusesStore.getState().agentStatuses).toEqual([fresh]);
    expect(useAgentStatusesStore.getState().discoveredAgents).toEqual([fresh]);
    expect(publications).toBe(1);
  } finally {
    unsubscribe();
  }
});

it("skips first-launch discovery overlay when VITE_PORACODE_SKIP_WELCOME is set", () => {
  vi.stubEnv("VITE_PORACODE_SKIP_WELCOME", "1");
  try {
    useAgentStatusesStore.getState().beginStartupDiscovery();
    expect(useAgentStatusesStore.getState().inFirstLaunchDiscovery).toBe(false);
    expect(useAgentStatusesStore.getState().discoveryScanning).toBe(false);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("refreshes v80 antigravity statuses in native and WSL caches while keeping other providers", async () => {
  const options = useAgentStatusesStore.persist.getOptions();
  const staleAntigravity = makeStatus({
    kind: "antigravity",
    label: "Antigravity",
    capabilities: {
      ...makeStatus().capabilities,
      models: [{ id: "Gemini 3.5 Flash", label: "Gemini 3.5 Flash" }],
    },
  });
  const unaffected = makeStatus({ kind: "unchanged", label: "Unchanged" });
  const previous = {
    agentStatuses: [staleAntigravity, unaffected],
    wslAgentStatuses: [
      { ...staleAntigravity, envKind: "wsl" as const, envDistro: "Ubuntu" },
      { ...unaffected, envKind: "wsl" as const, envDistro: "Ubuntu" },
    ],
    windowsLoaded: true,
    wslLoaded: true,
  };
  expect(options.version).toBe(84);
  expect(await options.migrate!(previous, 80)).toMatchObject({
    hasCompletedDiscovery: true,
    agentStatuses: [unaffected],
    wslAgentStatuses: [{ ...unaffected, envKind: "wsl", envDistro: "Ubuntu" }],
    windowsLoaded: false,
    wslLoaded: false,
  });
});

it("refreshes v81 antigravity statuses and drops retired acp-generic:antigravity-acp rows on v82 migration", async () => {
  const options = useAgentStatusesStore.persist.getOptions();
  const staleAntigravity = makeStatus({
    kind: "antigravity",
    label: "Antigravity",
    capabilities: {
      ...makeStatus().capabilities,
      models: [{ id: "gemini-3-pro", label: "Gemini 3 Pro" }],
    },
  });
  const retiredRegistryAcp = makeStatus({
    kind: "acp-generic:antigravity-acp",
    label: "Antigravity ACP",
  });
  const unaffected = makeStatus({ kind: "unchanged", label: "Unchanged" });
  const previous = {
    agentStatuses: [staleAntigravity, retiredRegistryAcp, unaffected],
    wslAgentStatuses: [
      { ...staleAntigravity, envKind: "wsl" as const, envDistro: "Ubuntu" },
      { ...retiredRegistryAcp, envKind: "wsl" as const, envDistro: "Ubuntu" },
      { ...unaffected, envKind: "wsl" as const, envDistro: "Ubuntu" },
    ],
    windowsLoaded: true,
    wslLoaded: true,
  };
  expect(options.version).toBe(84);
  expect(await options.migrate!(previous, 81)).toMatchObject({
    hasCompletedDiscovery: true,
    agentStatuses: [unaffected],
    wslAgentStatuses: [{ ...unaffected, envKind: "wsl", envDistro: "Ubuntu" }],
    windowsLoaded: false,
    wslLoaded: false,
  });
});

it("refreshes v82 antigravity statuses on v83 migration while keeping other providers", async () => {
  const options = useAgentStatusesStore.persist.getOptions();
  const staleAntigravity = makeStatus({
    kind: "antigravity",
    label: "Antigravity",
    capabilities: {
      ...makeStatus().capabilities,
      approvalPolicies: [
        { id: "default", label: "Default" },
        { id: "accept-edits", label: "Accept edits" },
        { id: "auto", label: "Auto" },
      ],
      defaultApprovalPolicy: "default",
    },
  });
  const unaffected = makeStatus({ kind: "unchanged", label: "Unchanged" });
  const previous = {
    agentStatuses: [staleAntigravity, unaffected],
    wslAgentStatuses: [
      { ...staleAntigravity, envKind: "wsl" as const, envDistro: "Ubuntu" },
      { ...unaffected, envKind: "wsl" as const, envDistro: "Ubuntu" },
    ],
    windowsLoaded: true,
    wslLoaded: true,
  };
  expect(options.version).toBe(84);
  expect(await options.migrate!(previous, 82)).toMatchObject({
    hasCompletedDiscovery: true,
    agentStatuses: [unaffected],
    wslAgentStatuses: [{ ...unaffected, envKind: "wsl", envDistro: "Ubuntu" }],
    windowsLoaded: false,
    wslLoaded: false,
  });
});

it("re-probes both Grok Build integrations and SDK profiles when upgrading from v83", async () => {
  const unrelated = makeStatus({ kind: "unchanged", label: "Unchanged" });
  const legacy = [
    makeStatus({ kind: "grok", label: "Grok Build" }),
    makeStatus({ kind: "cursor", label: "Cursor" }),
    makeStatus({ kind: "cursor:work", label: "Cursor Work" }),
  ];
  const migrate = useAgentStatusesStore.persist.getOptions().migrate!;
  expect(
    await migrate({ agentStatuses: [...legacy, unrelated], wslAgentStatuses: legacy }, 83),
  ).toMatchObject({
    agentStatuses: [unrelated],
    wslAgentStatuses: [],
    hasCompletedDiscovery: true,
  });
});

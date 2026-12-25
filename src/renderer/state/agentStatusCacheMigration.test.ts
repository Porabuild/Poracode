// @vitest-environment node

import { describe, expect, it } from "vitest";
import { migrateAgentStatusCache } from "./agentStatusCacheMigration";
import { makeStatus } from "./agentStatusesStore.testFixtures";

describe("migrateAgentStatusCache", () => {
  it("re-probes Antigravity rows saved before dynamic model and thinking discovery", () => {
    const stale = makeStatus({ kind: "antigravity", version: "1.6.3" });
    const other = makeStatus({ kind: "codex" });
    const state = { agentStatuses: [stale, other] };
    expect(migrateAgentStatusCache(state, 93).agentStatuses).toEqual([other]);
    expect(migrateAgentStatusCache(state, 94).agentStatuses).toEqual([other]);
    expect(migrateAgentStatusCache(state, 95).agentStatuses).toEqual([stale, other]);
  });

  it("refreshes stale login commands and CLI versions without resetting other agents", () => {
    const login = makeStatus({ kind: "antigravity", loginCommand: "agy", authState: "unknown" });
    const version = makeStatus({ kind: "copilot", version: "1.0.129." });
    const other = makeStatus({ kind: "codex" });
    const state = { agentStatuses: [login, version, other] };
    expect(migrateAgentStatusCache(state, 89)).toMatchObject({
      agentStatuses: [other],
      hasCompletedDiscovery: true,
    });
  });

  it.each([88, 89, 91])(
    "re-probes stale Grok and Qwen profiles from v%i without losing discovery history",
    (version) => {
      const grok = makeStatus({ kind: "grok:work" });
      const qwen = makeStatus({ kind: "qwen" });
      const other = makeStatus();
      const state = {
        agentStatuses: [grok, qwen, other],
        wslAgentStatuses: [{ ...grok, envKind: "wsl" as const, envDistro: "Ubuntu" }],
      };
      expect(migrateAgentStatusCache(state, version)).toMatchObject({
        agentStatuses: [other],
        wslAgentStatuses: [],
        hasCompletedDiscovery: true,
      });
      expect(migrateAgentStatusCache(state, 92)).toMatchObject(state);
    },
  );

  it("re-probes v90 devin entries on v91 migration while keeping other providers", () => {
    const devin = makeStatus({ kind: "devin", label: "Devin" });
    const devinProfile = makeStatus({ kind: "devin:work", label: "Devin Work" });
    const codex = makeStatus({ kind: "codex", label: "Codex" });
    const copilot = makeStatus({ kind: "copilot", label: "GitHub Copilot" });
    const state = {
      agentStatuses: [devin, devinProfile, codex, copilot],
      wslAgentStatuses: [{ ...devin, envKind: "wsl" as const, envDistro: "Ubuntu" }],
    };
    expect(migrateAgentStatusCache(state, 90)).toMatchObject({
      agentStatuses: [codex, copilot],
      wslAgentStatuses: [],
      hasCompletedDiscovery: true,
    });
    expect(migrateAgentStatusCache(state, 91)).toMatchObject({
      agentStatuses: [devin, devinProfile, codex, copilot],
      wslAgentStatuses: [{ ...devin, envKind: "wsl", envDistro: "Ubuntu" }],
    });
  });

  it("re-probes v92 Claude rows that offer no read-only workspace", () => {
    const claude = makeStatus({ kind: "claude" });
    const other = makeStatus();
    const state = { agentStatuses: [claude, other] };
    expect(migrateAgentStatusCache(state, 92)).toMatchObject({
      agentStatuses: [other],
      hasCompletedDiscovery: true,
    });
    expect(migrateAgentStatusCache(state, 93).agentStatuses).toEqual([claude, other]);
  });

  it.each([36, 37, 43])(
    "invalidates v%i catalogs that omitted confirmed empty effort ladders",
    (version) => {
      const stale = makeStatus({
        capabilities: {
          ...makeStatus().capabilities,
          models: [{ id: "plain", label: "Plain" }],
          efforts: ["high"],
          modelEfforts: {},
        },
      });
      const previous = {
        agentStatuses: [stale],
        wslAgentStatuses: [],
        windowsLoaded: true,
        wslLoaded: true,
      };
      const migrated = migrateAgentStatusCache(previous, version);

      expect(migrated).toEqual({
        ...previous,
        hasCompletedDiscovery: true,
        agentStatuses: [],
        wslAgentStatuses: [],
        windowsLoaded: false,
        wslLoaded: false,
      });
    },
  );

  it("invalidates v30 snapshots carrying a Cursor SDK install derived from PATH", () => {
    // Mirrors supervisor STATUS_CACHE_VERSION 34: a v30 SDK variant could report
    // `installed: false` for a package that was intact on disk but unresolvable
    // from the probing process. Re-probing lets the resolved root be recorded.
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
    const previous = {
      agentStatuses: [staleCursor],
      wslAgentStatuses: [staleCursor],
      windowsLoaded: true,
      wslLoaded: true,
    };
    const migrated = migrateAgentStatusCache(previous, 30);
    expect(migrated).toEqual({
      ...previous,
      hasCompletedDiscovery: true,
      agentStatuses: [],
      wslAgentStatuses: [],
      windowsLoaded: false,
      wslLoaded: false,
    });
  });

  it("invalidates v29 snapshots so merged catalog and MCP capabilities are re-probed", () => {
    const stale = makeStatus({ kind: "example", label: "Example" });
    const previous = {
      agentStatuses: [stale],
      wslAgentStatuses: [stale],
      windowsLoaded: true,
      wslLoaded: true,
    };
    const migrated = migrateAgentStatusCache(previous, 29);
    expect(migrated).toEqual({
      ...previous,
      hasCompletedDiscovery: true,
      agentStatuses: [],
      wslAgentStatuses: [],
      windowsLoaded: false,
      wslLoaded: false,
    });
  });

  it("invalidates v30 snapshots so skill invocations are re-probed", () => {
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
    const previous = {
      agentStatuses: [stale],
      wslAgentStatuses: [stale],
      windowsLoaded: true,
      wslLoaded: true,
    };
    const migrated = migrateAgentStatusCache(previous, 30);
    expect(migrated).toEqual({
      ...previous,
      hasCompletedDiscovery: true,
      agentStatuses: [],
      wslAgentStatuses: [],
      windowsLoaded: false,
      wslLoaded: false,
    });
  });

  it("invalidates v21 terminal auth environments in both persisted environments", () => {
    const staleStatus = makeStatus({
      kind: "acp-generic:example",
      authMethods: [
        { type: "terminal", id: "login", name: "Login", env: { DISABLE_AUTO_UPDATE: "1" } },
      ],
    });
    const previous = {
      agentStatuses: [staleStatus],
      wslAgentStatuses: [{ ...staleStatus, envKind: "wsl", envDistro: "Ubuntu" }],
      windowsLoaded: true,
      wslLoaded: true,
    };
    const migrated = migrateAgentStatusCache(previous, 21);
    expect(migrated).toEqual({
      ...previous,
      hasCompletedDiscovery: true,
      agentStatuses: [],
      wslAgentStatuses: [],
      windowsLoaded: false,
      wslLoaded: false,
    });
  });

  it("invalidates v19 native terminal-only Muse statuses", () => {
    const previous = {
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
    };
    const migrated = migrateAgentStatusCache(previous, 19);

    expect(migrated).toEqual({
      ...previous,
      hasCompletedDiscovery: true,
      agentStatuses: [],
      wslAgentStatuses: [],
      windowsLoaded: false,
      wslLoaded: false,
    });
  });

  it("invalidates v32 Muse statuses cached under WSL-routed Windows detection", () => {
    // Mirrors supervisor STATUS_CACHE_VERSION 36: a v32 Windows status could
    // report `installed: false` for a natively installed Muse because
    // detection routed through WSL. Re-probing lets the host install surface.
    const previous = {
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
    };
    const migrated = migrateAgentStatusCache(previous, 32);

    expect(migrated).toEqual({
      ...previous,
      hasCompletedDiscovery: true,
      agentStatuses: [],
      wslAgentStatuses: [],
      windowsLoaded: false,
      wslLoaded: false,
    });
  });

  it("invalidates v34 statuses before derived model capability refresh", () => {
    const previous = {
      agentStatuses: [makeStatus({ kind: "example" })],
      wslAgentStatuses: [],
      windowsLoaded: true,
      wslLoaded: true,
    };
    const migrated = migrateAgentStatusCache(previous, 34);
    expect(migrated).toEqual({
      ...previous,
      hasCompletedDiscovery: true,
      agentStatuses: [],
      wslAgentStatuses: [],
      windowsLoaded: false,
      wslLoaded: false,
    });
  });

  it("invalidates v39 statuses holding the raw flat composite inventory and legacy composite Fast declaration", () => {
    // Mirrors supervisor STATUS_CACHE_VERSION 44: family-relation projection
    // derives from fresh capability data, so a v39 store snapshot carrying the
    // flat composite rows and the legacy composite Fast declaration must not
    // hydrate as current.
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
    const migrated = migrateAgentStatusCache(persisted, 39);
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
    (version) => {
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
      expect(migrateAgentStatusCache(persisted, version)).toEqual({
        ...persisted,
        hasCompletedDiscovery: true,
        agentStatuses: [],
        wslAgentStatuses: [],
        windowsLoaded: false,
        wslLoaded: false,
      });
    },
  );

  it("invalidates v33 Cursor ACP statuses cached before parameterized picker", () => {
    // Mirrors supervisor STATUS_CACHE_VERSION 37: a v33 snapshot could still
    // advertise one bracketed default variant per model and must be re-probed.
    const previous = {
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
    };
    const migrated = migrateAgentStatusCache(previous, 33);

    expect(migrated).toEqual({
      ...previous,
      hasCompletedDiscovery: true,
      agentStatuses: [],
      wslAgentStatuses: [],
      windowsLoaded: false,
      wslLoaded: false,
    });
  });

  it("invalidates v17 terminal-only Antigravity statuses", () => {
    const previous = {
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
    };
    const migrated = migrateAgentStatusCache(previous, 17);

    expect(migrated).toEqual({
      ...previous,
      hasCompletedDiscovery: true,
      agentStatuses: [],
      wslAgentStatuses: [],
      windowsLoaded: false,
      wslLoaded: false,
    });
  });

  it("invalidates v15 statuses cached before Command Code's live-only model discovery", () => {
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
    const previous = {
      agentStatuses: [staleCommandCode],
      wslAgentStatuses: [],
      windowsLoaded: true,
      wslLoaded: true,
    };
    const migrated = migrateAgentStatusCache(previous, 15);
    expect(migrated).toEqual({
      ...previous,
      hasCompletedDiscovery: true,
      agentStatuses: [],
      wslAgentStatuses: [],
      windowsLoaded: false,
      wslLoaded: false,
    });
  });

  it("invalidates v10 statuses whose terminal auth methods lack baseSpawnEnv-derived env", () => {
    const staleLogin = makeStatus({
      kind: "antigravity",
      label: "Antigravity",
      authState: "missing",
      authMethods: [{ id: "antigravity-login", name: "Antigravity login", type: "terminal" }],
      capabilities: { ...makeStatus().capabilities },
    });
    const previous = {
      agentStatuses: [staleLogin],
      wslAgentStatuses: [],
      windowsLoaded: true,
      wslLoaded: true,
    };
    const migrated = migrateAgentStatusCache(previous, 10);
    expect(migrated).toEqual({
      ...previous,
      hasCompletedDiscovery: true,
      agentStatuses: [],
      wslAgentStatuses: [],
      windowsLoaded: false,
      wslLoaded: false,
    });
  });

  it("invalidates v14 statuses that grouped Cursor Grok under Other models", () => {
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
    const previous = {
      agentStatuses: [staleCursor],
      wslAgentStatuses: [],
      windowsLoaded: true,
      wslLoaded: true,
    };
    const migrated = migrateAgentStatusCache(previous, 14);
    expect(migrated).toEqual({
      ...previous,
      hasCompletedDiscovery: true,
      agentStatuses: [],
      wslAgentStatuses: [],
      windowsLoaded: false,
      wslLoaded: false,
    });
  });

  it("invalidates v8 statuses cached before successful ACP sessions established auth", () => {
    const staleAcp = makeStatus({
      kind: "acp-generic:example",
      label: "Example ACP",
      authState: "missing",
      authMethods: [{ id: "login", name: "Login" }],
      capabilities: { ...makeStatus().capabilities },
    });
    const previous = {
      agentStatuses: [staleAcp],
      wslAgentStatuses: [],
      windowsLoaded: true,
      wslLoaded: true,
    };
    const migrated = migrateAgentStatusCache(previous, 8);
    expect(migrated).toEqual({
      ...previous,
      hasCompletedDiscovery: true,
      agentStatuses: [],
      wslAgentStatuses: [],
      windowsLoaded: false,
      wslLoaded: false,
    });
  });

  it("invalidates v6 statuses produced without the Grok login-shell environment", () => {
    const grok = makeStatus({
      kind: "grok",
      label: "Grok Build",
      capabilities: { ...makeStatus().capabilities, models: [] },
    });
    const previous = {
      agentStatuses: [grok],
      wslAgentStatuses: [],
      windowsLoaded: true,
      wslLoaded: true,
    };
    const migrated = migrateAgentStatusCache(previous, 6);

    expect(migrated).toEqual({
      ...previous,
      hasCompletedDiscovery: true,
      agentStatuses: [],
      wslAgentStatuses: [],
      windowsLoaded: false,
      wslLoaded: false,
    });
  });

  it("invalidates v20 ACP labels in both persisted environments", () => {
    const staleStatus = makeStatus({
      kind: "acp-generic:example",
      capabilities: {
        ...makeStatus().capabilities,
        models: [{ id: "gemini-2.5-pro", label: "2.5 Pro" }],
      },
    });
    const previous = {
      agentStatuses: [staleStatus],
      wslAgentStatuses: [{ ...staleStatus, envKind: "wsl", wslDistro: "Ubuntu" }],
      windowsLoaded: true,
      wslLoaded: true,
    };
    const migrated = migrateAgentStatusCache(previous, 20);
    expect(migrated).toEqual({
      ...previous,
      hasCompletedDiscovery: true,
      agentStatuses: [],
      wslAgentStatuses: [],
      windowsLoaded: false,
      wslLoaded: false,
    });
  });

  it("invalidates v25 model catalogs in both persisted environments", () => {
    const stale = makeStatus();
    const previous = {
      agentStatuses: [stale],
      wslAgentStatuses: [stale],
      windowsLoaded: true,
      wslLoaded: true,
    };
    const migrated = migrateAgentStatusCache(previous, 25);
    expect(migrated).toEqual({
      ...previous,
      hasCompletedDiscovery: true,
      agentStatuses: [],
      wslAgentStatuses: [],
      windowsLoaded: false,
      wslLoaded: false,
    });
  });

  it.each([29, 32, 33, 44, 51, 52, 53, 54, 55, 60, 61, 62])(
    "re-probes v%s account catalogs while preserving unrelated state",
    (version) => {
      const stale = makeStatus({ kind: "example", label: "Example" });
      const previous = {
        agentStatuses: [stale],
        wslAgentStatuses: [stale],
        windowsLoaded: true,
        wslLoaded: true,
        unrelatedPersistedField: { savedChoice: "preserved" },
      };
      expect(migrateAgentStatusCache(previous, version)).toEqual({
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
    (kind) => {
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
      const migrated = migrateAgentStatusCache(previous, 69);
      expect(migrated).toEqual({
        ...previous,
        hasCompletedDiscovery: true,
        agentStatuses: [unaffected],
        wslAgentStatuses: [],
        windowsLoaded: false,
        wslLoaded: false,
      });
    },
  );

  it.each([63, 64, 65, 69])("retains unchanged v%s inventories in both environments", (version) => {
    const native = makeStatus({ kind: "example", label: "Example", envKind: "posix" });
    const wsl = { ...native, envKind: "wsl" as const, envDistro: "Ubuntu" };
    const previous = {
      agentStatuses: [native],
      wslAgentStatuses: [wsl],
      windowsLoaded: true,
      wslLoaded: true,
      unrelatedPersistedField: { savedChoice: "preserved" },
    };
    expect(migrateAgentStatusCache(previous, version)).toEqual({
      ...previous,
      hasCompletedDiscovery: true,
      windowsLoaded: false,
      wslLoaded: false,
    });
  });

  it("re-probes v87 rows invalidated by v92 provider capability restoration across native and WSL", () => {
    const staleKinds = [
      "claude",
      "codex",
      "codex:work",
      "qwen",
      "devin",
      "deepseek",
      "fx",
      "antigravity",
      "qoder",
      "opencode",
      "acp-generic:example",
    ];
    const staleNative = staleKinds.map((kind) => makeStatus({ kind, label: kind }));
    const staleWsl = staleNative.map((entry) => ({
      ...entry,
      envKind: "wsl" as const,
      envDistro: "Ubuntu",
    }));
    const keptKinds = ["unchanged"].map((kind) => makeStatus({ kind, label: kind }));
    const keptWsl = keptKinds.map((entry) => ({
      ...entry,
      envKind: "wsl" as const,
      envDistro: "Ubuntu",
    }));
    const previous = {
      agentStatuses: [...staleNative, ...keptKinds],
      wslAgentStatuses: [...staleWsl, ...keptWsl],
      windowsLoaded: true,
      wslLoaded: true,
    };
    expect(migrateAgentStatusCache(previous, 87)).toEqual({
      ...previous,
      hasCompletedDiscovery: true,
      agentStatuses: keptKinds,
      wslAgentStatuses: keptWsl,
      windowsLoaded: false,
      wslLoaded: false,
    });
  });

  it("re-probes v94 antigravity rows on v95 migration while keeping other providers", () => {
    const staleAntigravity = makeStatus({ kind: "antigravity", label: "Antigravity" });
    const keptClaude = makeStatus({ kind: "claude", label: "Claude" });
    const previous = {
      agentStatuses: [staleAntigravity, keptClaude],
      wslAgentStatuses: [
        { ...staleAntigravity, envKind: "wsl" as const, envDistro: "Ubuntu" },
        { ...keptClaude, envKind: "wsl" as const, envDistro: "Ubuntu" },
      ],
      windowsLoaded: true,
      wslLoaded: true,
    };
    expect(migrateAgentStatusCache(previous, 94)).toEqual({
      ...previous,
      hasCompletedDiscovery: true,
      agentStatuses: [keptClaude],
      wslAgentStatuses: [{ ...keptClaude, envKind: "wsl", envDistro: "Ubuntu" }],
      windowsLoaded: false,
      wslLoaded: false,
    });
  });
});

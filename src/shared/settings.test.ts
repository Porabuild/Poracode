import { describe, expect, it } from "vitest";
import hostSettingsKeys from "../../native/hostd/src/shared_settings_keys.json";
import {
  defaultSharedSettings,
  normalizeKeepAwakeConditions,
  normalizeSharedSettings,
  normalizeSharedSettingsState,
  normalizeSidebarShortcutOrder,
  pickAntigravityAcpAliasMigratedFields,
  normalizeThreadDocksOrder,
  reorderVisibleThreadDocks,
  sharedSettingsSchema,
  stripChangesThreadDock,
  stripSplitAgentThreadDocks,
  threadDocksOrderRequiresV5,
  threadDocksOrderRequiresV6,
} from "./settings";
import { QWEN_RETIRED_PREVIEW_MODEL_ID } from "./agents/qwenModels";
import { MAX_CREW_ROLE_PARALLEL, MAX_CREW_ROLES, MAX_SAVED_CREWS } from "./crew";

const validCrew = {
  id: "ship",
  name: "Ship crew",
  lead: { agentKind: "claude", model: "opus-5.5" },
  policy: "crew-only",
  roles: [
    {
      id: "builder",
      label: "Builder",
      selection: { agentKind: "codex", model: "gpt-5.5" },
    },
  ],
};

describe("shared settings privacy consent", () => {
  it("migrates pre-consent settings files to telemetry off and undecided", () => {
    const normalized = normalizeSharedSettings({ themeMode: "light" });
    expect(normalized.privacy).toEqual({
      productAnalytics: false,
      crashReports: false,
      nativeCrashDumps: false,
      consentDecided: false,
    });
    expect(defaultSharedSettings.privacy).toEqual({
      productAnalytics: false,
      crashReports: false,
      nativeCrashDumps: false,
      consentDecided: false,
    });
  });

  it("round-trips an explicit opt-in", () => {
    expect(
      normalizeSharedSettings({
        privacy: {
          productAnalytics: true,
          crashReports: true,
          nativeCrashDumps: true,
          consentDecided: true,
        },
      }).privacy,
    ).toEqual({
      productAnalytics: true,
      crashReports: true,
      nativeCrashDumps: true,
      consentDecided: true,
    });
  });

  it("fails closed on malformed values", () => {
    expect(
      normalizeSharedSettings({ privacy: { productAnalytics: "yes", crashReports: 1 } }).privacy,
    ).toEqual({
      productAnalytics: false,
      crashReports: false,
      nativeCrashDumps: false,
      consentDecided: false,
    });
  });

  it("retains standalone crash-report consent", () => {
    expect(normalizeSharedSettings({ privacy: { crashReports: true } }).privacy).toEqual({
      productAnalytics: false,
      crashReports: true,
      nativeCrashDumps: false,
      consentDecided: false,
    });
  });

  it("retains analytics consent without granting crash reports", () => {
    expect(
      normalizeSharedSettings({
        privacy: {
          productAnalytics: true,
          crashReports: false,
          nativeCrashDumps: false,
          consentDecided: true,
        },
      }).privacy,
    ).toEqual({
      productAnalytics: true,
      crashReports: false,
      nativeCrashDumps: false,
      consentDecided: true,
    });
  });

  it("retains an answered decline without granting permissions", () => {
    expect(
      normalizeSharedSettings({
        privacy: {
          productAnalytics: false,
          crashReports: false,
          nativeCrashDumps: false,
          consentDecided: true,
        },
      }).privacy,
    ).toEqual({
      productAnalytics: false,
      crashReports: false,
      nativeCrashDumps: false,
      consentDecided: true,
    });
  });

  it("never grants raw native dumps without crash reports", () => {
    expect(
      normalizeSharedSettings({
        privacy: { crashReports: false, nativeCrashDumps: true, consentDecided: true },
      }).privacy,
    ).toEqual({
      productAnalytics: false,
      crashReports: false,
      nativeCrashDumps: false,
      consentDecided: true,
    });
  });
});

describe("shared settings crews", () => {
  it("reads pre-shortcut crews and model history and round-trips optional picker metadata", () => {
    const legacy = {
      crews: [validCrew],
      recentModels: [{ agentKind: "example", modelId: "lead", presentationMode: "gui" }],
      favoriteModels: [],
    };
    const normalized = normalizeSharedSettings(legacy);
    expect(normalized.crews).toEqual(legacy.crews);
    expect(normalized.wslCrews).toEqual({});
    expect(normalized.recentModels).toEqual(legacy.recentModels);
    const current = {
      ...normalized,
      crews: [{ ...normalized.crews[0]!, favorite: true, lastUsedAt: 123 }],
      wslCrews: { Ubuntu: [{ ...normalized.crews[0]!, name: "Ubuntu crew" }] },
      recentModels: [{ ...normalized.recentModels[0]!, lastUsedAt: 124 }],
    };
    expect(normalizeSharedSettings(JSON.parse(JSON.stringify(current)))).toEqual(current);
  });

  it("keeps settings written before the swarm limits (up to 24 crews, 6 roles) unchanged", () => {
    const legacyCrew = (index: number) => ({
      ...validCrew,
      id: `legacy-${index}`,
      name: `Legacy ${index}`,
      roles: Array.from({ length: 6 }, (_, role) => ({
        ...validCrew.roles[0]!,
        id: `role-${role}`,
        label: `Role ${role}`,
        parallel: 4,
      })),
    });
    const legacy = {
      crews: Array.from({ length: 24 }, (_, index) => legacyCrew(index)),
      wslCrews: { Ubuntu: [legacyCrew(100)] },
    };
    const normalized = normalizeSharedSettings(legacy);
    expect(normalized.crews).toEqual(legacy.crews);
    expect(normalized.wslCrews).toEqual(legacy.wslCrews);
  });

  it("keeps more than 24 saved crews and a crew with more than 6 roles", () => {
    const bigCrew = {
      ...validCrew,
      id: "swarm",
      roles: Array.from({ length: 7 }, (_, role) => ({
        ...validCrew.roles[0]!,
        id: `role-${role}`,
        label: `Role ${role}`,
        parallel: role === 0 ? MAX_CREW_ROLE_PARALLEL : 1,
      })),
    };
    const crews = [
      bigCrew,
      ...Array.from({ length: 29 }, (_, index) => ({
        ...validCrew,
        id: `crew-${index}`,
        name: `Crew ${index}`,
      })),
    ];
    const normalized = normalizeSharedSettings({ crews, wslCrews: { Ubuntu: crews } });
    expect(normalized.crews).toHaveLength(30);
    expect(normalized.crews[0]?.roles).toHaveLength(7);
    expect(normalized.crews[0]?.roles[0]?.parallel).toBe(MAX_CREW_ROLE_PARALLEL);
    expect(normalized.wslCrews.Ubuntu).toHaveLength(30);
    expect(normalizeSharedSettings(JSON.parse(JSON.stringify(normalized))).crews).toEqual(
      normalized.crews,
    );
  });

  it("bounds saved crews and roles at the shared limits", () => {
    const manyRoles = Array.from({ length: MAX_CREW_ROLES + 1 }, (_, role) => ({
      ...validCrew.roles[0]!,
      id: `role-${role}`,
      label: `Role ${role}`,
    }));
    const full = Array.from({ length: MAX_SAVED_CREWS + 1 }, (_, index) => ({
      ...validCrew,
      id: `crew-${index}`,
      name: `Crew ${index}`,
    }));
    const normalized = normalizeSharedSettings({
      crews: [{ ...validCrew, id: "too-many-roles", roles: manyRoles }, ...full],
    });
    expect(normalized.crews).toHaveLength(MAX_SAVED_CREWS);
    expect(normalized.crews.map((crew) => crew.id)).not.toContain("too-many-roles");
  });

  it("adds an empty crew list to pre-crews settings without changing other values", () => {
    const normalized = normalizeSharedSettings({ themeMode: "light", providerOrder: ["codex"] });
    expect(normalized.crews).toEqual([]);
    expect(normalized.themeMode).toBe("light");
    expect(normalized.providerOrder).toEqual(["codex"]);
  });

  it("drops only malformed or duplicate crews and normalizes each valid roster", () => {
    const normalized = normalizeSharedSettings({
      crews: [
        validCrew,
        { ...validCrew, id: "broken", roles: [{ id: "bad id" }] },
        { ...validCrew, name: "Duplicate id" },
        {
          ...validCrew,
          id: "normalized",
          roles: [
            validCrew.roles[0],
            { ...validCrew.roles[0], id: "builder-two", label: " builder " },
          ],
        },
      ],
    });
    expect(normalized.crews).toHaveLength(2);
    expect(normalized.crews.map((crew) => crew.id)).toEqual(["ship", "normalized"]);
    expect(normalized.crews[1]?.roles).toHaveLength(1);
  });

  it("runs provider alias, retired-model and selection normalization on crew members", () => {
    const normalized = normalizeSharedSettings({
      crews: [
        {
          ...validCrew,
          lead: {
            agentKind: "acp-generic:antigravity-acp",
            model: "gemini-3.5-flash-low",
          },
          roles: [
            {
              ...validCrew.roles[0],
              selection: { agentKind: "qwen", model: QWEN_RETIRED_PREVIEW_MODEL_ID },
              fallbacks: [
                {
                  agentKind: "acp-generic:antigravity-acp",
                  model: "gemini-3.5-flash-low",
                },
              ],
            },
          ],
        },
      ],
    });
    expect(normalized.crews[0]?.lead).toMatchObject({
      agentKind: "antigravity",
      model: "gemini-3.5-flash",
      effort: "Medium",
    });
    expect(normalized.crews[0]?.roles[0]?.selection).toMatchObject({
      agentKind: "qwen",
      model: "qwen3.8-max",
    });
    expect(normalized.crews[0]?.roles[0]?.fallbacks?.[0]).toMatchObject({
      agentKind: "antigravity",
      model: "gemini-3.5-flash",
      effort: "Medium",
    });
  });
});

describe("shared settings defaults", () => {
  it("only adopts a literal Blood opt-in and keeps older profiles on Rust", () => {
    for (const value of [undefined, null, true, "BLOOD", "future", 1, {}]) {
      expect(
        normalizeSharedSettings({ bloodHelpersBackend: value, themeMode: "light" }),
      ).toMatchObject({
        bloodHelpersBackend: "rust",
        bloodFrontend: false,
        themeMode: "light",
      });
    }
    expect(normalizeSharedSettings({ bloodHelpersBackend: "blood" }).bloodHelpersBackend).toBe(
      "blood",
    );
    expect(
      normalizeSharedSettings({ experimentalRuntime: { activeBackend: "blood" } }),
    ).not.toHaveProperty("experimentalRuntime");
  });
  it("adds explicit voice backend defaults without changing the Transformers model choice", () => {
    const normalized = normalizeSharedSettings({
      audio: {
        transcriptionModel: "base",
        transcriptionLanguage: "fr",
        useWebGpu: false,
      },
    });
    expect(normalized.audio).toMatchObject({
      transcriptionBackend: "transformers",
      hexModel: "parakeet_v3",
      transcriptionModel: "base",
      transcriptionLanguage: "fr",
      useWebGpu: false,
    });
  });

  it("loads pre-upgrade Poracode disables without disabling its always-on MCP server", () => {
    expect(
      normalizeSharedSettings({
        disabledBuiltInMcpServers: { "app-controls": true, browser: true },
        disabledBuiltInMcpTools: { "app-controls": ["create_thread"] },
      }),
    ).toMatchObject({
      disabledBuiltInMcpServers: { browser: true },
      disabledBuiltInMcpTools: { "app-controls": ["create_thread"] },
    });
    expect(
      normalizeSharedSettings({ disabledBuiltInMcpServers: { "app-controls": true } })
        .disabledBuiltInMcpServers,
    ).toEqual({});
  });

  it("hides restricted permission modes for settings written before the toggle existed", () => {
    const prior = { followUpBehavior: "queue", autoMarkDoneOnPrMerge: false };
    expect(defaultSharedSettings.showAllPermissionModes).toBe(false);
    expect(normalizeSharedSettings(prior)).toMatchObject({
      ...prior,
      showAllPermissionModes: false,
    });
    expect(normalizeSharedSettings({ ...prior, showAllPermissionModes: true })).toMatchObject({
      showAllPermissionModes: true,
    });
  });

  it("retains the retired LAN preference without changing remote enablement", () => {
    const prior = { remoteAccessEnabled: true, remoteAccessTailscaleHttps: true };
    expect(normalizeSharedSettings(prior)).toMatchObject({
      ...prior,
      remoteAccessLanEnabled: false,
      remoteAccessLanAllowed: true,
    });
    expect(normalizeSharedSettings({ ...prior, remoteAccessLanEnabled: true })).toMatchObject({
      remoteAccessLanEnabled: true,
    });
    expect(normalizeSharedSettings({ ...prior, remoteAccessLanAllowed: false })).toMatchObject({
      remoteAccessEnabled: true,
      remoteAccessLanAllowed: false,
    });
  });

  it("shows the news line with no dismissed promotions for pre-news-line settings", () => {
    const prior = { sidebarTranslucency: false, homeScopeEnabled: false };
    expect(normalizeSharedSettings(prior)).toMatchObject({
      ...prior,
      newsLineEnabled: true,
      newsLineActivity: true,
      dismissedPromotions: [],
    });
  });

  it("keeps promotion ids written by a newer app and resets only a malformed list", () => {
    const saved = {
      newsLineEnabled: false,
      dismissedPromotions: ["github-star", "future-promotion"],
    };
    expect(normalizeSharedSettings(saved)).toMatchObject(saved);
    expect(
      normalizeSharedSettings({ dismissedPromotions: "github-star" }).dismissedPromotions,
    ).toEqual([]);
    expect(normalizeSharedSettings({ newsLineActivity: "no" }).newsLineActivity).toBe(true);
  });

  it("defaults absent or malformed font preferences while retaining saved family names", () => {
    expect(normalizeSharedSettings({ agentTerminalFontSize: 16 }).terminalFontFamily).toBe("");
    expect(normalizeSharedSettings({ terminalFontFamily: 123 }).terminalFontFamily).toBe("");
    expect(normalizeSharedSettings({ terminalFontFamily: "Missing Mono" }).terminalFontFamily).toBe(
      "Missing Mono",
    );
  });

  it("defaults absent or invalid usageDisplayMode to used while retaining valid modes", () => {
    expect(normalizeSharedSettings({}).usageDisplayMode).toBe("used");
    expect(normalizeSharedSettings({ usageDisplayMode: "invalid" }).usageDisplayMode).toBe("used");
    expect(normalizeSharedSettings({ usageDisplayMode: 123 }).usageDisplayMode).toBe("used");
    expect(normalizeSharedSettings({ usageDisplayMode: "remaining" }).usageDisplayMode).toBe(
      "remaining",
    );
  });

  it("defaults absent or invalid colorfulProjectBadges to false while retaining true", () => {
    expect(normalizeSharedSettings({}).colorfulProjectBadges).toBe(false);
    expect(normalizeSharedSettings({ colorfulProjectBadges: "yes" }).colorfulProjectBadges).toBe(
      false,
    );
    expect(normalizeSharedSettings({ colorfulProjectBadges: 123 }).colorfulProjectBadges).toBe(
      false,
    );
    expect(normalizeSharedSettings({ colorfulProjectBadges: null }).colorfulProjectBadges).toBe(
      false,
    );
    expect(normalizeSharedSettings({ colorfulProjectBadges: true }).colorfulProjectBadges).toBe(
      true,
    );
  });

  it("defaults absent or invalid appearance customization settings while preserving valid values", () => {
    const empty = normalizeSharedSettings({});
    expect(empty.chatWidth).toBe("standard");
    expect(empty.uiDensity).toBe("comfortable");
    expect(empty.interfaceContrast).toBe(100);
    expect(empty.uiFontFamily).toBe("");
    expect(empty.codeFontFamily).toBe("");
    expect(empty.codeWordWrap).toBe(false);

    const invalid = normalizeSharedSettings({
      chatWidth: "ultra",
      uiDensity: "tiny",
      interfaceContrast: 250,
      uiFontFamily: "Bad\u0007Font",
      codeFontFamily: "Bad\nFont",
      codeWordWrap: "yes",
    });
    expect(invalid.chatWidth).toBe("standard");
    expect(invalid.uiDensity).toBe("comfortable");
    expect(invalid.interfaceContrast).toBe(100);
    expect(invalid.uiFontFamily).toBe("");
    expect(invalid.codeFontFamily).toBe("");
    expect(invalid.codeWordWrap).toBe(false);

    const c1Control = normalizeSharedSettings({
      uiFontFamily: "Inter\u0085",
      codeFontFamily: "Mono\u009f",
    });
    expect(c1Control.uiFontFamily).toBe("");
    expect(c1Control.codeFontFamily).toBe("");

    const valid = normalizeSharedSettings({
      chatWidth: "wide",
      uiDensity: "compact",
      interfaceContrast: 120,
      uiFontFamily: "Inter",
      codeFontFamily: "JetBrains Mono",
      codeWordWrap: true,
    });
    expect(valid.chatWidth).toBe("wide");
    expect(valid.uiDensity).toBe("compact");
    expect(valid.interfaceContrast).toBe(120);
    expect(valid.uiFontFamily).toBe("Inter");
    expect(valid.codeFontFamily).toBe("JetBrains Mono");
    expect(valid.codeWordWrap).toBe(true);
  });

  it("normalizes legacy chrome_-prefixed disabled MCP tools once at load", () => {
    const normalized = normalizeSharedSettings({
      disabledBuiltInMcpTools: {
        chrome: ["chrome_click", "click", "chrome_eval"],
        browser: ["fill"],
      },
    });
    expect(normalized.disabledBuiltInMcpTools).toEqual({
      chrome: ["click", "eval"],
      browser: ["fill"],
    });
  });

  it("preserves legacy MCP servers while stripping URL credentials and fragments", () => {
    const normalized = normalizeSharedSettings({
      mcpServers: [
        {
          id: "legacy-http",
          name: "legacy-http",
          transport: {
            type: "http",
            url: "https://user:password@example.test/mcp?version=1#token=secret",
          },
        },
      ],
    });
    expect(normalized.mcpServers).toHaveLength(1);
    expect(normalized.mcpServers[0]?.transport).toMatchObject({
      type: "http",
      url: "https://example.test/mcp?version=1",
    });
  });

  it("normalizes sidebar shortcut order without duplicates or omissions", () => {
    expect(normalizeSidebarShortcutOrder(["schedules", "schedules"])).toEqual([
      "schedules",
      "pullRequests",
      "githubActions",
    ]);
  });

  it("keeps opted-in settings shortcuts and unavailable providers without changing defaults", () => {
    expect(normalizeSharedSettings({}).sidebarShortcutOrder).toEqual(
      defaultSharedSettings.sidebarShortcutOrder,
    );
    expect(
      normalizeSharedSettings({
        sidebarShortcutOrder: [
          "settings:profile",
          "schedules",
          "settings:agents:missing",
          "settings:profile",
        ],
        sidebarHiddenShortcuts: ["settings:agents:missing"],
      }),
    ).toMatchObject({
      sidebarShortcutOrder: [
        "settings:profile",
        "schedules",
        "settings:agents:missing",
        "pullRequests",
        "githubActions",
      ],
      sidebarHiddenShortcuts: ["settings:agents:missing"],
    });
  });

  it("normalizes and reorders thread docks without moving hidden dock slots", () => {
    expect(normalizeThreadDocksOrder(["plan", "plan"])).toEqual([
      "plan",
      "vision",
      "goal",
      "agents",
      "crossagents",
      "workflows",
      "backgroundTasks",
      "changes",
      "info",
      "context",
      "usage",
      "images",
      "files",
      "artifacts",
    ]);
    expect(
      reorderVisibleThreadDocks(
        ["goal", "plan", "agents", "backgroundTasks", "images"],
        ["plan", "backgroundTasks", "images"],
        2,
        0,
      ),
    ).toEqual(["goal", "images", "agents", "plan", "backgroundTasks"]);
    expect(
      reorderVisibleThreadDocks(
        ["vision", "agents", "crossagents", "workflows", "info", "context"],
        ["agents", "crossagents", "info"],
        1,
        0,
      ),
    ).toEqual(["vision", "crossagents", "agents", "workflows", "info", "context"]);
  });

  it("preserves existing saved dock order and inserts artifacts beside images on upgrade", () => {
    const priorOrder = ["images", "plan", "agents", "goal", "backgroundTasks"];
    const upgraded = normalizeSharedSettings({ threadDocksOrder: priorOrder });
    expect(upgraded.threadDocksOrder).toEqual([
      "images",
      "files",
      "artifacts",
      "plan",
      "agents",
      "crossagents",
      "workflows",
      "goal",
      "backgroundTasks",
      "vision",
      "changes",
      "info",
      "context",
      "usage",
    ]);
    expect(
      reorderVisibleThreadDocks(
        upgraded.threadDocksOrder,
        ["images", "plan", "context", "usage"],
        3,
        0,
      ),
    ).toEqual([
      "usage",
      "files",
      "artifacts",
      "images",
      "agents",
      "crossagents",
      "workflows",
      "goal",
      "backgroundTasks",
      "vision",
      "changes",
      "info",
      "plan",
      "context",
    ]);
  });

  describe("thread dock default order upgrade", () => {
    const retiredDefault = [
      "vision",
      "goal",
      "plan",
      "agents",
      "crossagents",
      "workflows",
      "backgroundTasks",
      "images",
      "files",
      "artifacts",
      "changes",
      "info",
      "context",
      "usage",
    ];

    it.each([
      ["the last default", retiredDefault],
      [
        "its stripped V3 disk form",
        retiredDefault.filter((kind) => !["crossagents", "workflows", "changes"].includes(kind)),
      ],
      ["the first four-dock default", ["goal", "plan", "agents", "backgroundTasks"]],
      ["the first five-dock default", ["goal", "plan", "agents", "backgroundTasks", "images"]],
      [
        "a default saved before vision existed",
        ["goal", "plan", "agents", "backgroundTasks", "images", "context", "usage"],
      ],
      [
        "an older default a later app appended vision to",
        ["goal", "plan", "agents", "backgroundTasks", "images", "context", "usage", "vision"],
      ],
      [
        "an older default a later app inserted vision into",
        ["goal", "plan", "agents", "backgroundTasks", "vision", "images", "context", "usage"],
      ],
    ])("moves %s to the current default", (_label, threadDocksOrder) => {
      expect(normalizeSharedSettings({ threadDocksOrder }).threadDocksOrder).toEqual(
        defaultSharedSettings.threadDocksOrder,
      );
    });

    it("keeps an arranged order, including one that matches a retired default", () => {
      expect(
        normalizeSharedSettings({
          threadDocksOrder: retiredDefault,
          threadDocksOrderCustomized: true,
        }).threadDocksOrder,
      ).toEqual(retiredDefault);
      const arranged = ["usage", ...retiredDefault.filter((kind) => kind !== "usage")];
      expect(normalizeSharedSettings({ threadDocksOrder: arranged }).threadDocksOrder).toEqual(
        arranged,
      );
    });

    it("keeps the default readable by apps that only know V3 documents", () => {
      const order = defaultSharedSettings.threadDocksOrder;
      expect(threadDocksOrderRequiresV5(order)).toBe(false);
      expect(threadDocksOrderRequiresV6(order)).toBe(false);
      expect(normalizeThreadDocksOrder(stripSplitAgentThreadDocks(order))).toEqual(order);
    });
  });

  describe("normalizeThreadDocksOrder", () => {
    it("priorOrder", () => {
      // Orders saved before the unversioned "info" and "artifacts" docks existed remain valid:
      // each new dock lands next to the old combined section.
      const priorOrder = [
        "vision",
        "goal",
        "plan",
        "agents",
        "backgroundTasks",
        "images",
        "context",
        "usage",
      ] as const;
      expect(normalizeThreadDocksOrder(priorOrder)).toEqual([
        "vision",
        "goal",
        "plan",
        "agents",
        "crossagents",
        "workflows",
        "backgroundTasks",
        "images",
        "files",
        "artifacts",
        "changes",
        "info",
        "context",
        "usage",
      ]);
    });

    it('["usage", "images", "plan"]', () => {
      // A legacy order without context/usage keeps its relative order and inserts
      // files and artifacts right after images while appending remaining defaults.
      expect(normalizeThreadDocksOrder(["usage", "images", "plan"])).toEqual([
        "usage",
        "images",
        "files",
        "artifacts",
        "plan",
        "vision",
        "goal",
        "agents",
        "crossagents",
        "workflows",
        "backgroundTasks",
        "changes",
        "info",
        "context",
      ]);
    });

    it('["artifacts", "info", "context", "images"]', () => {
      // Orders saved with artifacts before the files split insert files right before artifacts.
      expect(normalizeThreadDocksOrder(["artifacts", "info", "context", "images"])).toEqual([
        "files",
        "artifacts",
        "changes",
        "info",
        "context",
        "images",
        "vision",
        "goal",
        "plan",
        "agents",
        "crossagents",
        "workflows",
        "backgroundTasks",
        "usage",
      ]);
    });

    it('["artifacts", "info", "files", "context", "images"]', () => {
      // Explicitly saved files and artifacts positions are never rewritten.
      expect(
        normalizeThreadDocksOrder(["artifacts", "info", "files", "context", "images"]),
      ).toEqual([
        "artifacts",
        "changes",
        "info",
        "files",
        "context",
        "images",
        "vision",
        "goal",
        "plan",
        "agents",
        "crossagents",
        "workflows",
        "backgroundTasks",
        "usage",
      ]);
    });

    it("upgrades a legacy 11-kind order and keeps explicit crossagents/workflows positions", () => {
      expect(
        normalizeThreadDocksOrder([
          "vision",
          "goal",
          "plan",
          "agents",
          "backgroundTasks",
          "images",
          "files",
          "artifacts",
          "info",
          "context",
          "usage",
        ]),
      ).toEqual([
        "vision",
        "goal",
        "plan",
        "agents",
        "crossagents",
        "workflows",
        "backgroundTasks",
        "images",
        "files",
        "artifacts",
        "changes",
        "info",
        "context",
        "usage",
      ]);

      const custom = [
        "crossagents",
        "vision",
        "goal",
        "plan",
        "agents",
        "backgroundTasks",
        "images",
        "files",
        "artifacts",
        "changes",
        "info",
        "workflows",
        "context",
        "usage",
      ] as const;
      expect(normalizeThreadDocksOrder(custom)).toEqual([...custom]);

      const legacyV5 = [
        "crossagents",
        "vision",
        "goal",
        "plan",
        "agents",
        "backgroundTasks",
        "images",
        "files",
        "artifacts",
        "info",
        "workflows",
        "context",
        "usage",
      ] as const;
      expect(normalizeThreadDocksOrder(legacyV5)).toEqual([...custom]);
    });
  });

  describe("threadDocksOrderRequiresV5", () => {
    it("returns false only when crossagents and workflows immediately follow agents", () => {
      expect(threadDocksOrderRequiresV5(defaultSharedSettings.threadDocksOrder)).toBe(false);
      expect(
        threadDocksOrderRequiresV5([
          "plan",
          "agents",
          "crossagents",
          "workflows",
          "vision",
          "goal",
          "backgroundTasks",
          "images",
          "files",
          "artifacts",
          "info",
          "context",
          "usage",
        ]),
      ).toBe(false);
      expect(
        threadDocksOrderRequiresV5([
          "crossagents",
          "vision",
          "goal",
          "plan",
          "agents",
          "workflows",
          "backgroundTasks",
          "images",
          "files",
          "artifacts",
          "info",
          "context",
          "usage",
        ]),
      ).toBe(true);
      expect(
        threadDocksOrderRequiresV5([
          "vision",
          "goal",
          "plan",
          "agents",
          "crossagents",
          "backgroundTasks",
          "workflows",
          "images",
          "files",
          "artifacts",
          "info",
          "context",
          "usage",
        ]),
      ).toBe(true);
    });

    it("normalizes legacy, partial, and duplicate-leading inputs consistently", () => {
      expect(
        threadDocksOrderRequiresV5([
          "vision",
          "goal",
          "plan",
          "agents",
          "backgroundTasks",
          "images",
          "files",
          "artifacts",
          "info",
          "context",
          "usage",
        ]),
      ).toBe(false);
      expect(threadDocksOrderRequiresV5(["agents", "crossagents"])).toBe(false);
      expect(threadDocksOrderRequiresV5(["plan"])).toBe(false);
      expect(
        threadDocksOrderRequiresV5(["crossagents", "agents", "crossagents", "workflows"]),
      ).toBe(true);
    });
  });

  describe("threadDocksOrderRequiresV6", () => {
    it("returns false only when changes immediately precedes info", () => {
      expect(threadDocksOrderRequiresV6(defaultSharedSettings.threadDocksOrder)).toBe(false);
      expect(threadDocksOrderRequiresV6(["plan", "info", "context"])).toBe(false);
      expect(threadDocksOrderRequiresV6(["changes", "vision", "info", "context"])).toBe(true);
    });
  });

  describe("stripChangesThreadDock", () => {
    it("normalizes and strips changes for V5 disk serialization", () => {
      expect(stripChangesThreadDock(["plan", "agents", "info"])).toEqual([
        "plan",
        "agents",
        "crossagents",
        "workflows",
        "info",
        "vision",
        "goal",
        "backgroundTasks",
        "context",
        "usage",
        "images",
        "files",
        "artifacts",
      ]);
    });
  });

  describe("stripSplitAgentThreadDocks", () => {
    it("normalizes and strips crossagents, workflows, and changes for V3/V4 disk serialization", () => {
      expect(stripSplitAgentThreadDocks(["plan", "agents"])).toEqual([
        "plan",
        "agents",
        "vision",
        "goal",
        "backgroundTasks",
        "info",
        "context",
        "usage",
        "images",
        "files",
        "artifacts",
      ]);
    });
  });

  describe("reorderVisibleThreadDocks", () => {
    it('["vision", "info", "context", "usage", "goal"], ["info", "context"], 0, 1', () => {
      // Reordering context or info does not move hidden slot positions.
      expect(
        reorderVisibleThreadDocks(
          ["vision", "info", "context", "usage", "goal"],
          ["info", "context"],
          0,
          1,
        ),
      ).toEqual(["vision", "context", "info", "usage", "goal"]);
    });
  });

  it("enables notifications and displays them for visible threads by default", () => {
    expect(defaultSharedSettings.notificationsEnabled).toBe(true);
    expect(defaultSharedSettings.remotePushEnabled).toBe(true);
    expect(defaultSharedSettings.notificationFilter).toBe("all");
  });

  it("defaults system sleep to working + remote access and screen lock to never", () => {
    expect(defaultSharedSettings.preventSleepWhen).toEqual(["working", "remote-access"]);
    expect(defaultSharedSettings.preventScreenLockWhen).toEqual([]);
    expect(normalizeSharedSettings({})).toMatchObject({
      preventSleepWhen: ["working", "remote-access"],
      preventScreenLockWhen: [],
    });
  });

  it.each([true, false])(
    "ignores the old Computer Use display override (%s)",
    (computerUseKeepAwake) => {
      const normalized = normalizeSharedSettings({
        ...defaultSharedSettings,
        preventSleepWhen: ["working"],
        computerUseKeepAwake,
      });

      expect(normalized.preventSleepWhen).toEqual(["working"]);
      expect(normalized.preventScreenLockWhen).toEqual([]);
      expect(normalized).not.toHaveProperty("computerUseKeepAwake");
    },
  );

  it("defaults follow-up behavior for prior settings without the field", () => {
    const normalized = normalizeSharedSettings({
      threadRemoveAction: "delete",
      guiChatFontSize: 14,
    });

    expect(defaultSharedSettings.followUpBehavior).toBe("steer");
    expect(normalized).toMatchObject({
      followUpBehavior: "steer",
      threadRemoveAction: "delete",
      guiChatFontSize: 14,
    });
    expect(normalizeSharedSettings({ followUpBehavior: "invalid" }).followUpBehavior).toBe("steer");
  });

  it("preserves global provider and model effort/Fast preferences", () => {
    expect(
      normalizeSharedSettings({
        providerModelPreferences: {
          codex: {
            "gpt-5.6-luna": { effort: "max", fast: true },
            "gpt-5.6-sol": { effort: "high", fast: false },
          },
        },
      }).providerModelPreferences,
    ).toEqual({
      codex: {
        "gpt-5.6-luna": { effort: "max", fast: true },
        "gpt-5.6-sol": { effort: "high", fast: false },
      },
    });
  });

  it("adds an empty model preference map to the previous shared-settings shape", () => {
    expect(
      normalizeSharedSettings({
        providerConfigs: { codex: { model: "gpt-5.6-sol", effort: "high", fast: false } },
      }).providerModelPreferences,
    ).toEqual({});
  });

  it("adds automatic Windows shell settings to a previous settings shape", () => {
    const normalized = normalizeSharedSettings({ terminalPosition: "right" });
    expect(normalized).toMatchObject({
      terminalPosition: "right",
      windowsShellPath: "auto",
      windowsInternalShellPath: "auto",
      windowsShellArguments: "",
    });
  });

  // Pre-upgrade settings shape: the released `preventSleep` enum, cumulative scopes.
  it.each([
    ["while-working", ["working"]],
    ["while-remote-access", ["working", "remote-access"]],
    ["always", ["always"]],
  ] as const)("migrates legacy preventSleep %s into preventSleepWhen", (preventSleep, expected) => {
    const migrated = normalizeSharedSettings({ preventSleep });
    expect(migrated.preventSleepWhen).toEqual(expected);
    expect(migrated.preventScreenLockWhen).toEqual([]);
    expect(migrated).not.toHaveProperty("preventSleep");
  });

  it("migrates legacy sleep booleans into preventSleepWhen", () => {
    expect(
      normalizeSharedSettings({
        preventSleepWhileWorking: true,
        remoteAccessPreventSleep: false,
      }).preventSleepWhen,
    ).toEqual(["working"]);
    expect(
      normalizeSharedSettings({
        preventSleepWhileWorking: false,
        remoteAccessPreventSleep: true,
      }).preventSleepWhen,
    ).toEqual(["working", "remote-access"]);
    expect(normalizeSharedSettings({ remoteAccessPreventSleep: true }).preventSleepWhen).toEqual([
      "working",
      "remote-access",
    ]);
    expect(
      normalizeSharedSettings({
        preventSleepWhileWorking: false,
        remoteAccessPreventSleep: false,
      }).preventSleepWhen,
    ).toEqual(["working"]);
  });

  it("lets a valid legacy preventSleep win over the older booleans", () => {
    const migrated = normalizeSharedSettings({
      preventSleep: "always",
      preventSleepWhileWorking: true,
      remoteAccessPreventSleep: true,
    });
    expect(migrated.preventSleepWhen).toEqual(["always"]);
    expect(migrated).not.toHaveProperty("preventSleepWhileWorking");
    expect(migrated).not.toHaveProperty("remoteAccessPreventSleep");
  });

  it("falls back to the legacy booleans when legacy preventSleep is invalid", () => {
    expect(
      normalizeSharedSettings({
        preventSleep: "never",
        preventSleepWhileWorking: true,
        remoteAccessPreventSleep: false,
      }).preventSleepWhen,
    ).toEqual(["working"]);
    expect(
      normalizeSharedSettings({
        preventSleep: "never",
        remoteAccessPreventSleep: true,
      }).preventSleepWhen,
    ).toEqual(["working", "remote-access"]);
  });

  it("lets an explicit preventSleepWhen win over every legacy sleep value", () => {
    const migrated = normalizeSharedSettings({
      preventSleepWhen: [],
      preventSleep: "always",
      remoteAccessPreventSleep: true,
    });
    expect(migrated.preventSleepWhen).toEqual([]);
  });

  it("keeps stored keep-awake lists as written and normalizes client selections", () => {
    expect(
      normalizeSharedSettings({
        preventSleepWhen: ["remote-access", "working"],
        preventScreenLockWhen: ["computer-use", "always"],
      }),
    ).toMatchObject({
      preventSleepWhen: ["remote-access", "working"],
      preventScreenLockWhen: ["computer-use", "always"],
    });
    expect(normalizeKeepAwakeConditions(["computer-use", "working", "working"])).toEqual([
      "working",
      "computer-use",
    ]);
    expect(normalizeKeepAwakeConditions(["computer-use", "always"])).toEqual(["always"]);
  });

  it("drops legacy sleep keys from the normalized output", () => {
    const migrated = normalizeSharedSettings({
      preventSleepWhileWorking: true,
      remoteAccessPreventSleep: true,
    });
    expect(migrated.preventSleepWhen).toEqual(["working", "remote-access"]);
    expect(migrated).not.toHaveProperty("preventSleepWhileWorking");
    expect(migrated).not.toHaveProperty("remoteAccessPreventSleep");
  });

  it("enables Crossagents as the standing MCP default and preserves opt-outs", () => {
    expect(defaultSharedSettings.enabledMcpServers.crossagents).toBe(true);
    expect(normalizeSharedSettings({}).enabledMcpServers.crossagents).toBe(true);
    expect(
      normalizeSharedSettings({ enabledMcpServers: { crossagents: false } }).enabledMcpServers
        .crossagents,
    ).toBe(false);
  });

  it("defaults to squash merging and preserves a valid selected merge method", () => {
    expect(defaultSharedSettings.prMergeMethod).toBe("squash");
    expect(normalizeSharedSettings({ prMergeMethod: "merge" }).prMergeMethod).toBe("merge");
    expect(normalizeSharedSettings({ prMergeMethod: "invalid" }).prMergeMethod).toBe("squash");
  });

  it("migrates legacy pull request automation defaults", () => {
    expect(normalizeSharedSettings({ prWatchDefault: true }).prAutomationDefault).toBe("fix");
    expect(
      normalizeSharedSettings({ prWatchDefault: true, prAutoMergeDefault: true })
        .prAutomationDefault,
    ).toBe("merge");
    expect(
      normalizeSharedSettings({
        prAutomationDefault: "off",
        prWatchDefault: true,
        prAutoMergeDefault: true,
      }).prAutomationDefault,
    ).toBe("off");
  });

  it("migrates the retired Qwen 3.8 preview model without changing other providers", () => {
    const migrated = normalizeSharedSettings({
      providerConfigs: {
        qwen: { model: "qwen3.8-max-preview", mode: "agent", approvalPolicy: "auto" },
        "claude:qwen": { model: "qwen3.8-max-preview" },
      },
      providerModelPreferences: {
        qwen: { "qwen3.8-max-preview": { effort: "xhigh", fast: false } },
        "claude:qwen": { "qwen3.8-max-preview": { effort: "high", fast: true } },
      },
      commitGenProvider: "qwen",
      commitGenModel: "qwen3.8-max-preview",
      favoriteModels: [
        { agentKind: "qwen", modelId: "qwen3.8-max-preview", presentationMode: "gui" },
      ],
      recentModels: [
        { agentKind: "qwen", modelId: "qwen3.8-max-preview", presentationMode: "gui" },
        { agentKind: "claude:qwen", modelId: "qwen3.8-max-preview", presentationMode: "gui" },
      ],
      agentSelectionUsage: [
        {
          agentKind: "qwen",
          modelId: "qwen3.8-max-preview",
          fast: false,
          count: 2,
          lastUsedAt: 1,
        },
      ],
      crossagentSelectionUsage: [
        {
          agentKind: "qwen",
          modelId: "qwen3.8-max-preview",
          fast: false,
          count: 1,
          lastUsedAt: 1,
        },
      ],
      crossagentRoutingOverrides: [
        {
          tags: ["review"],
          agentKind: "qwen",
          modelId: "qwen3.8-max-preview",
          updatedAt: 1,
        },
      ],
      hiddenModels: { qwen: ["qwen3.8-max-preview", "qwen3.8-max"] },
    });

    expect(migrated.providerConfigs.qwen?.model).toBe("qwen3.8-max");
    expect(migrated.providerConfigs["claude:qwen"]?.model).toBe("qwen3.8-max-preview");
    expect(migrated.providerModelPreferences).toMatchObject({
      qwen: { "qwen3.8-max": { effort: "xhigh", fast: false } },
      "claude:qwen": { "qwen3.8-max-preview": { effort: "high", fast: true } },
    });
    expect(migrated.commitGenModel).toBe("qwen3.8-max");
    expect(migrated.favoriteModels).toEqual([
      { agentKind: "qwen", modelId: "qwen3.8-max", presentationMode: "gui" },
    ]);
    expect(migrated.recentModels).toEqual([
      { agentKind: "claude:qwen", modelId: "qwen3.8-max-preview", presentationMode: "gui" },
    ]);
    expect(migrated.agentSelectionUsage).toEqual([]);
    expect(migrated.crossagentSelectionUsage).toEqual([]);
    expect(migrated.crossagentRoutingOverrides[0]?.modelId).toBe("qwen3.8-max");
    expect(migrated.hiddenModels.qwen).toEqual(["qwen3.8-max"]);
  });

  it("retires an existing generic Antigravity ACP install while preserving migrated provider settings", () => {
    const legacyKind = "acp-generic:antigravity-acp";
    const legacyId = "antigravity-acp";
    const migrated = normalizeSharedSettings({
      acpRegistryInstalledAgents: {
        "antigravity-acp": {
          id: "antigravity-acp",
          name: "Google Antigravity",
          version: "1.0.0",
          installedAt: "2026-08-01T00:00:00.000Z",
          adapterKind: legacyKind,
          installKind: "generic",
        },
      },
      providerConfigs: {
        [legacyKind]: { model: "gemini" },
        antigravity: { model: "gemini", effort: "medium" },
      },
      providerModelPreferences: {
        [legacyKind]: { gemini: { effort: "high" } },
        antigravity: { agy: { effort: "low" } },
      },
      providerOrder: ["claude", legacyKind, "antigravity"],
      disabledAgents: [legacyKind],
      hiddenModels: { [legacyKind]: ["legacy-model"], antigravity: ["cli-model"] },
      agentSettings: {
        [legacyKind]: { chatSetting: true },
        antigravity: { terminalSetting: "kept" },
      },
      machineSettings: {
        local: {
          providerOrder: [legacyKind, "antigravity"],
          disabledAgents: [legacyKind],
          hiddenModels: { [legacyKind]: ["legacy-hidden"], antigravity: ["cli-hidden"] },
          agentSettings: {
            [legacyKind]: { chatMachine: true },
            antigravity: { terminalMachine: true },
          },
        },
      },
      agentInstances: {
        [legacyId]: {
          id: legacyId,
          driver: "acp-generic",
          displayName: "Google Antigravity",
          enabled: true,
          config: { binary: "antigravity-acp", args: [], cwd: "project", authMode: "none" },
        },
      },
      favoriteModels: [{ agentKind: legacyKind, modelId: "gemini", presentationMode: "gui" }],
      commitGenProvider: legacyKind,
    });

    // The retired artifact leaves nothing behind: no install record, no
    // instance registration, no auto-install opt-out. Chat is the built-in
    // agy acp lane, so only the user-facing kind-keyed settings migrate.
    expect(migrated.acpRegistryInstalledAgents["antigravity-acp"]).toBeUndefined();
    expect(migrated.providerConfigs.antigravity).toMatchObject({
      model: "gemini",
      effort: "medium",
    });
    expect(migrated.providerConfigs[legacyKind]).toBeUndefined();
    expect(migrated.providerModelPreferences.antigravity).toEqual({
      gemini: { effort: "high" },
      agy: { effort: "low" },
    });
    expect(migrated.providerOrder).toEqual(["claude", "antigravity"]);
    // The chat provider's disable must not disable the whole provider: the
    // dead kind's entry is dropped while the CLI surface stays available.
    expect(migrated.disabledAgents).toEqual([]);
    expect(migrated.agentInstances[legacyId]).toBeUndefined();
    expect(migrated.acpRegistryAutoInstallOptOuts).toEqual([]);
    expect(migrated.favoriteModels[0]?.agentKind).toBe("antigravity");
    expect(migrated.commitGenProvider).toBe("antigravity");
    expect(migrated.hiddenModels.antigravity).toEqual(["legacy-model", "cli-model"]);
    expect(migrated.agentSettings.antigravity).toEqual({
      chatSetting: true,
      terminalSetting: "kept",
    });
    expect(migrated.machineSettings.local).toEqual({
      providerOrder: ["antigravity"],
      disabledAgents: [],
      hiddenModels: { antigravity: ["legacy-hidden", "cli-hidden"] },
      agentSettings: {
        antigravity: { chatMachine: true, terminalMachine: true },
      },
    });
  });

  it("drops first-class-rewritten artifact remnants even with no legacy keys left", () => {
    // Users who already ran the intermediate adoption migration carry an
    // install record rewritten to adapterKind antigravity / installKind
    // first-class plus a surviving instance registration — and no legacy
    // kind keys anywhere. The drop must still fire on those remnants alone.
    const migrated = normalizeSharedSettings({
      acpRegistryInstalledAgents: {
        "antigravity-acp": {
          id: "antigravity-acp",
          name: "Google Antigravity",
          version: "1.0.0",
          installedAt: "2026-08-01T00:00:00.000Z",
          adapterKind: "antigravity",
          installKind: "first-class",
        },
      },
      agentInstances: {
        "antigravity-acp": {
          id: "antigravity-acp",
          driver: "acp-generic",
          enabled: false,
          config: { binary: "antigravity-acp", args: [], cwd: "project", authMode: "none" },
        },
      },
      acpRegistryAutoInstallOptOuts: ["antigravity-acp"],
      providerConfigs: { antigravity: { model: "gemini" } },
    });

    expect(migrated.acpRegistryInstalledAgents["antigravity-acp"]).toBeUndefined();
    expect(migrated.agentInstances["antigravity-acp"]).toBeUndefined();
    expect(migrated.acpRegistryAutoInstallOptOuts).toEqual([]);
    expect(migrated.providerConfigs.antigravity).toMatchObject({ model: "gemini" });
  });

  it("normalizes persisted Antigravity ACP model variants", () => {
    const migrated = normalizeSharedSettings({
      providerConfigs: {
        antigravity: { model: "gemini-3-flash-agent" },
      },
      providerModelPreferences: {
        antigravity: {
          "gemini-3-flash-agent": { fast: true },
          "gemini-3.5-flash-low": { fast: false },
          "gemini-3.5-flash-extra-low": {},
        },
      },
      hiddenModels: { antigravity: ["gemini-pro-agent", "gemini-3.1-pro"] },
      favoriteModels: [
        {
          agentKind: "antigravity",
          modelId: "gemini-3.6-flash-medium",
          presentationMode: "gui",
        },
      ],
      agentSelectionUsage: [
        {
          agentKind: "antigravity",
          modelId: "gemini-3-flash-agent",
          count: 1,
          lastUsedAt: 1,
        },
      ],
      commitGenProvider: "antigravity",
      commitGenModel: "gemini-3.1-pro-low",
    });

    expect(migrated.providerConfigs.antigravity).toMatchObject({
      model: "gemini-3.5-flash",
      effort: "High",
    });
    expect(migrated.providerModelPreferences.antigravity).toEqual({
      "gemini-3.5-flash": { effort: "High", fast: true },
      "gemini-3.5-flash-low": { fast: false },
    });
    expect(migrated.hiddenModels.antigravity).toEqual(["gemini-3.1-pro"]);
    expect(migrated.favoriteModels[0]).toMatchObject({
      modelId: "gemini-3.6-flash",
    });
    expect(migrated.agentSelectionUsage[0]).toMatchObject({
      modelId: "gemini-3.5-flash",
      effort: "High",
    });
    expect(migrated.commitGenModel).toBe("gemini-3.1-pro");
    expect(migrated.commitGenEffort).toBe("Low");
  });

  it("does not reinterpret the ambiguous terminal 3.5 Flash Low slug as ACP Medium", () => {
    const terminal = normalizeSharedSettings({
      providerConfigs: {
        antigravity: { model: "gemini-3.5-flash-low", effort: "Low" },
      },
    });
    expect(terminal.providerConfigs.antigravity).toMatchObject({
      model: "gemini-3.5-flash-low",
      effort: "Low",
    });

    const legacyAcp = normalizeSharedSettings({
      providerConfigs: {
        "acp-generic:antigravity-acp": {
          model: "gemini-3.5-flash-low",
        },
      },
    });
    expect(legacyAcp.providerConfigs.antigravity).toMatchObject({
      model: "gemini-3.5-flash",
      effort: "Medium",
    });
  });

  it("migrates a profile whose only legacy remnant is the provider order", () => {
    const migrated = normalizeSharedSettings({
      providerOrder: ["claude", "acp-generic:antigravity-acp"],
    });

    expect(migrated.providerOrder).toEqual(["claude", "antigravity"]);
  });

  it("migrates a profile whose only legacy remnant is a generation provider", () => {
    const migrated = normalizeSharedSettings({
      commitGenProvider: "acp-generic:antigravity-acp",
    });

    expect(migrated.commitGenProvider).toBe("antigravity");
  });

  it("migrates a profile whose only legacy remnant is a hook-support cache entry", () => {
    const entry = {
      agentBinaryVersion: "1.0.0",
      pluginVersion: "0.1.0",
      protocolVersion: 1,
      platform: "win32",
      verifiedAt: "2026-08-01T00:00:00.000Z",
      supportsL1: true,
    };
    const migrated = normalizeSharedSettings({
      agentHookSupport: {
        "acp-generic:antigravity-acp": entry,
        // Environment-scoped cache keys move with the kind.
        "acp-generic:antigravity-acp::wsl::Ubuntu": entry,
      },
    });

    expect(migrated.agentHookSupport.antigravity).toMatchObject({ supportsL1: true });
    expect(migrated.agentHookSupport["antigravity::wsl::Ubuntu"]).toMatchObject({
      supportsL1: true,
    });
    expect(migrated.agentHookSupport["acp-generic:antigravity-acp"]).toBeUndefined();
    expect(migrated.agentHookSupport["acp-generic:antigravity-acp::wsl::Ubuntu"]).toBeUndefined();
  });
});

describe("machine-scoped settings normalization", () => {
  it("defaults pre-machine settings files to today's synced semantics", () => {
    const normalized = normalizeSharedSettings({
      providerOrder: ["claude"],
      agentSettings: { cursor: { structuredRuntime: "sdk" } },
    });
    expect(normalized.machineScopeModes).toEqual({
      providerOrder: "synced",
      hiddenModels: "synced",
      disabledAgents: "synced",
    });
    expect(normalized.machineSettings).toEqual({});
    expect(normalized.providerOrder).toEqual(["claude"]);
  });

  it("drops entries with unparseable machine keys but keeps valid siblings", () => {
    const normalized = normalizeSharedSettings({
      machineSettings: {
        "local/wsl:Ubuntu": { providerOrder: ["codex"] },
        "not-a-machine": { providerOrder: ["claude"] },
        "remote:": { providerOrder: ["claude"] },
        local: { agentSettings: { cursor: { structuredRuntime: "acp" } } },
        "local/wsl:Debian": { providerOrder: "corrupt" },
      },
    });
    expect(normalized.machineSettings).toStrictEqual({
      "local/wsl:Ubuntu": { providerOrder: ["codex"] },
      // Legacy cursor settings migrate to the canonical Grok SDK kind; the
      // retired structuredRuntime carrier is dropped, so the entry is empty.
      local: { agentSettings: { grok: {} } },
    });
  });

  it("recovers an entirely corrupt machineSettings value", () => {
    expect(normalizeSharedSettings({ machineSettings: "garbage" }).machineSettings).toEqual({});
  });
});

describe("canonical AI-utility selection settings", () => {
  const binding = {
    version: 1,
    kind: "family-member",
    owner: { agentKind: "sample-agent", presentationMode: "terminal" },
    model: "member-a",
    inertValues: { effort: "", fast: false },
  } as const;
  const fullSelection = {
    model: "member-a",
    effort: "",
    fast: false,
    thinking: false,
    contextSize: "default",
    selectionBinding: binding,
  };

  it("leaves the seven canonical selections absent from defaults and legacy input", () => {
    for (const key of [
      "commitGenSelection",
      "titleGenSelection",
      "conflictResolverSelection",
      "experimentJudgeSelection",
      "wslCommitGenSelection",
      "wslTitleGenSelection",
      "wslConflictResolverSelection",
    ] as const) {
      expect(Object.hasOwn(defaultSharedSettings, key)).toBe(false);
      expect(Object.hasOwn(normalizeSharedSettings({}), key)).toBe(false);
      expect(Object.hasOwn(normalizeSharedSettings({ commitGenModel: "m" }), key)).toBe(false);
    }
  });

  it("never backfills a canonical object from the legacy scalar siblings", () => {
    const normalized = normalizeSharedSettings({
      commitGenProvider: "claude",
      commitGenModel: "opus",
      commitGenEffort: "high",
      commitGenFast: true,
      wslTitleGenModel: "sonnet",
      experimentJudgeModel: "glm",
    });
    expect(Object.hasOwn(normalized, "commitGenSelection")).toBe(false);
    expect(Object.hasOwn(normalized, "wslTitleGenSelection")).toBe(false);
    expect(Object.hasOwn(normalized, "experimentJudgeSelection")).toBe(false);
    expect(normalized.commitGenProvider).toBe("claude");
    expect(normalized.commitGenModel).toBe("opus");
    expect(normalized.commitGenEffort).toBe("high");
    expect(normalized.commitGenFast).toBe(true);
    expect(normalized.wslTitleGenModel).toBe("sonnet");
    expect(normalized.experimentJudgeModel).toBe("glm");
  });

  it("preserves a present canonical object exactly, including falsy carriers and binding", () => {
    const input = {
      commitGenSelection: structuredClone(fullSelection),
      wslConflictResolverSelection: { model: "" },
    };
    const expected = structuredClone(input);
    const normalized = normalizeSharedSettings(input);
    expect(normalized.commitGenSelection).toStrictEqual(expected.commitGenSelection);
    // Empty model stays the implicit/default convention, never rewritten.
    expect(normalized.wslConflictResolverSelection).toStrictEqual({ model: "" });
    expect(input).toStrictEqual(expected);
  });

  it("keeps absent fields absent while sibling selections are present", () => {
    const normalized = normalizeSharedSettings({ titleGenSelection: { model: "m" } });
    expect(normalized.titleGenSelection).toEqual({ model: "m" });
    for (const key of [
      "commitGenSelection",
      "conflictResolverSelection",
      "experimentJudgeSelection",
      "wslCommitGenSelection",
      "wslTitleGenSelection",
      "wslConflictResolverSelection",
    ] as const) {
      expect(Object.hasOwn(normalized, key)).toBe(false);
    }
  });

  it("drops a present value that fails its schema instead of minting a default", () => {
    const normalized = normalizeSharedSettings({
      commitGenSelection: { model: "m", effort: 5 },
      titleGenSelection: { selectionBinding: { version: 2 } },
    });
    expect(Object.hasOwn(normalized, "commitGenSelection")).toBe(false);
    expect(Object.hasOwn(normalized, "titleGenSelection")).toBe(false);
  });

  it("requires model when the object is present and rejects malformed bindings", () => {
    const normalized = normalizeSharedSettings({ commitGenSelection: {} });
    expect(Object.hasOwn(normalized, "commitGenSelection")).toBe(false);
    const malformed = normalizeSharedSettings({
      commitGenSelection: { ...fullSelection, selectionBinding: { ...binding, version: 2 } },
    });
    expect(Object.hasOwn(malformed, "commitGenSelection")).toBe(false);
    expect(malformed.commitGenModel).toBe("");
  });

  it("round-trips a canonical selection through schema.safeParse with future/unknown rejection", () => {
    const parsed = sharedSettingsSchema.shape.commitGenSelection.safeParse(fullSelection);
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data).toEqual(fullSelection);
    expect(
      sharedSettingsSchema.shape.commitGenSelection.safeParse({
        ...fullSelection,
        futureTopLevel: true,
      }).success,
    ).toBe(false);
  });
});

describe.each(["computerUseLockedUse", "computerUseLockedUseDimDisplay"] as const)("%s", (key) => {
  it("defaults off for settings files written before the field existed", () => {
    const legacy = { ...defaultSharedSettings } as Record<string, unknown>;
    delete legacy[key];
    expect(normalizeSharedSettings(legacy)[key]).toBe(false);
    expect(defaultSharedSettings[key]).toBe(false);
  });

  it("keeps an explicit choice and drops a malformed value", () => {
    expect(normalizeSharedSettings({ ...defaultSharedSettings, [key]: true })[key]).toBe(true);
    expect(normalizeSharedSettings({ ...defaultSharedSettings, [key]: "yes" })[key]).toBe(false);
  });
});

describe("opencode2 -> opencode settings migration", () => {
  it("migrates legacy opencode2 settings across configs, preferences, orders, crews, and selections", () => {
    const legacySelectionBinding = {
      version: 1 as const,
      kind: "family-member" as const,
      owner: { agentKind: "opencode2", presentationMode: "gui" as const },
      model: "opencode-go/deepseek-v4.1-flash",
      inertValues: { effort: "", fast: false },
    };
    const migrated = normalizeSharedSettings({
      providerConfigs: {
        opencode: { model: "opencode/big-pickle" },
        opencode2: {
          model: "opencode-go/deepseek-v4.1-flash",
          selectionBinding: legacySelectionBinding,
        },
      },
      providerModelPreferences: {
        opencode: { "opencode/big-pickle": { effort: "low" } },
        opencode2: { "opencode-go/deepseek-v4.1-flash": { effort: "high" } },
      },
      lastPresentationModeByAgent: { opencode: "terminal", opencode2: "gui" },
      agentSettings: { opencode: { mcpServers: "{}" }, opencode2: {} },
      hiddenModels: { opencode: ["old-hidden"], opencode2: ["v2-hidden"] },
      crossagentHiddenModels: { opencode2: ["ca-hidden"] },
      providerOrder: ["claude", "opencode", "codex", "opencode2"],
      disabledAgents: ["opencode"],
      crossagentPausedProviders: ["opencode"],
      favoriteModels: [
        {
          agentKind: "opencode2",
          modelId: "opencode-go/deepseek-v4.1-flash",
          presentationMode: "gui",
          lastUsedAt: 10,
        },
        {
          agentKind: "opencode",
          modelId: "opencode-go/deepseek-v4.1-flash",
          presentationMode: "gui",
          lastUsedAt: 5,
        },
      ],
      recentModels: [
        { agentKind: "opencode2", modelId: "opencode-go/kimi-k2.5", presentationMode: "terminal" },
      ],
      agentSelectionUsage: [
        { agentKind: "opencode2", modelId: "opencode-go/kimi-k2.5", count: 3, lastUsedAt: 100 },
      ],
      crossagentSelectionUsage: [
        { agentKind: "opencode2", modelId: "opencode-go/kimi-k2.5", count: 2, lastUsedAt: 90 },
      ],
      crossagentRoutingOverrides: [
        {
          tags: ["review"],
          agentKind: "opencode2",
          fallbacks: [{ agentKind: "opencode2", modelId: "opencode/big-pickle" }],
          updatedAt: 10,
        },
      ],
      crews: [
        {
          id: "c1",
          name: "Crew",
          lead: { agentKind: "opencode2", model: "opencode-go/deepseek-v4.1-flash" },
          policy: "crew-only",
          roles: [
            {
              id: "r1",
              label: "Role",
              selection: { agentKind: "opencode2", model: "opencode-go/kimi-k2.5" },
              fallbacks: [{ agentKind: "opencode2", model: "opencode/big-pickle" }],
            },
          ],
        },
      ],
      wslCrews: {
        Ubuntu: [
          {
            id: "c2",
            name: "WSL Crew",
            lead: { agentKind: "opencode2", model: "opencode-go/deepseek-v4.1-flash" },
            policy: "crew-only",
            roles: [
              {
                id: "r1",
                label: "Role",
                selection: { agentKind: "opencode2", model: "opencode-go/kimi-k2.5" },
              },
            ],
          },
        ],
      },
      commitGenProvider: "opencode2",
      commitGenSelection: {
        model: "opencode-go/deepseek-v4.1-flash",
        selectionBinding: legacySelectionBinding,
      },
      titleGenProvider: "opencode2",
      conflictResolverProvider: "opencode2",
      experimentJudgeProvider: "opencode2",
      wslCommitGenProvider: "opencode2",
      wslTitleGenProvider: "opencode2",
      wslConflictResolverProvider: "opencode2",
      machineSettings: {
        local: {
          providerOrder: ["opencode", "opencode2", "claude"],
          disabledAgents: ["opencode"],
          hiddenModels: { opencode2: ["local-hidden"] },
          agentSettings: { opencode: { a: "1" }, opencode2: { b: "2" } },
        },
      },
    });

    expect(migrated.providerConfigs.opencode2).toBeUndefined();
    expect(migrated.providerConfigs.opencode).toEqual({
      model: "opencode-go/deepseek-v4.1-flash",
      selectionBinding: {
        ...legacySelectionBinding,
        owner: { agentKind: "opencode", presentationMode: "gui" },
      },
    });
    expect(migrated.providerModelPreferences.opencode).toEqual({
      "opencode/big-pickle": { effort: "low" },
      "opencode-go/deepseek-v4.1-flash": { effort: "high" },
    });
    expect(migrated.lastPresentationModeByAgent.opencode).toBe("gui");
    expect(migrated.agentSettings.opencode).toEqual({});
    expect(migrated.hiddenModels.opencode).toEqual(["old-hidden", "v2-hidden"]);
    expect(migrated.crossagentHiddenModels.opencode).toEqual(["ca-hidden"]);
    expect(migrated.providerOrder).toEqual(["claude", "codex", "opencode"]);
    expect(migrated.disabledAgents).toEqual([]);
    expect(migrated.crossagentPausedProviders).toEqual([]);
    expect(migrated.favoriteModels).toEqual([
      {
        agentKind: "opencode",
        modelId: "opencode-go/deepseek-v4.1-flash",
        presentationMode: "gui",
        lastUsedAt: 10,
      },
    ]);
    expect(migrated.recentModels[0]?.agentKind).toBe("opencode");
    expect(migrated.agentSelectionUsage[0]?.agentKind).toBe("opencode");
    expect(migrated.crossagentSelectionUsage[0]?.agentKind).toBe("opencode");
    expect(migrated.crossagentRoutingOverrides[0]).toMatchObject({
      agentKind: "opencode",
      fallbacks: [{ agentKind: "opencode", modelId: "opencode/big-pickle" }],
    });
    expect(migrated.crews[0]?.lead.agentKind).toBe("opencode");
    expect(migrated.crews[0]?.roles[0]?.selection.agentKind).toBe("opencode");
    expect(migrated.crews[0]?.roles[0]?.fallbacks?.[0]?.agentKind).toBe("opencode");
    expect(migrated.wslCrews.Ubuntu?.[0]?.lead.agentKind).toBe("opencode");
    expect(migrated.commitGenProvider).toBe("opencode");
    expect(migrated.commitGenSelection).toStrictEqual({
      model: "opencode-go/deepseek-v4.1-flash",
      selectionBinding: {
        version: 1,
        kind: "family-member",
        owner: { agentKind: "opencode", presentationMode: "gui" },
        model: "opencode-go/deepseek-v4.1-flash",
        inertValues: { effort: "", fast: false },
      },
    });
    expect(migrated.titleGenProvider).toBe("opencode");
    expect(migrated.conflictResolverProvider).toBe("opencode");
    expect(migrated.experimentJudgeProvider).toBe("opencode");
    expect(migrated.wslCommitGenProvider).toBe("opencode");
    expect(migrated.wslTitleGenProvider).toBe("opencode");
    expect(migrated.wslConflictResolverProvider).toBe("opencode");
    expect(migrated.machineSettings.local).toEqual({
      providerOrder: ["opencode", "claude"],
      disabledAgents: [],
      hiddenModels: { opencode: ["local-hidden"] },
      agentSettings: { opencode: { b: "2" } },
    });
  });

  it("preserves an explicit opencode2 disable and leaves standalone opencode disables untouched", () => {
    expect(
      normalizeSharedSettings({
        disabledAgents: ["opencode", "opencode2"],
        crossagentPausedProviders: ["opencode2"],
      }),
    ).toMatchObject({
      disabledAgents: ["opencode"],
      crossagentPausedProviders: ["opencode"],
    });

    expect(
      normalizeSharedSettings({
        disabledAgents: ["opencode"],
      }).disabledAgents,
    ).toEqual(["opencode"]);
  });

  it("persists utility model/effort normalization and migrates wslCrews + utility selection bindings across Antigravity ACP reload", () => {
    const raw = {
      commitGenProvider: "acp-generic:antigravity-acp",
      commitGenModel: "gemini-3.5-flash-low",
      commitGenEffort: "",
      commitGenSelection: {
        model: "gemini-3.5-flash",
        effort: "Medium",
        selectionBinding: {
          version: 1,
          kind: "family-member",
          owner: { agentKind: "acp-generic:antigravity-acp", presentationMode: "gui" },
          model: "gemini-3.5-flash",
          inertValues: { effort: "Medium" },
        },
      },
      wslCrews: {
        Ubuntu: [
          {
            id: "crew-wsl-1",
            name: "WSL Crew",
            policy: "crew-only",
            lead: {
              agentKind: "acp-generic:antigravity-acp",
              model: "gemini-3.5-flash-low",
            },
            roles: [
              {
                id: "role-1",
                label: "Reviewer",
                selection: {
                  agentKind: "acp-generic:antigravity-acp",
                  model: "gemini-3.5-flash-low",
                },
              },
            ],
          },
        ],
      },
    };
    const first = normalizeSharedSettingsState(raw);
    expect(first.acpAliasMigrated).toBe(true);
    expect(first.settings.commitGenProvider).toBe("antigravity");
    expect(first.settings.commitGenModel).toBe("gemini-3.5-flash");
    expect(first.settings.commitGenEffort).toBe("Medium");
    expect(first.settings.commitGenSelection?.selectionBinding?.owner.agentKind).toBe(
      "antigravity",
    );
    expect(first.settings.wslCrews.Ubuntu?.[0]?.lead).toMatchObject({
      agentKind: "antigravity",
      model: "gemini-3.5-flash",
      effort: "Medium",
    });

    // Simulate persistAcpRegistrySettingsMigrations overlay onto raw JSON, then reload.
    const persisted = { ...raw, ...pickAntigravityAcpAliasMigratedFields(first.settings) };
    const second = normalizeSharedSettingsState(persisted);
    expect(second.acpAliasMigrated).toBe(false);
    expect(second.settings.commitGenProvider).toBe("antigravity");
    expect(second.settings.commitGenModel).toBe("gemini-3.5-flash");
    expect(second.settings.commitGenEffort).toBe("Medium");
    expect(second.settings.commitGenSelection?.selectionBinding?.owner.agentKind).toBe(
      "antigravity",
    );
    expect(second.settings.wslCrews.Ubuntu?.[0]?.lead).toMatchObject({
      agentKind: "antigravity",
      model: "gemini-3.5-flash",
      effort: "Medium",
    });
  });
});

describe("host settings keys", () => {
  it("lists every shared setting, so the host can refuse unknown ones", () => {
    expect(hostSettingsKeys).toEqual(Object.keys(sharedSettingsSchema.shape).sort());
  });
});

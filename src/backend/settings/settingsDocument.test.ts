import { describe, expect, it } from "vitest";
import { defaultSharedSettings } from "@/shared/settings";
import {
  SETTINGS_DOCUMENT_BASE_VERSION,
  SETTINGS_DOCUMENT_CREWS_VERSION,
  SETTINGS_DOCUMENT_VERSION,
  SETTINGS_DOCUMENT_VERSION_KEY,
  SettingsDocumentError,
  decodeSettingsDocument,
  rawSettingsDocumentForDisk,
  settingsDocumentVersionFor,
} from "./settingsDocument";

describe("settings document migration", () => {
  it("adds native voice defaults while preserving legacy audio choices", () => {
    const document = decodeSettingsDocument({
      $poracodeSettingsVersion: 3,
      audio: {
        showVoiceInputButton: false,
        microphoneDeviceId: "mic-1",
        transcriptionLanguage: "de",
        transcriptionModel: "base",
        useWebGpu: false,
      },
    });
    expect(document.settings.audio).toEqual({
      showVoiceInputButton: false,
      microphoneDeviceId: "mic-1",
      transcriptionLanguage: "de",
      transcriptionModel: "base",
      transcriptionBackend: "transformers",
      hexModel: "parakeet_v3",
      useWebGpu: false,
    });
  });

  it.each([1, 2])(
    "preserves v%s sidebar preferences and history-related settings on upgrade",
    (version) => {
      const saved = {
        $poracodeSettingsVersion: version,
        sidebarShortcutOrder: ["schedules", "githubActions", "pullRequests"],
        sidebarHiddenShortcuts: ["schedules"],
        autoArchiveDoneAfterDays: 14,
        futureSetting: { keep: true },
      };
      const document = decodeSettingsDocument(saved);
      expect(document.settings).toMatchObject({
        sidebarShortcutOrder: saved.sidebarShortcutOrder,
        sidebarHiddenShortcuts: saved.sidebarHiddenShortcuts,
        autoArchiveDoneAfterDays: 14,
      });
      expect(document.raw.futureSetting).toEqual({ keep: true });
    },
  );

  it("round-trips v3 settings shortcuts including stale provider IDs", () => {
    const saved = {
      $poracodeSettingsVersion: 3,
      sidebarShortcutOrder: [
        "settings:profile",
        "settings:agents:uninstalled",
        "schedules",
        "pullRequests",
        "githubActions",
      ],
      sidebarHiddenShortcuts: ["githubActions", "settings:agents:uninstalled"],
    };
    expect(decodeSettingsDocument(saved).settings).toMatchObject({
      sidebarShortcutOrder: saved.sidebarShortcutOrder,
      sidebarHiddenShortcuts: saved.sidebarHiddenShortcuts,
    });
    expect(() => decodeSettingsDocument({ $poracodeSettingsVersion: 6 })).toThrow(
      SettingsDocumentError,
    );
  });
  it.each([{}, { $poracodeSettingsVersion: 1 }])(
    "defaults the font in legacy settings without changing existing sizes: %j",
    (version) => {
      const document = decodeSettingsDocument({
        ...version,
        agentTerminalFontSize: 15,
        terminalPanelFontSize: 11,
      });
      expect(document.settings).toMatchObject({
        terminalFontFamily: "",
        agentTerminalFontSize: 15,
        terminalPanelFontSize: 11,
      });
    },
  );

  it("round-trips an installed or missing font and rejects invalid family values", () => {
    expect(
      decodeSettingsDocument({ terminalFontFamily: 'Saved "Mono"' }).settings.terminalFontFamily,
    ).toBe('Saved "Mono"');
    for (const terminalFontFamily of [null, 123, "bad\nname", "x".repeat(257)]) {
      expect(() => decodeSettingsDocument({ terminalFontFamily })).toThrow(SettingsDocumentError);
    }
  });

  it("defaults usageDisplayMode in legacy documents, round-trips remaining, and rejects invalid values", () => {
    for (const version of [{}, { $poracodeSettingsVersion: 1 }]) {
      expect(
        decodeSettingsDocument({ ...version, themeMode: "dark" }).settings.usageDisplayMode,
      ).toBe("used");
    }
    expect(
      decodeSettingsDocument({ usageDisplayMode: "remaining" }).settings.usageDisplayMode,
    ).toBe("remaining");
    for (const usageDisplayMode of [null, 123, "invalid"]) {
      expect(() => decodeSettingsDocument({ usageDisplayMode })).toThrow(SettingsDocumentError);
    }
  });

  it("defaults colorfulProjectBadges in legacy documents, round-trips true at V3, and rejects invalid values", () => {
    for (const version of [{}, { $poracodeSettingsVersion: 1 }]) {
      expect(
        decodeSettingsDocument({ ...version, themeMode: "dark" }).settings.colorfulProjectBadges,
      ).toBe(false);
    }
    const enabled = decodeSettingsDocument({ colorfulProjectBadges: true });
    expect(enabled.settings.colorfulProjectBadges).toBe(true);
    expect(settingsDocumentVersionFor(enabled.settings)).toBe(SETTINGS_DOCUMENT_BASE_VERSION);
    for (const colorfulProjectBadges of [null, 123, "true"]) {
      expect(() => decodeSettingsDocument({ colorfulProjectBadges })).toThrow(
        SettingsDocumentError,
      );
    }
  });

  it("keeps defaultless utility selections absent in legacy documents and preserves present tuples", () => {
    const fields = [
      "commitGenSelection",
      "titleGenSelection",
      "conflictResolverSelection",
      "experimentJudgeSelection",
      "wslCommitGenSelection",
      "wslTitleGenSelection",
      "wslConflictResolverSelection",
    ] as const;
    const absent = decodeSettingsDocument({ themeMode: "dark" });
    for (const field of fields) {
      expect(Object.hasOwn(absent.settings, field)).toBe(false);
      expect(Object.hasOwn(absent.raw, field)).toBe(false);
    }
    const selection = {
      model: "fixture-model",
      effort: "",
      fast: false,
      thinking: false,
      contextSize: "",
    };
    const present = decodeSettingsDocument(
      Object.fromEntries(fields.map((field) => [field, selection])),
    );
    for (const field of fields) {
      expect(present.settings[field]).toEqual(selection);
      expect(present.raw[field]).toEqual(selection);
    }
  });

  it("migrates valid legacy fields before filling canonical defaults and retains unknown values", () => {
    const document = decodeSettingsDocument({
      prAutoMergeDefault: true,
      remoteAccessPreventSleep: true,
      futureField: { sealed: "lc-safe:v1:untouched" },
    });
    expect(document.settings).toMatchObject({
      prAutomationDefault: "merge",
      preventSleepWhen: ["working", "remote-access"],
      preventScreenLockWhen: [],
    });
    expect(document.raw).toMatchObject({
      prAutomationDefault: "merge",
      preventSleepWhen: ["working", "remote-access"],
      futureField: { sealed: "lc-safe:v1:untouched" },
    });
    expect(document.settings).not.toHaveProperty("futureField");
  });

  // Previous released shape: the single `preventSleep` enum, no condition lists.
  it.each([
    ["while-working", ["working"]],
    ["while-remote-access", ["working", "remote-access"]],
    ["always", ["always"]],
  ] as const)(
    "migrates a pre-upgrade preventSleep %s document and keeps it readable by older apps",
    (preventSleep, expected) => {
      const document = decodeSettingsDocument({
        [SETTINGS_DOCUMENT_VERSION_KEY]: 3,
        preventSleep,
        themeMode: "dark",
      });
      expect(document.settings.preventSleepWhen).toEqual(expected);
      expect(document.settings.preventScreenLockWhen).toEqual([]);
      expect(document.settings).not.toHaveProperty("preventSleep");
      // The legacy key stays in the persisted document, so an older app that
      // reads a newer file still finds a value valid in its schema.
      expect(document.raw).toMatchObject({ preventSleep, preventSleepWhen: expected });
    },
  );

  it("keeps stored keep-awake condition lists over the legacy enum", () => {
    const document = decodeSettingsDocument({
      preventSleep: "always",
      preventSleepWhen: [],
      preventScreenLockWhen: ["computer-use"],
    });
    expect(document.settings).toMatchObject({
      preventSleepWhen: [],
      preventScreenLockWhen: ["computer-use"],
    });
    expect(() => decodeSettingsDocument({ preventScreenLockWhen: ["sometimes"] })).toThrow(
      "invalid preventScreenLockWhen",
    );
  });

  it("accepts the documented legacy URL migration without losing future server fields", () => {
    const server = {
      id: "fixture",
      name: "fixture",
      enabled: true,
      description: "",
      timeoutMs: 30_000,
      transport: {
        type: "http",
        url: "https://user:secret@example.test/mcp#fragment",
        headers: {},
        futureTransport: "keep",
      },
      futureServer: "keep",
    };
    const document = decodeSettingsDocument({ mcpServers: [server] });
    expect(document.raw.mcpServers).toEqual([
      { ...server, transport: { ...server.transport, url: "https://example.test/mcp" } },
    ]);
    expect(JSON.stringify(document.settings.mcpServers)).not.toContain("future");
  });

  it("retains reserved unknown JSON keys without using them as object prototypes", () => {
    const document = decodeSettingsDocument(
      JSON.parse('{"browser":{"__proto__":{"future":true}},"__proto__":{"futureRoot":true}}'),
    );
    expect(Object.hasOwn(document.raw, "__proto__")).toBe(true);
    expect(JSON.stringify(document.raw)).toContain('"__proto__":{"futureRoot":true}');
    expect(Object.getPrototypeOf(document.raw)).toBe(Object.prototype);
    expect(JSON.stringify(document.settings)).not.toContain("future");
  });

  it("retains reserved unknown keys through legacy URL preprocessing", () => {
    const raw = JSON.parse(
      '{"__proto__":{"futureRoot":true},"mcpServers":[{"id":"fixture","name":"fixture","enabled":true,"description":"","timeoutMs":30000,"__proto__":{"futureServer":true},"transport":{"type":"http","url":"https://user:secret@example.test/mcp","headers":{},"__proto__":{"futureTransport":true}}}]}',
    );
    const document = decodeSettingsDocument(raw);
    expect(JSON.stringify(document.raw)).toContain('"__proto__":{"futureRoot":true}');
    expect(JSON.stringify(document.raw.mcpServers)).toContain('"__proto__":{"futureServer":true}');
    expect(JSON.stringify(document.raw.mcpServers)).toContain(
      '"__proto__":{"futureTransport":true}',
    );
    expect(JSON.stringify(document.settings)).not.toContain("future");
  });

  it("round-trips a written delta-map record instead of merging the default keys into it", () => {
    // A whole-field replacement (a remote `POST /api/settings` burst write) must
    // read back as the issued value: decode must not key-fill the default
    // exclusions into a stored record, or the settings CAS persists a chimera.
    const written = { "n2-burst-c01-1789545605159": true };
    const document = decodeSettingsDocument({ searchExclude: written });
    expect(document.settings.searchExclude).toEqual(written);
    expect(document.raw.searchExclude).toEqual(written);

    // Absence still fills the whole default map.
    const absent = decodeSettingsDocument({});
    expect(absent.settings.searchExclude).toEqual(defaultSharedSettings.searchExclude);
  });

  it("fills absent host resource admission keys for a valid partial object", () => {
    const document = decodeSettingsDocument({
      hostResourceAdmission: { maxActiveAgentSessions: 8 },
    });
    expect(document.settings.hostResourceAdmission).toEqual({
      maxActiveAgentSessions: 8,
      maxActiveTerminalShells: 0,
      maxActiveGenerationHelpers: 0,
    });
    // The filled document keeps the same shape a later write will store.
    expect(document.raw.hostResourceAdmission).toEqual({
      maxActiveAgentSessions: 8,
      maxActiveTerminalShells: 0,
      maxActiveGenerationHelpers: 0,
    });
  });

  it("keeps unknown host resource admission sub-keys byte-wise for newer writers", () => {
    const document = decodeSettingsDocument({
      hostResourceAdmission: {
        maxActiveAgentSessions: 4,
        maxActiveTerminalShells: 2,
        maxActiveGenerationHelpers: 1,
        futureClass: 9,
      },
    });
    expect(document.settings.hostResourceAdmission).toEqual({
      maxActiveAgentSessions: 4,
      maxActiveTerminalShells: 2,
      maxActiveGenerationHelpers: 1,
    });
    expect(document.raw.hostResourceAdmission).toEqual({
      maxActiveAgentSessions: 4,
      maxActiveTerminalShells: 2,
      maxActiveGenerationHelpers: 1,
      futureClass: 9,
    });
  });

  it("accepts safe integers with no arbitrary ceiling", () => {
    const document = decodeSettingsDocument({
      hostResourceAdmission: {
        maxActiveAgentSessions: Number.MAX_SAFE_INTEGER,
        maxActiveTerminalShells: 512,
        maxActiveGenerationHelpers: 512,
      },
    });
    expect(document.settings.hostResourceAdmission.maxActiveAgentSessions).toBe(
      Number.MAX_SAFE_INTEGER,
    );
  });

  it("refuses a present invalid admission value instead of repairing it", () => {
    const invalidAdmissions: unknown[] = [
      { maxActiveAgentSessions: -1, maxActiveTerminalShells: 0, maxActiveGenerationHelpers: 0 },
      { maxActiveAgentSessions: 1.5, maxActiveTerminalShells: 0, maxActiveGenerationHelpers: 0 },
      {
        maxActiveAgentSessions: Number.MAX_SAFE_INTEGER + 1,
        maxActiveTerminalShells: 0,
        maxActiveGenerationHelpers: 0,
      },
      { maxActiveAgentSessions: "4", maxActiveTerminalShells: 0, maxActiveGenerationHelpers: 0 },
      { maxActiveAgentSessions: null, maxActiveTerminalShells: 0, maxActiveGenerationHelpers: 0 },
      { maxActiveAgentSessions: 0, maxActiveTerminalShells: "0", maxActiveGenerationHelpers: 0 },
      { maxActiveAgentSessions: 0, maxActiveTerminalShells: 0, maxActiveGenerationHelpers: -0.5 },
    ];
    for (const hostResourceAdmission of invalidAdmissions) {
      expect(() => decodeSettingsDocument({ hostResourceAdmission })).toThrow(
        SettingsDocumentError,
      );
    }
  });

  it("keeps the transitional defaults for legacy documents without the field", () => {
    const document = decodeSettingsDocument({ themeMode: "dark" });
    expect(document.settings.hostResourceAdmission).toEqual({
      maxActiveAgentSessions: 0,
      maxActiveTerminalShells: 0,
      maxActiveGenerationHelpers: 0,
    });
  });
});

describe("settings document versions", () => {
  const selection = { agentKind: "codex", model: "gpt-5.5" };
  const role = (index: number, parallel?: number) => ({
    id: `role-${index}`,
    label: `Role ${index}`,
    selection,
    ...(parallel === undefined ? {} : { parallel }),
  });
  const crew = (index: number, roles = [role(0)]) => ({
    id: `crew-${index}`,
    name: `Crew ${index}`,
    lead: selection,
    policy: "crew-only" as const,
    roles,
  });
  const atLegacyLimits = () =>
    Array.from({ length: 24 }, (_unused, index) =>
      crew(
        index,
        Array.from({ length: 6 }, (_unusedRole, roleIndex) => role(roleIndex, 4)),
      ),
    );
  const overLimitLists = {
    "25 crews": [...atLegacyLimits(), crew(24)],
    "7 roles": [
      crew(
        0,
        Array.from({ length: 7 }, (_, index) => role(index)),
      ),
    ],
    "parallel 5": [crew(0, [role(0, 5)])],
  };

  it("accepts a v4 or v5 document and refuses v6 as unsupported", () => {
    expect(decodeSettingsDocument({ [SETTINGS_DOCUMENT_VERSION_KEY]: 4 }).settings.crews).toEqual(
      [],
    );
    expect(decodeSettingsDocument({ [SETTINGS_DOCUMENT_VERSION_KEY]: 5 }).settings.crews).toEqual(
      [],
    );
    expect(SETTINGS_DOCUMENT_VERSION).toBe(5);
    expect(SETTINGS_DOCUMENT_CREWS_VERSION).toBe(4);
    expect(SETTINGS_DOCUMENT_BASE_VERSION).toBe(3);
    expect(() => decodeSettingsDocument({ [SETTINGS_DOCUMENT_VERSION_KEY]: 6 })).toThrow(
      expect.objectContaining({ kind: "unsupported" }),
    );
  });

  it("keeps the base version within the pre-v16 limits and bumps it beyond them", () => {
    const within = decodeSettingsDocument({ crews: atLegacyLimits() }).settings;
    expect(settingsDocumentVersionFor(within)).toBe(3);
    for (const crews of Object.values(overLimitLists)) {
      expect(settingsDocumentVersionFor(decodeSettingsDocument({ crews }).settings)).toBe(4);
      expect(
        settingsDocumentVersionFor(
          decodeSettingsDocument({ wslCrews: { Ubuntu: crews } }).settings,
        ),
      ).toBe(4);
    }
    // Each WSL list is checked on its own, so many short lists stay at v3.
    const perDistro = Object.fromEntries(
      Array.from({ length: 3 }, (_, index) => [`distro-${index}`, atLegacyLimits()]),
    );
    expect(
      settingsDocumentVersionFor(decodeSettingsDocument({ wslCrews: perDistro }).settings),
    ).toBe(3);
  });

  // `origin/master` (the previous app) accepts exactly these versions and throws
  // "unsupported" for anything else, and its crew schema rejects the lists above as
  // corrupt. An over-limit document therefore has to carry a version outside the
  // set so the previous app refuses it without rewriting instead.
  it("stamps an over-limit document outside the versions the previous reader accepts", () => {
    const previousReaderVersions: readonly number[] = [1, 2, 3];
    expect(previousReaderVersions).toContain(SETTINGS_DOCUMENT_BASE_VERSION);
    for (const crews of Object.values(overLimitLists)) {
      const version = settingsDocumentVersionFor(decodeSettingsDocument({ crews }).settings);
      expect(previousReaderVersions).not.toContain(version);
    }
  });

  it("decodes a v3 document written by the previous app and keeps it at v3", () => {
    const document = decodeSettingsDocument({
      [SETTINGS_DOCUMENT_VERSION_KEY]: 3,
      crews: atLegacyLimits(),
      themeMode: "dark",
    });
    expect(document.settings.crews).toHaveLength(24);
    expect(settingsDocumentVersionFor(document.settings)).toBe(3);
  });

  it("keeps legacy 11-kind threadDocksOrder at v3/v4 on disk and stamps v5 only for custom split placement", () => {
    const legacy11Order = [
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
    ];
    const v3Doc = decodeSettingsDocument({
      [SETTINGS_DOCUMENT_VERSION_KEY]: 3,
      threadDocksOrder: legacy11Order,
    });
    expect(v3Doc.settings.threadDocksOrder).toEqual([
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
      "info",
      "context",
      "usage",
    ]);
    expect(settingsDocumentVersionFor(v3Doc.settings)).toBe(3);
    const v3Disk = rawSettingsDocumentForDisk(v3Doc);
    expect(v3Disk[SETTINGS_DOCUMENT_VERSION_KEY]).toBe(3);
    expect(v3Disk.threadDocksOrder).toEqual(legacy11Order);

    const v4Doc = decodeSettingsDocument({
      [SETTINGS_DOCUMENT_VERSION_KEY]: 4,
      crews: overLimitLists["25 crews"],
      threadDocksOrder: legacy11Order,
    });
    expect(settingsDocumentVersionFor(v4Doc.settings)).toBe(4);
    expect(rawSettingsDocumentForDisk(v4Doc)[SETTINGS_DOCUMENT_VERSION_KEY]).toBe(4);
    expect(rawSettingsDocumentForDisk(v4Doc).threadDocksOrder).toEqual(legacy11Order);

    const customOrder = [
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
    ];
    const v5Doc = decodeSettingsDocument({
      [SETTINGS_DOCUMENT_VERSION_KEY]: 5,
      threadDocksOrder: customOrder,
    });
    expect(settingsDocumentVersionFor(v5Doc.settings)).toBe(5);
    const v5Disk = rawSettingsDocumentForDisk(v5Doc);
    expect(v5Disk[SETTINGS_DOCUMENT_VERSION_KEY]).toBe(5);
    expect(v5Disk.threadDocksOrder).toEqual(customOrder);
  });
});

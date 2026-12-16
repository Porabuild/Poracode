import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_INSTANCE_REMOVAL_FIELDS,
  removeAgentInstanceSettings,
} from "@/shared/agentInstanceSettings";
import {
  defaultSharedSettings,
  type SharedSettings,
  type SharedSettingsInput,
} from "@/shared/settings";
import {
  SETTINGS_MISSING_REVISION,
  settingsSubjectId,
  type SettingsSubject,
} from "@/shared/settingsTransactions";
import { SettingsAuthority } from "./SettingsAuthority";
import { SettingsCompatWriter } from "./settingsCompatWrites";
import { configureSettingsTestManagedHost } from "./settingsAuthority.testFixtures";

vi.mock("@/host/db/asyncWrites", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/host/db/asyncWrites")>();
  const fixture = await import("./settingsTestManagedHost");
  return {
    ...actual,
    getAsyncDatabaseWrites: () =>
      fixture.getSettingsTestAsyncDatabaseWrites(
        actual.getAsyncDatabaseWrites() as never,
      ) as ReturnType<typeof actual.getAsyncDatabaseWrites>,
  };
});
vi.mock("@/host/managedHost", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/host/managedHost")>();
  const fixture = await import("./settingsTestManagedHost");
  return { ...actual, bindManagedHost: fixture.bindSettingsTestManagedHost };
});

describe("settings compat and trusted writes", () => {
  let root: string;
  let settingsPath: string;
  let active: boolean;
  let generation: string;
  const authorities: SettingsAuthority[] = [];

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "settings-compat-"));
    settingsPath = join(root, "settings.json");
    configureSettingsTestManagedHost(root);
    active = true;
    generation = randomUUID();
  });
  afterEach(async () => {
    await Promise.all(authorities.splice(0).map((authority) => authority.close()));
    await rm(root, { recursive: true, force: true });
  });

  async function open(initial?: Partial<SharedSettings>) {
    if (initial)
      await writeFile(settingsPath, JSON.stringify({ ...defaultSharedSettings, ...initial }));
    const authority = await SettingsAuthority.open({
      // Explicit unit admission stub; this suite does not qualify SQLite preparation.
      assertPreparedDatabaseForWrite: () => {},
      lease: {
        paths: { dataRoot: root },
        generation,
        assertActive: (expected) => {
          if (!active || expected !== generation) throw new Error("Fixture lease is inactive");
        },
      },
    });
    authorities.push(authority);
    return { authority, writes: new SettingsCompatWriter(authority) };
  }

  const usage: SettingsSubject = { kind: "field", field: "crossagentSelectionUsage" };
  const optionalSelections = [
    "commitGenSelection",
    "titleGenSelection",
    "conflictResolverSelection",
    "experimentJudgeSelection",
    "wslCommitGenSelection",
    "wslTitleGenSelection",
    "wslConflictResolverSelection",
  ] as const;
  const selection = {
    model: "fixture-member",
    effort: "",
    fast: false,
    thinking: false,
    contextSize: "default",
    selectionBinding: {
      version: 1 as const,
      kind: "family-member" as const,
      owner: { agentKind: "fixture-agent", presentationMode: "terminal" as const },
      model: "fixture-member",
      inertValues: { effort: "", fast: false, thinking: false, contextSize: "default" },
    },
  };

  it.each(optionalSelections)(
    "saves an initially absent %s through a compat patch",
    async (field) => {
      const { authority, writes } = await open();
      const subject = { kind: "field", field } as const;
      expect(Object.hasOwn(authority.readSettings(), field)).toBe(false);
      expect(authority.snapshot([subject]).revisions[settingsSubjectId(subject)]).toBe(
        SETTINGS_MISSING_REVISION,
      );
      await writes.commitCompatPatch({ [field]: selection });
      expect(authority.readSettings()[field]).toEqual(selection);
      expect(JSON.parse(await readFile(settingsPath, "utf8"))[field]).toEqual(selection);
      const sequence = authority.snapshot().sequence;
      await writes.commitCompatPatch({ [field]: selection });
      expect(authority.snapshot().sequence).toBe(sequence);
    },
  );

  it("saves a new optional selection from a full snapshot without losing other fields", async () => {
    const { authority, writes } = await open({ themeMode: "dark" });
    await writes.commitCompatSnapshot({
      ...authority.readSettings(),
      titleGenSelection: selection,
    });
    expect(authority.readSettings().titleGenSelection).toEqual(selection);
    expect(authority.readSettings().themeMode).toBe("dark");
  });

  it.each(optionalSelections)(
    "clears %s through an explicit field edit and restores its missing revision",
    async (field) => {
      const { authority, writes } = await open({ [field]: selection });
      const subject = { kind: "field", field } as const;
      await expect(writes.editSettingsField(field, () => undefined)).resolves.toMatchObject({
        status: "committed",
      });
      expect(Object.hasOwn(authority.readSettings(), field)).toBe(false);
      expect(Object.hasOwn(JSON.parse(await readFile(settingsPath, "utf8")), field)).toBe(false);
      expect(authority.snapshot([subject]).revisions[settingsSubjectId(subject)]).toBe(
        SETTINGS_MISSING_REVISION,
      );
      await writes.commitCompatPatch({ [field]: selection });
      expect(authority.readSettings()[field]).toEqual(selection);
    },
  );

  async function commitField(
    authority: SettingsAuthority,
    subject: SettingsSubject,
    value: unknown,
  ): Promise<void> {
    const snapshot = authority.snapshot([subject]);
    const result = await authority.mutate(
      {
        version: 1,
        authorityId: snapshot.authorityId,
        edits: [
          {
            subject,
            expectedRevision: snapshot.revisions[settingsSubjectId(subject)]!,
            ...(value === undefined
              ? { operation: "delete" as const }
              : { operation: "set" as const, value: value as never }),
          },
        ],
      },
      () => true,
    );
    expect(result.status).toBe("committed");
  }

  it("keeps a concurrent field change when committing a stale whole snapshot", async () => {
    const { authority, writes } = await open({ themeMode: "dark" });
    const stale = structuredClone(authority.readSettings());
    // Another writer commits while the renderer prepared its snapshot.
    const concurrentUsage: SharedSettings["crossagentSelectionUsage"] = [
      {
        agentKind: "fixture-agent",
        modelId: "small",
        fast: false,
        count: 2,
        lastUsedAt: 1,
        tags: ["review"],
      },
    ];
    await commitField(authority, usage, structuredClone(concurrentUsage));

    const result = await writes.commitCompatSnapshot({ ...stale, themeMode: "light" });

    expect(result.themeMode).toBe("light");
    expect(result.crossagentSelectionUsage).toStrictEqual(concurrentUsage);
    const persisted = JSON.parse(await readFile(settingsPath, "utf8"));
    expect(persisted.$poracodeSettingsVersion).toBe(3);
    expect(persisted.crossagentSelectionUsage).toStrictEqual(concurrentUsage);
  });

  it("applies only patch keys and never reverts concurrent edits to other fields", async () => {
    const { authority, writes } = await open({ themeMode: "dark" });
    const concurrentUsage: SharedSettings["crossagentSelectionUsage"] = [
      {
        agentKind: "fixture-agent",
        modelId: "small",
        fast: false,
        count: 1,
        lastUsedAt: 1,
      },
    ];
    await commitField(authority, usage, structuredClone(concurrentUsage));

    const result = await writes.commitCompatPatch({ themeMode: "light", guiChatFontSize: 14 });

    expect(result.themeMode).toBe("light");
    expect(result.guiChatFontSize).toBe(14);
    expect(result.crossagentSelectionUsage).toStrictEqual(concurrentUsage);
    const persisted = JSON.parse(await readFile(settingsPath, "utf8"));
    expect(persisted.crossagentSelectionUsage).toStrictEqual(concurrentUsage);
  });

  it("rebases a trusted owner-managed field edit after a revision race", async () => {
    const { authority, writes } = await open();
    // The first attempt reads a revision that a concurrent writer has already
    // replaced; the authority refuses it and the bounded rebase re-derives.
    const realSnapshot = authority.snapshot.bind(authority);
    const staleRevision = `s1:${"ab".repeat(32)}`;
    let attempts = 0;
    vi.spyOn(authority, "snapshot").mockImplementation((subjects) => {
      const snapshot = realSnapshot(subjects);
      if (attempts++ === 0)
        return {
          ...snapshot,
          revisions: { ...snapshot.revisions, [settingsSubjectId(usage)]: staleRevision },
        };
      return snapshot;
    });
    const result = await writes.editSettingsField("crossagentSelectionUsage", (current) => [
      ...current.crossagentSelectionUsage,
      {
        agentKind: "fixture-agent",
        modelId: "small",
        fast: false,
        count: 1,
        lastUsedAt: 1,
      },
    ]);
    expect(result.status).toBe("committed");
    expect(attempts).toBeGreaterThanOrEqual(2);
    expect(authority.readSettings()).toMatchObject({
      crossagentSelectionUsage: [{ count: 1 }],
    });
  });

  it("reports a persistent conflict instead of overwriting the concurrent writer", async () => {
    const { authority, writes } = await open();
    // Every attempt reads a stale revision, so the bounded rebase must give up
    // with the explicit conflict rather than clobber the subject.
    const realSnapshot = authority.snapshot.bind(authority);
    const staleRevision = `s1:${"cd".repeat(32)}`;
    vi.spyOn(authority, "snapshot").mockImplementation((subjects) => {
      const snapshot = realSnapshot(subjects);
      return {
        ...snapshot,
        revisions: { ...snapshot.revisions, [settingsSubjectId(usage)]: staleRevision },
      };
    });
    await expect(
      writes.editSettingsField("crossagentSelectionUsage", () => []),
    ).resolves.toMatchObject({ status: "conflict", reason: "revision-changed" });
    expect(authority.snapshot().sequence).toBe(0);
  });

  it("recomputes coupled fields after a real competing commit, preserving the new neighboring value", async () => {
    const { authority, writes } = await open({
      hiddenModels: { removed: ["old"], neighbor: ["old"] },
      providerOrder: ["removed", "neighbor"],
    });
    const realMutate = authority.mutate.bind(authority);
    let first = true;
    const mutate = vi.spyOn(authority, "mutate").mockImplementation(async (...args) => {
      if (first) {
        first = false;
        const subject = { kind: "field", field: "hiddenModels" } as const;
        const snapshot = authority.snapshot([subject]);
        await realMutate(
          {
            version: 1,
            authorityId: snapshot.authorityId,
            edits: [
              {
                subject,
                expectedRevision: snapshot.revisions[settingsSubjectId(subject)]!,
                operation: "set",
                value: { removed: ["old"], neighbor: ["fresh"] },
              },
            ],
          },
          () => true,
        );
      }
      return realMutate(...args);
    });
    const computed = vi.fn<
      (current: SharedSettings) => Pick<SharedSettings, "hiddenModels" | "providerOrder">
    >((current: SharedSettings) => ({
      hiddenModels: Object.fromEntries(
        Object.entries(current.hiddenModels).filter(([key]) => key !== "removed"),
      ),
      providerOrder: current.providerOrder.filter((key) => key !== "removed"),
    }));
    expect(
      await writes.editSettingsFields(["hiddenModels", "providerOrder"], computed),
    ).toMatchObject({ status: "committed" });
    expect(computed).toHaveBeenCalledTimes(2);
    expect(mutate).toHaveBeenCalledTimes(2);
    expect(authority.readSettings()).toMatchObject({
      hiddenModels: { neighbor: ["fresh"] },
      providerOrder: ["neighbor"],
    });
    expect(authority.readSettings().hiddenModels).not.toHaveProperty("removed");
  });

  it("bounds coupled-field conflicts and does not write an undeclared computed field", async () => {
    const { authority, writes } = await open({ themeMode: "dark", hiddenModels: { keep: ["x"] } });
    const result = await writes.editSettingsFields(["hiddenModels"], () => ({
      hiddenModels: {},
      themeMode: "light",
    }));
    expect(result.status).toBe("committed");
    expect(authority.readSettings().themeMode).toBe("dark");
    const before = await readFile(settingsPath, "utf8");
    const realSnapshot = authority.snapshot.bind(authority);
    const subject = { kind: "field", field: "hiddenModels" } as const;
    const snapshot = vi.spyOn(authority, "snapshot").mockImplementation((subjects) => {
      const value = realSnapshot(subjects);
      return {
        ...value,
        revisions: { ...value.revisions, [settingsSubjectId(subject)]: `s1:${"ff".repeat(32)}` },
      };
    });
    const computed = vi.fn<() => Pick<SharedSettings, "hiddenModels" | "providerOrder">>(() => ({
      hiddenModels: { keep: ["new"] },
      providerOrder: ["keep"],
    }));
    expect(
      await writes.editSettingsFields(["hiddenModels", "providerOrder"], computed),
    ).toMatchObject({ status: "conflict", reason: "revision-changed" });
    expect(computed).toHaveBeenCalledTimes(4);
    snapshot.mockRestore();
    expect(await readFile(settingsPath, "utf8")).toBe(before);
  });

  it("returns a committed no-op for an equal snapshot without touching the document", async () => {
    const { authority, writes } = await open({ themeMode: "dark" });
    const before = await readFile(settingsPath, "utf8");
    const snapshot = authority.snapshot();
    await expect(writes.commitCompatSnapshot(authority.readSettings())).resolves.toMatchObject({
      themeMode: "dark",
    });
    expect(authority.snapshot().sequence).toBe(snapshot.sequence);
    expect(await readFile(settingsPath, "utf8")).toBe(before);
  });

  it("preserves a committed admission policy when an older whole snapshot omits the field", async () => {
    const admission = {
      maxActiveAgentSessions: 3,
      maxActiveTerminalShells: 0,
      maxActiveGenerationHelpers: 0,
    };
    const { authority, writes } = await open({ hostResourceAdmission: admission });
    const sequence = authority.snapshot().sequence;
    const stale = { ...authority.readSettings() } as Record<string, unknown>;
    delete stale.hostResourceAdmission;

    await writes.commitCompatSnapshot(stale as unknown as SharedSettingsInput);

    expect(authority.readSettings().hostResourceAdmission).toEqual(admission);
    expect(authority.snapshot().sequence).toBe(sequence);
  });

  it("preserves omitted top-level profile, MCP, machine secret, and optional settings", async () => {
    const sealed = "lc-safe:v1:fixture-only";
    const { authority, writes } = await open({
      agentInstances: {
        work: {
          id: "work",
          driver: "grok",
          environment: { CURSOR_API_KEY: { value: sealed, sensitive: true } },
        },
      },
      mcpServers: [
        {
          id: "fixture",
          name: "Fixture",
          description: "",
          enabled: true,
          timeoutMs: 30_000,
          transport: { type: "stdio", command: "fixture", args: [], env: {} },
        },
      ],
      machineSettings: { local: { agentSettings: { grok: { sdkApiKey: sealed } } } },
      titleGenSelection: selection,
      themeMode: "dark",
    });
    const before = authority.readSettings();
    await writes.commitCompatSnapshot({ themeMode: "light" } as SharedSettingsInput);
    expect(authority.readSettings()).toEqual({ ...before, themeMode: "light" });
    const stored = JSON.parse(await readFile(settingsPath, "utf8")) as SharedSettings;
    expect(stored.agentInstances.work?.environment?.CURSOR_API_KEY?.value).toBe(sealed);
    expect(stored.machineSettings.local?.agentSettings?.grok?.sdkApiKey).toBe(sealed);
  });

  it("preserves authoritative visibility and absence for profiles missing from a stale instance map", async () => {
    const work = { id: "work", driver: "grok" };
    const sibling = { id: "sibling", driver: "grok" };
    const sdk = { id: "work-sdk", driver: "grok" };
    const acp = { id: "work-acp", driver: "grok" };
    const oldMachineKey = "local/wsl:Ubuntu";
    const newMachineKey = "local/wsl:Debian";
    const staleVisibility = {
      "grok:work": ["removed"],
      "grok:work-sdk": ["removed-sdk"],
      "grok:work-acp": ["removed-acp"],
      "grok:sibling-sdk": ["sibling"],
      "grok-acp": ["base"],
    };
    const { authority, writes } = await open({
      agentInstances: { work, sibling },
      hiddenModels: staleVisibility,
      machineSettings: {
        local: { hiddenModels: staleVisibility },
        [oldMachineKey]: { hiddenModels: { "grok:work-sdk": ["removed-old-machine"] } },
      },
    });
    const stale = authority.readSettings();
    await writes.editSettingsFields(AGENT_INSTANCE_REMOVAL_FIELDS, (current) =>
      removeAgentInstanceSettings(current, work),
    );
    const expectedGlobal = {
      "grok:work-sdk": ["current-global"],
      "grok:work-sdk-sdk": ["current-sdk-runtime"],
      "grok:sibling-sdk": ["sibling"],
      "grok-acp": ["base"],
    };
    const expectedLocal = {
      "grok:work-sdk": ["current-local"],
      "grok:work-acp": [],
      "grok:sibling-sdk": ["sibling"],
      "grok-acp": ["base"],
    };
    const newMachine = { hiddenModels: { "grok:work-sdk-acp": ["current-new-machine"] } };
    await writes.editSettingsFields(["agentInstances", "hiddenModels", "machineSettings"], () => ({
      agentInstances: { sibling, [sdk.id]: sdk, [acp.id]: acp },
      hiddenModels: expectedGlobal,
      machineSettings: { local: { hiddenModels: expectedLocal }, [newMachineKey]: newMachine },
    }));

    await writes.commitCompatSnapshot(stale);
    const stored = JSON.parse(await readFile(settingsPath, "utf8")) as SharedSettings;
    expect(stored.agentInstances).toEqual({ sibling, [sdk.id]: sdk, [acp.id]: acp });
    expect(stored.hiddenModels).toEqual(expectedGlobal);
    expect(stored.machineSettings.local?.hiddenModels).toEqual(expectedLocal);
    expect(stored.machineSettings[newMachineKey]).toEqual(newMachine);
    expect(stored.machineSettings[oldMachineKey]?.hiddenModels).toEqual({});
  });

  it("accepts explicit visibility edits in patches that omit the instance map", async () => {
    const sdk = { id: "work-sdk", driver: "grok" };
    const { writes } = await open({
      agentInstances: { [sdk.id]: sdk },
      hiddenModels: { "grok:work-sdk": ["old-global"] },
      machineSettings: { local: { hiddenModels: { "grok:work-sdk": ["old-local"] } } },
    });
    const hiddenModels = { "grok:work-sdk": ["new-global"] };
    const machineSettings = { local: { hiddenModels: { "grok:work-sdk": ["new-local"] } } };
    const committed = await writes.commitCompatPatch({ hiddenModels, machineSettings });
    expect(committed.hiddenModels).toEqual(hiddenModels);
    expect(committed.machineSettings).toEqual(machineSettings);
    expect((await writes.commitCompatPatch({ themeMode: "light" })).machineSettings).toEqual(
      machineSettings,
    );
  });

  it.each(["grok", "cursor"])(
    "keeps a saved machine-scoped %s key when a stale snapshot or patch supplies machine settings",
    async (kind) => {
      const sealed = "lc-safe:v1:local-fixture";
      const wsl = "local/wsl:Ubuntu";
      const { authority, writes } = await open({
        themeMode: "dark",
        machineSettings: { local: { agentSettings: { [kind]: { sdkApiKey: sealed } } } },
      });

      await expect(
        writes.commitCompatSnapshot({
          ...authority.readSettings(),
          machineSettings: {},
          themeMode: "light",
        }),
      ).resolves.toMatchObject({
        themeMode: "light",
        machineSettings: { local: { agentSettings: { grok: { sdkApiKey: sealed } } } },
      });

      const next = await writes.commitCompatPatch({
        guiChatFontSize: 14,
        machineSettings: {
          local: {
            disabledAgents: ["fixture-agent"],
            agentSettings: { [kind]: { sdkApiKey: "lc-safe:v1:stale-fixture", ordinary: true } },
          },
          [wsl]: { agentSettings: { [kind]: { sdkApiKey: sealed, ordinary: false } } },
        },
      });

      const expected = {
        local: {
          disabledAgents: ["fixture-agent"],
          agentSettings: { grok: { sdkApiKey: sealed, ordinary: true } },
        },
        [wsl]: { agentSettings: { grok: { ordinary: false } } },
      };
      expect(next.guiChatFontSize).toBe(14);
      expect(next.machineSettings).toEqual(expected);
      expect(next.agentSettings.grok?.sdkApiKey).toBeUndefined();
      const stored = JSON.parse(await readFile(settingsPath, "utf8")) as SharedSettings;
      expect(stored.machineSettings).toEqual(expected);
    },
  );

  it("lets a present stale admission value win field-wise as documented", async () => {
    const { authority, writes } = await open({
      hostResourceAdmission: {
        maxActiveAgentSessions: 3,
        maxActiveTerminalShells: 0,
        maxActiveGenerationHelpers: 0,
      },
    });
    const stale = structuredClone(authority.readSettings());
    stale.hostResourceAdmission = {
      maxActiveAgentSessions: 0,
      maxActiveTerminalShells: 0,
      maxActiveGenerationHelpers: 0,
    };

    await writes.commitCompatSnapshot(stale);

    // Present values win field-wise; only omission is a no-op. Current writers
    // always send the committed value, so this is not a live clobber path.
    expect(authority.readSettings().hostResourceAdmission).toEqual({
      maxActiveAgentSessions: 0,
      maxActiveTerminalShells: 0,
      maxActiveGenerationHelpers: 0,
    });
  });

  it("throws the typed refusal kinds a transport maps to 409/429", async () => {
    const { authority, writes } = await open({ themeMode: "dark" });
    const themeMode: SettingsSubject = { kind: "field", field: "themeMode" };
    const realSnapshot = authority.snapshot.bind(authority);
    const staleRevision = `s1:${"ef".repeat(32)}`;
    // A conflict that survives every rebase attempt rejects as `conflict`...
    vi.spyOn(authority, "snapshot").mockImplementation((subjects) => {
      const snapshot = realSnapshot(subjects);
      return {
        ...snapshot,
        revisions: { ...snapshot.revisions, [settingsSubjectId(themeMode)]: staleRevision },
      };
    });
    await expect(writes.commitCompatPatch({ themeMode: "light" })).rejects.toMatchObject({
      name: "SettingsWriteRefusedError",
      kind: "conflict",
    });
    // ...and an admission overload rejects as `overloaded`.
    const { authority: authority2, writes: writes2 } = await open({ themeMode: "dark" });
    vi.spyOn(authority2, "mutate").mockResolvedValue({
      status: "overloaded",
      authorityId: authority2.authorityId,
      sequence: 0,
      reason: "queue-full",
    });
    await expect(writes2.commitCompatPatch({ themeMode: "light" })).rejects.toMatchObject({
      name: "SettingsWriteRefusedError",
      kind: "overloaded",
    });
  });
});

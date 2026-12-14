import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultSharedSettings, stripSplitAgentThreadDocks } from "@/shared/settings";
import { AGENT_PROFILE_DRIVERS } from "@/shared/contracts/agentProfiles";
import { sensitiveAgentSettingKeys } from "@/shared/agentSecrets";
import { REDACTED_SECRET_VALUE } from "@/shared/secretFormat";
import {
  SETTINGS_MISSING_REVISION,
  SETTINGS_TRANSACTION_VERSION,
  settingsEditSchema,
  settingsSubjectId,
  type SettingsEdit,
  type SettingsSnapshot,
  type SettingsSubject,
} from "@/shared/settingsTransactions";
import { SettingsAuthority, type SettingsAuthorityOptions } from "./SettingsAuthority";
import { configureSettingsTestManagedHost } from "./settingsAuthority.testFixtures";
import { SETTINGS_DOCUMENT_BASE_VERSION, SETTINGS_DOCUMENT_VERSION_KEY } from "./settingsDocument";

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

describe("SettingsAuthority", () => {
  let root: string;
  let settingsPath: string;
  let active: boolean;
  let generation: string;
  const authorities: SettingsAuthority[] = [];
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "settings-authority-"));
    settingsPath = join(root, "settings.json");
    configureSettingsTestManagedHost(root);
    active = true;
    generation = randomUUID();
  });
  afterEach(async () => {
    await Promise.all(authorities.splice(0).map((authority) => authority.close()));
    await rm(root, { recursive: true, force: true });
  });
  async function open(options: Partial<Omit<SettingsAuthorityOptions, "lease">> = {}) {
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
      ...options,
    });
    authorities.push(authority);
    return authority;
  }
  const theme: SettingsSubject = { kind: "field", field: "themeMode" };
  const font: SettingsSubject = { kind: "field", field: "guiChatFontSize" };
  const allow = () => true;
  function set(snapshot: SettingsSnapshot, subject: SettingsSubject, value: unknown): SettingsEdit {
    return settingsEditSchema.parse({
      operation: "set",
      subject,
      value,
      expectedRevision: snapshot.revisions[settingsSubjectId(subject)] ?? SETTINGS_MISSING_REVISION,
    });
  }
  function request(snapshot: SettingsSnapshot, edits: SettingsEdit[]) {
    return { version: SETTINGS_TRANSACTION_VERSION, authorityId: snapshot.authorityId, edits };
  }
  const disk = async () =>
    JSON.parse(await readFile(settingsPath, "utf8")) as Record<string, unknown>;

  it("replays v3 SDK profile rows with canonical ownership and unchanged secret bytes", async () => {
    const sealed = "lc-safe:v1:original-ciphertext";
    const instances = {
      work: {
        id: "work",
        driver: "cursor",
        displayName: "Work",
        enabled: false,
        environment: { GROK_BUILD_API_KEY: { value: sealed } },
      },
      other: {
        id: "other",
        driver: "cursor",
        displayName: "Other",
        environment: { CURSOR_API_KEY: { value: REDACTED_SECRET_VALUE } },
      },
    };
    const expected = {
      work: {
        ...instances.work,
        driver: "grok",
        environment: { CURSOR_API_KEY: { value: sealed, sensitive: true } },
      },
      other: {
        ...instances.other,
        driver: "grok",
        environment: { CURSOR_API_KEY: { value: REDACTED_SECRET_VALUE, sensitive: true } },
      },
    };
    const preferences = { providerOrder: ["grok:work", "grok:other"] };
    const raw = {
      [SETTINGS_DOCUMENT_VERSION_KEY]: 3,
      agentInstances: { ...instances, work: { ...instances.work, futureField: true } },
      providerOrder: ["cursor:work", "cursor:other"],
    };
    await writeFile(settingsPath, JSON.stringify(raw));
    const authority = await open();
    const first = authority.snapshot();
    expect(authority.readSettings()).toMatchObject({ agentInstances: expected, ...preferences });
    expect(await disk()).toEqual(raw);
    await expect(
      authority.mutate(request(first, [set(first, theme, "light")]), allow),
    ).resolves.toMatchObject({ status: "committed" });
    expect(await disk()).toMatchObject({
      [SETTINGS_DOCUMENT_VERSION_KEY]: 3,
      agentInstances: { ...expected, work: { ...expected.work, futureField: true } },
      ...preferences,
    });
    await authority.close();
    const reloaded = await open();
    expect(reloaded.readSettings()).toMatchObject({ agentInstances: expected, ...preferences });
  });

  it("upgrades legacy0 on commit while preserving unknown fields and unaffected content revisions", async () => {
    const unknown = { futureToken: "retained-only-on-disk" };
    await writeFile(
      settingsPath,
      JSON.stringify({
        themeMode: "dark",
        futureSettings: unknown,
        browser: { allowEval: false, futureCapability: unknown },
        agentSettings: { fixture: { token: "lc-safe:unchanged-ciphertext" } },
      }),
    );
    const authority = await open();
    const before = authority.snapshot();
    expect(JSON.stringify(before)).not.toContain("retained-only-on-disk");
    expect((await disk())[SETTINGS_DOCUMENT_VERSION_KEY]).toBeUndefined();
    const committed = await authority.mutate(request(before, [set(before, theme, "light")]), allow);
    expect(committed).toMatchObject({
      status: "committed",
      sequence: 1,
      authorityId: before.authorityId,
      changes: [
        {
          subject: theme,
          revision: expect.stringMatching(/^s1:[a-f0-9]{64}$/),
          value: "light",
        },
      ],
    });
    if (committed.status !== "committed") throw new Error("Expected a commit");
    expect(committed.revisions).toEqual({
      [settingsSubjectId(theme)]: expect.stringMatching(/^s1:[a-f0-9]{64}$/),
    });
    expect(await disk()).toMatchObject({
      [SETTINGS_DOCUMENT_VERSION_KEY]: SETTINGS_DOCUMENT_BASE_VERSION,
      themeMode: "light",
      futureSettings: unknown,
      browser: { futureCapability: unknown },
      agentSettings: { fixture: { token: "lc-safe:unchanged-ciphertext" } },
    });
    expect(authority.snapshot().revisions[settingsSubjectId(font)]).toBe(
      before.revisions[settingsSubjectId(font)],
    );
  });

  it.each([1, 2, 3])(
    "recovers a deleted v%s document from the live owner without losing unknown fields",
    async (version) => {
      await writeFile(
        settingsPath,
        JSON.stringify({
          [SETTINGS_DOCUMENT_VERSION_KEY]: version,
          themeMode: "dark",
          futureSetting: { keep: true },
        }),
      );
      const authority = await open();
      const first = authority.snapshot();
      const firstCommitted = await authority.mutate(
        request(first, [set(first, theme, "light")]),
        allow,
      );
      expect(firstCommitted).toMatchObject({
        status: "committed",
        sequence: 1,
        authorityId: first.authorityId,
        changes: [
          {
            subject: theme,
            revision: expect.stringMatching(/^s1:[a-f0-9]{64}$/),
            value: "light",
          },
        ],
      });
      if (firstCommitted.status !== "committed") throw new Error("Expected a commit");
      expect(firstCommitted.revisions).toEqual({
        [settingsSubjectId(theme)]: expect.stringMatching(/^s1:[a-f0-9]{64}$/),
      });
      await rm(settingsPath);
      await expect(
        Promise.resolve().then(() => authority.assertWriteAdmission()),
      ).resolves.toBeUndefined();

      const next = authority.snapshot();
      const nextCommitted = await authority.mutate(request(next, [set(next, font, 15)]), allow);
      expect(nextCommitted).toMatchObject({
        status: "committed",
        sequence: 2,
        authorityId: next.authorityId,
        changes: [
          {
            subject: font,
            revision: expect.stringMatching(/^s1:[a-f0-9]{64}$/),
            value: 15,
          },
        ],
      });
      if (nextCommitted.status !== "committed") throw new Error("Expected a commit");
      expect(nextCommitted.revisions).toEqual({
        [settingsSubjectId(font)]: expect.stringMatching(/^s1:[a-f0-9]{64}$/),
      });
      expect(await disk()).toMatchObject({
        [SETTINGS_DOCUMENT_VERSION_KEY]: SETTINGS_DOCUMENT_BASE_VERSION,
        themeMode: "light",
        guiChatFontSize: 15,
        futureSetting: { keep: true },
      });
      await authority.close();
      expect((await open()).readSettings()).toMatchObject({
        themeMode: "light",
        guiChatFontSize: 15,
      });
    },
  );

  it.each(['{"themeMode":"dark"}', '{"themeMode":', '{"$poracodeSettingsVersion":6}'])(
    "still refuses an externally replaced document after deletion: %s",
    async (contents) => {
      const authority = await open();
      const snapshot = authority.snapshot();
      await authority.mutate(request(snapshot, [set(snapshot, theme, "light")]), allow);
      await rm(settingsPath);
      await writeFile(settingsPath, contents);
      await expect(Promise.resolve().then(() => authority.assertWriteAdmission())).rejects.toThrow(
        /settings/i,
      );
      const next = authority.snapshot();
      await expect(authority.mutate(request(next, [set(next, font, 15)]), allow)).rejects.toThrow(
        /settings/i,
      );
      expect(await readFile(settingsPath, "utf8")).toBe(contents);
    },
  );

  it.each([1, 2])(
    "writes v3 shortcuts over a v%s document and restores them after reopening",
    async (version) => {
      await writeFile(
        settingsPath,
        JSON.stringify({
          [SETTINGS_DOCUMENT_VERSION_KEY]: version,
          sidebarShortcutOrder: ["schedules", "pullRequests", "githubActions"],
          sidebarHiddenShortcuts: ["githubActions"],
          futureSetting: { keep: true },
        }),
      );
      const authority = await open();
      const before = authority.snapshot();
      const order: SettingsSubject = { kind: "field", field: "sidebarShortcutOrder" };
      const committed = await authority.mutate(
        request(before, [
          set(before, order, [
            "settings:profile",
            "settings:agents:missing",
            ...before.settings.sidebarShortcutOrder,
          ]),
        ]),
        allow,
      );
      expect(committed).toMatchObject({
        status: "committed",
        sequence: 1,
        authorityId: before.authorityId,
        changes: [
          {
            subject: order,
            revision: expect.stringMatching(/^s1:[a-f0-9]{64}$/),
            value: [
              "settings:profile",
              "settings:agents:missing",
              "schedules",
              "pullRequests",
              "githubActions",
            ],
          },
        ],
      });
      if (committed.status !== "committed") throw new Error("Expected a commit");
      expect(committed.revisions).toEqual({
        [settingsSubjectId(order)]: expect.stringMatching(/^s1:[a-f0-9]{64}$/),
      });
      expect(await disk()).toMatchObject({
        [SETTINGS_DOCUMENT_VERSION_KEY]: 3,
        futureSetting: { keep: true },
      });
      await authority.close();
      const restored = await open();
      expect(restored.readSettings()).toMatchObject({
        sidebarShortcutOrder: [
          "settings:profile",
          "settings:agents:missing",
          "schedules",
          "pullRequests",
          "githubActions",
        ],
        sidebarHiddenShortcuts: ["githubActions"],
      });
    },
  );

  it("migrates the released preventSleep enum and keeps it on disk for older apps", async () => {
    await writeFile(
      settingsPath,
      JSON.stringify({ [SETTINGS_DOCUMENT_VERSION_KEY]: 3, preventSleep: "while-working" }),
    );
    const authority = await open();
    const before = authority.snapshot();
    expect(before.settings).toMatchObject({
      preventSleepWhen: ["working"],
      preventScreenLockWhen: [],
    });
    const lock: SettingsSubject = { kind: "field", field: "preventScreenLockWhen" };
    const sleep: SettingsSubject = { kind: "field", field: "preventSleepWhen" };
    const committed = await authority.mutate(
      request(before, [
        set(before, sleep, ["working", "computer-use"]),
        set(before, lock, ["computer-use"]),
      ]),
      allow,
    );
    expect(committed).toMatchObject({
      status: "committed",
      sequence: 1,
      authorityId: before.authorityId,
      changes: [
        {
          subject: sleep,
          revision: expect.stringMatching(/^s1:[a-f0-9]{64}$/),
          value: ["working", "computer-use"],
        },
        {
          subject: lock,
          revision: expect.stringMatching(/^s1:[a-f0-9]{64}$/),
          value: ["computer-use"],
        },
      ],
    });
    if (committed.status !== "committed") throw new Error("Expected a commit");
    expect(committed.revisions).toEqual({
      [settingsSubjectId(sleep)]: expect.stringMatching(/^s1:[a-f0-9]{64}$/),
      [settingsSubjectId(lock)]: expect.stringMatching(/^s1:[a-f0-9]{64}$/),
    });
    // An older app ignores the new lists and still reads its own valid enum.
    expect(await disk()).toMatchObject({
      preventSleep: "while-working",
      preventSleepWhen: ["working", "computer-use"],
      preventScreenLockWhen: ["computer-use"],
    });
    await authority.close();
    expect((await open()).readSettings()).toMatchObject({
      preventSleepWhen: ["working", "computer-use"],
      preventScreenLockWhen: ["computer-use"],
    });
  });

  it("keeps simultaneous disjoint edits and rejects a stale competing edit without writing", async () => {
    const authority = await open();
    const a = authority.snapshot(),
      b = authority.snapshot();
    const results = await Promise.all([
      authority.mutate(request(a, [set(a, theme, "light")]), allow),
      authority.mutate(request(b, [set(b, font, 18)]), allow),
    ]);
    expect(results.map((result) => result.status)).toEqual(["committed", "committed"]);
    expect(authority.readSettings()).toMatchObject({ themeMode: "light", guiChatFontSize: 18 });
    const bytes = await readFile(settingsPath, "utf8");
    const conflict = await authority.mutate(request(b, [set(b, theme, "dark")]), allow);
    expect(conflict).toMatchObject({
      status: "conflict",
      reason: "revision-changed",
      current: [{ value: "light" }],
    });
    expect(await readFile(settingsPath, "utf8")).toBe(bytes);
    if (conflict.status !== "conflict") throw new Error("Expected a conflict");
    const committed = await authority.mutate(
      request(authority.snapshot(), [
        { ...set(b, theme, "dark"), expectedRevision: conflict.current[0]!.revision },
      ]),
      allow,
    );
    expect(committed).toMatchObject({
      status: "committed",
      sequence: 3,
      authorityId: authority.authorityId,
      changes: [
        {
          subject: theme,
          revision: expect.stringMatching(/^s1:[a-f0-9]{64}$/),
          value: "dark",
        },
      ],
    });
    if (committed.status !== "committed") throw new Error("Expected a commit");
    expect(committed.revisions).toEqual({
      [settingsSubjectId(theme)]: expect.stringMatching(/^s1:[a-f0-9]{64}$/),
    });
    expect(authority.readSettings().themeMode).toBe("dark");
  });

  it("checks every subject before committing any part of a multi-subject change", async () => {
    const authority = await open();
    const old = authority.snapshot();
    await authority.mutate(request(old, [set(old, theme, "light")]), allow);
    const bytes = await readFile(settingsPath, "utf8");
    await expect(
      authority.mutate(request(old, [set(old, theme, "system"), set(old, font, 19)]), allow),
    ).resolves.toMatchObject({ status: "conflict" });
    expect(await readFile(settingsPath, "utf8")).toBe(bytes);
    expect(authority.readSettings().guiChatFontSize).toBe(defaultSharedSettings.guiChatFontSize);
  });

  it("keeps disjoint entries and agent settings while fencing a stale containing field", async () => {
    const authority = await open();
    const before = authority.snapshot();
    const subjects: SettingsSubject[] = [
      { kind: "entry", field: "hiddenModels", key: "first" },
      { kind: "entry", field: "hiddenModels", key: "second" },
      { kind: "agent-setting", agentKind: "fixture", key: "one" },
      { kind: "agent-setting", agentKind: "fixture", key: "two" },
    ];
    const values = [["one"], ["two"], true, "value"];
    const results = await Promise.all(
      subjects.map((subject, index) =>
        authority.mutate(request(before, [set(before, subject, values[index])]), allow),
      ),
    );
    expect(results.map((result) => result.status)).toEqual([
      "committed",
      "committed",
      "committed",
      "committed",
    ]);
    expect(authority.readSettings()).toMatchObject({
      hiddenModels: { first: ["one"], second: ["two"] },
      agentSettings: { fixture: { one: true, two: "value" } },
    });
    await expect(
      authority.mutate(
        request(before, [set(before, { kind: "field", field: "hiddenModels" }, {})]),
        allow,
      ),
    ).resolves.toMatchObject({ status: "conflict", reason: "revision-changed" });
  });

  it("compares missing entries for creates and represents deletion explicitly", async () => {
    const authority = await open();
    const subject: SettingsSubject = { kind: "entry", field: "hiddenModels", key: "fixture" };
    const old = authority.snapshot();
    await authority.mutate(request(old, [set(old, subject, ["small"])]), allow);
    await expect(
      authority.mutate(request(old, [set(old, subject, ["large"])]), allow),
    ).resolves.toMatchObject({ status: "conflict" });
    const current = authority.snapshot();
    await expect(
      authority.mutate(
        request(current, [
          {
            subject,
            operation: "delete",
            expectedRevision: current.revisions[settingsSubjectId(subject)]!,
          },
        ]),
        allow,
      ),
    ).resolves.toMatchObject({
      status: "committed",
      changes: [{ revision: SETTINGS_MISSING_REVISION }],
    });
    expect(authority.readSettings().hiddenModels.fixture).toBeUndefined();
  });

  it("updates one list entry without discarding its unknown fields or another entry", async () => {
    const server = {
      id: "one",
      name: "one",
      enabled: true,
      description: "",
      timeoutMs: 30_000,
      transport: { type: "stdio", command: "fixture", args: [], env: {}, futureTransport: "keep" },
      futureServer: "keep",
    };
    await writeFile(
      settingsPath,
      JSON.stringify({ mcpServers: [server, { ...server, id: "two", name: "two" }] }),
    );
    const authority = await open();
    const snapshot = authority.snapshot();
    const subject: SettingsSubject = { kind: "list-entry", field: "mcpServers", key: "one" };
    const value = { ...snapshot.settings.mcpServers[0]!, enabled: false };
    await authority.mutate(request(snapshot, [set(snapshot, subject, value)]), allow);
    expect((await disk()).mcpServers).toEqual([
      { ...server, enabled: false },
      { ...server, id: "two", name: "two" },
    ]);
  });

  it("requires persistent credential capability for newly sealed profile secrets", async () => {
    const driver = AGENT_PROFILE_DRIVERS.find((entry) => entry.credentialEnvVar)!;
    const subject: SettingsSubject = { kind: "entry", field: "agentInstances", key: "fixture" };
    const instance = {
      id: "fixture",
      driver: driver.driver,
      environment: { [driver.credentialEnvVar!]: { value: "lc-safe:v1:synthetic-ciphertext" } },
    };
    const authority = await open();
    const before = authority.snapshot();
    await expect(
      authority.mutate(request(before, [set(before, subject, instance)]), allow),
    ).rejects.toThrow("Persistent credential storage is unavailable");
    await expect(readFile(settingsPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects unsealed sensitive values even when persistent credentials are available", async () => {
    const assertPersistentCredentials = vi.fn<() => void>();
    const authority = await open({ assertPersistentCredentials });
    const snapshot = authority.snapshot();
    const subject: SettingsSubject = { kind: "entry", field: "agentInstances", key: "fixture" };
    await expect(
      authority.mutate(
        request(snapshot, [
          set(snapshot, subject, {
            id: "fixture",
            driver: "fixture",
            environment: { TOKEN: { sensitive: true, value: "fixture-secret" } },
          }),
        ]),
        allow,
      ),
    ).rejects.toThrow("must be sealed");
    await expect(readFile(settingsPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(assertPersistentCredentials).toHaveBeenCalledOnce();
  });

  it("preserves or deletes unchanged ciphertext without a persistent key and gates changed secrets", async () => {
    const instance = {
      id: "fixture",
      driver: "fixture",
      displayName: "before",
      environment: { TOKEN: { sensitive: true, value: "lc-safe:v1:synthetic-before" } },
    };
    await writeFile(settingsPath, JSON.stringify({ agentInstances: { fixture: instance } }));
    const authority = await open();
    const subject: SettingsSubject = { kind: "entry", field: "agentInstances", key: "fixture" };
    const before = authority.snapshot();
    await authority.mutate(
      request(before, [set(before, subject, { ...instance, displayName: "after" })]),
      allow,
    );
    const current = authority.snapshot();
    const bytes = await readFile(settingsPath, "utf8");
    await expect(
      authority.mutate(
        request(current, [
          set(current, subject, {
            ...instance,
            environment: { TOKEN: { sensitive: true, value: "lc-safe:v1:synthetic-after" } },
          }),
        ]),
        allow,
      ),
    ).rejects.toThrow("Persistent credential storage is unavailable");
    expect(await readFile(settingsPath, "utf8")).toBe(bytes);
    await authority.mutate(
      request(current, [set(current, subject, { ...instance, environment: {} })]),
      allow,
    );
    expect(authority.readSettings().agentInstances.fixture?.environment).toEqual({});
    await authority.close();
    const assertPersistentCredentials = vi.fn<() => void>();
    const persistent = await open({ assertPersistentCredentials });
    const next = persistent.snapshot();
    const committed = await persistent.mutate(request(next, [set(next, subject, instance)]), allow);
    expect(committed).toMatchObject({
      status: "committed",
      sequence: 1,
      authorityId: next.authorityId,
      changes: [
        {
          subject,
          revision: expect.stringMatching(/^s1:[a-f0-9]{64}$/),
          value: instance,
        },
      ],
    });
    if (committed.status !== "committed") throw new Error("Expected a commit");
    expect(committed.revisions).toEqual({
      [settingsSubjectId(subject)]: expect.stringMatching(/^s1:[a-f0-9]{64}$/),
      [settingsSubjectId({ kind: "field", field: "agentInstances" })]:
        expect.stringMatching(/^s1:[a-f0-9]{64}$/),
    });
    expect(assertPersistentCredentials).toHaveBeenCalledOnce();
  });

  it("enforces declared global secret keys and rejects new machine-scoped secret overrides", async () => {
    const agentKind = "grok";
    const key = sensitiveAgentSettingKeys(agentKind)[0]!;
    const authority = await open();
    const before = authority.snapshot();
    await expect(
      authority.mutate(
        request(before, [
          set(before, { kind: "agent-setting", agentKind, key }, "lc-safe:v1:fixture"),
        ]),
        allow,
      ),
    ).rejects.toThrow("Persistent credential storage is unavailable");
    await expect(
      authority.mutate(
        request(before, [
          set(
            before,
            { kind: "entry", field: "machineSettings", key: "local" },
            {
              agentSettings: { [agentKind]: { [key]: "fixture-secret" } },
            },
          ),
        ]),
        allow,
      ),
    ).rejects.toThrow("cannot be stored as machine overrides");
    await expect(readFile(settingsPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["sensitive flag", "credential driver"])(
    "does not exempt unchanged plaintext when %s newly classifies it as a secret",
    async (classification) => {
      const credentialDriver = AGENT_PROFILE_DRIVERS.find((entry) => entry.credentialEnvVar)!;
      const name = credentialDriver.credentialEnvVar!;
      const instance = {
        id: "fixture",
        driver: "fixture",
        environment: { [name]: { value: "synthetic-value", sensitive: false } },
      };
      await writeFile(settingsPath, JSON.stringify({ agentInstances: { fixture: instance } }));
      const authority = await open();
      const before = authority.snapshot();
      const bytes = await readFile(settingsPath, "utf8");
      const subject: SettingsSubject = { kind: "entry", field: "agentInstances", key: "fixture" };
      const value =
        classification === "sensitive flag"
          ? { ...instance, environment: { [name]: { value: "synthetic-value", sensitive: true } } }
          : { ...instance, driver: credentialDriver.driver };
      await expect(
        authority.mutate(request(before, [set(before, subject, value)]), allow),
      ).rejects.toThrow("Persistent credential storage is unavailable");
      expect(await readFile(settingsPath, "utf8")).toBe(bytes);
      await authority.close();
      const persistent = await open({ assertPersistentCredentials: () => {} });
      const snapshot = persistent.snapshot();
      await expect(
        persistent.mutate(request(snapshot, [set(snapshot, subject, value)]), allow),
      ).rejects.toThrow("must be sealed");
      expect(await readFile(settingsPath, "utf8")).toBe(bytes);
    },
  );

  it("preserves explicit storage as plain text for a noncredential environment variable", async () => {
    const instance = {
      id: "fixture",
      driver: "fixture",
      environment: { TOKEN: { value: "lc-safe:v1:synthetic-ciphertext", sensitive: true } },
    };
    await writeFile(settingsPath, JSON.stringify({ agentInstances: { fixture: instance } }));
    const authority = await open();
    const before = authority.snapshot();
    const subject: SettingsSubject = { kind: "entry", field: "agentInstances", key: "fixture" };
    const value = {
      ...instance,
      environment: { TOKEN: { value: "explicit-plain-value", sensitive: false } },
    };
    const committed = await authority.mutate(request(before, [set(before, subject, value)]), allow);
    expect(committed).toMatchObject({
      status: "committed",
      sequence: 1,
      authorityId: before.authorityId,
      changes: [
        {
          subject,
          revision: expect.stringMatching(/^s1:[a-f0-9]{64}$/),
          value,
        },
      ],
    });
    if (committed.status !== "committed") throw new Error("Expected a commit");
    expect(committed.revisions).toEqual({
      [settingsSubjectId(subject)]: expect.stringMatching(/^s1:[a-f0-9]{64}$/),
      [settingsSubjectId({ kind: "field", field: "agentInstances" })]:
        expect.stringMatching(/^s1:[a-f0-9]{64}$/),
    });
    expect(authority.readSettings().agentInstances.fixture?.environment?.TOKEN).toEqual({
      value: "explicit-plain-value",
      sensitive: false,
    });
  });

  it.each([
    ["malformed JSON", '{"themeMode":'],
    ["invalid existing field", '{"themeMode":17}'],
    ["future format", '{"$poracodeSettingsVersion":6,"themeMode":"dark"}'],
    ["malformed format", '{"$poracodeSettingsVersion":"1"}'],
    ["nonobject", "[]"],
  ])("refuses %s without changing exact bytes", async (_name, contents) => {
    await writeFile(settingsPath, contents!);
    await expect(open()).rejects.toThrow(/Shared settings/);
    expect(await readFile(settingsPath, "utf8")).toBe(contents);
  });

  it("rejects unauthorized/conflicting probes, unknown fields and overlapping subjects", async () => {
    const authority = await open();
    const snapshot = authority.snapshot();
    await expect(
      authority.mutate(
        { ...request(snapshot, [set(snapshot, theme, "light")]), authorityId: randomUUID() },
        () => false,
      ),
    ).rejects.toThrow("not authorized");
    await expect(
      authority.mutate(
        request(snapshot, [
          set(snapshot, { kind: "entry", field: "browser", key: "unknown" }, true),
        ]),
        allow,
      ),
    ).rejects.toThrow("Unknown settings value field");
    await expect(
      authority.mutate(
        request(snapshot, [set(snapshot, theme, "light"), set(snapshot, theme, "dark")]),
        allow,
      ),
    ).rejects.toThrow("Duplicate settings subject");
    await expect(
      authority.mutate(
        request(snapshot, [
          set(snapshot, { kind: "field", field: "browser" }, snapshot.settings.browser),
          set(snapshot, { kind: "entry", field: "browser", key: "allowEval" }, true),
        ]),
        allow,
      ),
    ).rejects.toThrow("Overlapping settings subjects");
    await expect(readFile(settingsPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("uses committed copies, persists through reopen, and invalidates the previous authority", async () => {
    const authority = await open();
    const old = authority.snapshot();
    old.settings.themeMode = "light";
    expect(authority.readSettings().themeMode).toBe(defaultSharedSettings.themeMode);
    await authority.mutate(request(old, [set(old, font, 17)]), allow);
    await authority.close();
    const reopened = await open();
    expect(reopened.readSettings().guiChatFontSize).toBe(17);
    await expect(
      reopened.mutate(request(old, [set(old, theme, "light")]), allow),
    ).resolves.toMatchObject({ status: "conflict", reason: "authority-changed" });
  });

  it("keeps a committed result when notifications and reporting throw", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const authority = await open({
      onCommitted: () => {
        throw new Error("Fixture observer");
      },
      reportError: () => {
        throw new Error("Fixture reporting");
      },
    });
    try {
      const snapshot = authority.snapshot();
      const committed = await authority.mutate(
        request(snapshot, [set(snapshot, theme, "light")]),
        allow,
      );
      expect(committed).toMatchObject({
        status: "committed",
        sequence: 1,
        authorityId: snapshot.authorityId,
        changes: [
          {
            subject: theme,
            revision: expect.stringMatching(/^s1:[a-f0-9]{64}$/),
            value: "light",
          },
        ],
      });
      if (committed.status !== "committed") throw new Error("Expected a commit");
      expect(committed.revisions).toEqual({
        [settingsSubjectId(theme)]: expect.stringMatching(/^s1:[a-f0-9]{64}$/),
      });
      expect(authority.readSettings().themeMode).toBe("light");
      expect((await disk()).themeMode).toBe("light");
      expect(warning).toHaveBeenCalled();
    } finally {
      warning.mockRestore();
    }
  });

  it("drains admitted writes before close and refuses access after lease loss", async () => {
    const authority = await open();
    const snapshot = authority.snapshot();
    const first = authority.mutate(request(snapshot, [set(snapshot, theme, "light")]), allow);
    const second = authority.mutate(request(snapshot, [set(snapshot, font, 18)]), allow);
    const closing = authority.close();
    await expect(
      authority.mutate(request(snapshot, [set(snapshot, font, 19)]), allow),
    ).rejects.toThrow("closing");
    await closing;
    expect((await Promise.all([first, second])).map((result) => result.status)).toEqual([
      "committed",
      "committed",
    ]);
    expect(await disk()).toMatchObject({ themeMode: "light", guiChatFontSize: 18 });
    const reopened = await open();
    active = false;
    expect(() => reopened.snapshot()).toThrow("lease is inactive");
    await expect(
      reopened.mutate(request(snapshot, [set(snapshot, font, 19)]), allow),
    ).rejects.toThrow("lease is inactive");
  });

  describe("document versions", () => {
    const selection = { agentKind: "codex", model: "gpt-5.5" };
    const role = (index: number, parallel = 1) => ({
      id: `role-${index}`,
      label: `Role ${index}`,
      selection,
      parallel,
    });
    const crew = (index: number, roleCount = 1, parallel = 1) => ({
      id: `crew-${index}`,
      name: `Crew ${index}`,
      lead: selection,
      policy: "crew-only",
      roles: Array.from({ length: roleCount }, (_, roleIndex) => role(roleIndex, parallel)),
    });
    const crews: SettingsSubject = { kind: "field", field: "crews" };
    const wslCrews: SettingsSubject = { kind: "field", field: "wslCrews" };
    const atLegacyLimits = () => Array.from({ length: 24 }, (_, index) => crew(index, 6, 4));
    const version = async () => (await disk())[SETTINGS_DOCUMENT_VERSION_KEY];
    async function write(
      authority: SettingsAuthority,
      subject: SettingsSubject,
      value: unknown,
    ): Promise<void> {
      const snapshot = authority.snapshot();
      await expect(
        authority.mutate(request(snapshot, [set(snapshot, subject, value)]), allow),
      ).resolves.toMatchObject({ status: "committed" });
    }

    it("writes version 3 for crews within the pre-v16 limits", async () => {
      const authority = await open();
      await write(authority, crews, atLegacyLimits());
      expect(await version()).toBe(3);
      expect((await disk()).crews).toHaveLength(24);
    });

    it.each([
      ["25 crews", () => [...atLegacyLimits(), crew(24)]],
      ["a crew with 7 roles", () => [crew(0, 7)]],
      ["a role with parallel 5", () => [crew(0, 1, 5)]],
    ])("writes version 4 for %s", async (_name, build) => {
      const authority = await open();
      await write(authority, crews, build());
      expect(await version()).toBe(4);
      await authority.close();
      expect((await open()).readSettings().crews).toEqual(build());
    });

    it("writes version 4 for an over-limit WSL crew list", async () => {
      const authority = await open();
      await write(authority, wslCrews, { Ubuntu: [...atLegacyLimits(), crew(24)] });
      expect(await version()).toBe(4);
      await write(authority, wslCrews, { Ubuntu: atLegacyLimits() });
      expect(await version()).toBe(3);
    });

    it("writes version 3 again once the crews shrink back within the limits", async () => {
      const authority = await open();
      await write(authority, crews, [...atLegacyLimits(), crew(24)]);
      expect(await version()).toBe(4);
      await write(authority, crews, atLegacyLimits());
      expect(await version()).toBe(3);
      // An unrelated write keeps the stamp the content needs.
      await write(authority, crews, [crew(0, 7)]);
      await write(authority, theme, "light");
      expect(await version()).toBe(4);
    });

    it("keeps a v3 document from the previous app at v3 on the next write", async () => {
      await writeFile(
        settingsPath,
        JSON.stringify({
          [SETTINGS_DOCUMENT_VERSION_KEY]: 3,
          crews: atLegacyLimits(),
          themeMode: "dark",
        }),
      );
      const authority = await open();
      await write(authority, theme, "light");
      expect(await version()).toBe(3);
      expect((await disk()).crews).toHaveLength(24);
    });

    it("refuses and preserves a v6 document written by a newer app", async () => {
      const contents = JSON.stringify({ [SETTINGS_DOCUMENT_VERSION_KEY]: 6, crews: [crew(0, 7)] });
      await writeFile(settingsPath, contents);
      await expect(open()).rejects.toThrow(/unsupported document version/);
      expect(await readFile(settingsPath, "utf8")).toBe(contents);
    });

    it("keeps legacy 11-kind threadDocksOrder at v3 across unrelated writes and admits subsequent writes", async () => {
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
      await writeFile(
        settingsPath,
        JSON.stringify({
          [SETTINGS_DOCUMENT_VERSION_KEY]: 3,
          threadDocksOrder: legacy11Order,
          themeMode: "dark",
        }),
      );
      const authority = await open();
      await write(authority, theme, "light");
      expect(await version()).toBe(3);
      expect((await disk()).threadDocksOrder).toEqual(legacy11Order);
      // Subsequent write must pass assertSettingsDocumentWriteAdmission cleanly.
      await write(authority, theme, "dark");
      expect(await version()).toBe(3);
      expect((await disk()).threadDocksOrder).toEqual(legacy11Order);
    });

    it("writes v5 only when crossagents or workflows move away from agents and drops back to v3/v4 when returned", async () => {
      const threadDocksOrder: SettingsSubject = { kind: "field", field: "threadDocksOrder" };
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
      const adjacentOrder = [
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
      ] as const;
      const authority = await open();
      await write(authority, threadDocksOrder, customOrder);
      expect(await version()).toBe(5);
      expect((await disk()).threadDocksOrder).toEqual(customOrder);
      await authority.close();

      const reopened = await open();
      expect(reopened.readSettings().threadDocksOrder).toEqual(customOrder);
      await write(reopened, threadDocksOrder, adjacentOrder);
      expect(await version()).toBe(3);
      expect((await disk()).threadDocksOrder).toEqual(stripSplitAgentThreadDocks(adjacentOrder));

      // Over-limit crews with adjacent order stay at v4 instead of v5.
      await write(reopened, crews, [crew(0, 7)]);
      expect(await version()).toBe(4);
      // Moving crossagents away while over-limit crews exist upgrades to v5.
      await write(reopened, threadDocksOrder, customOrder);
      expect(await version()).toBe(5);
      // Returning adjacent order drops back to v4 while over-limit crews exist.
      await write(reopened, threadDocksOrder, adjacentOrder);
      expect(await version()).toBe(4);
    });
  });
});

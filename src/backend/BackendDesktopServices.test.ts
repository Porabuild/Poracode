import type { CrossHostThreadReadRelay } from "@/host/remote/server/crossHostThreadReadRelay";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RemoteAccessServer } from "@/host/remote/RemoteAccessServer";

const mocks = vi.hoisted(() => ({
  onProjectThreadDataChanged: vi.fn<() => () => void>(() => () => {}),
  threads: [] as import("@/shared/contracts").Thread[],
  dbMarkLiveThreadsInactive:
    vi.fn<
      (
        pending: readonly string[],
        blocked: readonly string[],
        only?: readonly string[],
        admitted?: readonly unknown[],
      ) => void
    >(),
  durableOptions: [] as Array<Record<string, unknown>>,
  durableInstances: [] as Array<{
    gitSummaries: {
      getSummaries: ReturnType<typeof vi.fn<() => Record<string, never>>>;
      setSupplementalSummaries: ReturnType<typeof vi.fn>;
      clearSupplementalSummaries: ReturnType<typeof vi.fn<() => void>>;
    };
    deviceWorkspace: { preparePreview: ReturnType<typeof vi.fn<() => Promise<void>>> };
    startIngress: ReturnType<typeof vi.fn<() => Promise<void>>>;
    startBackgroundServices: ReturnType<typeof vi.fn<() => void>>;
    handleSupervisorReset: ReturnType<typeof vi.fn<() => void>>;
  }>,
  settingsAccessOptions: [] as Array<Record<string, unknown>>,
  settingsSnapshot: null as unknown,
  settingsAccesses: [] as Array<{
    call: ReturnType<typeof vi.fn>;
    editSettingsField: ReturnType<typeof vi.fn>;
    commitCompatPatch: ReturnType<typeof vi.fn>;
    editPreferences: ReturnType<
      typeof vi.fn<
        (compute: (settings: SharedSettings) => SharedSettings) => Promise<{ status: "committed" }>
      >
    >;
    dispose: ReturnType<typeof vi.fn<() => Promise<void>>>;
  }>,
  createDesktopRemoteAccessController: vi.fn<
    (options: unknown) => {
      getServer: () => Pick<
        RemoteAccessServer,
        "moveAppThreadToWorktree" | "handoffAppThread" | "editAppCatalog"
      > | null;
      handleSupervisorEvent: () => void;
      handleSupervisorReset: () => void;
      updateGitSummaries: () => void;
      startIfEnabled: () => Promise<void>;
      dispose: () => Promise<void>;
    }
  >(() => ({
    getServer: () => null,
    handleSupervisorEvent: () => {},
    handleSupervisorReset: () => {},
    updateGitSummaries: () => {},
    startIfEnabled: () => Promise.resolve(),
    dispose: () => Promise.resolve(),
  })),
}));

vi.mock("@/host/db", () => ({
  dbGetProjects: vi.fn<() => never[]>(() => []),
  dbGetThreads: () => mocks.threads,
  dbGetThread: (threadId: string) => mocks.threads.find((thread) => thread.id === threadId) ?? null,
  dbRecoverLiveThreads: mocks.dbMarkLiveThreadsInactive,
  dbProjectRecovery: async ({ blocked }: { blocked: string[] }) => {
    mocks.dbMarkLiveThreadsInactive([], blocked, undefined, []);
    const rows = mocks.threads as import("@/shared/contracts").Thread[];
    return {
      queue: rows.filter((row) => !blocked.includes(row.id)).map((row) => row.id),
      updates: rows.filter((row) => row.status === "error" || row.status === "inactive"),
    };
  },
  onProjectThreadDataChanged: mocks.onProjectThreadDataChanged,
}));

vi.mock("@/backend/remote/DesktopRemoteAccessController", () => ({
  createDesktopRemoteAccessController: mocks.createDesktopRemoteAccessController,
}));

vi.mock("@/host/remote/pairingInfo", () => ({
  getRemoteAccessPairingInfo: vi.fn<() => null>(() => null),
}));

vi.mock("@/host/profile", () => ({
  getProfileCoreStats: vi.fn<() => null>(() => null),
  getProfileDevicesResponse: vi.fn<() => null>(() => null),
  getProfileIdentityResponse: vi.fn<() => null>(() => null),
  getProfileTokenStats: vi.fn<() => null>(() => null),
  setProfileIdentityResponse: vi.fn<() => null>(() => null),
}));

vi.mock("@/host/sharedSettingsFile", () => ({
  readSharedSettingsFile: vi.fn<() => Record<string, never>>(() => ({})),
  writeSharedSettingsFile: vi.fn<() => void>(() => {}),
}));

vi.mock("./BackendDurableServices", () => ({
  BackendDurableServices: class {
    deviceWorkspace = { preparePreview: vi.fn<() => Promise<void>>(async () => {}) };
    scheduleService = {};
    prWatchService = {};
    gitStateService = {};
    gitSummaries = {
      getSummaries: vi.fn<() => Record<string, never>>(() => ({})),
      setSupplementalSummaries: vi.fn<(summaries: Record<string, never>) => void>(),
      clearSupplementalSummaries: vi.fn<() => void>(),
    };
    projectWatchLeases = { durable: "project-watch-leases" };
    startIngress = vi.fn<() => Promise<void>>(() => Promise.resolve());
    constructor(durableOptions: Record<string, unknown>) {
      mocks.durableOptions.push(durableOptions);
      mocks.durableInstances.push(this as never);
    }
    getSupervisorExtraEnv = () => ({});
    startBackgroundServices = vi.fn<() => void>(() => {});
    observeMemorySettings = () => {};
    observeSupervisorEvent = () => {};
    handleSupervisorReset = vi.fn<() => void>();
    handleSupervisorStarted = vi.fn<() => void>();
    dispose = () => {};
  },
}));

vi.mock("./BackendSettingsService", () => ({
  createBackendSettingsAccess: (accessOptions: Record<string, unknown>) => {
    mocks.settingsAccessOptions.push(accessOptions);
    const access = {
      call: vi.fn<() => Promise<SharedSettings>>(
        async () => mocks.settingsSnapshot as SharedSettings,
      ),
      editSettingsField: vi.fn<() => Promise<null>>(async () => null),
      commitCompatPatch: vi.fn<() => Promise<null>>(async () => null),
      editPreferences: vi.fn<
        (compute: (settings: SharedSettings) => SharedSettings) => Promise<{ status: "committed" }>
      >(async () => ({ status: "committed" })),
      dispose: vi.fn<() => Promise<void>>(async () => {}),
    };
    mocks.settingsAccesses.push(access);
    return access;
  },
}));

vi.mock("./BackendRemoteBrowserProxy", () => ({
  BackendRemoteBrowserProxy: class {
    publish = () => {};
    dispose = () => {};
  },
}));

vi.mock("@/host/remote/server/imageCardVariantGenerator", () => ({
  generateImageCardVariant: vi.fn<() => null>(() => null),
}));
vi.mock("@/host/remote/server/imagePreviewGenerator", () => ({
  generateImagePreview: vi.fn<() => null>(() => null),
}));

import { affectsShellProjection, BackendDesktopServices } from "./BackendDesktopServices";
import type { BackendHostCore } from "./BackendHostCore";
import type {
  BackendHostInitializePayload,
  BackendNativeRequest,
} from "@/shared/backendHostProtocol";
import {
  UNKNOWN_HOST_SERVICE_CAPABILITIES,
  type HostServiceCapabilities,
} from "@/shared/hostControlProtocol";
import { writeSharedSettingsFile } from "@/host/sharedSettingsFile";
import { defaultSharedSettings, type SharedSettings } from "@/shared/settings";
import type { Project } from "@/shared/contracts";
import { ExecutionCustodyJournal } from "./executionCustody/ExecutionCustodyJournal.testFixtures";

function initialize(
  desktop: boolean,
  hostCapabilities?: HostServiceCapabilities,
): BackendHostInitializePayload {
  return {
    baseDir: "/data",
    dbPath: "/data/state.sqlite",
    supervisor: {
      appVersion: "test",
      isDev: false,
      supervisorPath: "/supervisor.cjs",
      wslHelpersDir: "/wsl",
      secretStorageKey: "secret",
    },
    ...(desktop
      ? {
          desktop: {
            channel: "stable" as const,
            settingsPath: "/data/settings.json",
            ...(hostCapabilities ? { hostCapabilities } : {}),
          },
        }
      : {}),
  };
}

function options(desktop: boolean) {
  mocks.settingsSnapshot = defaultSharedSettings;
  return {
    hostId: "desktop-1",
    initialize: initialize(desktop),
    host: {
      getDataCustody: vi.fn<BackendHostCore["getDataCustody"]>(() => ({
        generation: "fixture-fence",
        assertActive: vi.fn<() => void>(),
      })),
      assertPreparedDatabaseForWrite: vi.fn<BackendHostCore["assertPreparedDatabaseForWrite"]>(),
      supervisorClient: { call: vi.fn<() => null>(() => null) },
    } as unknown as BackendHostCore,
    requestNative: vi.fn<(request: never) => Promise<unknown>>(() => Promise.resolve(null)),
    emitNativeEvent: vi.fn<(event: never) => void>(() => {}),
    reportError: vi.fn<(error: unknown) => void>(() => {}),
    setRemoteEventInterests: vi.fn<(interests: never) => void>(() => {}),
  };
}

describe("BackendDesktopServices settings custody wiring", () => {
  it("wires and advertises foreign reads only on the desktop composition", async () => {
    const desktop = options(true);
    void new BackendDesktopServices(desktop);
    const relay = (
      mocks.createDesktopRemoteAccessController.mock.calls.at(-1)![0] as {
        crossHostReadRelay: CrossHostThreadReadRelay;
      }
    ).crossHostReadRelay;
    const registration = {
      targetThreadId: "receiver",
      sourceHostId: "mac",
      sourceThreadId: "source",
      grantId: "5704a46b-a965-44fe-983e-e00a0d2288b0",
      responder: "managed" as const,
      ttlMs: 60_000,
    };
    const reference = relay.register("managed-session", registration)!;
    const nonce = "f23073ab-110d-4745-a574-219634e1b080";
    relay.connect("other-session", nonce, () => true);
    expect(
      relay.register("other-session", {
        ...registration,
        reference,
        responder: "relay",
        socketNonce: nonce,
      }),
    ).toBeUndefined();
    const request = { version: 1, threadId: reference } as const;
    const result = { threadId: request.threadId, messageCount: 0, items: [] };
    desktop.requestNative.mockResolvedValueOnce(result);
    const read = mocks.durableOptions.at(-1)?.readCrossHostThread as (
      input: typeof request & { before?: number },
      receivingThreadId: string,
      signal?: AbortSignal,
    ) => Promise<unknown>;
    expect(mocks.createDesktopRemoteAccessController.mock.calls.at(-1)?.[0]).toMatchObject({
      crossHostThreadReads: true,
    });
    await expect(read(request, "receiver")).resolves.toEqual(result);
    expect(desktop.requestNative).toHaveBeenCalledWith({
      operation: "cross-host-thread-read",
      payload: { ...request, receivingThreadId: "receiver" },
    });
    const item = { itemId: "one", role: "user", type: "user_message", state: "completed" };
    for (const page of [
      { ...result, nextCursor: 1 },
      { ...result, messageCount: 1, items: [item], nextCursor: 8 },
      { ...result, messageCount: 1, items: [item], nextCursor: 9 },
    ]) {
      desktop.requestNative.mockResolvedValueOnce(page);
      await expect(read({ ...request, before: 8 }, "receiver")).rejects.toThrow(
        "The desktop returned an invalid thread page.",
      );
    }
    desktop.requestNative.mockResolvedValueOnce({
      ...result,
      messageCount: 1,
      items: [item],
      nextCursor: 7,
    });
    await expect(read({ ...request, before: 8 }, "receiver")).resolves.toMatchObject({
      nextCursor: 7,
    });
    const nativeReply = Promise.withResolvers<unknown>();
    desktop.requestNative.mockReturnValueOnce(nativeReply.promise);
    const controller = new AbortController();
    const removeListener = vi.spyOn(controller.signal, "removeEventListener");
    const pending = read(request, "receiver", controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "cancelled" });
    expect(removeListener).toHaveBeenCalledWith("abort", expect.any(Function));
    nativeReply.resolve(result);
    const callsBeforeAbort = desktop.requestNative.mock.calls.length;
    await expect(read(request, "receiver", controller.signal)).rejects.toMatchObject({
      code: "cancelled",
    });
    expect(desktop.requestNative).toHaveBeenCalledTimes(callsBeforeAbort);
    const standalone = options(false);
    void new BackendDesktopServices(standalone);
    expect(mocks.durableOptions.at(-1)).not.toHaveProperty("readCrossHostThread");
  });

  it("forwards manual memory sync only to the owning desktop client", async () => {
    const desktop = options(true);
    desktop.requestNative
      .mockResolvedValueOnce({ syncedHosts: 2, changed: true })
      .mockResolvedValueOnce({ type: "not-started", message: "Open the main window." });
    void new BackendDesktopServices(desktop);
    const syncMemory = mocks.durableOptions.at(-1)?.syncMemory as () => Promise<unknown>;
    await expect(syncMemory()).resolves.toEqual({ syncedHosts: 2, changed: true });
    expect(desktop.requestNative).toHaveBeenCalledExactlyOnceWith({
      operation: "memory-sync",
      payload: { version: 1 },
    });
    await expect(syncMemory()).rejects.toThrow("Open the main window.");

    const standalone = options(false);
    void new BackendDesktopServices(standalone);
    expect(mocks.durableOptions.at(-1)).not.toHaveProperty("syncMemory");
    expect(standalone.requestNative).not.toHaveBeenCalled();
  });

  it("forwards the real fence generation and invokes the live Core assertion", async () => {
    const opts = options(true);
    const assertActive = vi.fn<(generation?: string) => void>();
    vi.spyOn(opts.host, "getDataCustody").mockReturnValue({
      generation: "owned-fence",
      assertActive,
    });
    void new BackendDesktopServices(opts);
    const injected = mocks.settingsAccessOptions.at(-1)! as unknown as Parameters<
      typeof import("./BackendSettingsService").createBackendSettingsAccess
    >[0];
    expect(opts.host.getDataCustody).not.toHaveBeenCalled();
    const lease = injected.lease();
    expect(lease.paths.dataRoot).toBe(opts.initialize.baseDir);
    expect(lease.generation).toBe("owned-fence");
    lease.assertActive("owned-fence");
    expect(assertActive).toHaveBeenLastCalledWith("owned-fence");
    await injected.assertPreparedDatabaseForWrite();
    expect(opts.host.assertPreparedDatabaseForWrite).toHaveBeenCalledExactlyOnceWith(
      opts.initialize.baseDir,
    );
    vi.spyOn(opts.host, "assertPreparedDatabaseForWrite").mockImplementation(() => {
      throw new Error("fixture database changed");
    });
    expect(() => injected.assertPreparedDatabaseForWrite()).toThrow("fixture database changed");
    assertActive.mockImplementation(() => {
      throw new Error("fixture fence lost");
    });
    expect(() => lease.assertActive()).toThrow("fixture fence lost");
  });
  it("requires custody lazily when configured settings open", () => {
    const opts = options(true);
    vi.spyOn(opts.host, "getDataCustody").mockReturnValue(null);
    void new BackendDesktopServices(opts);
    expect(opts.host.getDataCustody).not.toHaveBeenCalled();
    const injected = mocks.settingsAccessOptions.at(-1)! as unknown as Parameters<
      typeof import("./BackendSettingsService").createBackendSettingsAccess
    >[0];
    expect(() => injected.lease()).toThrow("active data custody");
  });
  it("constructs unconfigured helpers without asking for desktop custody", () => {
    const opts = options(false);
    vi.spyOn(opts.host, "getDataCustody").mockReturnValue(null);
    void new BackendDesktopServices(opts);
    expect(opts.host.getDataCustody).not.toHaveBeenCalled();
    const injected = mocks.settingsAccessOptions.at(-1)! as unknown as Parameters<
      typeof import("./BackendSettingsService").createBackendSettingsAccess
    >[0];
    expect(() => injected.settingsPath()).toThrow("not configured");
  });
});

describe("BackendDesktopServices projection invalidation", () => {
  it("never turns shell projection reads into another invalidation", () => {
    expect(affectsShellProjection("dbGetProjects")).toBe(false);
    expect(affectsShellProjection("dbGetThreads")).toBe(false);
    expect(affectsShellProjection("dbGetState")).toBe(false);
    expect(affectsShellProjection("dbUpsertProject")).toBe(true);
    expect(affectsShellProjection("dbUpsertThread")).toBe(true);
  });
});

describe("BackendDesktopServices settings notifications", () => {
  it("updates the cached snapshot on commit and refuses reads after its lease generation retires", async () => {
    const serviceOptions = options(true);
    void new BackendDesktopServices(serviceOptions);

    const controllerOptions = mocks.createDesktopRemoteAccessController.mock.calls.at(-1)![0] as {
      settingsWrites: { ready(): Promise<void>; readSettings(): SharedSettings };
    };
    await controllerOptions.settingsWrites.ready();
    expect(controllerOptions.settingsWrites.readSettings()).toEqual(defaultSharedSettings);

    const updated = { ...defaultSharedSettings, themeMode: "dark" as const };
    const { onChanged } = mocks.settingsAccessOptions.at(-1)! as {
      onChanged(settings: SharedSettings, change: unknown): void;
    };
    onChanged(updated, { status: "committed", changes: [] });
    expect(controllerOptions.settingsWrites.readSettings()).toEqual(updated);

    const custody = serviceOptions.host.getDataCustody as ReturnType<typeof vi.fn>;
    custody.mockReturnValue(null);
    expect(() => controllerOptions.settingsWrites.readSettings()).toThrow(
      "Desktop settings require active data custody.",
    );
    custody.mockReturnValue({
      generation: "replacement-fence",
      assertActive: vi.fn<() => void>(),
    });
    expect(() => controllerOptions.settingsWrites.readSettings()).toThrow(
      "Desktop settings custody generation changed.",
    );
  });

  it("invalidates plugin inventory even when package changes keep the same manifest version", async () => {
    const serviceOptions = options(true);
    void new BackendDesktopServices(serviceOptions);
    const controllerOptions = mocks.createDesktopRemoteAccessController.mock.calls.at(-1)![0] as {
      settingsWrites: { ready(): Promise<void> };
    };
    await controllerOptions.settingsWrites.ready();
    const accessOptions = mocks.settingsAccessOptions.at(-1)!;
    const { onChanged } = accessOptions as {
      onChanged(settings: SharedSettings, change: unknown): void;
    };
    onChanged(defaultSharedSettings, {
      status: "committed",
      changes: [{ subject: { kind: "field", field: "installedPlugins" } }],
    });
    expect(serviceOptions.emitNativeEvent).toHaveBeenCalledWith({
      type: "shared-settings-changed",
      settings: defaultSharedSettings,
      pluginInventoryChanged: true,
    });
  });

  it("keeps an acknowledged app-controls preference edit successful when notifying main fails", async () => {
    const serviceOptions = options(true);
    const error = new Error("Fixture main disconnected");
    serviceOptions.emitNativeEvent.mockImplementationOnce(() => {
      throw error;
    });
    void new BackendDesktopServices(serviceOptions);
    const controllerOptions = mocks.createDesktopRemoteAccessController.mock.calls.at(-1)![0] as {
      settingsWrites: { ready(): Promise<void> };
    };
    await controllerOptions.settingsWrites.ready();
    const durable = mocks.durableOptions.at(-1) as unknown as {
      editPreferences(compute: (settings: SharedSettings) => SharedSettings): Promise<unknown>;
    };
    const access = mocks.settingsAccesses.at(-1)!;
    const accessOptions = mocks.settingsAccessOptions.at(-1)!;
    // Mirror the real access contract: the committed broadcast is
    // fire-and-forget and reports failures instead of throwing into the
    // durable event path.
    access.editPreferences.mockImplementation(async (compute) => {
      const { onChanged, reportError } = accessOptions as {
        onChanged: (settings: SharedSettings) => void;
        reportError?: (error: unknown) => void;
      };
      void Promise.resolve()
        .then(() => onChanged(compute(defaultSharedSettings)))
        .catch((notifyError: unknown) => reportError?.(notifyError));
      return { status: "committed" };
    });

    await expect(durable.editPreferences((current) => current)).resolves.toEqual({
      status: "committed",
    });
    // The settings authority owns the document; no direct file patch remains.
    expect(writeSharedSettingsFile).not.toHaveBeenCalled();
    await new Promise((resolve) => setImmediate(resolve));
    expect(serviceOptions.emitNativeEvent).toHaveBeenCalledExactlyOnceWith({
      type: "shared-settings-changed",
      settings: defaultSharedSettings,
    });
    expect(serviceOptions.reportError).toHaveBeenCalledExactlyOnceWith(error);
  });

  it("retries a settings snapshot open that failed before loading committed state", async () => {
    const serviceOptions = options(true);
    void new BackendDesktopServices(serviceOptions);
    const controllerOptions = mocks.createDesktopRemoteAccessController.mock.calls.at(-1)![0] as {
      settingsWrites: { ready(): Promise<void>; readSettings(): SharedSettings };
    };
    const access = mocks.settingsAccesses.at(-1)!;
    access.call
      .mockRejectedValueOnce(new Error("Native settings reader unavailable."))
      .mockResolvedValueOnce(defaultSharedSettings);

    await expect(controllerOptions.settingsWrites.ready()).rejects.toThrow(
      "Native settings reader unavailable.",
    );
    await expect(controllerOptions.settingsWrites.ready()).resolves.toBeUndefined();
    expect(access.call).toHaveBeenCalledTimes(2);
    expect(controllerOptions.settingsWrites.readSettings()).toEqual(defaultSharedSettings);
  });

  it("preserves a committed notification received while the initial snapshot is loading", async () => {
    const serviceOptions = options(true);
    void new BackendDesktopServices(serviceOptions);
    const controllerOptions = mocks.createDesktopRemoteAccessController.mock.calls.at(-1)![0] as {
      settingsWrites: { ready(): Promise<void>; readSettings(): SharedSettings };
    };
    const access = mocks.settingsAccesses.at(-1)!;
    const initialSnapshot = Promise.withResolvers<SharedSettings>();
    access.call.mockReturnValueOnce(initialSnapshot.promise);
    const opening = controllerOptions.settingsWrites.ready();

    // The real authority captures custody before its first native read. A
    // concurrent committed edit is therefore eligible to notify during seed.
    (mocks.settingsAccessOptions.at(-1)!.lease as () => unknown)();
    const committed = { ...defaultSharedSettings, themeMode: "dark" as const };
    (
      mocks.settingsAccessOptions.at(-1)!.onChanged as (
        settings: SharedSettings,
        change: unknown,
      ) => void
    )(committed, { status: "committed", changes: [] });
    initialSnapshot.resolve(defaultSharedSettings);

    await expect(opening).resolves.toBeUndefined();
    expect(controllerOptions.settingsWrites.readSettings()).toEqual(committed);
    expect(serviceOptions.emitNativeEvent).toHaveBeenCalledWith({
      type: "shared-settings-changed",
      settings: committed,
    });
  });

  it("drops a settings notification from a retired custody generation", async () => {
    const serviceOptions = options(true);
    void new BackendDesktopServices(serviceOptions);
    const controllerOptions = mocks.createDesktopRemoteAccessController.mock.calls.at(-1)![0] as {
      settingsWrites: { ready(): Promise<void> };
    };
    await controllerOptions.settingsWrites.ready();
    const onChanged = (
      mocks.settingsAccessOptions.at(-1)! as {
        onChanged(settings: SharedSettings, change: unknown): void;
      }
    ).onChanged;
    const custody = serviceOptions.host.getDataCustody as ReturnType<typeof vi.fn>;
    custody.mockReturnValue({
      generation: "replacement-fence",
      assertActive: vi.fn<() => void>(),
    });

    onChanged(defaultSharedSettings, {
      status: "committed",
      changes: [{ subject: { kind: "field", field: "installedPlugins" } }],
    });

    expect(serviceOptions.emitNativeEvent).not.toHaveBeenCalled();
  });
});

describe("BackendDesktopServices supervisor reset", () => {
  beforeEach(() => {
    mocks.createDesktopRemoteAccessController.mockClear();
    mocks.dbMarkLiveThreadsInactive.mockReset();
    mocks.threads = [];
  });

  it("reports renderer presence and drops supplemental summaries once no window remains", async () => {
    const services = new BackendDesktopServices(options(true));
    const durable = mocks.durableInstances.at(-1)!;
    const hasRendererWindow = mocks.durableOptions.at(-1)?.hasRendererWindow as () => boolean;

    await services.call("setRendererWindowPresent", { present: true });
    expect(hasRendererWindow()).toBe(true);
    expect(durable.gitSummaries.clearSupplementalSummaries).not.toHaveBeenCalled();

    await services.call("setRendererWindowPresent", { present: false });
    expect(hasRendererWindow()).toBe(false);
    expect(durable.gitSummaries.clearSupplementalSummaries).toHaveBeenCalledOnce();
  });

  it("forwards supervisor reset to the desktop remote controller", () => {
    const handleSupervisorReset = vi.fn<() => void>(() => {});
    mocks.createDesktopRemoteAccessController.mockImplementationOnce(() => ({
      getServer: () => null,
      handleSupervisorEvent: () => {},
      handleSupervisorReset,
      updateGitSummaries: () => {},
      startIfEnabled: () => Promise.resolve(),
      dispose: () => Promise.resolve(),
    }));
    const services = new BackendDesktopServices(options(true));

    services.handleSupervisorReset();

    expect(handleSupervisorReset).toHaveBeenCalledOnce();
    expect(mocks.durableInstances.at(-1)?.handleSupervisorReset).toHaveBeenCalledOnce();
    expect(
      mocks.durableInstances.at(-1)!.handleSupervisorReset.mock.invocationCallOrder[0],
    ).toBeLessThan(handleSupervisorReset.mock.invocationCallOrder[0]!);
  });

  it("publishes a recovery error rather than inactivity for blocked custody", async () => {
    const dir = mkdtempSync(join(tmpdir(), "poracode-desktop-custody-"));
    const journal = ExecutionCustodyJournal.open({
      path: join(dir, "custody.sqlite"),
      ownerGeneration: randomUUID(),
      writerGeneration: randomUUID(),
    });
    try {
      const operationId = randomUUID();
      journal.prepareControlledLaunch({ operationId, launch: { threadId: "blocked" } });
      journal.markLaunchDispatching(operationId);
      journal.markOwnerLost(operationId);
      const base = {
        projectId: "project",
        title: "Fixture",
        agentKind: "fixture",
        config: { model: "model" },
        status: "working" as const,
        attention: "working" as const,
        canResumeWithConfig: true,
        archived: false,
        done: false,
        starred: false,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      };
      mocks.threads = [
        { ...base, id: "blocked" },
        { ...base, id: "unrelated" },
      ];
      mocks.dbMarkLiveThreadsInactive.mockImplementation((_pending, blocked) => {
        mocks.threads = mocks.threads.map((thread) =>
          blocked.includes(thread.id)
            ? {
                ...thread,
                status: "error",
                attention: "error",
                errorMessage: "Execution custody is unresolved.",
              }
            : { ...thread, status: "inactive", attention: "none" },
        );
      });
      const config = options(true);
      config.host.recoveryBlockedThreadIds = () => journal.recoveryBlockedThreadIds();
      const services = new BackendDesktopServices(config);
      const events = await services.markLiveThreadsInactive();
      expect(mocks.dbMarkLiveThreadsInactive).toHaveBeenCalledWith([], ["blocked"], undefined, []);
      expect(events).toContainEqual(
        expect.objectContaining({ threadId: "blocked", status: "error" }),
      );
      expect(events).not.toContainEqual(
        expect.objectContaining({ threadId: "blocked", status: "inactive" }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({ threadId: "unrelated", status: "inactive" }),
      );
    } finally {
      mocks.threads = [];
      journal.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resets durable schedules without desktop remote access", () => {
    const services = new BackendDesktopServices(options(false));

    expect(() => services.handleSupervisorReset()).not.toThrow();
    expect(mocks.durableInstances.at(-1)?.handleSupervisorReset).toHaveBeenCalledOnce();
    expect(mocks.createDesktopRemoteAccessController).not.toHaveBeenCalled();
  });
});

describe("BackendDesktopServices project watch leases", () => {
  it("forwards compound worktree removal to the owning supervisor mutation lock", async () => {
    const config = options(true);
    const locked: string[] = [];
    config.host.supervisorClient.runThreadMutation = async (threadId, operation) => {
      locked.push(threadId);
      return operation();
    };
    mocks.createDesktopRemoteAccessController.mockClear();
    const services = new BackendDesktopServices(config);
    const controllerOptions = mocks.createDesktopRemoteAccessController.mock.calls.at(-1)?.[0] as {
      runThreadMutation: typeof config.host.supervisorClient.runThreadMutation;
    };
    await expect(
      controllerOptions.runThreadMutation("thread", async () => "removed"),
    ).resolves.toBe("removed");
    expect(locked).toEqual(["thread"]);
    await services.dispose();
  });

  it("hands the durable lease registry to the desktop remote controller", () => {
    mocks.createDesktopRemoteAccessController.mockClear();
    const services = new BackendDesktopServices(options(true));
    expect(services).toBeDefined();
    const controllerOptions = mocks.createDesktopRemoteAccessController.mock.calls.at(-1)?.[0] as {
      projectWatchLeases?: unknown;
    };

    expect(controllerOptions.projectWatchLeases).toBe(
      (mocks.durableInstances.at(-1) as unknown as { projectWatchLeases: unknown })
        .projectWatchLeases,
    );
  });

  it("forwards a supervisor start to the durable lease re-apply", () => {
    const services = new BackendDesktopServices(options(false));

    services.handleSupervisorStarted();

    const durable = mocks.durableInstances.at(-1) as unknown as {
      handleSupervisorStarted: ReturnType<typeof vi.fn<() => void>>;
    };
    expect(durable.handleSupervisorStarted).toHaveBeenCalledOnce();
  });
});

describe("BackendDesktopServices fire-and-forget native requests", () => {
  const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

  /**
   * Fire-and-forget native requests must never leak a rejection to the
   * process-level handler that would kill the shared backend.
   */
  const withoutUnhandledRejections = async (body: () => Promise<void>): Promise<void> => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      await body();
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  };

  function servicesWithPendingNative() {
    const pending: Array<{
      operation: BackendNativeRequest["operation"];
      resolve: (value: unknown) => void;
      reject: (error: unknown) => void;
    }> = [];
    const serviceOptions = options(true);
    const requestNative = vi.fn<(request: BackendNativeRequest) => Promise<unknown>>(
      (request) =>
        new Promise<unknown>((resolve, reject) => {
          pending.push({ operation: request.operation, resolve, reject });
        }),
    );
    serviceOptions.requestNative = requestNative as never;
    void new BackendDesktopServices(serviceOptions);
    const durable = mocks.durableOptions[mocks.durableOptions.length - 1] as {
      openThreadInUi: (threadId: string) => boolean;
    };
    const remoteOptions = (
      mocks.createDesktopRemoteAccessController.mock.calls as Array<
        [{ updates: { install: () => void } }]
      >
    ).at(-1)![0];
    return { pending, reportError: serviceOptions.reportError, durable, remoteOptions };
  }

  it("reports a failed open-thread instead of leaking the rejection", () =>
    withoutUnhandledRejections(async () => {
      const { pending, reportError, durable } = servicesWithPendingNative();

      expect(durable.openThreadInUi("thread-1")).toBe(true);
      expect(pending.map((call) => call.operation)).toEqual(["open-thread"]);
      pending[0]!.reject(new Error("No active main window."));
      await flush();

      expect(reportError).toHaveBeenCalledOnce();
      expect((reportError.mock.calls[0]![0] as Error).message).toBe(
        'Failed to open thread "thread-1" in the desktop UI: No active main window.',
      );
    }));

  it("reports a failed install-update instead of leaking the rejection", () =>
    withoutUnhandledRejections(async () => {
      const { pending, reportError, remoteOptions } = servicesWithPendingNative();

      remoteOptions.updates.install();
      expect(pending.map((call) => call.operation)).toEqual(["install-update"]);
      pending[0]!.reject(new Error("Updater is disabled."));
      await flush();

      expect(reportError).toHaveBeenCalledOnce();
      expect((reportError.mock.calls[0]![0] as Error).message).toBe(
        "Failed to install the pending update: Updater is disabled.",
      );
    }));
});

describe("BackendDesktopServices supervisor preparation", () => {
  beforeEach(() => {
    mocks.durableOptions.length = 0;
    mocks.durableInstances.length = 0;
  });

  it("delegates to the durable single-flight start and retries after a failure", async () => {
    const services = new BackendDesktopServices(options(true));
    const durable = mocks.durableInstances[0]!;

    durable.startIngress.mockRejectedValueOnce(new Error("Ingress failed to start."));
    // The failure must not latch preparation off: the next supervisor start
    // attempt retries the ingress instead of silently skipping it forever.
    await expect(services.prepareSupervisor()).rejects.toThrow("Ingress failed to start.");
    await expect(services.prepareSupervisor()).resolves.toBeUndefined();
    expect(durable.startIngress).toHaveBeenCalledTimes(2);
  });

  it("forwards supervisor preparation to the durable start", async () => {
    const services = new BackendDesktopServices(options(true));
    const durable = mocks.durableInstances[0]!;

    // Concurrent dedupe is the durable single-flight's own contract; the
    // desktop layer must simply always delegate instead of latching.
    await services.prepareSupervisor();
    await services.prepareSupervisor();
    expect(durable.startIngress).toHaveBeenCalledTimes(2);
  });
});

describe("BackendDesktopServices project membership publication", () => {
  beforeEach(() => {
    mocks.createDesktopRemoteAccessController.mockClear();
  });

  it("publishes host-local project rows through the declaration-aware membership publisher", () => {
    const publishCatalogChanged = vi.fn<() => void>();
    const publishCatalogChangedRows = vi.fn<(projects: readonly Project[]) => void>();
    mocks.createDesktopRemoteAccessController.mockImplementationOnce((() => ({
      getServer: () => ({ publishCatalogChanged, publishCatalogChangedRows }),
      handleSupervisorEvent: () => {},
      handleSupervisorReset: () => {},
      updateGitSummaries: () => {},
      startIfEnabled: () => Promise.resolve(),
      dispose: () => Promise.resolve(),
    })) as never);
    const serviceOptions = options(true);
    const services = new BackendDesktopServices(serviceOptions);
    expect(services).toBeDefined();
    const controllerOptions = mocks.createDesktopRemoteAccessController.mock.calls.at(-1)?.[0] as {
      notifyProjectStateChanged(projects: readonly Project[]): void;
    };
    const project: Project = {
      id: "p1",
      name: "Project",
      location: { kind: "posix", path: "/repo" },
      createdAt: "2026-01-01T00:00:00.000Z",
    };

    controllerOptions.notifyProjectStateChanged([project]);

    // The rows are already in hand: the declaration-aware publisher receives
    // them and decides whether a full wire event is needed at all.
    expect(publishCatalogChangedRows).toHaveBeenCalledWith([project]);
    expect(publishCatalogChanged).not.toHaveBeenCalled();
    // The removed full-Project[] native relay is never emitted again.
    expect(serviceOptions.emitNativeEvent).not.toHaveBeenCalled();
  });

  it("runs App Controls catalog and lifecycle mutations without desktop navigation", async () => {
    const moveAppThreadToWorktree = vi.fn<RemoteAccessServer["moveAppThreadToWorktree"]>(
      async () => ({
        threadId: "thread",
        branch: "poracode/moved",
        worktreePath: "/fixture/moved",
        outcome: "moved",
        runtime: "not_reopened",
      }),
    );
    const handoffAppThread = vi.fn<RemoteAccessServer["handoffAppThread"]>(
      async ({ sourceThreadId }) => ({
        threadId: sourceThreadId,
        sourceThreadId,
        mode: "in_place",
        context: "thread-transcript",
        sourceDisposition: "continued",
      }),
    );
    const editAppCatalog = vi.fn<RemoteAccessServer["editAppCatalog"]>(async () => ({
      changed: true,
    }));
    mocks.createDesktopRemoteAccessController.mockImplementationOnce(() => ({
      getServer: () => ({ moveAppThreadToWorktree, handoffAppThread, editAppCatalog }),
      handleSupervisorEvent: () => {},
      handleSupervisorReset: () => {},
      updateGitSummaries: () => {},
      startIfEnabled: () => Promise.resolve(),
      dispose: () => Promise.resolve(),
    }));
    const serviceOptions = options(true);
    void new BackendDesktopServices(serviceOptions);
    const durable = mocks.durableOptions.at(-1) as unknown as {
      moveThreadToWorktree: RemoteAccessServer["moveAppThreadToWorktree"];
      editCatalog: RemoteAccessServer["editAppCatalog"];
      handoffThread(
        input: Parameters<RemoteAccessServer["handoffAppThread"]>[0],
      ): ReturnType<RemoteAccessServer["handoffAppThread"]>;
    };
    const input = { threadId: "thread", withChanges: true, operationKey: "move-1234" };
    await expect(durable.moveThreadToWorktree(input)).resolves.toMatchObject({
      worktreePath: "/fixture/moved",
    });
    expect(moveAppThreadToWorktree).toHaveBeenCalledExactlyOnceWith(input);
    const handoff = {
      sourceThreadId: "thread",
      agentKind: "fixture-target",
      config: { model: "target-model" },
      presentationMode: "gui",
      intent: "switch",
      withoutContext: false,
      operationKey: "handoff-1234",
    } as const;
    await expect(durable.handoffThread(handoff)).resolves.toMatchObject({ mode: "in_place" });
    expect(handoffAppThread).toHaveBeenCalledExactlyOnceWith(handoff, expect.any(String));
    const reorder = {
      kind: "reorder",
      projectId: "project-a",
      targetProjectId: "project-b",
      placement: "after",
    } as const;
    await expect(durable.editCatalog(reorder, "reorder-1234")).resolves.toEqual({
      changed: true,
    });
    expect(editAppCatalog).toHaveBeenCalledExactlyOnceWith(reorder, "reorder-1234");
    expect(serviceOptions.requestNative).not.toHaveBeenCalled();
  });
});

describe("BackendDesktopServices background services", () => {
  beforeEach(() => {
    mocks.durableOptions.length = 0;
    mocks.durableInstances.length = 0;
  });

  it("starts the durable background services that own the host housekeeping sweep", async () => {
    const services = new BackendDesktopServices(options(true));
    await services.startBackgroundServices();
    // Housekeeping is launched inside the durable layer's start (fire and
    // forget, no readiness block) and is asserted end-to-end in
    // BackendDurableServices.test.ts.
    expect(mocks.durableInstances[0]!.deviceWorkspace.preparePreview).toHaveBeenCalledOnce();
    expect(mocks.durableInstances[0]!.startBackgroundServices).toHaveBeenCalledTimes(1);
  });
});

describe("BackendDesktopServices environment composition (F-3)", () => {
  beforeEach(() => {
    mocks.createDesktopRemoteAccessController.mockClear();
  });

  function remoteOptionsOfLastCall(): {
    environments?: unknown;
    hostCapabilities?: { ssh?: boolean };
  } {
    const call = mocks.createDesktopRemoteAccessController.mock.calls.at(-1);
    expect(call).toBeDefined();
    return call![0] as { environments?: unknown; hostCapabilities?: { ssh?: boolean } };
  }

  it("passes the composed runtime and forces the declared ssh capability true", () => {
    const environments = { start: vi.fn<() => Promise<void>>(async () => {}) };
    const serviceOptions = options(true);
    serviceOptions.initialize = initialize(true, {
      ...UNKNOWN_HOST_SERVICE_CAPABILITIES,
      ssh: false,
    });
    void new BackendDesktopServices({ ...serviceOptions, environments: environments as never });

    const remoteOptions = remoteOptionsOfLastCall();
    expect(remoteOptions.environments).toBe(environments);
    // The declared capability is a statement about the actual composition,
    // never the stale payload: an environment runtime present means `ssh`.
    expect(remoteOptions.hostCapabilities?.ssh).toBe(true);
  });

  it("never upgrades the declared ssh capability without an environment runtime", () => {
    const serviceOptions = options(true);
    serviceOptions.initialize = initialize(true, {
      ...UNKNOWN_HOST_SERVICE_CAPABILITIES,
      ssh: true,
    });
    void new BackendDesktopServices(serviceOptions);

    const remoteOptions = remoteOptionsOfLastCall();
    expect(remoteOptions.environments).toBeUndefined();
    expect(remoteOptions.hostCapabilities?.ssh).toBe(false);
  });
});

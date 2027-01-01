import { mkdtempSync, rmSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app, dialog, type WebContents } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BloodFrontendRuntimeStatus } from "@/shared/experimentalRuntime";
import { resolvePoracodePaths } from "@/shared/poracodePaths";
import { createLocalIpcHandlers } from "./localHandlers";
import { prewarmManagedLoopbackBootstrap } from "../backend/managedLoopbackBootstrapPrewarm";

vi.mock("electron", () => ({
  app: {
    getPath: vi.fn<() => string>(() => "/tmp"),
    isPackaged: false,
    isEmojiPanelSupported: vi.fn<() => boolean>(() => true),
    showEmojiPanel: vi.fn<() => void>(),
  },
  clipboard: { write: vi.fn<() => Promise<void>>(async () => {}) },
  ClipboardItem: class ClipboardItem {},
  dialog: {
    showOpenDialog: vi.fn<() => Promise<never>>(),
    showSaveDialog: vi.fn<() => Promise<never>>(),
  },
  nativeImage: {
    createFromBuffer: vi.fn<() => { isEmpty(): boolean; toPNG(): Buffer }>(() => ({
      isEmpty: () => true,
      toPNG: () => Buffer.alloc(0),
    })),
  },
  shell: {
    openExternal: vi.fn<() => Promise<void>>(),
    showItemInFolder: vi.fn<() => void>(),
    openPath: vi.fn<() => Promise<string>>(),
  },
  BrowserWindow: class BrowserWindow {},
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readFile: vi.fn<(path: unknown, ...args: unknown[]) => Promise<unknown>>(
      actual.readFile as never,
    ),
    writeFile: vi.fn<(path: unknown, ...args: unknown[]) => Promise<void>>(
      actual.writeFile as never,
    ),
  };
});

let tempDir: string | undefined;
let handlers: ReturnType<typeof createLocalIpcHandlers>;

function createHandlers(
  getBrowserPanelManager: Parameters<
    typeof createLocalIpcHandlers
  >[0]["getBrowserPanelManager"] = () => null,
  callService: (...args: unknown[]) => Promise<unknown> = vi.fn<
    (...args: unknown[]) => Promise<unknown>
  >(async () => undefined),
): ReturnType<typeof createLocalIpcHandlers> {
  return createLocalIpcHandlers({
    getMainWindow: () => ({}) as never,
    getBrowserPanelManager,
    requirePoracodePaths: () => resolvePoracodePaths(tempDir ?? "/tmp"),
    updatePowerSaveBlocker: vi.fn<() => void>(),
    autoUpdater: {
      initialize: vi.fn<() => void>(),
      getStatus: vi.fn<() => null>(() => null),
      checkForUpdate: vi.fn<() => Promise<void>>(),
      startUpdateDownload: vi.fn<() => Promise<void>>(),
      installUpdate: vi.fn<() => void>(),
    },
    extractBrowserToWindow: vi.fn<() => void>(),
    injectBrowserToMain: vi.fn<() => void>(),
    requestRelaunch: vi.fn<() => void>(),
    database: {
      callDatabase: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => undefined),
    } as never,
    backendServices: {
      callService,
    } as never,
    revertCheckpoint: vi.fn<() => Promise<never>>(),
  });
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "poracode-local-handlers-"));
  handlers = createHandlers();
});

afterEach(() => {
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  }
});

describe("managed loopback bootstrap IPC", () => {
  it("delivers the sender's prewarmed credential through the existing handler", async () => {
    const sender = { session: {} } as WebContents;
    const bootstrap = {
      endpoint: "http://127.0.0.1:49152/",
      pairingUrl: "http://127.0.0.1:49152/#token=fixture",
    };
    prewarmManagedLoopbackBootstrap(sender, async () => bootstrap);
    await expect(
      Reflect.apply(handlers.getManagedLoopbackBootstrap, handlers, [{}, sender]),
    ).resolves.toBe(bootstrap);
  });
});

describe("attachment IPC handlers stay off the event loop", () => {
  it("leaves the loop free while a disk read is pending, then returns the bytes", async () => {
    let resolveRead: (bytes: Buffer) => void = () => {};
    vi.mocked(readFile).mockImplementationOnce(
      () =>
        new Promise<Buffer>((resolve) => {
          resolveRead = resolve;
        }) as never,
    );

    const pending: Promise<Uint8Array> = Promise.resolve(
      handlers.readLocalImageFile({ url: "poracode-local://local/tmp/image.png" }),
    );
    let settled = false;
    void pending.then(() => {
      settled = true;
    });

    // A real timer fires while the disk promise is deferred: the handler is
    // waiting on the disk, not holding the main loop.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(settled).toBe(false);

    const bytes = Buffer.from([1, 2, 3]);
    resolveRead(bytes);
    await expect(pending).resolves.toEqual(bytes);
  });

  it("surfaces a disk read failure from the handler", async () => {
    vi.mocked(readFile).mockRejectedValueOnce(new Error("EIO: disk read failed"));

    await expect(
      handlers.readLocalImageFile({ url: "poracode-local://local/tmp/image.png" }),
    ).rejects.toThrow("EIO: disk read failed");
  });

  it("does not resolve the save handler until the write lands", async () => {
    vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({
      canceled: false,
      filePath: join(tempDir ?? "/tmp", "saved.png"),
    } as never);
    let resolveWrite: () => void = () => {};
    vi.mocked(writeFile).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveWrite = resolve;
        }) as never,
    );

    const pending: Promise<string | null> = Promise.resolve(
      handlers.saveImageFile({ data: new Uint8Array([1]), suggestedName: "saved.png" }),
    );
    let settled = false;
    void pending.then(() => {
      settled = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(settled).toBe(false);

    resolveWrite();
    await expect(pending).resolves.toBe(join(tempDir ?? "/tmp", "saved.png"));
  });

  it("surfaces a disk write failure from the save handler", async () => {
    vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({
      canceled: false,
      filePath: join(tempDir ?? "/tmp", "saved.png"),
    } as never);
    vi.mocked(writeFile).mockRejectedValueOnce(new Error("ENOSPC: no space left"));

    await expect(
      handlers.saveImageFile({ data: new Uint8Array([1]), suggestedName: "saved.png" }),
    ).rejects.toThrow("ENOSPC: no space left");
  });
});

describe("browser IPC", () => {
  it("feeds a host renderer the automation-replayed snapshot", () => {
    const state = { tabs: [], activeTabId: null };
    const manager = {
      snapshotForHost: vi.fn<() => typeof state>(() => state),
      snapshot: vi.fn<() => void>(),
    };
    const local = createHandlers(() => manager as never);

    const result = Reflect.apply(local.browserGetState, local, []);

    expect(result).toBe(state);
    expect(manager.snapshotForHost).toHaveBeenCalledTimes(1);
    expect(manager.snapshot).not.toHaveBeenCalled();
  });
});

describe("showEmojiPanel", () => {
  it("opens the native emoji panel when supported by the OS", async () => {
    vi.mocked(app.isEmojiPanelSupported).mockReturnValueOnce(true);
    vi.mocked(app.showEmojiPanel).mockClear();

    await handlers.showEmojiPanel({});

    expect(app.showEmojiPanel).toHaveBeenCalledTimes(1);
  });

  it("does nothing when the OS does not support the emoji panel", async () => {
    vi.mocked(app.isEmojiPanelSupported).mockReturnValueOnce(false);
    vi.mocked(app.showEmojiPanel).mockClear();

    await handlers.showEmojiPanel({});

    expect(app.showEmojiPanel).not.toHaveBeenCalled();
  });
});

describe("setWindowChrome", () => {
  it("applies the 36px chrome height when updating titleBarOverlay on Windows and Linux", async () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
    const setTitleBarOverlay = vi.fn<(...args: unknown[]) => void>();
    const setBackgroundMaterial = vi.fn<(...args: unknown[]) => void>();
    const setBackgroundColor = vi.fn<(...args: unknown[]) => void>();
    const local = createLocalIpcHandlers({
      getMainWindow: () =>
        ({
          setTitleBarOverlay,
          setBackgroundMaterial,
          setBackgroundColor,
        }) as never,
      getBrowserPanelManager: () => null,
      requirePoracodePaths: () => resolvePoracodePaths(tempDir ?? "/tmp"),
      updatePowerSaveBlocker: vi.fn<() => void>(),
      autoUpdater: {
        initialize: vi.fn<() => void>(),
        getStatus: vi.fn<() => null>(() => null),
        checkForUpdate: vi.fn<() => Promise<void>>(),
        startUpdateDownload: vi.fn<() => Promise<void>>(),
        installUpdate: vi.fn<() => void>(),
      },
      extractBrowserToWindow: vi.fn<() => void>(),
      injectBrowserToMain: vi.fn<() => void>(),
      requestRelaunch: vi.fn<() => void>(),
      database: {
        callDatabase: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => undefined),
      } as never,
      backendServices: {
        callService: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => undefined),
      } as never,
      revertCheckpoint: vi.fn<() => Promise<never>>(),
    });

    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      await local.setWindowChrome({
        backgroundColor: "#00000000",
        symbolColor: "#fafafa",
        appearance: "dark",
        materialEnabled: false,
      });
    } finally {
      if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
    }

    expect(setTitleBarOverlay).toHaveBeenCalledWith({
      color: "#00000000",
      symbolColor: "#fafafa",
      height: 36,
    });
  });

  it("delegates SSH discovery, connect, and disconnect to backendHost callService", async () => {
    const callService = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => []);
    const local = createHandlers(() => null, callService);
    const connectPayload = {
      connection: {
        id: "1a2f655a-e274-4213-9a2b-029f29062fd7",
        label: "devbox",
        target: "dev@example.com",
      },
    };
    const disconnectPayload = { connectionId: "1a2f655a-e274-4213-9a2b-029f29062fd7" };

    await local.sshDiscoverHosts({});
    await local.sshConnect(connectPayload);
    await local.sshDisconnect(disconnectPayload);

    expect(callService).toHaveBeenNthCalledWith(1, "sshDiscoverHosts", {});
    expect(callService).toHaveBeenNthCalledWith(2, "sshConnect", connectPayload);
    expect(callService).toHaveBeenNthCalledWith(3, "sshDisconnect", disconnectPayload);
  });

  it("routes Locked Computer Use handlers through the main-local controller", async () => {
    const statusValue = {
      platformSupported: true,
      installed: true,
      needsRepair: false,
      signed: true,
      paused: false,
      active: false,
    };
    const controller = {
      status: vi.fn<() => Promise<typeof statusValue>>(async () => statusValue),
      install: vi.fn<() => Promise<{ ok: true; status: typeof statusValue }>>(async () => ({
        ok: true as const,
        status: statusValue,
      })),
      uninstall: vi.fn<() => Promise<{ ok: true; status: typeof statusValue }>>(async () => ({
        ok: true as const,
        status: statusValue,
      })),
    };
    const local = createLocalIpcHandlers({
      getMainWindow: () => ({}) as never,
      getBrowserPanelManager: () => null,
      requirePoracodePaths: () => resolvePoracodePaths(tempDir ?? "/tmp"),
      updatePowerSaveBlocker: vi.fn<() => void>(),
      autoUpdater: {
        initialize: vi.fn<() => void>(),
        getStatus: vi.fn<() => null>(() => null),
        checkForUpdate: vi.fn<() => Promise<void>>(),
        startUpdateDownload: vi.fn<() => Promise<void>>(),
        installUpdate: vi.fn<() => void>(),
      },
      extractBrowserToWindow: vi.fn<() => void>(),
      injectBrowserToMain: vi.fn<() => void>(),
      requestRelaunch: vi.fn<() => void>(),
      database: {
        callDatabase: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => undefined),
      } as never,
      backendServices: {
        callService: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => undefined),
      } as never,
      revertCheckpoint: vi.fn<() => Promise<never>>(),
      lockedComputerUse: () => controller,
    });

    await expect(local.getLockedComputerUseStatus({})).resolves.toEqual(statusValue);
    await expect(local.installLockedComputerUse({})).resolves.toEqual({
      ok: true,
      status: statusValue,
    });
    await expect(local.uninstallLockedComputerUse({})).resolves.toEqual({
      ok: true,
      status: statusValue,
    });
    expect(controller.status).toHaveBeenCalledOnce();
    expect(controller.install).toHaveBeenCalledOnce();
    expect(controller.uninstall).toHaveBeenCalledOnce();
  });

  it("reads frontend status synchronously and rejects forced edits without a second lookup", async () => {
    const callService = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({
      bloodFrontend: true,
      experimentalRuntime: {
        requestedBackend: "blood",
        activeBackend: "blood",
        available: true,
        environmentOverride: false,
        frontendAvailable: false,
        helpers: [],
      },
    }));
    const getBloodFrontendStatus = vi.fn<() => BloodFrontendRuntimeStatus>(() => ({
      frontendAvailable: true,
      requestedFrontend: "blood",
      activeFrontend: "electron",
      frontendEnvironmentOverride: false,
      frontendFallbackReason: "timeout",
      frontendFallbackDetail: "Blood Frontend did not signal ready within 5000ms.",
      frontendVersion: "0.4.0",
    }));
    const local = createLocalIpcHandlers({
      getMainWindow: () => ({}) as never,
      getBrowserPanelManager: () => null,
      requirePoracodePaths: () => resolvePoracodePaths(tempDir ?? "/tmp"),
      updatePowerSaveBlocker: vi.fn<() => void>(),
      autoUpdater: {
        initialize: vi.fn<() => void>(),
        getStatus: vi.fn<() => null>(() => null),
        checkForUpdate: vi.fn<() => Promise<void>>(),
        startUpdateDownload: vi.fn<() => Promise<void>>(),
        installUpdate: vi.fn<() => void>(),
      },
      extractBrowserToWindow: vi.fn<() => void>(),
      injectBrowserToMain: vi.fn<() => void>(),
      requestRelaunch: vi.fn<() => void>(),
      database: {
        callDatabase: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => undefined),
      } as never,
      backendServices: { callService } as never,
      revertCheckpoint: vi.fn<() => Promise<never>>(),
      frontendPreference: { enabled: true } as never,
      getBloodFrontendStatus,
    });

    const settings = await local.getSharedSettings({});
    expect(settings.experimentalRuntime).toEqual({
      requestedBackend: "blood",
      activeBackend: "blood",
      available: true,
      environmentOverride: false,
      frontendAvailable: true,
      requestedFrontend: "blood",
      activeFrontend: "electron",
      frontendEnvironmentOverride: false,
      frontendFallbackReason: "timeout",
      frontendFallbackDetail: "Blood Frontend did not signal ready within 5000ms.",
      frontendVersion: "0.4.0",
      helpers: [],
    });
    vi.stubEnv("PORACODE_FRONTEND", "blood");
    try {
      await expect(
        local.settingsTransactionMutate({
          version: 1,
          authorityId: "owner",
          edits: [
            {
              operation: "set",
              subject: { kind: "field", field: "bloodFrontend" },
              value: false,
              expectedRevision: "missing",
            },
          ],
        }),
      ).rejects.toThrow("controlled by the environment");
      expect(callService).toHaveBeenCalledOnce();
      expect(getBloodFrontendStatus).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UpdateStatus } from "@/shared/ipc";

const autoUpdaterMock = vi.hoisted(() => {
  const handlers = new Map<string, (...args: unknown[]) => void>();
  return {
    downloadedUpdateHelper: null as { file: string } | null,
    autoDownload: false,
    autoInstallOnAppQuit: true,
    disableDifferentialDownload: false,
    forceDevUpdateConfig: false,
    allowPrerelease: false,
    channel: "",
    checkForUpdates: vi.fn<() => Promise<void | null>>(),
    downloadUpdate: vi.fn<() => Promise<void>>(),
    on: vi.fn<(event: string, listener: (...args: unknown[]) => void) => void>(
      (event, listener) => {
        handlers.set(event, listener);
      },
    ),
    quitAndInstall: vi.fn<(isSilent?: boolean, isForceRunAfter?: boolean) => void>(),
    setFeedURL: vi.fn<(options: unknown) => void>(),
    /** Test helper: invoke a registered electron-updater event listener. */
    emit(event: string, ...args: unknown[]) {
      handlers.get(event)?.(...args);
    },
  };
});

vi.mock("electron-updater", async () => {
  const { CancellationToken } =
    await vi.importActual<typeof import("electron-updater")>("electron-updater");
  return { autoUpdater: autoUpdaterMock, CancellationToken };
});

import { createAutoUpdaterController } from "./autoUpdater";

const INITIAL_CHECK_DELAY_MS = 30_000;
const PERIODIC_CHECK_INTERVAL_MS = 60 * 60 * 1_000;

describe("createAutoUpdaterController", () => {
  it("retains safe cause fields for an unexpected emitted failure without its payload", () => {
    const reportError = vi.fn<(error: unknown, tags?: Record<string, string>) => void>();
    const controller = createAutoUpdaterController(vi.fn(), "stable", false, reportError);
    controller.initialize();
    autoUpdaterMock.emit(
      "error",
      Object.assign(new TypeError("private prompt /private/path token=credential"), {
        statusCode: 403,
      }),
    );
    expect(reportError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        message: "Updater check failed: unexpected.",
        diagnosticCause: {
          "poracode.cause_reason": "http",
          "poracode.cause_type": "type-error",
          "poracode.http_status": "403",
        },
      }),
      expect.any(Object),
    );
    expect(JSON.stringify(reportError.mock.calls)).not.toContain("private");
  });
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    autoUpdaterMock.checkForUpdates.mockResolvedValue(undefined);
    autoUpdaterMock.downloadUpdate.mockResolvedValue(undefined);
    autoUpdaterMock.disableDifferentialDownload = false;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(["check", "download"])("initializes before an early %s", async (action) => {
    vi.stubEnv("UPDATE_SERVER_URL", "http://127.0.0.1:8000");
    try {
      const c = createAutoUpdaterController(vi.fn(), "nightly", false);
      autoUpdaterMock.autoDownload = true;
      autoUpdaterMock.allowPrerelease = false;
      const task = action === "check" ? c.checkForUpdate() : c.startUpdateDownload();
      expect(autoUpdaterMock.on).toHaveBeenCalledWith("error", expect.any(Function));
      expect(autoUpdaterMock.setFeedURL).toHaveBeenCalledOnce();
      expect(autoUpdaterMock.autoDownload).toBe(false);
      expect(autoUpdaterMock.allowPrerelease).toBe(true);
      c.initialize();
      expect(autoUpdaterMock.setFeedURL).toHaveBeenCalledOnce();
      await task;
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("settles an inactive updater and keeps a previous good stage", async () => {
    autoUpdaterMock.checkForUpdates.mockResolvedValue(null);
    const c = createAutoUpdaterController(vi.fn(), "stable", false);
    await c.checkForUpdate();
    expect(c.getStatus()).toEqual({ type: "error", messageKey: "update.operationFailed" });
    autoUpdaterMock.emit("update-downloaded", { version: "3.0.0" });
    await c.checkForUpdate();
    expect(c.getStatus()).toEqual({ type: "downloaded", version: "3.0.0" });
  });

  it("normalizes invalid progress before any subscriber receives it", () => {
    const c = createAutoUpdaterController(vi.fn(), "stable", false);
    c.initialize();
    for (const value of [Infinity, NaN, -1]) {
      autoUpdaterMock.emit("download-progress", {
        percent: value,
        bytesPerSecond: value,
        transferred: value,
        total: 22.9,
      });
      expect(c.getStatus()).toEqual({
        type: "downloading",
        percent: 0,
        bytesPerSecond: 0,
        transferred: 0,
        total: 22,
      });
    }
  });

  it.each(["throw", "reject", "restart", "event", "watchdog"])(
    "rolls back a failed install (%s) and reports sanitized diagnostics",
    async (mode) => {
      const report = vi.fn<(error: unknown, tags?: Record<string, string>) => void>();
      const rollback = vi.fn<() => void>();
      const failure = new Error("private-path");
      const c = createAutoUpdaterController(
        vi.fn(),
        "stable",
        false,
        report,
        () => {
          if (mode === "throw") throw failure;
          if (mode === "reject") return Promise.reject(failure);
          if (mode === "restart") return Promise.resolve();
          return undefined;
        },
        rollback,
      );
      c.initialize();
      autoUpdaterMock.downloadedUpdateHelper = { file: "cached-installer" };
      autoUpdaterMock.emit("update-downloaded", { version: "2.3.4" });
      if (mode === "restart")
        autoUpdaterMock.quitAndInstall.mockImplementationOnce(() => {
          throw failure;
        });
      c.installUpdate();
      if (mode === "event") autoUpdaterMock.emit("error", failure);
      await vi.advanceTimersByTimeAsync(30001);
      expect(rollback).toHaveBeenCalledOnce();
      expect(autoUpdaterMock.downloadedUpdateHelper).toBeNull();
      expect(report).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ name: "UpdateDiagnosticError", operation: "install" }),
        expect.objectContaining({ "event.origin": "updater.install.unexpected" }),
      );
      expect(JSON.stringify(report.mock.calls)).not.toContain("private-path");
      expect(c.getStatus()).toEqual({ type: "error", messageKey: "update.operationFailed" });
      autoUpdaterMock.checkForUpdates.mockImplementationOnce(async () => {
        autoUpdaterMock.emit("update-not-available");
      });
      await c.checkForUpdate();
      expect(autoUpdaterMock.checkForUpdates).toHaveBeenCalledOnce();
      expect(c.getStatus()).toEqual({ type: "update-not-available" });

      autoUpdaterMock.checkForUpdates.mockResolvedValueOnce(null);
      await vi.advanceTimersByTimeAsync(PERIODIC_CHECK_INTERVAL_MS);
      expect(c.getStatus()).toEqual({ type: "error", messageKey: "update.operationFailed" });

      autoUpdaterMock.checkForUpdates.mockImplementationOnce(async () => {
        autoUpdaterMock.emit("update-available", { version: "2.3.4" });
      });
      await c.checkForUpdate();
      expect(autoUpdaterMock.downloadUpdate).toHaveBeenCalledOnce();
      expect(c.getStatus()?.type).toBe("downloading");
    },
  );

  it("blocks overlapping actions and cancels a pending restart on manual quit", async () => {
    const pending = Promise.withResolvers<void>();
    const rollback = vi.fn<() => void>();
    const c = createAutoUpdaterController(
      vi.fn(),
      "stable",
      false,
      vi.fn(),
      () => pending.promise,
      rollback,
    );
    c.initialize();
    c.installUpdate();
    await c.checkForUpdate();
    await c.startUpdateDownload();
    c.onBeforeQuit!();
    pending.resolve();
    c.installUpdate();
    await vi.advanceTimersByTimeAsync(60000);
    expect(autoUpdaterMock.quitAndInstall).not.toHaveBeenCalled();
    expect(autoUpdaterMock.checkForUpdates).not.toHaveBeenCalled();
    expect(autoUpdaterMock.downloadUpdate).not.toHaveBeenCalled();
    expect(rollback).not.toHaveBeenCalled();
  });

  it("waits exactly once for the delegated window to close", async () => {
    const retirement = Promise.withResolvers<void>();
    const controller = createAutoUpdaterController(
      vi.fn(),
      "stable",
      false,
      vi.fn(),
      () => retirement.promise,
    );
    controller.installUpdate();
    controller.installUpdate();
    expect(autoUpdaterMock.quitAndInstall).not.toHaveBeenCalled();
    retirement.resolve();
    await retirement.promise;
    expect(autoUpdaterMock.quitAndInstall).toHaveBeenCalledOnce();
  });

  it("runs the install hook before quitAndInstall", () => {
    const beforeInstall = vi.fn<() => void>();
    const controller = createAutoUpdaterController(
      vi.fn(),
      "stable",
      false,
      vi.fn(),
      beforeInstall,
    );

    controller.installUpdate();

    expect(beforeInstall.mock.invocationCallOrder[0]!).toBeLessThan(
      autoUpdaterMock.quitAndInstall.mock.invocationCallOrder[0]!,
    );
    expect(autoUpdaterMock.quitAndInstall).toHaveBeenCalledWith(process.platform === "win32", true);
  });

  it("keeps automatic delivery controller-owned and installs on app quit", () => {
    autoUpdaterMock.autoInstallOnAppQuit = false;
    const controller = createAutoUpdaterController(vi.fn(), "stable", false);

    controller.initialize();

    expect(autoUpdaterMock.autoDownload).toBe(false);
    expect(autoUpdaterMock.autoInstallOnAppQuit).toBe(true);
    expect(autoUpdaterMock.disableDifferentialDownload).toBe(false);
  });

  it("retries a stalled differential download as a full download", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const controller = createAutoUpdaterController(vi.fn(), "nightly", false);
    controller.initialize();
    autoUpdaterMock.downloadUpdate.mockImplementation(async (token?: { cancel(): void }) => {
      if (autoUpdaterMock.disableDifferentialDownload) return;
      await new Promise<void>((_resolve, reject) => {
        const original = token?.cancel.bind(token);
        if (!token || !original) return;
        token.cancel = () => {
          original();
          reject(new Error("cancelled"));
        };
      });
    });

    const downloading = controller.startUpdateDownload();
    await vi.advanceTimersByTimeAsync(31_000);
    await downloading;

    expect(autoUpdaterMock.downloadUpdate).toHaveBeenCalledTimes(2);
    expect(autoUpdaterMock.disableDifferentialDownload).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      "[poracode] updater differential download stalled; retrying as a full download.",
    );
    warn.mockRestore();
  });

  it("retains the latest status for a renderer that subscribes after the update finishes", () => {
    const controller = createAutoUpdaterController(vi.fn(), "stable", false);
    controller.initialize();

    autoUpdaterMock.emit("update-available", { version: "1.2.3" });
    autoUpdaterMock.emit("update-downloaded", { version: "1.2.3" });

    expect(controller.getStatus()).toEqual({ type: "downloaded", version: "1.2.3" });
  });

  it("starts the controller-owned download when a check finds an update", async () => {
    const controller = createAutoUpdaterController(vi.fn(), "stable", false);
    controller.initialize();
    autoUpdaterMock.checkForUpdates.mockImplementationOnce(async () => {
      autoUpdaterMock.emit("update-available", { version: "1.2.3" });
    });

    await controller.checkForUpdate();

    expect(autoUpdaterMock.downloadUpdate).toHaveBeenCalledOnce();
  });

  it("treats a missing nightly manifest as an optional probe", async () => {
    const sendStatus = vi.fn<(status: { type: string; message?: string }) => void>();
    const reportError = vi.fn<(error: unknown, tags?: Record<string, string>) => void>();
    const controller = createAutoUpdaterController(sendStatus, "nightly", false, reportError);
    controller.initialize();

    const failure = Object.assign(
      new Error("Cannot find nightly-mac.yml in the latest release artifacts (404)"),
      { statusCode: 404 },
    );
    autoUpdaterMock.checkForUpdates.mockImplementationOnce(async () => {
      autoUpdaterMock.emit("error", failure);
      throw failure;
    });

    await expect(controller.checkForUpdate()).resolves.toBeUndefined();

    expect(sendStatus).toHaveBeenCalledWith({ type: "update-not-available" });
    expect(reportError).not.toHaveBeenCalled();
  });

  it("keeps a missing stable manifest observable with normalized tags", async () => {
    const reportError = vi.fn<(error: unknown, tags?: Record<string, string>) => void>();
    const controller = createAutoUpdaterController(vi.fn(), "stable", false, reportError);
    controller.initialize();
    const failure = Object.assign(new Error("latest-mac.yml returned 404"), { statusCode: 404 });
    autoUpdaterMock.checkForUpdates.mockImplementationOnce(async () => {
      autoUpdaterMock.emit("error", failure);
      throw failure;
    });

    await controller.checkForUpdate();

    expect(reportError).toHaveBeenCalledOnce();
    expect(reportError.mock.calls[0]?.[0]).toMatchObject({
      name: "UpdateDiagnosticError",
      message: "Updater check failed: required-manifest-missing.",
    });
    expect(reportError.mock.calls[0]?.[1]).toEqual({
      "poracode.feature_area": "updates",
      "poracode.channel": "stable",
      "poracode.platform": process.platform,
      "event.origin": "updater.check.required-manifest-missing",
    });
  });

  it("does not report transient check failures when a retry succeeds", async () => {
    const reportError = vi.fn<(error: unknown, tags?: Record<string, string>) => void>();
    const controller = createAutoUpdaterController(vi.fn(), "stable", false, reportError);
    controller.initialize();
    const transient = Object.assign(new Error("socket closed"), { code: "ECONNRESET" });
    autoUpdaterMock.checkForUpdates
      .mockImplementationOnce(async () => {
        autoUpdaterMock.emit("error", transient);
        throw transient;
      })
      .mockImplementationOnce(async () => {
        autoUpdaterMock.emit("error", transient);
        throw transient;
      })
      .mockResolvedValueOnce(undefined);

    const checking = controller.checkForUpdate();
    await vi.advanceTimersByTimeAsync(1_500);
    await checking;

    expect(autoUpdaterMock.checkForUpdates).toHaveBeenCalledTimes(3);
    expect(reportError).not.toHaveBeenCalled();
  });

  it.each([502, 503, 504])(
    "recovers from HTTP %i and downloads the nightly",
    async (statusCode) => {
      const reportError = vi.fn<(error: unknown, tags?: Record<string, string>) => void>();
      const sendStatus = vi.fn<(status: UpdateStatus) => void>();
      const controller = createAutoUpdaterController(sendStatus, "nightly", false, reportError);
      controller.initialize();
      const transient = Object.assign(new Error("Release feed request failed."), { statusCode });
      const version = "2.0.0-nightly.202610121055";
      autoUpdaterMock.checkForUpdates
        .mockImplementationOnce(async () => {
          autoUpdaterMock.emit("error", transient);
          throw transient;
        })
        .mockImplementationOnce(async () => {
          autoUpdaterMock.emit("update-available", { version });
        });
      autoUpdaterMock.downloadUpdate.mockImplementationOnce(async () => {
        autoUpdaterMock.emit("update-downloaded", { version });
      });

      const checking = controller.checkForUpdate();
      await vi.advanceTimersByTimeAsync(500);
      await checking;

      expect(autoUpdaterMock.checkForUpdates).toHaveBeenCalledTimes(2);
      expect(autoUpdaterMock.downloadUpdate).toHaveBeenCalledOnce();
      expect(sendStatus).toHaveBeenLastCalledWith({ type: "downloaded", version });
      expect(sendStatus.mock.calls.some(([status]) => status.type === "error")).toBe(false);
      expect(reportError).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["stable", Object.assign(new Error("socket closed"), { code: "EPIPE" })],
    ["nightly", Object.assign(new Error("Release feed request failed."), { statusCode: 502 })],
  ] as const)("logs one bounded warning for exhausted %s retries", async (channel, transient) => {
    const reportError = vi.fn<(error: unknown, tags?: Record<string, string>) => void>();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const sendStatus = vi.fn<(status: UpdateStatus) => void>();
    const controller = createAutoUpdaterController(sendStatus, channel, false, reportError);
    controller.initialize();
    autoUpdaterMock.checkForUpdates.mockImplementation(async () => {
      autoUpdaterMock.emit("error", transient);
      throw transient;
    });

    const first = controller.checkForUpdate();
    await vi.advanceTimersByTimeAsync(1_500);
    await first;
    const second = controller.checkForUpdate();
    await vi.advanceTimersByTimeAsync(1_500);
    await second;

    expect(autoUpdaterMock.checkForUpdates).toHaveBeenCalledTimes(6);
    expect(reportError).not.toHaveBeenCalled();
    expect(sendStatus).toHaveBeenLastCalledWith({
      type: "error",
      messageKey: "update.serviceUnavailable",
    });
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith("[poracode] updater check transient failure after retries.");
    warn.mockRestore();
  });

  it("uses a localized message key when update checks are unavailable in development", async () => {
    const sendStatus = vi.fn<(status: UpdateStatus) => void>();
    const controller = createAutoUpdaterController(sendStatus, "stable", true);

    await controller.checkForUpdate();

    expect(sendStatus).toHaveBeenCalledWith({
      type: "error",
      messageKey: "update.devUnavailable",
    });
  });

  it("keeps signature failures observable without sending the raw error", async () => {
    const reportError = vi.fn<(error: unknown, tags?: Record<string, string>) => void>();
    const controller = createAutoUpdaterController(vi.fn(), "stable", false, reportError);
    controller.initialize();
    const failure = new Error(
      "Code signature invalid for /Users/person/private/Poracode.zip from https://example.test",
    );
    autoUpdaterMock.downloadUpdate.mockImplementationOnce(async () => {
      autoUpdaterMock.emit("error", failure);
      throw failure;
    });

    await expect(controller.startUpdateDownload()).rejects.toBe(failure);

    expect(reportError).toHaveBeenCalledOnce();
    const reported = reportError.mock.calls[0]?.[0] as Error;
    expect(reported.message).toBe("Updater download failed: artifact-integrity.");
    expect(reported.message).not.toContain("/Users/");
    expect(reported.message).not.toContain("https://");
  });

  it("runs an initial check after launch and then keeps checking on the hourly interval", async () => {
    const controller = createAutoUpdaterController(vi.fn(), "stable", false);
    controller.initialize();

    expect(autoUpdaterMock.checkForUpdates).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(INITIAL_CHECK_DELAY_MS);
    expect(autoUpdaterMock.checkForUpdates).toHaveBeenCalledTimes(1);

    // Settle the in-flight flag (nothing new found) so the next tick may run.
    autoUpdaterMock.emit("update-not-available");

    await vi.advanceTimersByTimeAsync(PERIODIC_CHECK_INTERVAL_MS);
    expect(autoUpdaterMock.checkForUpdates).toHaveBeenCalledTimes(2);
  });

  it("skips a periodic check while a check or download is still in flight", async () => {
    const controller = createAutoUpdaterController(vi.fn(), "stable", false);
    controller.initialize();

    await vi.advanceTimersByTimeAsync(INITIAL_CHECK_DELAY_MS);
    expect(autoUpdaterMock.checkForUpdates).toHaveBeenCalledTimes(1);

    // Simulate a check that found an update and is mid-download (no terminal
    // event yet), so the updater is still busy when the interval fires.
    autoUpdaterMock.emit("checking-for-update");
    autoUpdaterMock.emit("download-progress", {
      percent: 42,
      bytesPerSecond: 1000,
      transferred: 420,
      total: 1000,
    });

    await vi.advanceTimersByTimeAsync(PERIODIC_CHECK_INTERVAL_MS);
    expect(autoUpdaterMock.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it("keeps checking after an update is downloaded and supersedes it with a newer release", async () => {
    const sendStatus = vi.fn<(status: UpdateStatus) => void>();
    const controller = createAutoUpdaterController(sendStatus, "stable", false);
    controller.initialize();

    await vi.advanceTimersByTimeAsync(INITIAL_CHECK_DELAY_MS);
    autoUpdaterMock.emit("update-downloaded", { version: "1.2.3" });
    expect(autoUpdaterMock.checkForUpdates).toHaveBeenCalledTimes(1);

    // A staged update must not stop polling: the next interval check runs and
    // finds a newer release, which is downloaded in place of the staged one.
    autoUpdaterMock.checkForUpdates.mockImplementationOnce(async () => {
      autoUpdaterMock.emit("update-available", { version: "1.2.4" });
    });
    await vi.advanceTimersByTimeAsync(PERIODIC_CHECK_INTERVAL_MS);

    expect(autoUpdaterMock.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(autoUpdaterMock.downloadUpdate).toHaveBeenCalledOnce();

    autoUpdaterMock.emit("update-downloaded", { version: "1.2.4" });
    expect(sendStatus).toHaveBeenLastCalledWith({ type: "downloaded", version: "1.2.4" });

    // Installing clears the interval, so advancing time does nothing more.
    controller.installUpdate();
    await vi.advanceTimersByTimeAsync(PERIODIC_CHECK_INTERVAL_MS);
    expect(autoUpdaterMock.checkForUpdates).toHaveBeenCalledTimes(2);
  });

  it("does not re-download when a check re-finds the staged version", async () => {
    const sendStatus = vi.fn<(status: UpdateStatus) => void>();
    const controller = createAutoUpdaterController(sendStatus, "stable", false);
    controller.initialize();

    await vi.advanceTimersByTimeAsync(INITIAL_CHECK_DELAY_MS);
    autoUpdaterMock.emit("update-downloaded", { version: "1.2.3" });

    autoUpdaterMock.checkForUpdates.mockImplementationOnce(async () => {
      autoUpdaterMock.emit("update-available", { version: "1.2.3" });
    });
    await vi.advanceTimersByTimeAsync(PERIODIC_CHECK_INTERVAL_MS);

    expect(autoUpdaterMock.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(autoUpdaterMock.downloadUpdate).not.toHaveBeenCalled();
    // The staged install affordance stays visible after the redundant check.
    expect(sendStatus).toHaveBeenLastCalledWith({ type: "downloaded", version: "1.2.3" });
  });

  it("keeps the staged install visible when a background check finds nothing newer", async () => {
    const sendStatus = vi.fn<(status: UpdateStatus) => void>();
    const controller = createAutoUpdaterController(sendStatus, "stable", false);
    controller.initialize();

    await vi.advanceTimersByTimeAsync(INITIAL_CHECK_DELAY_MS);
    autoUpdaterMock.emit("update-downloaded", { version: "1.2.3" });

    autoUpdaterMock.checkForUpdates.mockImplementationOnce(async () => {
      autoUpdaterMock.emit("checking-for-update");
      autoUpdaterMock.emit("update-not-available");
    });
    await vi.advanceTimersByTimeAsync(PERIODIC_CHECK_INTERVAL_MS);

    expect(autoUpdaterMock.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(sendStatus).toHaveBeenLastCalledWith({ type: "downloaded", version: "1.2.3" });
  });
});

import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { LockedComputerUseStatus } from "@/shared/contracts/lockedComputerUse";
import { quoteAppleScriptString } from "./adminCommand";
import {
  LOCKED_USE_INSTALLER_NAME,
  LOCKED_USE_RESOURCES_DIR_NAME,
  LockedComputerUseAdmin,
  resolveLockedComputerUseResourcesDir,
  type AdminPromptResult,
  type AdminPromptRunner,
} from "./lockedUseAdmin";

const RESOURCES = "/App/Resources/locked-computer-use";
const INSTALLER = join(RESOURCES, LOCKED_USE_INSTALLER_NAME);

function baseStatus(overrides: Partial<LockedComputerUseStatus> = {}): LockedComputerUseStatus {
  return {
    platformSupported: true,
    installed: false,
    needsRepair: false,
    signed: true,
    paused: false,
    active: false,
    ...overrides,
  };
}

describe("LockedComputerUseAdmin", () => {
  it("resolves the installer folder beside computer-use-helper", () => {
    expect(resolveLockedComputerUseResourcesDir("/App/Resources/computer-use-helper")).toBe(
      join(dirname("/App/Resources/computer-use-helper"), LOCKED_USE_RESOURCES_DIR_NAME),
    );
    expect(resolveLockedComputerUseResourcesDir("/repo/resources/computer-use-helper-dev")).toBe(
      join(dirname("/repo/resources/computer-use-helper-dev"), LOCKED_USE_RESOURCES_DIR_NAME),
    );
  });

  it("refuses unsupported platforms before prompting", async () => {
    const runAdminPrompt = vi.fn<AdminPromptRunner>();
    const unsupported = baseStatus({ platformSupported: false, signed: false });
    const admin = new LockedComputerUseAdmin({
      resourcesDir: RESOURCES,
      getStatus: vi.fn<() => Promise<LockedComputerUseStatus>>(async () => unsupported),
      prepareUninstall: vi.fn<() => Promise<void>>(async () => undefined),
      refreshStatus: vi.fn<() => Promise<LockedComputerUseStatus>>(async () => unsupported),
      platform: "win32",
      uid: 501,
      runAdminPrompt,
      fileExists: () => true,
    });

    await expect(admin.status()).resolves.toEqual(unsupported);
    await expect(admin.install()).resolves.toEqual({
      ok: false,
      error: "unsupported_platform",
      status: unsupported,
    });
    expect(runAdminPrompt).not.toHaveBeenCalled();
  });

  it("refuses unsigned builds before prompting on install", async () => {
    const runAdminPrompt = vi.fn<AdminPromptRunner>();
    const unsigned = baseStatus({ signed: false });
    const admin = new LockedComputerUseAdmin({
      resourcesDir: RESOURCES,
      getStatus: vi.fn<() => Promise<LockedComputerUseStatus>>(async () => unsigned),
      prepareUninstall: vi.fn<() => Promise<void>>(async () => undefined),
      refreshStatus: vi.fn<() => Promise<LockedComputerUseStatus>>(async () => unsigned),
      platform: "darwin",
      uid: 501,
      runAdminPrompt,
      fileExists: () => true,
    });

    await expect(admin.install()).resolves.toEqual({
      ok: false,
      error: "unsigned_build",
      status: unsigned,
    });
    expect(runAdminPrompt).not.toHaveBeenCalled();
  });

  it("refuses when installer binary is missing", async () => {
    const runAdminPrompt = vi.fn<AdminPromptRunner>();
    const status = baseStatus();
    const admin = new LockedComputerUseAdmin({
      resourcesDir: RESOURCES,
      getStatus: vi.fn<() => Promise<LockedComputerUseStatus>>(async () => status),
      prepareUninstall: vi.fn<() => Promise<void>>(async () => undefined),
      refreshStatus: vi.fn<() => Promise<LockedComputerUseStatus>>(async () => status),
      platform: "darwin",
      uid: 501,
      runAdminPrompt,
      fileExists: () => false,
    });

    await expect(admin.install()).resolves.toEqual({
      ok: false,
      error: "installer_missing",
      status,
    });
    expect(runAdminPrompt).not.toHaveBeenCalled();
  });

  it("runs osascript once and refreshes status in hostd on install", async () => {
    const afterInstall = baseStatus({ installed: true });
    const getStatus = vi.fn<() => Promise<LockedComputerUseStatus>>(async () => baseStatus());
    const refreshStatus = vi.fn<() => Promise<LockedComputerUseStatus>>(async () => afterInstall);
    const runAdminPrompt = vi.fn<AdminPromptRunner>(async () => ({
      code: 0,
      stdout: "",
      stderr: "",
    }));
    const admin = new LockedComputerUseAdmin({
      resourcesDir: RESOURCES,
      getStatus,
      prepareUninstall: vi.fn<() => Promise<void>>(async () => undefined),
      refreshStatus,
      platform: "darwin",
      uid: 501,
      runAdminPrompt,
      fileExists: (path) => path === INSTALLER,
    });

    await expect(admin.install()).resolves.toEqual({ ok: true, status: afterInstall });
    expect(runAdminPrompt).toHaveBeenCalledExactlyOnceWith(
      "/usr/bin/osascript",
      [
        "-e",
        `do shell script ${quoteAppleScriptString(`'${INSTALLER}' install --user 501`)} with administrator privileges`,
      ],
      { timeoutMs: 10 * 60_000 },
    );
    expect(refreshStatus).toHaveBeenCalledOnce();
  });

  it("prepares uninstall in hostd before prompting and allows unsigned recovery", async () => {
    const events: string[] = [];
    const admin = new LockedComputerUseAdmin({
      resourcesDir: RESOURCES,
      getStatus: vi.fn<() => Promise<LockedComputerUseStatus>>(async () =>
        baseStatus({ signed: false }),
      ),
      prepareUninstall: vi.fn<() => Promise<void>>(async () => {
        events.push("prepare");
      }),
      refreshStatus: vi.fn<() => Promise<LockedComputerUseStatus>>(async () => {
        events.push("refresh");
        return baseStatus({ signed: false, installed: false });
      }),
      platform: "darwin",
      uid: 501,
      runAdminPrompt: vi.fn<AdminPromptRunner>(async () => {
        events.push("prompt");
        return { code: 1, stdout: "", stderr: "execution error: not installed (6)" };
      }),
      fileExists: (path) => path === INSTALLER,
    });

    await expect(admin.uninstall()).resolves.toMatchObject({
      ok: true,
      status: { installed: false },
    });
    expect(events).toEqual(["prepare", "prompt", "refresh"]);
  });

  it("maps osascript exit failures and enforces single-flight busy guard", async () => {
    const gate = Promise.withResolvers<AdminPromptResult>();
    const admin = new LockedComputerUseAdmin({
      resourcesDir: RESOURCES,
      getStatus: vi.fn<() => Promise<LockedComputerUseStatus>>(async () => baseStatus()),
      prepareUninstall: vi.fn<() => Promise<void>>(async () => undefined),
      refreshStatus: vi.fn<() => Promise<LockedComputerUseStatus>>(async () => baseStatus()),
      platform: "darwin",
      uid: 501,
      runAdminPrompt: vi.fn<AdminPromptRunner>(async () => gate.promise),
      fileExists: (path) => path === INSTALLER,
    });

    const first = admin.install();
    await expect(admin.uninstall()).resolves.toMatchObject({ ok: false, error: "busy" });
    gate.resolve({ code: 1, stdout: "", stderr: "execution error: User canceled. (-128)" });
    await expect(first).resolves.toMatchObject({ ok: false, error: "cancelled" });
  });
});

import { describe, expect, it, vi } from "vitest";
import type { ComputerUseDriver, ComputerUseInteractiveResult } from "../mcp/types";
import { CompositeComputerUseDriver, LOCKED_USE_HELPER_UNAVAILABLE_STAGE } from "./composite";
import { HelperUnavailableError } from "./helper";
import { JsonLineActionError } from "./jsonLineHost";

const delivered: ComputerUseInteractiveResult = {
  ok: true,
  mode: "interactive",
  delivery: { delivered: "foreground", route: "input", verified: "unverified" },
};

function createDriver(overrides: Partial<ComputerUseDriver> = {}): ComputerUseDriver {
  return {
    activateWindow: vi.fn<ComputerUseDriver["activateWindow"]>().mockResolvedValue(delivered),
    click: vi.fn<ComputerUseDriver["click"]>().mockResolvedValue(delivered),
    describeStatus: vi.fn<ComputerUseDriver["describeStatus"]>().mockResolvedValue({
      backend: "helper",
      helper: null,
      capabilities: {
        backgroundPointer: false,
        backgroundKeyboard: false,
        backgroundChords: false,
        accessibilityTree: false,
        elementActions: false,
        occludedCapture: false,
        foregroundInput: true,
        launchApp: true,
        stableWindowIds: false,
      },
      permissions: { accessibility: "unknown", screenRecording: "unknown" },
      notes: [],
    }),
    dispose: vi.fn<ComputerUseDriver["dispose"]>(),
    close: vi.fn<ComputerUseDriver["close"]>().mockResolvedValue(),
    drag: vi.fn<ComputerUseDriver["drag"]>().mockResolvedValue(delivered),
    findElements: vi.fn<ComputerUseDriver["findElements"]>(),
    getWindow: vi.fn<ComputerUseDriver["getWindow"]>(),
    getWindowState: vi.fn<ComputerUseDriver["getWindowState"]>(),
    invokeElement: vi.fn<ComputerUseDriver["invokeElement"]>().mockResolvedValue(delivered),
    launchApp: vi.fn<ComputerUseDriver["launchApp"]>().mockResolvedValue({ ok: true }),
    listApps: vi.fn<ComputerUseDriver["listApps"]>().mockResolvedValue([]),
    listWindows: vi.fn<ComputerUseDriver["listWindows"]>().mockResolvedValue([]),
    pressKey: vi.fn<ComputerUseDriver["pressKey"]>().mockResolvedValue(delivered),
    scroll: vi.fn<ComputerUseDriver["scroll"]>().mockResolvedValue(delivered),
    setElementValue: vi.fn<ComputerUseDriver["setElementValue"]>().mockResolvedValue(delivered),
    typeText: vi.fn<ComputerUseDriver["typeText"]>().mockResolvedValue(delivered),
    ...overrides,
  };
}

describe("CompositeComputerUseDriver", () => {
  it("propagates permanent close during the handshake without a degradation warning", async () => {
    const held = Promise.withResolvers<Awaited<ReturnType<ComputerUseDriver["listWindows"]>>>();
    const primary = createDriver({
      listWindows: () => held.promise,
      close: async () => {
        held.reject(new HelperUnavailableError("handshake_failed", "synthetic cancellation"));
      },
    });
    const warn = vi.fn<(message: string) => void>();
    const driver = new CompositeComputerUseDriver({ primary, warn });
    const result = driver.listWindows().catch((error: unknown) => error);
    await driver.close();
    expect(await result).toBeInstanceOf(Error);
    expect(primary.dispose).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    await expect(driver.listWindows()).rejects.toThrow("closed");
  });

  it("joins an admitted helper request even if its own close settles first", async () => {
    const held = Promise.withResolvers<Awaited<ReturnType<ComputerUseDriver["listWindows"]>>>();
    const entered = Promise.withResolvers<void>();
    const primary = createDriver({
      listWindows: () => {
        entered.resolve();
        return held.promise;
      },
    });
    const driver = new CompositeComputerUseDriver({ primary });
    const result = driver.listWindows();
    await entered.promise;
    let joined = false;
    const closing = driver.close().then(() => {
      joined = true;
    });
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(joined).toBe(false);
      held.resolve([]);
      await Promise.all([result, closing]);
    } finally {
      held.resolve([]);
      await closing;
    }
  });

  it("refuses background input and warns once when helper startup fails", async () => {
    const failure = new HelperUnavailableError("handshake_failed", "bad handshake");
    const primary = createDriver({
      click: vi.fn<ComputerUseDriver["click"]>().mockRejectedValue(failure),
    });
    const warn = vi.fn<(message: string) => void>();
    const driver = new CompositeComputerUseDriver({ primary, warn });
    const input = { window: { app: "app", id: 1 }, x: 1, y: 2 };

    await expect(driver.click(input)).resolves.toMatchObject({
      ok: false,
      refused: { code: "background_unavailable" },
    });
    await expect(driver.click(input)).resolves.toMatchObject({
      ok: false,
      refused: { code: "background_unavailable" },
    });
    expect(primary.click).toHaveBeenCalledOnce();
    expect(primary.dispose).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledOnce();
  });

  it("refuses even explicit foreground input on protocol mismatch", async () => {
    const primary = createDriver({
      click: vi
        .fn<ComputerUseDriver["click"]>()
        .mockRejectedValue(new HelperUnavailableError("protocol_mismatch", "mismatch")),
    });
    const driver = new CompositeComputerUseDriver({ primary });
    const input = { window: { app: "app", id: 1 }, x: 1, y: 2, mode: "foreground" as const };

    await expect(driver.click(input)).resolves.toMatchObject({
      ok: false,
      refused: { code: "capability_unavailable" },
    });
    expect(primary.click).toHaveBeenCalledOnce();
    await expect(driver.describeStatus()).resolves.toMatchObject({
      backend: "unavailable",
      capabilities: { foregroundInput: false },
    });
  });

  it("refuses passive calls after a failed handshake without retrying", async () => {
    const primary = createDriver({
      listWindows: vi
        .fn<ComputerUseDriver["listWindows"]>()
        .mockRejectedValue(new HelperUnavailableError("handshake_failed", "bad handshake")),
    });
    const driver = new CompositeComputerUseDriver({ primary });
    await expect(driver.listWindows()).rejects.toThrow("bad handshake");
    await expect(driver.listWindows()).rejects.toThrow("bad handshake");
    expect(primary.listWindows).toHaveBeenCalledOnce();
  });

  it("does not degrade or fall back for action-level helper errors", async () => {
    const error = new JsonLineActionError("target rejected", "permission_denied");
    const primary = createDriver({
      click: vi.fn<ComputerUseDriver["click"]>().mockRejectedValue(error),
    });
    const driver = new CompositeComputerUseDriver({ primary });

    await expect(driver.click({ window: { app: "app", id: 1 }, x: 1, y: 2 })).rejects.toBe(error);
    expect(primary.dispose).not.toHaveBeenCalled();
  });

  it("refuses element actions on failed handshake", async () => {
    const primary = createDriver({
      invokeElement: vi
        .fn<ComputerUseDriver["invokeElement"]>()
        .mockRejectedValue(new HelperUnavailableError("handshake_failed", "bad handshake")),
    });
    const driver = new CompositeComputerUseDriver({ primary });
    const input = {
      window: { app: "app", id: 1 },
      action: "invoke" as const,
      element_id: "element-1",
    };

    await expect(driver.invokeElement(input)).resolves.toMatchObject({
      ok: false,
      mode: "interactive",
      window: input.window,
      refused: { code: "capability_unavailable" },
    });
    expect(primary.invokeElement).toHaveBeenCalledOnce();
  });

  it("warns when the helper is absent", async () => {
    const warn = vi.fn<(message: string) => void>();
    const driver = new CompositeComputerUseDriver({ primary: null, warn });

    await expect(driver.listWindows()).rejects.toThrow("Computer Use native helper unavailable");
    expect(warn).toHaveBeenCalledWith(
      "Computer Use native helper unavailable. The bundled computer-use helper is missing.",
    );
  });

  describe("locked use", () => {
    it("forwards begin, end, and status to the helper", async () => {
      const primary = createDriver({
        lockedUseBegin: vi
          .fn<NonNullable<ComputerUseDriver["lockedUseBegin"]>>()
          .mockResolvedValue({ outcome: "unlocked", approvalId: "a".repeat(64) }),
        lockedUseEnd: vi
          .fn<NonNullable<ComputerUseDriver["lockedUseEnd"]>>()
          .mockResolvedValue({ outcome: "relocked" }),
        lockedUseStatus: vi
          .fn<NonNullable<ComputerUseDriver["lockedUseStatus"]>>()
          .mockResolvedValue({
            supported: true,
            signed: true,
            paused: false,
            active: true,
            screenLocked: true,
          }),
      });
      const driver = new CompositeComputerUseDriver({ primary });
      await expect(driver.lockedUseBegin({ threadId: "t1" })).resolves.toMatchObject({
        outcome: "unlocked",
      });
      await expect(driver.lockedUseEnd({ reason: "turn_end" })).resolves.toEqual({
        outcome: "relocked",
      });
      await expect(driver.lockedUseStatus()).resolves.toMatchObject({ active: true });
      expect(primary.lockedUseBegin).toHaveBeenCalledWith({ threadId: "t1" });
    });

    it("reports unavailable after a failed handshake", async () => {
      const primary = createDriver({
        listWindows: () =>
          Promise.reject(new HelperUnavailableError("handshake_failed", "no helper")),
        lockedUseBegin: () =>
          Promise.reject(new HelperUnavailableError("handshake_failed", "no helper")),
      });
      const driver = new CompositeComputerUseDriver({ primary });
      await expect(driver.lockedUseBegin({ threadId: "t1" })).resolves.toEqual({
        outcome: "unavailable",
        stage: LOCKED_USE_HELPER_UNAVAILABLE_STAGE,
      });
      await expect(driver.lockedUseEnd({ reason: "shutdown" })).resolves.toEqual({
        outcome: "inactive",
      });
      await expect(driver.lockedUseStatus()).resolves.toMatchObject({
        supported: false,
        active: false,
        screenLocked: false,
      });
      expect(primary.dispose).toHaveBeenCalledOnce();
    });

    it("treats a primary without locked-use support as unavailable", async () => {
      const driver = new CompositeComputerUseDriver({ primary: createDriver() });
      await expect(driver.lockedUseBegin({ threadId: "t1" })).resolves.toMatchObject({
        outcome: "unavailable",
      });
    });
  });
});

import { describe, expect, it, vi } from "vitest";
import type { CdpSession } from "../cdp/session";
import type { ExternalChromeConnection } from "./ExternalChromeConnection";
import { dispatchChromeTool } from "./chromeTools";

describe("dispatchChromeTool", () => {
  it.each([
    ["Space", " ", "Space"],
    ["Esc", "Escape", "Escape"],
    ["Delete", "Delete", "Delete"],
  ])("delivers the shared %s key through native Chrome input", async (key, expectedKey, code) => {
    const sendCdp = vi
      .fn<(method: string, params: Record<string, unknown>) => Promise<void>>()
      .mockResolvedValue(undefined);
    const connection = {
      cdpSession: () => ({ send: sendCdp }),
      sendCdp,
    } as unknown as ExternalChromeConnection;
    await expect(
      dispatchChromeTool(
        "press",
        { key, shift: true },
        { connection, allowEval: false, allowDataAccess: false },
      ),
    ).resolves.toEqual({ ok: true });
    expect(sendCdp).toHaveBeenCalledTimes(2);
    expect(sendCdp).toHaveBeenLastCalledWith(
      "Input.dispatchKeyEvent",
      expect.objectContaining({ type: "keyUp", key: expectedKey, code, modifiers: 8 }),
    );
  });
  it("defers tab adoption on enable until a page action starts, then detaches on disable", async () => {
    let attachedTabId: number | null = null;
    let attachedGroupKey: string | null = null;
    let active = false;
    const cdp = {
      send: vi.fn<(method: string, params?: Record<string, unknown>) => Promise<unknown>>(
        async (method, params) => {
          if (method === "Runtime.evaluate" && params?.expression === "location.href") {
            return { result: { type: "string", value: "https://olimpusmusic.com/" } };
          }
          return { result: { type: "boolean", value: true } };
        },
      ),
    } as unknown as CdpSession;
    const ensureWorkspace = vi
      .fn<ExternalChromeConnection["ensureWorkspace"]>()
      .mockImplementation(async (opts) => {
        attachedTabId = 7;
        attachedGroupKey = opts?.groupKey ?? null;
        return 7;
      });
    const resolveSessionTab = vi.fn<NonNullable<ExternalChromeConnection["resolveSessionTab"]>>();
    const openTab = vi.fn<ExternalChromeConnection["openTab"]>();
    const connection = {
      cdpSession: () => cdp,
      ensureWorkspace,
      resolveSessionTab,
      openTab,
      isAttached: () => attachedTabId !== null,
      isAttachedFor: (groupKey?: string) =>
        attachedTabId !== null && (attachedGroupKey ?? null) === (groupKey || null),
      detach: vi.fn<() => Promise<void>>().mockImplementation(async () => {
        attachedTabId = null;
        attachedGroupKey = null;
      }),
      status: () => ({ connected: true, extensionVersion: "1", attachedTabId }),
    } as unknown as ExternalChromeConnection;
    const setSessionActive = vi.fn<(next: boolean) => boolean>((next) => {
      active = next;
      return !next;
    });
    const ctx = {
      connection,
      allowEval: false,
      allowDataAccess: false,
      threadId: "thread-1",
      threadTitle: "Headphones",
      setSessionActive,
      isSessionActive: () => active,
    };

    await expect(dispatchChromeTool("enable", {}, ctx)).resolves.toMatchObject({
      enabled: true,
      status: { attachedTabId: null },
    });
    expect(resolveSessionTab).not.toHaveBeenCalled();
    expect(ensureWorkspace).not.toHaveBeenCalled();
    expect(openTab).not.toHaveBeenCalled();
    expect(cdp.send).not.toHaveBeenCalled();

    await expect(dispatchChromeTool("get_url", {}, ctx)).resolves.toEqual({
      url: "https://olimpusmusic.com/",
    });
    expect(ensureWorkspace).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        groupKey: "thread-1",
        groupTitle: "Headphones",
        groupColor: expect.any(String),
      }),
    );

    await expect(dispatchChromeTool("disable", {}, ctx)).resolves.toEqual({
      enabled: false,
    });
    expect(setSessionActive).toHaveBeenNthCalledWith(1, true);
    expect(setSessionActive).toHaveBeenNthCalledWith(2, false);
    expect(connection.detach).toHaveBeenCalledOnce();
  });

  it("opens a background tab after enable without touching the user tab, and wraps when navigate or attach starts work", async () => {
    let attachedTabId: number | null = null;
    let attachedGroupKey: string | null = null;
    let active = false;
    const overlayTargets: number[] = [];
    const sendByTab = (tabId: number) =>
      ({
        send: vi.fn<(method: string) => Promise<unknown>>(async (method) => {
          if (method === "Runtime.evaluate") overlayTargets.push(tabId);
          return { result: { type: "boolean", value: true } };
        }),
      }) as unknown as CdpSession;
    const resolveSessionTab = vi
      .fn<NonNullable<ExternalChromeConnection["resolveSessionTab"]>>()
      .mockResolvedValue(null);
    const attach = vi
      .fn<ExternalChromeConnection["attach"]>()
      .mockImplementation(async (tabId?: number, opts?: { groupKey?: string }) => {
        attachedTabId = tabId ?? 12;
        attachedGroupKey = opts?.groupKey ?? null;
        return { tabId: attachedTabId, url: "https://existing.test/", title: "Ex", active: true };
      });
    const openTab = vi
      .fn<ExternalChromeConnection["openTab"]>()
      .mockImplementation(async (url?: string, opts?: { groupKey?: string }) => {
        attachedTabId = 20;
        attachedGroupKey = opts?.groupKey ?? null;
        return { tabId: 20, url: url ?? "about:blank", title: "", active: false };
      });
    const connection = {
      cdpSession: (expectedTabId?: number) => sendByTab(expectedTabId ?? attachedTabId ?? -1),
      resolveSessionTab,
      attach,
      openTab,
      isAttached: () => attachedTabId !== null,
      isAttachedFor: (groupKey?: string) =>
        attachedTabId !== null && (attachedGroupKey ?? null) === (groupKey || null),
      detach: vi.fn<() => Promise<void>>(async () => {
        attachedTabId = null;
        attachedGroupKey = null;
      }),
      status: () => ({ connected: true, extensionVersion: "1", attachedTabId }),
    } as unknown as ExternalChromeConnection;
    const ctx = {
      connection,
      allowEval: false,
      allowDataAccess: false,
      threadId: "thread-2",
      threadTitle: "Desktop task",
      setSessionActive: (next: boolean) => {
        active = next;
        return !active;
      },
      isSessionActive: () => active,
    };

    await expect(dispatchChromeTool("enable", {}, ctx)).resolves.toMatchObject({
      enabled: true,
      status: { connected: true, attachedTabId: null },
    });
    expect(resolveSessionTab).not.toHaveBeenCalled();
    expect(openTab).not.toHaveBeenCalled();
    expect(overlayTargets).toEqual([]);

    await expect(
      dispatchChromeTool("open", { url: "https://research.test/" }, ctx),
    ).resolves.toEqual({
      opened: { tabId: 20, url: "https://research.test/", title: "", active: false },
    });
    expect(resolveSessionTab).not.toHaveBeenCalled();
    expect(openTab).toHaveBeenCalledWith(
      "https://research.test/",
      expect.objectContaining({
        reuse: true,
        groupKey: "thread-2",
        groupTitle: "Desktop task",
      }),
    );
    expect(overlayTargets).toContain(20);

    attachedTabId = null;
    attachedGroupKey = null;
    await expect(
      dispatchChromeTool("navigate", { url: "https://rtings.com/" }, ctx),
    ).resolves.toEqual({ ok: true, url: "https://rtings.com/" });
    expect(resolveSessionTab).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        groupKey: "thread-2",
        groupTitle: "Desktop task",
      }),
    );
    expect(openTab).toHaveBeenLastCalledWith(
      "https://rtings.com/",
      expect.objectContaining({
        reuse: true,
        groupKey: "thread-2",
        groupTitle: "Desktop task",
      }),
    );

    await expect(dispatchChromeTool("attach", { tabId: 12 }, ctx)).resolves.toMatchObject({
      attached: { tabId: 12 },
    });
    expect(attach).toHaveBeenCalledWith(
      12,
      expect.objectContaining({
        groupKey: "thread-2",
        groupTitle: "Desktop task",
      }),
    );
    expect(overlayTargets).toContain(12);

    await expect(dispatchChromeTool("enable", { tabId: 14 }, ctx)).resolves.toMatchObject({
      enabled: true,
      status: { attachedTabId: 14 },
    });
    expect(attach).toHaveBeenLastCalledWith(
      14,
      expect.objectContaining({
        groupKey: "thread-2",
        groupTitle: "Desktop task",
      }),
    );
  });

  it("does not hide or detach while another Chrome session remains active", async () => {
    const cdp = {
      send: vi.fn<() => Promise<unknown>>().mockResolvedValue({
        result: { type: "boolean", value: true },
      }),
    } as unknown as CdpSession;
    const connection = {
      cdpSession: () => cdp,
      isAttached: () => true,
      detach: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    } as unknown as ExternalChromeConnection;

    await expect(
      dispatchChromeTool(
        "disable",
        {},
        {
          connection,
          allowEval: false,
          allowDataAccess: false,
          setSessionActive: () => false,
        },
      ),
    ).resolves.toEqual({ enabled: false });

    expect(cdp.send).not.toHaveBeenCalled();
    expect(connection.detach).not.toHaveBeenCalled();
  });

  it("hides and restores the presence cursor around external Chrome screenshots", async () => {
    const events: string[] = [];
    const cdp = {
      send: vi.fn<(method: string, params?: Record<string, unknown>) => Promise<unknown>>(
        async (method, params) => {
          if (method === "Runtime.evaluate") {
            const expression = String(params?.expression ?? "");
            if (expression.includes("depth+1")) {
              events.push("hide");
            } else {
              events.push("restore");
            }
            return { result: { type: "boolean", value: true } };
          }
          if (method === "Page.captureScreenshot") {
            events.push("capture");
            return { data: Buffer.from("screenshot").toString("base64") };
          }
          return {};
        },
      ),
    } as unknown as CdpSession;
    const connection = {
      cdpSession: () => cdp,
    } as unknown as ExternalChromeConnection;

    const result = await dispatchChromeTool(
      "chrome_screenshot",
      {},
      {
        connection,
        allowEval: false,
        allowDataAccess: false,
      },
    );

    expect(events).toEqual(["hide", "capture", "restore"]);
    expect(result).toEqual({
      __image: Buffer.from("screenshot").toString("base64"),
      mimeType: "image/jpeg",
    });
  });

  it("blocks settings-disabled page tools before adopting or attaching a tab", async () => {
    const ensureWorkspace = vi.fn<ExternalChromeConnection["ensureWorkspace"]>();
    const resolveSessionTab = vi.fn<NonNullable<ExternalChromeConnection["resolveSessionTab"]>>();
    const openTab = vi.fn<ExternalChromeConnection["openTab"]>();
    const connection = {
      cdpSession: () => ({ send: vi.fn<() => Promise<unknown>>() }),
      ensureWorkspace,
      resolveSessionTab,
      openTab,
      isAttached: () => false,
      isAttachedFor: () => false,
      status: () => ({ connected: true, extensionVersion: "0.2.4", attachedTabId: null }),
    } as unknown as ExternalChromeConnection;
    const ctx = {
      connection,
      allowEval: false,
      allowDataAccess: false,
      threadId: "thread-sec",
    };

    await expect(dispatchChromeTool("cookies", { op: "get" }, ctx)).resolves.toMatchObject({
      error: expect.stringContaining("cookies is disabled"),
    });
    await expect(dispatchChromeTool("eval", { js: "document.cookie" }, ctx)).resolves.toMatchObject(
      {
        error: expect.stringContaining("eval is disabled"),
      },
    );
    expect(ensureWorkspace).not.toHaveBeenCalled();
    expect(resolveSessionTab).not.toHaveBeenCalled();
    expect(openTab).not.toHaveBeenCalled();
  });

  it("hides prior thread cursor across threads, does not leak active session on failed enable(tabId), and skips cursor eval when already detached", async () => {
    let attachedTabId: number | null = 10;
    let attachedGroupKey: string | null = "thread-a";
    const activeThreads = new Set<string>();
    const hideCalls: Array<number | undefined> = [];
    const showCalls: Array<number | undefined> = [];
    const cdpSession = (expectedTabId?: number) =>
      ({
        send: vi.fn<(method: string, params?: Record<string, unknown>) => Promise<unknown>>(
          async (method, params) => {
            if (method === "Runtime.evaluate") {
              const expr = String(params?.expression ?? "");
              if (expr.includes("?.remove()")) {
                showCalls.push(expectedTabId);
              } else {
                hideCalls.push(expectedTabId);
              }
            }
            return { result: { type: "boolean", value: true } };
          },
        ),
      }) as unknown as CdpSession;
    const connection = {
      cdpSession,
      attach: vi.fn<ExternalChromeConnection["attach"]>(
        async (tabId?: number, opts?: { groupKey?: string }) => {
          if (tabId === 999) throw new Error("tab 999 not found");
          attachedTabId = tabId ?? 20;
          attachedGroupKey = opts?.groupKey ?? null;
          return { tabId: attachedTabId, url: "https://b.test", title: "B", active: true };
        },
      ),
      isAttached: () => attachedTabId !== null,
      isAttachedFor: (groupKey?: string) =>
        attachedTabId !== null && (attachedGroupKey ?? null) === (groupKey || null),
      detach: vi.fn<() => Promise<void>>(async () => {
        attachedTabId = null;
        attachedGroupKey = null;
      }),
      status: () => ({ connected: true, extensionVersion: "0.2.4", attachedTabId }),
    } as unknown as ExternalChromeConnection;

    await expect(
      dispatchChromeTool(
        "enable",
        { tabId: 999 },
        {
          connection,
          allowEval: false,
          allowDataAccess: false,
          threadId: "thread-b",
          setSessionActive: (next) => {
            if (next) activeThreads.add("thread-b");
            else activeThreads.delete("thread-b");
            return activeThreads.size === 0;
          },
          isSessionActive: () => activeThreads.has("thread-b"),
        },
      ),
    ).rejects.toThrow("tab 999 not found");
    expect(activeThreads.has("thread-b")).toBe(false);
    expect(hideCalls).toEqual([10]);

    await dispatchChromeTool(
      "attach",
      { tabId: 20 },
      {
        connection,
        allowEval: false,
        allowDataAccess: false,
        threadId: "thread-b",
        isSessionActive: () => false,
      },
    );
    expect(hideCalls).toEqual([10, 10]);

    attachedTabId = null;
    await dispatchChromeTool(
      "disable",
      {},
      {
        connection,
        allowEval: false,
        allowDataAccess: false,
        threadId: "thread-b",
      },
    );
    expect(hideCalls).toEqual([10, 10]);
  });

  it("does not detach if another session activates or attachment switches while disable hides the cursor", async () => {
    let attachedTabId: number | null = 10;
    let anyActive = false;
    const hideGate = Promise.withResolvers<unknown>();
    const detach = vi.fn<ExternalChromeConnection["detach"]>();
    const connection = {
      cdpSession: () =>
        ({
          send: vi.fn<() => Promise<unknown>>(() => hideGate.promise),
        }) as unknown as CdpSession,
      detach,
      isAttached: () => attachedTabId !== null,
      status: () => ({ connected: true, extensionVersion: "0.2.4", attachedTabId }),
    } as unknown as ExternalChromeConnection;

    const disabling = dispatchChromeTool(
      "disable",
      {},
      {
        connection,
        allowEval: false,
        allowDataAccess: false,
        threadId: "thread-a",
        setSessionActive: () => true,
        isAnySessionActive: () => anyActive,
      },
    );
    anyActive = true;
    hideGate.resolve({ result: { type: "boolean", value: true } });
    await expect(disabling).resolves.toEqual({ enabled: false });
    expect(detach).not.toHaveBeenCalled();

    anyActive = false;
    const gate2 = Promise.withResolvers<unknown>();
    const conn2 = {
      cdpSession: () =>
        ({
          send: vi.fn<() => Promise<unknown>>(() => gate2.promise),
        }) as unknown as CdpSession,
      detach,
      isAttached: () => true,
      status: () => ({ connected: true, extensionVersion: "0.2.4", attachedTabId }),
    } as unknown as ExternalChromeConnection;
    const disabling2 = dispatchChromeTool(
      "disable",
      {},
      {
        connection: conn2,
        allowEval: false,
        allowDataAccess: false,
        threadId: "thread-a",
        setSessionActive: () => true,
        isAnySessionActive: () => false,
      },
    );
    attachedTabId = 20;
    gate2.resolve({ result: { type: "boolean", value: true } });
    await expect(disabling2).resolves.toEqual({ enabled: false });
    expect(detach).toHaveBeenCalledExactlyOnceWith(10);
  });
});

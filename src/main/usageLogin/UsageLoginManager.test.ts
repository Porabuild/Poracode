import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { allUsageProviderDescriptors } from "@poracode/agents-usage";
import { getUsageSecret, hasUsageSecret, setUsageSecret } from "@/shared/usageSecretStore";
import { startUsageLoginCookieMirror } from "./UsageLoginCookieMirror";
import { PROVIDER_CONFIGS } from "./providerLoginConfigs";

vi.mock("electron", () => ({
  clipboard: { writeText: vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined) },
}));
// Only the opencode cookie config references this; the device-flow tests don't.
vi.mock("./openCodeLoginProbe", () => ({
  isOpenCodeLoginCookieLive: vi.fn<(cookieHeader: string) => Promise<boolean>>(),
}));

const { UsageLoginManager } = await import("./UsageLoginManager");

const DEVICE_CODE_URL = "/login/device/code";
const TOKEN_URL = "/login/oauth/access_token";

function makePanel() {
  return {
    openLoginTab: vi.fn<
      (
        url: string,
      ) => Promise<{ ok: true; tabId: string } | { ok: false; cancelled?: boolean; error?: string }>
    >(async () => ({ ok: true, tabId: "tab-1" })),
    closeTab: vi.fn<(tabId: string) => Promise<void>>(async () => {}),
    showUsageLoginDeviceCode: vi.fn<(deviceCode: unknown) => void>(),
    clearUsageLoginDeviceCode: vi.fn<(providerId: string) => void>(),
    cancelLoginCapture: vi.fn<() => void>(),
    captureLoginCookies: vi.fn<(opts: unknown) => Promise<{ ok: boolean; cookie?: string }>>(
      async () => ({
        ok: true,
        cookie: "sso=abc",
      }),
    ),
  };
}

let cacheDir: string;
let tokenResponses: Array<Record<string, unknown>>;
let deviceExpiresIn: number;

type FakeResponse = { ok: boolean; json: () => Promise<Record<string, unknown>> };

function installFetch() {
  const fetchMock = vi.fn<(url: string) => Promise<FakeResponse>>(async (url: string) => {
    if (url.endsWith(DEVICE_CODE_URL)) {
      return {
        ok: true,
        json: async () => ({
          device_code: "dc",
          user_code: "WXYZ-1234",
          verification_uri: "https://github.com/login/device",
          interval: 5,
          expires_in: deviceExpiresIn,
        }),
      };
    }
    if (url.endsWith(TOKEN_URL)) {
      const next = tokenResponses.shift() ?? { error: "authorization_pending" };
      return { ok: true, json: async () => next };
    }
    throw new Error(`unexpected fetch: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  cacheDir = mkdtempSync(join(tmpdir(), "lc-login-"));
  tokenResponses = [];
  deviceExpiresIn = 900;
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(cacheDir, { recursive: true, force: true });
});

function newManager(panel: ReturnType<typeof makePanel>) {
  return new UsageLoginManager({ cacheDir } as never, () => panel as never);
}

describe("UsageLoginManager provider catalog", () => {
  it("keeps every login config backed by a canonical usage descriptor", () => {
    const manager = newManager(makePanel());
    const descriptorIds = new Set(allUsageProviderDescriptors().map((descriptor) => descriptor.id));

    expect(Object.keys(manager.getLoginState().stored).every((id) => descriptorIds.has(id))).toBe(
      true,
    );
  });
});

describe("UsageLoginManager cookie flow", () => {
  it("captures Grok cookies without a live usage probe gate", async () => {
    const panel = makePanel();
    const manager = newManager(panel);

    await expect(manager.startLogin("grok")).resolves.toEqual({ ok: true });

    expect(panel.captureLoginCookies).toHaveBeenCalledWith(
      expect.objectContaining({
        loginUrl: "https://grok.com/",
        cookieUrl: "https://grok.com/",
        authCookiePattern: /^sso(?:-rw)?$/i,
        providerLabel: "Grok Build",
      }),
    );
    expect(panel.captureLoginCookies.mock.calls[0]?.[0]).not.toHaveProperty("validateSession");
    expect(hasUsageSecret(cacheDir, "grok")).toBe(true);
  });

  it("captures an authenticated Alibaba console session for Qwen usage", async () => {
    const panel = makePanel();
    panel.captureLoginCookies.mockResolvedValue({
      ok: true,
      cookie: "login_aliyunid_ticket=ticket; login_aliyunid_pk=account",
    });
    const manager = newManager(panel);

    await expect(manager.startLogin("qwen")).resolves.toEqual({ ok: true });

    const options = panel.captureLoginCookies.mock.calls[0]?.[0] as {
      loginUrl: string;
      cookieUrl: string;
      authCookiePattern: RegExp;
      providerLabel: string;
      validateSession(cookieHeader: string): Promise<boolean>;
    };
    expect(options.loginUrl).toContain("modelstudio.console.alibabacloud.com");
    expect(options.cookieUrl).toBe("https://modelstudio.console.alibabacloud.com/");
    expect(options.authCookiePattern.test("login_aliyunid_ticket")).toBe(true);
    expect(options.providerLabel).toBe("Alibaba Token Plan");
    await expect(
      options.validateSession("login_aliyunid_ticket=t; login_aliyunid_pk=p"),
    ).resolves.toBe(true);
    await expect(options.validateSession("login_aliyunid_ticket=t")).resolves.toBe(false);
    expect(hasUsageSecret(cacheDir, "qwen")).toBe(true);
  });
});

describe("UsageLoginManager GitHub device flow", () => {
  it("polls past authorization_pending, stores the token, and cleans up", async () => {
    installFetch();
    tokenResponses = [{ error: "authorization_pending" }, { access_token: "gho_secret" }];
    const panel = makePanel();
    const manager = newManager(panel);

    const promise = manager.startLogin("copilot");
    await vi.runAllTimersAsync();
    const result = await promise;

    expect(result).toEqual({ ok: true });
    expect(panel.openLoginTab).toHaveBeenCalledWith("https://github.com/login/device");
    expect(hasUsageSecret(cacheDir, "copilot")).toBe(true);
    expect(panel.showUsageLoginDeviceCode).toHaveBeenCalledOnce();
    expect(panel.clearUsageLoginDeviceCode).toHaveBeenCalledWith("copilot");
    expect(panel.closeTab).toHaveBeenCalledWith("tab-1");
  });

  it("cancels cleanly without polling or copying when cancelled while opening the login tab", async () => {
    installFetch();
    const { clipboard } = await import("electron");
    const openDeferred = Promise.withResolvers<
      { ok: true; tabId: string } | { ok: false; cancelled?: boolean; error?: string }
    >();
    const panel = makePanel();
    panel.openLoginTab.mockReturnValueOnce(openDeferred.promise);
    const manager = newManager(panel);

    const promise = manager.startLogin("copilot");
    await vi.waitFor(() => expect(panel.openLoginTab).toHaveBeenCalledOnce());

    manager.cancelLogin("copilot");
    openDeferred.resolve({ ok: true, tabId: "tab-1" });

    await expect(promise).resolves.toEqual({ ok: false, cancelled: true });
    expect(panel.closeTab).toHaveBeenCalledWith("tab-1");
    expect(clipboard.writeText).not.toHaveBeenCalled();
    expect(panel.showUsageLoginDeviceCode).not.toHaveBeenCalled();
    expect(hasUsageSecret(cacheDir, "copilot")).toBe(false);
  });

  it("handles slow_down and still completes", async () => {
    installFetch();
    tokenResponses = [{ error: "slow_down" }, { access_token: "gho_secret" }];
    const panel = makePanel();
    const manager = newManager(panel);

    const promise = manager.startLogin("copilot");
    await vi.runAllTimersAsync();

    await expect(promise).resolves.toEqual({ ok: true });
    expect(hasUsageSecret(cacheDir, "copilot")).toBe(true);
  });

  it("times out when authorization never completes before expiry", async () => {
    installFetch();
    deviceExpiresIn = 10; // expires after ~10s of polling at a 5s interval
    tokenResponses = []; // always authorization_pending
    const panel = makePanel();
    const manager = newManager(panel);

    const promise = manager.startLogin("copilot");
    await vi.runAllTimersAsync();

    await expect(promise).resolves.toEqual({ ok: false, error: "Login timed out" });
    expect(hasUsageSecret(cacheDir, "copilot")).toBe(false);
  });
});

describe("Muse dashboard session", () => {
  it("mirrors the real auth cookie using the same provider config as logout", async () => {
    const config = PROVIDER_CONFIGS.muse;
    if (config?.kind !== "cookie") throw new Error("Missing Muse cookie config");
    expect(config.loginUrl).toBe("https://dev.meta.ai/usage");
    expect(config.authCookiePattern.test("llm_sess")).toBe(true);
    expect(config.authCookiePattern.test("datr")).toBe(false);
    expect(config.validateTabUrl?.("https://dev.meta.ai/usage/?team_id=778899")).toBe(true);
    expect(config.validateTabUrl?.("https://dev.meta.ai/login")).toBe(false);
    setUsageSecret(cacheDir, "muse", "cookie", "llm_sess=old");
    let changed: ((...args: unknown[]) => void) | undefined;
    const stop = startUsageLoginCookieMirror({
      cacheDir,
      debounceMs: 1,
      targets: [{ providerId: "muse", config }],
      session: {
        cookies: {
          get: async () => [{ name: "llm_sess", value: "renewed" }],
          on: (_event: string, listener: (...args: unknown[]) => void) => {
            changed = listener;
          },
          removeListener: () => {},
        },
      } as unknown as Parameters<typeof startUsageLoginCookieMirror>[0]["session"],
    });
    try {
      changed?.({}, { name: "llm_sess", value: "renewed" }, "explicit", false);
      await vi.runAllTimersAsync();
      expect(getUsageSecret(cacheDir, "muse", "cookie")).toBe("llm_sess=renewed");
    } finally {
      stop();
    }
  });
});

describe("UsageLoginManager API-key flow", () => {
  it("seals a pasted key and reports it stored", async () => {
    const manager = newManager(makePanel());
    await expect(manager.submitApiKey("zai", "  zai-secret  ")).resolves.toEqual({ ok: true });
    expect(hasUsageSecret(cacheDir, "zai")).toBe(true);
  });

  it("seals a pasted Kimi Code key and reports it stored", async () => {
    const manager = newManager(makePanel());
    await expect(manager.submitApiKey("kimi", "kimi-secret")).resolves.toEqual({ ok: true });
    expect(hasUsageSecret(cacheDir, "kimi")).toBe(true);
  });

  it("keeps the API-key fallback for hybrid Alibaba Token Plan login", async () => {
    const manager = newManager(makePanel());
    await expect(manager.submitApiKey("qwen", "qwen-secret")).resolves.toEqual({ ok: true });
    expect(hasUsageSecret(cacheDir, "qwen")).toBe(true);
  });

  it("rejects an empty key without storing anything", async () => {
    const manager = newManager(makePanel());
    await expect(manager.submitApiKey("zai", "   ")).resolves.toMatchObject({ ok: false });
    expect(hasUsageSecret(cacheDir, "zai")).toBe(false);
  });

  it("rejects submitApiKey for a non-api-key provider", async () => {
    const manager = newManager(makePanel());
    await expect(manager.submitApiKey("grok", "x")).resolves.toMatchObject({ ok: false });
    expect(hasUsageSecret(cacheDir, "grok")).toBe(false);
  });

  it("startLogin on an api-key provider returns a guard error, no browser step", async () => {
    const panel = makePanel();
    const manager = newManager(panel);
    const result = await manager.startLogin("zai");
    expect(result.ok).toBe(false);
    expect(panel.captureLoginCookies).not.toHaveBeenCalled();
    expect(hasUsageSecret(cacheDir, "zai")).toBe(false);
  });

  it("clears a stored api-key secret on sign-out", async () => {
    const manager = newManager(makePanel());
    await manager.submitApiKey("zai", "zai-secret");
    expect(hasUsageSecret(cacheDir, "zai")).toBe(true);
    await expect(manager.clearLogin("zai")).resolves.toEqual({ ok: true });
    expect(hasUsageSecret(cacheDir, "zai")).toBe(false);
  });
});

describe("billing snapshot storage", () => {
  it("seals the account digest, amounts and capture time and removes them on unlink", async () => {
    const panel = {
      ...makePanel(),
      captureLoginValues: async () => ({
        ok: true,
        values: { account: "omit", amounts: JSON.stringify({ cents: 123, gcpCents: 456 }) },
      }),
    };
    const manager = newManager(panel);
    await expect(manager.startLogin("gemini")).resolves.toEqual({ ok: true });
    expect(panel.captureLoginCookies).not.toHaveBeenCalled();
    expect(JSON.parse(getUsageSecret(cacheDir, "gemini", "aiStudioPrepay")!)).toEqual({
      cents: 123,
      gcpCents: 456,
      accountTag: expect.stringMatching(/^[a-f0-9]{64}$/),
      capturedAt: expect.any(Number),
    });
    await manager.clearLogin("gemini");
    expect(manager.getLoginState().stored.gemini).toBe(false);
  });
});

describe("visible balance updates", () => {
  it("keeps an approved page off-screen for the configured interval and releases it on sign-out", async () => {
    const { accountTag, observeVisibleBalances } = await import("./visibleBalance");
    const config = PROVIDER_CONFIGS.gemini;
    if (config?.kind !== "balance") throw Error("missing billing config");
    const account = "ABCDEF-123456-ABCDEF";
    const tab = {
      tabId: "billing",
      isAttached: () => true,
      isDestroyed: () => false,
      webContents: Object.assign(new EventEmitter(), {
        isFocused: () => true,
        mainFrame: {
          executeJavaScript: vi
            .fn<() => Promise<boolean>>()
            .mockResolvedValueOnce(true)
            .mockResolvedValue(false),
        },
        isDestroyed: () => false,
        isLoadingMainFrame: () => false,
        reload: vi.fn<() => void>(),
        getURL: () => config.loginUrl + "?billing=" + account,
      }),
    };
    const panel = {
      ...makePanel(),
      linkedLoginObserver:
        undefined as import("../browser").BrowserPanelManager["linkedLoginObserver"],
      getTab: () => tab,
      addEventListener: () => () => {},
      setAutomationSession: vi.fn<(key: string, active: boolean) => void>(),
    };
    const read = vi.spyOn(config, "read").mockResolvedValue({ account, cents: 3, gcpCents: 4 });
    const publish = vi.fn<(id: string) => Promise<void>>().mockResolvedValue(undefined);
    const stop = observeVisibleBalances(panel as never, cacheDir, (_, minutes) => minutes, publish);
    expect(panel.linkedLoginObserver?.retain("gemini", tab.tabId)).toBe(true);
    setUsageSecret(
      cacheDir,
      "gemini",
      config.secretKey,
      JSON.stringify({ accountTag: accountTag(account), cents: 1, gcpCents: 2 }),
    );
    expect(panel.setAutomationSession).toHaveBeenCalledWith("usage:billing", true);
    await vi.advanceTimersByTimeAsync(30 * 60_000 - 1);
    expect(read).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(tab.webContents.mainFrame.executeJavaScript).toHaveBeenCalledWith("document.hasFocus()");
    expect(tab.webContents.reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(tab.webContents.reload).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
    tab.webContents.emit("did-finish-load");
    await vi.advanceTimersByTimeAsync(0);
    expect(publish).toHaveBeenCalledWith("gemini");
    expect(JSON.parse(getUsageSecret(cacheDir, "gemini", config.secretKey)!)).toMatchObject({
      cents: 3,
      gcpCents: 4,
    });
    await newManager(panel).clearLogin("gemini");
    expect(panel.closeTab).toHaveBeenCalledWith("billing");
    expect(panel.setAutomationSession).toHaveBeenLastCalledWith("usage:billing", false);
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(read).toHaveBeenCalledOnce();
    stop();
  });

  it("requires a linked matching account, focus and enabled usage, and stops on unlink", async () => {
    const { accountTag, observeVisibleBalances } = await import("./visibleBalance");
    const config = PROVIDER_CONFIGS.gemini;
    if (config?.kind !== "balance") throw Error("missing billing config");
    const account = "ABCDEF-123456-ABCDEF";
    const url = config.loginUrl + "?billing=" + account;
    let focused = true;
    let enabled = true;
    const tab = {
      tabId: "billing",
      isAttached: () => true,
      isDestroyed: () => false,
      webContents: { isFocused: () => focused, getURL: () => url },
    };
    const event = { type: "tab-updated", tab: { ...tab, loading: false, url } };
    let notify = () => {};
    const panel = {
      getActiveTab: () => tab,
      getTab: () => tab,
      addEventListener(listener: (value: typeof event) => void) {
        notify = () => listener(event);
        return () => {};
      },
    };
    const read = vi.spyOn(config, "read").mockResolvedValue({ account, cents: 1, gcpCents: 2 });
    const publish = vi.fn<(id: string) => Promise<void>>().mockResolvedValue(undefined);
    const stop = observeVisibleBalances(
      panel as never,
      cacheDir,
      (_, minutes) => (enabled ? minutes : 0),
      publish,
    );
    const update = async () => {
      notify();
      await vi.advanceTimersByTimeAsync(2000);
    };
    await update();
    expect(read).not.toHaveBeenCalled();
    const link = (id: string) =>
      setUsageSecret(
        cacheDir,
        "gemini",
        config.secretKey,
        JSON.stringify({ accountTag: accountTag(id) }),
      );
    const stored = () => getUsageSecret(cacheDir, "gemini", config.secretKey);
    link("other");
    const original = stored();
    await update();
    expect(stored()).toBe(original);
    link(account);
    focused = false;
    await update();
    focused = true;
    enabled = false;
    await update();
    expect(read).toHaveBeenCalledTimes(1);
    enabled = true;
    await update();
    expect(JSON.parse(stored()!)).toEqual({
      accountTag: accountTag(account),
      cents: 1,
      gcpCents: 2,
      capturedAt: Date.now() - 500,
    });
    focused = false;
    const first = stored();
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(read).toHaveBeenCalledTimes(3);
    expect(stored()).toBe(first);
    expect(publish).toHaveBeenCalledTimes(1);
    read.mockResolvedValueOnce({ account, cents: 8, gcpCents: 9 });
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(JSON.parse(stored()!)).toMatchObject({ cents: 8, gcpCents: 9 });
    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenLastCalledWith("gemini");
    focused = true;
    read.mockImplementationOnce(async () => {
      await newManager(makePanel()).clearLogin("gemini");
      return { account, cents: 3, gcpCents: 4 };
    });
    await update();
    expect(stored()).toBeUndefined();
    stop();
  });
});

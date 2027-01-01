import { expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  beforeReady: vi.fn<() => void>(),
  rehydrate: vi.fn<() => void>(),
  pairServer: vi.fn<(input: { endpoint: string; token: string }) => Promise<unknown>>(),
  danger: vi.fn<(message: string, options: { actionProps: { onPress: () => void } }) => string>(
    () => "failed",
  ),
  close: vi.fn<(key: string) => void>(),
  success: vi.fn<() => void>(),
}));
vi.mock("./sidebar/installTransportPolicy", () => ({}));
vi.mock("./state/remoteServers/managedParentRuntime", () => ({}));
vi.mock("./adaptiveLayout", () => ({ initializeAdaptiveLayout() {} }));
vi.mock("./clientSurface", () => ({ isChatSidebarSurface: () => true }));
vi.mock("./browser/remoteBridge", () => ({
  installRemoteBridge() {
    window.poracode = {} as typeof window.poracode;
  },
}));
vi.mock("./clientRuntime", () => ({
  installBrowserClientRuntime() {
    mocks.beforeReady();
  },
}));
vi.mock("./main", () => ({}));
vi.mock("./state/remoteServersStore", () => ({
  useRemoteServersStore: {
    persist: { rehydrate: mocks.rehydrate, hasHydrated: () => true },
    getState: () => ({ pairServer: mocks.pairServer }),
  },
}));
vi.mock("./state/appStore", () => ({
  useAppStore: { persist: { rehydrate: mocks.rehydrate, hasHydrated: () => true } },
}));
vi.mock("@heroui/react", () => ({ toast: { ...mocks, info: () => "loading" } }));

async function withBootstrap(run: (visit: (hash: string) => void) => Promise<void>) {
  vi.resetModules();
  vi.clearAllMocks();
  const host = window.poracodeHost;
  delete window.poracodeHost;
  const prev = window.location.href;
  const originalBridge = window.poracode;
  const listen = vi.spyOn(window, "addEventListener");
  try {
    const path = "/pair?host=https%3A%2F%2Fexample.test";
    const state = { page: 1 };
    const visit = (hash: string) => {
      window.history.replaceState(state, "", path + hash);
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    };
    window.history.replaceState(state, "", path + "#token=old");
    await run(visit);
  } finally {
    for (const [type, handler] of listen.mock.calls)
      if (type === "hashchange") window.removeEventListener(type, handler);
    listen.mockRestore();
    window.history.replaceState(null, "", prev);
    window.poracode = originalBridge;
    if (host) window.poracodeHost = host;
  }
}

it("scrubs before exchange and accepts Retry and replacement links without a reload", async () => {
  await withBootstrap(async (visit) => {
    mocks.pairServer
      .mockRejectedValueOnce(new Error("invalid"))
      .mockRejectedValueOnce(new Error("invalid"))
      .mockResolvedValue({ id: "paired" });
    await import("./bootstrap");
    expect(window.location.hash).toBe("");
    expect(window.history.state).toEqual({ page: 1 });
    await vi.waitFor(() => expect(mocks.danger).toHaveBeenCalledOnce());
    const retry = mocks.danger.mock.calls[0]![1].actionProps.onPress;
    retry();
    expect(mocks.close).toHaveBeenCalledWith("failed");
    retry();
    await vi.waitFor(() => expect(mocks.danger).toHaveBeenCalledTimes(2));
    expect(mocks.pairServer.mock.calls[0]).toEqual(mocks.pairServer.mock.calls[1]);
    visit("#token=new&fp=assertion");
    expect(window.location.hash).toBe("");
    await vi.waitFor(() => expect(mocks.success).toHaveBeenCalledOnce());
    expect(mocks.pairServer).toHaveBeenLastCalledWith({
      endpoint: "https://example.test",
      token: expect.stringContaining("#token=new&fp=assertion"),
    });
    expect(mocks.close).toHaveBeenCalledWith("failed");
    expect(mocks.rehydrate).not.toHaveBeenCalled();
    expect(window.location.search).toBe("");
    expect(window.location.pathname).toBe("/pair");
    visit("#section");
    expect(window.location.hash).toBe("#section");
    expect(mocks.pairServer).toHaveBeenCalledTimes(3);
  });
});

it("uses the last pre-mount link and coalesces in-flight replacements without stale Retry", async () => {
  await withBootstrap(async (visit) => {
    const first = Promise.withResolvers<unknown>();
    mocks.beforeReady.mockImplementationOnce(() => {
      visit("#token=before-ready");
      expect(window.location.hash).toBe("");
      expect(mocks.pairServer).not.toHaveBeenCalled();
    });
    mocks.pairServer.mockReturnValueOnce(first.promise).mockResolvedValue({ id: "paired" });
    await import("./bootstrap");
    await vi.waitFor(() => expect(mocks.pairServer).toHaveBeenCalledOnce());
    expect(mocks.pairServer.mock.calls[0]![0].token).toContain("#token=before-ready");
    visit("#token=intermediate");
    visit("#token=fresh");
    expect(window.location.hash).toBe("");
    expect(mocks.pairServer).toHaveBeenCalledOnce();
    first.reject(new Error("superseded"));
    await vi.waitFor(() => expect(mocks.success).toHaveBeenCalledOnce());
    expect(mocks.danger).not.toHaveBeenCalled();
    expect(mocks.pairServer.mock.calls[1]![0].token).toContain("#token=fresh");
    visit("#token=fresh");
    visit("#token=another");
    await vi.waitFor(() => expect(mocks.success).toHaveBeenCalledTimes(2));
    expect(mocks.pairServer).toHaveBeenCalledTimes(3);
    expect(mocks.pairServer.mock.calls[2]![0].token).toContain("#token=another");
  });
});

import { expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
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
vi.mock("./clientRuntime", () => ({ installBrowserClientRuntime() {} }));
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

it("scrubs before exchange and accepts Retry and replacement links without a reload", async () => {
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
    mocks.pairServer
      .mockRejectedValueOnce(new Error("invalid"))
      .mockRejectedValueOnce(new Error("invalid"))
      .mockResolvedValue({ id: "paired" });
    window.history.replaceState(state, "", path + "#token=old");
    await import("./bootstrap");
    expect(window.location.hash).toBe("");
    expect(window.history.state).toEqual(state);
    await vi.waitFor(() => expect(mocks.danger).toHaveBeenCalledOnce());
    mocks.danger.mock.calls[0]![1].actionProps.onPress();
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
  } finally {
    for (const [type, handler] of listen.mock.calls)
      if (type === "hashchange") window.removeEventListener(type, handler);
    listen.mockRestore();
    window.history.replaceState(null, "", prev);
    window.poracode = originalBridge;
  }
});

import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  hydrated: false,
  rehydrate: vi.fn<() => Promise<void>>(),
  install: vi.fn<(onStatus: (error: unknown) => void) => () => void>(),
  stop: vi.fn<() => void>(),
  connectAll: vi.fn<() => Promise<void>>(),
}));

vi.mock("@/renderer/state/remoteServersStore", () => ({
  useRemoteServersStore: {
    persist: { hasHydrated: () => mocks.hydrated, rehydrate: mocks.rehydrate },
    getState: () => ({ connectAll: mocks.connectAll }),
  },
}));
vi.mock("./autoConnect", () => ({
  SIDEBAR_VERSION_MISMATCH: "versionMismatch",
  installSidebarAutoConnect: mocks.install,
}));

import {
  resetSidebarConnectionForTests,
  startSidebarConnection,
  useSidebarConnection,
} from "./sidebarConnection";

beforeEach(() => {
  mocks.hydrated = false;
  mocks.rehydrate.mockResolvedValue(undefined);
  mocks.install.mockReturnValue(mocks.stop);
});
afterEach(() => {
  resetSidebarConnectionForTests();
  vi.clearAllMocks();
});

describe("sidebar connection", () => {
  it("connects once, after saved servers hydrate, however often it is started", async () => {
    const { result } = renderHook(() => useSidebarConnection());
    startSidebarConnection();
    startSidebarConnection();
    expect(mocks.install).not.toHaveBeenCalled();
    expect(result.current.checked).toBe(false);

    await vi.waitFor(() => expect(mocks.install).toHaveBeenCalledOnce());
    expect(mocks.rehydrate).toHaveBeenCalledOnce();
    expect(result.current).toEqual({ checked: true, issue: null });
    // Only the proof-gated sidebar handshake connects; saved hosts never do.
    expect(mocks.connectAll).not.toHaveBeenCalled();
  });

  it("starts at once when the store already hydrated, and still connects if hydration fails", () => {
    mocks.hydrated = true;
    startSidebarConnection();
    expect(mocks.install).toHaveBeenCalledOnce();
    expect(mocks.rehydrate).not.toHaveBeenCalled();

    resetSidebarConnectionForTests();
    expect(mocks.stop).toHaveBeenCalledOnce();
    mocks.hydrated = false;
    mocks.rehydrate.mockRejectedValue(new Error("vault unavailable"));
    startSidebarConnection();
    return vi.waitFor(() => expect(mocks.install).toHaveBeenCalledTimes(2));
  });

  it("reports known issues as themselves and anything else as a connection failure", () => {
    mocks.hydrated = true;
    const { result } = renderHook(() => useSidebarConnection());
    startSidebarConnection();
    const onStatus = mocks.install.mock.calls[0]![0];

    act(() => onStatus("inUseElsewhere"));
    expect(result.current.issue).toBe("inUseElsewhere");
    act(() => onStatus("versionMismatch"));
    expect(result.current.issue).toBe("versionMismatch");
    act(() => onStatus(new Error("refused")));
    expect(result.current.issue).toBe("connection");
    act(() => onStatus(null));
    expect(result.current.issue).toBeNull();
  });
});

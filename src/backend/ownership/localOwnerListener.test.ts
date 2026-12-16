import { createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalOwnerListener } from "./localOwnerListener";

const native = vi.hoisted(() => ({
  invoke: vi.fn<(op: string, params: Record<string, unknown>) => Promise<unknown>>(),
  close: vi.fn<() => Promise<void>>(),
}));

vi.mock("@/host/nativeShellListeners", () => ({
  NativeShellListeners: class {
    invoke = native.invoke;
    close = native.close;
  },
}));

afterEach(() => {
  native.invoke.mockReset();
  native.close.mockReset();
});

describe("LocalOwnerListener native binding", () => {
  for (const kind of ["control", "adoption"] as const) {
    it(`binds the ${kind} owner and validates the native echo`, async () => {
      native.invoke.mockResolvedValue({
        applicationProtocol: 1,
        localOwner: kind,
        port: 43127,
        eventEpoch: "fixture-epoch",
        token: null,
      });
      const listener = new LocalOwnerListener(createServer(), kind);

      await expect(listener.listen()).resolves.toBe(43127);
      expect(native.invoke).toHaveBeenCalledWith(
        "host.listener.bind",
        expect.objectContaining({ applicationProtocol: 1, localOwner: kind, port: 0 }),
      );

      await listener.close(0);
      expect(native.close).toHaveBeenCalledOnce();
    });
  }

  it("rejects a native reply that echoes the other local owner", async () => {
    native.invoke.mockResolvedValue({
      applicationProtocol: 1,
      localOwner: "adoption",
      port: 43127,
      eventEpoch: "fixture-epoch",
      token: null,
    });
    const listener = new LocalOwnerListener(createServer(), "control");

    await expect(listener.listen()).rejects.toThrow(/Incompatible native listener/u);
    expect(native.close).toHaveBeenCalledOnce();
  });

  it.each([0, -1, 1.5, 65536, Number.NaN])("rejects invalid selected port %s", async (port) => {
    native.invoke.mockResolvedValue({
      applicationProtocol: 1,
      localOwner: "control",
      port,
      eventEpoch: "fixture-epoch",
      token: null,
    });
    const listener = new LocalOwnerListener(createServer(), "control");

    await expect(listener.listen()).rejects.toThrow(/Invalid native listener port/u);
    expect(native.close).toHaveBeenCalledOnce();
  });
});

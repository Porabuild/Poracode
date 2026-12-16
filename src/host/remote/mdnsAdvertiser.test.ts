import { describe, expect, it, vi } from "vitest";
import {
  createMdnsAdvertiser,
  shouldAdvertiseMdns,
  type MdnsAdvertisement,
} from "./mdnsAdvertiser";

const ADVERTISEMENT: MdnsAdvertisement = {
  desktopId: "desktop-1234",
  label: "Work Desk",
  host: "192.168.1.20",
  port: 49152,
  tlsFingerprint: "a".repeat(64),
};

describe("mDNS advertise decision", () => {
  it("advertises only TLS-configured lan/tailnet binds", () => {
    expect(shouldAdvertiseMdns({ mode: "lan", tlsConfigured: true }).advertise).toBe(true);
    expect(shouldAdvertiseMdns({ mode: "tailnet", tlsConfigured: true }).advertise).toBe(true);
    expect(shouldAdvertiseMdns({ mode: "loopback", tlsConfigured: true }).advertise).toBe(false);
    expect(shouldAdvertiseMdns({ mode: "lan", tlsConfigured: false }).advertise).toBe(false);
    expect(shouldAdvertiseMdns({ mode: "tailnet", tlsConfigured: false }).advertise).toBe(false);
  });

  it("the environment override wins in both directions", () => {
    expect(
      shouldAdvertiseMdns({
        mode: "loopback",
        tlsConfigured: true,
        env: { PORACODE_REMOTE_MDNS: "1" },
      }).advertise,
    ).toBe(true);
    expect(
      shouldAdvertiseMdns({ mode: "lan", tlsConfigured: true, env: { PORACODE_REMOTE_MDNS: "0" } })
        .advertise,
    ).toBe(false);
    // Forcing cannot advertise a plaintext listener: there is no fingerprint.
    expect(
      shouldAdvertiseMdns({ mode: "lan", tlsConfigured: false, env: { PORACODE_REMOTE_MDNS: "1" } })
        .advertise,
    ).toBe(false);
  });
});

describe("managed mDNS lifetime", () => {
  it("waits for start before stopping and never restarts a retired endpoint", async () => {
    const pending = Promise.withResolvers<void>();
    const invoke = vi
      .fn<
        (
          op: "host.mdns.start" | "host.mdns.stop",
          params: Record<string, unknown>,
        ) => Promise<unknown>
      >()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue({});
    const advertiser = createMdnsAdvertiser(ADVERTISEMENT, {
      invoke,
      onError: vi.fn<(error: unknown) => void>(),
    });
    advertiser.start();
    advertiser.start();
    const stopped = advertiser.stop();
    expect(advertiser.stop()).toBe(stopped);
    expect(invoke.mock.calls).toEqual([["host.mdns.start", ADVERTISEMENT]]);
    pending.resolve();
    await stopped;
    advertiser.start();
    expect(invoke.mock.calls).toEqual([
      ["host.mdns.start", ADVERTISEMENT],
      ["host.mdns.stop", {}],
    ]);
  });

  it("keeps failed discovery optional and retires a possibly started socket", async () => {
    const error = new Error("unavailable");
    const invoke = vi
      .fn<
        (
          op: "host.mdns.start" | "host.mdns.stop",
          params: Record<string, unknown>,
        ) => Promise<unknown>
      >()
      .mockRejectedValueOnce(error)
      .mockResolvedValue({});
    const onError = vi.fn<(error: unknown) => void>();
    const advertiser = createMdnsAdvertiser(ADVERTISEMENT, { invoke, onError });
    advertiser.start();
    await advertiser.stop();
    expect(onError).toHaveBeenCalledWith(error);
    expect(invoke).toHaveBeenLastCalledWith("host.mdns.stop", {});
  });
  it("does not acquire the socket after stop", async () => {
    const invoke =
      vi.fn<
        (
          op: "host.mdns.start" | "host.mdns.stop",
          params: Record<string, unknown>,
        ) => Promise<unknown>
      >();
    const advertiser = createMdnsAdvertiser(ADVERTISEMENT, {
      invoke,
      onError: vi.fn<(error: unknown) => void>(),
    });
    await advertiser.stop();
    advertiser.start();
    expect(invoke).not.toHaveBeenCalled();
  });
});

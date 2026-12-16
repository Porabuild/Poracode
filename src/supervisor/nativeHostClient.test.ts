import { afterEach, describe, expect, it, vi } from "vitest";
import { createNativeHostClient } from "./nativeHostClient";
import type { SupervisorNativeHostRequest } from "@/shared/supervisorNativeHostProtocol";

function fixture() {
  const sent: SupervisorNativeHostRequest[] = [];
  const client = createNativeHostClient({
    ready: Promise.resolve(),
    isConnected: true,
    sendNativeRequest(message) {
      sent.push(message as SupervisorNativeHostRequest);
      return true;
    },
  });
  const reply = (i: number) =>
    client.receive({
      id: sent[i]!.id,
      kind: "supervisor-native-host-reply",
      version: 1,
      ok: true,
      data: i,
    });
  return { client, sent, reply };
}

describe("supervisor native request flow control", () => {
  afterEach(() => vi.useRealTimers());
  it("admits one queued call per matching completion and closes queued and active calls", async () => {
    const { client, sent, reply } = fixture();
    const calls = Array.from({ length: 6 }, () => client.request("wsl.listDistros"));
    const all = Promise.allSettled(calls);
    await Promise.resolve();
    expect(sent).toHaveLength(4);
    reply(2);
    reply(2);
    expect(sent).toHaveLength(5);
    client.close();
    expect((await all).map((r) => r.status)).toEqual([
      "rejected",
      "rejected",
      "fulfilled",
      "rejected",
      "rejected",
      "rejected",
    ]);
    await expect(calls[2]).resolves.toBe(2);
  });
  it("drops expired queued work and retains credit for sent work until the late reply", async () => {
    vi.useFakeTimers();
    const { client, sent, reply } = fixture();
    const calls = Array.from({ length: 6 }, (_, i) =>
      client.request("wsl.listDistros", {}, i === 0 || i === 4 ? 5 : 500),
    );
    const all = Promise.allSettled(calls);
    await vi.advanceTimersByTimeAsync(10);
    expect(sent).toHaveLength(4);
    reply(0);
    expect(sent).toHaveLength(5);
    reply(4);
    client.close();
    const results = await all;
    expect(results[4]?.status).toBe("rejected");
    expect(results[5]).toEqual({ status: "fulfilled", value: 4 });
  });
});

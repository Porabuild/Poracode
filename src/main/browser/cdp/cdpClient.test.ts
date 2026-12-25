import { EventEmitter } from "node:events";
import type { WebContents } from "electron";
import { describe, expect, it, vi } from "vitest";
import { CDP_DETACHED_EVENT } from "@/main/browser-host/cdp/session";
import { CdpClient } from "./cdpClient";

function createClient() {
  const debuggerApi = Object.assign(new EventEmitter(), {
    attach: vi.fn<() => void>(),
    detach: vi.fn<() => void>(() => void debuggerApi.emit("detach")),
    sendCommand: vi.fn<() => Promise<object>>(async () => ({})),
  });
  const wc = { debugger: debuggerApi, isDestroyed: () => false } as unknown as WebContents;
  return { client: new CdpClient(wc), debuggerApi };
}

describe("CdpClient", () => {
  it("reports a detach that the next command hides by reattaching", async () => {
    const { client, debuggerApi } = createClient();
    const onDetached = vi.fn<(params: unknown) => void>();
    await client.attach();
    client.on(CDP_DETACHED_EVENT, onDetached);
    debuggerApi.emit("detach");
    expect(onDetached).toHaveBeenCalledOnce();
    await client.send("Page.enable");
    expect(client.isAttached()).toBe(true);
    client.detach();
    expect(onDetached).toHaveBeenCalledTimes(2);
  });
});

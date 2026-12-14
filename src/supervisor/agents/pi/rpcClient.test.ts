import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";

const start = vi.hoisted(() => vi.fn<(...args: unknown[]) => unknown>());
const stopProvider = vi.hoisted(() => vi.fn<() => Promise<void>>());
vi.mock("@/shared/native/stopProviderTransport", () => ({
  stopProviderTransport: stopProvider,
}));
vi.mock("@/shared/native/providerTransportClient", () => ({ startProviderTransport: start }));

import { PiRpcClient } from "./rpcClient";

async function createClient() {
  const child = Object.assign(new EventEmitter(), {
    pid: 12345,
    exitCode: null,
    signalCode: null,
    stdin: new PassThrough(),
    requestMessages: new PassThrough({ objectMode: true }),
    messages: new PassThrough({ objectMode: true }),
    stderr: new PassThrough(),
  });
  start.mockResolvedValue({ child, ready: Promise.resolve() });
  const client = await PiRpcClient.spawn({ command: "fixture", args: [] });
  return { client, child };
}

beforeEach(() => {
  vi.clearAllMocks();
  stopProvider.mockResolvedValue(undefined);
});

describe("PiRpcClient native message routing", () => {
  it("dispatches classified event messages while preserving unknown fields", async () => {
    const { client, child } = await createClient();
    const handler = vi.fn<(event: unknown) => void>();
    client.onEvent(handler);
    child.messages.write({
      classification: "other",
      raw: { type: "future_event", opaque: { retained: true } },
    });
    expect(handler).toHaveBeenCalledExactlyOnceWith({
      type: "future_event",
      opaque: { retained: true },
    });
  });

  it("sends notifications through native transport without rewriting provider-owned ids", async () => {
    const { client, child } = await createClient();
    client.notify({ type: "extension_ui_response", id: "dialog-1", value: "alpha" });
    const command = await new Promise<{
      pi: string;
      message: Record<string, unknown>;
    }>((resolve) => {
      child.requestMessages.once("data", resolve);
    });
    expect(command).toEqual({
      pi: "send",
      message: { type: "extension_ui_response", id: "dialog-1", value: "alpha" },
    });
  });

  it("preserves idless response messages as ordinary events", async () => {
    const { client, child } = await createClient();
    const handler = vi.fn<(event: unknown) => void>();
    client.onEvent(handler);
    const raw = { type: "response", success: true, vendorField: "kept" };
    child.messages.write({ classification: "response", raw });
    expect(handler).toHaveBeenCalledExactlyOnceWith(raw);
  });

  it("routes concurrent requests by their native correlation ids", async () => {
    const { client, child } = await createClient();
    const first = client.request("get_state");
    const second = client.request("set_model", { id: "caller-field", model: "model-a" });
    const commands = await new Promise<
      Array<{ requestId: string; message: Record<string, unknown> }>
    >((resolve) => {
      const seen: Array<{ requestId: string; message: Record<string, unknown> }> = [];
      child.requestMessages.on("data", (command) => {
        seen.push(command);
        if (seen.length === 2) resolve(seen);
      });
    });
    expect(commands[0]?.requestId).not.toBe(commands[1]?.requestId);
    expect(commands[1]?.message).toMatchObject({ id: "caller-field", type: "set_model" });
    child.messages.write({
      classification: "response",
      raw: { type: "response", id: commands[1]?.requestId, success: true },
    });
    child.messages.write({
      classification: "response",
      raw: {
        type: "response",
        id: commands[0]?.requestId,
        success: false,
        error: "Pi RPC request timed out.",
      },
    });
    await expect(second).resolves.toEqual({ success: true });
    await expect(first).resolves.toEqual({ success: false, error: "Pi RPC request timed out." });
  });

  it("resolves only the matching id from a natively classified response", async () => {
    const { client, child } = await createClient();
    const request = client.request("prompt", { message: "hello" });
    const command = await new Promise<{
      pi: string;
      requestId: string;
      message: Record<string, unknown>;
    }>((resolve) => {
      child.requestMessages.once("data", resolve);
    });
    expect(command).toMatchObject({
      pi: "request",
      message: { type: "prompt", message: "hello" },
    });
    expect(command.requestId).toMatch(/^pi-rpc-/);
    child.messages.write({
      classification: "response",
      raw: {
        type: "response",
        id: command.requestId,
        success: true,
        data: { accepted: true },
      },
    });
    await expect(request).resolves.toEqual({ success: true, data: { accepted: true } });
  });
});

describe("PiRpcClient shutdown", () => {
  it.each(["EPIPE", "EOF"])("joins the child after stdin reports %s", async (code) => {
    const terminated = Promise.withResolvers<void>();
    stopProvider.mockReturnValue(terminated.promise);
    const { client, child } = await createClient();
    const onExit = vi.fn<() => void>();
    client.onExit(onExit);
    const request = client.request("prompt");
    await Promise.resolve();
    const rejected = request.catch((error: unknown) => error);
    child.requestMessages.emit("error", Object.assign(new Error("pipe closed"), { code }));
    await expect(rejected).resolves.toMatchObject({ message: "pipe closed" });
    expect(client.isClosed).toBe(true);
    expect(stopProvider).toHaveBeenCalledTimes(1);
    expect(onExit).not.toHaveBeenCalled();
    await expect(client.request("prompt")).rejects.toThrow("closed");
    child.emit("exit", 1, null);
    terminated.resolve();
    await client.close();
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it("shares close completion and waits for confirmed exit", async () => {
    let finish!: () => void;
    stopProvider.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const { client, child } = await createClient();
    const first = client.close();
    expect(client.close()).toBe(first);
    const onExit = vi.fn<() => void>();
    client.onExit(onExit);
    expect(onExit).not.toHaveBeenCalled();
    expect(stopProvider).toHaveBeenCalledExactlyOnceWith(child);
    child.emit("exit", 0, null);
    finish();
    await first;
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it("retries failed shutdown while continuing to reject new requests", async () => {
    const { client } = await createClient();
    stopProvider.mockRejectedValueOnce(new Error("Process still alive"));
    await expect(client.close()).rejects.toThrow("Process still alive");
    await expect(client.request("prompt")).rejects.toThrow("closed");
    await client.close();
    expect(stopProvider).toHaveBeenCalledTimes(2);
  });

  it("does not re-enter close when requestMessages errors during active or failed shutdown", async () => {
    let finish!: () => void;
    stopProvider
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      )
      .mockRejectedValueOnce(new Error("Process still alive"));
    const { client, child } = await createClient();
    const closeSpy = vi.spyOn(client, "close");
    const inflight = client.request("get_commands");
    await Promise.resolve();
    const rejected = inflight.catch((error: unknown) => error);

    const closing = client.close();
    child.requestMessages.emit("error", new Error("Provider exited before acknowledging input."));
    await expect(rejected).resolves.toMatchObject({
      message: "Provider exited before acknowledging input.",
    });
    expect(closeSpy).toHaveBeenCalledTimes(1);
    finish();
    await closing;

    // A failed shutdown keeps closed=true so later input errors do not trigger
    // an unawaited background retry behind the caller's explicit retry.
    const retrying = await createClient();
    const retryCloseSpy = vi.spyOn(retrying.client, "close");
    await expect(retrying.client.close()).rejects.toThrow("Process still alive");
    retrying.child.requestMessages.emit("error", new Error("pipe closed"));
    expect(retryCloseSpy).toHaveBeenCalledTimes(1);
    await retrying.client.close();
    expect(retryCloseSpy).toHaveBeenCalledTimes(2);
  });
});

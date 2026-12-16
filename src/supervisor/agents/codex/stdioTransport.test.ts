import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import type { ProviderTransportProcess } from "@/shared/native/providerTransportClient";
import type { CodexRpcClassification } from "./acpProtocol";
import { CodexStdioTransport } from "./stdioTransport";

function makeChild(
  requestMessages: Writable,
): ProviderTransportProcess & { messages: PassThrough } {
  const child = new EventEmitter() as unknown as ProviderTransportProcess & {
    messages: PassThrough;
  };
  Object.assign(child, {
    stdin: new PassThrough(),
    requestMessages,
    stdout: new PassThrough(),
    messages: new PassThrough({ objectMode: true }),
    stderr: new PassThrough(),
  });
  requestMessages.on("error", () => undefined);
  return child;
}

function makeListener() {
  return {
    onMessage: vi.fn<(message: unknown, classification?: CodexRpcClassification) => void>(),
    onClose: vi.fn<() => void>(),
    onError: vi.fn<(error: Error) => void>(),
  };
}

describe("CodexStdioTransport native classification", () => {
  it("buffers classified envelopes until the RPC listener attaches", () => {
    const child = makeChild(new PassThrough({ objectMode: true }));
    const transport = new CodexStdioTransport(child);
    const raw = { id: "early", result: null };
    child.messages.write({ classification: "response", raw });
    const listener = makeListener();
    transport.setListener(listener);

    expect(listener.onMessage).toHaveBeenCalledExactlyOnceWith(raw, "response");
    transport.dispose();
  });

  it("passes the Rust classification and original envelope to the RPC listener", () => {
    const child = makeChild(new PassThrough({ objectMode: true }));
    const transport = new CodexStdioTransport(child);
    const listener = makeListener();
    transport.setListener(listener);
    const raw = { id: 0, method: "approval/request", params: { nested: true } };

    child.messages.write({ classification: "request", raw });

    expect(listener.onMessage).toHaveBeenCalledExactlyOnceWith(raw, "request");
    transport.dispose();
  });
});

describe("CodexStdioTransport structured write errors", () => {
  it("swallows EPIPE from a structured write still in flight when the app-server exits", async () => {
    const requestMessages = new Writable({
      objectMode: true,
      write(_chunk, _encoding, callback) {
        callback(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
      },
    });
    const transport = new CodexStdioTransport(makeChild(requestMessages));
    const listener = makeListener();
    transport.setListener(listener);

    expect(() => transport.write({ id: "probe-1", method: "ping", params: {} })).not.toThrow();
    await new Promise((resolve) => setImmediate(resolve));

    expect(listener.onError).not.toHaveBeenCalled();
    transport.dispose();
  });

  it("reports non-EPIPE structured write errors to the listener", async () => {
    const failure = new Error("structured request failed");
    const requestMessages = new Writable({
      objectMode: true,
      write(_chunk, _encoding, callback) {
        callback(failure);
      },
    });
    const transport = new CodexStdioTransport(makeChild(requestMessages));
    const listener = makeListener();
    transport.setListener(listener);

    transport.write({ id: "probe-1", method: "ping", params: {} });
    await new Promise((resolve) => setImmediate(resolve));

    expect(listener.onError).toHaveBeenCalledWith(failure);
    transport.dispose();
  });
});

describe("CodexStdioTransport request ownership", () => {
  it("releases a channel's pending call on cancellation", async () => {
    const child = makeChild(new PassThrough({ objectMode: true }));
    const transport = new CodexStdioTransport(child);
    const message = { jsonrpc: "2.0", id: "poracode-7", method: "thread/read", params: {} };
    const pending = transport.request("channel-a", message, 1_000);

    transport.cancelChannel("channel-a", new Error("thread closed"));
    await expect(pending).rejects.toThrow("thread closed");

    const replacement = transport.request("channel-b", message, 1_000);
    child.emit("rpcResult", message.id, { jsonrpc: "2.0", id: message.id, result: null });
    await expect(replacement).resolves.toEqual({
      jsonrpc: "2.0",
      id: message.id,
      result: null,
    });
    transport.dispose();
  });

  it("rejects every pending call when the native provider exits", async () => {
    const child = makeChild(new PassThrough({ objectMode: true }));
    const transport = new CodexStdioTransport(child);
    const first = transport.request(
      "channel-a",
      { jsonrpc: "2.0", id: "poracode-8", method: "thread/read", params: {} },
      1_000,
    );
    const second = transport.request(
      "channel-b",
      { jsonrpc: "2.0", id: "poracode-9", method: "model/list", params: {} },
      1_000,
    );

    child.emit("exit", 1, null);

    await expect(first).rejects.toThrow("Codex app-server exited.");
    await expect(second).rejects.toThrow("Codex app-server exited.");
    transport.dispose();
  });
});

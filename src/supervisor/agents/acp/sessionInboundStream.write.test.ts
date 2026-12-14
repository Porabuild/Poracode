import type { AnyMessage } from "@agentclientprotocol/sdk/unstable";
import { describe, expect, it, vi } from "vitest";
import { createAcpInboundStream } from "./sessionInboundStream";
import type { NativeProviderMessage } from "@/shared/native/providerTransportClient";

const prompt: AnyMessage = {
  jsonrpc: "2.0",
  id: 7,
  method: "session/prompt",
  params: { sessionId: "restored-session", prompt: [{ type: "text", text: "continue 🙂" }] },
};

describe("ACP outbound native message boundary", () => {
  it("preserves outbound write order and announces dispatch before write", async () => {
    const blocked = Promise.withResolvers<void>();
    const firstWritten = Promise.withResolvers<void>();
    const secondWritten = Promise.withResolvers<void>();
    const calls: string[] = [];
    const messagesWritten: AnyMessage[] = [];
    const output = new WritableStream<AnyMessage>({
      async write(message) {
        messagesWritten.push(message);
        if (message === prompt) {
          calls.push("first.write");
          firstWritten.resolve();
          await blocked.promise;
        } else {
          calls.push("second.write");
          secondWritten.resolve();
        }
      },
    });
    const input = new ReadableStream<NativeProviderMessage>();
    const onBeforeWrite = vi.fn<(message: AnyMessage) => void>((message) => {
      calls.push(message === prompt ? "first.before" : "second.before");
    });
    const stream = createAcpInboundStream(output, input, { onBeforeWrite });
    const writer = stream.writable.getWriter();
    const writing = writer.write(prompt);
    const second: AnyMessage = { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s" } };
    const writingSecond = writer.write(second);
    try {
      await Promise.resolve();
      await Promise.resolve();
      expect(calls).toEqual(["first.before", "first.write"]);
      expect(onBeforeWrite).toHaveBeenCalledTimes(1);
      blocked.resolve();
      await firstWritten.promise;
      await writing;
      await secondWritten.promise;
      await writingSecond;
      expect(calls).toEqual(["first.before", "first.write", "second.before", "second.write"]);
      expect(onBeforeWrite).toHaveBeenLastCalledWith(second);
      expect(messagesWritten).toEqual([prompt, second]);
    } finally {
      blocked.resolve();
      await writing.catch(() => {});
      await writingSecond.catch(() => {});
      writer.releaseLock();
      await stream.readable.cancel();
    }
  });

  it("does not announce a dispatch if acquiring the output writer fails", async () => {
    const output = new WritableStream<AnyMessage>();
    const held = output.getWriter();
    const onBeforeWrite = vi.fn<(message: AnyMessage) => void>();
    const stream = createAcpInboundStream(
      output,
      new ReadableStream<NativeProviderMessage>(),
      { onBeforeWrite },
    );
    const writer = stream.writable.getWriter();
    try {
      await expect(writer.write(prompt)).rejects.toBeInstanceOf(TypeError);
      expect(onBeforeWrite).not.toHaveBeenCalled();
    } finally {
      writer.releaseLock();
      held.releaseLock();
      await stream.readable.cancel();
    }
  });

  it("propagates native write callback errors to the SDK writer", async () => {
    const failure = new Error("native requestMessages write failed");
    const output = new WritableStream<AnyMessage>({
      write() {
        throw failure;
      },
    });
    const onBeforeWrite = vi.fn<(message: AnyMessage) => void>();
    const stream = createAcpInboundStream(
      output,
      new ReadableStream<NativeProviderMessage>(),
      { onBeforeWrite },
    );
    const writer = stream.writable.getWriter();
    try {
      await expect(writer.write(prompt)).rejects.toBe(failure);
      expect(onBeforeWrite).toHaveBeenCalledOnce();
    } finally {
      writer.releaseLock();
      await stream.readable.cancel();
    }
  });
});

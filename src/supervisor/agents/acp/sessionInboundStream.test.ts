import { describe, expect, it } from "vitest";
import { createAcpInboundStream } from "./sessionInboundStream";
import type { NativeProviderMessage } from "@/shared/native/providerTransportClient";
import type { AnyMessage } from "@agentclientprotocol/sdk/unstable";

const notification = (n: number) => ({
  classification: "notification",
  raw: { jsonrpc: "2.0", method: "session/update", params: { n } },
});
function input(items: NativeProviderMessage[]) {
  let pulls = 0;
  let cancelled = false;
  const stream = new ReadableStream<NativeProviderMessage>(
    {
      pull(controller) {
        pulls++;
        const item = items.shift();
        if (item) controller.enqueue(item);
        else controller.close();
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, pulls: () => pulls, cancelled: () => cancelled };
}
function output() {
  const writes: AnyMessage[] = [];
  return {
    writes,
    stream: new WritableStream<AnyMessage>({
      write(message) {
        writes.push(message);
      },
    }),
  };
}
async function collect(stream: ReadableStream<AnyMessage>) {
  const reader = stream.getReader();
  const messages: AnyMessage[] = [];
  for (;;) {
    const next = await reader.read();
    if (next.done) return messages;
    messages.push(next.value);
  }
}

describe("native-classified ACP stream adapter", () => {
  it("passes the native parsed value through without re-encoding it", async () => {
    const raw = { jsonrpc: "2.0", method: "session/update", params: { nested: [1, 2] } };
    const stream = createAcpInboundStream(
      output().stream,
      input([{ classification: "notification", raw }]).stream,
    );
    expect(await collect(stream.readable)).toEqual([raw]);
  });

  it("passes normalized native messages through without protocol filtering", async () => {
    const values = input([
      { classification: "response", raw: { jsonrpc: "2.0", id: "other", result: {} } },
      {
        classification: "response",
        raw: { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
      },
    ]);
    expect(await collect(createAcpInboundStream(output().stream, values.stream).readable)).toEqual([
      { jsonrpc: "2.0", id: "other", result: {} },
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
    ]);
  });

  it("pulls only when the SDK requests another message", async () => {
    const raw = input([notification(1), notification(2)]);
    const framed = createAcpInboundStream(output().stream, raw.stream);
    await Promise.resolve();
    expect(raw.pulls()).toBe(0);
    const reader = framed.readable.getReader();
    expect((await reader.read()).value).toEqual(notification(1).raw);
    await Promise.resolve();
    expect(raw.pulls()).toBe(1);
    expect((await reader.read()).value).toEqual(notification(2).raw);
    expect(raw.pulls()).toBe(2);
    await reader.cancel();
    expect(raw.cancelled()).toBe(true);
  });

  it("runs the source gate before requesting each native message", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reads = 0;
    const raw = input([notification(1), notification(2)]);
    const stream = createAcpInboundStream(output().stream, raw.stream, {
      beforeRead: async () => {
        if (++reads === 2) await gate;
      },
    });
    const reader = stream.readable.getReader();
    expect((await reader.read()).value).toEqual(notification(1).raw);
    let delivered = false;
    const next = reader.read().then((value) => {
      delivered = true;
      return value;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(delivered).toBe(false);
    expect(raw.pulls()).toBe(1);
    release();
    expect((await next).value).toEqual(notification(2).raw);
    await reader.cancel();
  });

  it("preserves ordered SDK writes and onBeforeWrite correlation", async () => {
    const out = output();
    const observed: AnyMessage[] = [];
    const stream = createAcpInboundStream(out.stream, input([]).stream, {
      onBeforeWrite: (message) => observed.push(message),
    });
    const writer = stream.writable.getWriter();
    const response = { jsonrpc: "2.0", id: 4, result: {} } as AnyMessage;
    await writer.write(response);
    writer.releaseLock();
    expect(observed).toEqual([response]);
    expect(out.writes).toEqual([response]);
  });
});

import type { AnyMessage, Stream } from "@agentclientprotocol/sdk/unstable";
import type { NativeProviderMessage } from "@/shared/native/providerTransportClient";

export interface AcpInboundStreamOptions {
  /** Runs before another native message is requested. */
  beforeRead?(): Promise<void>;
  /** Synchronous hook after queued writes, immediately before issuing the native message. */
  onBeforeWrite?(message: AnyMessage): void;
}

/**
 * Adapt native-classified ACP envelopes to the SDK stream. The native
 * transport owns ACP serialization, parsing, and frame limits; this adapter
 * keeps one-message demand backpressure and passes message objects directly.
 */
export function createAcpInboundStream(
  output: WritableStream<AnyMessage>,
  input: ReadableStream<NativeProviderMessage>,
  options: AcpInboundStreamOptions = {},
): Stream {
  const reader = input.getReader();
  let cancelled = false;
  let released = false;
  let writeTail = Promise.resolve();
  const writeMessage = (message: AnyMessage): Promise<void> => {
    // All SDK responses and framing errors share one ordered native write chain.
    const write = writeTail.then(async () => {
      const writer = output.getWriter();
      try {
        options.onBeforeWrite?.(message);
        await writer.write(message);
      } finally {
        writer.releaseLock();
      }
    });
    writeTail = write.catch(() => {});
    return write;
  };
  const release = () => {
    if (!released) {
      released = true;
      reader.releaseLock();
    }
  };
  const readable = new ReadableStream<AnyMessage>(
    {
      async pull(controller) {
        try {
          for (;;) {
            if (options.beforeRead) await options.beforeRead();
            if (cancelled) return;
            const next = await reader.read();
            if (cancelled) return;
            if (next.done) {
              release();
              controller.close();
              return;
            }
            const { classification, raw } = next.value;
            if (typeof raw !== "object" || raw === null) continue;
            controller.enqueue(raw as AnyMessage);
            return;
          }
        } catch (error) {
          if (cancelled) return;
          await reader.cancel(error).catch(() => {});
          release();
          controller.error(error);
        }
      },
      async cancel(reason) {
        cancelled = true;
        try {
          await reader.cancel(reason);
        } finally {
          release();
        }
      },
    },
    { highWaterMark: 0 },
  );
  return { readable, writable: new WritableStream<AnyMessage>({ write: writeMessage }) };
}

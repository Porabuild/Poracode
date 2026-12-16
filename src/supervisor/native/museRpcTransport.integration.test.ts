import { once } from "node:events";
import { describe, expect, it } from "vitest";
import { tryResolveHostdBinary } from "@/shared/native/hostdBinary";
import { MUSE_TRANSPORT } from "@/supervisor/agents/muse/msp/stdioTransport";
import {
  startProviderTransportSync,
  type NativeProviderMessage,
  type ProviderTransportProcess,
} from "@/shared/native/providerTransportClient";

const hostdAvailable = Boolean(tryResolveHostdBinary());

function museAgentScript(): string {
  return [
    "let pending = ''; const requestIds = []; let answered = false;",
    "process.stdin.setEncoding('utf8');",
    "const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');",
    "process.stdin.on('data', (chunk) => {",
    "pending += chunk;",
    "for (;;) {",
    "const newline = pending.indexOf('\\n'); if (newline < 0) return;",
    "const line = pending.slice(0, newline); pending = pending.slice(newline + 1);",
    "const message = JSON.parse(line);",
    "if (!message.method) continue;",
    "if (message.method === 'initialize') {",
    "send({ jsonrpc: '2.0', id: message.id, result: { serverInfo: { name: 'muse-fixture', version: '1.4.28' }, schema: { version: 1 }, sessionDurability: 'durable' } });",
    "continue;",
    "}",
    "if (message.method === 'initialized') {",
    "send({ jsonrpc: '2.0', method: 'fixture/ready', params: { initialized: true } });",
    "continue;",
    "}",
    "requestIds.push(message.id);",
    "if (requestIds.length === 3 && !answered) {",
    "answered = true;",
    "send({ jsonrpc: '2.0', id: 77, method: 'session/request_permission', params: { sessionId: 's1' } });",
    "send({ jsonrpc: '2.0', id: requestIds[1], result: { responseOrder: 'second' } });",
    "setTimeout(() => send({ jsonrpc: '2.0', id: requestIds[0], result: { responseOrder: 'first-late' } }), 50);",
    "setTimeout(() => send({ jsonrpc: '2.0', id: requestIds[2], result: { stale: true } }), 180);",
    "setTimeout(() => process.exit(0), 300);",
    "}",
    "}",
    "});",
  ].join("\n");
}

function writeMuseCommand(child: ProviderTransportProcess, command: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    child.requestMessages.write(command, (error) => (error ? reject(error) : resolve()));
  });
}

async function within<T>(
  label: string,
  promise: Promise<T>,
  child: ProviderTransportProcess,
  received: readonly NativeProviderMessage[],
  timeoutMs = 4_000,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const events = JSON.stringify(
            received.map(({ classification, raw }) => ({ classification, raw })),
          );
          reject(
            new Error(
              `Timed out waiting for ${label}; provider exit=${String(child.exitCode)}, signal=${String(child.signalCode)}, events=${events}`,
            ),
          );
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

describe("native Muse MSP transport end-to-end", () => {
  it.skipIf(!hostdAvailable)(
    "handshakes, correlates overlapping requests, answers server requests, and expires late replies",
    async () => {
      const { child, ready } = startProviderTransportSync(MUSE_TRANSPORT, {
        command: process.execPath,
        args: ["-e", museAgentScript()],
      });
      const closed = once(child, "close");
      const received: NativeProviderMessage[] = [];
      const pending = new Map<string, (message: NativeProviderMessage) => void>();
      const responses = new Map<string, Promise<NativeProviderMessage>>();
      const responseFor = (requestId: string): Promise<NativeProviderMessage> => {
        const response = responses.get(requestId);
        if (!response) throw new Error(`Missing response waiter for ${requestId}.`);
        return response;
      };
      let resolveServerRequest!: () => void;
      let rejectServerRequest!: (error: unknown) => void;
      const serverRequestAnswered = new Promise<void>((resolve, reject) => {
        resolveServerRequest = resolve;
        rejectServerRequest = reject;
      });

      for (const requestId of [
        "initialize",
        "request-first",
        "request-second",
        "request-timeout",
      ]) {
        responses.set(requestId, new Promise((resolve) => pending.set(requestId, resolve)));
      }

      child.messages.on("data", (message: NativeProviderMessage) => {
        received.push(message);
        const raw = message.raw as Record<string, unknown>;
        if (message.classification === "request") {
          if (raw.id !== 77 || raw.method !== "session/request_permission") {
            rejectServerRequest(new Error("Unexpected Muse server request."));
            return;
          }
          void writeMuseCommand(child, {
            msp: "respond",
            id: raw.id,
            result: { granted: true },
          }).then(resolveServerRequest, rejectServerRequest);
          return;
        }
        if (message.classification !== "response") return;
        const id = typeof raw.id === "string" ? raw.id : "";
        const resolve = pending.get(id);
        if (!resolve) return;
        pending.delete(id);
        resolve(message);
      });

      try {
        await within("native transport readiness", ready, child, received);
        await within(
          "initialize write acknowledgement",
          writeMuseCommand(child, {
            msp: "request",
            requestId: "initialize",
            method: "initialize",
            params: { clientInfo: { name: "Poracode fixture", version: "0.0.0" } },
            timeoutMs: 1_000,
          }),
          child,
          received,
        );
        const initialized = await within(
          "initialize response",
          responseFor("initialize"),
          child,
          received,
        );
        expect(initialized?.raw).toMatchObject({
          jsonrpc: "2.0",
          id: "initialize",
          result: { schema: { version: 1 } },
        });

        await within(
          "initialized notification acknowledgement",
          writeMuseCommand(child, { msp: "notification", method: "initialized" }),
          child,
          received,
        );
        await within(
          "first request acknowledgement",
          writeMuseCommand(child, {
            msp: "request",
            requestId: "request-first",
            method: "session/first",
            timeoutMs: 500,
          }),
          child,
          received,
        );
        await within(
          "second request acknowledgement",
          writeMuseCommand(child, {
            msp: "request",
            requestId: "request-second",
            method: "session/second",
            timeoutMs: 500,
          }),
          child,
          received,
        );
        await within(
          "timeout request acknowledgement",
          writeMuseCommand(child, {
            msp: "request",
            requestId: "request-timeout",
            method: "session/timeout",
            timeoutMs: 80,
          }),
          child,
          received,
        );
        await within(
          "server request response acknowledgement",
          serverRequestAnswered,
          child,
          received,
        );

        const [first, second, timedOut, [code, signal]] = await Promise.all([
          within("first request response", responseFor("request-first"), child, received),
          within("second request response", responseFor("request-second"), child, received),
          within("native timeout response", responseFor("request-timeout"), child, received),
          within("provider process close", closed, child, received),
        ]);
        expect(second?.raw).toMatchObject({
          id: "request-second",
          result: { responseOrder: "second" },
        });
        expect(first?.raw).toMatchObject({
          id: "request-first",
          result: { responseOrder: "first-late" },
        });
        expect(timedOut?.raw).toMatchObject({
          id: "request-timeout",
          error: { code: -32000, data: { kind: "ETIMEDOUT", method: "session/timeout" } },
        });
        expect(received.map(({ classification }) => classification)).toEqual([
          "response",
          "notification",
          "request",
          "response",
          "response",
          "response",
        ]);
        expect(received[1]?.raw).toMatchObject({
          method: "fixture/ready",
          params: { initialized: true },
        });
        expect(received[2]?.raw).toMatchObject({ id: 77, method: "session/request_permission" });
        expect(received.some(({ raw }) => (raw as Record<string, unknown>).stale === true)).toBe(
          false,
        );
        expect(pending.size).toBe(0);
        expect(code).toBe(0);
        expect(signal).toBeNull();
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          const exiting = once(child, "close");
          child.kill("SIGKILL");
          await Promise.race([exiting, new Promise<void>((resolve) => setTimeout(resolve, 2_000))]);
        }
      }
    },
  );
});

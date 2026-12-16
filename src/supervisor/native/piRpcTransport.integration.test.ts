import { once } from "node:events";
import { describe, expect, it } from "vitest";
import { tryResolveHostdBinary } from "@/shared/native/hostdBinary";
import { PI_TRANSPORT } from "@/supervisor/agents/pi/rpcClient";
import {
  startProviderTransportSync,
  type NativeProviderMessage,
  type ProviderTransportProcess,
} from "@/shared/native/providerTransportClient";
import { stopProviderTransport } from "@/shared/native/stopProviderTransport";

const hostdAvailable = Boolean(tryResolveHostdBinary());

function piFixtureScript(): string {
  return [
    "let pending = ''; let seen = 0; let replied = false;",
    "process.stdin.setEncoding('utf8');",
    "const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');",
    "process.stdin.on('data', (chunk) => {",
    "pending += chunk;",
    "for (;;) {",
    "const newline = pending.indexOf('\\n'); if (newline < 0) return;",
    "const line = pending.slice(0, newline); pending = pending.slice(newline + 1);",
    "const message = JSON.parse(line);",
    "if (message.type === 'extension_ui_response') {",
    "if (message.id !== 'dialog-fixture') process.exit(22);",
    "send({ ...message, fixture: 'echoed-ui-response' });",
    "continue;",
    "}",
    "if (message.type !== 'prompt') process.exit(20);",
    "if (![ 'pi-first', 'pi-second', 'pi-deadline' ].includes(message.id)) process.exit(21);",
    "seen += 1;",
    "if (seen !== 3 || replied) continue;",
    "replied = true;",
    "send({ type: 'agent_start', fixture: 'async-event', vendorFields: { preserved: true } });",
    "send({ type: 'response', success: true, data: { unsolicited: true, fixture: 'synthetic' } });",
    "send({ type: 'response', id: 'pi-second', success: true, data: { order: 2, fixture: 'synthetic' } });",
    "setTimeout(() => send({ type: 'response', id: 'pi-first', success: true, data: { order: 1, fixture: 'synthetic' } }), 35);",
    "setTimeout(() => send({ type: 'response', id: 'pi-deadline', success: true, data: { late: true } }), 400);",
    "setTimeout(() => process.exit(0), 500);",
    "}",
    "});",
  ].join("\n");
}

function writePiSend(child: ProviderTransportProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    child.requestMessages.write(
      {
        pi: "send",
        message: { type: "extension_ui_response", id: "dialog-fixture", value: "alpha" },
      },
      (error) => (error ? reject(error) : resolve()),
    );
  });
}

function writePiRequest(
  child: ProviderTransportProcess,
  requestId: string,
  timeoutMs: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    child.requestMessages.write(
      {
        pi: "request",
        requestId,
        message: { type: "prompt", id: "caller-id-must-be-overwritten", prompt: requestId },
        timeoutMs,
      },
      (error) => (error ? reject(error) : resolve()),
    );
  });
}

function bounded<T>(
  label: string,
  pending: Promise<T>,
  child: ProviderTransportProcess,
  timeoutMs = 3_000,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(
        new Error(
          `${label} timed out; helper pid=${String(child.pid)}, provider pid=${String(child.providerPid)}, ` +
            `exit=${String(child.exitCode)}, signal=${String(child.signalCode)}`,
        ),
      );
    }, timeoutMs);
  });
  return Promise.race([pending, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

describe("native Pi RPC transport end-to-end", () => {
  it.skipIf(!hostdAvailable)(
    "correlates concurrent requests, preserves async events, settles deadlines, and drops late replies",
    async () => {
      const { child, ready } = startProviderTransportSync(PI_TRANSPORT, {
        command: process.execPath,
        args: ["-e", piFixtureScript()],
        env: { PORACODE_PI_FIXTURE: "synthetic-only" },
      });
      const closed = once(child, "close");
      const received: NativeProviderMessage[] = [];
      const pending = new Map<string, (message: NativeProviderMessage) => void>();
      const responses = new Map<string, Promise<NativeProviderMessage>>();
      for (const requestId of ["pi-first", "pi-second", "pi-deadline"]) {
        responses.set(requestId, new Promise((resolve) => pending.set(requestId, resolve)));
      }
      child.messages.on("data", (message: NativeProviderMessage) => {
        received.push(message);
        if (
          message.classification !== "response" ||
          !message.raw ||
          typeof message.raw !== "object"
        )
          return;
        const id = (message.raw as Record<string, unknown>).id;
        if (typeof id !== "string") return;
        const resolve = pending.get(id);
        if (!resolve) return;
        pending.delete(id);
        resolve(message);
      });

      try {
        await bounded("Pi helper readiness", ready, child, 5_000);
        await bounded("Pi extension UI response send", writePiSend(child), child);
        const writeResults = await bounded(
          "Pi concurrent request writes",
          Promise.allSettled([
            writePiRequest(child, "pi-first", 1_000),
            writePiRequest(child, "pi-second", 1_000),
            writePiRequest(child, "pi-deadline", 200),
          ]),
          child,
        );
        expect(writeResults.map(({ status }) => status)).toEqual([
          "fulfilled",
          "fulfilled",
          "fulfilled",
        ]);

        const [first, second, timedOut] = await bounded(
          "Pi correlated responses",
          Promise.all([
            responses.get("pi-first")!,
            responses.get("pi-second")!,
            responses.get("pi-deadline")!,
          ]),
          child,
          2_000,
        );
        expect(first.raw).toEqual({
          type: "response",
          id: "pi-first",
          success: true,
          data: { order: 1, fixture: "synthetic" },
        });
        expect(second.raw).toEqual({
          type: "response",
          id: "pi-second",
          success: true,
          data: { order: 2, fixture: "synthetic" },
        });
        expect(timedOut.raw).toEqual({
          type: "response",
          id: "pi-deadline",
          command: "prompt",
          success: false,
          error: "Pi RPC request timed out.",
        });

        const event = received.find(({ classification }) => classification === "agent_start");
        expect(event?.raw).toEqual({
          type: "agent_start",
          fixture: "async-event",
          vendorFields: { preserved: true },
        });
        expect(received.find(({ classification }) => classification === "other")?.raw).toEqual({
          type: "extension_ui_response",
          id: "dialog-fixture",
          value: "alpha",
          fixture: "echoed-ui-response",
        });
        const responseFrames = received.filter(
          ({ classification }) => classification === "response",
        );
        expect(responseFrames.map(({ raw }) => (raw as Record<string, unknown>).id)).toEqual([
          undefined,
          "pi-second",
          "pi-first",
          "pi-deadline",
        ]);
        expect(responseFrames[0]?.raw).toEqual({
          type: "response",
          success: true,
          data: { unsolicited: true, fixture: "synthetic" },
        });
        expect(pending.size).toBe(0);

        const [code, signal] = await bounded("Pi fixture process exit", closed, child, 2_000);
        expect(code).toBe(0);
        expect(signal).toBeNull();
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          await bounded("Pi helper/provider reaping", stopProviderTransport(child), child, 7_000);
        }
      }
    },
  );
});

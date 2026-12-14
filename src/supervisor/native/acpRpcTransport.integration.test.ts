import { once } from "node:events";
import { describe, expect, it } from "vitest";
import { tryResolveHostdBinary } from "@/shared/native/hostdBinary";
import {
  ACP_TRANSPORT,
  startProviderTransportSync,
  type NativeProviderMessage,
  type ProviderTransportProcess,
} from "@/shared/native/providerTransportClient";

const hostdAvailable = Boolean(tryResolveHostdBinary());

function acpAgentScript(): string {
  return [
    "let pending = ''; let outbound = 0; let sent = false;",
    "process.stdin.setEncoding('utf8');",
    "const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');",
    "process.stdin.on('data', (chunk) => {",
    "pending += chunk;",
    "for (;;) {",
    "const newline = pending.indexOf('\\n'); if (newline < 0) return;",
    "const line = pending.slice(0, newline); pending = pending.slice(newline + 1);",
    "const message = JSON.parse(line);",
    "if (message.method) {",
    "outbound += 1;",
    "if (outbound === 2 && !sent) {",
    "sent = true;",
    "send({ jsonrpc: '2.0', id: 'request-1', method: 'session/request_permission', params: { sessionId: 's1' } });",
    "send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'notice' } } } });",
    "send({ jsonrpc: '2.0', id: 'request-2', result: { responseOrder: 2 } });",
    "send({ jsonrpc: '2.0', id: 'stale-request', result: { stale: true } });",
    "}",
    "continue;",
    "}",
    "if (message.id === 'request-1' && message.result?.granted === true) {",
    "send({ jsonrpc: '2.0', id: 'request-1', result: { responseOrder: 1 } });",
    "setTimeout(() => process.exit(0), 50);",
    "}",
    "}",
    "});",
  ].join("\n");
}

function writeAcpMessage(child: ProviderTransportProcess, message: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    child.requestMessages.write(message, (error) => (error ? reject(error) : resolve()));
  });
}

describe("native ACP JSON-RPC transport end-to-end", () => {
  it.skipIf(!hostdAvailable)(
    "preserves overlapping requests and drops stale replies without losing out-of-order siblings",
    async () => {
      const { child, ready } = startProviderTransportSync(ACP_TRANSPORT, {
        command: process.execPath,
        args: ["-e", acpAgentScript()],
      });
      const closed = once(child, "close");
      const received: NativeProviderMessage[] = [];
      const pending = new Map<string, (value: unknown) => void>();
      const replies = new Map<string, Promise<unknown>>();
      let resolveServerRequest!: () => void;
      let rejectServerRequest!: (error: unknown) => void;
      const serverRequestAnswered = new Promise<void>((resolve, reject) => {
        resolveServerRequest = resolve;
        rejectServerRequest = reject;
      });

      for (const id of ["request-1", "request-2"]) {
        replies.set(
          id,
          new Promise((resolve) => {
            pending.set(id, resolve);
          }),
        );
      }

      child.messages.on("data", (message: NativeProviderMessage) => {
        received.push(message);
        const raw = message.raw as Record<string, unknown>;
        if (message.classification === "request") {
          if (raw.id !== "request-1" || raw.method !== "session/request_permission") {
            rejectServerRequest(new Error("Unexpected ACP server request."));
            return;
          }
          void writeAcpMessage(child, {
            jsonrpc: "2.0",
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
        resolve(raw);
      });

      try {
        await ready;
        await Promise.all([
          writeAcpMessage(child, {
            jsonrpc: "2.0",
            id: "request-1",
            method: "session/new",
            params: { cwd: "/workspace/one" },
          }),
          writeAcpMessage(child, {
            jsonrpc: "2.0",
            id: "request-2",
            method: "session/prompt",
            params: { sessionId: "s1", prompt: [] },
          }),
        ]);
        await serverRequestAnswered;

        const [first, second, [code, signal]] = await Promise.all([
          replies.get("request-1"),
          replies.get("request-2"),
          closed,
        ]);
        expect(first).toEqual({ jsonrpc: "2.0", id: "request-1", result: { responseOrder: 1 } });
        expect(second).toEqual({ jsonrpc: "2.0", id: "request-2", result: { responseOrder: 2 } });
        expect(received.map(({ classification }) => classification)).toEqual([
          "request",
          "notification",
          "response",
          "response",
        ]);
        expect(received[0]?.raw).toMatchObject({
          id: "request-1",
          method: "session/request_permission",
        });
        expect(received[1]?.raw).toMatchObject({ method: "session/update" });
        expect(received.map(({ raw }) => (raw as Record<string, unknown>).id ?? null)).toEqual([
          "request-1",
          null,
          "request-2",
          "request-1",
        ]);
        expect(pending.size).toBe(0);
        expect(code).toBe(0);
        expect(signal).toBeNull();
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          const exiting = once(child, "close");
          child.kill("SIGKILL");
          await exiting;
        }
      }
    },
  );

  it.skipIf(!hostdAvailable)(
    "rejects a duplicate outstanding id, acknowledges the write, and keeps a later request healthy",
    async () => {
      const agentScript = [
        "let pending = ''; const outbound = [];",
        "process.stdin.setEncoding('utf8');",
        "const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');",
        "process.stdin.on('data', (chunk) => {",
        "pending += chunk;",
        "for (;;) {",
        "const newline = pending.indexOf('\\n'); if (newline < 0) return;",
        "const line = pending.slice(0, newline); pending = pending.slice(newline + 1);",
        "const message = JSON.parse(line);",
        "if (!message.method) continue;",
        "outbound.push(message.id);",
        "if (message.id === 'healthy') {",
        "send({ jsonrpc: '2.0', id: 'duplicate', result: { stale: true } });",
        "send({ jsonrpc: '2.0', method: 'fixture/seen', params: { ids: outbound } });",
        "send({ jsonrpc: '2.0', id: 'healthy', result: { ok: true } });",
        "setTimeout(() => process.exit(0), 50);",
        "}",
        "}",
        "});",
      ].join("\n");
      const { child, ready } = startProviderTransportSync(ACP_TRANSPORT, {
        command: process.execPath,
        args: ["-e", agentScript],
      });
      const closed = once(child, "close");
      const received: NativeProviderMessage[] = [];
      child.messages.on("data", (message: NativeProviderMessage) => received.push(message));

      try {
        await ready;
        await writeAcpMessage(child, {
          jsonrpc: "2.0",
          id: "duplicate",
          method: "session/new",
          params: { cwd: "/workspace/duplicate" },
        });
        await writeAcpMessage(child, {
          jsonrpc: "2.0",
          id: "duplicate",
          method: "session/prompt",
          params: { sessionId: "s1", prompt: [] },
        });
        await writeAcpMessage(child, {
          jsonrpc: "2.0",
          id: "healthy",
          method: "session/new",
          params: { cwd: "/workspace/healthy" },
        });

        const [code, signal] = await closed;
        expect(received.map(({ raw }) => raw)).toEqual([
          {
            jsonrpc: "2.0",
            id: "duplicate",
            error: {
              code: -32600,
              message: "duplicate outstanding ACP request id",
            },
          },
          { jsonrpc: "2.0", method: "fixture/seen", params: { ids: ["duplicate", "healthy"] } },
          { jsonrpc: "2.0", id: "healthy", result: { ok: true } },
        ]);
        expect(received.map(({ classification }) => classification)).toEqual([
          "response",
          "notification",
          "response",
        ]);
        expect(code).toBe(0);
        expect(signal).toBeNull();
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          const exiting = once(child, "close");
          child.kill("SIGKILL");
          await exiting;
        }
      }
    },
  );
});

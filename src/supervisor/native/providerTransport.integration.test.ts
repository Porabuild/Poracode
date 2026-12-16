import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { tryResolveHostdBinary } from "@/shared/native/hostdBinary";
import {
  ACP_TRANSPORT,
  startProviderTransportSync,
  type NativeProviderMessage,
  type NativeTransportCapability,
  writeCodexRpcCall,
} from "@/shared/native/providerTransportClient";
import { CODEX_TRANSPORT } from "@/supervisor/agents/codex/stdioTransport";
import { MUSE_TRANSPORT } from "@/supervisor/agents/muse/msp/stdioTransport";
import { PI_TRANSPORT } from "@/supervisor/agents/pi/rpcClient";

const hostdAvailable = Boolean(tryResolveHostdBinary());

interface ProviderCase {
  readonly provider: string;
  readonly capability: NativeTransportCapability;
  readonly invalidLine: string;
  readonly finalMessage: NativeProviderMessage;
}

const providerCases: readonly ProviderCase[] = [
  {
    provider: "acp",
    capability: ACP_TRANSPORT,
    invalidLine: "{broken}",
    finalMessage: {
      classification: "notification",
      raw: {
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "s1", parseErrorCode: -32700 },
      },
    },
  },
  {
    provider: "codex",
    capability: CODEX_TRANSPORT,
    invalidLine: '{"id":1}',
    finalMessage: {
      classification: "notification",
      raw: { method: "thread/started", params: { thread: { id: "t1" } } },
    },
  },
  {
    provider: "pi",
    capability: PI_TRANSPORT,
    invalidLine: '{"type":"message_update"}',
    finalMessage: {
      classification: "agent_end",
      raw: { type: "agent_end", messages: [] },
    },
  },
  {
    provider: "muse",
    capability: MUSE_TRANSPORT,
    invalidLine: '{"jsonrpc":"2.0","method":17}',
    finalMessage: {
      classification: "notification",
      raw: { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1" } },
    },
  },
];

async function collectMessages(readable: Readable): Promise<NativeProviderMessage[]> {
  const values: NativeProviderMessage[] = [];
  for await (const value of readable) values.push(value as NativeProviderMessage);
  return values;
}

async function collectText(readable: Readable): Promise<string> {
  let value = "";
  for await (const chunk of readable) value += String(chunk);
  return value;
}

function linesScript(lines: readonly string[]): string {
  return `const lines=${JSON.stringify(lines)};process.stdout.write(lines.join('\\n')+'\\n',()=>process.exit(0));`;
}

function acpParseErrorScript(finalMessage: NativeProviderMessage): string {
  const finalLine = JSON.stringify(finalMessage.raw);
  return [
    "let pending = '';",
    "process.stdin.setEncoding('utf8');",
    "process.stdout.write('{broken}\\n');",
    "process.stdin.on('data', (chunk) => {",
    "pending += chunk;",
    "for (;;) {",
    "const newline = pending.indexOf('\\n'); if (newline < 0) return;",
    "const line = pending.slice(0, newline); pending = pending.slice(newline + 1);",
    "const response = JSON.parse(line);",
    "if (response.jsonrpc !== '2.0' || response.id !== null || response.error?.code !== -32700) process.exit(2);",
    `process.stdout.write(${JSON.stringify(finalLine)} + '\\n', () => process.exit(0));`,
    "return;",
    "}",
    "});",
  ].join("\n");
}

describe("native provider transport end-to-end", () => {
  it.skipIf(!hostdAvailable)("retires descendants when a provider leader exits", async () => {
    const directory = await mkdtemp(join(tmpdir(), "poracode-provider-custody-"));
    const pidPath = join(directory, "descendant.pid");
    try {
      const script = [
        "const fs = require('node:fs');",
        "const { spawn } = require('node:child_process');",
        "let spawned = false;",
        "process.stdin.once('data', () => {",
        "if (spawned) return; spawned = true;",
        "const descendant = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
        `fs.writeFileSync(${JSON.stringify(pidPath)}, String(descendant.pid));`,
        "process.exit(0);",
        "});",
      ].join("\n");
      const { child, ready } = startProviderTransportSync(PI_TRANSPORT, {
        command: process.execPath,
        args: ["-e", script],
      });
      const closed = once(child, "close");
      await ready;
      await new Promise<void>((resolve, reject) => {
        child.requestMessages.write({ type: "agent_end" }, (error) =>
          error ? reject(error) : resolve(),
        );
      });
      await closed;

      const descendantPid = Number(await readFile(pidPath, "utf8"));
      expect(Number.isSafeInteger(descendantPid)).toBe(true);
      const isAlive = () => {
        try {
          process.kill(descendantPid, 0);
          return true;
        } catch (error) {
          return (error as NodeJS.ErrnoException).code === "EPERM";
        }
      };
      const deadline = Date.now() + 5_000;
      while (isAlive() && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(isAlive()).toBe(false);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.skipIf(!hostdAvailable).each(providerCases)(
    "$provider classifies invalid output and delivers the last frame before exit",
    async ({ provider, capability, invalidLine, finalMessage }) => {
      const { child, ready } = startProviderTransportSync(capability, {
        command: process.execPath,
        args: [
          "-e",
          provider === "acp"
            ? acpParseErrorScript(finalMessage)
            : linesScript([invalidLine, JSON.stringify(finalMessage.raw)]),
        ],
      });
      const messages = collectMessages(child.messages);
      const diagnostics = collectText(child.stderr);
      const exited = once(child, "exit");
      await ready;

      const [actualMessages, stderr, [code, signal]] = await Promise.all([
        messages,
        diagnostics,
        exited,
      ]);
      expect(actualMessages).toEqual([finalMessage]);
      expect(stderr === "").toBe(provider === "acp");
      expect(stderr.includes("Invalid")).toBe(provider !== "acp");
      expect(actualMessages.at(-1)).toEqual(finalMessage);
      expect(code).toBe(0);
      expect(signal).toBeNull();
    },
  );

  it.skipIf(!hostdAvailable)(
    "round-trips one Codex structured request with a native acknowledgement and classified response",
    async () => {
      const commandReader = [
        "let pending = ''; let commandCount = 0; let exitTimer;",
        "process.stdin.setEncoding('utf8');",
        "process.stdin.on('data', (chunk) => {",
        "pending += chunk;",
        "for (;;) {",
        "const newline = pending.indexOf('\\n'); if (newline < 0) return;",
        "const line = pending.slice(0, newline); pending = pending.slice(newline + 1);",
        "const request = JSON.parse(line); commandCount += 1;",
        "const response = { jsonrpc: '2.0', id: request.id, result: { received: request, count: commandCount } };",
        "process.stdout.write(JSON.stringify(response) + '\\n');",
        "if (!exitTimer) exitTimer = setTimeout(() => process.exit(0), 75);",
        "}",
        "});",
      ].join("\n");
      const request = {
        jsonrpc: "2.0",
        id: "structured-request-1",
        method: "thread/start",
        params: { thread: { cwd: "/workspace/project" } },
      };
      const { child, ready } = startProviderTransportSync(CODEX_TRANSPORT, {
        command: process.execPath,
        args: ["-e", commandReader],
      });
      const exited = once(child, "exit");
      await ready;
      // A native admission failure must leave the same writable usable.
      const refused = once(child, "rpcFailure");
      await writeCodexRpcCall(child, "refused-channel", { ...request, id: "refused-id" }, 0);
      const [refusedId, reason] = await refused;
      expect(refusedId).toBe("refused-id");
      expect(reason.message).toContain("timeout");
      expect(child.requestMessages.destroyed).toBe(false);
      const response = new Promise<unknown>((resolve, reject) => {
        function onResult(callId: unknown, raw: unknown): void {
          if (callId !== request.id) return;
          child.off("rpcResult", onResult);
          child.off("rpcFailure", onFailure);
          resolve(raw);
        }
        function onFailure(callId: unknown, error: unknown): void {
          if (callId !== request.id) return;
          child.off("rpcResult", onResult);
          child.off("rpcFailure", onFailure);
          reject(error);
        }
        child.on("rpcResult", onResult);
        child.on("rpcFailure", onFailure);
      });
      await writeCodexRpcCall(child, "integration-channel", request, 5_000);

      const [actualResponse, [code, signal]] = await Promise.all([response, exited]);
      expect(actualResponse).toEqual({
        jsonrpc: "2.0",
        id: request.id,
        result: { received: request, count: 1 },
      });
      expect(code).toBe(0);
      expect(signal).toBeNull();
    },
  );

  it.skipIf(!hostdAvailable)(
    "correlates concurrent Codex requests when app-server responses arrive out of order",
    async () => {
      const commandReader = [
        "let pending = ''; const requests = []; let exitTimer;",
        "process.stdin.setEncoding('utf8');",
        "process.stdin.on('data', (chunk) => {",
        "pending += chunk;",
        "for (;;) {",
        "const newline = pending.indexOf('\\n'); if (newline < 0) return;",
        "const line = pending.slice(0, newline); pending = pending.slice(newline + 1);",
        "requests.push(JSON.parse(line));",
        "if (requests.length !== 2) continue;",
        "for (const request of requests.reverse()) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { method: request.method } }) + '\\n');",
        "if (!exitTimer) exitTimer = setTimeout(() => process.exit(0), 75);",
        "}",
        "});",
      ].join("\n");
      const { child, ready } = startProviderTransportSync(CODEX_TRANSPORT, {
        command: process.execPath,
        args: ["-e", commandReader],
      });
      const exited = once(child, "exit");
      const resultFor = (callId: string) =>
        new Promise<unknown>((resolve, reject) => {
          const onResult = (resultId: unknown, raw: unknown) => {
            if (resultId !== callId) return;
            child.off("rpcResult", onResult);
            child.off("rpcFailure", onFailure);
            resolve(raw);
          };
          const onFailure = (failedId: unknown, error: unknown) => {
            if (failedId !== callId) return;
            child.off("rpcResult", onResult);
            child.off("rpcFailure", onFailure);
            reject(error);
          };
          child.on("rpcResult", onResult);
          child.on("rpcFailure", onFailure);
        });

      await ready;
      const firstRequest = {
        jsonrpc: "2.0",
        id: "poracode-0",
        method: "thread/read",
        params: { id: "t1" },
      };
      const secondRequest = {
        jsonrpc: "2.0",
        id: "poracode-1",
        method: "model/list",
        params: {},
      };
      const firstResult = resultFor(firstRequest.id);
      const secondResult = resultFor(secondRequest.id);
      await Promise.all([
        writeCodexRpcCall(child, "channel-a", firstRequest, 5_000),
        writeCodexRpcCall(child, "channel-b", secondRequest, 5_000),
      ]);

      const [first, second, [code, signal]] = await Promise.all([
        firstResult,
        secondResult,
        exited,
      ]);
      expect(first).toEqual({
        jsonrpc: "2.0",
        id: firstRequest.id,
        result: { method: firstRequest.method },
      });
      expect(second).toEqual({
        jsonrpc: "2.0",
        id: secondRequest.id,
        result: { method: secondRequest.method },
      });
      expect(code).toBe(0);
      expect(signal).toBeNull();
    },
  );

  it.skipIf(!hostdAvailable)(
    "times out a Codex request and discards its late response without leaking it as a notification",
    async () => {
      const commandReader = [
        "let pending = '';",
        "process.stdin.setEncoding('utf8');",
        "process.stdin.on('data', (chunk) => {",
        "pending += chunk;",
        "const newline = pending.indexOf('\\n'); if (newline < 0) return;",
        "const request = JSON.parse(pending.slice(0, newline));",
        "setTimeout(() => { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { late: true } }) + '\\n'); setTimeout(() => process.exit(0), 50); }, 100);",
        "});",
      ].join("\n");
      const { child, ready } = startProviderTransportSync(CODEX_TRANSPORT, {
        command: process.execPath,
        args: ["-e", commandReader],
      });
      const messages = collectMessages(child.messages);
      const exited = once(child, "exit");
      await ready;
      const failed = new Promise<Error>((resolve) => {
        const onFailure = (callId: unknown, error: unknown) => {
          if (callId !== "poracode-0") return;
          child.off("rpcFailure", onFailure);
          resolve(error instanceof Error ? error : new Error(String(error)));
        };
        child.on("rpcFailure", onFailure);
      });
      await writeCodexRpcCall(
        child,
        "channel-timeout",
        { jsonrpc: "2.0", id: "poracode-0", method: "thread/read", params: {} },
        25,
      );
      const failure = await failed;
      const [actualMessages, [code, signal]] = await Promise.all([messages, exited]);

      expect(failure.message).toContain(
        "Timed out waiting for Codex app-server response to thread/read.",
      );
      expect(actualMessages).toEqual([]);
      expect(code).toBe(0);
      expect(signal).toBeNull();
    },
  );

  it.skipIf(!hostdAvailable)(
    "rejects invalid Codex structured input in the native transport before provider delivery",
    async () => {
      const commandReader = [
        "let pending = '';",
        "process.stdin.setEncoding('utf8');",
        "process.stdin.on('data', (chunk) => {",
        "pending += chunk;",
        "for (;;) {",
        "const newline = pending.indexOf('\\n'); if (newline < 0) return;",
        "const line = pending.slice(0, newline); pending = pending.slice(newline + 1);",
        "const request = JSON.parse(line);",
        "process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: {} }) + '\\n');",
        "}",
        "});",
      ].join("\n");
      const { child, ready } = startProviderTransportSync(CODEX_TRANSPORT, {
        command: process.execPath,
        args: ["-e", commandReader],
      });
      // Failure intentionally destroys the stream without EOF. Observe messages
      // until close instead of treating that cancellation as a read failure.
      const providerMessages: NativeProviderMessage[] = [];
      child.messages.on("data", (message: NativeProviderMessage) => providerMessages.push(message));
      const reportedError = new Promise<Error>((resolve) => child.once("error", resolve));
      const closed = new Promise<void>((resolve) => child.once("close", resolve));
      await ready;
      const rejectedWrite = new Promise<Error | undefined>((resolve) => {
        child.requestMessages.write({ jsonrpc: "2.0", id: "invalid-request" }, (error) =>
          resolve(error ?? undefined),
        );
      });

      const [writeError, childError] = await Promise.all([rejectedWrite, reportedError]);
      await closed;
      expect(writeError).toBeInstanceOf(Error);
      expect(writeError?.message).toContain("Invalid JSON-RPC response");
      expect(childError.message).toContain("Invalid JSON-RPC response");
      expect(providerMessages).toEqual([]);
      expect(child.exitCode).not.toBe(0);
    },
  );

  it.skipIf(!hostdAvailable).each(providerCases)(
    "$provider shutdown terminates the provider through hostd",
    async ({ capability }) => {
      const { child, ready } = startProviderTransportSync(capability, {
        command: process.execPath,
        args: ["-e", "setInterval(() => {}, 1000)"],
      });
      const closed = once(child, "close");
      await ready;
      child.kill("SIGTERM");
      await closed;

      expect(child.killed).toBe(true);
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    },
  );
});

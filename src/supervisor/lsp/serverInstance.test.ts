import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectLocation } from "@/shared/contracts";
import type { LspSessionStatus } from "@/shared/lsp";

const captureSupervisorException = vi.hoisted(() =>
  vi.fn<(error: unknown, tags?: Record<string, string>) => void>(),
);

vi.mock("../diagnostics/sentry", () => ({ captureSupervisorException }));

import { ServerInstance } from "./serverInstance";

const fakeServerSource = `
let input = Buffer.alloc(0);
let openedText = "";

function send(id, result) {
  const body = JSON.stringify({ jsonrpc: "2.0", id, result });
  const frame = Buffer.from(
    "Content-Length: " + Buffer.byteLength(body, "utf8") + "\\r\\n\\r\\n" + body,
    "utf8",
  );
  const splitAt = frame.indexOf(Buffer.from("😀")) + 2;
  if (splitAt >= 2) {
    process.stdout.write(frame.subarray(0, splitAt));
    setImmediate(() => process.stdout.write(frame.subarray(splitAt)));
  } else {
    process.stdout.write(frame);
  }
}

function handle(message) {
  if (message.method === "initialize") {
    send(message.id, { capabilities: { completionProvider: { triggerCharacters: ["."] } } });
    return;
  }
  if (message.method === "textDocument/completion") {
    send(message.id, { items: [{ label: "from-fake-😀-server", kind: 6 }] });
    return;
  }
  if (message.method === "textDocument/didOpen") {
    openedText = message.params.textDocument.text;
    return;
  }
  if (message.method === "test/echoDocument") {
    send(message.id, { text: openedText });
    return;
  }
  if (message.method === "shutdown") {
    send(message.id, null);
    return;
  }
  if (message.method === "exit") {
    process.exit(0);
  }
}

function drain() {
  while (input.length > 0) {
    const headerEnd = input.indexOf("\\r\\n\\r\\n");
    if (headerEnd < 0) return;

    const header = input.subarray(0, headerEnd).toString("utf8");
    const match = /Content-Length:\\s*(\\d+)/i.exec(header);
    if (!match) process.exit(1);

    const length = Number(match[1]);
    const bodyStart = headerEnd + 4;
    const bodyEnd = bodyStart + length;
    if (input.length < bodyEnd) return;

    const body = input.subarray(bodyStart, bodyEnd).toString("utf8");
    input = input.subarray(bodyEnd);
    handle(JSON.parse(body));
  }
}

process.stdin.on("data", (chunk) => {
  input = Buffer.concat([input, chunk]);
  drain();
});
`;

describe("ServerInstance", () => {
  const instances: ServerInstance[] = [];

  afterEach(() => {
    for (const instance of instances.splice(0)) {
      instance.dispose();
    }
  });

  it("starts a language server and returns JSON-RPC request results", async () => {
    const projectDir = await mkdtemp(join(tmpdir(), "poracode-lsp-project-"));
    const serverPath = join(projectDir, "fake-lsp-server.mjs");
    await writeFile(serverPath, fakeServerSource, "utf8");

    const location: ProjectLocation =
      process.platform === "win32"
        ? { kind: "windows", path: projectDir }
        : { kind: "posix", path: projectDir };
    const statuses: LspSessionStatus[] = [];
    const instance = new ServerInstance(
      "test:lsp",
      {
        languageId: "fake",
        commands: [
          { command: join(projectDir, "missing-language-server"), args: [] },
          { command: process.execPath, args: [serverPath] },
        ],
        fileExtensions: [".fake"],
      },
      location,
      () => {},
      (status) => statuses.push(status),
    );
    instances.push(instance);

    expect(instance.isReady()).toBe(false);
    await instance.start();
    expect(instance.isReady()).toBe(true);
    const result = await instance.sendMessage({
      jsonrpc: "2.0",
      id: "completion-1",
      method: "textDocument/completion",
      params: {},
    });

    expect(statuses).toContain("ready");
    expect(result).toEqual({ items: [{ label: "from-fake-😀-server", kind: 6 }] });

    const openedText = `${"a".repeat(1024 * 1024 - 1)}😀z`;
    await instance.sendMessage({
      jsonrpc: "2.0",
      method: "textDocument/didOpen",
      params: { textDocument: { text: openedText } },
    });
    await expect(
      instance.sendMessage({ jsonrpc: "2.0", id: "echo", method: "test/echoDocument" }),
    ).resolves.toEqual({ text: openedText });
    instance.dispose();
    expect(instance.isReady()).toBe(false);
  });

  it("treats a send rejection from a concurrently closed connection as expected", async () => {
    const instance = new ServerInstance(
      "test:lsp-race",
      { languageId: "fake", commands: [], fileExtensions: [".fake"] },
      { kind: "posix", path: "/repo" },
      () => {},
      () => {},
    );
    const connection = {
      sendNotification: vi.fn<() => Promise<never>>(async () => {
        (instance as unknown as { connection: unknown }).connection = null;
        throw new Error("Connection is closed.");
      }),
    };
    (instance as unknown as { connection: unknown }).connection = connection;

    await expect(
      instance.sendMessage({ jsonrpc: "2.0", method: "textDocument/didOpen", params: {} }),
    ).resolves.toBeUndefined();
  });

  it("rejects initialization with a fixed error without self-capturing", () => {
    const statuses: Array<{ status: LspSessionStatus; error?: string }> = [];
    const instance = new ServerInstance(
      "test:lsp-init-failure",
      { languageId: "fake", commands: [], fileExtensions: [".fake"] },
      { kind: "posix", path: "/repo" },
      () => {},
      (status, error) => statuses.push({ status, ...(error ? { error } : {}) }),
    );
    const internal = instance as unknown as {
      handleInitializationFailure(error: unknown): never;
    };

    expect(() =>
      internal.handleInitializationFailure(
        new Error("provider failed at /private/repo with token=secret"),
      ),
    ).toThrow("Language server failed to initialize.");
    expect(statuses).toEqual([
      {
        status: "error",
        error: "provider failed at /private/repo with token=secret",
      },
    ]);
    expect(captureSupervisorException).not.toHaveBeenCalled();
  });
});

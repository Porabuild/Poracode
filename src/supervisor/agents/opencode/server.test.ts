import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  startTransport:
    vi.fn<typeof import("@/shared/native/providerTransportClient").startAcpTerminalTransport>(),
  stopTransport:
    vi.fn<typeof import("@/shared/native/stopProviderTransport").stopProviderTransport>(),
}));

vi.mock("@/shared/native/providerTransportClient", () => ({
  startAcpTerminalTransport: mocks.startTransport,
}));
vi.mock("@/shared/native/stopProviderTransport", () => ({
  stopProviderTransport: mocks.stopTransport,
}));

import type { ProviderTransportProcess } from "@/shared/native/providerTransportClient";
import {
  disposeSpawnedOpenCodeServerHandles,
  OpenCodeReadinessTimeoutError,
  spawnOpenCodeServer,
  type OpenCodeServerHandle,
} from "./server";

interface FakeChild extends EventEmitter {
  pid: number;
  readonly messages: PassThrough;
  readonly requestMessages: PassThrough;
  readonly stderr: PassThrough;
  readonly stdin: Writable;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  killed: boolean;
  killCalls: NodeJS.Signals[];
  autoExitOnTerm: boolean;
  kill(signal?: NodeJS.Signals | number): boolean;
  ref(): this;
  unref(): this;
  close(code: number | null, signal?: NodeJS.Signals | null): void;
}

function fakeChild(pid = 4242): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = pid;
  Object.defineProperties(child, {
    messages: { value: new PassThrough({ objectMode: true }) },
    requestMessages: { value: new PassThrough({ objectMode: true }) },
    stderr: { value: new PassThrough() },
    stdin: { value: new Writable({ write: (_chunk, _encoding, callback) => callback() }) },
  });
  child.exitCode = null;
  child.signalCode = null;
  child.killed = false;
  child.killCalls = [];
  child.autoExitOnTerm = false;
  child.kill = (signal = "SIGTERM") => {
    child.killed = true;
    if (typeof signal === "string") child.killCalls.push(signal);
    if (signal === "SIGTERM" && child.autoExitOnTerm) child.close(0);
    return true;
  };
  child.ref = () => child;
  child.unref = () => child;
  child.close = (code, signal = null) => {
    child.exitCode = code;
    child.signalCode = signal;
    child.messages.end();
    child.emit("exit", code, signal);
    child.emit("close", code, signal);
  };
  return child;
}

function emitLine(child: FakeChild, stream: "stdout" | "stderr", line: string): void {
  emitChunk(child, stream, `${line}\n`);
}

function emitChunk(child: FakeChild, stream: "stdout" | "stderr", text: string): void {
  child.messages.write({
    kind: "terminalOutput",
    stream,
    data: Buffer.from(text).toString("base64"),
  });
}

function exitChild(child: FakeChild): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.close(0);
}

describe("spawnOpenCodeServer", () => {
  let child: FakeChild;
  let children: FakeChild[];
  let handles: OpenCodeServerHandle[];

  beforeEach(() => {
    children = [];
    mocks.startTransport.mockReset().mockImplementation(() => {
      const started = fakeChild(4242 + children.length);
      children.push(started);
      return { child: started, ready: Promise.resolve() };
    });
    mocks.stopTransport
      .mockReset()
      .mockImplementation(async (transportChild: ProviderTransportProcess) => {
        const fake = transportChild as FakeChild;
        if (fake.exitCode !== null || fake.signalCode !== null) return;
        fake.kill("SIGTERM");
        if (fake.autoExitOnTerm) return;
        fake.kill("SIGKILL");
        fake.close(null, "SIGKILL");
      });
    handles = [];
  });

  afterEach(async () => {
    vi.useRealTimers();
    for (const started of children) exitChild(started);
    for (const handle of handles) await handle.dispose();
    disposeSpawnedOpenCodeServerHandles();
    vi.restoreAllMocks();
  });

  function spawn(
    commandSpec: {
      command: string;
      args: string[];
      cwd?: string;
      env?: Record<string, string>;
    } = { command: "opencode", args: ["serve"] },
  ): OpenCodeServerHandle {
    const handle = spawnOpenCodeServer(commandSpec);
    child = children.at(-1)!;
    handles.push(handle);
    return handle;
  }

  it("launches the server through native transport with its arguments and environment", () => {
    const commandSpec = {
      command: "opencode",
      args: ["serve", "--port", "0"],
      cwd: "/workspace",
      env: { OPENCODE_CONFIG_DIR: "/tmp/opencode" },
    };
    spawn(commandSpec);

    expect(mocks.startTransport).toHaveBeenCalledWith(
      expect.objectContaining({
        command: "opencode",
        args: ["serve", "--port", "0"],
        cwd: "/workspace",
        env: expect.objectContaining({ OPENCODE_CONFIG_DIR: "/tmp/opencode" }),
      }),
    );
  });

  it("resolves both the URL and the server-generated password from stdout", async () => {
    const handle = spawn();
    emitLine(child, "stdout", "server listening on http://127.0.0.1:50208");
    emitLine(child, "stdout", "server password KSjBZJSs9rF9bK8MaWaxxj5kSYAZmOatbIuRs2obo7o");

    await expect(handle.baseUrl).resolves.toBe("http://127.0.0.1:50208");
    await expect(handle.password).resolves.toBe("KSjBZJSs9rF9bK8MaWaxxj5kSYAZmOatbIuRs2obo7o");
  });

  it("does not resolve until both markers arrive, in either order", async () => {
    const passwordFirst = spawn();
    emitLine(child, "stdout", "server password second-first");
    await expect(Promise.race([passwordFirst.baseUrl, Promise.resolve("pending")])).resolves.toBe(
      "pending",
    );

    emitLine(child, "stdout", "server listening on http://127.0.0.1:50209");
    await expect(passwordFirst.baseUrl).resolves.toBe("http://127.0.0.1:50209");
    await expect(passwordFirst.password).resolves.toBe("second-first");

    const urlFirst = spawn();
    emitLine(child, "stdout", "server listening on http://127.0.0.1:50210");
    emitLine(child, "stdout", "server password url-first");
    await expect(urlFirst.baseUrl).resolves.toBe("http://127.0.0.1:50210");
    await expect(urlFirst.password).resolves.toBe("url-first");
  });

  it("ignores partial lines until a newline arrives", async () => {
    const handle = spawn();
    emitChunk(child, "stdout", "server listening on http://127.0.0.1:50");
    await expect(Promise.race([handle.baseUrl, Promise.resolve("pending")])).resolves.toBe(
      "pending",
    );

    emitChunk(child, "stdout", "211\r\n");
    emitLine(child, "stdout", "server password split-across-chunks");
    await expect(handle.baseUrl).resolves.toBe("http://127.0.0.1:50211");
    await expect(handle.password).resolves.toBe("split-across-chunks");
  });

  it("rejects with the readiness error once the budget expires", async () => {
    vi.useFakeTimers();
    const handle = spawn();
    const failure = handle.baseUrl.then(
      () => undefined,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(15_000);

    await expect(failure).resolves.toBeInstanceOf(OpenCodeReadinessTimeoutError);
    await expect(handle.password).rejects.toBeInstanceOf(OpenCodeReadinessTimeoutError);
  });

  it("classifies an early exit using the captured output", async () => {
    const handle = spawn();
    emitLine(child, "stderr", "dyld: Library not loaded: /usr/lib/libz.1.dylib");
    child.close(1);

    await expect(handle.baseUrl).rejects.toThrow(/exited before ready/);
    await expect(handle.baseUrl).rejects.toThrow(/Library not loaded/);
  });

  it("classifies a spawn error as a missing binary", async () => {
    const handle = spawn();
    child.emit("error", new Error("spawn opencode ENOENT"));

    await expect(handle.baseUrl).rejects.toThrow(/not installed or not on PATH/);
  });

  it("bounds the stderr diagnostic buffer", () => {
    const handle = spawn();
    emitChunk(child, "stderr", "x".repeat(70_000));

    expect(handle.formatOutput().length).toBeLessThan(70_000);
    expect(handle.formatOutput()).toContain("--- opencode stderr ---");
  });

  it("keeps split readiness credentials out of bounded diagnostics", async () => {
    const handle = spawn();
    emitChunk(child, "stdout", "server password private-");
    expect(handle.formatOutput()).not.toContain("private-");
    emitChunk(child, "stdout", "credential\n");
    emitLine(child, "stdout", "server listening on http://127.0.0.1:50212");
    await expect(handle.password).resolves.toBe("private-credential");
    emitLine(child, "stderr", "failed with private-credential");
    emitLine(child, "stdout", "x".repeat(70_000));
    expect(handle.formatOutput()).not.toContain("private-credential");
    expect(handle.formatOutput().length).toBeLessThan(65_000);
  });

  it("does not expose a password when the server exits before its URL", async () => {
    const handle = spawn();
    emitLine(child, "stdout", "server password early-exit-secret");
    emitLine(child, "stderr", "startup failed");
    child.close(1);
    await expect(handle.baseUrl).rejects.toThrow("startup failed");
    await expect(handle.password).rejects.not.toThrow("early-exit-secret");
  });

  it("delegates process-tree stop and joins idempotently", async () => {
    const handle = spawn();
    emitLine(child, "stdout", "server listening on http://127.0.0.1:50212");
    emitLine(child, "stdout", "server password dispose-me");
    await handle.baseUrl;

    await handle.dispose();
    await handle.dispose();

    expect(mocks.stopTransport).toHaveBeenCalledExactlyOnceWith(child);
    expect(child.killCalls).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("stops at SIGTERM when the child exits inside the grace window", async () => {
    const handle = spawn();
    child.autoExitOnTerm = true;
    const disposed = handle.dispose();
    await disposed;

    expect(child.killCalls).toEqual(["SIGTERM"]);
  });
});

describe("disposeSpawnedOpenCodeServerHandles", () => {
  it("requests native stop for every tracked child exactly once", async () => {
    mocks.startTransport.mockReset();
    const firstChild = fakeChild(4242);
    const secondChild = fakeChild(5151);
    mocks.startTransport
      .mockReturnValueOnce({ child: firstChild, ready: Promise.resolve() })
      .mockReturnValueOnce({ child: secondChild, ready: Promise.resolve() });
    const first = spawnOpenCodeServer({ command: "opencode", args: ["serve"] });
    const second = spawnOpenCodeServer({ command: "opencode", args: ["serve"] });

    disposeSpawnedOpenCodeServerHandles();
    disposeSpawnedOpenCodeServerHandles();

    expect(mocks.stopTransport).toHaveBeenCalledTimes(2);
    expect(mocks.stopTransport).toHaveBeenCalledWith(firstChild);
    expect(mocks.stopTransport).toHaveBeenCalledWith(secondChild);

    await first.dispose();
    await second.dispose();
  });
});

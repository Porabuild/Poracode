import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ProviderTransportProcess } from "@/shared/native/providerTransportClient";
import type { ProjectLocation } from "@/shared/contracts";
import type { OneShotChildParams } from "./oneShotChild";
import type { AgentAdapter, OneShotChildCommand } from "@/supervisor/agents/base";

vi.mock("@/shared/native/providerTransportClient", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/shared/native/providerTransportClient")>();
  return {
    ...original,
    startOneShotTransport: vi.fn<typeof original.startOneShotTransport>(
      original.startOneShotTransport,
    ),
  };
});

// Pass the built command through unchanged so the driver spawns exactly what the
// provider's `buildSubagentOneShotCommand` returns (no shell/WSL wrapping). The
// WSL-aware wrapping itself lives in — and is tested by — `oneShotSpawn`.
vi.mock("@/supervisor/oneShotSpawn", () => ({
  buildOneShotSpec: (
    _location: ProjectLocation,
    command: string,
    args: string[],
    options?: { env?: Record<string, string> },
  ) => ({ command, args, ...(options?.env ? { env: options.env } : {}) }),
}));

const { runOneShotChild } = await import("./oneShotChild");
const { startOneShotTransport } = await import("@/shared/native/providerTransportClient");

const PROJECT: ProjectLocation = { kind: "posix", path: "/tmp/project" };

/** Adapter whose one-shot command runs a node snippet with deterministic IO. */
function nodeAdapter(build: () => OneShotChildCommand | undefined): AgentAdapter {
  return {
    label: "Fake",
    buildSubagentOneShotCommand: build,
  } as unknown as AgentAdapter;
}

function run(adapter: AgentAdapter): Promise<{
  output: string;
  status: "completed" | "failed";
  errorMessage?: string;
}> {
  return new Promise((resolve) => {
    let output = "";
    void runOneShotChild({
      adapter,
      projectLocation: PROJECT,
      model: "m",
      effort: undefined,
      prompt: "hi",
      onTextDelta: (delta) => {
        output += delta;
      },
      onSettle: ({ status, errorMessage }) =>
        resolve({ output, status, ...(errorMessage ? { errorMessage } : {}) }),
    });
  });
}

describe("runOneShotChild", () => {
  it("streams stdout and settles completed on exit 0", async () => {
    const adapter = nodeAdapter(() => ({
      command: process.execPath,
      args: ["-e", "process.stdout.write('hello '); process.stdout.write('world')"],
      stdin: "",
    }));
    const result = await run(adapter);
    expect(result.status).toBe("completed");
    expect(result.output).toBe("hello world");
  });

  it("settles failed with the stderr tail on a non-zero exit", async () => {
    const adapter = nodeAdapter(() => ({
      command: process.execPath,
      args: ["-e", "process.stderr.write('boom'); process.exit(3)"],
      stdin: "",
    }));
    const result = await run(adapter);
    expect(result.status).toBe("failed");
    expect(result.errorMessage).toContain("boom");
  });

  it("settles failed immediately when the provider returns no command", async () => {
    const adapter = nodeAdapter(() => undefined);
    const result = await run(adapter);
    expect(result.status).toBe("failed");
    expect(result.errorMessage).toContain("cannot be spawned");
  });

  it.each([0, 3])(
    "preserves output and diagnostic semantics with multi-MiB stderr (exit %s)",
    async (code) => {
      const diagnostic = "x".repeat(3 * 1024 * 1024) + " END diagnostic\n";
      const adapter = nodeAdapter(() => ({
        command: process.execPath,
        args: [
          "-e",
          `process.stdout.write('stdout preserved'); process.stderr.write('x'.repeat(3 * 1024 * 1024) + ' END diagnostic\\n', () => process.exit(${code}));`,
        ],
        stdin: "",
      }));
      const result = await run(adapter);
      expect(result.output).toBe("stdout preserved");
      expect(result.status).toBe(code === 0 ? "completed" : "failed");
      expect(result.errorMessage).toBe(code === 0 ? undefined : diagnostic.slice(-2000).trim());
    },
  );

  it("cancel() terminates a long-running child", async () => {
    const adapter = nodeAdapter(() => ({
      command: process.execPath,
      // Sleep ~30s; cancel should kill it well before then.
      args: ["-e", "setTimeout(() => {}, 30000)"],
      stdin: "",
    }));
    const { promise: settled, resolve: settle } = Promise.withResolvers<"completed" | "failed">();
    const handle = await runOneShotChild({
      adapter,
      projectLocation: PROJECT,
      model: "m",
      effort: undefined,
      prompt: "hi",
      onTextDelta: () => {},
      onSettle: ({ status }) => settle(status),
    });
    setTimeout(() => handle.cancel(), 50);
    // A killed process never exits 0 → the driver reports a non-completed settle.
    expect(await settled).toBe("failed");
  });

  it("closed waits for actual exit after repeated cancellation", async () => {
    const ready = Promise.withResolvers<void>();
    const terminating = Promise.withResolvers<void>();
    const onSettle = vi.fn<OneShotChildParams["onSettle"]>();
    let output = "";
    const child = Object.assign(new EventEmitter(), {
      pid: 1_234_567,
      exitCode: null as number | null,
      signalCode: null,
      stdin: new PassThrough(),
      requestMessages: new PassThrough({ objectMode: true }),
      messages: new PassThrough({ objectMode: true }),
      stderr: new PassThrough(),
      kill: vi.fn<() => boolean>(() => true),
      ref() {
        return this;
      },
      unref() {
        return this;
      },
    });
    vi.mocked(startOneShotTransport).mockReturnValueOnce({
      child: child as unknown as ProviderTransportProcess,
      ready: Promise.resolve(),
    });
    const handle = await runOneShotChild({
      adapter: nodeAdapter(() => ({
        command: process.execPath,
        args: [],
        stdin: "hi",
      })),
      projectLocation: PROJECT,
      model: "m",
      effort: undefined,
      prompt: "hi",
      onTextDelta: (delta) => {
        output += delta;
        if (delta.includes("ready")) ready.resolve();
        if (delta.includes("terminating")) terminating.resolve();
      },
      onSettle,
    });
    const input = new Promise<string>((resolve) => {
      child.stdin.once("data", (chunk: Buffer) => resolve(chunk.toString()));
    });
    expect(await input).toBe("hi");
    let closed = false;
    void handle.closed.then(() => {
      closed = true;
    });
    child.messages.write({
      kind: "terminalOutput",
      stream: "stdout",
      data: Buffer.from("ready").toString("base64"),
    });
    const crab = Buffer.from("🦀");
    child.messages.write({
      kind: "terminalOutput",
      stream: "stdout",
      data: crab.subarray(0, 2).toString("base64"),
    });
    child.messages.write({
      kind: "terminalOutput",
      stream: "stdout",
      data: crab.subarray(2).toString("base64"),
    });
    await ready.promise;
    handle.cancel();
    handle.cancel();
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    child.messages.write({
      kind: "terminalOutput",
      stream: "stdout",
      data: Buffer.from("terminating").toString("base64"),
    });
    await terminating.promise;
    expect(closed).toBe(false);
    expect(onSettle).not.toHaveBeenCalled();
    child.exitCode = 0;
    child.emit("close", 0, null);
    await handle.closed;
    expect(onSettle).toHaveBeenCalledExactlyOnceWith({ status: "completed" });
    expect(output).toBe("ready🦀terminating");
    handle.cancel();
  });

  it("escalates to SIGKILL when a child ignores SIGTERM", async () => {
    const ready = Promise.withResolvers<void>();
    const onSettle = vi.fn<OneShotChildParams["onSettle"]>();
    const handle = await runOneShotChild({
      adapter: nodeAdapter(() => ({
        command: process.execPath,
        args: [
          "-e",
          "process.on('SIGTERM', () => {}); process.stdout.write('ready'); setInterval(() => {}, 1000)",
        ],
        stdin: "",
      })),
      projectLocation: PROJECT,
      model: "m",
      effort: undefined,
      prompt: "hi",
      onTextDelta: () => ready.resolve(),
      onSettle,
    });
    await ready.promise;
    handle.cancel();
    await handle.closed;
    expect(onSettle).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: "failed" }));
  }, 10_000);

  it("returns an already closed handle when no command can be spawned", async () => {
    const onSettle = vi.fn<OneShotChildParams["onSettle"]>();
    const handle = await runOneShotChild({
      adapter: nodeAdapter(() => undefined),
      projectLocation: PROJECT,
      model: "m",
      effort: undefined,
      prompt: "hi",
      onTextDelta: vi.fn<OneShotChildParams["onTextDelta"]>(),
      onSettle,
    });
    await handle.closed;
    handle.cancel();
    expect(onSettle).toHaveBeenCalledOnce();
  });

  it("streams and cleanly retires a PTY-backed one-shot child on natural exit and cancellation", async () => {
    const baselinePorts = process
      .getActiveResourcesInfo()
      .filter((r) => r === "MessagePort").length;

    const completed = await run(
      nodeAdapter(() => ({
        command: process.execPath,
        args: ["-e", "process.stdout.write('pty-ok')"],
        stdin: "",
        pty: true,
      })),
    );
    expect(completed.status).toBe("completed");
    expect(completed.output).toContain("pty-ok");

    const ready = Promise.withResolvers<void>();
    const onSettle = vi.fn<OneShotChildParams["onSettle"]>();
    const cancelled = await runOneShotChild({
      adapter: nodeAdapter(() => ({
        command: process.execPath,
        args: ["-e", "process.stdout.write('pty-ready'); setInterval(() => {}, 1000)"],
        stdin: "",
        pty: true,
      })),
      projectLocation: PROJECT,
      model: "m",
      effort: undefined,
      prompt: "hi",
      onTextDelta: (delta) => {
        if (delta.includes("pty-ready")) ready.resolve();
      },
      onSettle,
    });
    await ready.promise;
    cancelled.cancel();
    await cancelled.closed;
    expect(onSettle).toHaveBeenCalledOnce();

    await vi.waitFor(
      () => {
        const currentPorts = process
          .getActiveResourcesInfo()
          .filter((r) => r === "MessagePort").length;
        expect(currentPorts).toBeLessThanOrEqual(baselinePorts);
      },
      { timeout: 3_000 },
    );
  }, 15_000);
});

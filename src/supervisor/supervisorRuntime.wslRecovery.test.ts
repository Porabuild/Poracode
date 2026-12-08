import { randomUUID } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { WslexecExecutionEvent } from "./wsl/wslexec/protocol";
import { WslexecV2Client } from "./wsl/wslexec/clientV2";
import { WSLEXEC_PROTOCOL_VERSION_V2 } from "./wsl/wslexec/protocol";
import { SupervisorRuntime } from "./supervisorRuntime";

const processStartMock = vi.hoisted(() =>
  vi.fn<(distro: string, pid: number) => Promise<string | undefined>>(),
);
const processStartsMock = vi.hoisted(() =>
  vi.fn<
    (
      distro: string,
      pids: readonly number[],
      budgetMs?: number,
    ) => Promise<ReadonlyMap<number, string>>
  >(),
);

vi.mock("./wsl/wslexec/recovery", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./wsl/wslexec/recovery")>();
  return {
    ...actual,
    readWslProcessStartTime: processStartMock,
    readWslProcessStartTimes: processStartsMock,
  };
});

const session = {
  threadId: "thread-1",
  agentKind: "neutral",
  projectLocation: {
    kind: "wsl" as const,
    distro: "Ubuntu",
    linuxPath: "/repo",
    uncPath: "\\\\wsl.localhost\\Ubuntu\\repo",
  },
  config: { model: "test" },
  status: "working" as const,
  attention: "working" as const,
  canResumeWithConfig: false,
  scrollback: "",
  outputLength: 0,
};

const inventoryItem = {
  executionId: "exec-1",
  state: "running" as const,
  pid: 42,
  streamGenerationId: "gen-1",
  retainedFrom: 0,
  retainedTo: 12,
};

function makeHarness(
  options: {
    continuity?: boolean;
    inventory?: (typeof inventoryItem)[];
  } = {},
) {
  const attach =
    vi.fn<(input: unknown, pty: unknown, execution: unknown, streamGenerationId: string) => void>();
  const release = vi.fn<
    (executionId: string, listener: (event: WslexecExecutionEvent) => void) => boolean
  >(() => true);
  const adopt = vi.fn<
    (
      _distro: string,
      _executionId: string,
      _options: { highWater: number; streamGenerationId: string },
      _continuity?: unknown,
    ) => Promise<{
      ok: true;
      adoption: {
        readopted: {
          verdict: "preserved";
          streamGenerationId: string;
          retainedFrom: number;
          retainedTo: number;
        };
        executorInstanceId: string;
        pid: number;
        final?: {
          retired: boolean;
          exitCode?: number;
          signal?: number | string;
        };
      };
    }>
  >(async () => ({
    ok: true as const,
    adoption: {
      readopted: {
        verdict: "preserved" as const,
        streamGenerationId: "gen-1",
        retainedFrom: 0,
        retainedTo: 12,
      },
      executorInstanceId: "daemon-1",
      pid: 42,
    },
  }));
  const requestCollectFinal = vi.fn<(executionId: string) => Promise<{ id: number; ok: boolean }>>(
    async () => ({ id: 1, ok: true }),
  );
  const acknowledgeFinalRange = vi.fn<
    (distro: string, executionId: string, highWater: number) => Promise<{ id: number; ok: boolean }>
  >(async () => ({ id: 1, ok: true }));
  const client = {
    isContinuityAvailable: () => options.continuity ?? true,
    ensureAttached: vi.fn<
      () => Promise<{
        executorInstanceId: string;
        inventory: (typeof inventoryItem)[];
      }>
    >(async () => ({
      executorInstanceId: "daemon-1",
      inventory: options.inventory ?? [inventoryItem],
    })),
    adoptExecution: adopt,
    releaseAdoptedExecution: release,
    requestCollectFinal,
    acknowledgeFinalRange,
    forgetExecution: vi.fn<(executionId: string) => void>(),
    streamIdentity: () => ({ streamGenerationId: "gen-1", rootId: "daemon-1" }),
  };
  const runtime = Object.assign(Object.create(SupervisorRuntime.prototype), {
    wslexecClient: client,
    threadSessionManager: { attachRecoveredExecution: attach },
    wslPendingAdoptions: new Map(),
  }) as SupervisorRuntime;
  return {
    runtime,
    client,
    attach,
    release,
    adopt,
    requestCollectFinal,
    acknowledgeFinalRange,
  };
}

const admission = () => ({
  operationSeq: 3,
  leaseId: randomUUID(),
  scopeKey: "thread-1",
});

describe("SupervisorRuntime WSL execution authority", () => {
  it("returns the daemon inventory barrier with process start evidence", async () => {
    processStartsMock.mockResolvedValue(new Map([[42, "123456"]]));
    const { runtime } = makeHarness();
    const reply = await runtime.wslExecutionAuthority({
      version: 1,
      action: "inventory",
      distro: "Ubuntu",
    });
    expect(processStartsMock).toHaveBeenCalledExactlyOnceWith("Ubuntu", [42]);
    expect(reply).toMatchObject({
      ok: true,
      action: "inventory",
      executorInstanceId: "daemon-1",
      items: [
        {
          executionId: "exec-1",
          state: "running",
          pid: 42,
          streamGenerationId: "gen-1",
          retainedFrom: 0,
          retainedTo: 12,
          processStart: "123456",
        },
      ],
    });
  });

  it("probes every live inventory pid through the bounded helper", async () => {
    const items = Array.from({ length: 96 }, (_, index) => ({
      ...inventoryItem,
      executionId: `exec-${index}`,
      pid: 100 + index,
    }));
    processStartsMock.mockImplementation(async (_distro, pids) => {
      return new Map(pids.map((pid) => [pid, "123456"]));
    });
    const { runtime } = makeHarness({ inventory: items });
    const reply = await runtime.wslExecutionAuthority({
      version: 1,
      action: "inventory",
      distro: "Ubuntu",
    });
    expect(processStartsMock).toHaveBeenCalledExactlyOnceWith(
      "Ubuntu",
      items.map((item) => item.pid),
    );
    expect(reply).toMatchObject({ ok: true, action: "inventory" });
    const replyItems = (reply as Extract<typeof reply, { ok: true; action: "inventory" }>).items;
    expect(replyItems).toHaveLength(items.length);
    expect(replyItems.every((item) => item.processStart === "123456")).toBe(true);
  });

  it("marks a readopt served from a final record and refuses a live attach", async () => {
    processStartMock.mockResolvedValue(undefined);
    const { runtime, client, adopt, attach } = makeHarness();
    adopt.mockResolvedValueOnce({
      ok: true,
      adoption: {
        readopted: {
          verdict: "preserved",
          streamGenerationId: "gen-1",
          retainedFrom: 0,
          retainedTo: 12,
        },
        executorInstanceId: "daemon-1",
        pid: 42,
        final: { retired: true, exitCode: 0 },
      },
    });
    const readopt = await runtime.wslExecutionAuthority({
      version: 1,
      action: "readopt",
      distro: "Ubuntu",
      executionId: "exec-1",
      highWater: 5,
      streamGenerationId: "gen-1",
    });
    expect(readopt).toMatchObject({
      ok: true,
      action: "readopt",
      state: "final",
      finalItem: {
        executionId: "exec-1",
        state: "retired",
        pid: 42,
        retainedFrom: 0,
        retainedTo: 12,
        retired: true,
        exitCode: 0,
      },
    });
    const attached = await runtime.wslExecutionAuthority({
      version: 1,
      action: "attach",
      distro: "Ubuntu",
      executionId: "exec-1",
      highWater: 5,
      streamGenerationId: "gen-1",
      ...admission(),
      pid: 42,
      cols: 100,
      rows: 30,
      session,
    });
    expect(attached).toMatchObject({ ok: false, code: "ERECOVERY" });
    expect(attach).not.toHaveBeenCalled();
    expect(client.forgetExecution).not.toHaveBeenCalled();
  });

  it("collects an already-probed final record exactly once", async () => {
    processStartMock.mockResolvedValue(undefined);
    const { runtime, adopt, attach, requestCollectFinal, acknowledgeFinalRange } = makeHarness();
    adopt.mockResolvedValueOnce({
      ok: true,
      adoption: {
        readopted: {
          verdict: "preserved",
          streamGenerationId: "gen-1",
          retainedFrom: 0,
          retainedTo: 12,
        },
        executorInstanceId: "daemon-1",
        pid: 42,
        final: { retired: true, exitCode: 0 },
      },
    });
    await runtime.wslExecutionAuthority({
      version: 1,
      action: "readopt",
      distro: "Ubuntu",
      executionId: "exec-1",
      highWater: 12,
      streamGenerationId: "gen-1",
    });
    const collected = await runtime.wslExecutionAuthority({
      version: 1,
      action: "collect-final",
      distro: "Ubuntu",
      executionId: "exec-1",
      highWater: 12,
      streamGenerationId: "gen-1",
      ...admission(),
      cols: 100,
      rows: 30,
      session,
    });
    expect(collected).toMatchObject({ ok: true, action: "collect-final" });
    expect(attach).toHaveBeenCalledOnce();
    // The readopt probe already delivered the final tail into the adoption
    // buffer; a second collect would duplicate the terminal events.
    expect(requestCollectFinal).not.toHaveBeenCalled();
    expect(acknowledgeFinalRange).toHaveBeenCalledExactlyOnceWith("Ubuntu", "exec-1", 12);
  });

  it("readopts at the ledger high-water, then attaches the recovered session", async () => {
    processStartMock.mockResolvedValue(undefined);
    const { runtime, adopt, attach, release } = makeHarness();
    const readopt = await runtime.wslExecutionAuthority({
      version: 1,
      action: "readopt",
      distro: "Ubuntu",
      executionId: "exec-1",
      highWater: 5,
      streamGenerationId: "gen-1",
    });
    expect(readopt).toMatchObject({
      ok: true,
      action: "readopt",
      executorInstanceId: "daemon-1",
      pid: 42,
      verdict: "preserved",
      streamGenerationId: "gen-1",
    });
    expect(adopt).toHaveBeenCalledOnce();
    expect(adopt.mock.calls[0]![0]).toBe("Ubuntu");
    expect(adopt.mock.calls[0]![2]).toEqual({
      highWater: 5,
      streamGenerationId: "gen-1",
    });

    const attached = await runtime.wslExecutionAuthority({
      version: 1,
      action: "attach",
      distro: "Ubuntu",
      executionId: "exec-1",
      highWater: 5,
      streamGenerationId: "gen-1",
      ...admission(),
      pid: 42,
      cols: 100,
      rows: 30,
      session,
    });
    expect(attached).toMatchObject({ ok: true, action: "attach" });
    expect(attach).toHaveBeenCalledOnce();
    expect(attach.mock.calls[0]![3]).toBe("gen-1");
    expect(release).toHaveBeenCalledOnce();
    expect(release.mock.calls[0]![0]).toBe("exec-1");
  });

  it("orders collect-final after readopt and session attach", async () => {
    processStartMock.mockResolvedValue(undefined);
    const { runtime, adopt, attach, release, requestCollectFinal } = makeHarness();
    const collected = await runtime.wslExecutionAuthority({
      version: 1,
      action: "collect-final",
      distro: "Ubuntu",
      executionId: "exec-1",
      highWater: 5,
      streamGenerationId: "gen-1",
      ...admission(),
      cols: 100,
      rows: 30,
      session,
    });
    expect(collected).toMatchObject({ ok: true, action: "collect-final" });
    expect(adopt).toHaveBeenCalledOnce();
    expect(attach).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    expect(requestCollectFinal).toHaveBeenCalledExactlyOnceWith("exec-1");
    const adoptOrder = adopt.mock.invocationCallOrder[0]!;
    const attachOrder = attach.mock.invocationCallOrder[0]!;
    const collectOrder = requestCollectFinal.mock.invocationCallOrder[0]!;
    expect(adoptOrder).toBeLessThan(attachOrder);
    expect(attachOrder).toBeLessThan(collectOrder);
  });

  it("releases a fully durable final range after delivering the terminal events", async () => {
    processStartMock.mockResolvedValue(undefined);
    const { runtime, acknowledgeFinalRange, requestCollectFinal } = makeHarness();
    const collected = await runtime.wslExecutionAuthority({
      version: 1,
      action: "collect-final",
      distro: "Ubuntu",
      executionId: "exec-1",
      highWater: 12,
      streamGenerationId: "gen-1",
      ...admission(),
      cols: 100,
      rows: 30,
      session,
    });
    expect(collected).toMatchObject({ ok: true, action: "collect-final" });
    expect(requestCollectFinal).toHaveBeenCalledOnce();
    expect(acknowledgeFinalRange).toHaveBeenCalledExactlyOnceWith("Ubuntu", "exec-1", 12);
  });

  it("refuses attach without a pending re-adoption", async () => {
    processStartMock.mockResolvedValue(undefined);
    const { runtime } = makeHarness();
    const reply = await runtime.wslExecutionAuthority({
      version: 1,
      action: "attach",
      distro: "Ubuntu",
      executionId: "exec-1",
      highWater: 5,
      streamGenerationId: "gen-1",
      ...admission(),
      pid: 42,
      cols: 100,
      rows: 30,
      session,
    });
    expect(reply).toMatchObject({ ok: false, code: "ERECOVERY" });
  });

  it("quarantines an attach whose generation differs from the readopted one", async () => {
    processStartMock.mockResolvedValue(undefined);
    const { runtime, attach, client } = makeHarness();
    await runtime.wslExecutionAuthority({
      version: 1,
      action: "readopt",
      distro: "Ubuntu",
      executionId: "exec-1",
      highWater: 5,
      streamGenerationId: "gen-1",
    });
    const reply = await runtime.wslExecutionAuthority({
      version: 1,
      action: "attach",
      distro: "Ubuntu",
      executionId: "exec-1",
      highWater: 5,
      streamGenerationId: "other-generation",
      ...admission(),
      pid: 42,
      cols: 100,
      rows: 30,
      session,
    });
    expect(reply).toMatchObject({ ok: false, code: "EIDENTITY" });
    expect(attach).not.toHaveBeenCalled();
    expect(client.forgetExecution).toHaveBeenCalledWith("exec-1");
  });

  it("reports unavailable when wslexec continuity is not staged", async () => {
    processStartMock.mockResolvedValue(undefined);
    const { runtime } = makeHarness({ continuity: false });
    const reply = await runtime.wslExecutionAuthority({
      version: 1,
      action: "inventory",
      distro: "Ubuntu",
    });
    expect(reply).toMatchObject({ ok: false, code: "EUNAVAIL" });
  });

  it("drives the real client adoption and adopted pty into the recovered session", async () => {
    processStartMock.mockResolvedValue(undefined);
    const helpersRoot = mkdtempSync(join(tmpdir(), "wslexec-w3b-"));
    for (const arch of ["linux-x64", "linux-arm64"]) {
      mkdirSync(join(helpersRoot, "wslexec", arch), { recursive: true });
      writeFileSync(join(helpersRoot, "wslexec", arch, "poracode-wslexec"), "fake");
    }
    const launchers: ReturnType<typeof makeFakeLauncher>[] = [];
    const client = new WslexecV2Client({
      spawn: (opts) => {
        const launcher = makeFakeLauncher(opts.onLine);
        launchers.push(launcher);
        return launcher.child as unknown as ChildProcess;
      },
      deploy: async () => ({
        home: "/home/u",
        linuxBaseDir: "/home/u/.poracode",
      }),
      probeArch: async () => "x64",
      helpersDir: helpersRoot,
      requestTimeoutMs: 1_000,
      helloTimeoutMs: 500,
    });
    const chunks: string[] = [];
    const attach = vi.fn<
      (_input: unknown, pty: { onData(cb: (data: string) => void): void }) => void
    >((_input, pty) => {
      pty.onData((data) => chunks.push(data));
    });
    const runtime = Object.assign(Object.create(SupervisorRuntime.prototype), {
      wslexecClient: client,
      threadSessionManager: { attachRecoveredExecution: attach },
      wslPendingAdoptions: new Map(),
    }) as SupervisorRuntime;
    try {
      const inventoryPromise = runtime.wslExecutionAuthority({
        version: 1,
        action: "inventory",
        distro: "Ubuntu",
      });
      await vi.waitFor(() => expect(launchers).toHaveLength(1));
      const launcher = launchers[0]!;
      launcher.hello("daemon-1");
      const attachInventory = await launcherRequest(launcher, "attach");
      launcher.respond({
        id: attachInventory.id,
        ok: true,
        result: {
          executorInstanceId: "daemon-1",
          inventory: [
            {
              executionId: "exec-1",
              state: "running",
              pid: 42,
              streamGenerationId: "gen-1",
              retainedFrom: 0,
              retainedTo: 12,
            },
          ],
        },
      });
      expect(await inventoryPromise).toMatchObject({
        ok: true,
        action: "inventory",
        executorInstanceId: "daemon-1",
      });

      const readoptPromise = runtime.wslExecutionAuthority({
        version: 1,
        action: "readopt",
        distro: "Ubuntu",
        executionId: "exec-1",
        highWater: 5,
        streamGenerationId: "gen-1",
      });
      const readopt = await launcherRequest(launcher, "readopt");
      expect(readopt.request).toMatchObject({
        executionId: "exec-1",
        highWater: 5,
        streamGenerationId: "gen-1",
      });
      launcher.respond({
        id: readopt.id,
        ok: true,
        result: {
          verdict: "preserved",
          streamGenerationId: "gen-1",
          retainedFrom: 0,
          retainedTo: 12,
        },
      });
      // The final-record probe distinguishes a live execution from one that
      // retired after the inventory snapshot.
      const probe = await launcherRequest(launcher, "collect-final");
      expect(probe.request).toMatchObject({ executionId: "exec-1" });
      launcher.respond({
        id: probe.id,
        ok: false,
        error: { code: "EINVAL", detail: "no collectable final record" },
      });
      launcher.respond({
        event: "output",
        executionId: "exec-1",
        dataBase64: Buffer.from(" world").toString("base64"),
        from: 5,
        to: 11,
      });
      expect(await readoptPromise).toMatchObject({
        ok: true,
        action: "readopt",
      });

      const attached = await runtime.wslExecutionAuthority({
        version: 1,
        action: "attach",
        distro: "Ubuntu",
        executionId: "exec-1",
        highWater: 5,
        streamGenerationId: "gen-1",
        operationSeq: 1,
        leaseId: randomUUID(),
        scopeKey: "thread-1",
        pid: 42,
        cols: 100,
        rows: 30,
        session,
      });
      expect(attached).toMatchObject({ ok: true, action: "attach" });
      expect(attach).toHaveBeenCalledOnce();
      expect(chunks.join("")).toBe(" world");
    } finally {
      await client.dispose();
      rmSync(helpersRoot, { recursive: true, force: true });
    }
  });
});

function makeFakeLauncher(onLine: (line: string) => void) {
  const child = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    exitCode: number | null;
    killed: boolean;
    kill: () => boolean;
  };
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  child.stdin = stdin;
  child.stdout = stdout;
  child.exitCode = null;
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    queueMicrotask(() => {
      child.exitCode = 1;
      child.emit("exit", 1, null);
      child.emit("close", 1, null);
    });
    return true;
  };
  const requests: string[] = [];
  stdin.on("data", (chunk: Buffer) => {
    for (const line of chunk.toString("utf8").split("\n")) {
      if (line.trim().length > 0) requests.push(line.trim());
    }
  });
  let buffer = "";
  stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line.length > 0) onLine(line);
      newline = buffer.indexOf("\n");
    }
  });
  return {
    child,
    requests,
    respond(response: Record<string, unknown>) {
      stdout.write(`${JSON.stringify(response)}\n`);
    },
    hello(executorInstanceId: string) {
      stdout.write(
        `${JSON.stringify({
          helper: "poracode-wslexec",
          helperVersion: "2.0.0",
          protocolVersion: WSLEXEC_PROTOCOL_VERSION_V2,
          platform: "linux",
          arch: "x64",
          executorInstanceId,
        })}\n`,
      );
    },
  };
}

async function launcherRequest(
  launcher: ReturnType<typeof makeFakeLauncher>,
  op: string,
): Promise<{ id: number; request: Record<string, unknown> & { op: string } }> {
  const parsed = () =>
    launcher.requests.map((line) => JSON.parse(line) as { id: number; request: { op: string } });
  await vi.waitFor(() => expect(parsed().some((entry) => entry.request.op === op)).toBe(true));
  return parsed().find((entry) => entry.request.op === op)! as {
    id: number;
    request: Record<string, unknown> & { op: string };
  };
}

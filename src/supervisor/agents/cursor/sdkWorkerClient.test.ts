import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectLocation } from "@/shared/contracts";
import {
  CursorSdkWorkerStartupError,
  spawnCursorSdkWorker,
  terminateCursorSdkWorkerTree,
  type CursorSdkWorkerClientDependencies,
  type CursorSdkWorkerSpawnProcess,
} from "./sdkWorkerClient";
import {
  CURSOR_SDK_WORKER_PROTOCOL_VERSION,
  type CursorSdkWorkerProbeResult,
} from "./sdkWorkerProtocol";
import { primeWslLaunchEnvironment } from "../base";

const tempDirectories: string[] = [];
const children: ChildProcess[] = [];

const nativeProjectLocation = (path: string): ProjectLocation =>
  process.platform === "win32" ? { kind: "windows", path } : { kind: "posix", path };

afterEach(() => {
  for (const child of children.splice(0)) child.kill();
  for (const directory of tempDirectories.splice(0)) {
    rmSync(directory, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 50,
    });
  }
});

describe("spawnCursorSdkWorker", () => {
  beforeEach(() => {
    primeWslLaunchEnvironment("Ubuntu", {
      shellPath: "/bin/bash",
      home: "/home/demo",
    });
  });

  it("fails the boot when a staged helper speaks an older protocol", async () => {
    const fixture = makeProtocolFixture(CURSOR_SDK_WORKER_PROTOCOL_VERSION - 1);

    // The handshake requires an exact version match: a stale staged helper is
    // rejected loudly instead of silently ignoring the fields it does not know.
    await expect(
      spawnCursorSdkWorker({
        projectLocation: nativeProjectLocation(fixture.directory),
        workerPath: fixture.path,
      }),
    ).rejects.toThrow("not supported by host protocol");
  });

  it("hands the recorded root to a native worker and drops the recorded version", async () => {
    const fixture = makeDiscoveryEchoFixture();
    const client = await spawnCursorSdkWorker({
      projectLocation: nativeProjectLocation(fixture.directory),
      workerPath: fixture.path,
      pinnedRoot: { packageRoot: "/opt/pinned/sdk", source: "global-npm" },
    });

    // The wire carries the location and its source; the recorded version stays
    // host-side detection state.
    const probeResult = await client.probe();
    expect(discoveryEchoOf(probeResult)).toEqual({
      pinnedRoot: { packageRoot: "/opt/pinned/sdk", source: "global-npm" },
    });
    await client.dispose();
  });

  it("forwards pinFallbackOnly to a native worker when requested alongside a pin", async () => {
    const fixture = makeDiscoveryEchoFixture();
    const client = await spawnCursorSdkWorker({
      projectLocation: nativeProjectLocation(fixture.directory),
      workerPath: fixture.path,
      pinnedRoot: { packageRoot: "/opt/pinned/sdk", source: "global-npm" },
      pinFallbackOnly: true,
    });

    const probeResult = await client.probe();
    expect(discoveryEchoOf(probeResult)).toEqual({
      pinnedRoot: { packageRoot: "/opt/pinned/sdk", source: "global-npm" },
      pinFallbackOnly: true,
    });
    await client.dispose();
  });

  it("keeps an explicitly configured location authoritative over the record", async () => {
    const fixture = makeDiscoveryEchoFixture();
    const client = await spawnCursorSdkWorker({
      projectLocation: nativeProjectLocation(fixture.directory),
      workerPath: fixture.path,
      configuredPath: "/opt/configured/sdk",
      pinnedRoot: { packageRoot: "/opt/pinned/sdk", source: "global-npm" },
    });

    const probeResult = await client.probe();
    expect(discoveryEchoOf(probeResult)).toEqual({
      configuredPath: "/opt/configured/sdk",
    });
    await client.dispose();
  });

  it("never hands a native root to a WSL worker", async () => {
    const fixture = makeDiscoveryEchoFixture();
    const spawnProcess: CursorSdkWorkerSpawnProcess = (_command, _args, _options) => {
      const child = spawn(process.execPath, [fixture.path], {
        cwd: fixture.directory,
        stdio: ["pipe", "pipe", "pipe"],
      });
      children.push(child);
      return child;
    };
    const client = await spawnCursorSdkWorker(
      {
        projectLocation: {
          kind: "wsl",
          distro: "Ubuntu",
          linuxPath: "/work/repo",
          uncPath: "\\\\wsl.localhost\\Ubuntu\\work\\repo",
        },
        workerPath: fixture.path,
        pinnedRoot: { packageRoot: "C:\\Users\\me\\sdk", source: "global-npm" },
      },
      {
        spawnProcess,
        resolveNode: async () => ({
          nodePath: "/home/user/.nvm/node",
          nodeVersion: "22.14.0",
          source: "user-installed",
        }),
        deploy: () => ({ linuxBaseDir: "/tmp/poracode-test" }),
      },
    );

    const probeResult = await client.probe();
    expect(discoveryEchoOf(probeResult)).toEqual({});
    await client.dispose();
  });

  it("boots a native helper, ignores shell banners, and dispatches events safely", async () => {
    const fixture = makeProtocolFixture();
    const client = await spawnCursorSdkWorker({
      projectLocation: nativeProjectLocation(fixture.directory),
      workerPath: fixture.path,
      configuredPath: "/opt/cursor-sdk",
    });
    const received: string[] = [];
    client.onEvent(() => {
      throw new Error("listener failure");
    });
    client.onEvent((event) => received.push(event.type));

    await expect(client.probe()).resolves.toEqual({
      models: [{ id: "fixture", displayName: "Fixture" }],
      sdkVersion: "1.0.24",
      source: "configured",
    });
    await expect(
      client.initialize({
        createOptions: {
          model: { id: "fixture" },
          local: { cwd: fixture.directory },
        },
      }),
    ).resolves.toEqual({ agentId: "agent-fixture", model: { id: "fixture" } });
    await expect(client.start({ message: "hello" })).resolves.toEqual({
      runId: "run-fixture",
    });
    await expect(client.summarize()).resolves.toEqual({ runId: "run-fixture" });
    await waitFor(() => received.includes("result"));
    expect(received).toContain("delta");
    expect(received).toContain("message");
    await client.dispose();
  });

  it("stages into WSL, uses the resolved in-distro Node, and keeps API keys off argv", async () => {
    const fixture = makeProtocolFixture();
    const calls: Array<{
      command: string;
      args: readonly string[];
      options: SpawnOptions;
    }> = [];
    vi.stubEnv("CURSOR_API_KEY", "windows-cursor-key");
    vi.stubEnv("GROK_BUILD_API_KEY", "windows-grok-key");
    vi.stubEnv("WSLENV", "PATH/p:CURSOR_API_KEY/u:grok_build_api_key/u:KEEP_SDK_TEST");
    const spawnProcess: CursorSdkWorkerSpawnProcess = (command, args, options) => {
      calls.push({ command, args, options });
      const child = spawn(process.execPath, [fixture.path], {
        cwd: fixture.directory,
        stdio: ["pipe", "pipe", "pipe"],
      });
      children.push(child);
      return child;
    };
    const resolveNode = vi.fn<NonNullable<CursorSdkWorkerClientDependencies["resolveNode"]>>(
      async () => ({
        nodePath: "/home/user/.nvm/node",
        nodeVersion: "22.14.0",
        source: "user-installed",
      }),
    );

    try {
      const client = await spawnCursorSdkWorker(
        {
          projectLocation: {
            kind: "wsl",
            distro: "Ubuntu",
            linuxPath: "/work/repo",
            uncPath: "\\\\wsl.localhost\\Ubuntu\\work\\repo",
          },
          workerPath: fixture.path,
          configuredPath: "/home/user/sdk",
          env: {
            CURSOR_API_KEY: "must-not-appear-in-command",
            GROK_BUILD_API_KEY: "grok-build-key-must-not-appear",
            PORACODE_SAFE_TEST_VALUE: "visible",
          },
        },
        {
          spawnProcess,
          resolveNode,
          deploy: (_distro, baseName, files) => {
            expect(baseName).toMatch(/^poracode-cursor-sdk-/);
            expect(files).toEqual([
              {
                src: fixture.path,
                relDest: "cursor-sdk/cursor-sdk-worker.mjs",
              },
            ]);
            return { linuxBaseDir: "/tmp/poracode-test" };
          },
        },
      );

      expect(calls).toHaveLength(1);
      const [call] = calls;
      expect(call!.args).toEqual(expect.arrayContaining(["-d", "Ubuntu", "--cd", "/work/repo"]));
      const serializedArgv = JSON.stringify(call!.args);
      expect(serializedArgv).toContain("/home/user/.nvm/node");
      expect(serializedArgv).toContain("/tmp/poracode-test/cursor-sdk/cursor-sdk-worker.mjs");
      expect(serializedArgv).toContain("PORACODE_SAFE_TEST_VALUE");
      expect(serializedArgv).not.toContain("must-not-appear-in-command");
      expect(serializedArgv).not.toContain("grok-build-key-must-not-appear");
      expect(call!.options.env?.CURSOR_API_KEY).toBeUndefined();
      expect(call!.options.env?.GROK_BUILD_API_KEY).toBeUndefined();
      expect(call!.options.env?.WSLENV).toBe("PATH/p:KEEP_SDK_TEST");
      expect(serializedArgv).not.toContain("windows-cursor-key");
      expect(serializedArgv).not.toContain("windows-grok-key");
      expect(resolveNode).toHaveBeenCalledExactlyOnceWith("Ubuntu", {
        minimumVersion: "22.13.0",
      });
      await client.dispose();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("surfaces deployment and boot protocol failures without hanging", async () => {
    const fixture = makeProtocolFixture();
    await expect(
      spawnCursorSdkWorker(
        {
          projectLocation: {
            kind: "wsl",
            distro: "Ubuntu",
            linuxPath: "/work/repo",
            uncPath: "\\\\wsl.localhost\\Ubuntu\\work\\repo",
          },
          workerPath: fixture.path,
        },
        {
          resolveNode: async () => ({
            nodePath: "/usr/bin/node",
            nodeVersion: "24.10.0",
            source: "user-installed",
          }),
          deploy: () => null,
        },
      ),
    ).rejects.toThrow("could not be deployed");

    const incompatible = makeProtocolFixture(99);
    await expect(
      spawnCursorSdkWorker({
        projectLocation: nativeProjectLocation(incompatible.directory),
        workerPath: incompatible.path,
        bootTimeoutMs: 2_000,
      }),
    ).rejects.toThrow("protocol 99 is not supported");
  });

  it("rejects pending requests when the worker exits", async () => {
    const fixture = makeProtocolFixture(CURSOR_SDK_WORKER_PROTOCOL_VERSION, true);
    const client = await spawnCursorSdkWorker({
      projectLocation: nativeProjectLocation(fixture.directory),
      workerPath: fixture.path,
    });
    await expect(
      client.initialize({
        createOptions: {
          model: { id: "fixture" },
          local: { cwd: fixture.directory },
        },
      }),
    ).rejects.toThrow("exited");
    await client.dispose();
  });

  it("reports transport failure when the worker exits after acknowledging a start", async () => {
    const fixture = makeProtocolFixture(CURSOR_SDK_WORKER_PROTOCOL_VERSION, false, true);
    const client = await spawnCursorSdkWorker({
      projectLocation: nativeProjectLocation(fixture.directory),
      workerPath: fixture.path,
    });
    const errors: Error[] = [];
    client.onTransportError((error) => errors.push(error));
    await client.initialize({
      createOptions: {
        model: { id: "fixture" },
        local: { cwd: fixture.directory },
      },
    });

    await expect(client.start({ message: "hello" })).resolves.toEqual({
      runId: "run-fixture",
    });
    await waitFor(() => errors.length === 1);

    expect(errors[0]?.message).toContain("exited");
    expect(errors[0]?.message).toContain("code 9");
    await client.dispose();
  });

  it.runIf(process.platform !== "win32")(
    "launches native workers as POSIX process-group leaders",
    async () => {
      const fixture = makeProtocolFixture();
      let observedOptions: SpawnOptions | undefined;
      const client = await spawnCursorSdkWorker(
        {
          projectLocation: { kind: "posix", path: fixture.directory },
          workerPath: fixture.path,
        },
        {
          spawnProcess: (command, args, options) => {
            observedOptions = options;
            return spawn(command, args, options);
          },
        },
      );

      expect(observedOptions?.detached).toBe(true);
      await client.dispose();
    },
  );

  it.runIf(process.platform !== "win32")(
    "force-kills the dedicated POSIX worker process group",
    () => {
      const kill = vi.spyOn(process, "kill").mockReturnValue(true);
      try {
        terminateCursorSdkWorkerTree({ pid: 43_210 }, true);
        expect(kill).toHaveBeenCalledExactlyOnceWith(-43_210, "SIGKILL");
      } finally {
        kill.mockRestore();
      }
    },
  );

  // This setup RPC runs in a real child. Start measuring the short parent
  // deadline after its initial handshake, so process scheduling cannot
  // trigger the wrong method's timeout. The separate initialize timeout
  // case exercises that deadline with a deliberately delayed response.
  async function initializeForTimeoutTest(
    client: Awaited<ReturnType<typeof spawnCursorSdkWorker>>,
    cwd: string,
  ) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await client.initialize({ createOptions: { model: { id: "fixture" }, local: { cwd } } });
    } finally {
      vi.useRealTimers();
    }
  }

  it("makes a start timeout fatal so a late send cannot orphan a run", async () => {
    const fixture = makeDelayedMethodFixture("start", 250);
    const client = await spawnCursorSdkWorker({
      projectLocation: nativeProjectLocation(fixture.directory),
      workerPath: fixture.path,
      requestTimeoutMs: 40,
      startTimeoutMs: 40,
    });
    const transportErrors: Error[] = [];
    client.onTransportError((error) => transportErrors.push(error));
    await initializeForTimeoutTest(client, fixture.directory);

    await expect(client.start({ message: "delayed" })).rejects.toThrow(
      "Grok Build SDK worker request start timed out after 40ms. The run may still start server-side",
    );
    expect(transportErrors).toHaveLength(1);
    expect(transportErrors[0]?.message).toContain("start timed out after 40ms");
    await expect(client.start({ message: "second" })).rejects.toThrow(
      "Grok Build SDK worker is not running.",
    );
    await client.dispose();
  });

  it("keeps deferred steering alive beyond the generic RPC deadline", async () => {
    const fixture = makeDelayedMethodFixture("steer", 150);
    const client = await spawnCursorSdkWorker({
      projectLocation: nativeProjectLocation(fixture.directory),
      workerPath: fixture.path,
      requestTimeoutMs: 40,
    });
    const errors: Error[] = [];
    client.onTransportError((error) => errors.push(error));
    await expect(client.steer("run", "wait through confirm_steering")).resolves.toBe(
      "complete_delivered",
    );
    expect(errors).toEqual([]);
    await client.dispose();
  });

  it("rejects an outstanding steering acknowledgement on disposal", async () => {
    const fixture = makeDelayedMethodFixture("steer", 2_000);
    const client = await spawnCursorSdkWorker({
      projectLocation: nativeProjectLocation(fixture.directory),
      workerPath: fixture.path,
      requestTimeoutMs: 40,
    });
    const acknowledgement = client.steer("run", "pending").catch((error: unknown) => error);
    await client.dispose();
    await expect(acknowledgement).resolves.toMatchObject({
      message: "Grok Build SDK worker terminated.",
    });
  });

  it("gives start a longer budget than other requests by default", async () => {
    // Run creation waits on backend provisioning, which is far more variable
    // than the other worker RPCs: a 1.5s ack must succeed for `start` while
    // the same delay still times out `reload` under a 1s override. Leave the
    // real child enough time to acknowledge initialize under parallel CI load.
    const shortTimeoutMs = 1_000;
    const delayedAckMs = 1_500;
    const workers: CursorSdkWorkerStartupError["worker"][] = [];

    async function initialize(method: "start" | "reload") {
      const fixture = makeDelayedMethodFixture(method, delayedAckMs);
      let client;
      try {
        client = await spawnCursorSdkWorker({
          projectLocation: nativeProjectLocation(fixture.directory),
          workerPath: fixture.path,
          requestTimeoutMs: shortTimeoutMs,
        });
      } catch (error) {
        if (error instanceof CursorSdkWorkerStartupError) workers.push(error.worker);
        throw error;
      }
      workers.push(client);
      await client.initialize({
        createOptions: {
          model: { id: "fixture" },
          local: { cwd: fixture.directory },
        },
      });
      return client;
    }

    async function startWithDelayedAck() {
      const starter = await initialize("start");
      await expect(starter.start({ message: "slow but healthy" })).resolves.toEqual({
        runId: "late-run",
      });
    }

    async function reloadWithDelayedAck() {
      const reloader = await initialize("reload");
      await expect(reloader.reload()).rejects.toThrow(
        "Grok Build SDK worker request reload timed out after 1s.",
      );
    }

    let scenarios: PromiseSettledResult<void>[];
    let cleanup: PromiseSettledResult<void>[];
    try {
      scenarios = await Promise.allSettled([startWithDelayedAck(), reloadWithDelayedAck()]);
    } finally {
      cleanup = await Promise.allSettled(workers.map(async (worker) => worker.dispose()));
    }
    const failures = [...scenarios, ...cleanup].flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, "Cursor worker scenarios failed");
  });

  it("makes an initialize timeout fatal so a late create cannot orphan an agent", async () => {
    const fixture = makeDelayedMethodFixture("initialize", 250);
    const client = await spawnCursorSdkWorker({
      projectLocation: nativeProjectLocation(fixture.directory),
      workerPath: fixture.path,
      requestTimeoutMs: 40,
    });
    const transportErrors: Error[] = [];
    client.onTransportError((error) => transportErrors.push(error));

    await expect(
      client.initialize({
        createOptions: {
          model: { id: "fixture" },
          local: { cwd: fixture.directory },
        },
      }),
    ).rejects.toThrow("Grok Build SDK worker request initialize timed out after 40ms.");
    expect(transportErrors).toHaveLength(1);
    await expect(client.listModels()).rejects.toThrow("Grok Build SDK worker is not running.");
    await client.dispose();
  });

  it("makes a reload timeout fatal so a late refresh cannot race the next send", async () => {
    const fixture = makeDelayedMethodFixture("reload", 250);
    const client = await spawnCursorSdkWorker({
      projectLocation: nativeProjectLocation(fixture.directory),
      workerPath: fixture.path,
      requestTimeoutMs: 40,
    });
    const transportErrors: Error[] = [];
    client.onTransportError((error) => transportErrors.push(error));
    await initializeForTimeoutTest(client, fixture.directory);

    await expect(client.reload()).rejects.toThrow(
      "Grok Build SDK worker request reload timed out after 40ms.",
    );
    expect(transportErrors).toHaveLength(1);
    await expect(client.start({ message: "second" })).rejects.toThrow(
      "Grok Build SDK worker is not running.",
    );
    await client.dispose();
  });
});

/** A worker whose responses echo back the `sdk` discovery payload it received. */
function makeDiscoveryEchoFixture(): {
  directory: string;
  path: string;
} {
  const directory = mkdtempSync(join(tmpdir(), "poracode-cursor-sdk-discovery-"));
  tempDirectories.push(directory);
  const path = join(directory, "worker.mjs");
  writeFileSync(
    path,
    `
import { createInterface } from "node:readline";
process.stdout.write(
  JSON.stringify({ type: "ready", protocolVersion: ${CURSOR_SDK_WORKER_PROTOCOL_VERSION} }) + "\\n",
);
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", (line) => {
  const request = JSON.parse(line);
  const result = request.method === "models.list"
    ? { models: [], sdkVersion: "1.0.24", source: "global-npm", packageRoot: "/opt/pinned/sdk", echo: request.params?.sdk ?? null }
    : { agentId: "agent-fixture", echo: request.params?.sdk ?? null };
  process.stdout.write(JSON.stringify({ type: "response", id: request.id, ok: true, result }) + "\\n");
});
`,
    "utf8",
  );
  return { directory, path };
}

function discoveryEchoOf(probeResult: CursorSdkWorkerProbeResult): unknown {
  return (probeResult as { echo?: unknown }).echo;
}

function makeProtocolFixture(
  protocolVersion = CURSOR_SDK_WORKER_PROTOCOL_VERSION,
  exitOnInitialize = false,
  exitAfterStart = false,
): {
  directory: string;
  path: string;
} {
  const directory = mkdtempSync(join(tmpdir(), "poracode-cursor-sdk-client-"));
  tempDirectories.push(directory);
  const path = join(directory, "worker.mjs");
  writeFileSync(
    path,
    `
import { createInterface } from "node:readline";
process.stdout.write("login shell banner\\n");
process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: ${protocolVersion} }) + "\\n");
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", (line) => {
  const request = JSON.parse(line);
  if (${exitOnInitialize} && request.method === "initialize") {
    process.exit(7);
  }
  let result = {};
  if (request.method === "models.list") {
    result = {
      models: [{ id: "fixture", displayName: "Fixture" }],
      sdkVersion: "1.0.24",
      source: "configured",
    };
  } else if (request.method === "initialize") {
    result = { agentId: "agent-fixture", model: { id: "fixture" } };
  } else if (request.method === "start" || request.method === "summarize") {
    result = { runId: "run-fixture" };
  }
  process.stdout.write(JSON.stringify({ type: "response", id: request.id, ok: true, result }) + "\\n");
  if (${exitAfterStart} && request.method === "start") {
    setImmediate(() => process.exit(9));
    return;
  }
  if (request.method === "start") {
    for (const event of [
      { type: "delta", requestId: request.id, runId: "run-fixture", update: { type: "text-delta", text: "hi" } },
      { type: "message", requestId: request.id, runId: "run-fixture", message: {
        type: "assistant", agent_id: "agent-fixture", run_id: "run-fixture",
        message: { role: "assistant", content: [{ type: "text", text: "hi" }] },
      } },
      { type: "result", requestId: request.id, runId: "run-fixture", result: {
        id: "run-fixture", status: "finished", result: "hi",
      } },
    ]) {
      process.stdout.write(JSON.stringify({ type: "event", event }) + "\\n");
    }
  }
});
`,
    "utf8",
  );
  return { directory, path };
}

function makeDelayedMethodFixture(
  method: "initialize" | "start" | "reload" | "steer",
  delayMs: number,
): {
  directory: string;
  path: string;
} {
  const directory = mkdtempSync(join(tmpdir(), "poracode-cursor-sdk-client-delayed-"));
  tempDirectories.push(directory);
  const path = join(directory, "worker.mjs");
  writeFileSync(
    path,
    `
import { createInterface } from "node:readline";
process.stdout.write(
  JSON.stringify({ type: "ready", protocolVersion: ${CURSOR_SDK_WORKER_PROTOCOL_VERSION} }) + "\\n",
);
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", (line) => {
  const request = JSON.parse(line);
  const result = request.method === "initialize"
    ? { agentId: "agent-fixture", model: { id: "fixture" } }
    : request.method === "start"
      ? { runId: "late-run" }
      : request.method === "steer" ? "complete_delivered" : {};
  const respond = () => process.stdout.write(
    JSON.stringify({ type: "response", id: request.id, ok: true, result }) + "\\n"
  );
  if (request.method === ${JSON.stringify(method)}) setTimeout(respond, ${delayMs});
  else respond();
});
`,
    "utf8",
  );
  return { directory, path };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for client event.");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

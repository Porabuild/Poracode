import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  intentToState,
  type AgentEventDelivery,
  type AgentEventEnvelope,
} from "@/shared/contracts";
import { WslBridgeServer } from "./index";
import { NATIVE_BRIDGE_VERSION } from "./nativeLaunch";
import { WSLEXEC_BINARY_NAME } from "../wslexec/protocol";

/**
 * The bridge manager talks to wsl.exe and the user's distro, so all real I/O
 * is replaced with stubs. We assert that:
 *   - the boot line resolves `ensureBridge` with the loopback URL
 *   - subsequent JSONL `event` lines are forwarded to the dispatcher
 *   - malformed envelopes are dropped (and reported via onError)
 *   - concurrent ensureBridge calls share the same in-flight promise
 *   - dispose terminates the child and rejects any future ensureBridge
 */

const tempDirs: string[] = [];

function makeHelpersDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "lc-bridge-helpers-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, "wslexec", "linux-x64"), { recursive: true });
  writeFileSync(join(dir, "wslexec", "linux-x64", WSLEXEC_BINARY_NAME), "fixture native binary");
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

class FakeChild extends EventEmitter {
  // Pid is left undefined so that `terminateChildProcessTree` becomes a
  // no-op in tests — we cover real OS termination elsewhere and only care
  // about the manager's bookkeeping here.
  readonly pid: number | undefined = undefined;
  readonly stdout = new EventEmitter();
}

/**
 * Build a stubbed bridge that emits its boot line on the next tick after
 * spawn(), so the manager's `attachLineSplitter` listener is guaranteed to
 * be wired before the data arrives.
 */
function makeStubbedManager(opts: {
  helpersDir: string;
  onEvent: (event: AgentEventDelivery) => void;
  onError?: (message: string, error?: unknown) => void;
  hasLiveSession?: (distro: string) => boolean;
  bootPort?: number;
  child?: FakeChild;
  childFactory?: () => FakeChild;
  autoBoot?: (spawnCount: number) => boolean;
  spawnsRef?: { count: number };
  onSpawn?: (
    opts: Parameters<NonNullable<ConstructorParameters<typeof WslBridgeServer>[0]["spawn"]>>[0],
  ) => void;
}): { manager: WslBridgeServer; child: FakeChild; children: FakeChild[] } {
  const child = opts.child ?? new FakeChild();
  const children: FakeChild[] = [];
  const bootPort = opts.bootPort ?? 54321;
  const managerOpts: ConstructorParameters<typeof WslBridgeServer>[0] = {
    helpersDir: opts.helpersDir,
    onEvent: opts.onEvent,
    secret: "topsecret",
    protocolVersion: 1,
    probeArch: async () => "x64",
    deploy: () => ({ linuxBaseDir: "/home/me/.poracode" }),
    spawn: (childOpts) => {
      const spawnedChild = opts.childFactory?.() ?? child;
      children.push(spawnedChild);
      opts.onSpawn?.(childOpts);
      if (opts.spawnsRef) opts.spawnsRef.count += 1;
      // Emit boot AFTER spawn returns so attachLineSplitter has wired the
      // listener — without this the listener would miss the chunk.
      if (!opts.autoBoot || opts.autoBoot(children.length)) {
        setImmediate(() => {
          spawnedChild.stdout.emit(
            "data",
            Buffer.from(
              JSON.stringify({ type: "boot", port: bootPort, version: NATIVE_BRIDGE_VERSION }) +
                "\n",
            ),
          );
        });
      }
      return spawnedChild as never;
    },
  };
  if (opts.onError) managerOpts.onError = opts.onError;
  if (opts.hasLiveSession) managerOpts.hasLiveSession = opts.hasLiveSession;
  return { manager: new WslBridgeServer(managerOpts), child, children };
}

function makeEnvelope(overrides: Partial<AgentEventEnvelope> = {}): AgentEventEnvelope {
  return {
    protocolVersion: 1,
    agentKind: "claude",
    pluginVersion: "1.0.0",
    threadId: "thread-1",
    ts: Date.now(),
    intent: "session.started",
    ...overrides,
  } as AgentEventEnvelope;
}

function nativeEvent(envelope: AgentEventEnvelope): object {
  return { type: "event", payload: envelope, change: intentToState(envelope.intent) };
}

describe("WslBridgeServer", () => {
  it("ends the Linux parent pipe on idle release and cancels the kill fallback on exit", async () => {
    vi.useFakeTimers({
      toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"],
    });
    const child = Object.assign(new FakeChild(), { stdin: new PassThrough() });
    const { manager } = makeStubbedManager({
      helpersDir: makeHelpersDir(),
      onEvent: vi.fn<(event: AgentEventDelivery) => void>(),
      child,
    });
    await manager.ensureBridge("Ubuntu");
    expect(child.stdin.writableEnded).toBe(false);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(child.stdin.writableEnded).toBe(true);
    expect(vi.getTimerCount()).toBe(2);
    child.emit("exit", 0);
    expect(vi.getTimerCount()).toBe(1);
    await manager.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("releases idle bridges per distro and restarts them only on demand", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const { manager, children } = makeStubbedManager({
      helpersDir: makeHelpersDir(),
      onEvent: vi.fn<(event: AgentEventDelivery) => void>(),
      childFactory: () => new FakeChild(),
      hasLiveSession: (distro) => distro === "Debian",
    });
    await manager.ensureBridge("Ubuntu");
    await manager.ensureBridge("Debian");
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await manager.ensureBridge("Debian");
    expect(children).toHaveLength(2);
    await manager.ensureBridge("Ubuntu");
    expect(children).toHaveLength(3);
    children[0]!.emit("exit", 0);
    await manager.dispose();
  });

  it("keeps loaded sessions leased and starts a fresh idle grace period after they close", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    let loaded = true;
    const { manager, children } = makeStubbedManager({
      helpersDir: makeHelpersDir(),
      onEvent: vi.fn<(event: AgentEventDelivery) => void>(),
      childFactory: () => new FakeChild(),
      hasLiveSession: () => loaded,
    });
    await manager.ensureBridge("Ubuntu");
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(children).toHaveLength(1);
    loaded = false;
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(children).toHaveLength(1);
    await manager.ensureBridge("Ubuntu");
    expect(children).toHaveLength(2);
    await manager.dispose();
  });

  it("resolves ensureBridge once the child emits a boot line", async () => {
    const helpersDir = makeHelpersDir();
    const events: AgentEventDelivery[] = [];
    const { manager, child } = makeStubbedManager({
      helpersDir,
      onEvent: (envelope) => events.push(envelope),
    });

    const handle = await manager.ensureBridge("Ubuntu");
    expect(handle).toEqual({
      baseUrl: "http://127.0.0.1:54321",
      hookUrl: "http://127.0.0.1:54321/v1/agent-event",
      secret: "topsecret",
    });

    const envelope = makeEnvelope({ intent: "session.needs_reply" });
    const native = nativeEvent(envelope) as {
      type: string;
      payload: Record<string, unknown>;
      change: unknown;
    };
    native.payload.change = { status: "error", attention: "error" };
    native.change = { status: "needs_reply", attention: "needs_reply" };
    child.stdout.emit("data", Buffer.from(JSON.stringify(native) + "\n"));
    expect(events).toHaveLength(1);
    expect(events[0]?.envelope.intent).toBe("session.needs_reply");
    expect(events[0]?.change).toEqual({ status: "needs_reply", attention: "needs_reply" });

    await manager.dispose();
    // After dispose, ensureBridge should refuse to start a new bridge.
    const reentry = await manager.ensureBridge("Ubuntu");
    expect(reentry).toBeUndefined();
  });

  it("returns the cached handle on subsequent ensureBridge calls", async () => {
    const helpersDir = makeHelpersDir();
    const spawnsRef = { count: 0 };
    const { manager } = makeStubbedManager({
      helpersDir,
      onEvent: () => undefined,
      spawnsRef,
      bootPort: 1,
    });

    const first = await manager.ensureBridge("Ubuntu");
    const second = await manager.ensureBridge("Ubuntu");
    expect(spawnsRef.count).toBe(1);
    expect(first?.hookUrl).toBe("http://127.0.0.1:1/v1/agent-event");
    expect(first?.baseUrl).toBe("http://127.0.0.1:1");
    expect(second?.hookUrl).toBe("http://127.0.0.1:1/v1/agent-event");

    await manager.dispose();
  });

  it("releases and restarts a bridge after an intentional exit", async () => {
    const helpersDir = makeHelpersDir();
    const { manager, children } = makeStubbedManager({
      helpersDir,
      onEvent: () => undefined,
      childFactory: () => new FakeChild(),
    });

    await manager.ensureBridge("Ubuntu");
    manager.releaseBridge("Ubuntu");
    children[0]!.emit("exit", 0, null);
    await manager.ensureBridge("Ubuntu");

    expect(children).toHaveLength(2);
    await manager.dispose();
  });

  it("releases a bridge that is still booting", async () => {
    const helpersDir = makeHelpersDir();
    const { manager, children } = makeStubbedManager({
      helpersDir,
      onEvent: () => undefined,
      childFactory: () => new FakeChild(),
      autoBoot: (spawnCount) => spawnCount > 1,
    });

    const firstBoot = manager.ensureBridge("Ubuntu");
    await vi.waitFor(() => expect(children).toHaveLength(1));
    manager.releaseBridge("Ubuntu");
    children[0]!.stdout.emit(
      "data",
      Buffer.from(
        JSON.stringify({ type: "boot", port: 54001, version: NATIVE_BRIDGE_VERSION }) + "\n",
      ),
    );
    await firstBoot;
    await manager.ensureBridge("Ubuntu");

    expect(children).toHaveLength(2);
    await manager.dispose();
  });

  it("does not respawn or dispatch hooks when a released bridge reports a stale boot", async () => {
    const onEvent = vi.fn<(event: AgentEventDelivery) => void>();
    const { manager, children } = makeStubbedManager({
      helpersDir: makeHelpersDir(),
      onEvent,
      childFactory: () => new FakeChild(),
      autoBoot: () => false,
    });

    const starting = manager.ensureBridge("Ubuntu");
    await vi.waitFor(() => expect(children).toHaveLength(1));
    manager.releaseBridge("Ubuntu");
    children[0]!.stdout.emit(
      "data",
      Buffer.from(JSON.stringify({ type: "boot", port: 54001, version: "2.9.0" }) + "\n"),
    );
    children[0]!.stdout.emit(
      "data",
      Buffer.from(JSON.stringify(nativeEvent(makeEnvelope())) + "\n"),
    );

    await expect(starting).resolves.toBeUndefined();
    expect(children).toHaveLength(1);
    expect(onEvent).not.toHaveBeenCalled();
    await manager.dispose();
  });

  it("forwards Browser MCP upstream env into the in-WSL bridge", async () => {
    const oldUrl = process.env.PORACODE_BROWSER_MCP_URL;
    const oldToken = process.env.PORACODE_BROWSER_MCP_TOKEN;
    process.env.PORACODE_BROWSER_MCP_URL = "http://127.0.0.1:65093";
    process.env.PORACODE_BROWSER_MCP_TOKEN = "browser-token";
    const helpersDir = makeHelpersDir();
    let capturedEnv: Record<string, string> | undefined;
    let capturedArgv: string[] | undefined;
    try {
      const { manager } = makeStubbedManager({
        helpersDir,
        onEvent: () => undefined,
        onSpawn: (opts) => {
          capturedEnv = opts.env;
          capturedArgv = opts.argv;
        },
      });

      await manager.ensureBridge("Ubuntu");

      expect(capturedEnv).toMatchObject({
        PORACODE_BROWSER_MCP_URL: "http://127.0.0.1:65093",
        PORACODE_BROWSER_MCP_TOKEN: "browser-token",
      });
      expect(capturedArgv).toEqual(["/home/me/.poracode/wslexec/poracode-wslexec", "--bridge-v1"]);
    } finally {
      if (oldUrl === undefined) {
        delete process.env.PORACODE_BROWSER_MCP_URL;
      } else {
        process.env.PORACODE_BROWSER_MCP_URL = oldUrl;
      }
      if (oldToken === undefined) {
        delete process.env.PORACODE_BROWSER_MCP_TOKEN;
      } else {
        process.env.PORACODE_BROWSER_MCP_TOKEN = oldToken;
      }
    }
  });

  it("returns undefined when no node runtime is available in the distro", async () => {
    const helpersDir = makeHelpersDir();
    const manager = new WslBridgeServer({
      helpersDir,
      onEvent: () => undefined,
      secret: "s",
      protocolVersion: 1,
      probeArch: async () => null,
      deploy: () => ({ linuxBaseDir: "/h/.poracode" }),
      spawn: () => {
        throw new Error("should not spawn");
      },
    });
    const handle = await manager.ensureBridge("Ubuntu");
    expect(handle).toBeUndefined();
  });

  it("returns undefined when deploy fails (e.g. UNC path unreachable)", async () => {
    const helpersDir = makeHelpersDir();
    const manager = new WslBridgeServer({
      helpersDir,
      onEvent: () => undefined,
      secret: "s",
      protocolVersion: 1,
      probeArch: async () => "x64",
      deploy: () => null,
      spawn: () => {
        throw new Error("should not spawn");
      },
    });
    const handle = await manager.ensureBridge("Ubuntu");
    expect(handle).toBeUndefined();
  });

  it("drops malformed event payloads and reports via onError", async () => {
    const helpersDir = makeHelpersDir();
    const events: AgentEventDelivery[] = [];
    const errors: string[] = [];
    const { manager, child } = makeStubbedManager({
      helpersDir,
      onEvent: (envelope) => events.push(envelope),
      onError: (message) => errors.push(message),
    });

    await manager.ensureBridge("Ubuntu");

    child.stdout.emit(
      "data",
      Buffer.from(
        JSON.stringify({ type: "event", payload: { agentKind: "claude" } /* missing fields */ }) +
          "\n",
      ),
    );
    expect(events).toHaveLength(0);
    expect(errors.some((message) => message.includes("malformed envelope"))).toBe(true);

    await manager.dispose();
  });

  it("rejects ensureBridge when the bridge exits before booting", async () => {
    const helpersDir = makeHelpersDir();
    const child = new FakeChild();
    const manager = new WslBridgeServer({
      helpersDir,
      onEvent: () => undefined,
      onError: () => undefined,
      secret: "s",
      protocolVersion: 1,
      probeArch: async () => "x64",
      deploy: () => ({ linuxBaseDir: "/h/.poracode" }),
      spawn: () => {
        // Schedule the early exit AFTER spawn returns so the manager has
        // already attached its `once("exit")` handler.
        setImmediate(() => child.emit("exit", 1, null));
        return child as never;
      },
    });

    const handle = await manager.ensureBridge("Ubuntu");
    expect(handle).toBeUndefined();
  });

  it("restages and respawns once when the native bridge reports a stale version", async () => {
    const helpersDir = makeHelpersDir();
    const children: FakeChild[] = [];
    const versions = ["2.9.0", NATIVE_BRIDGE_VERSION];
    let deployments = 0;
    const manager = new WslBridgeServer({
      helpersDir,
      onEvent: () => undefined,
      onError: () => undefined,
      secret: "s",
      protocolVersion: 1,
      probeArch: async () => "x64",
      deploy: () => {
        deployments += 1;
        return { linuxBaseDir: "/h/.poracode" };
      },
      spawn: () => {
        const child = new FakeChild();
        const version = versions[children.length] ?? NATIVE_BRIDGE_VERSION;
        children.push(child);
        setImmediate(() => {
          child.stdout.emit(
            "data",
            Buffer.from(
              JSON.stringify({ type: "boot", port: 9000 + children.length, version }) + "\n",
            ),
          );
        });
        return child as never;
      },
    });

    const handle = await manager.ensureBridge("Ubuntu");
    expect(children).toHaveLength(2);
    expect(deployments).toBe(2);
    expect(handle?.hookUrl).toBe("http://127.0.0.1:9002/v1/agent-event");

    await manager.dispose();
  });

  it("fails closed after one retry for a wrong native version and suppresses its events", async () => {
    const events: AgentEventDelivery[] = [];
    const errors: string[] = [];
    const children: FakeChild[] = [];
    const manager = new WslBridgeServer({
      helpersDir: makeHelpersDir(),
      onEvent: (event) => events.push(event),
      onError: (message) => errors.push(message),
      secret: "s",
      protocolVersion: 1,
      probeArch: async () => "x64",
      deploy: () => ({ linuxBaseDir: "/h/.poracode" }),
      spawn: () => {
        const child = new FakeChild();
        children.push(child);
        setImmediate(() => {
          child.stdout.emit(
            "data",
            Buffer.from(
              `${JSON.stringify({ type: "boot", port: 43000, version: "wrong" })}\n${JSON.stringify(nativeEvent(makeEnvelope()))}\n`,
            ),
          );
        });
        return child as never;
      },
    });

    await expect(manager.ensureBridge("Ubuntu")).resolves.toBeUndefined();
    expect(children).toHaveLength(2);
    expect(events).toEqual([]);
    expect(errors.some((message) => message.includes("version mismatch"))).toBe(true);
    await manager.dispose();
  });

  it("ships native bridge protocol version 3.0.0", () => {
    expect(NATIVE_BRIDGE_VERSION).toBe("3.0.0");
  });

  it("does not respawn when booted native version matches", async () => {
    const helpersDir = makeHelpersDir();

    const children: FakeChild[] = [];
    const manager = new WslBridgeServer({
      helpersDir,
      onEvent: () => undefined,
      onError: () => undefined,
      secret: "s",
      protocolVersion: 1,
      probeArch: async () => "x64",
      deploy: () => ({ linuxBaseDir: "/h/.poracode" }),
      spawn: () => {
        const child = new FakeChild();
        children.push(child);
        setImmediate(() => {
          child.stdout.emit(
            "data",
            Buffer.from(
              JSON.stringify({ type: "boot", port: 42000, version: NATIVE_BRIDGE_VERSION }) + "\n",
            ),
          );
        });
        return child as never;
      },
    });

    const handle = await manager.ensureBridge("Ubuntu");
    expect(children).toHaveLength(1);
    expect(handle?.hookUrl).toBe("http://127.0.0.1:42000/v1/agent-event");

    await manager.dispose();
  });
});

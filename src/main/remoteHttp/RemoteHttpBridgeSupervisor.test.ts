import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MessagePortMain } from "electron";
import {
  REMOTE_HTTP_BRIDGE_PORT_CHANNEL,
  REMOTE_HTTP_BRIDGE_VERSION,
  REMOTE_HTTP_MAX_ACTIVE_REQUESTS,
  REMOTE_HTTP_MAX_ACTIVE_REQUESTS_PER_WINDOW,
  type RemoteHttpBridgeOpenRequest,
} from "@/shared/remote/httpBridgeProtocol";
import { IPC_WINDOW_CHANNELS } from "@/shared/ipc/channels";
import {
  RemoteHttpBridgeSupervisor,
  type RemoteHttpBridgeChildProcessLike,
  type RemoteHttpBridgeRendererTarget,
} from "./RemoteHttpBridgeSupervisor";

vi.mock("electron", () => ({
  MessageChannelMain: class {
    port1 = createMockPort();
    port2 = createMockPort();
  },
}));

interface MockPort {
  postMessage: ReturnType<typeof vi.fn<(message: unknown) => void>>;
  close: ReturnType<typeof vi.fn<() => void>>;
  start: ReturnType<typeof vi.fn<() => void>>;
  on: (event: string, listener: (...args: never[]) => void) => void;
  off: (event: string, listener: (...args: never[]) => void) => void;
  emitMessage: (data: unknown) => void;
  emitClose: () => void;
}

function createMockPort(): MockPort {
  const messageListeners = new Set<(event: { data: unknown }) => void>();
  const closeListeners = new Set<() => void>();
  return {
    postMessage: vi.fn<(message: unknown) => void>(),
    close: vi.fn<() => void>(),
    start: vi.fn<() => void>(),
    on(event: string, listener: (...args: never[]) => void) {
      if (event === "message") {
        messageListeners.add(listener as unknown as (event: { data: unknown }) => void);
      } else if (event === "close") {
        closeListeners.add(listener as unknown as () => void);
      }
    },
    off(event: string, listener: (...args: never[]) => void) {
      if (event === "message") {
        messageListeners.delete(listener as unknown as (event: { data: unknown }) => void);
      } else if (event === "close") {
        closeListeners.delete(listener as unknown as () => void);
      }
    },
    emitMessage(data: unknown) {
      for (const listener of [...messageListeners]) listener({ data });
    },
    emitClose() {
      for (const listener of [...closeListeners]) listener();
    },
  };
}

interface PostedMessage {
  readonly channel: string;
  readonly message: unknown;
  readonly transfer: readonly unknown[];
}

interface TestTarget extends RemoteHttpBridgeRendererTarget {
  readonly posted: PostedMessage[];
  destroyed: boolean;
  throwOnPost: boolean;
}

function createTarget(id = 10): TestTarget {
  const target: TestTarget = {
    id,
    posted: [],
    destroyed: false,
    throwOnPost: false,
    isDestroyed: () => target.destroyed,
    postMessage: (channel, message, transfer) => {
      if (target.throwOnPost) throw new Error("Object has been destroyed");
      target.posted.push({ channel, message, transfer });
    },
  };
  return target;
}

function postedKinds(child: FakeHostdProcess, kind: string): unknown[] {
  return child.posted.filter((message) => (message as { kind?: string }).kind === kind);
}

class FakeHostdProcess implements RemoteHttpBridgeChildProcessLike {
  readonly pid: number | undefined;
  readonly stdin: PassThrough;
  readonly stdout: PassThrough;
  killed = false;
  readonly posted: unknown[] = [];

  private readonly spawnListeners: Array<() => void> = [];
  private readonly exitListeners: Array<(code: number | null) => void> = [];
  private readonly errorListeners: Array<(error: Error) => void> = [];
  private stdinBuffer = "";

  constructor(pid: number | undefined) {
    this.pid = pid;
    this.stdin = new PassThrough();
    this.stdout = new PassThrough();
    this.stdin.on("data", (chunk: Buffer | string) => {
      this.stdinBuffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      let newlineIndex = this.stdinBuffer.indexOf("\n");
      while (newlineIndex !== -1) {
        const line = this.stdinBuffer.slice(0, newlineIndex).trim();
        this.stdinBuffer = this.stdinBuffer.slice(newlineIndex + 1);
        if (line.length > 0) {
          this.posted.push(JSON.parse(line));
        }
        newlineIndex = this.stdinBuffer.indexOf("\n");
      }
    });
    if (pid !== undefined) {
      this.emitReady();
    }
  }

  kill(): boolean {
    this.killed = true;
    return true;
  }

  once(event: "spawn", listener: () => void): unknown {
    if (event === "spawn") this.spawnListeners.push(listener);
    return this;
  }

  on(event: "spawn" | "exit" | "error", listener: never): unknown {
    if (event === "spawn") this.spawnListeners.push(listener as () => void);
    if (event === "exit") this.exitListeners.push(listener as (code: number | null) => void);
    if (event === "error") this.errorListeners.push(listener as (error: Error) => void);
    return this;
  }

  off(event: "spawn" | "exit" | "error", listener: (...args: unknown[]) => void): unknown {
    const remove = <T>(list: T[]) => {
      const index = list.indexOf(listener as unknown as T);
      if (index >= 0) list.splice(index, 1);
    };
    if (event === "spawn") remove(this.spawnListeners);
    if (event === "exit") remove(this.exitListeners);
    if (event === "error") remove(this.errorListeners);
    return this;
  }

  emitReady(): void {
    this.stdout.write(`${JSON.stringify({ v: REMOTE_HTTP_BRIDGE_VERSION, kind: "ready" })}\n`);
  }

  emitSpawn(): void {
    for (const listener of [...this.spawnListeners]) listener();
    this.emitReady();
  }

  emitExit(code: number | null): void {
    for (const listener of [...this.exitListeners]) listener(code);
  }

  emitMessage(message: unknown): void {
    this.stdout.write(`${JSON.stringify(message)}\n`);
  }
}

function request(
  overrides: Partial<RemoteHttpBridgeOpenRequest> = {},
): RemoteHttpBridgeOpenRequest {
  return {
    requestId: crypto.randomUUID(),
    url: "https://remote.example.test/api",
    method: "GET",
    headers: {},
    hasBody: false,
    bodyBytes: 0,
    ...overrides,
  };
}

function createHarness(
  options: {
    readonly pidForFork?: (index: number) => number | undefined;
    readonly spawnTimeoutMs?: number;
    readonly portLingerMs?: number;
    readonly createChannel?: () => { port1: MessagePortMain; port2: MessagePortMain };
  } = {},
) {
  const forks: FakeHostdProcess[] = [];
  const channelPorts: Array<{ port1: MockPort; port2: MockPort }> = [];
  const settled: unknown[] = [];
  const pidForFork = options.pidForFork ?? (() => 4242);
  let forkIndex = 0;
  const supervisor = new RemoteHttpBridgeSupervisor({
    hostdPath: "/tmp/poracode-hostd",
    ...(options.spawnTimeoutMs !== undefined ? { spawnTimeoutMs: options.spawnTimeoutMs } : {}),
    ...(options.portLingerMs !== undefined ? { portLingerMs: options.portLingerMs } : {}),
    spawnHostd: () => {
      const child = new FakeHostdProcess(pidForFork(forkIndex));
      forkIndex += 1;
      forks.push(child);
      return child;
    },
    createChannel:
      options.createChannel ??
      (() => {
        const pair = {
          port1: createMockPort(),
          port2: createMockPort(),
        };
        channelPorts.push(pair);
        return pair as unknown as { port1: MessagePortMain; port2: MessagePortMain };
      }),
    onSettled: (message) => settled.push(message),
  });
  return { supervisor, forks, channelPorts, settled };
}

describe("RemoteHttpBridgeSupervisor", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("retires an idle hostd bridge and starts a fresh generation for the next request", async () => {
    vi.useFakeTimers();
    const { supervisor, forks } = createHarness();
    const target = createTarget();
    const first = request();
    await supervisor.open(target, first);
    forks[0]!.emitMessage({
      v: REMOTE_HTTP_BRIDGE_VERSION,
      kind: "settled",
      generation: 1,
      requestId: first.requestId,
      outcome: "completed",
      receivedBytes: 0,
      sentBytes: 0,
    });
    await vi.advanceTimersByTimeAsync(59_999);
    expect(forks[0]!.killed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(forks[0]!.killed).toBe(true);
    expect(supervisor.generation).toBe(0);
    await expect(supervisor.open(target, request())).resolves.toEqual({ generation: 2 });
    supervisor.shutdown();
  });

  it("keeps requests alive when they start just before an idle deadline", async () => {
    vi.useFakeTimers();
    const { supervisor, forks } = createHarness();
    const target = createTarget();
    const first = request();
    await supervisor.open(target, first);
    supervisor.cancel(target.id, first.requestId);
    forks[0]!.emitMessage({
      v: REMOTE_HTTP_BRIDGE_VERSION,
      kind: "settled",
      generation: 1,
      requestId: first.requestId,
      outcome: "cancelled",
      receivedBytes: 0,
      sentBytes: 0,
    });
    await vi.advanceTimersByTimeAsync(59_999);
    await supervisor.open(target, request());
    await vi.advanceTimersByTimeAsync(60_001);
    expect(forks[0]!.killed).toBe(false);
    expect(supervisor.localStats().activeRequests).toBe(1);
    supervisor.shutdown();
  });

  it("retires a child whose final reservation was cancelled while spawning", async () => {
    vi.useFakeTimers();
    const { supervisor, forks } = createHarness({ pidForFork: () => undefined });
    const target = createTarget();
    const first = request();
    const pending = supervisor.open(target, first).catch((error: unknown) => error);
    supervisor.cancel(target.id, first.requestId);
    forks[0]!.emitSpawn();
    await expect(pending).resolves.toMatchObject({
      message: "The remote request was retired before it could start.",
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(forks[0]!.killed).toBe(true);
    expect(supervisor.generation).toBe(0);
  });

  it("lazily spawns one hostd bridge, transfers renderer port2, and carries no body bytes in open", async () => {
    const { supervisor, forks, channelPorts } = createHarness();
    const target = createTarget();

    const first = await supervisor.open(target, request({ requestId: crypto.randomUUID() }));
    const second = await supervisor.open(target, request({ requestId: crypto.randomUUID() }));

    expect(forks).toHaveLength(1);
    expect(first.generation).toBe(1);
    expect(second.generation).toBe(1);
    expect(supervisor.localStats()).toMatchObject({
      activeRequests: 2,
      openedRequests: 2,
      utilityStarts: 1,
      generation: 1,
    });
    for (const [index, posted] of target.posted.entries()) {
      expect(posted.channel).toBe(IPC_WINDOW_CHANNELS.remoteHttpBridgePort);
      expect(posted.message).toMatchObject({
        channel: REMOTE_HTTP_BRIDGE_PORT_CHANNEL,
        v: REMOTE_HTTP_BRIDGE_VERSION,
        generation: 1,
      });
      expect(posted.transfer).toEqual([channelPorts[index]!.port2]);
    }
    for (const message of forks[0]!.posted) {
      expect(message).toMatchObject({ kind: "open", generation: 1, senderId: target.id });
      const descriptor = message as Record<string, unknown>;
      expect(descriptor).not.toHaveProperty("body");
      expect(descriptor).not.toHaveProperty("bodyBase64");
    }
  });

  it("relays port1 upload/credit/cancel frames and decodes base64 chunks into exact-length Uint8Arrays", async () => {
    const { supervisor, forks, channelPorts } = createHarness({ portLingerMs: 10 });
    const target = createTarget();
    const open = request({
      requestId: crypto.randomUUID(),
      method: "POST",
      hasBody: true,
      bodyBytes: 4,
    });
    await supervisor.open(target, open);
    const port1 = channelPorts[0]!.port1;

    const uploadBytes = new Uint8Array([1, 2, 3, 4]);
    port1.emitMessage({
      v: REMOTE_HTTP_BRIDGE_VERSION,
      kind: "upload-chunk",
      requestId: open.requestId,
      data: uploadBytes,
    });
    port1.emitMessage({
      v: REMOTE_HTTP_BRIDGE_VERSION,
      kind: "upload-end",
      requestId: open.requestId,
    });
    port1.emitMessage({
      v: REMOTE_HTTP_BRIDGE_VERSION,
      kind: "credit",
      requestId: open.requestId,
      bytes: 1024,
    });

    expect(postedKinds(forks[0]!, "upload-chunk")).toEqual([
      {
        v: REMOTE_HTTP_BRIDGE_VERSION,
        kind: "upload-chunk",
        requestId: open.requestId,
        dataBase64: Buffer.from(uploadBytes).toString("base64"),
      },
    ]);
    expect(postedKinds(forks[0]!, "upload-end")).toEqual([
      { v: REMOTE_HTTP_BRIDGE_VERSION, kind: "upload-end", requestId: open.requestId },
    ]);
    expect(postedKinds(forks[0]!, "credit")).toEqual([
      { v: REMOTE_HTTP_BRIDGE_VERSION, kind: "credit", requestId: open.requestId, bytes: 1024 },
    ]);

    const responseBytes = new Uint8Array([9, 8, 7]);
    forks[0]!.emitMessage({
      v: REMOTE_HTTP_BRIDGE_VERSION,
      kind: "head",
      requestId: open.requestId,
      generation: 1,
      status: 200,
      statusText: "OK",
      headers: [["content-type", "application/octet-stream"]],
    });
    forks[0]!.emitMessage({
      v: REMOTE_HTTP_BRIDGE_VERSION,
      kind: "chunk",
      requestId: open.requestId,
      generation: 1,
      dataBase64: Buffer.from(responseBytes).toString("base64"),
    });
    forks[0]!.emitMessage({
      v: REMOTE_HTTP_BRIDGE_VERSION,
      kind: "end",
      requestId: open.requestId,
      generation: 1,
    });

    expect(port1.postMessage).toHaveBeenCalledTimes(3);
    const chunkCall = port1.postMessage.mock.calls[1]![0] as {
      kind: string;
      data: Uint8Array;
    };
    expect(chunkCall.kind).toBe("chunk");
    expect([...chunkCall.data]).toEqual([9, 8, 7]);
    expect(chunkCall.data.byteOffset).toBe(0);
    expect(chunkCall.data.buffer.byteLength).toBe(3);

    await vi.waitFor(() => expect(port1.close).toHaveBeenCalledTimes(1));
  });

  it("refuses duplicate request ids and per-window admission overruns", async () => {
    const { supervisor, channelPorts } = createHarness();
    const target = createTarget();
    const sharedId = crypto.randomUUID();
    await supervisor.open(target, request({ requestId: sharedId }));

    await expect(supervisor.open(target, request({ requestId: sharedId }))).rejects.toThrow(
      "already active",
    );

    for (let index = 1; index < REMOTE_HTTP_MAX_ACTIVE_REQUESTS_PER_WINDOW; index += 1) {
      await supervisor.open(target, request({ requestId: crypto.randomUUID() }));
    }
    await expect(
      supervisor.open(target, request({ requestId: crypto.randomUUID() })),
    ).resolves.toEqual({ generation: 1 });
    expect(channelPorts.at(-1)!.port1.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ code: "overloaded", generation: 1, kind: "error" }),
    );
  });

  it("releases capacity when hostd settles a request", async () => {
    const { supervisor, forks, settled } = createHarness();
    const target = createTarget();
    const open = request({ requestId: crypto.randomUUID() });
    await supervisor.open(target, open);
    expect(supervisor.localStats().activeRequests).toBe(1);

    forks[0]!.emitMessage({
      v: REMOTE_HTTP_BRIDGE_VERSION,
      kind: "settled",
      generation: 1,
      requestId: open.requestId,
      outcome: "completed",
      receivedBytes: 12,
      sentBytes: 12,
    });

    expect(supervisor.localStats().activeRequests).toBe(0);
    expect(settled).toEqual([
      expect.objectContaining({ requestId: open.requestId, outcome: "completed" }),
    ]);
  });

  it("fences generations across a hostd crash and starts a fresh one", async () => {
    const { supervisor, forks } = createHarness();
    const target = createTarget();
    await supervisor.open(target, request({ requestId: crypto.randomUUID() }));

    forks[0]!.emitExit(1);
    expect(supervisor.localStats()).toMatchObject({ activeRequests: 0, generation: 0 });

    const result = await supervisor.open(target, request({ requestId: crypto.randomUUID() }));
    expect(result.generation).toBe(2);
    expect(forks).toHaveLength(2);
    expect(forks[0]!.killed).toBe(false);
  });

  it("scopes cancel to the owning window and forwards it to hostd", async () => {
    const { supervisor, forks } = createHarness();
    const owner = createTarget(10);
    const stranger = createTarget(11);
    const open = request({ requestId: crypto.randomUUID() });
    await supervisor.open(owner, open);

    supervisor.cancel(stranger.id, open.requestId);
    expect(forks[0]!.posted).toHaveLength(1);

    supervisor.cancel(owner.id, open.requestId);
    expect(forks[0]!.posted.at(-1)).toMatchObject({
      kind: "cancel",
      requestId: open.requestId,
      generation: 1,
    });
  });

  it("aborts a window's requests on lifecycle events", async () => {
    const { supervisor, forks } = createHarness();
    const listeners = new Map<string, (...args: never[]) => void>();
    const contents = {
      id: 21,
      on(event: string, listener: (...args: never[]) => void) {
        listeners.set(event, listener);
        return contents;
      },
    };
    supervisor.watchWebContents(contents);
    const open = request({ requestId: crypto.randomUUID() });
    await supervisor.open(createTarget(contents.id), open);

    listeners.get("did-start-navigation")!({ isMainFrame: true, isSameDocument: true } as never);
    expect(supervisor.localStats().activeRequests).toBe(1);

    listeners.get("did-start-navigation")!({ isMainFrame: true, isSameDocument: false } as never);
    expect(supervisor.localStats().activeRequests).toBe(0);
    expect(forks[0]!.posted.at(-1)).toMatchObject({ kind: "abort-window", senderId: contents.id });

    await supervisor.open(createTarget(contents.id), request({ requestId: crypto.randomUUID() }));
    listeners.get("destroyed")!();
    expect(supervisor.localStats().activeRequests).toBe(0);
  });

  it("rejects a destroyed target before spawning", async () => {
    const { supervisor, forks } = createHarness();
    const target = { ...createTarget(), isDestroyed: () => true };
    await expect(supervisor.open(target, request())).rejects.toThrow("window is gone");
    expect(forks).toHaveLength(0);
  });

  it("queries payload-free hostd stats and shuts hostd down", async () => {
    const { supervisor, forks } = createHarness();
    await supervisor.open(createTarget(), request({ requestId: crypto.randomUUID() }));
    const query = supervisor.queryStats();
    const queryMessage = forks[0]!.posted.at(-1) as { kind: string; queryId: number };
    expect(queryMessage.kind).toBe("stats-query");

    forks[0]!.emitMessage({
      v: REMOTE_HTTP_BRIDGE_VERSION,
      kind: "stats-reply",
      generation: 1,
      queryId: queryMessage.queryId,
      stats: { ...RemoteHttpBridgeSupervisor.emptyStats(), downloadedBytes: 42 },
    });
    await expect(query).resolves.toMatchObject({ downloadedBytes: 42 });

    supervisor.shutdown();
    expect(forks[0]!.killed).toBe(true);
    expect(forks[0]!.posted.at(-1)).toMatchObject({ kind: "abort-all" });
  });

  it("kills a child that misses the spawn deadline, never publishes a late spawn, and retries fresh", async () => {
    const { supervisor, forks } = createHarness({
      spawnTimeoutMs: 20,
      pidForFork: (index) => (index === 0 ? undefined : 4242),
    });
    const pending = supervisor.open(createTarget(), request({ requestId: crypto.randomUUID() }));

    await expect(pending).rejects.toThrow("did not start");
    expect(forks).toHaveLength(1);
    expect(forks[0]!.killed).toBe(true);
    expect(supervisor.localStats()).toMatchObject({
      generation: 0,
      utilityStarts: 0,
      activeRequests: 0,
    });

    // A spawn that arrives after the deadline must not revive the attempt.
    forks[0]!.emitSpawn();
    forks[0]!.emitExit(0);
    expect(supervisor.localStats()).toMatchObject({ generation: 0, utilityStarts: 0 });

    // The failed attempt consumed generation 1; the retry gets generation 2.
    const healthy = await supervisor.open(
      createTarget(),
      request({ requestId: crypto.randomUUID() }),
    );
    expect(healthy.generation).toBe(2);
    expect(forks).toHaveLength(2);
    expect(forks[1]!.killed).toBe(false);
    expect(supervisor.localStats()).toMatchObject({ generation: 2, utilityStarts: 1 });
  });

  it("treats an exit before spawn as a start failure and cleans up the owned child", async () => {
    const { supervisor, forks } = createHarness({
      pidForFork: (index) => (index === 0 ? undefined : 4242),
    });
    const pending = supervisor.open(createTarget(), request({ requestId: crypto.randomUUID() }));
    await vi.waitFor(() => expect(forks).toHaveLength(1));

    forks[0]!.emitExit(9);

    await expect(pending).rejects.toThrow("exited before start");
    expect(forks[0]!.killed).toBe(true);
    expect(supervisor.localStats()).toMatchObject({ generation: 0, utilityStarts: 0 });

    const healthy = await supervisor.open(
      createTarget(),
      request({ requestId: crypto.randomUUID() }),
    );
    expect(healthy.generation).toBe(2);
    expect(forks[1]!.killed).toBe(false);
  });

  it("shares one spawn attempt for concurrent opens", async () => {
    const { supervisor, forks } = createHarness({ pidForFork: () => undefined });
    const first = supervisor.open(createTarget(31), request({ requestId: crypto.randomUUID() }));
    const second = supervisor.open(createTarget(32), request({ requestId: crypto.randomUUID() }));
    await vi.waitFor(() => expect(forks).toHaveLength(1));
    forks[0]!.emitSpawn();

    const [a, b] = await Promise.all([first, second]);
    expect(a.generation).toBe(1);
    expect(b.generation).toBe(1);
    expect(forks).toHaveLength(1);
    expect(supervisor.localStats()).toMatchObject({ utilityStarts: 1, generation: 1 });
  });

  it("retires a cold-start reservation on a pre-port cancel and never dispatches it", async () => {
    const { supervisor, forks } = createHarness({ pidForFork: () => undefined });
    const target = createTarget();
    const open = request({ requestId: crypto.randomUUID() });
    const pending = supervisor.open(target, open);
    await vi.waitFor(() => expect(forks).toHaveLength(1));

    // The renderer's main-side fallback for an abort before the port attaches.
    supervisor.cancel(target.id, open.requestId);
    expect(supervisor.localStats().activeRequests).toBe(0);

    forks[0]!.emitSpawn();
    await expect(pending).rejects.toThrow("retired before it could start");
    expect(postedKinds(forks[0]!, "open")).toHaveLength(0);
    expect(postedKinds(forks[0]!, "cancel")).toHaveLength(0);
    expect(target.posted).toHaveLength(0);
    expect(supervisor.localStats().activeRequests).toBe(0);

    const healthy = await supervisor.open(target, request({ requestId: crypto.randomUUID() }));
    expect(healthy.generation).toBe(1);
    expect(postedKinds(forks[0]!, "open")).toHaveLength(1);
    expect(target.posted).toHaveLength(1);
  });

  it("retires a cold-start reservation on main-frame navigation", async () => {
    const { supervisor, forks } = createHarness({ pidForFork: () => undefined });
    const listeners = new Map<string, (...args: never[]) => void>();
    const contents = {
      id: 21,
      on(event: string, listener: (...args: never[]) => void) {
        listeners.set(event, listener);
        return contents;
      },
    };
    supervisor.watchWebContents(contents);
    const target = createTarget(contents.id);
    const pending = supervisor.open(target, request({ requestId: crypto.randomUUID() }));
    await vi.waitFor(() => expect(forks).toHaveLength(1));

    listeners.get("did-start-navigation")!({ isMainFrame: true, isSameDocument: false } as never);
    forks[0]!.emitSpawn();

    await expect(pending).rejects.toThrow("retired before it could start");
    expect(postedKinds(forks[0]!, "open")).toHaveLength(0);
    expect(target.posted).toHaveLength(0);
    expect(supervisor.localStats().activeRequests).toBe(0);

    // The same (current) document can still open after the navigation fence.
    const healthy = await supervisor.open(target, request({ requestId: crypto.randomUUID() }));
    expect(healthy.generation).toBe(1);
    expect(target.posted).toHaveLength(1);
  });

  it("holds cold-start concurrency to the global and per-window admission caps", async () => {
    const { supervisor, forks } = createHarness({ pidForFork: () => undefined });
    const windowA = createTarget(10);
    const perWindowRequests = Array.from(
      { length: REMOTE_HTTP_MAX_ACTIVE_REQUESTS_PER_WINDOW + 8 },
      () => request({ requestId: crypto.randomUUID() }),
    );
    const perWindow = perWindowRequests.map((open) => supervisor.open(windowA, open));
    const otherTargets = Array.from({ length: REMOTE_HTTP_MAX_ACTIVE_REQUESTS - 8 }, (_, index) =>
      index % 2 === 0 ? createTarget(11) : createTarget(20 + index),
    );
    const otherRequests = Array.from({ length: otherTargets.length }, () =>
      request({ requestId: crypto.randomUUID() }),
    );
    const otherWindows = otherTargets.map((target, index) =>
      supervisor.open(target, otherRequests[index]!),
    );
    await vi.waitFor(() => expect(forks).toHaveLength(1));

    const remainingGlobalSlots =
      REMOTE_HTTP_MAX_ACTIVE_REQUESTS - REMOTE_HTTP_MAX_ACTIVE_REQUESTS_PER_WINDOW;
    const overCap = [
      ...perWindow.slice(REMOTE_HTTP_MAX_ACTIVE_REQUESTS_PER_WINDOW),
      ...otherWindows.slice(remainingGlobalSlots),
    ];
    const overCapResults = await Promise.allSettled(overCap);
    expect(overCapResults.map((result) => result.status)).toEqual(
      Array.from({ length: overCap.length }, () => "fulfilled"),
    );

    forks[0]!.emitSpawn();
    const acceptedResults = await Promise.allSettled([
      ...perWindow.slice(0, REMOTE_HTTP_MAX_ACTIVE_REQUESTS_PER_WINDOW),
      ...otherWindows.slice(0, remainingGlobalSlots),
    ]);
    expect(acceptedResults.every((result) => result.status === "fulfilled")).toBe(true);

    const stats = supervisor.localStats();
    expect(stats.activeRequests).toBe(REMOTE_HTTP_MAX_ACTIVE_REQUESTS);
    expect(postedKinds(forks[0]!, "open")).toHaveLength(REMOTE_HTTP_MAX_ACTIVE_REQUESTS);
    await expect(
      supervisor.open(createTarget(99), request({ requestId: crypto.randomUUID() })),
    ).resolves.toEqual({ generation: 1 });

    forks[0]!.emitMessage({
      v: REMOTE_HTTP_BRIDGE_VERSION,
      kind: "settled",
      generation: 1,
      requestId: otherRequests[0]!.requestId,
      outcome: "completed",
      receivedBytes: 0,
      sentBytes: 0,
    });
    expect(supervisor.localStats().activeRequests).toBe(REMOTE_HTTP_MAX_ACTIVE_REQUESTS - 1);
    await expect(
      supervisor.open(windowA, request({ requestId: crypto.randomUUID() })),
    ).resolves.toEqual({ generation: 1 });
  });

  it("rejects a duplicate id while its cold-start reservation is pending", async () => {
    const { supervisor, forks } = createHarness({ pidForFork: () => undefined });
    const target = createTarget();
    const duplicateId = crypto.randomUUID();
    const first = supervisor.open(target, request({ requestId: duplicateId }));
    const second = supervisor.open(target, request({ requestId: duplicateId }));
    await vi.waitFor(() => expect(forks).toHaveLength(1));

    await expect(second).rejects.toThrow("already active");
    forks[0]!.emitSpawn();
    await expect(first).resolves.toMatchObject({ generation: 1 });

    expect(postedKinds(forks[0]!, "open")).toHaveLength(1);
    expect(supervisor.localStats().activeRequests).toBe(1);
    forks[0]!.emitMessage({
      v: REMOTE_HTTP_BRIDGE_VERSION,
      kind: "settled",
      generation: 1,
      requestId: duplicateId,
      outcome: "completed",
      receivedBytes: 0,
      sentBytes: 0,
    });
    expect(supervisor.localStats().activeRequests).toBe(0);

    let accepted = 0;
    for (let index = 0; index < REMOTE_HTTP_MAX_ACTIVE_REQUESTS_PER_WINDOW; index += 1) {
      await supervisor.open(target, request({ requestId: crypto.randomUUID() }));
      accepted += 1;
    }
    expect(accepted).toBe(REMOTE_HTTP_MAX_ACTIVE_REQUESTS_PER_WINDOW);
  });

  it("releases capacity immediately on a hostd rejection settle, even while starting", async () => {
    const { supervisor, forks } = createHarness({ pidForFork: () => undefined });
    const target = createTarget();
    const open = request({ requestId: crypto.randomUUID() });
    const pending = supervisor.open(target, open);
    await vi.waitFor(() => expect(forks).toHaveLength(1));

    forks[0]!.emitMessage({
      v: REMOTE_HTTP_BRIDGE_VERSION,
      kind: "settled",
      generation: 1,
      requestId: open.requestId,
      outcome: "failed",
      receivedBytes: 0,
      sentBytes: 0,
    });
    expect(supervisor.localStats().activeRequests).toBe(1);

    forks[0]!.emitSpawn();
    await expect(pending).resolves.toMatchObject({ generation: 1 });
    forks[0]!.emitMessage({
      v: REMOTE_HTTP_BRIDGE_VERSION,
      kind: "settled",
      generation: 1,
      requestId: open.requestId,
      outcome: "failed",
      receivedBytes: 0,
      sentBytes: 0,
    });
    expect(supervisor.localStats().activeRequests).toBe(0);
    await expect(
      supervisor.open(target, request({ requestId: crypto.randomUUID() })),
    ).resolves.toMatchObject({ generation: 1 });
  });

  it("does not let a fenced cold-start continuation release a reused id", async () => {
    const { supervisor, forks } = createHarness({ pidForFork: () => undefined });
    const target = createTarget();
    const sharedId = crypto.randomUUID();
    const first = supervisor.open(target, request({ requestId: sharedId }));
    await vi.waitFor(() => expect(forks).toHaveLength(1));

    supervisor.cancel(target.id, sharedId);
    const second = supervisor.open(target, request({ requestId: sharedId }));
    forks[0]!.emitSpawn();

    await expect(first).rejects.toThrow("retired before it could start");
    await expect(second).resolves.toMatchObject({ generation: 1 });
    expect(supervisor.localStats().activeRequests).toBe(1);
    expect(postedKinds(forks[0]!, "open")).toHaveLength(1);
    expect(target.posted).toHaveLength(1);
  });

  it("ignores a stale settle for an id reused after a hostd restart", async () => {
    const { supervisor, forks } = createHarness();
    const target = createTarget();
    const sharedId = crypto.randomUUID();
    await supervisor.open(target, request({ requestId: sharedId }));
    expect(supervisor.localStats().activeRequests).toBe(1);

    forks[0]!.emitExit(1);
    expect(supervisor.localStats()).toMatchObject({ activeRequests: 0, generation: 0 });

    const reopened = await supervisor.open(target, request({ requestId: sharedId }));
    expect(reopened.generation).toBe(2);
    expect(supervisor.localStats().activeRequests).toBe(1);

    forks[1]!.emitMessage({
      v: REMOTE_HTTP_BRIDGE_VERSION,
      kind: "settled",
      generation: 1,
      requestId: sharedId,
      outcome: "cancelled",
      receivedBytes: 0,
      sentBytes: 0,
    });
    expect(supervisor.localStats().activeRequests).toBe(1);

    forks[1]!.emitMessage({
      v: REMOTE_HTTP_BRIDGE_VERSION,
      kind: "settled",
      generation: 2,
      requestId: sharedId,
      outcome: "completed",
      receivedBytes: 4,
      sentBytes: 4,
    });
    expect(supervisor.localStats().activeRequests).toBe(0);
  });

  it("cleans up a reservation when the window dies during start", async () => {
    const { supervisor, forks } = createHarness({ pidForFork: () => undefined });
    const target = createTarget();
    const pending = supervisor.open(target, request({ requestId: crypto.randomUUID() }));
    await vi.waitFor(() => expect(forks).toHaveLength(1));

    target.destroyed = true;
    forks[0]!.emitSpawn();

    await expect(pending).rejects.toThrow("window is gone");
    expect(postedKinds(forks[0]!, "open")).toHaveLength(0);
    expect(target.posted).toHaveLength(0);
    expect(supervisor.localStats().activeRequests).toBe(0);

    target.destroyed = false;
    await expect(
      supervisor.open(target, request({ requestId: crypto.randomUUID() })),
    ).resolves.toMatchObject({ generation: 1 });
  });

  it("cancels and releases a dispatched request whose port handoff throws", async () => {
    const { supervisor, forks } = createHarness();
    const target = createTarget();
    target.throwOnPost = true;
    const pending = supervisor.open(target, request({ requestId: crypto.randomUUID() }));

    await expect(pending).rejects.toThrow("Object has been destroyed");
    expect(postedKinds(forks[0]!, "open")).toHaveLength(1);
    expect(postedKinds(forks[0]!, "cancel")).toHaveLength(1);
    expect(target.posted).toHaveLength(0);
    expect(supervisor.localStats().activeRequests).toBe(0);
  });

  it("releases a reservation when channel creation fails", async () => {
    let failChannels = true;
    const { supervisor } = createHarness({
      createChannel: () => {
        if (failChannels) throw new Error("channel unavailable");
        return {
          port1: createMockPort() as unknown as MessagePortMain,
          port2: createMockPort() as unknown as MessagePortMain,
        };
      },
    });
    const target = createTarget();
    await expect(
      supervisor.open(target, request({ requestId: crypto.randomUUID() })),
    ).rejects.toThrow("channel unavailable");
    expect(supervisor.localStats()).toMatchObject({
      activeRequests: 0,
      openedRequests: 0,
      generation: 1,
    });

    failChannels = false;
    await expect(
      supervisor.open(target, request({ requestId: crypto.randomUUID() })),
    ).resolves.toMatchObject({ generation: 1 });
    expect(supervisor.localStats()).toMatchObject({ activeRequests: 1, openedRequests: 1 });
  });

  it("fences shutdown during start, kills the owned child, and allows a later healthy call", async () => {
    const { supervisor, forks } = createHarness({
      pidForFork: (index) => (index === 0 ? undefined : 4242),
    });
    const pending = supervisor.open(createTarget(), request({ requestId: crypto.randomUUID() }));
    await vi.waitFor(() => expect(forks).toHaveLength(1));

    supervisor.shutdown();
    expect(forks[0]!.killed).toBe(true);

    forks[0]!.emitExit(0);
    await expect(pending).rejects.toThrow(/shut down while starting|exited before start/);
    expect(supervisor.localStats()).toMatchObject({ generation: 0, utilityStarts: 0 });

    const healthy = await supervisor.open(
      createTarget(),
      request({ requestId: crypto.randomUUID() }),
    );
    expect(healthy.generation).toBe(2);
    expect(forks).toHaveLength(2);
    expect(forks[1]!.killed).toBe(false);
    expect(supervisor.localStats()).toMatchObject({ generation: 2, utilityStarts: 1 });
  });

  it("retires an active child on shutdown exactly once and detaches its listeners", async () => {
    const { supervisor, forks } = createHarness();
    await supervisor.open(createTarget(), request({ requestId: crypto.randomUUID() }));
    expect(supervisor.localStats()).toMatchObject({ generation: 1, utilityStarts: 1 });

    supervisor.shutdown();
    expect(forks[0]!.killed).toBe(true);

    forks[0]!.emitExit(0);
    forks[0]!.emitMessage({
      v: REMOTE_HTTP_BRIDGE_VERSION,
      kind: "settled",
      generation: 1,
      requestId: crypto.randomUUID(),
      outcome: "completed",
      receivedBytes: 1,
      sentBytes: 1,
    });
    expect(supervisor.localStats()).toMatchObject({ generation: 0, utilityStarts: 1 });

    const healthy = await supervisor.open(
      createTarget(),
      request({ requestId: crypto.randomUUID() }),
    );
    expect(healthy.generation).toBe(2);
    expect(forks).toHaveLength(2);
  });
});

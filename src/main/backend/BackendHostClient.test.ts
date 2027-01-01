vi.mock(
  "@/shared/ipc/transport/framedChild",
  async () => import("@/shared/ipc/transport/framedChild.testFixtures"),
);
import { DesktopHelperBackend } from "./desktopHelperBackend";
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { connect, createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { serializeBackendDiagnosticError } from "@/shared/diagnostics/backendDiagnosticError";
import type { DesktopHostControlGrant } from "@/shared/desktopHostControl";
import type { FramedIpcChannel } from "@/shared/ipc/transport/framedIpcTransport";
import { FramedIpcTransport } from "@/shared/ipc/transport/framedIpcTransport";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BACKEND_HOST_PROTOCOL_VERSION,
  type BackendNativeEvent,
  type BackendNativeRequest,
  type BackendHostRequest,
  type NativeThreadActivityChange,
} from "@/shared/backendHostProtocol";
import type { IpcQueueCapture } from "@/shared/diagnostics/ipcQueueSample";

const forkMock = vi.hoisted(() => vi.fn<(...args: unknown[]) => unknown>());
const setPriorityMock = vi.hoisted(() => vi.fn<(pid: number, priority: number) => void>());
const awaitTerminationMock = vi.hoisted(() => vi.fn<() => Promise<void>>(async () => undefined));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, fork: forkMock };
});

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, setPriority: setPriorityMock };
});

// Fake children have no `kill`; the real forced-kill escalation is covered by
// BackendHostClient.watchdog.test.ts and BackendHostClient.retirement.test.ts
// with actual forked processes.
vi.mock("@/shared/awaitProcessTermination", () => ({
  awaitProcessTermination: awaitTerminationMock,
}));

import {
  BACKEND_HOST_INITIALIZATION_DEADLINE_MS,
  BACKEND_HOST_MAX_PENDING_REQUESTS,
  BackendHostClient,
} from "./BackendHostClient";
import {
  BACKEND_HOST_DISPOSAL_FORCE_KILL_RESERVE_MS,
  BACKEND_HOST_DISPOSE_TIMEOUT_MS,
  BACKEND_HOST_FORCE_KILL_GRACE_MS,
} from "./backendShutdownBudget";

type SendCallback = (error: Error | null) => void;

interface FakeChild extends EventEmitter {
  connected: boolean;
  pid?: number;
  stdout: null;
  stderr: null;
  send: ReturnType<typeof vi.fn<(message: unknown, callback?: SendCallback) => boolean>>;
}

function makeFakeChild(pid = 42): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.connected = true;
  child.pid = pid;
  child.stdout = null;
  child.stderr = null;
  child.send = vi.fn<(message: unknown, callback?: SendCallback) => boolean>(
    (_message: unknown, callback?: SendCallback) => {
      callback?.(null);
      return true;
    },
  );
  return child;
}

function requests(child: FakeChild): BackendHostRequest[] {
  return child.send.mock.calls.map(([message]) => message as BackendHostRequest);
}

function requestFor(
  child: FakeChild,
  operation: BackendHostRequest["operation"],
): BackendHostRequest {
  const request = requests(child).find((candidate) => candidate.operation === operation);
  if (!request) throw new Error(`Missing ${operation} request.`);
  return request;
}

function reply(child: FakeChild, request: BackendHostRequest, data: unknown = null): void {
  child.emit("message", {
    version: BACKEND_HOST_PROTOCOL_VERSION,
    kind: "reply",
    replyTo: request.id,
    ok: true,
    data,
  });
}

function replyFailure(child: FakeChild, request: BackendHostRequest, error: string): void {
  child.emit("message", {
    version: BACKEND_HOST_PROTOCOL_VERSION,
    kind: "reply",
    replyTo: request.id,
    ok: false,
    error,
  });
}

interface FramedLoopbackPair {
  host: FramedIpcTransport;
  peer: FramedIpcTransport;
  server: Server;
}

async function connectFramedLoopback(): Promise<FramedLoopbackPair> {
  const server = createServer();
  const accepted = new Promise<Socket>((resolve, reject) => {
    server.once("connection", resolve);
    server.once("error", reject);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  const hostSocket = connect({ host: "127.0.0.1", port: address.port });
  const supervisorSocket = await accepted;
  return {
    host: new FramedIpcTransport(hostSocket, { role: "host" }),
    peer: new FramedIpcTransport(supervisorSocket, { role: "supervisor" }),
    server,
  };
}

function createClient(
  assignPid = vi.fn<(pid: number) => Promise<void>>(async () => undefined),
  options: {
    bundledPluginsDir?: string;
    helperBackend?: DesktopHelperBackend;
    initWaitTimeoutMs?: number;
    queueDiagnostics?: IpcQueueCapture;
    localControl?: DesktopHostControlGrant;
    computerUse?: { helperRootDir: string; stateDir: string; lockedUseResourcesDir?: string };
    transportFactory?: (child: ChildProcess) => FramedIpcChannel<unknown, unknown>;
  } = {},
) {
  const onThreadActivity = vi.fn<(changes: readonly NativeThreadActivityChange[]) => void>();
  const onReset = vi.fn<() => void>();
  const reportError = vi.fn<(error: unknown, tags?: Record<string, string>) => void>();
  const handleNativeRequest = vi.fn<(request: BackendNativeRequest) => Promise<unknown>>(
    async () => ({ delivered: true }),
  );
  const onNativeEvent = vi.fn<(event: BackendNativeEvent) => void>();
  const client = new BackendHostClient({
    backendHostPath: "/dist/backendHost.cjs",
    ...(options.helperBackend ? { helperBackend: options.helperBackend } : {}),
    initialize: {
      baseDir: "/data",
      dbPath: "/data/state.sqlite",
      ...(options.localControl || options.computerUse
        ? {
            desktop: {
              channel: "stable" as const,
              settingsPath: "/data/settings.json",
              ...(options.localControl ? { localControl: options.localControl } : {}),
              ...(options.computerUse ? { computerUse: options.computerUse } : {}),
            },
          }
        : {}),
      supervisor: {
        appVersion: "test",
        isDev: true,
        supervisorPath: "/dist/supervisor.cjs",
        ...(options.bundledPluginsDir ? { bundledPluginsDir: options.bundledPluginsDir } : {}),
        wslHelpersDir: "/wsl",
        secretStorageKey: "secret",
        preferUiResponsiveness: true,
      },
    },
    resolveExtraEnv: () => ({ PORACODE_BROWSER_MCP_URL: "http://127.0.0.1" }),
    ...(options.queueDiagnostics ? { queueDiagnostics: options.queueDiagnostics } : {}),
    ...(options.transportFactory ? { transportFactory: options.transportFactory } : {}),
    assignPid,
    ...(options.initWaitTimeoutMs !== undefined
      ? { initWaitTimeoutMs: options.initWaitTimeoutMs }
      : {}),
    reportError,
    handleNativeRequest,
    onNativeEvent,
    onThreadActivity,
    onReset,
  });
  return {
    client,
    onThreadActivity,
    onReset,
    reportError,
    handleNativeRequest,
    onNativeEvent,
    assignPid,
  };
}

async function startClient(
  client: BackendHostClient,
  child: FakeChild,
  initializeResult: unknown = null,
): Promise<void> {
  const start = client.startSupervisor();
  await vi.waitFor(() => expect(requests(child)).toHaveLength(1));
  reply(child, requestFor(child, "initialize"), initializeResult);
  // The automatic supervisor start races the initialize reply; wait for the
  // request itself instead of a fixed position.
  await vi.waitFor(() =>
    expect(requests(child).some((r) => r.operation === "start-supervisor")).toBe(true),
  );
  reply(child, requestFor(child, "start-supervisor"));
  await start;
}

describe("BackendHostClient", () => {
  beforeEach(() => {
    forkMock.mockReset();
    setPriorityMock.mockReset();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it.each([
    null,
    { localControl: { version: 2, ownerGeneration: "11111111-1111-4111-8111-111111111111" } },
    { localControl: { version: 1, ownerGeneration: "22222222-2222-4222-8222-222222222222" } },
  ])(
    "refuses an unsupported or foreign local-control acknowledgement before supervisor startup: %j",
    async (ack) => {
      const child = makeFakeChild();
      forkMock.mockReturnValue(child);
      const grant = {
        version: 1 as const,
        profileNamespace: "/profile",
        ownerGeneration: "11111111-1111-4111-8111-111111111111",
      };
      const { client, reportError } = createClient(undefined, { localControl: grant });
      const start = client.startSupervisor().then(
        () => "unexpected",
        () => "refused",
      );
      await vi.waitFor(() => expect(requests(child)).toHaveLength(1));
      reply(child, requestFor(child, "initialize"), ack);
      await vi.waitFor(() => expect(reportError).toHaveBeenCalled());
      expect(String(reportError.mock.calls[0]![0])).toContain("does not acknowledge");
      expect(requests(child).some((request) => request.operation === "start-supervisor")).toBe(
        false,
      );
      child.emit("exit", 1);
      await client.disposeAsync();
      expect(await start).toBe("refused");
    },
  );

  it("retires a live backend when its framed transport closes", async () => {
    const pair = await connectFramedLoopback();
    try {
      await Promise.all([pair.host.ready, pair.peer.ready]);
      const inbound: BackendHostRequest[] = [];
      pair.peer.onMessage((message) => inbound.push(message as BackendHostRequest));
      const child = makeFakeChild();
      forkMock.mockReturnValue(child);
      const { client } = createClient(undefined, { transportFactory: () => pair.host });
      const start = client.startSupervisor();
      await vi.waitFor(() => expect(inbound).toHaveLength(1));
      pair.peer.send({
        version: BACKEND_HOST_PROTOCOL_VERSION,
        kind: "reply",
        replyTo: inbound[0]!.id,
        ok: true,
        data: null,
      });
      await vi.waitFor(() =>
        expect(inbound.some((request) => request.operation === "start-supervisor")).toBe(true),
      );
      pair.peer.send({
        version: BACKEND_HOST_PROTOCOL_VERSION,
        kind: "reply",
        replyTo: inbound.find((request) => request.operation === "start-supervisor")!.id,
        ok: true,
        data: null,
      });
      await start;
      const call = client.call("getAgentStatuses", { wslDistros: [] });
      await vi.waitFor(() =>
        expect(inbound.some((request) => request.operation === "call-supervisor")).toBe(true),
      );
      pair.peer.close();
      await expect(call).rejects.toThrow("Backend-host IPC channel closed.");
      await vi.waitFor(() => expect(awaitTerminationMock).toHaveBeenCalledTimes(1));
      child.emit("exit", 1);
      await client.disposeAsync();
    } finally {
      pair.host.close();
      pair.peer.close();
      await new Promise<void>((resolve) => pair.server.close(() => resolve()));
    }
  });

  it("runs the backend protocol over an injected framed loopback socket", async () => {
    const pair = await connectFramedLoopback();
    try {
      await Promise.all([pair.host.ready, pair.peer.ready]);
      const inbound: BackendHostRequest[] = [];
      pair.peer.onMessage((message) => inbound.push(message as BackendHostRequest));
      const child = makeFakeChild();
      forkMock.mockReturnValue(child);
      const { client, onReset } = createClient(undefined, {
        transportFactory: () => pair.host,
      });

      const replyOverFramed = (request: BackendHostRequest, data: unknown = null): void => {
        pair.peer.send({
          version: BACKEND_HOST_PROTOCOL_VERSION,
          kind: "reply",
          replyTo: request.id,
          ok: true,
          data,
        });
      };

      const start = client.startSupervisor();
      await vi.waitFor(() => expect(inbound).toHaveLength(1));
      expect(inbound[0]).toMatchObject({
        version: BACKEND_HOST_PROTOCOL_VERSION,
        operation: "initialize",
        payload: { baseDir: "/data" },
      });
      replyOverFramed(inbound[0]!);
      await vi.waitFor(() =>
        expect(inbound.some((request) => request.operation === "start-supervisor")).toBe(true),
      );
      replyOverFramed(inbound.find((request) => request.operation === "start-supervisor")!);
      await start;

      const call = client.call("getAgentStatuses", { wslDistros: [] });
      await vi.waitFor(() =>
        expect(inbound.some((request) => request.operation === "call-supervisor")).toBe(true),
      );
      replyOverFramed(
        inbound.find((request) => request.operation === "call-supervisor")!,
        [{ kind: "claude" }],
      );
      await expect(call).resolves.toEqual([{ kind: "claude" }]);

      const disposal = client.disposeAsync();
      await vi.waitFor(() =>
        expect(inbound.some((request) => request.operation === "dispose")).toBe(true),
      );
      replyOverFramed(inbound.find((request) => request.operation === "dispose")!);
      child.emit("exit", 0);
      await disposal;
      expect(onReset).toHaveBeenCalled();
    } finally {
      pair.host.close();
      pair.peer.close();
      await new Promise<void>((resolve) => pair.server.close(() => resolve()));
    }
  });

  it("starts only after the backend echoes the exact delegation version and owner generation", async () => {
    const child = makeFakeChild();
    forkMock.mockReturnValue(child);
    const grant = {
      version: 1 as const,
      profileNamespace: "/profile",
      ownerGeneration: "11111111-1111-4111-8111-111111111111",
    };
    const { client } = createClient(undefined, { localControl: grant });
    await startClient(client, child, {
      localControl: { version: 1, ownerGeneration: grant.ownerGeneration },
    });
    expect(requestFor(child, "initialize")).toMatchObject({
      payload: { desktop: { localControl: grant } },
    });
    const disposal = client.disposeAsync();
    await vi.waitFor(() =>
      expect(requests(child).some((request) => request.operation === "dispose")).toBe(true),
    );
    reply(child, requestFor(child, "dispose"));
    child.emit("exit", 0);
    await disposal;
  });

  it("distinguishes a missing queue from a fresh replacement sender generation", async () => {
    vi.useFakeTimers();
    const first = makeFakeChild(1);
    const second = makeFakeChild(2);
    const third = makeFakeChild(3);
    const capture = { active: true };
    forkMock.mockReturnValueOnce(first).mockReturnValueOnce(second).mockReturnValueOnce(third);
    const { client } = createClient(undefined, { queueDiagnostics: capture });
    const initial = client.getQueueDiagnostics();
    expect(initial?.instanceId).toBeTypeOf("string");
    first.emit("exit", 1);
    expect(client.getQueueDiagnostics()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_000);
    const replacement = client.getQueueDiagnostics();
    expect(replacement?.instanceId).toBeTypeOf("string");
    expect(replacement?.instanceId).not.toBe(initial?.instanceId);
    expect(replacement?.sendAttempts).toBe(1);
    capture.active = false;
    expect(client.getQueueDiagnostics()).toBeUndefined();
    second.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(forkMock).toHaveBeenCalledTimes(3);
    expect(client.getQueueDiagnostics()).toBeUndefined();
    const disposal = client.disposeAsync();
    await vi.advanceTimersByTimeAsync(BACKEND_HOST_DISPOSE_TIMEOUT_MS);
    await disposal;
  });

  it("initializes the worker, lowers its priority, and starts with current MCP env", async () => {
    const child = makeFakeChild();
    forkMock.mockReturnValue(child);
    const { client, assignPid } = createClient();

    await startClient(client, child);

    expect(forkMock).toHaveBeenCalledWith(
      "/dist/backendHost.cjs",
      [],
      expect.objectContaining({ stdio: ["ignore", "pipe", "pipe", "ipc"] }),
    );
    expect(setPriorityMock).toHaveBeenCalledExactlyOnceWith(42, expect.any(Number));
    expect(assignPid).toHaveBeenCalledExactlyOnceWith(42);
    expect(requestFor(child, "initialize")).toMatchObject({
      version: BACKEND_HOST_PROTOCOL_VERSION,
      payload: { baseDir: "/data", dbPath: "/data/state.sqlite" },
    });
    expect(requestFor(child, "start-supervisor")).toMatchObject({
      payload: { extraEnv: { PORACODE_BROWSER_MCP_URL: "http://127.0.0.1" } },
    });
  });

  it("assigns the backend to the job object before it can spawn the supervisor", async () => {
    let releaseAssignment: (() => void) | undefined;
    const assignPid = vi.fn<(pid: number) => Promise<void>>(
      () =>
        new Promise<void>((resolve) => {
          releaseAssignment = resolve;
        }),
    );
    const child = makeFakeChild();
    forkMock.mockReturnValue(child);
    const { client } = createClient(assignPid);

    const start = client.startSupervisor();
    await vi.waitFor(() => expect(requests(child)).toHaveLength(1));
    reply(child, requestFor(child, "initialize"));
    await Promise.resolve();
    expect(requests(child)).toHaveLength(1);

    releaseAssignment?.();
    await vi.waitFor(() => expect(requests(child)).toHaveLength(2));
    reply(child, requestFor(child, "start-supervisor"));
    await start;
  });

  it("keeps binary updates alive beyond the ordinary request deadline", async () => {
    vi.useFakeTimers();
    const child = makeFakeChild();
    forkMock.mockReturnValue(child);
    const { client } = createClient();
    await startClient(client, child);
    let settled = false;
    const call = client.call("updateAgentBinary", { agentKind: "test-agent", envKind: "posix" });
    void call.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await vi.advanceTimersByTimeAsync(12 * 60_000);
    expect(settled).toBe(false);
    reply(child, requestFor(child, "call-supervisor"), { ok: true, strategy: "npm-global" });
    await expect(call).resolves.toEqual({ ok: true, strategy: "npm-global" });
  });

  it("forwards supervisor calls and lifecycle messages", async () => {
    const child = makeFakeChild();
    forkMock.mockReturnValue(child);
    const { client, onThreadActivity, onReset, reportError } = createClient();
    await startClient(client, child);

    const call = client.call("getAgentStatuses", { wslDistros: [] });
    await vi.waitFor(() => expect(requests(child)).toHaveLength(3));
    const callRequest = requestFor(child, "call-supervisor");
    reply(child, callRequest, { statuses: [] });
    await expect(call).resolves.toEqual({ statuses: [] });

    const databaseCall = client.callDatabase("dbGetProjects", {});
    await vi.waitFor(() => expect(requests(child)).toHaveLength(4));
    const databaseRequest = requestFor(child, "call-database");
    reply(child, databaseRequest, [{ id: "project" }]);
    await expect(databaseCall).resolves.toEqual([{ id: "project" }]);

    const changes: NativeThreadActivityChange[] = [
      { threadId: "thread-1", active: true },
      { threadId: "thread-2", active: false },
    ];
    child.emit("message", {
      version: BACKEND_HOST_PROTOCOL_VERSION,
      kind: "native-thread-activity",
      changes,
    });
    child.emit("message", {
      version: BACKEND_HOST_PROTOCOL_VERSION,
      kind: "supervisor-reset",
    });
    child.emit("message", {
      version: BACKEND_HOST_PROTOCOL_VERSION,
      kind: "error",
      message: "worker warning",
    });

    expect(onThreadActivity).toHaveBeenCalledExactlyOnceWith(changes);
    expect(onReset).toHaveBeenCalledOnce();
    expect(reportError).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Backend operation failed." }),
      undefined,
    );
  });

  it("reports safe backend source coordinates rather than the receiver's stack", async () => {
    const child = makeFakeChild();
    forkMock.mockReturnValue(child);
    const { client, reportError } = createClient();
    await startClient(client, child);
    const source = Object.assign(new TypeError("private"), { code: "ENOSPC" });
    source.stack = "TypeError: private\n    at /private/sidecarEntry.cjs:123:4";
    child.emit("message", {
      version: BACKEND_HOST_PROTOCOL_VERSION,
      kind: "error",
      message: "Backend operation failed.",
      diagnostic: serializeBackendDiagnosticError(source),
    });
    expect(reportError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        stack: "Error: Backend operation failed.\n    at sidecarEntry.cjs:123:4",
        diagnosticCause: expect.objectContaining({
          "poracode.cause_code": "ENOSPC",
          "poracode.cause_type": "type-error",
        }),
      }),
      undefined,
    );
  });

  it("bounds the shared main-process fallback queue", async () => {
    const child = makeFakeChild();
    forkMock.mockReturnValue(child);
    const { client } = createClient();
    await startClient(client, child);

    const pending = Array.from({ length: BACKEND_HOST_MAX_PENDING_REQUESTS }, () =>
      client.call("getAgentStatuses", { wslDistros: [] }),
    );
    const settled = Promise.allSettled(pending);
    await vi.waitFor(() =>
      expect(
        requests(child).filter((request) => request.operation === "call-supervisor"),
      ).toHaveLength(BACKEND_HOST_MAX_PENDING_REQUESTS),
    );

    await expect(client.call("getAgentStatuses", { wslDistros: [] })).rejects.toThrow(
      "Backend-host request concurrency limit reached.",
    );

    child.emit("message", {
      version: BACKEND_HOST_PROTOCOL_VERSION,
      kind: "native-request",
      id: "native-priority",
      request: { operation: "browser-state", payload: {} },
    });
    await vi.waitFor(() =>
      expect(
        requests(child).filter((request) => request.operation === "resolve-native-request"),
      ).toHaveLength(1),
    );
    reply(child, requestFor(child, "resolve-native-request"));

    const closing = client.disposeAsync();
    await vi.waitFor(() => expect(requestFor(child, "dispose")).toBeDefined());
    reply(child, requestFor(child, "dispose"));
    await expect(settled).resolves.toHaveLength(BACKEND_HOST_MAX_PENDING_REQUESTS);
    await closing;
  });

  it("bounds calls that are waiting for backend initialization", async () => {
    const child = makeFakeChild();
    forkMock.mockReturnValue(child);
    const { client } = createClient();

    const pending = Array.from({ length: BACKEND_HOST_MAX_PENDING_REQUESTS }, () =>
      client.callDatabase("dbGetProjects", {}),
    );
    const settled = Promise.allSettled(pending);
    await expect(client.callDatabase("dbGetProjects", {})).rejects.toThrow(
      "Backend-host request concurrency limit reached.",
    );

    await client.disposeAsync({ timeoutMs: 0 });
    await expect(settled).resolves.toHaveLength(BACKEND_HOST_MAX_PENDING_REQUESTS);
  });

  it("routes bounded native thread-activity batches to onThreadActivity", async () => {
    const child = makeFakeChild();
    forkMock.mockReturnValue(child);
    const { client, onThreadActivity } = createClient();
    await startClient(client, child);
    const changes: NativeThreadActivityChange[] = [{ threadId: "thread-1", active: true }];

    child.emit("message", {
      version: BACKEND_HOST_PROTOCOL_VERSION,
      kind: "native-thread-activity",
      changes,
    });

    expect(onThreadActivity).toHaveBeenCalledExactlyOnceWith(changes);
  });

  it("reports and drops removed bulk-relay envelopes from a stale child", async () => {
    const child = makeFakeChild();
    forkMock.mockReturnValue(child);
    const { client, onThreadActivity, reportError } = createClient();
    await startClient(client, child);

    child.emit("message", {
      version: BACKEND_HOST_PROTOCOL_VERSION,
      kind: "supervisor-event",
      event: { type: "git-changed", projectId: "stale" },
      rendererSequence: 7,
    });

    expect(onThreadActivity).not.toHaveBeenCalled();
    expect(reportError).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Received an invalid backend-host IPC message." }),
      { "poracode.feature_area": "backend-host" },
    );
  });

  it("projects the frozen helper fallback when desktop hostd returns only stored settings", async () => {
    const child = makeFakeChild();
    forkMock.mockReturnValue(child);
    const helperBackend = new DesktopHelperBackend("/resources", "blood", undefined, "missing");
    const { client } = createClient(undefined, { helperBackend });
    await startClient(client, child);
    const read = client.callService("getSharedSettings", {});
    await vi.waitFor(() => expect(requestFor(child, "call-service")).toBeDefined());
    const saved = { bloodHelpersBackend: "rust" };
    reply(child, requestFor(child, "call-service"), saved);
    await expect(read).resolves.toMatchObject({
      ...saved,
      experimentalRuntime: {
        requestedBackend: "blood",
        activeBackend: "rust",
        available: false,
        fallbackReason: "missing",
        helpers: [],
      },
    });
    expect(saved).not.toHaveProperty("experimentalRuntime");
  });

  it("routes typed services and native callbacks across the backend boundary", async () => {
    const child = makeFakeChild();
    forkMock.mockReturnValue(child);
    const { client, handleNativeRequest, onNativeEvent } = createClient();
    await startClient(client, child);
    const service = client.callService("getRemoteAccessPairing", {});
    await vi.waitFor(() => expect(requestFor(child, "call-service")).toBeDefined());
    const serviceRequest = requestFor(child, "call-service");
    reply(child, serviceRequest, { status: "disabled" });
    await expect(service).resolves.toEqual({ status: "disabled" });

    child.emit("message", {
      version: BACKEND_HOST_PROTOCOL_VERSION,
      kind: "native-event",
      event: { type: "database-projection-changed" },
    });
    child.emit("message", {
      version: BACKEND_HOST_PROTOCOL_VERSION,
      kind: "native-request",
      id: "native-1",
      request: { operation: "check-for-update", payload: {} },
    });
    expect(onNativeEvent).toHaveBeenCalledWith({ type: "database-projection-changed" });
    await vi.waitFor(() =>
      expect(requestFor(child, "resolve-native-request")).toMatchObject({
        payload: { requestId: "native-1", ok: true, data: { delivered: true } },
      }),
    );
    expect(handleNativeRequest).toHaveBeenCalledWith({
      operation: "check-for-update",
      payload: {},
    });
  });

  it.each([true, false])(
    "returns a held native completion during backend disposal (ok=%s)",
    async (ok) => {
      vi.useFakeTimers();
      const child = makeFakeChild();
      forkMock.mockReturnValue(child);
      const { client, handleNativeRequest } = createClient();
      await startClient(client, child);
      const result = Promise.withResolvers<unknown>();
      handleNativeRequest.mockReturnValue(result.promise);
      child.emit("message", {
        version: BACKEND_HOST_PROTOCOL_VERSION,
        kind: "native-request",
        id: "native-held",
        request: { operation: "browser-state", payload: {} },
      });
      const closing = client.disposeAsync();
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(requestFor(child, "dispose")).toBeDefined();
        if (ok) result.resolve("synthetic-result");
        else result.reject(new Error("Synthetic native failure"));
        await vi.advanceTimersByTimeAsync(0);
        const reverseReply = requestFor(child, "resolve-native-request");
        expect(reverseReply.payload).toEqual(
          ok
            ? { requestId: "native-held", ok: true, data: "synthetic-result" }
            : { requestId: "native-held", ok: false, error: "Synthetic native failure" },
        );
        reply(child, reverseReply);
        reply(child, requestFor(child, "dispose"));
        await closing;
      } finally {
        result.resolve(null);
        await vi.advanceTimersByTimeAsync(BACKEND_HOST_DISPOSE_TIMEOUT_MS);
        await closing;
      }
    },
  );

  it("does not send an old native completion to a replacement child", async () => {
    vi.useFakeTimers();
    const first = makeFakeChild(1);
    const second = makeFakeChild(2);
    forkMock.mockReturnValueOnce(first).mockReturnValueOnce(second);
    const { client, handleNativeRequest } = createClient();
    await startClient(client, first);
    const result = Promise.withResolvers<unknown>();
    handleNativeRequest.mockReturnValue(result.promise);
    first.emit("message", {
      version: BACKEND_HOST_PROTOCOL_VERSION,
      kind: "native-request",
      id: "native-old",
      request: { operation: "browser-state", payload: {} },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(handleNativeRequest).toHaveBeenCalledOnce();
    first.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(forkMock).toHaveBeenCalledTimes(2);
    try {
      result.resolve("old-result");
      await vi.advanceTimersByTimeAsync(0);
      expect(
        requests(second).some((request) => request.operation === "resolve-native-request"),
      ).toBe(false);
      expect(
        requests(first).some((request) => request.operation === "resolve-native-request"),
      ).toBe(false);
    } finally {
      result.resolve(null);
      const closing = client.disposeAsync();
      await vi.advanceTimersByTimeAsync(BACKEND_HOST_DISPOSE_TIMEOUT_MS);
      await closing;
    }
  });

  it("returns a failure reply when a native callback throws synchronously", async () => {
    vi.useFakeTimers();
    const child = makeFakeChild();
    forkMock.mockReturnValue(child);
    const { client, handleNativeRequest } = createClient();
    await startClient(client, child);
    handleNativeRequest.mockImplementation(() => {
      throw new Error("Browser unavailable.");
    });
    try {
      expect(() =>
        child.emit("message", {
          version: BACKEND_HOST_PROTOCOL_VERSION,
          kind: "native-request",
          id: "native-throw",
          request: { operation: "browser-watch-start", payload: {} },
        }),
      ).not.toThrow();
      await vi.advanceTimersByTimeAsync(0);
      const failure = requestFor(child, "resolve-native-request");
      expect(failure.payload).toEqual({
        requestId: "native-throw",
        ok: false,
        error: "Browser unavailable.",
      });
      reply(child, failure);
    } finally {
      const closing = client.disposeAsync();
      await vi.advanceTimersByTimeAsync(BACKEND_HOST_DISPOSE_TIMEOUT_MS);
      await closing;
    }
  });

  it("does not begin deferred native work after its requesting child exits", async () => {
    vi.useFakeTimers();
    const child = makeFakeChild();
    forkMock.mockReturnValue(child);
    const { client, handleNativeRequest } = createClient();
    await startClient(client, child);
    child.emit("message", {
      version: BACKEND_HOST_PROTOCOL_VERSION,
      kind: "native-request",
      id: "native-not-admitted",
      request: { operation: "browser-watch-start", payload: {} },
    });
    child.emit("exit", 0);
    await client.disposeAsync();
    await vi.advanceTimersByTimeAsync(0);
    expect(handleNativeRequest).not.toHaveBeenCalled();
    expect(requests(child).some((request) => request.operation === "resolve-native-request")).toBe(
      false,
    );
  });

  it("recreates and restarts the backend after a crash", async () => {
    vi.useFakeTimers();
    const first = makeFakeChild(1);
    const second = makeFakeChild(2);
    forkMock.mockReturnValueOnce(first).mockReturnValueOnce(second);
    const { client, onReset } = createClient();
    await startClient(client, first);

    first.emit("exit", 1);
    expect(onReset).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(requests(second)).toHaveLength(1));
    reply(second, requestFor(second, "initialize"));
    await vi.waitFor(() => expect(requests(second)).toHaveLength(2));
    expect(requestFor(second, "start-supervisor")).toMatchObject({
      payload: { extraEnv: { PORACODE_BROWSER_MCP_URL: "http://127.0.0.1" } },
    });
  });

  it("queues new calls while the backend is recovering", async () => {
    vi.useFakeTimers();
    const first = makeFakeChild(1);
    const second = makeFakeChild(2);
    forkMock.mockReturnValueOnce(first).mockReturnValueOnce(second);
    const { client } = createClient();
    await startClient(client, first);

    first.emit("exit", 1);
    const call = client.callDatabase("dbGetProjects", {});
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(requests(second)).toHaveLength(1));
    reply(second, requestFor(second, "initialize"));
    await vi.waitFor(() => expect(requests(second)).toHaveLength(3));
    const databaseRequest = requestFor(second, "call-database");
    reply(second, databaseRequest, [{ id: "project" }]);

    await expect(call).resolves.toEqual([{ id: "project" }]);
  });

  it("ignores initialization from an exited child whose process assignment settles late", async () => {
    vi.useFakeTimers();
    const first = makeFakeChild(1);
    const second = makeFakeChild(2);
    forkMock.mockReturnValueOnce(first).mockReturnValueOnce(second);
    const assignment = Promise.withResolvers<void>();
    const assignPid = vi.fn<(pid: number) => Promise<void>>((pid) =>
      pid === 1 ? assignment.promise : Promise.resolve(),
    );
    const { client } = createClient(assignPid);
    const call = client.callDatabase("dbGetProjects", {});
    reply(first, requestFor(first, "initialize"));
    first.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(1_000);
    assignment.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(requests(second).map((request) => request.operation)).toEqual(["initialize"]);

    reply(second, requestFor(second, "initialize"));
    await vi.advanceTimersByTimeAsync(0);
    reply(second, requestFor(second, "call-database"), [{ id: "project" }]);
    await expect(call).resolves.toEqual([{ id: "project" }]);
  });

  it("replaces a child whose initialize never settles and completes the parked caller", async () => {
    vi.useFakeTimers();
    const first = makeFakeChild(1);
    const second = makeFakeChild(2);
    const third = makeFakeChild(3);
    forkMock.mockReturnValueOnce(first).mockReturnValueOnce(second).mockReturnValueOnce(third);
    const { client, reportError } = createClient();
    await startClient(client, first);

    first.emit("exit", 1);
    const call = client.callDatabase("dbGetProjects", {});
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(requests(second)).toHaveLength(1));
    // The child accepts the initialize request but never replies. The caller's
    // default budget spans the initialization deadline, so it stays parked
    // instead of failing before the hung attempt can recover.
    await vi.advanceTimersByTimeAsync(BACKEND_HOST_INITIALIZATION_DEADLINE_MS);
    expect(awaitTerminationMock).toHaveBeenCalledExactlyOnceWith(second, {
      graceMs: BACKEND_HOST_FORCE_KILL_GRACE_MS,
    });
    expect(reportError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("did not complete within") }),
      expect.objectContaining({ "poracode.feature_area": "backend-host" }),
    );

    // No successor is admitted while the failed generation's exit is
    // unconfirmed, even past the backoff window.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(forkMock).toHaveBeenCalledTimes(2);

    second.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(requests(third)).toHaveLength(1));
    reply(third, requestFor(third, "initialize"));
    await vi.waitFor(() => expect(requests(third)).toHaveLength(3));
    expect(requests(third).filter((r) => r.operation === "start-supervisor")).toHaveLength(1);
    reply(third, requestFor(third, "start-supervisor"));
    reply(third, requestFor(third, "call-database"), [{ id: "project" }]);

    await expect(call).resolves.toEqual([{ id: "project" }]);
    const disposal = client.disposeAsync();
    await vi.advanceTimersByTimeAsync(BACKEND_HOST_DISPOSE_TIMEOUT_MS);
    await disposal;
  });

  it("bounds initialization when the pid assignment hangs after the initialize reply", async () => {
    vi.useFakeTimers();
    const first = makeFakeChild(1);
    const second = makeFakeChild(2);
    forkMock.mockReturnValueOnce(first).mockReturnValueOnce(second);
    const pendingAssignment = Promise.withResolvers<void>();
    const assignPid = vi.fn<(pid: number) => Promise<void>>((pid) =>
      pid === 1 ? pendingAssignment.promise : Promise.resolve(),
    );
    const { client } = createClient(assignPid);
    const start = client.startSupervisor();

    await vi.waitFor(() => expect(requests(first)).toHaveLength(1));
    reply(first, requestFor(first, "initialize"));
    // The initialize reply settled, but the whole initialization is bounded:
    // a hung assignment must not wedge the child past the deadline.
    await vi.advanceTimersByTimeAsync(BACKEND_HOST_INITIALIZATION_DEADLINE_MS - 1_000);
    expect(awaitTerminationMock).not.toHaveBeenCalled();
    expect(requests(first)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(awaitTerminationMock).toHaveBeenCalledExactlyOnceWith(first, {
      graceMs: BACKEND_HOST_FORCE_KILL_GRACE_MS,
    });

    // The replacement is admitted only after the failed child's exit.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(forkMock).toHaveBeenCalledTimes(1);
    first.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(requests(second)).toHaveLength(1));
    reply(second, requestFor(second, "initialize"));
    await vi.waitFor(() => expect(requests(second)).toHaveLength(2));
    // The respawn hook and the parked startSupervisor share one start flight.
    expect(requests(second).map((r) => r.operation)).toEqual(["initialize", "start-supervisor"]);
    reply(second, requests(second)[1]!);
    await start;

    // The late assignment settlement must not alter the replacement child.
    pendingAssignment.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(requests(second).filter((r) => r.operation === "start-supervisor")).toHaveLength(1);

    const disposal = client.disposeAsync();
    await vi.advanceTimersByTimeAsync(BACKEND_HOST_DISPOSE_TIMEOUT_MS);
    await disposal;
  });

  it("marks initialization ready from the initialize reply alone", async () => {
    const child = makeFakeChild();
    forkMock.mockReturnValue(child);
    const { client } = createClient();
    const call = client.callDatabase("dbGetProjects", {});
    reply(child, requestFor(child, "initialize"));

    // A2 removed the post-initialize interest sync: no further request gates
    // readiness, so the queued call reaches the child immediately.
    await vi.waitFor(() => expect(requestFor(child, "call-database")).toBeDefined());
    reply(child, requestFor(child, "call-database"), [{ id: "project" }]);
    await expect(call).resolves.toEqual([{ id: "project" }]);

    await client.disposeAsync({ timeoutMs: 0 });
  });

  it("stops the initialization deadline on disposal", async () => {
    vi.useFakeTimers();
    const first = makeFakeChild(1);
    forkMock.mockReturnValueOnce(first);
    const { client } = createClient();
    const start = client.startSupervisor();
    void start.catch(() => undefined);
    await vi.waitFor(() => expect(requests(first)).toHaveLength(1));

    // The initialize request never settles; disposal must clean up the
    // deadline so no late kill or respawn follows the terminated child.
    const disposal = client.disposeAsync();
    await vi.advanceTimersByTimeAsync(BACKEND_HOST_DISPOSE_TIMEOUT_MS);
    await disposal;
    await expect(start).rejects.toThrow("Backend host disposed.");
    expect(awaitTerminationMock).toHaveBeenCalledExactlyOnceWith(first, {
      graceMs: BACKEND_HOST_FORCE_KILL_GRACE_MS,
    });

    await vi.advanceTimersByTimeAsync(BACKEND_HOST_INITIALIZATION_DEADLINE_MS + 10 * 60_000);
    expect(forkMock).toHaveBeenCalledTimes(1);
    expect(awaitTerminationMock).toHaveBeenCalledExactlyOnceWith(first, {
      graceMs: BACKEND_HOST_FORCE_KILL_GRACE_MS,
    });
  });

  it("reserves the forced-kill escalation inside the disposal budget", async () => {
    vi.useFakeTimers();
    const child = makeFakeChild();
    forkMock.mockReturnValue(child);
    const { client } = createClient();
    await startClient(client, child);

    const disposal = client.disposeAsync({ timeoutMs: 10_000 });
    // Flush the microtask that sends the dispose request without advancing the
    // drain timer (`vi.waitFor` would advance fake timers past the reserve).
    await vi.advanceTimersByTimeAsync(0);
    expect(requestFor(child, "dispose")).toBeDefined();
    // The drain window is the caller's budget minus the escalation reserve
    // (SIGTERM grace plus the bounded join after the forced kill).
    const drainBudgetMs = 10_000 - BACKEND_HOST_DISPOSAL_FORCE_KILL_RESERVE_MS;
    await vi.advanceTimersByTimeAsync(drainBudgetMs - 1);
    expect(awaitTerminationMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await disposal;
    expect(awaitTerminationMock).toHaveBeenCalledExactlyOnceWith(child, {
      graceMs: BACKEND_HOST_FORCE_KILL_GRACE_MS,
    });
  });

  it("escalates only after the draining backend answers its own dispose request", async () => {
    vi.useFakeTimers();
    const child = makeFakeChild();
    forkMock.mockReturnValue(child);
    const { client } = createClient();
    await startClient(client, child);

    const disposal = client.disposeAsync({ timeoutMs: 10_000 });
    await vi.advanceTimersByTimeAsync(0);
    const disposeRequest = requestFor(child, "dispose");
    expect(awaitTerminationMock).not.toHaveBeenCalled();

    // The backend's own drain answer releases disposal before the caller's
    // budget expires: admitted work is joined first, then the child is retired.
    reply(child, disposeRequest);
    await vi.advanceTimersByTimeAsync(0);
    expect(awaitTerminationMock).toHaveBeenCalledExactlyOnceWith(child, {
      graceMs: BACKEND_HOST_FORCE_KILL_GRACE_MS,
    });
    await disposal;
  });

  it("retains a failed generation and parks the respawn when the bounded join fails", async () => {
    vi.useFakeTimers();
    const first = makeFakeChild(1);
    const second = makeFakeChild(2);
    forkMock.mockReturnValueOnce(first).mockReturnValueOnce(second);
    const { client } = createClient();
    await vi.waitFor(() => expect(requests(first)).toHaveLength(1));

    awaitTerminationMock.mockRejectedValueOnce(new Error("exit was not confirmed"));
    replyFailure(first, requestFor(first, "initialize"), "database is locked");
    await vi.waitFor(() => expect(awaitTerminationMock).toHaveBeenCalledTimes(1));

    // An unconfirmed generation blocks successor admission...
    await vi.advanceTimersByTimeAsync(60_000);
    expect(forkMock).toHaveBeenCalledTimes(1);

    // ...and it stays reachable: the next disposal retries the bounded join.
    const disposal = client.disposeAsync({ timeoutMs: 0 });
    await vi.waitFor(() => expect(awaitTerminationMock).toHaveBeenCalledTimes(2));
    expect(forkMock).toHaveBeenCalledTimes(1);
    await disposal;
  });

  it("escalates an IPC-fatal child and shares one retirement with disposal", async () => {
    vi.useFakeTimers();
    const child = makeFakeChild();
    forkMock.mockReturnValue(child);
    const { client } = createClient();
    await startClient(client, child);

    const retirementGate = Promise.withResolvers<void>();
    awaitTerminationMock.mockReturnValueOnce(retirementGate.promise);
    child.send.mockImplementation((_message: unknown, callback?: SendCallback) => {
      callback?.(new Error("EPIPE"));
      return true;
    });
    const call = client.callDatabase("dbGetProjects", {});
    await expect(call).rejects.toThrow("Supervisor IPC send failed permanently: EPIPE");
    expect(awaitTerminationMock).toHaveBeenCalledExactlyOnceWith(child, {
      graceMs: BACKEND_HOST_FORCE_KILL_GRACE_MS,
    });

    // A fatally stuck child is retained; no successor is admitted while its
    // exit is unconfirmed.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(forkMock).toHaveBeenCalledTimes(1);

    // Disposal joins the same retirement instead of racing a second one.
    const disposal = client.disposeAsync({ timeoutMs: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(awaitTerminationMock).toHaveBeenCalledTimes(1);

    child.emit("exit", 1);
    retirementGate.resolve();
    await disposal;
    expect(forkMock).toHaveBeenCalledTimes(1);
  });

  it("rejects an in-flight request when the backend exits", async () => {
    vi.useFakeTimers();
    const child = makeFakeChild(1);
    forkMock.mockReturnValue(child);
    const { client } = createClient();
    await startClient(client, child);

    const call = client.callDatabase("dbGetProjects", {});
    await vi.waitFor(() => expect(requests(child)).toHaveLength(3));
    child.emit("exit", 1);

    await expect(call).rejects.toThrow("Backend host exited");
  });

  it("keeps recovery waiters alive across a failed initialization and completes on the next spawn", async () => {
    vi.useFakeTimers();
    const first = makeFakeChild(1);
    const second = makeFakeChild(2);
    const third = makeFakeChild(3);
    forkMock.mockReturnValueOnce(first).mockReturnValueOnce(second).mockReturnValueOnce(third);
    const { client } = createClient();
    await startClient(client, first);

    first.emit("exit", 1);
    const call = client.callDatabase("dbGetProjects", {});
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(requests(second)).toHaveLength(1));
    replyFailure(second, requestFor(second, "initialize"), "schema validation failed");
    await vi.waitFor(() =>
      expect(awaitTerminationMock).toHaveBeenCalledWith(second, {
        graceMs: BACKEND_HOST_FORCE_KILL_GRACE_MS,
      }),
    );

    second.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(requests(third)).toHaveLength(1));
    reply(third, requestFor(third, "initialize"));
    await vi.waitFor(() => expect(requests(third)).toHaveLength(3));
    expect(requestFor(third, "start-supervisor")).toBeDefined();
    reply(third, requestFor(third, "start-supervisor"));
    reply(third, requestFor(third, "call-database"), [{ id: "project" }]);

    await expect(call).resolves.toEqual([{ id: "project" }]);
  });

  it("lets the first caller survive a failed first initialization and complete on the retried spawn", async () => {
    vi.useFakeTimers();
    const first = makeFakeChild(1);
    const second = makeFakeChild(2);
    forkMock.mockReturnValueOnce(first).mockReturnValueOnce(second);
    const { client } = createClient();
    const start = client.startSupervisor();
    const call = client.callDatabase("dbGetProjects", {});

    await vi.waitFor(() => expect(requests(first)).toHaveLength(1));
    replyFailure(first, requestFor(first, "initialize"), "database is locked");
    await vi.waitFor(() =>
      expect(awaitTerminationMock).toHaveBeenCalledWith(first, {
        graceMs: BACKEND_HOST_FORCE_KILL_GRACE_MS,
      }),
    );

    first.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(requests(second)).toHaveLength(1));
    reply(second, requestFor(second, "initialize"));
    await vi.waitFor(() => expect(requests(second)).toHaveLength(3));
    // The respawn hook and the parked caller share one start flight: the
    // requested supervisor start is neither dropped nor duplicated.
    expect(requests(second).filter((r) => r.operation === "start-supervisor")).toHaveLength(1);
    expect(requestFor(second, "start-supervisor")).toMatchObject({
      payload: { extraEnv: { PORACODE_BROWSER_MCP_URL: "http://127.0.0.1" } },
    });
    for (const request of requests(second)) {
      if (request.operation === "start-supervisor") reply(second, request);
      if (request.operation === "call-database") reply(second, request, [{ id: "project" }]);
    }

    await start;
    await expect(call).resolves.toEqual([{ id: "project" }]);
    expect(requests(second).filter((r) => r.operation === "start-supervisor")).toHaveLength(1);
  });

  it.each(["initialize", "start-supervisor"] as const)(
    "retires Blood before the single Rust retry after failed %s",
    async (operation) => {
      vi.useFakeTimers();
      const first = makeFakeChild(1),
        second = makeFakeChild(2);
      forkMock.mockReturnValueOnce(first).mockReturnValueOnce(second);
      const backend = new DesktopHelperBackend("/resources", "blood", {
        hostd: "blood/hostd",
        "computer-use": "blood/computer-use-helper/target/helper",
        "hostdb-writer": "blood/writer",
        cli: "blood/cli",
        execd: "blood/execd",
        credstore: "blood/credstore",
        "mcp-relay": "blood/mcp",
        "git-helper": "blood/git",
        "usage-scanner": "blood/scan",
        hook: "hook",
        "chrome-native-host": "chrome",
        relay: "blood/relay",
      });
      const computerUse = {
        helperRootDir: resolvePath("assets/computer-use-helper"),
        stateDir: "state",
        ...(operation === "initialize" ? { lockedUseResourcesDir: "custom" } : {}),
      };
      const { client } = createClient(undefined, { helperBackend: backend, computerUse });
      const start = client.startSupervisor();
      const env = (index: number) =>
        (forkMock.mock.calls[index]![2] as { env: NodeJS.ProcessEnv }).env;
      expect(forkMock.mock.calls[0]![0]).toBe("blood/hostd");
      expect(env(0)).toMatchObject({
        PORACODE_COMPUTER_USE_HELPER_ROOT: join("blood", "computer-use-helper"),
      });
      for (const slot of [
        "HOSTD",
        "HOSTDB_WRITER",
        "COMPUTER_USE_HELPER",
        "CLI",
        "HOOK",
        "CHROME_NATIVE_HOST",
      ])
        expect(env(0)[`PORACODE_${slot}_BIN`]).toBeUndefined();
      await vi.waitFor(() => expect(requests(first)).toHaveLength(1));
      expect(requestFor(first, "initialize")).toMatchObject({
        payload: {
          desktop: {
            computerUse: {
              helperRootDir: join("blood", "computer-use-helper"),
              lockedUseResourcesDir:
                computerUse.lockedUseResourcesDir ?? resolvePath("assets/locked-computer-use"),
            },
          },
        },
      });
      expect(env(0).PORACODE_EXECD_PATH).toBe("blood/execd");
      if (operation === "start-supervisor") reply(first, requestFor(first, "initialize"));
      await vi.waitFor(() => expect(requests(first).at(-1)?.operation).toBe(operation));
      replyFailure(first, requestFor(first, operation), "failed to start");
      await vi.waitFor(() => expect(backend.blood).toBe(false));
      await vi.advanceTimersByTimeAsync(2000);
      expect(forkMock).toHaveBeenCalledTimes(1);
      first.emit("exit", 1);
      await vi.advanceTimersByTimeAsync(1000);
      expect(forkMock).toHaveBeenCalledTimes(2);
      expect(forkMock.mock.calls[1]![0]).toBe("/dist/backendHost.cjs");
      expect(JSON.stringify(env(1))).not.toContain("blood/writer");
      expect(requestFor(second, "initialize")).toMatchObject({
        payload: { desktop: { computerUse } },
      });
      expect(env(1).PORACODE_HOSTD_BIN).toBeUndefined();
      expect(env(1).PORACODE_COMPUTER_USE_HELPER_ROOT).toBeUndefined();
      expect(env(1).PORACODE_CLI_BIN).toBeUndefined();
      expect(env(1).PORACODE_HELPER_FALLBACK).toBe("initialization");
      expect(env(1).PORACODE_EXECD_PATH).toBeUndefined();
      expect(env(1).PORACODE_MCP_RELAY_BIN).toBeUndefined();
      expect(env(1).PORACODE_GIT_HELPER_BIN).toBeUndefined();
      reply(second, requestFor(second, "initialize"));
      await vi.waitFor(() => expect(requests(second)).toHaveLength(2));
      reply(second, requestFor(second, "start-supervisor"));
      await start;
      await vi.advanceTimersByTimeAsync(60000);
      expect(forkMock).toHaveBeenCalledTimes(2);
    },
  );

  it("bounds respawn attempts after repeated initialization failures", async () => {
    vi.useFakeTimers();
    const children = [
      makeFakeChild(1),
      makeFakeChild(2),
      makeFakeChild(3),
      makeFakeChild(4),
      makeFakeChild(5),
    ];
    forkMock.mockImplementation(() => children[forkMock.mock.calls.length - 1]!);
    // A long waiter budget proves waiters survive every transient failure and
    // are then rejected by the bounded give-up instead of their own timeout.
    const { client, reportError } = createClient(undefined, { initWaitTimeoutMs: 60_000 });
    const call = client.callDatabase("dbGetProjects", {});
    // Attach a quiet handler early so the give-up rejection is not flagged as
    // unhandled while the retry loop is still running.
    void call.catch(() => undefined);

    for (const [index, child] of children.entries()) {
      if (index > 0) await vi.advanceTimersByTimeAsync(2 ** (index - 1) * 1_000);
      await vi.waitFor(() => expect(requests(child)).toHaveLength(1));
      replyFailure(child, requestFor(child, "initialize"), `failure ${index + 1}`);
      await vi.waitFor(() =>
        expect(awaitTerminationMock).toHaveBeenCalledWith(child, {
          graceMs: BACKEND_HOST_FORCE_KILL_GRACE_MS,
        }),
      );
      // Only a confirmed exit releases the parked respawn.
      child.emit("exit", 1);
    }

    await expect(call).rejects.toThrow("failed to initialize after 5 consecutive attempts");
    expect(reportError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("failed to initialize after 5") }),
      expect.objectContaining({ "poracode.feature_area": "backend-host" }),
    );
    expect(forkMock).toHaveBeenCalledTimes(5);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(forkMock).toHaveBeenCalledTimes(5);
    await client.disposeAsync();
  });

  it("resets the respawn backoff after a successful initialization", async () => {
    vi.useFakeTimers();
    const children = [makeFakeChild(1), makeFakeChild(2), makeFakeChild(3), makeFakeChild(4)];
    forkMock.mockImplementation(() => children[forkMock.mock.calls.length - 1]!);
    const { client } = createClient();
    await startClient(client, children[0]!);

    children[0]!.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(requests(children[1]!)).toHaveLength(1));
    replyFailure(children[1]!, requestFor(children[1]!, "initialize"), "transient");
    await vi.waitFor(() =>
      expect(awaitTerminationMock).toHaveBeenCalledWith(children[1]!, {
        graceMs: BACKEND_HOST_FORCE_KILL_GRACE_MS,
      }),
    );
    children[1]!.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(requests(children[2]!)).toHaveLength(1));
    reply(children[2]!, requestFor(children[2]!, "initialize"));

    children[2]!.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(999);
    expect(forkMock).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(forkMock).toHaveBeenCalledTimes(4);

    const disposal = client.disposeAsync();
    await vi.advanceTimersByTimeAsync(BACKEND_HOST_DISPOSE_TIMEOUT_MS);
    await disposal;
  });

  it("stops recovery on disposal and ignores stale messages from a replaced child", async () => {
    vi.useFakeTimers();
    const first = makeFakeChild(1);
    const second = makeFakeChild(2);
    forkMock.mockReturnValueOnce(first).mockReturnValueOnce(second);
    const { client, onThreadActivity } = createClient();
    await startClient(client, first);

    first.emit("exit", 1);
    const call = client.callDatabase("dbGetProjects", {});
    // Attach a quiet handler early so the disposal rejection is not flagged as
    // unhandled before its assertion runs.
    void call.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(requests(second)).toHaveLength(1));

    reply(first, requestFor(first, "initialize"));
    first.emit("message", {
      version: BACKEND_HOST_PROTOCOL_VERSION,
      kind: "native-thread-activity",
      changes: [{ threadId: "stale", active: true }] satisfies NativeThreadActivityChange[],
    });
    expect(onThreadActivity).not.toHaveBeenCalled();

    const disposal = client.disposeAsync();
    await vi.advanceTimersByTimeAsync(BACKEND_HOST_DISPOSE_TIMEOUT_MS);
    await disposal;

    await expect(call).rejects.toThrow("Backend host disposed.");
    expect(forkMock).toHaveBeenCalledTimes(2);
    expect(awaitTerminationMock).toHaveBeenLastCalledWith(second, {
      graceMs: BACKEND_HOST_FORCE_KILL_GRACE_MS,
    });

    await vi.advanceTimersByTimeAsync(30_000);
    expect(forkMock).toHaveBeenCalledTimes(2);
  });

  it("keeps waiters parked when a recovery spawn fails and completes on the next spawn", async () => {
    vi.useFakeTimers();
    const first = makeFakeChild(1);
    const third = makeFakeChild(3);
    forkMock.mockReturnValueOnce(first).mockReturnValueOnce(null).mockReturnValueOnce(third);
    const { client, reportError } = createClient();
    await startClient(client, first);

    first.emit("exit", 1);
    const call = client.callDatabase("dbGetProjects", {});
    await vi.advanceTimersByTimeAsync(1_000);
    expect(forkMock).toHaveBeenCalledTimes(2);
    expect(reportError).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Failed to spawn backend host." }),
      expect.objectContaining({ "poracode.feature_area": "backend-host" }),
    );

    // The parked caller survives the failed spawn and completes on the next
    // one instead of being rejected by it.
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(requests(third)).toHaveLength(1));
    reply(third, requestFor(third, "initialize"));
    await vi.waitFor(() => expect(requests(third)).toHaveLength(3));
    reply(third, requestFor(third, "start-supervisor"));
    reply(third, requestFor(third, "call-database"), [{ id: "project" }]);

    await expect(call).resolves.toEqual([{ id: "project" }]);
    const disposal = client.disposeAsync();
    await vi.advanceTimersByTimeAsync(BACKEND_HOST_DISPOSE_TIMEOUT_MS);
    await disposal;
  });

  it("rejects start with the bounded fatal error when every fork fails", async () => {
    vi.useFakeTimers();
    forkMock.mockReturnValue(null);
    const { client, reportError } = createClient();

    const start = client.startSupervisor();
    void start.catch(() => undefined);
    // Five failed forks with 1+2+4+8s of backoff between them.
    await vi.advanceTimersByTimeAsync(15_000);

    await expect(start).rejects.toThrow(
      "Backend host failed to initialize after 5 consecutive attempts: Failed to spawn backend host.",
    );
    expect(forkMock).toHaveBeenCalledTimes(5);
    expect(reportError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining("Failed to spawn backend host."),
      }),
      expect.objectContaining({ "poracode.feature_area": "backend-host" }),
    );

    await vi.advanceTimersByTimeAsync(60_000);
    expect(forkMock).toHaveBeenCalledTimes(5);
    await client.disposeAsync();
  });

  it("times out waiters if backend recovery never initializes", async () => {
    const first = makeFakeChild(1);
    const second = makeFakeChild(2);
    forkMock.mockReturnValueOnce(first).mockReturnValueOnce(second);
    const { client } = createClient(undefined, { initWaitTimeoutMs: 20 });
    await startClient(client, first);

    first.emit("exit", 1);
    const call = client.callDatabase("dbGetProjects", {});

    await expect(call).rejects.toThrow("Backend host initialization timed out.");
    await client.disposeAsync();
  });

  it("never dispatches the deleted renderer-stream ownership operation", async () => {
    vi.useFakeTimers();
    const child = makeFakeChild();
    forkMock.mockReturnValue(child);
    const { client } = createClient();
    await startClient(client, child);

    // The renderer-stream leg is gone (V5 plan 2.5): a full lifecycle session
    // dispatches only the surviving operations — never the deleted ownership
    // table push.
    const disposal = client.disposeAsync();
    await vi.advanceTimersByTimeAsync(BACKEND_HOST_DISPOSE_TIMEOUT_MS);
    await disposal;
    const dispatched = new Set(requests(child).map((r) => r.operation as string));
    expect(dispatched.has("set-renderer-stream-ownership")).toBe(false);
    expect(dispatched.has("initialize")).toBe(true);
  });

  it("allows a healthy 7s supervisor drain during unbounded disposal before terminating", async () => {
    vi.useFakeTimers();
    const child = makeFakeChild();
    forkMock.mockReturnValue(child);
    const { client } = createClient();
    await startClient(client, child);

    const disposal = client.disposeAsync();
    await vi.advanceTimersByTimeAsync(0);
    const disposeRequest = requestFor(child, "dispose");

    // 7_000ms covers supervisor's 5s+1s drain and managed_supervisor's 7s wait.
    await vi.advanceTimersByTimeAsync(7_000);
    expect(awaitTerminationMock).not.toHaveBeenCalled();

    reply(child, disposeRequest);
    await disposal;
    expect(awaitTerminationMock).toHaveBeenCalledExactlyOnceWith(child, {
      graceMs: BACKEND_HOST_FORCE_KILL_GRACE_MS,
    });
  });

  it("allows a 6s supervisor drain inside the 10s desktop quit disposal budget", async () => {
    vi.useFakeTimers();
    const child = makeFakeChild();
    forkMock.mockReturnValue(child);
    const { client } = createClient();
    await startClient(client, child);

    const disposal = client.disposeAsync({ timeoutMs: 10_000 });
    await vi.advanceTimersByTimeAsync(0);
    const disposeRequest = requestFor(child, "dispose");

    // 5_999ms leaves the full supervisor 5s+1s budget un-interrupted by SIGTERM.
    await vi.advanceTimersByTimeAsync(5_999);
    expect(awaitTerminationMock).not.toHaveBeenCalled();

    reply(child, disposeRequest);
    await disposal;
    expect(awaitTerminationMock).toHaveBeenCalledExactlyOnceWith(child, {
      graceMs: BACKEND_HOST_FORCE_KILL_GRACE_MS,
    });
  });

  it("preserves provider credentials and the custom pairing app in the desktop host", async () => {
    const keep = {
      PROVIDER_API_KEY: "key",
      GH_TOKEN: "gh",
      AWS_SECRET_ACCESS_KEY: "aws",
      PORACODE_REMOTE_ACCESS_PAIRING_APP_URL: "https://pair.example",
    };
    for (const [key, value] of Object.entries(keep)) vi.stubEnv(key, value);
    forkMock.mockReturnValue(makeFakeChild());
    const { client } = createClient();
    try {
      expect(forkMock.mock.calls[0]?.[2]).toMatchObject({ env: keep });
    } finally {
      vi.unstubAllEnvs();
      await client.disposeAsync({ timeoutMs: 0 });
    }
  });

  it.each([
    "PORACODE_HOSTD_FRAMED_IPC_TOKEN",
    "poracode_hostd_framed_ipc_token",
    "PORACODE_SECRET_STORAGE_KEY",
    "PORACODE_PAIRING_URL",
    "poracode_nonce",
    "PORACODE_HOSTD_SUPERVISOR_FRAMED_TOKEN",
    "PORACODE_HOSTD_RELAY_ORIGIN_SECRET",
    "PORACODE_HOSTD_RELAY_SECRET",
    "poracode_hostd_hook_secret",
    "poracode_hook_secret",
    "PORACODE_BROWSER_MCP_TOKEN",
    "PORACODE_DEVICE_WORKSPACE_AGENT_KEY",
    "PORACODE_ATTACH_URL",
    "poracode_cli_bin",
  ])("omits the standalone IPC token override from private desktop launches (%s)", async (key) => {
    vi.stubEnv(key, "test-override");
    forkMock.mockReturnValue(makeFakeChild());
    const { client } = createClient();
    try {
      const options = forkMock.mock.calls[0]?.[2] as { env: NodeJS.ProcessEnv };
      expect(
        Object.keys(options.env).some((name) => name.toUpperCase() === key.toUpperCase()),
      ).toBe(false);
      expect(process.env[key] === "test-override").toBe(true);
    } finally {
      vi.unstubAllEnvs();
      await client.disposeAsync({ timeoutMs: 0 });
    }
  });

  it.each(["win32", "linux"] as const)(
    "keeps partial readiness and crash diagnostics private on %s",
    async (platform) => {
      const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const child = makeFakeChild();
      Object.assign(child, { stdout, stderr });
      forkMock.mockReturnValue(child);
      const output = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      const errors = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      let client: BackendHostClient | undefined;
      try {
        Object.defineProperty(process, "platform", { value: platform, configurable: true });
        ({ client } = createClient());
        stdout.write('{"type":"ready","desktopIpc":{"token":"private-');
        stdout.write('readiness-token"}}\n');
        stderr.write("nonce=private-marker");
        expect(output).not.toHaveBeenCalled();
        expect(errors).not.toHaveBeenCalled();
      } finally {
        if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
        output.mockRestore();
        errors.mockRestore();
        await client?.disposeAsync({ timeoutMs: 0 });
      }
    },
  );

  it.each([
    ["win32", "x64"],
    ["darwin", "arm64"],
  ])("passes the staged %s %s Hub and Electron ABI only when present", (os, cpu) => {
    const root = mkdtempSync(join(tmpdir(), "poracode-hub-args-"));
    const platform = Object.getOwnPropertyDescriptor(process, "platform");
    const arch = Object.getOwnPropertyDescriptor(process, "arch");
    const electron = Object.getOwnPropertyDescriptor(process.versions, "electron");
    try {
      Object.defineProperty(process, "platform", { value: os, configurable: true });
      Object.defineProperty(process, "arch", { value: cpu, configurable: true });
      Object.defineProperty(process.versions, "electron", { value: "test", configurable: true });
      forkMock.mockReturnValue(makeFakeChild());
      const { client } = createClient(undefined, { bundledPluginsDir: join(root, "plugins") });
      const argsFor = () => (client as unknown as { buildHostdArgs(): string[] }).buildHostdArgs();
      expect(argsFor()).not.toContain("--device-hub-root");
      const hub = join(root, "device-hub", `${os}-${cpu}`);
      mkdirSync(hub, { recursive: true });
      writeFileSync(join(hub, "manifest.json"), "{}");
      const args = argsFor();
      Object.defineProperty(process, "arch", { value: "ia32", configurable: true });
      mkdirSync(join(root, "device-hub", `${os}-ia32`));
      writeFileSync(join(root, "device-hub", `${os}-ia32`, "manifest.json"), "{}");
      expect(argsFor()).not.toContain("--device-hub-root");
      expect(args[args.indexOf("--device-hub-root") + 1]).toBe(hub);
      expect(args[args.indexOf("--device-hub-abi") + 1]).toBe(process.versions.modules);
      expect(args).toContain("--electron-run-as-node");
      expect(args).toContain("--exit-on-stdin-eof");
      expect(args.includes("--fd3")).toBe(os !== "win32");
      expect(args[args.indexOf("--supervisor-entry") + 1]).toBe("/dist/supervisor.cjs");
      expect(args[args.indexOf("--supervisor-executable") + 1]).toBe(process.execPath);
    } finally {
      if (platform) Object.defineProperty(process, "platform", platform);
      if (arch) Object.defineProperty(process, "arch", arch);
      if (electron) Object.defineProperty(process.versions, "electron", electron);
      else Reflect.deleteProperty(process.versions, "electron");
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("includes --build-version and desktop IPC arguments when launching native hostd", () => {
    const client = new BackendHostClient({
      backendHostPath: "/dist/poracode-hostd",
      initialize: {
        baseDir: "/data",
        dbPath: "/data/state.sqlite",
        desktop: {
          channel: "nightly",
          settingsPath: "/data/settings.json",
          localControl: {
            version: 1,
            profileNamespace: "/profile",
            ownerGeneration: "11111111-1111-4111-8111-111111111111",
          },
          dataFencePath: "/profile.host-data.sqlite",
        },
        supervisor: {
          appVersion: "2.0.0-nightly.1",
          isDev: false,
          supervisorPath: "/dist/supervisor.cjs",
          wslHelpersDir: "/wsl",
          secretStorageKey: "secret",
          preferUiResponsiveness: true,
        },
      },
      resolveExtraEnv: () => ({}),
      assignPid: async () => undefined,
      reportError: () => undefined,
      handleNativeRequest: async () => null,
      onNativeEvent: () => undefined,
      onThreadActivity: () => undefined,
      onReset: () => undefined,
    });
    const args = (client as unknown as { buildHostdArgs(): string[] }).buildHostdArgs();
    expect(args).toContain("--desktop-ipc");
    expect(args).toContain("--delegated-owner");
    expect(args).toContain("--build-version");
    expect(args).toContain("2.0.0-nightly.1");
    expect(args).toContain("--host-control");
    expect(args[args.indexOf("--profile-namespace") + 1]).toBe("/profile");
    expect(args).toContain("--owner-generation");
    expect(args).toContain("11111111-1111-4111-8111-111111111111");
  });
});

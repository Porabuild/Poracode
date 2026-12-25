import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Thread } from "@/shared/contracts";
import { RemoteClientError, type RemoteDesktopClient } from "@/shared/remote/client";
import {
  APP_CROSS_HOST_THREAD_READ_TIMEOUT_MS,
  crossHostReadRelayRegistrationSchema,
  crossHostReadRelayResultSchema,
  encodeBoundCrossHostThreadReference,
  encodePortableCrossHostThreadReference,
  parseBoundCrossHostThreadReference,
  type AppCrossHostThreadReadRequest,
  type AppCrossHostThreadReadResult,
  type BoundCrossHostThreadReference,
  type CrossHostReadRelayCancel,
  type CrossHostReadRelayRegistration,
  type CrossHostReadRelayRequest,
} from "@/shared/contracts/appCrossHostThreadRead";
import { subscribePairedProjectsChanged } from "@/renderer/state/projectRepositories/projectsChanged";
import type { CrossHostThreadSource } from "@/renderer/actions/crossHostThreadRead";

class TestCrossHostReadRelay {
  private readonly epoch = randomUUID();
  private readonly secret = randomBytes(32);
  private readonly sockets = new Map<
    string,
    {
      readonly sessionId: string;
      readonly nonce: string;
      readonly send: (frame: CrossHostReadRelayRequest | CrossHostReadRelayCancel) => boolean;
    }
  >();
  private readonly bindings = new Map<
    string,
    {
      readonly socket: { readonly sessionId: string; readonly nonce: string };
      readonly registration: CrossHostReadRelayRegistration;
      readonly expiresAt: number;
    }
  >();
  private readonly pending = new Map<
    string,
    (result: AppCrossHostThreadReadResult | Error) => void
  >();

  private digest(value: unknown): string {
    return createHmac("sha256", this.secret).update(JSON.stringify(value)).digest("base64url");
  }

  private proof(target: string, ref: Omit<BoundCrossHostThreadReference, "proof">): string {
    return this.digest([
      "reference",
      target,
      ref.sourceHostId,
      ref.sourceThreadId,
      ref.grantId,
      ref.brokerEpoch,
      ref.owner,
      ref.responder,
    ]);
  }

  connect(
    sessionId: string,
    nonce: string,
    send: (frame: CrossHostReadRelayRequest | CrossHostReadRelayCancel) => boolean,
  ): () => void {
    const key = `${sessionId}:${nonce}`;
    const socket = { sessionId, nonce, send };
    this.sockets.set(key, socket);
    return () => {
      if (this.sockets.get(key) !== socket) return;
      this.sockets.delete(key);
      for (const [bKey, binding] of this.bindings) {
        if (binding.socket === socket) this.bindings.delete(bKey);
      }
    };
  }

  register(sessionId: string, input: unknown): string | undefined {
    const parsed = crossHostReadRelayRegistrationSchema.safeParse(input);
    if (!parsed.success) return undefined;
    const reg = parsed.data;
    const socket = reg.socketNonce
      ? this.sockets.get(`${sessionId}:${reg.socketNonce}`)
      : undefined;
    if (reg.responder === "relay" && !socket) return undefined;
    const owner = this.digest(["principal", sessionId]);
    let ref = reg.reference;
    if (ref) {
      const bound = parseBoundCrossHostThreadReference(ref);
      if (!bound || bound.brokerEpoch !== this.epoch || bound.owner !== owner) return undefined;
      const expected = this.proof(reg.targetThreadId, bound);
      if (!timingSafeEqual(Buffer.from(bound.proof), Buffer.from(expected))) return undefined;
    } else {
      const bound = {
        sourceHostId: reg.sourceHostId,
        sourceThreadId: reg.sourceThreadId,
        grantId: reg.grantId,
        brokerEpoch: this.epoch,
        owner,
        responder: reg.responder,
      };
      ref = encodeBoundCrossHostThreadReference({
        ...bound,
        proof: this.proof(reg.targetThreadId, bound),
      });
    }
    if (socket) {
      this.bindings.set(JSON.stringify([reg.targetThreadId, ref]), {
        socket,
        registration: reg,
        expiresAt: Date.now() + reg.ttlMs,
      });
    }
    return ref;
  }

  hasBinding(targetThreadId: string, reference: string): boolean {
    const binding = this.bindings.get(JSON.stringify([targetThreadId, reference]));
    return Boolean(
      binding &&
      binding.expiresAt > Date.now() &&
      this.sockets.has(`${binding.socket.sessionId}:${binding.socket.nonce}`),
    );
  }

  read(
    targetThreadId: string,
    request: AppCrossHostThreadReadRequest,
  ): Promise<AppCrossHostThreadReadResult> {
    const binding = this.bindings.get(JSON.stringify([targetThreadId, request.threadId]));
    if (!binding || !this.hasBinding(targetThreadId, request.threadId)) {
      return Promise.reject(Object.assign(new Error("unavailable"), { code: "unavailable" }));
    }
    const socket = this.sockets.get(`${binding.socket.sessionId}:${binding.socket.nonce}`)!;
    const frame: CrossHostReadRelayRequest = {
      type: "cross-host-read-request",
      requestId: randomUUID(),
      targetThreadId,
      reference: request.threadId,
      sourceHostId: binding.registration.sourceHostId,
      sourceThreadId: binding.registration.sourceThreadId,
      grantId: binding.registration.grantId,
      timeoutMs: APP_CROSS_HOST_THREAD_READ_TIMEOUT_MS,
      ...(request.limit !== undefined ? { limit: request.limit } : {}),
      ...(request.before !== undefined ? { before: request.before } : {}),
    };
    return new Promise((resolve, reject) => {
      this.pending.set(frame.requestId, (result) => {
        if (result instanceof Error) reject(result);
        else resolve(result);
      });
      socket.send(frame);
    });
  }

  respond(_sessionId: string, _nonce: string, raw: unknown): void {
    const parsed = crossHostReadRelayResultSchema.safeParse(raw);
    if (!parsed.success) return;
    const settle = this.pending.get(parsed.data.requestId);
    if (!settle) return;
    this.pending.delete(parsed.data.requestId);
    if (parsed.data.outcome.status === "ok") settle(parsed.data.outcome.page);
    else
      settle(
        Object.assign(new Error(parsed.data.outcome.code), { code: parsed.data.outcome.code }),
      );
  }
}
import type { RemoteServersState } from "./types";
import {
  CLIENT_ENGINE_LANE_MAX_PENDING,
  CLIENT_ENGINE_PROTOCOL_VERSION,
  type ClientEngineRequest,
  type ClientEngineResponse,
} from "@/renderer/state/remote/engine/protocol";
import { decodeRemoteSocketFrame } from "@/renderer/state/remote/engine/decode";
import {
  getRemoteSocketEngine,
  resetClientEngineHostForTests,
} from "@/renderer/state/remote/engine";
import {
  readBoundedHistoryTail,
  __resetBoundedHistoryRegistryForTest,
} from "./catalog/boundedHistoryRegistry";
import { recordBoundedHistoryTail } from "./catalog/boundedHistoryTail.testSupport";
import {
  __resetEventSocketRegistryForTest,
  bumpRemoteServerGeneration,
  bumpRemoteServerSnapshotSeq,
  clearRemoteServerEventSocketConnectTimeout,
  clearRemoteServerEventSocketHealth,
  deleteRemoteServerEventSocketEntry,
  getRemoteServerEventSocketEntry,
  remoteServerSnapshotEpoch,
  remoteServerSnapshotSeq,
  setRemoteServerSnapshotSeq,
} from "./eventSocketRegistry";
import {
  connectionRefreshSubject,
  forgetRefreshTokenForSubject,
  rememberRefreshToken,
  rememberRefreshTokenForSubject,
  remoteEnvironmentRefreshSubject,
} from "./refreshTokens";
import {
  startRemoteServerEventStream,
  type StartRemoteServerEventStreamDeps,
} from "./eventSocketSession";
import {
  configureBoundedCatalogController,
  noteBoundedCatalogLegacy,
  __resetBoundedCatalogForTest,
  type BoundedCatalogDeps,
} from "./catalog/boundedCatalogController";
import {
  __resetBoundedCatalogChangesCapabilityForTest,
  noteBoundedCatalogChangesCapability,
} from "@/renderer/state/remote/boundedCatalogChangesCapability";
import type { TerminalConnectionCapabilities } from "./terminalCapabilities";
import {
  clearLiveObservedCrossagentItems,
  markLiveCrossagentItems,
  terminateStaleSubAgentItems,
} from "@/renderer/state/slices/staleSubAgents";
import type { RuntimeChatItem } from "@/renderer/state/slices/runtimeEventSlice";
import { emitRemoteTerminalReset } from "@/renderer/state/remoteTerminalFeed";

// ── Module seams under test ──────────────────────────────────────────
// The session's collaborators are heavy renderer stores; this suite stubs the
// store mutators and keeps the transport-side logic (cursor rules, gap
// detection, recovery queueing, engine integration) real.

const remoteState = vi.hoisted(() => ({
  resetRemoteThreadProjection: vi.fn<(...args: unknown[]) => void>(),
  applyThreadSnapshot: vi.fn<() => { installedAuthoritativeHistory: boolean }>(() => ({
    installedAuthoritativeHistory: true,
  })),
  dispatchRemoteSupervisorEvent: vi.fn<(...args: unknown[]) => void>(),
  noteRuntimeHistoryBaselines: vi.fn<(threadIds: readonly string[]) => void>(),
  recoverRuntimeHistory: vi.fn<(threadId: string) => void>(),
  discardQueuedRuntimeEvents: vi.fn<(threadId: string) => void>(),
  collectRuntimeEventsFromSupervisoryMessage: (
    value: unknown,
  ): Array<{
    threadId: string;
    events: unknown[];
  }> => {
    if (!value || typeof value !== "object") return [];
    const record = value as {
      type?: unknown;
      threadId?: unknown;
      event?: unknown;
      events?: unknown;
      batches?: unknown;
    };
    if (record.type === "thread-runtime-event" && typeof record.threadId === "string") {
      return [{ threadId: record.threadId, events: [record.event] }];
    }
    if (record.type === "thread-runtime-events" && typeof record.threadId === "string") {
      return [
        { threadId: record.threadId, events: Array.isArray(record.events) ? record.events : [] },
      ];
    }
    if (record.type === "thread-runtime-events-multi" && Array.isArray(record.batches)) {
      return record.batches.map((batch) => {
        const b = batch as { threadId?: unknown; events?: unknown };
        return {
          threadId: typeof b.threadId === "string" ? b.threadId : "",
          events: Array.isArray(b.events) ? b.events : [],
        };
      });
    }
    return [];
  },
}));

vi.mock("@/renderer/state/remote", () => remoteState);
vi.mock("@/renderer/state/remote/sync", () => remoteState);
vi.mock("@/renderer/state/remote/resetThreadProjection", () => ({
  resetRemoteThreadProjection: remoteState.resetRemoteThreadProjection,
}));

vi.mock("@/renderer/state/appStore", () => ({
  useAppStore: {
    getState: () => ({ provisioningWorktreeThreadIds: {}, threads: [] }),
  },
}));

vi.mock("@/renderer/state/threadFollowUpQueueStore", () => ({
  captureThreadFollowUpQueueSnapshot: vi.fn<() => Record<string, never>>(() => ({})),
}));

vi.mock("@/renderer/state/remoteProjection", () => ({
  projectRemoteThreadEvent: (_desktopId: string, event: unknown) => event,
  projectRemoteThreadSnapshot: (_desktopId: string, snapshot: unknown) => snapshot,
  remoteThreadId: (desktopId: string, threadId: string) => `${desktopId}:${threadId}`,
}));

vi.mock("@/renderer/state/remoteTerminalFeed", () => ({
  emitRemoteTerminalExited: vi.fn<() => void>(),
  emitRemoteTerminalReset: vi.fn<() => void>(),
  handleRemoteTerminalServerMessage: vi.fn<() => boolean>(() => false),
  setRemoteTerminalSocketSender: vi.fn<() => void>(),
}));

vi.mock("@/renderer/utils/shellStartRegistry", () => ({
  noteShellExited: vi.fn<() => void>(),
}));

vi.mock("@/renderer/remoteProcedureRouter", () => ({
  registerRemoteProcedureHost: vi.fn<() => void>(),
  releaseRemoteTerminal: vi.fn<() => void>(),
  remoteTerminalOwner: vi.fn<() => null>(() => null),
}));

vi.mock("@/renderer/browser/browserMirror", () => ({
  handleBrowserServerMessage: vi.fn<() => boolean>(() => false),
}));

vi.mock("./browserBridge", () => ({
  getDesktopBrowserMirrorSocket: vi.fn<() => null>(() => null),
  syncDesktopBrowserBridgeClient: vi.fn<() => void>(),
}));

vi.mock("./connectionRefresh", () => ({
  markRemoteServerRowResyncPending: vi.fn<() => void>(),
}));

const gitStateMocks = vi.hoisted(() => ({
  clearRemoteGitState: vi.fn<() => void>(),
  syncRemoteGitStatePatch: vi.fn<() => void>(),
}));
vi.mock("./gitState", () => gitStateMocks);
vi.mock("./gitSummaries", () => ({ syncRemoteGitSummaries: vi.fn<() => void>() }));

// Real reconnect backoff starts at 1 s; collapse it so reconnect-driven tests
// stay fast without fake-timer gymnastics around the async connect chain.
vi.mock("@/shared/remote/socketPolicy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/shared/remote/socketPolicy")>();
  return {
    ...actual,
    REMOTE_SOCKET_POLICY: {
      ...actual.REMOTE_SOCKET_POLICY,
      reconnectBaseMs: 1,
      reconnectMaxMs: 4,
    },
    RemoteSocketReconnectPolicy: class {
      nextDelay(): number {
        return 1;
      }

      reset(): void {}
    },
  };
});

// ── Fakes ────────────────────────────────────────────────────────────

class FakeEngineWorker {
  static instances: FakeEngineWorker[] = [];
  onmessage: ((event: MessageEvent<ClientEngineResponse>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  onmessageerror: ((event: MessageEvent) => void) | null = null;
  readonly posted: ClientEngineRequest[] = [];
  autoRespond = true;

  constructor(_url: URL | string, _options?: WorkerOptions) {
    FakeEngineWorker.instances.push(this);
  }

  postMessage(data: ClientEngineRequest): void {
    this.posted.push(data);
    if (!this.autoRespond) return;
    if (data.type !== "parse-json" && data.type !== "decode-remote") {
      return;
    }
    const base = {
      v: CLIENT_ENGINE_PROTOCOL_VERSION,
      generation: data.generation,
      id: data.id,
    };
    if (data.type === "parse-json") {
      try {
        this.respond({
          ...base,
          type: "parse-json",
          ok: true,
          value: JSON.parse(data.raw) as unknown,
        });
      } catch {
        this.respond({ ...base, type: "parse-json", ok: false, error: "invalid" });
      }
      return;
    }
    const result = decodeRemoteSocketFrame(data.raw);
    this.respond(
      result.ok
        ? { ...base, type: data.type, ok: true, message: result.message }
        : { ...base, type: data.type, ok: false, error: "invalid" },
    );
  }

  respond(data: ClientEngineResponse): void {
    this.onmessage?.({ data } as MessageEvent<ClientEngineResponse>);
  }

  terminate(): void {}
}

class FakeSocket {
  static instances: FakeSocket[] = [];
  readonly url: string;
  readyState = 1;
  closed = false;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event?: { readonly code?: number; readonly reason?: string }) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeSocket.instances.push(this);
  }

  close(): void {
    this.closed = true;
  }

  send(data: string): void {
    this.sent.push(data);
  }

  deliver(raw: string): void {
    this.onmessage?.({ data: raw });
  }
}

function runtimeEventFrame(seq: number, threadId = "t1"): string {
  return JSON.stringify({
    type: "event",
    seq,
    event: { type: "thread-runtime-event", threadId, event: { type: "item.delta", seq } },
  });
}

/** Answers every posted decode request with the real decode result, so a test
 * can hold the worker's responses and release them deterministically. */
function respondToDecodeRequests(worker: FakeEngineWorker): void {
  worker.autoRespond = true;
  for (const request of worker.posted) {
    if (request.type !== "decode-remote") continue;
    const result = decodeRemoteSocketFrame(request.raw);
    worker.respond(
      result.ok
        ? {
            v: CLIENT_ENGINE_PROTOCOL_VERSION,
            generation: request.generation,
            id: request.id,
            type: "decode-remote",
            ok: true,
            message: result.message,
          }
        : {
            v: CLIENT_ENGINE_PROTOCOL_VERSION,
            generation: request.generation,
            id: request.id,
            type: "decode-remote",
            ok: false,
            error: "invalid",
          },
    );
  }
}

function lastSeenSeqOf(socket: FakeSocket): number | null {
  const match = /lastSeenSeq=(\d+)/.exec(socket.url);
  return match ? Number(match[1]) : null;
}

const flushAsync = async (ms = 15): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, ms));
};

/** Delivers one frame and lets the decode microtask chain settle before the
 * next synchronous assertion, mirroring the real event-loop pacing. */
const deliver = async (socket: FakeSocket, raw: string): Promise<void> => {
  socket.deliver(raw);
  await new Promise((resolve) => setTimeout(resolve, 0));
};

// ── Harness ──────────────────────────────────────────────────────────

const DESKTOP_ID = "d1";

interface Harness {
  deps: StartRemoteServerEventStreamDeps;
  store: Record<string, unknown>;
  dispatch: typeof remoteState.dispatchRemoteSupervisorEvent;
}

function makeHarness(
  desktopId: string = DESKTOP_ID,
  options: {
    readonly initialCapabilities?: TerminalConnectionCapabilities;
    /** Descriptor returned by automatic reconnects (the first socket uses the seed). */
    readonly environment?: () => Promise<Awaited<ReturnType<RemoteDesktopClient["environment"]>>>;
  } = {},
): Harness {
  const thread = { id: "t1" } as Thread;
  const store: Record<string, unknown> = {
    servers: [
      {
        desktopId,
        label: "host",
        endpoint: "https://host.test",
        accessToken: "tok",
        scopes: [],
      },
    ],
    runtime: { [desktopId]: { status: "connecting", projects: [], threads: [thread] } },
    openThread: { desktopId, threadId: "t1", thread },
    clientFactory: () => client,
    socketFactory: (url: string) => new FakeSocket(url) as unknown as never,
    scheduleServerRefresh: vi.fn<() => void>(),
  };
  const client = {
    websocketTicket: async () => "ticket-1",
    environment:
      options.environment ??
      (async () => ({}) as Awaited<ReturnType<RemoteDesktopClient["environment"]>>),
    boundedThreadHistory: vi.fn<
      () => Promise<{
        negotiation: "legacy";
        page: {
          snapshotSeq: number;
          projects: never[];
          threads: never[];
          runtimeSummariesByThread: Record<string, never>;
        };
      }>
    >(async () => ({
      negotiation: "legacy",
      page: {
        snapshotSeq: 0,
        projects: [],
        threads: [],
        runtimeSummariesByThread: {},
      },
    })),
    websocketUrl: (
      ticket: string,
      lastSeenSeq: number | null | undefined,
      urlOptions: { readonly threadItemInterests?: readonly string[] } = {},
    ) => {
      const params = new URLSearchParams({ ticket });
      if (typeof lastSeenSeq === "number" && lastSeenSeq >= 0) {
        params.set("lastSeenSeq", String(lastSeenSeq));
      }
      if (urlOptions.threadItemInterests) {
        params.set("threadItemInterests", JSON.stringify(urlOptions.threadItemInterests));
      }
      return `wss://host.test/ws?${params.toString()}`;
    },
    parseSocketMessage: (raw: string) => JSON.parse(raw) as unknown,
  } as unknown as RemoteDesktopClient;

  const set: StartRemoteServerEventStreamDeps["set"] = (partial) => {
    const patch =
      typeof partial === "function"
        ? partial(store as never as Parameters<typeof partial>[0])
        : partial;
    Object.assign(store, patch);
  };

  const deps: StartRemoteServerEventStreamDeps = {
    server: {
      desktopId,
      label: "host",
      endpoint: "https://host.test",
      accessToken: "tok",
      scopes: [],
    },
    initialCapabilities: options.initialCapabilities ?? {},
    options: {},
    set,
    get: () => store as unknown as RemoteServersState,
    setRemoteServerFailure: vi.fn<() => void>(),
    closeRemoteServerEventSocket: vi.fn<() => void>(),
    activateRemoteTerminalFeed: vi.fn<() => void>(),
    rememberTerminalConnection: vi.fn<() => void>(),
    // Mirror the production binding: whatever factory the store currently
    // holds wins, so a test can gate a specific client.
    clientForServer: (server) =>
      (store as unknown as RemoteServersState).clientFactory(
        server.endpoint,
        server.accessToken,
      ) as unknown as RemoteDesktopClient,
    buildOpenThread: (ownerDesktopId, snapshot) => ({
      desktopId: ownerDesktopId,
      threadId: "t1",
      thread: (snapshot.thread as unknown as Thread) ?? thread,
    }),
  };
  return {
    deps,
    store,
    dispatch: remoteState.dispatchRemoteSupervisorEvent,
  };
}

beforeEach(() => {
  FakeEngineWorker.instances.length = 0;
  FakeSocket.instances.length = 0;
  remoteState.dispatchRemoteSupervisorEvent.mockClear();
  remoteState.resetRemoteThreadProjection.mockClear();
  gitStateMocks.clearRemoteGitState.mockClear();
  gitStateMocks.syncRemoteGitStatePatch.mockClear();
  clearLiveObservedCrossagentItems();
  remoteState.applyThreadSnapshot.mockClear();
  remoteState.applyThreadSnapshot.mockImplementation(() => ({
    installedAuthoritativeHistory: true,
  }));
  __resetEventSocketRegistryForTest();
  __resetBoundedHistoryRegistryForTest();
  __resetBoundedCatalogForTest();
  __resetBoundedCatalogChangesCapabilityForTest();
  deleteRemoteServerEventSocketEntry(DESKTOP_ID);
  deleteRemoteServerEventSocketEntry("d2");
  resetClientEngineHostForTests();
  vi.stubGlobal("Worker", FakeEngineWorker);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  resetClientEngineHostForTests();
  deleteRemoteServerEventSocketEntry(DESKTOP_ID);
  deleteRemoteServerEventSocketEntry("d2");
  __resetEventSocketRegistryForTest();
});

// ── Tests ────────────────────────────────────────────────────────────

describe("cross-host read relay socket continuity", () => {
  function relayHarness() {
    const { deps, store } = makeHarness(DESKTOP_ID, {
      initialCapabilities: { crossHostReadRelay: true },
      environment: async () =>
        ({ capabilities: { crossHostReadRelay: { versions: [1] } } }) as Awaited<
          ReturnType<RemoteDesktopClient["environment"]>
        >,
    });
    const server = { ...deps.server, scopes: ["session:operate" as const] };
    store.servers = [server];
    let broker = new TestCrossHostReadRelay();
    const disconnectors = new Map<FakeSocket, () => void>();
    const originalClient = (store.clientFactory as () => RemoteDesktopClient)();
    const register = vi.fn<RemoteDesktopClient["registerCrossHostReadRelay"]>(async (input) => {
      const issued = broker.register("session-a", input);
      if (!issued) throw new RemoteClientError("refused", 409, "relay_registration_refused");
      return issued;
    });
    originalClient.registerCrossHostReadRelay = register;
    store.clientFactory = () => originalClient;
    store.socketFactory = (url: string) => {
      const socket = new FakeSocket(url);
      const socketBroker = broker;
      const nonce = new URL(url).searchParams.get("crossHostReadRelay")!.slice(3);
      disconnectors.set(
        socket,
        socketBroker.connect("session-a", nonce, (frame) => {
          socket.deliver(JSON.stringify(frame));
          return true;
        }),
      );
      socket.send = (value) =>
        socketBroker.respond("session-a", nonce, JSON.parse(value) as unknown);
      return socket;
    };
    const read = vi.fn<() => Promise<{ items: never[]; nextCursor: null }>>(async () => ({
      items: [],
      nextCursor: null,
    }));
    const sourceClient = {
      environment: async () => ({ desktopId: "source-host" }),
      boundedThreadConversationItems: read,
    } as unknown as RemoteDesktopClient;
    const source: CrossHostThreadSource = {
      hostId: "source",
      isCurrent: () => true,
      isConnected: () => true,
      withClient: (run) => run(sourceClient),
    };
    const portable = encodePortableCrossHostThreadReference({
      sourceHostId: "source-host",
      sourceThreadId: "source",
      grantId: "5704a46b-a965-44fe-983e-e00a0d2288b0",
    });
    const close = (socket: FakeSocket) => {
      socket.readyState = 3;
      disconnectors.get(socket)?.();
      socket.onclose?.();
    };
    const retire = () => {
      const entry = getRemoteServerEventSocketEntry(DESKTOP_ID);
      deleteRemoteServerEventSocketEntry(DESKTOP_ID);
      if (!entry) return;
      entry.disposeFrames?.();
      entry.dispose?.();
      if (entry.reconnectTimer) clearTimeout(entry.reconnectTimer);
      clearRemoteServerEventSocketConnectTimeout(entry);
      clearRemoteServerEventSocketHealth(entry);
    };
    const stop = async () => {
      store.servers = [];
      retire();
      for (const disconnect of disconnectors.values()) disconnect();
      await flushAsync(1);
    };
    return {
      deps: { ...deps, server },
      register,
      source,
      portable,
      read,
      close,
      retire,
      stop,
      broker: () => broker,
      restartBroker: () => {
        broker = new TestCrossHostReadRelay();
      },
    };
  }

  it("replays the original receipt after automatic and forced socket replacement", async () => {
    const f = relayHarness();
    try {
      await startRemoteServerEventStream(f.deps);
      const original = getRemoteServerEventSocketEntry(DESKTOP_ID)!.crossHostReadRelay!;
      const reference = (await original.register("target", f.portable, f.source))!;
      await expect(
        f.broker().read("target", { version: 1, threadId: reference }),
      ).resolves.toMatchObject({
        threadId: reference,
      });

      f.close(FakeSocket.instances[0]!);
      await vi.waitFor(() => expect(f.register).toHaveBeenCalledTimes(2));
      expect(f.register.mock.calls[1]![0].reference).toBe(reference);
      await expect(
        f.broker().read("target", { version: 1, threadId: reference }),
      ).resolves.toMatchObject({
        threadId: reference,
      });

      f.retire();
      f.close(FakeSocket.instances[1]!);
      await startRemoteServerEventStream(f.deps);
      await vi.waitFor(() => expect(f.register).toHaveBeenCalledTimes(3));
      expect(f.register.mock.calls[2]![0].reference).toBe(reference);
      await expect(
        f.broker().read("target", { version: 1, threadId: reference }),
      ).resolves.toMatchObject({
        threadId: reference,
      });
      expect(f.read).toHaveBeenCalledTimes(3);
    } finally {
      await f.stop();
    }
  });

  it("fails closed after a broker epoch change without minting a substitute", async () => {
    const f = relayHarness();
    try {
      await startRemoteServerEventStream(f.deps);
      const relay = getRemoteServerEventSocketEntry(DESKTOP_ID)!.crossHostReadRelay!;
      const reference = (await relay.register("target", f.portable, f.source))!;
      f.restartBroker();
      f.close(FakeSocket.instances[0]!);
      await vi.waitFor(() => expect(f.register).toHaveBeenCalledTimes(2));
      expect(f.register.mock.calls[1]![0].reference).toBe(reference);
      expect(f.broker().hasBinding("target", reference)).toBe(false);
      await expect(
        f.broker().read("target", { version: 1, threadId: reference }),
      ).rejects.toMatchObject({
        code: "unavailable",
      });
      expect(f.read).not.toHaveBeenCalled();
    } finally {
      await f.stop();
    }
  });

  it("does not replay a previous pairing's receipt after its generation changes", async () => {
    const f = relayHarness();
    try {
      await startRemoteServerEventStream(f.deps);
      const entry = getRemoteServerEventSocketEntry(DESKTOP_ID)!;
      await entry.crossHostReadRelay!.register("target", f.portable, f.source);
      f.retire();
      f.close(FakeSocket.instances[0]!);
      bumpRemoteServerGeneration(DESKTOP_ID);
      await startRemoteServerEventStream(f.deps);
      await flushAsync(10);
      expect(f.register).toHaveBeenCalledOnce();
    } finally {
      await f.stop();
    }
  });
});

describe("remote event socket session (V5 2.1)", () => {
  it("keeps reconnect backoff across upgrades until the host proves readiness", async () => {
    const { deps } = makeHarness();
    await startRemoteServerEventStream(deps);
    const socket = FakeSocket.instances[0]!;
    const entry = getRemoteServerEventSocketEntry(DESKTOP_ID)!;
    const reset = vi.spyOn(entry.reconnectPolicy, "reset");
    socket.onopen?.();
    expect(reset).not.toHaveBeenCalled();
    await deliver(socket, JSON.stringify({ type: "ready", seq: 0 }));
    expect(reset).toHaveBeenCalledTimes(1);
  });

  it("resets the paired terminal feed on a scrollback resync", async () => {
    vi.mocked(emitRemoteTerminalReset).mockClear();
    const { deps } = makeHarness();
    await startRemoteServerEventStream(deps);
    const socket = FakeSocket.instances[0]!;
    await deliver(
      socket,
      JSON.stringify({
        type: "event",
        seq: 1,
        event: { type: "thread-scrollback-resync", threadId: "t1" },
      }),
    );
    expect(emitRemoteTerminalReset).toHaveBeenCalledExactlyOnceWith(DESKTOP_ID, "t1");
  });

  it("retires the session instead of looping when a refused connect has no grant", async () => {
    const { deps, store } = makeHarness();
    const refused = new Proxy(
      {},
      {
        get: () => {
          throw new RemoteClientError("Expired bearer.", 401, "unauthorized");
        },
      },
    );
    store.clientFactory = () => refused as unknown as RemoteDesktopClient;

    await startRemoteServerEventStream(deps);
    await flushAsync(60);

    // The stable re-pair state, and the ladder is retired — a dead grant
    // never recovers by retrying, so the entry must not re-arm (the visible
    // "keeps reconnecting" loop). Exactly one failure line: a re-arm loop
    // would re-fire it on each cycle.
    expect(deps.setRemoteServerFailure).toHaveBeenCalledTimes(1);
    expect(deps.setRemoteServerFailure).toHaveBeenCalledWith(
      DESKTOP_ID,
      "error",
      expect.anything(),
    );
    expect(getRemoteServerEventSocketEntry(DESKTOP_ID)).toBeUndefined();
    expect(FakeSocket.instances).toHaveLength(0);
  });

  it("keeps the session when a refused connect still holds a grant", async () => {
    const { deps, store } = makeHarness();
    rememberRefreshToken(DESKTOP_ID, "grant-1");
    const refused = new Proxy(
      {},
      {
        get: () => {
          throw new RemoteClientError("Expired bearer.", 401, "unauthorized");
        },
      },
    );
    store.clientFactory = () => refused as unknown as RemoteDesktopClient;

    await startRemoteServerEventStream(deps);
    await flushAsync(30);

    // A held grant can still recover, so the session stays installed Offline.
    expect(deps.setRemoteServerFailure).toHaveBeenCalledWith(
      DESKTOP_ID,
      "offline",
      expect.any(String),
    );
    expect(getRemoteServerEventSocketEntry(DESKTOP_ID)).not.toBeUndefined();
    forgetRefreshTokenForSubject(connectionRefreshSubject(DESKTOP_ID));
  });

  it("keeps retrying a refused environment child that holds its own grant", async () => {
    const { deps, store } = makeHarness();
    const server: StartRemoteServerEventStreamDeps["server"] = {
      ...deps.server,
      transport: { kind: "environment", parentConnectionId: "parent-1", environmentId: "env-1" },
    };
    store.servers = [server];
    store.clientFactory = () =>
      ({
        websocketTicket: async () => {
          throw new RemoteClientError("Temporary refusal.", 401, "unauthorized");
        },
      }) as unknown as RemoteDesktopClient;
    const subject = remoteEnvironmentRefreshSubject("parent-1", "env-1");
    rememberRefreshTokenForSubject(subject, "child-grant");

    try {
      await startRemoteServerEventStream({ ...deps, server });

      expect(getRemoteServerEventSocketEntry(DESKTOP_ID)).toMatchObject({
        reconnectTimer: expect.anything(),
      });
      expect(deps.setRemoteServerFailure).toHaveBeenCalledWith(
        DESKTOP_ID,
        "offline",
        expect.any(String),
      );
    } finally {
      forgetRefreshTokenForSubject(subject);
    }
  });

  it("advances the resume cursor only after frames are applied", async () => {
    const { deps, dispatch } = makeHarness();
    await startRemoteServerEventStream(deps);
    const socket = FakeSocket.instances[0]!;
    expect(lastSeenSeqOf(socket)).toBe(0);

    await deliver(socket, runtimeEventFrame(1));
    await deliver(socket, runtimeEventFrame(2));
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(remoteServerSnapshotSeq(DESKTOP_ID)).toBe(2);
  });

  it("injects an engine overflow mid-stream and loses no thread item after reconnect", async () => {
    const { deps, dispatch } = makeHarness();
    await startRemoteServerEventStream(deps);
    const socket1 = FakeSocket.instances[0]!;

    await deliver(socket1, runtimeEventFrame(1));
    // The engine spawns its worker lazily on the first frame.
    const worker = FakeEngineWorker.instances[0]!;
    await deliver(socket1, runtimeEventFrame(2));
    expect(remoteServerSnapshotSeq(DESKTOP_ID)).toBe(2);

    // The next frame is being decoded when the engine overflows: the frame is
    // dropped in flight and must NOT be swallowed.
    worker.autoRespond = false;
    await deliver(socket1, runtimeEventFrame(3));
    expect(dispatch).toHaveBeenCalledTimes(2);
    worker.respond({
      v: CLIENT_ENGINE_PROTOCOL_VERSION,
      generation: 0,
      type: "overflow",
    });
    await flushAsync();

    // The session detected the loss and reconnected; the resume cursor is the
    // last APPLIED seq (2), never past the dropped frame. A3: the overflow
    // retires the failed worker and re-probes on a bounded cadence, so the
    // replacement socket's frames are typed-rejected (never parsed on the UI)
    // until a fresh worker is serving.
    expect(socket1.closed).toBe(true);
    const socket2 = FakeSocket.instances[1]!;
    expect(lastSeenSeqOf(socket2)).toBe(2);
    await vi.waitFor(() => expect(FakeEngineWorker.instances.length).toBe(2), {
      timeout: 5_000,
    });
    const recoveredWorker = FakeEngineWorker.instances[1]!;
    recoveredWorker.autoRespond = true;

    // The server replays the dropped seq; the item reaches the reducer.
    await deliver(socket2, runtimeEventFrame(3));
    expect(dispatch).toHaveBeenCalledTimes(3);
    expect(dispatch.mock.calls[2]![0]).toMatchObject({
      type: "thread-runtime-events-multi",
      batches: [{ threadId: "t1", events: [{ type: "item.delta", seq: 3 }] }],
    });
    expect(remoteServerSnapshotSeq(DESKTOP_ID)).toBe(3);
    expect(socket2.closed).toBe(false);
  });

  it("detects a sequence gap and resyncs from the last applied seq", async () => {
    const { deps, dispatch } = makeHarness();
    await startRemoteServerEventStream(deps);
    const socket1 = FakeSocket.instances[0]!;

    await deliver(socket1, runtimeEventFrame(1));
    expect(remoteServerSnapshotSeq(DESKTOP_ID)).toBe(1);

    // Seq 2 never arrives: the jump to 3 is a client-detected gap.
    await deliver(socket1, runtimeEventFrame(3));
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(socket1.closed).toBe(true);
    expect(remoteServerSnapshotSeq(DESKTOP_ID)).toBe(1);

    await flushAsync();
    const socket2 = FakeSocket.instances[1]!;
    expect(lastSeenSeqOf(socket2)).toBe(1);
    await deliver(socket2, runtimeEventFrame(2));
    await deliver(socket2, runtimeEventFrame(3));
    expect(dispatch).toHaveBeenCalledTimes(3);
    expect(remoteServerSnapshotSeq(DESKTOP_ID)).toBe(3);
    expect(socket2.closed).toBe(false);
  });

  it("does not resync or advance the cursor on a malformed frame", async () => {
    const { deps, dispatch } = makeHarness();
    await startRemoteServerEventStream(deps);
    const socket = FakeSocket.instances[0]!;

    await deliver(socket, runtimeEventFrame(1));
    await deliver(socket, JSON.stringify({ type: "not-in-the-protocol", seq: 99 }));
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(remoteServerSnapshotSeq(DESKTOP_ID)).toBe(1);
    expect(socket.closed).toBe(false);
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it("reports possible project changes when events were missed", async () => {
    const onChange = vi.fn<(connectionKey: string) => void>();
    const stop = subscribePairedProjectsChanged(onChange);
    const { deps } = makeHarness();
    await startRemoteServerEventStream(deps);
    await deliver(
      FakeSocket.instances[0]!,
      JSON.stringify({ type: "resync-required", seq: 0, reason: "Output shedding" }),
    );
    expect(onChange).toHaveBeenCalledExactlyOnceWith(DESKTOP_ID);
    stop();
  });

  it("accepts a server resync-required restart without a false gap", async () => {
    const { deps, dispatch, store } = makeHarness();
    await startRemoteServerEventStream(deps);
    const socket = FakeSocket.instances[0]!;

    await deliver(socket, runtimeEventFrame(1));
    expect(remoteServerSnapshotSeq(DESKTOP_ID)).toBe(1);

    // The host restarted: its fresh event sequence is lower than ours.
    await deliver(
      socket,
      JSON.stringify({ type: "resync-required", seq: 0, reason: "Server event stream reset." }),
    );
    await flushAsync();
    expect(remoteServerSnapshotSeq(DESKTOP_ID)).toBe(0);
    expect(remoteState.resetRemoteThreadProjection).toHaveBeenCalledWith(`${DESKTOP_ID}:t1`);
    // Frames queued from the previous host instance never replay on the new baseline.
    expect(remoteState.discardQueuedRuntimeEvents).toHaveBeenCalledWith(`${DESKTOP_ID}:t1`);
    expect(gitStateMocks.clearRemoteGitState).toHaveBeenCalledWith(DESKTOP_ID);
    expect(store.scheduleServerRefresh).toHaveBeenCalledWith(DESKTOP_ID, {
      includeAgentStatuses: true,
    });

    // Fresh-stream events continue contiguously from the accepted cursor.
    await deliver(socket, runtimeEventFrame(1));
    await deliver(socket, runtimeEventFrame(2));
    expect(dispatch).toHaveBeenCalledTimes(3);
    expect(remoteServerSnapshotSeq(DESKTOP_ID)).toBe(2);
    expect(socket.closed).toBe(false);
  });

  it("keeps live projections when an HTTP snapshot is ahead of a non-restart resync", async () => {
    bumpRemoteServerSnapshotSeq(DESKTOP_ID, 30);
    const { deps } = makeHarness();
    await startRemoteServerEventStream(deps);
    const socket = FakeSocket.instances[0]!;
    expect(lastSeenSeqOf(socket)).toBe(30);
    for (let seq = 31; seq <= 39; seq += 1) await deliver(socket, runtimeEventFrame(seq));
    bumpRemoteServerSnapshotSeq(DESKTOP_ID, 50);
    await deliver(
      socket,
      JSON.stringify({ type: "resync-required", seq: 40, reason: "Output shedding" }),
    );
    expect(remoteState.resetRemoteThreadProjection).not.toHaveBeenCalled();
    expect(gitStateMocks.clearRemoteGitState).not.toHaveBeenCalled();
    expect(remoteServerSnapshotSeq(DESKTOP_ID)).toBe(40);
    await deliver(socket, runtimeEventFrame(41));
    expect(socket.closed).toBe(false);
  });

  it("refreshes the catalog on offline or error recovery and only statuses during detection", async () => {
    for (const scenario of ["offline", "error", "detecting"] as const) {
      const { deps, store } = makeHarness();
      const runtime = (store.runtime as Record<string, Record<string, unknown>>)[DESKTOP_ID]!;
      if (scenario === "detecting") {
        runtime.status = "online";
        runtime.agentStatuses = { windows: [], wsl: [], detecting: true, updatedAt: "now" };
      } else {
        runtime.status = scenario;
      }

      await startRemoteServerEventStream(deps);
      expect(store.scheduleServerRefresh).toHaveBeenCalledExactlyOnceWith(
        DESKTOP_ID,
        scenario === "detecting" ? { agentStatusesOnly: true } : { includeAgentStatuses: true },
      );
      deleteRemoteServerEventSocketEntry(DESKTOP_ID);
    }
  });

  it("uses the connect cursor to detect a restart and retires even unsubscribed run observations", async () => {
    const payload = { name: "Crossagent", isCrossagent: true, status: "running" as const };
    const item: RuntimeChatItem = {
      id: "run",
      type: "tool_call",
      state: "started",
      payload,
      streams: {},
    };
    for (const threadId of [`${DESKTOP_ID}:cached`, "d2:cached"]) {
      markLiveCrossagentItems(threadId, [
        {
          type: "item.started",
          threadId,
          itemId: "run",
          itemType: "tool_call",
          payload,
        },
      ]);
    }
    bumpRemoteServerSnapshotSeq(DESKTOP_ID, 30);
    const { deps } = makeHarness();
    await startRemoteServerEventStream(deps);
    const socket = FakeSocket.instances[0]!;
    // No event has arrived on this socket yet. The upgrade cursor proves
    // the server epoch ended, including for cached, unsubscribed run records.
    await deliver(
      socket,
      JSON.stringify({ type: "resync-required", seq: 0, reason: "Server event stream reset." }),
    );
    expect(remoteState.resetRemoteThreadProjection).toHaveBeenCalledWith(`${DESKTOP_ID}:t1`);
    expect(terminateStaleSubAgentItems(`${DESKTOP_ID}:cached`, { run: item })?.run?.state).toBe(
      "completed",
    );
    expect(terminateStaleSubAgentItems("d2:cached", { run: item })).toBeUndefined();
  });

  it("keeps the socket and applies in order when a UI-thread stall delays the decode replies", async () => {
    // A stalled main thread still receives every frame; ~3 s of a 60 frames/s
    // stream is admitted before the first worker reply is handled. That must
    // not be reported as frame loss (a reconnect replays into the next stall).
    const { deps } = makeHarness();
    const engine = getRemoteSocketEngine();
    expect(engine.isWorkerActive()).toBe(true);
    const worker = FakeEngineWorker.instances[0]!;
    worker.autoRespond = false;

    await startRemoteServerEventStream(deps);
    const socket = FakeSocket.instances[0]!;
    const burst = 180;
    // One synchronous burst, as a stalled UI thread receives it.
    for (let seq = 1; seq <= burst; seq += 1) {
      socket.deliver(runtimeEventFrame(seq));
    }
    await flushAsync(0);
    expect(socket.closed).toBe(false);
    expect(remoteState.dispatchRemoteSupervisorEvent).not.toHaveBeenCalled();

    respondToDecodeRequests(worker);
    await flushAsync();
    expect(socket.closed).toBe(false);
    expect(remoteState.dispatchRemoteSupervisorEvent).toHaveBeenCalledTimes(burst);
    expect(
      remoteState.dispatchRemoteSupervisorEvent.mock.calls.map((call) => {
        const forward = call[0] as { batches: { events: { seq: number }[] }[] };
        return forward.batches[0]!.events[0]!.seq;
      }),
    ).toEqual(Array.from({ length: burst }, (_, index) => index + 1));
    expect(remoteServerSnapshotSeq(DESKTOP_ID)).toBe(burst);
  });

  it("keeps host B online and ordered while host A floods its lane budget", async () => {
    const { deps } = makeHarness();
    const hostB = makeHarness("d2");
    // Materialize the shared engine worker before any frame so the test can
    // hold responses while the flood builds.
    const engine = getRemoteSocketEngine();
    expect(engine.isWorkerActive()).toBe(true);
    const worker = FakeEngineWorker.instances[0]!;
    worker.autoRespond = false;

    await startRemoteServerEventStream(deps);
    await startRemoteServerEventStream(hostB.deps);
    const socketA = FakeSocket.instances[0]!;
    const socketB = FakeSocket.instances[1]!;

    await deliver(socketA, runtimeEventFrame(1));
    await deliver(socketB, runtimeEventFrame(1));
    // One synchronous burst, as a stalled UI thread receives it.
    for (let seq = 2; seq <= CLIENT_ENGINE_LANE_MAX_PENDING + 6; seq += 1) {
      socketA.deliver(runtimeEventFrame(seq));
    }
    await flushAsync(0);

    // Host A exceeded its lane budget: only A's socket is torn down and
    // force-reconnected; B is untouched.
    expect(socketA.closed).toBe(true);
    expect(socketB.closed).toBe(false);
    expect(remoteServerSnapshotSeq(DESKTOP_ID)).toBe(0);
    expect(remoteState.dispatchRemoteSupervisorEvent).not.toHaveBeenCalled();

    // B's in-flight frame decodes and applies while A's lane is already gone.
    respondToDecodeRequests(worker);
    await flushAsync();
    expect(remoteState.dispatchRemoteSupervisorEvent).toHaveBeenCalledTimes(1);
    expect(remoteState.dispatchRemoteSupervisorEvent.mock.calls[0]![0]).toMatchObject({
      type: "thread-runtime-events-multi",
      batches: [{ threadId: "t1", events: [{ type: "item.delta", seq: 1 }] }],
    });
    expect(socketB.closed).toBe(false);

    // A reconnects from the last APPLIED seq (0), not from its flood.
    await flushAsync();
    const replacementA = FakeSocket.instances.find(
      (socket) => socket !== socketA && socket !== socketB && lastSeenSeqOf(socket) === 0,
    );
    expect(replacementA).toBeDefined();
  });

  it("kills the worker at backlog without a UI parse burst and resyncs every host", async () => {
    const { deps } = makeHarness();
    const hostB = makeHarness("d2");
    const engine = getRemoteSocketEngine();
    expect(engine.isWorkerActive()).toBe(true);
    const worker = FakeEngineWorker.instances[0]!;
    worker.autoRespond = false;

    await startRemoteServerEventStream(deps);
    await startRemoteServerEventStream(hostB.deps);
    const socketA = FakeSocket.instances[0]!;
    const socketB = FakeSocket.instances[1]!;
    await deliver(socketA, runtimeEventFrame(1));
    await deliver(socketB, runtimeEventFrame(1));
    const postsBeforeKill = worker.posted.filter(
      (message) => message.type === "decode-remote",
    ).length;

    worker.onerror?.({} as ErrorEvent);
    await flushAsync();
    expect(socketA.closed).toBe(true);
    expect(socketB.closed).toBe(true);
    expect(remoteState.dispatchRemoteSupervisorEvent).not.toHaveBeenCalled();

    // Subsequent frames are typed-rejected while the worker is unavailable:
    // no new worker posts, no synchronous parse of the backlog.
    for (const socket of [socketA, socketB]) {
      await deliver(socket, runtimeEventFrame(2));
    }
    expect(worker.posted.filter((message) => message.type === "decode-remote").length).toBe(
      postsBeforeKill,
    );

    // The engine re-probes on its bounded cadence and both hosts recover.
    await vi.waitFor(() => expect(FakeEngineWorker.instances.length).toBe(2), {
      timeout: 5_000,
    });
    FakeEngineWorker.instances[1]!.autoRespond = true;
    const replacements = FakeSocket.instances.filter(
      (socket) => socket !== socketA && socket !== socketB,
    );
    expect(replacements).toHaveLength(2);
    for (const socket of replacements) await deliver(socket, runtimeEventFrame(1));
    await flushAsync();
    expect(remoteState.dispatchRemoteSupervisorEvent).toHaveBeenCalledTimes(2);
  });

  it("drops every bounded turn tail for the server on resync-required", async () => {
    const { deps } = makeHarness();
    recordBoundedHistoryTail({
      desktopId: DESKTOP_ID,
      threadId: "t1",
      page: {
        snapshotSeq: 1,
        thread: { id: "t1" } as Thread,
        runtimeItems: [],
        completedTurns: [],
        completedTurnsNextCursor: "ct1.10",
        contextUsage: null,
        reads: "bounded-v1",
        updatedAt: "now",
      },
    });
    await startRemoteServerEventStream(deps);
    const socket = FakeSocket.instances[0]!;

    await deliver(
      socket,
      JSON.stringify({ type: "resync-required", seq: 0, reason: "Server event stream reset." }),
    );
    await flushAsync();

    // A restarted host has a fresh sequence space: no old tail can survive.
    expect(readBoundedHistoryTail(`${DESKTOP_ID}:t1`)).toBeUndefined();
  });
});

describe("boundedCatalogChanges upgrade declaration", () => {
  const TEST_CONSUMER = { id: "event-socket-test", ownsConnection: () => true };
  const controllerDeps: BoundedCatalogDeps = {
    connectionIdentity: () => ({
      generation: 1,
      identity: "host.test",
      client: {} as RemoteDesktopClient,
    }),
    runtimeThreads: () => undefined,
    runtimeProjects: () => undefined,
    runtimeStatus: () => undefined,
    commitThreadRows: () => {},
    commitProjectRows: () => {},
    removeThreadRows: () => {},
    removeProjectRows: () => {},
    withClient: async (_key, invoke) => invoke({} as RemoteDesktopClient),
    reportProtocolError: () => {},
    appliedThreadSeq: () => undefined,
    connectionSeq: () => 0,
    bumpConnectionSeq: () => {},
    protectedThreadIds: () => new Set(),
    isForeground: () => true,
  };

  it("declares the signal form on the first upgrade when the descriptor advertised it", async () => {
    configureBoundedCatalogController(TEST_CONSUMER, controllerDeps);
    const { deps } = makeHarness(DESKTOP_ID, {
      initialCapabilities: { boundedCatalogChanges: true },
    });
    await startRemoteServerEventStream(deps);
    const socket = FakeSocket.instances[0]!;
    expect(new URL(socket.url).searchParams.get("catalogChanges")).toBe("bounded-v1");
  });

  it("removes a confirmed deletion after reconnect even when the thread is pinned", async () => {
    const removeThreadRows = vi.fn<BoundedCatalogDeps["removeThreadRows"]>();
    configureBoundedCatalogController(TEST_CONSUMER, {
      ...controllerDeps,
      protectedThreadIds: () => new Set(["t1"]),
      removeThreadRows,
    });
    const { deps } = makeHarness();
    await startRemoteServerEventStream(deps);
    const socket = FakeSocket.instances[0]!;
    const change = { type: "remote-threads-changed", threadIds: ["t1"] };
    await deliver(socket, JSON.stringify({ type: "event", seq: 1, event: change }));
    expect(removeThreadRows).not.toHaveBeenCalled();

    socket.onclose?.();
    await vi.waitFor(() => expect(FakeSocket.instances).toHaveLength(2));
    const resumed = FakeSocket.instances[1]!;
    expect(lastSeenSeqOf(resumed)).toBe(1);
    await deliver(
      resumed,
      JSON.stringify({ type: "event", seq: 2, event: { ...change, deleted: true } }),
    );
    expect(removeThreadRows).toHaveBeenCalledExactlyOnceWith(DESKTOP_ID, ["t1"]);
  });

  it("never declares without the advertised capability", async () => {
    configureBoundedCatalogController(TEST_CONSUMER, controllerDeps);
    const { deps } = makeHarness(DESKTOP_ID, { initialCapabilities: {} });
    await startRemoteServerEventStream(deps);
    const socket = FakeSocket.instances[0]!;
    expect(new URL(socket.url).searchParams.has("catalogChanges")).toBe(false);
  });

  it("never declares for a connection known as a legacy catalog reader", async () => {
    configureBoundedCatalogController(TEST_CONSUMER, controllerDeps);
    noteBoundedCatalogLegacy(DESKTOP_ID);
    const { deps } = makeHarness(DESKTOP_ID, {
      initialCapabilities: { boundedCatalogChanges: true },
    });
    await startRemoteServerEventStream(deps);
    const socket = FakeSocket.instances[0]!;
    expect(new URL(socket.url).searchParams.has("catalogChanges")).toBe(false);
  });

  it("re-proves the capability on reconnect and drops a declaration the new descriptor no longer authorizes", async () => {
    configureBoundedCatalogController(TEST_CONSUMER, controllerDeps);
    const { deps } = makeHarness(DESKTOP_ID, {
      initialCapabilities: { boundedCatalogChanges: true },
      environment: async () => ({}) as Awaited<ReturnType<RemoteDesktopClient["environment"]>>,
    });
    await startRemoteServerEventStream(deps);
    const socket1 = FakeSocket.instances[0]!;
    expect(new URL(socket1.url).searchParams.get("catalogChanges")).toBe("bounded-v1");

    // The server drops the capability before the reconnect's fresh descriptor.
    socket1.onclose?.();
    await vi.waitFor(() => expect(FakeSocket.instances.length).toBeGreaterThan(1));
    const socket2 = FakeSocket.instances[1]!;
    expect(new URL(socket2.url).searchParams.has("catalogChanges")).toBe(false);
  });

  it("lets the current descriptor verdict override a stale recorded capability", async () => {
    configureBoundedCatalogController(TEST_CONSUMER, controllerDeps);
    noteBoundedCatalogChangesCapability(DESKTOP_ID, true);
    const { deps } = makeHarness(DESKTOP_ID, { initialCapabilities: {} });
    await startRemoteServerEventStream(deps);
    const socket = FakeSocket.instances[0]!;
    // The connect's own descriptor said unsupported (empty seed), so it
    // overwrites the stale record and the upgrade stays undeclared.
    expect(new URL(socket.url).searchParams.has("catalogChanges")).toBe(false);
  });
});

describe("event-stream epoch (eventEpoch=v1)", () => {
  const params = (socket: FakeSocket) => new URL(socket.url).searchParams;
  const ready = (seq: number, epoch?: string) =>
    JSON.stringify({ type: "ready", seq, ...(epoch === undefined ? {} : { epoch }) });
  const resync = (seq: number) =>
    JSON.stringify({ type: "resync-required", seq, reason: "Resume cursor is not verified." });
  const reconnect = async (socket: FakeSocket): Promise<FakeSocket> => {
    const count = FakeSocket.instances.length;
    socket.onclose?.();
    await vi.waitFor(() => expect(FakeSocket.instances.length).toBeGreaterThan(count));
    return FakeSocket.instances[count]!;
  };

  it("declares the epoch and binds it on a zero-cursor join", async () => {
    const { deps } = makeHarness();
    await startRemoteServerEventStream(deps);
    const socket1 = FakeSocket.instances[0]!;
    expect(params(socket1).get("eventEpoch")).toBe("v1");
    expect(params(socket1).has("lastSeenEpoch")).toBe(false);

    await deliver(socket1, ready(0, "e1"));
    expect(remoteServerSnapshotEpoch(DESKTOP_ID)).toBe("e1");
    await deliver(socket1, runtimeEventFrame(1));

    const socket2 = await reconnect(socket1);
    expect(lastSeenSeqOf(socket2)).toBe(1);
    expect(params(socket2).get("lastSeenEpoch")).toBe("e1");
  });

  it("replays within one instance without restart recovery", async () => {
    setRemoteServerSnapshotSeq(DESKTOP_ID, 5, "e1");
    const { deps, store, dispatch } = makeHarness();
    await startRemoteServerEventStream(deps);
    const socket = FakeSocket.instances[0]!;
    expect(lastSeenSeqOf(socket)).toBe(5);
    expect(params(socket).get("lastSeenEpoch")).toBe("e1");

    await deliver(socket, ready(7, "e1"));
    await deliver(socket, runtimeEventFrame(6));
    await deliver(socket, runtimeEventFrame(7));
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(remoteServerSnapshotSeq(DESKTOP_ID)).toBe(7);
    expect(remoteState.resetRemoteThreadProjection).not.toHaveBeenCalled();
    expect(store.scheduleServerRefresh).not.toHaveBeenCalled();
  });

  it.each([8, 5])(
    "runs restart recovery when a new epoch refuses the cursor (new head %i, cursor 5)",
    async (head) => {
      setRemoteServerSnapshotSeq(DESKTOP_ID, 5, "e1");
      const { deps } = makeHarness();
      await startRemoteServerEventStream(deps);
      const socket = FakeSocket.instances[0]!;

      await deliver(socket, ready(head, "e2"));
      // The new epoch is bound only by the server's resync, never by `ready`.
      expect(remoteServerSnapshotEpoch(DESKTOP_ID)).toBe("e1");
      await deliver(socket, resync(head));
      expect(remoteServerSnapshotEpoch(DESKTOP_ID)).toBe("e2");
      expect(remoteServerSnapshotSeq(DESKTOP_ID)).toBe(head);
      // A head at or above the old cursor still takes the restart path.
      expect(remoteState.resetRemoteThreadProjection).toHaveBeenCalledWith(`${DESKTOP_ID}:t1`);
    },
  );

  it("keeps the old binding when the resync frame is lost, so the reconnect is refused again", async () => {
    setRemoteServerSnapshotSeq(DESKTOP_ID, 5, "e1");
    const { deps } = makeHarness();
    await startRemoteServerEventStream(deps);
    const socket1 = FakeSocket.instances[0]!;
    await deliver(socket1, ready(8, "e2"));

    const socket2 = await reconnect(socket1);
    expect(lastSeenSeqOf(socket2)).toBe(5);
    expect(params(socket2).get("lastSeenEpoch")).toBe("e1");
    await deliver(socket2, ready(8, "e2"));
    await deliver(socket2, resync(8));
    expect(remoteServerSnapshotEpoch(DESKTOP_ID)).toBe("e2");
    expect(remoteState.resetRemoteThreadProjection).toHaveBeenCalledWith(`${DESKTOP_ID}:t1`);
  });

  it("degrades to seq-only resume against a host that reports no epoch", async () => {
    const { deps, store } = makeHarness();
    await startRemoteServerEventStream(deps);
    const socket1 = FakeSocket.instances[0]!;
    await deliver(socket1, ready(4));
    await deliver(socket1, runtimeEventFrame(1));
    expect(remoteServerSnapshotEpoch(DESKTOP_ID)).toBeUndefined();

    const socket2 = await reconnect(socket1);
    expect(params(socket2).get("eventEpoch")).toBe("v1");
    expect(params(socket2).has("lastSeenEpoch")).toBe(false);
    await deliver(socket2, ready(4));
    await flushAsync();
    expect(store.scheduleServerRefresh).not.toHaveBeenCalled();
    expect(remoteState.resetRemoteThreadProjection).not.toHaveBeenCalled();
    expect(FakeSocket.instances).toHaveLength(2);
  });

  it("re-baselines once when an epoch-reporting host is replaced by one without epochs", async () => {
    setRemoteServerSnapshotSeq(DESKTOP_ID, 5, "e1");
    const { deps, store } = makeHarness();
    await startRemoteServerEventStream(deps);
    const socket1 = FakeSocket.instances[0]!;
    await deliver(socket1, ready(9));
    expect(remoteServerSnapshotEpoch(DESKTOP_ID)).toBeUndefined();
    expect(remoteServerSnapshotSeq(DESKTOP_ID)).toBe(9);
    expect(remoteState.resetRemoteThreadProjection).toHaveBeenCalledWith(`${DESKTOP_ID}:t1`);
    expect(store.scheduleServerRefresh).toHaveBeenCalledTimes(1);

    const socket2 = await reconnect(socket1);
    expect(params(socket2).has("lastSeenEpoch")).toBe(false);
    await deliver(socket2, ready(9));
    await flushAsync();
    expect(store.scheduleServerRefresh).toHaveBeenCalledTimes(1);
  });
});

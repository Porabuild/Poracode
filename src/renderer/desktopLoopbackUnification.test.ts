// oxlint-disable-next-line no-restricted-imports
import { readFileSync, writeFileSync } from "node:fs";
// oxlint-disable-next-line no-restricted-imports
import { randomUUID } from "node:crypto";
// oxlint-disable-next-line no-restricted-imports
import { mkdtemp, rm } from "node:fs/promises";
// oxlint-disable-next-line no-restricted-imports
import net from "node:net";
// oxlint-disable-next-line no-restricted-imports
import { tmpdir } from "node:os";
// oxlint-disable-next-line no-restricted-imports
import { join } from "node:path";
import { WebSocket as NodeWebSocket } from "ws";
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { ElectronHostBridge } from "@/shared/clientRuntime";
import { PORACODE_CLIENT_RUNTIME_VERSION } from "@/shared/clientRuntime";
import { HOST_CONTROL_PROTOCOL_VERSION } from "@/shared/hostControlProtocol";
import { createHostControlRequestProof } from "@/shared/hostOwnership/hostControlAuth";
import type { SupervisorEvent } from "@/shared/ipc";
import { IPC_PROCEDURE_MAP_VERSION } from "@/shared/ipc";
import { FramedIpcTransport } from "@/shared/ipc/transport/framedIpcTransport";
import { agentStatusSchema, type TerminalSnapshot } from "@/shared/contracts";
import {
  createMigratedTestDb,
  startTestHostd,
  type StartedTestHostd,
} from "../../tests/fixtures/hostdTestFixture";
import {
  installElectronClientRuntime,
  isDesktopLoopbackIntakeActive,
  resetClientRuntimeForTest,
  resetDesktopLoopbackIntakeForTest,
  startDesktopLoopbackEventIntake,
  __setDesktopLoopbackIntakeTestSeamsForTest,
} from "./clientRuntime";
import type { ManagedTerminalListener } from "./state/remoteTerminalFeed";
import {
  managedTerminalFeedId,
  watchRoutedTerminal,
  watchRemoteTerminal,
} from "./state/remoteTerminalFeed";
import {
  __resetManagedLoopbackOwnerForTest,
  getManagedLoopbackOwnerRow,
  getManagedParentAuthorityState,
  isManagedLoopbackRequestRoutingActive,
  subscribeManagedParentAuthority,
} from "./state/remoteServers/managedLoopbackOwner";
import { __resetRendererEventInterestsForTest } from "./state/rendererEventInterests";
import {
  readManagedLoopbackActivation,
  retryManagedParentDescriptor,
  subscribeManagedLoopbackActivation,
} from "./hostTransport/loopbackHttpWsTransport";
import {
  __resetRuntimeHistoryNoticeCapabilityForTest,
  hostSupportsRuntimeHistoryNoticesForConnection,
} from "./state/remote/historyNoticeCapability";
import {
  readRegisteredRemoteProcedureHost,
  registerRemoteProcedureHost,
  remoteTerminalOwner,
  type RemoteProcedureHost,
} from "./remoteProcedureRouter";
import { __resetRemoteServersStoreForTest } from "./state/remoteServersStore";
import { useEnvironmentManagementStore } from "./state/remoteServers/environmentManagement";
import { __resetRefreshTokensForTest } from "./state/remoteServers/refreshTokens";
import {
  DesktopLoopbackIntake,
  parsePairingCredential,
} from "./state/remoteServers/desktopLoopbackIntake";
import { PreloadIpcTransport, requestActiveHost } from "./hostTransport";
import { readBridge } from "./bridge";
import type { RemoteDesktopClient } from "@/shared/remote/client";

/**
 * V5 plan 2.5 completion — the managed desktop on the unified loopback path:
 *
 * - the terminal UI consumes PTY bytes through the loopback session's
 *   `terminal-watch` machinery (baseline + live, byte-exact) instead of the
 *   relay's `thread-output`;
 * - managed remote-routable requests ride the loopback HTTP leg, including a
 *   32 MiB large reply;
 * - severing the leg falls back to relay/IPC without data loss and the leg
 *   resumes through a fresh bootstrap after the server comes back.
 *
 * Everything runs against a REAL co-located RemoteAccessServer on loopback —
 * no mocked client, no mocked terminal machinery.
 */

/** The one project every catalog/db fixture answer knows about. */
const fixtureProject = vi.hoisted(() => ({
  id: "fixture-project",
  name: "Fixture",
  createdAt: "2026-01-01",
  location: { kind: "posix" as const, path: "/fixture" },
}));

vi.mock("./state/remoteServers/remoteHttpBridgeClient", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./state/remoteServers/remoteHttpBridgeClient")>();
  return {
    ...actual,
    // The fixture's environment proxy is plain loopback HTTP: the off-main
    // Electron bridge facade is not installed in jsdom, so render the same
    // bytes through the global fetch the fixture itself serves.
    remoteHttpBridgeFetch: (url: string, init?: unknown) =>
      globalThis.fetch(url, init as RequestInit),
  };
});

const snapshotsByThread = new Map<string, TerminalSnapshot>();

interface TestHostdFixture {
  readonly hostd: StartedTestHostd;
  readonly dataRoot: string;
  getInfo(): {
    localHttpBaseUrl: string;
    httpBaseUrl: string;
    wsBaseUrl: string;
    pairingUrl: string;
  };
  issuePairingUrl(label?: string): Promise<string>;
  publishSupervisorEvent(event: Record<string, unknown>): void;
  dispose(): Promise<void>;
}

const servers: TestHostdFixture[] = [];
const fixtureDataRoots: string[] = [];
const supervisorListeners = new Set<(event: SupervisorEvent, rendererSequence?: number) => void>();

/** Answer for the IPC-fallback readProjectFile (distinct from the HTTP one). */
let ipcReadProjectFileResult: { path: string; content: string } | null = null;
/** Holds the in-flight HTTP readProjectFile until released (sever-mid-request). */
let holdReadProjectFile: ((release: () => void) => void) | null = null;
/** Extra supervisor behavior installed per-test (large replies). */
let callSupervisorOverride:
  | ((procedure: string, payload: Record<string, unknown>) => Promise<unknown>)
  | null = null;
/** Every procedure the fixture server forwarded to its supervisor this test. */
const supervisorCalls: Array<{ procedure: string; payload: Record<string, unknown> }> = [];
/** Every procedure main's preload IPC answered this test (data-plane spy). */
const preloadCalls: string[] = [];

async function fixtureCallSupervisor(
  procedure: string,
  payload: Record<string, unknown>,
): Promise<unknown> {
  supervisorCalls.push({ procedure, payload });
  if (callSupervisorOverride) return callSupervisorOverride(procedure, payload);
  if (procedure === "getAgentStatuses") {
    return Promise.resolve({ windows: [], wsl: [], fromCache: false });
  }
  if (procedure === "readTerminalSnapshot") {
    const snapshot = snapshotsByThread.get(String(payload.threadId));
    if (!snapshot) return Promise.reject(new Error("not-found"));
    return Promise.resolve(snapshot);
  }
  if (procedure === "readProjectFile") {
    const path = String(payload.path);
    const hold = holdReadProjectFile;
    if (hold) {
      return new Promise((resolve) => {
        hold(() => resolve({ path, status: "ready", modifiedAtMs: 1, content: "" }));
      });
    }
    return Promise.resolve({ path, status: "ready", modifiedAtMs: 1, content: "HTTP" });
  }
  if (procedure === "gitListWorktrees") {
    return Promise.resolve({ worktrees: [] });
  }
  if (procedure === "gitProjectSnapshot") {
    return Promise.resolve({ status: null, branches: null, worktrees: [], ghAvailable: null });
  }
  return Promise.resolve({ ok: true });
}

async function startFixtureServer(
  options: {
    readonly desktopId?: string;
    readonly port?: number;
    readonly hostMode?: "desktop" | "helper";
    readonly shutdownConnectionGraceMs?: number;
    readonly sessionTtlMs?: number;
    readonly extraProjects?: ReadonlyArray<{
      readonly id: string;
      readonly name: string;
      readonly path: string;
    }>;
  } = {},
): Promise<TestHostdFixture> {
  const dataRoot = await mkdtemp(join(tmpdir(), "poracode-unification-"));
  fixtureDataRoots.push(dataRoot);
  writeFileSync(
    join(dataRoot, "remote-access-identity.json"),
    JSON.stringify({ desktopId: options.desktopId ?? "desktop-loopback-fixture" }),
    { encoding: "utf8", mode: 0o600 },
  );
  const dbPath = join(dataRoot, "poracode.sqlite");
  const sqlite = createMigratedTestDb(dbPath);
  const insertProject = sqlite.prepare(
    "INSERT INTO projects (id, name, location_kind, location_path, sort_order, created_at) VALUES (?, ?, 'posix', ?, ?, ?)",
  );
  insertProject.run(
    fixtureProject.id,
    fixtureProject.name,
    fixtureProject.location.path,
    0,
    fixtureProject.createdAt,
  );
  for (const [index, project] of (options.extraProjects ?? []).entries()) {
    insertProject.run(project.id, project.name, project.path, index + 1, fixtureProject.createdAt);
  }
  sqlite.close();

  const bridgeToken = randomUUID();
  let supervisorTransport: FramedIpcTransport | undefined;
  let resolveBridge!: () => void;
  const bridgeReady = new Promise<void>((resolve) => {
    resolveBridge = resolve;
  });

  const tcpServer = net.createServer((socket) => {
    const transport = new FramedIpcTransport(socket, {
      role: "supervisor",
      expectedToken: bridgeToken,
    });
    supervisorTransport = transport;
    void transport.ready.then(() => resolveBridge());
    transport.onMessage((raw) => {
      const msg = raw as { id?: string; type?: string; payload?: Record<string, unknown> };
      if (!msg.id || !msg.type) return;
      void fixtureCallSupervisor(msg.type, msg.payload ?? {}).then(
        (data) => transport.send({ replyTo: msg.id, ok: true, data }),
        (err: unknown) =>
          transport.send({
            replyTo: msg.id,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          }),
      );
    });
  });
  await new Promise<void>((resolve) => tcpServer.listen(0, "127.0.0.1", resolve));
  const bridgePort = (tcpServer.address() as net.AddressInfo).port;

  const extraArgs = [
    "--supervisor-framed-addr",
    `127.0.0.1:${bridgePort}`,
    "--supervisor-framed-token",
    bridgeToken,
  ];
  if (options.hostMode) {
    extraArgs.push("--host-mode", options.hostMode);
  }
  if (options.sessionTtlMs !== undefined) {
    extraArgs.push("--session-ttl-ms", String(options.sessionTtlMs));
  }
  const hostd = await startTestHostd({
    dataRoot,
    dbPath,
    port: options.port ?? 0,
    mintPairingToken: true,
    hostControl: true,
    extraArgs,
  });
  await bridgeReady;

  const info = {
    localHttpBaseUrl: hostd.localHttpBaseUrl,
    httpBaseUrl: hostd.httpBaseUrl,
    wsBaseUrl: hostd.wsBaseUrl,
    pairingUrl: `${hostd.localHttpBaseUrl}/#token=${encodeURIComponent(hostd.pairingToken!)}`,
  };
  const fixture: TestHostdFixture = {
    hostd,
    dataRoot,
    getInfo: () => info,
    async issuePairingUrl() {
      const disc = JSON.parse(readFileSync(join(dataRoot, "host-control.json"), "utf8")) as {
        transport: { port: number };
        token: string;
        ownerGeneration: string;
      };
      const body = JSON.stringify({
        version: HOST_CONTROL_PROTOCOL_VERSION,
        requestId: randomUUID(),
        ownerGeneration: disc.ownerGeneration,
        operation: "issue-pairing",
        payload: {},
      });
      const authority = `127.0.0.1:${disc.transport.port}`;
      const proof = createHostControlRequestProof(disc.token, {
        method: "POST",
        path: "/control",
        authority,
        body: Buffer.from(body),
      });
      const res = await fetch(`http://${authority}/control`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: proof },
        body,
      });
      if (!res.ok) throw new Error(`issue-pairing failed: ${res.status}`);
      const json = (await res.json()) as { result: { pairingUrl: string } };
      const parsed = new URL(json.result.pairingUrl);
      const token = new URLSearchParams(parsed.hash.replace(/^#(?:\/pair\?)?/, "")).get("token");
      return `${hostd.localHttpBaseUrl}/#token=${encodeURIComponent(token ?? "")}`;
    },
    publishSupervisorEvent(event) {
      if (!supervisorTransport?.isConnected) {
        throw new Error("Supervisor bridge is not connected");
      }
      supervisorTransport.send(event);
    },
    async dispose() {
      supervisorTransport?.close();
      await new Promise<void>((resolve) => tcpServer.close(() => resolve()));
      await hostd.dispose();
    },
  };
  servers.push(fixture);
  return fixture;
}

let socketLog: string[] =
  []; /** Every live client socket, so a test can sever the leg without killing the
 * server (transport-class recovery vs credential/bootstrap recovery). */
const liveSockets: NodeWebSocket[] = [];

function wsSocketFactory(url: string) {
  const socket = new NodeWebSocket(url);
  liveSockets.push(socket);
  socketLog.push(`open:${url}`);
  socket.on("error", () => {
    // The intake models transport errors as close.
  });
  let onopen: (() => void) | null = null;
  let onmessage: ((event: { readonly data: unknown }) => void) | null = null;
  let onclose: (() => void) | null = null;
  socket.on("open", () => onopen?.());
  socket.on("message", (data) =>
    onmessage?.({ data: (socketLog.push(`in:${data.toString().slice(0, 60)}`), data.toString()) }),
  );
  socket.on("close", () => onclose?.());
  return {
    close: () => socket.close(),
    send: (data: string) => {
      socketLog.push(`out:${data.slice(0, 80)}`);
      socket.send(data);
    },
    get onopen() {
      return onopen;
    },
    set onopen(handler: (() => void) | null) {
      onopen = handler;
    },
    get onmessage() {
      return onmessage;
    },
    set onmessage(handler: ((event: { readonly data: unknown }) => void) | null) {
      onmessage = handler;
    },
    get onclose() {
      return onclose;
    },
    set onclose(handler: (() => void) | null) {
      onclose = handler;
    },
  };
}

function bootstrapPayloadFor(server: TestHostdFixture): {
  endpoint: string;
  pairingUrl: string;
} {
  const info = server.getInfo();
  const pairingToken = new URLSearchParams(new URL(info.pairingUrl).hash.slice(1)).get("token");
  if (!pairingToken) throw new Error("fixture server has no startup credential");
  return {
    endpoint: info.localHttpBaseUrl,
    pairingUrl: `${info.localHttpBaseUrl}/#token=${pairingToken}`,
  };
}

function electronHost(
  getBootstrap: () =>
    | { endpoint: string; pairingUrl: string }
    | null
    | Promise<{ endpoint: string; pairingUrl: string } | null>,
): ElectronHostBridge {
  return {
    clientRuntimeVersion: PORACODE_CLIENT_RUNTIME_VERSION,
    arch: "x64",
    platform: "darwin",
    onSupervisorEvent: (listener: (event: SupervisorEvent, sequence?: number) => void) => {
      supervisorListeners.add(listener);
      return () => supervisorListeners.delete(listener);
    },
    onBackendSupervisorReset: () => () => {},
    ipcProcedureMapVersion: IPC_PROCEDURE_MAP_VERSION,
    invokeProcedure: (async (invocation: { name: string; args: unknown[] }) => {
      const { name, args } = invocation;
      preloadCalls.push(name);
      if (name === "getManagedLoopbackBootstrap") return await getBootstrap();
      if (name === "setRendererEventInterests") return null;
      if (name === "readProjectFile") {
        if (!ipcReadProjectFileResult) {
          throw new Error("IPC fallback reached with no stubbed answer");
        }
        const path = String((args[0] as { path: string }).path);
        return { ...ipcReadProjectFileResult, path };
      }
      throw new Error(`unexpected IPC procedure ${name}`);
    }) as ElectronHostBridge["invokeProcedure"],
  } as unknown as ElectronHostBridge;
}

const emitRelay = (event: SupervisorEvent, sequence?: number): void => {
  for (const listener of [...supervisorListeners]) listener(event, sequence);
};

beforeEach(() => {
  resetClientRuntimeForTest();
  Reflect.deleteProperty(window, "poracode");
  Reflect.deleteProperty(window, "poracodeHost");
  snapshotsByThread.clear();
  liveSockets.splice(0);
  ipcReadProjectFileResult = null;
  holdReadProjectFile = null;
  callSupervisorOverride = null;
  bootstrapAnswer = null;
  supervisorCalls.splice(0);
  preloadCalls.splice(0);
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(async () => {
  resetDesktopLoopbackIntakeForTest();
  __resetManagedLoopbackOwnerForTest();
  __setDesktopLoopbackIntakeTestSeamsForTest({
    descriptorRetryMs: 5_000,
    preflightTimeoutMs: 1_000,
  });
  resetClientRuntimeForTest();
  Reflect.deleteProperty(window, "poracode");
  Reflect.deleteProperty(window, "poracodeHost");
  await Promise.all(servers.splice(0).map((server) => server.dispose()));
  await Promise.all(
    fixtureDataRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
  __resetRemoteServersStoreForTest();
  useEnvironmentManagementStore.getState().__resetForTest();
  __resetRefreshTokensForTest();
  __resetRendererEventInterestsForTest();
  localStorage.clear();
  supervisorListeners.clear();
  vi.restoreAllMocks();
});

/** The (mock) main bootstrap answer, re-pointable for server restarts. */
let bootstrapAnswer: { endpoint: string; pairingUrl: string } | null = null;

async function bootUnified(
  initialServer: TestHostdFixture,
  seams: { readonly descriptorRetryMs?: number; readonly preflightTimeoutMs?: number } = {},
): Promise<void> {
  bootstrapAnswer = bootstrapPayloadFor(initialServer);
  const host = electronHost(() => bootstrapAnswer);
  window.poracodeHost = host;
  installElectronClientRuntime(host);
  __setDesktopLoopbackIntakeTestSeamsForTest({
    socketFactory: wsSocketFactory,
    retryDelayMs: 50,
    discoveryRetryMs: 80,
    preflightTimeoutMs: 1_000,
    ...seams,
  });
  void startDesktopLoopbackEventIntake();
  // Generous timeout: under a loaded full-suite run the intake's WS connect
  // can exceed vi.waitFor's 1s default.
  await vi.waitFor(() => expect(isDesktopLoopbackIntakeActive()).toBe(true), { timeout: 10_000 });
}

async function waitForManagedAuthority(): Promise<{
  readonly hostDesktopId: string;
  readonly sshEnvironments: boolean;
  readonly generation: number;
}> {
  await vi.waitFor(() => expect(getManagedParentAuthorityState().status).toBe("ready"), {
    timeout: 10_000,
  });
  const state = getManagedParentAuthorityState();
  if (state.status !== "ready") throw new Error("authority not ready");
  return {
    hostDesktopId: state.authority.ref.hostDesktopId,
    sshEnvironments: state.authority.sshEnvironments,
    generation: state.authority.generation,
  };
}

/** Re-points the (mock) main bootstrap answer at a replacement server. */
function repointBootstrap(server: TestHostdFixture): void {
  bootstrapAnswer = bootstrapPayloadFor(server);
}

describe("desktop terminal on terminal-watch (unified loopback path)", () => {
  it("delivers the baseline and live PTY bytes byte-exactly, and reset/exit, with the relay suppressed", async () => {
    snapshotsByThread.set("term-1", {
      generation: "gen-1",
      fromCursor: 0,
      toCursor: 8,
      data: "BASELINE",
      processState: "running",
      terminalSize: { cols: 120, rows: 30 },
    });
    const server = await startFixtureServer();
    await bootUnified(server);

    const outputs: string[] = [];
    let resets = 0;
    let exited: number | null | undefined;
    let snapshotText: string | null = null;
    const unsubscribe = watchRoutedTerminal("term-1", {
      onOutput: (data) => outputs.push(data),
      onReset: () => {
        resets += 1;
      },
      onExited: (code) => {
        exited = code;
      },
      onSnapshot: (snapshot) => {
        snapshotText = snapshot.data;
      },
    } satisfies ManagedTerminalListener);

    // Baseline from the retained tail (the real readTerminalSnapshot round
    // trip through callSupervisor), then live bytes byte-exact. The live
    // event's `outputLength` continues the snapshot's absolute cursor (8).
    await vi.waitFor(() => expect(snapshotText).toBe("BASELINE"));
    server.publishSupervisorEvent({
      type: "thread-output",
      threadId: "term-1",
      data: "LIVE",
      outputLength: 12,
      terminalInstanceId: "gen-1",
    });
    await vi.waitFor(() => expect(outputs.join("")).toBe("LIVE"));

    // Terminal lifecycle rides the event stream into the feed.
    server.publishSupervisorEvent({ type: "thread-reset", threadId: "term-1" });
    await vi.waitFor(() => expect(resets).toBeGreaterThanOrEqual(1));
    server.publishSupervisorEvent({ type: "thread-exited", threadId: "term-1", exitCode: 7 });
    await vi.waitFor(() => expect(exited).toBe(7));

    // While the leg serves, IPC `thread-output` no longer reaches the
    // surface (V6 B.6: there is no event relay).
    emitRelay({
      type: "thread-output",
      threadId: "term-1",
      data: "RELAY",
      outputLength: 5,
      terminalInstanceId: "gen-1",
    });
    expect(outputs.join("")).not.toContain("RELAY");

    unsubscribe();
  });

  it("does not fall back to the IPC relay on leg severing, and resumes after re-bootstrap", async () => {
    snapshotsByThread.set("term-2", {
      generation: "gen-2",
      fromCursor: 0,
      toCursor: 0,
      data: "",
      processState: "running",
      terminalSize: { cols: 120, rows: 30 },
    });
    const server = await startFixtureServer();
    await bootUnified(server);
    const outputs: string[] = [];
    let resyncs = 0;
    let snapshots = 0;
    const unsubscribe = watchRoutedTerminal("term-2", {
      onOutput: (data) => outputs.push(data),
      onReset: () => {},
      onExited: () => {},
      onResync: () => {
        resyncs += 1;
      },
      onSnapshot: () => {
        snapshots += 1;
      },
    } satisfies ManagedTerminalListener);

    // The watch is armed once its first baseline lands; from then on the
    // server tags and forwards live PTY bytes for this connection.
    await vi.waitFor(() => expect(snapshots).toBeGreaterThanOrEqual(1));

    // Live bytes over the loopback leg.
    server.publishSupervisorEvent({
      type: "thread-output",
      threadId: "term-2",
      data: "BEFORE",
      outputLength: 6,
      terminalInstanceId: "gen-2",
    });
    await vi.waitFor(() => expect(outputs.join("")).toBe("BEFORE"));

    // Sever the leg: the watches close and the transport rebuilds. V6 B.6:
    // IPC thread-output is not a data plane, so live bytes wait for resume.
    await server.dispose();
    await vi.waitFor(() => {
      expect(isDesktopLoopbackIntakeActive()).toBe(false);
      expect(resyncs).toBeGreaterThanOrEqual(1);
      expect(isManagedLoopbackRequestRoutingActive()).toBe(false);
      expect(getManagedLoopbackOwnerRow()).toBeNull();
    });
    emitRelay({
      type: "thread-output",
      threadId: "term-2",
      data: "AFTER",
      outputLength: 5,
      terminalInstanceId: "gen-2",
    });
    expect(outputs.join("")).toBe("BEFORE");

    // The server comes back (fresh port + fresh credential): the intake
    // re-bootstraps through main and the leg resumes serving the same watcher.
    const replacement = await startFixtureServer();
    const resumed = Promise.withResolvers<string>();
    const stopListening = subscribeManagedLoopbackActivation((activation) => {
      if (activation) resumed.resolve(activation.endpoint);
    });
    onTestFinished(stopListening);
    repointBootstrap(replacement);
    expect(await resumed.promise).toBe(replacement.getInfo().localHttpBaseUrl);
    expect(isDesktopLoopbackIntakeActive()).toBe(true);
    expect(isManagedLoopbackRequestRoutingActive()).toBe(true);
    // A fresh watch arms on the replacement server (fresh baseline): a probe
    // watcher joining mid-session receives the active cache once it exists.
    let probeSnapshots = 0;
    const unsubscribeProbe = watchRemoteTerminal(managedTerminalFeedId(), "term-2", {
      onOutput: () => {},
      onReset: () => {},
      onExited: () => {},
      onSnapshot: () => {
        probeSnapshots += 1;
      },
    });
    await vi.waitFor(() => expect(probeSnapshots).toBeGreaterThanOrEqual(1));
    replacement.publishSupervisorEvent({
      type: "thread-output",
      threadId: "term-2",
      data: "RESUMED",
      outputLength: 7,
      terminalInstanceId: "gen-2",
    });
    await vi.waitFor(() => expect(outputs.join("")).toBe("BEFORERESUMED"));

    // A1: terminal watches stay distinct — no loopback upgrade ever declared a
    // terminal id as a runtime item interest.
    const openedUrls = socketLog
      .filter((entry) => entry.startsWith("open:"))
      .map((entry) => new URL(entry.slice("open:".length)));
    expect(openedUrls.length).toBeGreaterThanOrEqual(2);
    for (const url of openedUrls) {
      expect(url.searchParams.get("threadItemInterests") ?? "").not.toContain("term-2");
    }

    unsubscribeProbe();
    unsubscribe();
  });
});

describe("managed loopback health and recovery (A4)", () => {
  it("reconnects a severed leg locally without re-resolving the bootstrap", async () => {
    const server = await startFixtureServer();
    let bootstrapAsks = 0;
    bootstrapAnswer = bootstrapPayloadFor(server);
    const host = electronHost(() => {
      bootstrapAsks += 1;
      return bootstrapAnswer;
    });
    window.poracodeHost = host;
    installElectronClientRuntime(host);
    __setDesktopLoopbackIntakeTestSeamsForTest({
      socketFactory: wsSocketFactory,
      retryDelayMs: 50,
      discoveryRetryMs: 80,
    });
    void startDesktopLoopbackEventIntake();
    await vi.waitFor(() => expect(isDesktopLoopbackIntakeActive()).toBe(true), { timeout: 10_000 });
    expect(bootstrapAsks).toBe(1);

    // Sever only the socket (server still healthy): the intake must retry the
    // retained bearer locally instead of asking main for a new bootstrap.
    const socketCount = liveSockets.length;
    const startedAt = Date.now();
    liveSockets.at(-1)!.close();
    await vi.waitFor(() => expect(liveSockets.length).toBeGreaterThan(socketCount), {
      timeout: 5_000,
    });
    await vi.waitFor(() => expect(isDesktopLoopbackIntakeActive()).toBe(true), { timeout: 5_000 });
    expect(bootstrapAsks).toBe(1);
    // The first retry is bounded local backoff, never the old unconditional
    // 30 s discovery pause.
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  it("re-resolves the bootstrap when the pairing credential was already spent", async () => {
    const server = await startFixtureServer();
    const info = server.getInfo()!;
    const spentUrl = await server.issuePairingUrl("spent");
    const spentToken = parsePairingCredential(spentUrl);
    expect(spentToken).toBeTruthy();
    // Spend the credential before the renderer ever exchanges it.
    const spend = await fetch(new URL("/oauth/token", info.httpBaseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grantType: "pairing-token",
        credential: spentToken,
        scopes: ["session:read"],
        client: { label: "test", deviceType: "desktop" },
      }),
    });
    expect(spend.status).toBe(200);

    let bootstrapAsks = 0;
    const host = electronHost(async () => {
      bootstrapAsks += 1;
      if (bootstrapAsks === 1) {
        return { endpoint: info.localHttpBaseUrl, pairingUrl: spentUrl };
      }
      // Main mints a fresh single-use credential per ask (always-on guarantee).
      return {
        endpoint: info.localHttpBaseUrl,
        pairingUrl: await server.issuePairingUrl("recovered"),
      };
    });
    window.poracodeHost = host;
    installElectronClientRuntime(host);
    __setDesktopLoopbackIntakeTestSeamsForTest({
      socketFactory: wsSocketFactory,
      retryDelayMs: 50,
      discoveryRetryMs: 80,
    });
    void startDesktopLoopbackEventIntake();
    await vi.waitFor(() => expect(isDesktopLoopbackIntakeActive()).toBe(true), { timeout: 10_000 });
    // The spent credential escalated to a fresh bootstrap instead of retrying
    // the same exchange forever.
    expect(bootstrapAsks).toBeGreaterThanOrEqual(2);
    expect(getManagedLoopbackOwnerRow()?.endpoint).toBe(info.localHttpBaseUrl);
  });
});

describe("managed requests on the loopback HTTP leg", () => {
  it("rotates an expired managed token while its event socket stays connected", async () => {
    const server = await startFixtureServer({ sessionTtlMs: 400 });
    await bootUnified(server);
    const originalToken = getManagedLoopbackOwnerRow()!.accessToken;
    const socketCount = socketLog.length;
    await new Promise((resolve) => setTimeout(resolve, 450));

    await expect(
      Promise.all([readBridge().getSchedules(), readBridge().getSchedules()]),
    ).resolves.toEqual([[], []]);
    expect(getManagedLoopbackOwnerRow()!.accessToken).not.toBe(originalToken);
    expect(isDesktopLoopbackIntakeActive()).toBe(true);
    expect(socketLog).toHaveLength(socketCount);
    await expect(readBridge().getSchedules()).resolves.toEqual([]);
  });

  it("enforces the editor limit and downloads a 32 MiB attachment byte-exactly over loopback HTTP", async () => {
    const blob = "0123456789abcdef".repeat((32 * 1024 * 1024) / 16);
    const projectDir = await mkdtemp(join(tmpdir(), "poracode-unification-large-"));
    const projectLocation = { kind: "posix" as const, path: projectDir };
    const largePath = join(projectDir, "large.txt");
    const editablePath = join(projectDir, "editable.txt");
    const editable = blob.slice(0, 1_000_000);
    try {
      writeFileSync(largePath, blob, "utf8");
      writeFileSync(editablePath, editable, "utf8");
      const server = await startFixtureServer({
        extraProjects: [{ id: "large-project", name: "Large", path: projectDir }],
      });
      await bootUnified(server);
      expect(isManagedLoopbackRequestRoutingActive()).toBe(true);
      expect(getManagedLoopbackOwnerRow()?.endpoint.startsWith("http://127.0.0.1:")).toBe(true);

      await expect(
        readBridge().readProjectFile({ projectLocation, path: editablePath }),
      ).resolves.toMatchObject({ status: "ready", content: editable });
      const result = await readBridge().readProjectFile({ projectLocation, path: largePath });
      expect(result).toMatchObject({ status: "too_large", sizeBytes: blob.length });
      expect(result).not.toHaveProperty("content");
      expect(preloadCalls).not.toContain("readProjectFile");

      const { client } = readManagedLoopbackActivation()!;
      const source = await client.createMediaSource({
        access: "project",
        projectLocation,
        path: largePath,
        disposition: "attachment",
      });
      try {
        const response = await fetch(source.url);
        expect(response.status).toBe(200);
        expect(await response.text()).toBe(blob);
      } finally {
        await client.releaseMediaSource(source.ticket);
      }
    } finally {
      await rm(projectDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("routes desktop-scoped schedule reads over loopback HTTP, never preload IPC (V6 B.2)", async () => {
    const server = await startFixtureServer();
    await bootUnified(server);

    // The bridge's desktop-scoped call must reach poracode-hostd over the
    // loopback HTTP leg. The preload stub throws `unexpected IPC procedure
    // getSchedules` on any IPC fallback, so a green result here with no IPC
    // call is itself the no-fallback proof.
    const rows = (await readBridge().getSchedules()) as unknown[];
    expect(preloadCalls).not.toContain("getSchedules");
    expect(rows).toEqual([]);
  }, 30_000);

  it("does not fall back to preload IPC when the leg dies mid-request", async () => {
    const server = await startFixtureServer({ shutdownConnectionGraceMs: 20 });
    await bootUnified(server);

    const release: { current: (() => void) | null } = { current: null };
    holdReadProjectFile = (releaseFn) => {
      release.current = releaseFn;
    };
    ipcReadProjectFileResult = { path: "/fixture/one", content: "IPC" };

    const pending = readBridge().readProjectFile({
      projectLocation: { kind: "posix", path: "/fixture" },
      path: "/fixture/one",
    }) as Promise<{ content: string }>;
    // Observe rejection immediately: shutdown may settle the request before
    // the socket-state wait below completes. Also prove the fixture actually
    // received it, rather than merely racing a fetch against a closed port.
    const outcome = pending.then(
      (value) => ({ kind: "resolved" as const, value }),
      (error: unknown) => ({ kind: "rejected" as const, error }),
    );
    await vi.waitFor(() => expect(release.current).not.toBeNull());

    // Sever the leg while the request is in flight: the HTTP connection dies
    // and V6 B.6 does not retry over preload IPC.
    const disposal = server.dispose();
    try {
      expect(await outcome).toMatchObject({ kind: "rejected" });
      await vi.waitFor(() => expect(isDesktopLoopbackIntakeActive()).toBe(false));
    } finally {
      // The server retains handler custody after closing the connection. Join
      // that work only once the fixture has allowed its supervisor call to end.
      release.current?.();
      await disposal;
    }
  }, 30_000);

  it("delivers live agent status to the runtime bridge over loopback WS", async () => {
    const server = await startFixtureServer();
    await bootUnified(server);
    const seen: SupervisorEvent[] = [];
    const unsubscribe = readBridge().onSupervisorEvent((event) => {
      seen.push(event);
    });
    server.publishSupervisorEvent({
      type: "windows-agent-statuses",
      statuses: [
        agentStatusSchema.parse({
          kind: "claude",
          label: "Claude",
          installed: true,
          authState: "authenticated",
          capabilities: {},
        }),
      ],
    });
    await vi.waitFor(() =>
      expect(seen.some((event) => event.type === "windows-agent-statuses")).toBe(true),
    );
    unsubscribe();
  }, 30_000);
});

describe("app-owned managed terminal routing (A0 correction)", () => {
  it("routes the deferred shell's start and every later write/resize/close over loopback HTTP, never preload IPC", async () => {
    const server = await startFixtureServer();
    await bootUnified(server);
    const activation = readManagedLoopbackActivation();
    expect(activation).not.toBeNull();

    const bridge = readBridge();
    const shellId = "shell:managed-routing-1";
    await bridge.startShell({
      shellId,
      projectLocation: { kind: "posix", path: "/fixture" },
    });

    const startCall = supervisorCalls.find((call) => call.procedure === "startShell");
    expect(startCall?.payload).toMatchObject({ shellId });
    expect(preloadCalls).not.toContain("startShell");

    // A surface that mounts AFTER the shell started (panel remount) must bind
    // to the managed feed, not to a feed keyed by the internal routing
    // identity: only the managed feed carries this window's terminal-watch
    // frames.
    snapshotsByThread.set(shellId, {
      generation: "gen-managed-routing",
      fromCursor: 0,
      toCursor: 6,
      data: "ROUTED",
      processState: "running",
      terminalSize: { cols: 100, rows: 31 },
    });
    const feedSnapshots: string[] = [];
    const unsubscribeFeed = watchRoutedTerminal(shellId, {
      onOutput: () => {},
      onReset: () => {},
      onExited: () => {},
      onSnapshot: (snapshot) => feedSnapshots.push(snapshot.data),
    } satisfies ManagedTerminalListener);
    await vi.waitFor(() => expect(feedSnapshots).toContain("ROUTED"));
    unsubscribeFeed();

    await bridge.writeTerminal({ threadId: shellId, data: "echo a0\r" });
    await bridge.resizeTerminal({ threadId: shellId, cols: 100, rows: 31 });

    const writeCall = supervisorCalls.find((call) => call.procedure === "writeTerminal");
    expect(writeCall?.payload).toMatchObject({ threadId: shellId, data: "echo a0\r" });
    const resizeCall = supervisorCalls.find((call) => call.procedure === "resizeTerminal");
    expect(resizeCall?.payload).toMatchObject({ threadId: shellId, cols: 100, rows: 31 });
    expect(preloadCalls).not.toContain("writeTerminal");
    expect(preloadCalls).not.toContain("resizeTerminal");

    // The internal loopback routing identity is not a feed key: the managed
    // terminal keeps riding the managed feed (owned by this renderer).
    expect(remoteTerminalOwner(shellId)).toBeUndefined();
    // One activation, one client: the accessor's client is the same instance
    // that served start/write/resize (token rotation updates it in place).
    expect(readManagedLoopbackActivation()?.client).toBe(activation?.client);
    expect(readManagedLoopbackActivation()?.endpoint).toBe(activation?.endpoint);

    await bridge.closeThread({ threadId: shellId });
    expect(supervisorCalls.some((call) => call.procedure === "closeThread")).toBe(true);
    expect(preloadCalls).not.toContain("closeThread");
    expect(remoteTerminalOwner(shellId)).toBeUndefined();
  }, 30_000);

  it("never captures a persisted owner whose desktop id reads like the internal routing identity", async () => {
    // The desktop bridge intercepts a persisted owner before the transport, so
    // the ambiguity only shows on the installed runtime's procedure bridge
    // (`runtime.procedures.*`), which reaches the active transport directly.
    // A persisted owner must keep routing through the persisted plane there.
    const previousHost = readRegisteredRemoteProcedureHost();
    const persistedStartShell = vi.fn<RemoteDesktopClient["startShell"]>(async () => {});
    const persistedWriteTerminal = vi.fn<RemoteDesktopClient["writeTerminal"]>(async () => {});
    const persistedCloseShell = vi.fn<RemoteDesktopClient["closeShell"]>(async () => {});
    const persistedClient = {
      startShell: persistedStartShell,
      writeTerminal: persistedWriteTerminal,
      closeShell: persistedCloseShell,
    } as unknown as RemoteDesktopClient;
    const collisionDesktopId = "managed-loopback";
    const collisionHost: RemoteProcedureHost = {
      resolveThreadOwner: () => undefined,
      resolveProjectOwner: () => undefined,
      resolveDesktopOwner: () => ({ desktopId: collisionDesktopId }),
      withClient: async (desktopId, invoke) => {
        expect(desktopId).toBe(collisionDesktopId);
        return invoke(persistedClient);
      },
    };
    registerRemoteProcedureHost(collisionHost);
    try {
      const server = await startFixtureServer();
      await bootUnified(server);

      const shellId = "shell:collision-transport";
      await requestActiveHost("startShell", [
        {
          shellId,
          projectLocation: {
            kind: "posix",
            path: "/remote",
            remoteServerId: collisionDesktopId,
          },
        },
      ]);
      expect(persistedStartShell).toHaveBeenCalledWith({
        shellId,
        projectLocation: { kind: "posix", path: "/remote" },
      });
      expect(supervisorCalls.some((call) => call.procedure === "startShell")).toBe(false);

      await requestActiveHost("writeTerminal", [{ threadId: shellId, data: "x" }]);
      expect(persistedWriteTerminal).toHaveBeenCalledWith({ threadId: shellId, data: "x" });
      expect(supervisorCalls.some((call) => call.procedure === "writeTerminal")).toBe(false);
    } finally {
      registerRemoteProcedureHost(previousHost);
    }
  }, 30_000);

  it("publishes the activation client once per activation and reports teardown as null", async () => {
    const server = await startFixtureServer();
    await bootUnified(server);
    const first = readManagedLoopbackActivation();
    expect(first).not.toBeNull();
    const seen: Array<{ seq: number; endpoint: string } | null> = [];
    const unsubscribe = subscribeManagedLoopbackActivation((next) => {
      seen.push(next ? { seq: next.seq, endpoint: next.endpoint } : null);
    });

    // Same activation: the accessor keeps the exact client identity.
    expect(readManagedLoopbackActivation()?.client).toBe(first?.client);

    resetDesktopLoopbackIntakeForTest();
    expect(readManagedLoopbackActivation()).toBeNull();
    expect(seen.at(-1)).toBeNull();
    unsubscribe();
  }, 30_000);
});

describe("quick composer live status on its own loopback session (V6 B.6)", () => {
  const agentStatus = () =>
    agentStatusSchema.parse({
      kind: "claude",
      label: "Claude",
      installed: true,
      authState: "authenticated",
      capabilities: {},
    });

  it("delivers agent status to a second window's own loopback session with no preload event plane", async () => {
    const server = await startFixtureServer();
    await bootUnified(server);
    const mainSeen: SupervisorEvent[] = [];
    const unsubscribeMain = readBridge().onSupervisorEvent((event) => {
      mainSeen.push(event);
    });

    // The quick composer is a second renderer process running the SAME
    // managed bootstrap (installElectronClientRuntime +
    // startDesktopLoopbackEventIntake): its own loopback session and event
    // surface, built here from the same pieces the wiring uses. Its mock
    // preload still exposes onSupervisorEvent, but nothing in main fires it
    // since V6 B.6 deleted the relay — the loopback intake is the only live
    // path.
    const composerTransport = new PreloadIpcTransport({
      onBackendSupervisorReset: () => () => {},
      onSupervisorEvent: () => () => {},
      invokeProcedure: async () => null,
    } as unknown as ElectronHostBridge);
    const composerSeen: SupervisorEvent[] = [];
    composerTransport.subscribeEvents((event) => composerSeen.push(event));
    // Per-window bootstrap: main mints this window's own single-use
    // credential, exactly what getManagedLoopbackBootstrap does per ask.
    const composerPairing = parsePairingCredential(await server.issuePairingUrl("quick-composer"));
    expect(composerPairing).toBeTruthy();
    const composerIntake = new DesktopLoopbackIntake({
      endpoint: bootstrapAnswer!.endpoint,
      pairingToken: composerPairing!,
      socketFactory: wsSocketFactory,
      dispatch: (event, seq, space) =>
        composerTransport.dispatchSequencedEvent(event, seq, space ?? "loopback"),
      requestRebuild: () => composerTransport.rebuildSubscribedState(),
      onActiveChanged: (active) => composerTransport.setLoopbackActive(active),
    });
    await expect(composerIntake.activate()).resolves.toBe(true);
    expect(composerIntake.isActive()).toBe(true);

    // The deleted preload relay is inert: firing it delivers nothing to
    // either window's live surface.
    emitRelay({ type: "windows-agent-statuses", statuses: [agentStatus()] });
    expect(composerSeen).toEqual([]);
    expect(mainSeen).toEqual([]);

    // Host-published live agent status reaches BOTH windows through their own
    // loopback intakes.
    server.publishSupervisorEvent({ type: "windows-agent-statuses", statuses: [agentStatus()] });
    await vi.waitFor(() =>
      expect(composerSeen.some((event) => event.type === "windows-agent-statuses")).toBe(true),
    );
    await vi.waitFor(() =>
      expect(mainSeen.some((event) => event.type === "windows-agent-statuses")).toBe(true),
    );

    composerIntake.dispose();
    unsubscribeMain();
  }, 30_000);
});

describe("managed parent authority publication (C1 managed parent)", () => {
  function urlOf(input: RequestInfo | URL): string {
    if (typeof input === "string") return input;
    return input instanceof URL ? input.toString() : input.url;
  }

  it("keeps local routing and reports a truthful retry after a descriptor failure", async () => {
    const server = await startFixtureServer();
    const realFetch = globalThis.fetch.bind(globalThis);
    // One preflight descriptor read before the socket plus the activation
    // resolution's three bounded attempts: four failures reach `failed`.
    let remainingFailures = 4;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (urlOf(input).includes("/.well-known/poracode/environment") && remainingFailures > 0) {
        remainingFailures -= 1;
        return new Response(JSON.stringify({ error: "unavailable" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      return realFetch(input as RequestInfo, init as RequestInit);
    });
    await bootUnified(server, { descriptorRetryMs: 10 });

    await vi.waitFor(() => expect(getManagedParentAuthorityState().status).toBe("failed"), {
      timeout: 10_000,
    });
    // Local routing and the owner row survive the descriptor failure.
    expect(isManagedLoopbackRequestRoutingActive()).toBe(true);
    expect(getManagedLoopbackOwnerRow()).not.toBeNull();

    fetchSpy.mockRestore();
    retryManagedParentDescriptor();
    const authority = await waitForManagedAuthority();
    expect(authority.hostDesktopId).toBe("desktop-loopback-fixture");
    expect(isManagedLoopbackRequestRoutingActive()).toBe(true);
  }, 30_000);

  it("single-flights concurrent manual retries so a successful run is never clobbered", async () => {
    const server = await startFixtureServer();
    const realFetch = globalThis.fetch.bind(globalThis);
    let descriptorCalls = 0;
    let releaseHeld: (() => void) | null = null;
    const heldGate = new Promise<void>((resolve) => {
      releaseHeld = resolve;
    });
    const failing = (): Response =>
      new Response(JSON.stringify({ error: "unavailable" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (urlOf(input).includes("/.well-known/poracode/environment")) {
        descriptorCalls += 1;
        // Boot: one preflight descriptor read plus the resolution's three
        // bounded attempts, all failing -> truthful failed state.
        if (descriptorCalls <= 4) return failing();
        // The retry run's first attempt is held until both clicks have landed.
        if (descriptorCalls === 5) {
          await heldGate;
          return realFetch(input as RequestInfo, init as RequestInit);
        }
        // A competing second run would issue call #6 here.
        return failing();
      }
      return realFetch(input as RequestInfo, init as RequestInit);
    });

    const transitions: string[] = [];
    subscribeManagedParentAuthority(() =>
      transitions.push(getManagedParentAuthorityState().status),
    );
    await bootUnified(server, { descriptorRetryMs: 10 });
    await vi.waitFor(() => expect(getManagedParentAuthorityState().status).toBe("failed"), {
      timeout: 10_000,
    });

    // A double-click: the second retry joins the single in-flight run, and the
    // failure surface reports the retry instead of opening a competing loop.
    retryManagedParentDescriptor();
    retryManagedParentDescriptor();
    await vi.waitFor(() => expect(descriptorCalls).toBe(5), { timeout: 5_000 });
    expect(getManagedParentAuthorityState()).toMatchObject({ status: "failed", retrying: true });
    // Give a competing loop time to reach the wire; single-flight means none.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(descriptorCalls).toBe(5);

    releaseHeld!();
    const authority = await waitForManagedAuthority();
    expect(authority.hostDesktopId).toBe("desktop-loopback-fixture");
    // The successful run stays published: no stale terminal failure follows.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(getManagedParentAuthorityState().status).toBe("ready");
    expect(transitions.lastIndexOf("ready")).toBeGreaterThan(transitions.lastIndexOf("failed"));
    expect(isManagedLoopbackRequestRoutingActive()).toBe(true);
  }, 30_000);

  it("discards a stale descriptor from a retired activation on the same port", async () => {
    const first = await startFixtureServer({ desktopId: "managed-host-a" });
    const port = Number(new URL(first.getInfo()!.localHttpBaseUrl).port);

    const realFetch = globalThis.fetch.bind(globalThis);
    let descriptorCalls = 0;
    let releaseStale: (() => void) | null = null;
    const staleGate = new Promise<void>((resolve) => {
      releaseStale = resolve;
    });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const response = await realFetch(input as RequestInfo, init as RequestInit);
      if (urlOf(input).includes("/.well-known/poracode/environment")) {
        descriptorCalls += 1;
        // Hold the ACTIVATION's descriptor response (call 1 is the preflight
        // that shapes the upgrade) until after the replacement server
        // published its own authority on the same port.
        if (descriptorCalls === 2) await staleGate;
      }
      return response;
    });

    await bootUnified(first);
    expect(isManagedLoopbackRequestRoutingActive()).toBe(true);
    expect(getManagedParentAuthorityState().status).toBe("idle");

    // Retire activation A and its server, then run replacement B on the SAME
    // port with a different host identity. The live intake rediscovers through
    // the re-pointed bootstrap after its recovery budget exhausts.
    await first.dispose();
    const replacement = await startFixtureServer({ desktopId: "managed-host-b", port });
    repointBootstrap(replacement);
    const authority = await waitForManagedAuthority();
    expect(authority.hostDesktopId).toBe("managed-host-b");

    // The delayed response from the retired activation resolves now: it must
    // not reinstall the retired endpoint/identity.
    releaseStale!();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const afterRelease = await waitForManagedAuthority();
    expect(afterRelease.hostDesktopId).toBe("managed-host-b");
    expect(isManagedLoopbackRequestRoutingActive()).toBe(true);
  }, 30_000);
});

describe("managed root notice-authority teardown on leg replacement (B1)", () => {
  it("forgets the retired activation's notice capability and makes the replacement leg re-prove it", async () => {
    __resetRuntimeHistoryNoticeCapabilityForTest();
    const server = await startFixtureServer();
    const realFetch = globalThis.fetch.bind(globalThis);
    let descriptorCalls = 0;
    let releaseHeld: (() => void) | null = null;
    const heldGate = new Promise<void>((resolve) => {
      releaseHeld = resolve;
    });
    // Descriptor reads through the loopback HTTP leg: call 1 is the boot
    // preflight, call 2 the first activation's resolution. After the socket
    // sever and the local retry, call 3 is the re-activation preflight and
    // call 4 the replacement activation's resolution — held until the test has
    // observed the handover state.
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (urlOfDescriptor(input).includes("/.well-known/poracode/environment")) {
        descriptorCalls += 1;
        if (descriptorCalls === 4) await heldGate;
      }
      return realFetch(input as RequestInfo, init as RequestInit);
    });

    await bootUnified(server, { descriptorRetryMs: 10 });
    const first = readManagedLoopbackActivation();
    expect(first).not.toBeNull();
    const retiredKey = first!.authority;
    await waitForManagedAuthority();
    // The first leg's own descriptor proved the capability under ITS authority.
    expect(hostSupportsRuntimeHistoryNoticesForConnection(retiredKey)).toBe(true);

    // Replace the leg: sever the socket; the intake retries locally and the
    // retry publishes a NEW activation (fresh per-activation authority).
    const seqBefore = first!.seq;
    liveSockets.at(-1)!.close();
    await vi.waitFor(() => {
      expect(readManagedLoopbackActivation()?.seq).toBeGreaterThan(seqBefore);
    });
    const nextKey = readManagedLoopbackActivation()!.authority;
    expect(nextKey).not.toBe(retiredKey);

    // While the replacement's own descriptor read is still in flight, the
    // retired capability must be FORGOTTEN (it never survives the leg it was
    // minted for) and the successor must have inherited nothing.
    await vi.waitFor(() => expect(descriptorCalls).toBe(4), { timeout: 5_000 });
    expect(hostSupportsRuntimeHistoryNoticesForConnection(retiredKey)).toBe(false);
    expect(hostSupportsRuntimeHistoryNoticesForConnection(nextKey)).toBe(false);

    // The successor re-proves the capability from its OWN descriptor.
    releaseHeld!();
    await vi.waitFor(() =>
      expect(hostSupportsRuntimeHistoryNoticesForConnection(nextKey)).toBe(true),
    );
    expect(getManagedParentAuthorityState().status).toBe("ready");
  }, 30_000);

  function urlOfDescriptor(input: RequestInfo | URL): string {
    if (typeof input === "string") return input;
    return input instanceof URL ? input.toString() : input.url;
  }
});
// Note: The previous `managed desktop environments through its own server (C1 managed parent)` suite
// tested deleted `@/host/environments/*` (`composeHostEnvironments`, `EnvironmentTrustAuthority`,
// `environmentRemoteAccessOptions`) which cannot exist without `src/host/` internals; those route/proxy/auth
// behaviors are covered in Rust by `native/hostd/src/{managed_routes,managed_auth,http_v3/mod}.rs`.

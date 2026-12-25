import { entityHost } from "@/renderer/state/entityHost";
import { readHostThreadExistence } from "@/renderer/state/hostThreadLaunch";
import "fake-indexeddb/auto";
// oxlint-disable-next-line no-restricted-imports
import { randomUUID } from "node:crypto";
// oxlint-disable-next-line no-restricted-imports
import { readFileSync } from "node:fs";
// oxlint-disable-next-line no-restricted-imports
import { mkdtemp, rm } from "node:fs/promises";
// oxlint-disable-next-line no-restricted-imports
import net from "node:net";
// oxlint-disable-next-line no-restricted-imports
import { tmpdir } from "node:os";
// oxlint-disable-next-line no-restricted-imports
import { join } from "node:path";
// oxlint-disable-next-line no-restricted-imports
import { setImmediate } from "node:timers/promises";
import { WebSocket as NodeWebSocket } from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ElectronHostBridge } from "@/shared/clientRuntime";
import { PORACODE_CLIENT_RUNTIME_VERSION } from "@/shared/clientRuntime";
import { HOME_PROJECT_ID } from "@/shared/homeScope";
import { HOST_CONTROL_PROTOCOL_VERSION } from "@/shared/hostControlProtocol";
import { createHostControlRequestProof } from "@/shared/hostOwnership/hostControlAuth";
import type { SupervisorEvent } from "@/shared/ipc";
import { IPC_PROCEDURE_MAP_VERSION, parseIpcProcedureArgs } from "@/shared/ipc";
import { FramedIpcTransport } from "@/shared/ipc/transport/framedIpcTransport";
import { RemoteDesktopClient } from "@/shared/remote/client";
import type SqliteDatabase from "@/shared/sqliteCompat";
import {
  createMigratedTestDb,
  startTestHostd,
  type StartedTestHostd,
} from "../../../../tests/fixtures/hostdTestFixture";
import { useAppStore } from "@/renderer/state/appStore";
import {
  installElectronClientRuntime,
  isDesktopLoopbackIntakeActive,
  resetClientRuntimeForTest,
  resetDesktopLoopbackIntakeForTest,
  startDesktopLoopbackEventIntake,
  __setDesktopLoopbackIntakeTestSeamsForTest,
} from "@/renderer/clientRuntime";
import {
  attachManagedLoopbackPreload,
  readManagedLoopbackActivation,
  subscribeManagedLoopbackActivation,
} from "@/renderer/hostTransport/loopbackHttpWsTransport";
import { PreloadIpcTransport } from "@/renderer/hostTransport/preloadIpcTransport";
import {
  installManagedRootCatalogRuntime,
  MANAGED_ROOT_CATALOG_KEY,
  __resetManagedRootCatalogRuntimeForTest,
} from "./rootCatalogAdapter";
import { noteBoundedCatalogMembershipEvent } from "@/renderer/state/remoteServers/catalog/boundedCatalogController";
import { getManagedRootCatalogStatus } from "./rootCatalogStore";

vi.mock("@heroui/react", () => import("./catalogToast.testFixtures"));

/**
 * B4 root catalog adapter against the REAL HTTP + SQLite authority.
 *
 * - real `RemoteAccessServer` (real bounded-read routes) on loopback;
 * - real `better-sqlite3` database, with 10,000 threads / 2,000 projects
 *   for the convergence case;
 * - real managed loopback `RemoteDesktopClient` activation through the real
 *   `DesktopLoopbackIntake`;
 * - page 1 paints while the continuation is HELD, then the walk converges,
 *   an exact pin installs before membership, and a host-confirmed deletion
 *   removes the row with zero renderer catalog writes.
 */

const THREAD_COUNT = 10_000;
const PROJECT_COUNT = 2_000;

interface TestHostdServer {
  readonly hostd: StartedTestHostd;
  getInfo(): {
    localHttpBaseUrl: string;
    httpBaseUrl: string;
    wsBaseUrl: string;
    pairingUrl: string;
  };
  issuePairingUrl(label?: string): Promise<string>;
  dispose(): Promise<void>;
}

const servers: TestHostdServer[] = [];
const dataRoots: string[] = [];
const preloadCalls: string[] = [];
let activeDataRoot = "";
let databasePath: string | null = null;
let activeSqlite: SqliteDatabase | undefined;
let restoreBoundedReadHolds: (() => void) | null = null;

function getSqlite(): SqliteDatabase {
  if (!activeSqlite) throw new Error("Fixture SQLite database is not initialized.");
  return activeSqlite;
}

function threadId(index: number): string {
  return `t-${index.toString(16).padStart(8, "0")}`;
}

function projectId(index: number): string {
  return `p-${index.toString(16).padStart(6, "0")}`;
}

function seed(threadCount: number, projectCount: number): void {
  const sqlite = getSqlite();
  sqlite.pragma("foreign_keys = OFF");
  const insertProject = sqlite.prepare(
    "INSERT INTO projects (id, name, location_kind, location_path, sort_order, created_at) VALUES (?, ?, 'posix', ?, ?, '2026-01-01T00:00:00.000Z')",
  );
  const insertThread = sqlite.prepare(
    `INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, sort_order, created_at, updated_at)
     VALUES (?, ?, ?, 'claude', '{"model":"sonnet"}', 'idle', 'none', ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
  );
  sqlite.transaction(() => {
    for (let index = 0; index < projectCount; index += 1) {
      insertProject.run(projectId(index), `Project ${index}`, `/tmp/root-${index}`, index);
    }
    for (let index = 0; index < threadCount; index += 1) {
      insertThread.run(threadId(index), projectId(index % projectCount), `Thread ${index}`, index);
    }
  })();
}

async function startFixtureServer(): Promise<TestHostdServer> {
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
      const msg = raw as { id?: string; type?: string };
      if (!msg.id || !msg.type) return;
      let data: unknown = { ok: true };
      if (msg.type === "readTerminalScrollback") data = "";
      else if (msg.type === "readTerminalSize") data = { cols: 80, rows: 24 };
      else if (msg.type === "readThreadBackgroundTasks") data = [];
      else if (msg.type === "getThreadFollowUpQueue") data = null;
      else if (msg.type === "getAgentStatuses") data = { windows: [], wsl: [], fromCache: false };
      transport.send({ replyTo: msg.id, ok: true, data });
    });
  });
  await new Promise<void>((resolve) => tcpServer.listen(0, "127.0.0.1", resolve));
  const bridgePort = (tcpServer.address() as net.AddressInfo).port;

  const hostd = await startTestHostd({
    dataRoot: activeDataRoot,
    dbPath: databasePath!,
    mintPairingToken: true,
    hostControl: true,
    extraArgs: [
      "--supervisor-framed-addr",
      `127.0.0.1:${bridgePort}`,
      "--supervisor-framed-token",
      bridgeToken,
    ],
  });
  await bridgeReady;

  const pairingUrl = `${hostd.localHttpBaseUrl}/#token=${encodeURIComponent(hostd.pairingToken!)}`;
  const server: TestHostdServer = {
    hostd,
    getInfo: () => ({
      localHttpBaseUrl: hostd.localHttpBaseUrl,
      httpBaseUrl: hostd.httpBaseUrl,
      wsBaseUrl: hostd.wsBaseUrl,
      pairingUrl,
    }),
    async issuePairingUrl() {
      const disc = JSON.parse(readFileSync(join(activeDataRoot, "host-control.json"), "utf8")) as {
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
      if (!token) throw new Error(`Missing pairing token in ${json.result.pairingUrl}`);
      return `${hostd.localHttpBaseUrl}/#token=${encodeURIComponent(token)}`;
    },
    async dispose() {
      supervisorTransport?.close();
      await new Promise<void>((resolve) => tcpServer.close(() => resolve()));
      await hostd.dispose();
    },
  };
  servers.push(server);
  return server;
}

function bootstrapPayloadFor(server: TestHostdServer): {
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

function wsSocketFactory(url: string) {
  const socket = new NodeWebSocket(url);
  socket.on("error", () => {
    // The intake models transport errors as close.
  });
  let onopen: (() => void) | null = null;
  let onmessage: ((event: { readonly data: unknown }) => void) | null = null;
  let onclose: (() => void) | null = null;
  socket.on("open", () => onopen?.());
  socket.on("message", (data) => onmessage?.({ data: data.toString() }));
  socket.on("close", () => onclose?.());
  return {
    close: () => socket.close(),
    send: (data: string) => socket.send(data),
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

function electronHost(
  getBootstrap: () =>
    | ReturnType<typeof bootstrapPayloadFor>
    | Promise<ReturnType<typeof bootstrapPayloadFor>>
    | null,
): ElectronHostBridge {
  // Per-host app_state: the persist middleware's only local writes here are
  // preference keys, so a Map reproduces dbGetState/dbSetState faithfully
  // (upsert semantics, "" stored verbatim, absent key → null).
  const appState = new Map<string, string>();
  return {
    clientRuntimeVersion: PORACODE_CLIENT_RUNTIME_VERSION,
    arch: "x64",
    platform: "darwin",
    onSupervisorEvent: (_listener: (event: SupervisorEvent, sequence?: number) => void) => () => {},
    onBackendSupervisorReset: () => () => {},
    ipcProcedureMapVersion: IPC_PROCEDURE_MAP_VERSION,
    invokeProcedure: (async (invocation: { name: string; args: unknown[] }) => {
      const { name, args } = invocation;
      preloadCalls.push(name);
      if (name === "getManagedLoopbackBootstrap") return getBootstrap();
      if (name === "setRendererEventInterests") return null;
      if (name === "dbGetState") {
        return appState.get(parseIpcProcedureArgs(name, args)) ?? null;
      }
      if (name === "dbSetState") {
        const { key, value } = parseIpcProcedureArgs(name, args);
        appState.set(key, value);
        return;
      }
      throw new Error(`unexpected IPC procedure ${name}`);
    }) as ElectronHostBridge["invokeProcedure"],
  } as unknown as ElectronHostBridge;
}

async function waitForCatalogReady(): Promise<void> {
  try {
    await vi.waitFor(() => expect(getManagedRootCatalogStatus().status).toBe("ready"), {
      timeout: 15_000,
    });
  } catch (error) {
    console.error("catalog status:", JSON.stringify(getManagedRootCatalogStatus()));
    throw error;
  }
}

function rootThreads() {
  return useAppStore.getState().threads.filter((thread) => thread.remoteServerId === undefined);
}

/** The host creates Home at startup; these tests are about the seeded projects. */
function rootProjects() {
  return useAppStore
    .getState()
    .projects.filter(
      (project) => project.remoteServerId === undefined && project.id !== HOME_PROJECT_ID,
    );
}

beforeEach(async () => {
  resetClientRuntimeForTest();
  Reflect.deleteProperty(window, "poracode");
  Reflect.deleteProperty(window, "poracodeHost");
  preloadCalls.splice(0);
  useAppStore.setState({ threads: [], projects: [] });
  const dir = await mkdtemp(join(tmpdir(), "poracode-root-catalog-"));
  dataRoots.push(dir);
  activeDataRoot = dir;
  databasePath = join(dir, "poracode.sqlite");
  activeSqlite?.close();
  activeSqlite = createMigratedTestDb(databasePath);
});

afterEach(async () => {
  restoreBoundedReadHolds?.();
  restoreBoundedReadHolds = null;
  __resetManagedRootCatalogRuntimeForTest();
  resetDesktopLoopbackIntakeForTest();
  resetClientRuntimeForTest();
  Reflect.deleteProperty(window, "poracode");
  Reflect.deleteProperty(window, "poracodeHost");
  await Promise.all(servers.splice(0).map((server) => server.dispose()));
  activeSqlite?.close();
  activeSqlite = undefined;
  activeDataRoot = "";
  await Promise.all(dataRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  databasePath = null;
  useAppStore.setState({ threads: [], projects: [] });
  vi.restoreAllMocks();
  await new Promise((resolve) => setTimeout(resolve, 0));
});

describe("managed root catalog over real HTTP + SQLite", () => {
  it("paints page 1 before the held continuation, converges, pins, and gates deletion", async () => {
    seed(THREAD_COUNT, PROJECT_COUNT);
    const server = await startFixtureServer();
    const bootstrap = bootstrapPayloadFor(server);
    const host = electronHost(() => bootstrap);
    window.poracodeHost = host;
    installElectronClientRuntime(host);
    __setDesktopLoopbackIntakeTestSeamsForTest({
      socketFactory: wsSocketFactory,
      retryDelayMs: 50,
      discoveryRetryMs: 80,
      descriptorRetryMs: 5_000,
    });
    // Hold EVERY continuation call at the prototype level, armed BEFORE the
    // intake starts, so no page beyond page 1 can paint even if the intake
    // activates faster than this test resumes. Page 1 itself is the bounded
    // shell snapshot and is never held.
    const prototype = RemoteDesktopClient.prototype as unknown as {
      boundedThreadListPage: (options?: unknown) => Promise<unknown>;
      boundedProjectListPage: (options?: unknown) => Promise<unknown>;
    };
    const originalListPage = prototype.boundedThreadListPage;
    const originalProjectPage = prototype.boundedProjectListPage;
    const held: Array<() => void> = [];
    let holdArmed = true;
    const hold = <Result>(run: () => Promise<Result>): Promise<Result> => {
      if (!holdArmed) return run();
      return new Promise<Result>((resolve, reject) => {
        held.push(() => {
          run().then(resolve, reject);
        });
      });
    };
    prototype.boundedThreadListPage = function (options?: unknown) {
      return hold(() => originalListPage.call(this, options)) as Promise<never>;
    };
    prototype.boundedProjectListPage = function (options?: unknown) {
      return hold(() => originalProjectPage.call(this, options)) as Promise<never>;
    };
    const releaseContinuations = () => {
      holdArmed = false;
      const pending = held.splice(0);
      for (const run of pending) run();
    };
    restoreBoundedReadHolds = () => {
      prototype.boundedThreadListPage = originalListPage;
      prototype.boundedProjectListPage = originalProjectPage;
      releaseContinuations();
    };

    installManagedRootCatalogRuntime();
    void startDesktopLoopbackEventIntake();
    await vi.waitFor(() => expect(isDesktopLoopbackIntakeActive()).toBe(true), { timeout: 10_000 });
    await waitForCatalogReady();

    const activation = readManagedLoopbackActivation();
    expect(activation).not.toBeNull();
    const client = activation!.client;

    // Page 1 painted with a bounded page while every continuation is held.
    await vi.waitFor(() => expect(rootThreads().length).toBeGreaterThan(0));
    expect(rootThreads().length).toBe(100);
    expect(new Set(rootThreads().map((thread) => thread.id)).size).toBe(100);
    expect(rootThreads()[0]!.id).toBe("t-00000000");
    // Wait for the first continuation to actually park on the hold, then
    // prove no later page painted while it is parked.
    await vi.waitFor(() => expect(held.length).toBeGreaterThan(0));
    expect(rootThreads().length).toBe(100);
    expect(rootProjects().length).toBeLessThanOrEqual(50);
    releaseContinuations();

    await vi.waitFor(() => expect(rootThreads().length).toBe(THREAD_COUNT), { timeout: 60_000 });
    await vi.waitFor(() => expect(rootProjects().length).toBe(PROJECT_COUNT), { timeout: 60_000 });
    // Root ids are preserved (no remote projection) and every row carries the
    // host's status.
    expect(
      rootThreads().every((thread) => thread.id.startsWith("t-") && thread.remoteId === undefined),
    ).toBe(true);
    expect(rootProjects().every((project) => project.id.startsWith("p-"))).toBe(true);

    // Exact pin install: a host row created after the walk still resolves
    // through the existing bounded history route and installs immediately.
    const pinnedId = "t-deadbeef";
    getSqlite()
      .prepare(
        `INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, sort_order, created_at, updated_at)
         VALUES (?, ?, 'Pinned', 'claude', '{"model":"sonnet"}', 'idle', 'none', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      )
      .run(pinnedId, projectId(0));
    expect(await readHostThreadExistence(entityHost({ id: pinnedId })!, pinnedId)).toBe("present");
    expect(rootThreads().some((thread) => thread.id === pinnedId)).toBe(true);

    // The catalog only requests membership for rows omitted by a completed
    // inventory pass. Remove the host row behind the renderer (no deleted-thread
    // event), then ask the controller to reconcile membership: hold the real
    // HTTP answer for the deleted row so we can observe the renderer before it
    // learns what the host confirmed.
    const doomedId = threadId(THREAD_COUNT - 1);
    expect(rootThreads().some((thread) => thread.id === doomedId)).toBe(true);
    getSqlite().prepare("DELETE FROM threads WHERE id = ?").run(doomedId);
    // Replaying unrelated pages cannot confirm a locally edited config on an omitted row.
    const confirmed = { model: "last-confirmed" };
    useAppStore.setState((state) => ({
      lastRuntimeConfigByThreadId: { ...state.lastRuntimeConfigByThreadId, [doomedId]: confirmed },
    }));
    noteBoundedCatalogMembershipEvent(MANAGED_ROOT_CATALOG_KEY, "remote-threads-changed");
    const readMembership = client.boundedCatalogMembership.bind(client);
    const releaseMembership = Promise.withResolvers<void>();
    let doomedMembership: Awaited<ReturnType<typeof readMembership>> | undefined;
    const membership = vi
      .spyOn(client, "boundedCatalogMembership")
      .mockImplementation(async (request, options) => {
        const answer = await readMembership(request, options);
        if (request.threadIds?.includes(doomedId)) {
          doomedMembership = answer;
          await releaseMembership.promise;
        }
        return answer;
      });
    try {
      await vi.waitFor(() => expect(doomedMembership).toBeDefined(), { timeout: 30_000 });
      expect(doomedMembership?.existingThreadIds).not.toContain(doomedId);
      expect(useAppStore.getState().lastRuntimeConfigByThreadId[doomedId]).toBe(confirmed);
      expect(
        rootThreads().some((thread) => thread.id === doomedId),
        "the omitted row remains visible while its membership answer is held",
      ).toBe(true);
      releaseMembership.resolve();
      await vi.waitFor(
        () => expect(rootThreads().some((thread) => thread.id === doomedId)).toBe(false),
        { timeout: 30_000 },
      );
    } finally {
      releaseMembership.resolve();
      membership.mockRestore();
    }
    // 10k walk + the exact pin - the confirmed deletion.
    expect(rootThreads().length).toBe(THREAD_COUNT);

    // No renderer catalog write path was exercised: the raw preload data
    // plane saw preferences and bootstrap only.
    expect(preloadCalls).not.toContain("dbSyncAll");
    expect(preloadCalls).not.toContain("dbSyncChanges");
    expect(preloadCalls).not.toContain("dbGetThreadsPage");
    expect(preloadCalls).not.toContain("dbGetProjects");
  }, 120_000);

  async function observeRestart(retiredReadKind: "manual" | "inventory" | "compact") {
    const pageSize = 100;
    seed(pageSize + 1, 1);
    const server = await startFixtureServer();
    const info = server.getInfo();
    if (!info) throw new Error("fixture server not started");
    let bootstrapAsks = 0;
    const host = electronHost(async () => {
      bootstrapAsks += 1;
      // Main mints a fresh single-use credential per ask, so the restart after
      // a teardown does not replay the spent startup credential.
      return bootstrapAsks === 1
        ? bootstrapPayloadFor(server)
        : { endpoint: info.localHttpBaseUrl, pairingUrl: await server.issuePairingUrl("restart") };
    });
    window.poracodeHost = host;
    installElectronClientRuntime(host);
    __setDesktopLoopbackIntakeTestSeamsForTest({
      socketFactory: wsSocketFactory,
      retryDelayMs: 50,
      discoveryRetryMs: 80,
      descriptorRetryMs: 5_000,
    });
    installManagedRootCatalogRuntime();
    const activations: Array<number | null> = [];
    const unsubscribeActivation = subscribeManagedLoopbackActivation((next) => {
      activations.push(next?.seq ?? null);
    });
    const readPage = RemoteDesktopClient.prototype.boundedThreadListPage;
    type Page = Awaited<ReturnType<typeof readPage>>;
    const retired: { response?: Page; completion?: Promise<Page> } = {};
    const releaseRetiredPage = Promise.withResolvers<void>();
    const releaseOtherReads = Promise.withResolvers<void>();
    const parkedReads: Promise<Page>[] = [];
    const continuation = vi.spyOn(RemoteDesktopClient.prototype, "boundedThreadListPage");
    continuation.mockImplementation(function (this: RemoteDesktopClient, options) {
      const manual = options?.mode === "page" && options.cursor != null;
      const inventory = options?.mode === "inventory";
      if (!manual && !inventory) return readPage.call(this, options);
      if (!retired.completion && (retiredReadKind === "manual" ? manual : inventory)) {
        // Keep the full-row response a pre-extension host would have sent.
        const request =
          retiredReadKind === "inventory" ? { ...options, inventoryIds: false } : options;
        retired.completion = readPage.call(this, request).then(async (response) => {
          retired.response = response;
          await releaseRetiredPage.promise;
          return response;
        });
        return retired.completion;
      }
      // Park other reads to expose the selected response.
      const request = releaseOtherReads.promise.then(() => readPage.call(this, options));
      parkedReads.push(request);
      return request;
    });

    const oldPageOne = Array.from({ length: pageSize }, (_, index) => ({
      id: threadId(index),
      title: `Thread ${index}`,
    }));
    const successorTitle = "Successor first thread";
    const successorPageOne = oldPageOne.map((row, index) =>
      index === 0 ? { ...row, title: successorTitle } : row,
    );
    const visiblePage = () => rootThreads().map(({ id, title }) => ({ id, title }));
    const retiredThread = { id: threadId(pageSize), title: `Thread ${pageSize}` };

    try {
      void startDesktopLoopbackEventIntake();
      await vi.waitFor(() => expect(isDesktopLoopbackIntakeActive()).toBe(true), {
        timeout: 10_000,
      });
      await waitForCatalogReady();
      expect(activations.length).toBeGreaterThan(0);
      const firstSeq = readManagedLoopbackActivation()?.seq;
      await vi.waitFor(() => expect(retired.response).toBeDefined(), { timeout: 10_000 });
      const retiredPage = retired.response;
      if (retiredPage?.negotiation !== "bounded") throw new Error("Expected a bounded page");
      const returnedRows = retiredPage.page.threads.map(({ id, title }) => ({ id, title }));
      const retiredRows =
        retiredReadKind === "manual"
          ? returnedRows
          : returnedRows.filter((row) => row.id === retiredThread.id);
      expect(retiredRows).toEqual(retiredReadKind === "compact" ? [] : [retiredThread]);
      expect(retiredPage.page.inventoryIds).toEqual(
        retiredReadKind === "compact"
          ? [...oldPageOne, retiredThread].map((row) => row.id)
          : undefined,
      );
      expect(retiredPage.page.nextCursor).toBeNull();
      expect(visiblePage()).toEqual(oldPageOne);

      resetDesktopLoopbackIntakeForTest();
      await vi.waitFor(() => expect(readManagedLoopbackActivation()).toBeNull());
      expect(getManagedRootCatalogStatus().status).toBe("starting");
      expect(visiblePage()).toEqual(oldPageOne);

      // The restarted authority has exactly one page and excludes the retired
      // row. Its first row proves a fresh page was painted.
      const sqlite = getSqlite();
      sqlite.prepare("DELETE FROM threads WHERE id = ?").run(retiredThread.id);
      sqlite.prepare("UPDATE threads SET title = ? WHERE id = ?").run(successorTitle, threadId(0));
      attachManagedLoopbackPreload(new PreloadIpcTransport(host, {} as never));
      void startDesktopLoopbackEventIntake();
      await vi.waitFor(
        () => {
          const next = readManagedLoopbackActivation();
          expect(next).not.toBeNull();
          expect(next?.seq).not.toBe(firstSeq);
        },
        { timeout: 10_000 },
      );
      await waitForCatalogReady();
      expect(bootstrapAsks).toBeGreaterThanOrEqual(2);
      expect(readManagedLoopbackActivation()).not.toBeNull();
      expect(visiblePage()).toEqual(successorPageOne);

      let retiredThreadPainted = false;
      const unsubscribeRows = useAppStore.subscribe(({ threads }) => {
        retiredThreadPainted ||= threads.some((thread) => thread.id === retiredThread.id);
      });
      try {
        releaseRetiredPage.resolve();
        await retired.completion;
        // The paint handler consumes the delivered page through promise
        // continuations. Drain those continuations before checking the store.
        await setImmediate();
        return { retiredThreadPainted, page: visiblePage(), successorPageOne, retiredThread };
      } finally {
        unsubscribeRows();
      }
    } finally {
      releaseRetiredPage.resolve();
      continuation.mockRestore();
      releaseOtherReads.resolve();
      await Promise.allSettled([retired.completion, ...parkedReads]);
      unsubscribeActivation();
    }
  }

  it("restarts from page 1 and discards a retired manual continuation", async () => {
    const result = await observeRestart("manual");
    expect(result.retiredThreadPainted).toBe(false);
    expect(result.page).toEqual(result.successorPageOne);
  }, 60_000);

  it.each(["inventory", "compact"] as const)(
    "ignores a retired %s response after activation restarts",
    async (kind) => {
      const result = await observeRestart(kind);
      expect(result.retiredThreadPainted).toBe(false);
      expect(result.page).toEqual(result.successorPageOne);
    },
    60_000,
  );
});

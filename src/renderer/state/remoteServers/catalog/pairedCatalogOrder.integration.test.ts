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
import "fake-indexeddb/auto";
import { WebSocket as NodeWebSocket } from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HOME_PROJECT_ID } from "@/shared/homeScope";
import { HOST_CONTROL_PROTOCOL_VERSION } from "@/shared/hostControlProtocol";
import { createHostControlRequestProof } from "@/shared/hostOwnership/hostControlAuth";
import { FramedIpcTransport } from "@/shared/ipc/transport/framedIpcTransport";
import { RemoteDesktopClient } from "@/shared/remote/client";
import type SqliteDatabase from "@/shared/sqliteCompat";
import { exchangePairingCredential } from "@/renderer/state/remoteServers/desktopLoopbackAuth";
import { useAppStore } from "@/renderer/state/appStore";
import {
  __resetRemoteServersStoreForTest,
  useRemoteServersStore,
} from "@/renderer/state/remoteServersStore";
import { remoteProjectId, remoteThreadId } from "@/renderer/state/remoteProjection";
import { buildSidebarProjectRows } from "@/renderer/views/MainView/parts/Sidebar/parts/sidebarProjectRows";
import type { RemoteSocketLike } from "@/renderer/state/remoteServers/types";
import {
  dispatchHostProjectReorder,
  dispatchHostThreadReorder,
} from "@/renderer/state/hostCatalogReorder";
import {
  createMigratedTestDb,
  startTestHostd,
  type StartedTestHostd,
} from "../../../../../tests/fixtures/hostdTestFixture";

/**
 * Paired bounded-catalog manual-order convergence over the REAL fixture stack
 * (adapted copy of the frozen read-only qualification probe
 * `tmp/v2-production/paired-catalog-order-proof/pairedCatalogOrder.probe.test.ts`;
 * the frozen probe is evidence and is never edited).
 *
 * The probe recorded the bug: a paired connection declared no manual-order
 * convergence, so an external reorder (same id set) left the client order stale
 * and a host-prepended row was appended at the end, for threads and projects.
 * This permanent regression pins the corrected behavior on the same real
 * `RemoteAccessServer` + `better-sqlite3` + `RemoteDesktopClient` +
 * `useRemoteServersStore` composition:
 *
 * - an external reorder of the same id set converges BOTH kinds without a
 *   reconnect (event → bounded paint pass → authoritative order applied to the
 *   runtime rows and the projected app-store slots);
 * - a host-prepended row converges to its host position;
 * - the existing drag interaction's dispatch reaches the host as a real
 *   `reorder` command (host `sort_order` changes), not a local-only move;
 * - a rejected reorder settles the local intent fence and recovers the
 *   authoritative order through the bounded paint refresh.
 */

interface TestHostdServer {
  readonly hostd: StartedTestHostd;
  getInfo(): { localHttpBaseUrl: string; httpBaseUrl: string; wsBaseUrl: string };
  issuePairingUrl(): Promise<string>;
  publishSupervisorEvent(event: Record<string, unknown>): void;
  dispose(): Promise<void>;
}

const servers: TestHostdServer[] = [];
const dataRoots: string[] = [];
const liveSockets: Array<{ url: string; raw: NodeWebSocket }> = [];
let activeSqlite: SqliteDatabase | undefined;
let activeDataRoot = "";
let activeDbPath = "";

function getSqlite(): SqliteDatabase {
  if (!activeSqlite) throw new Error("Test SQLite database is not initialized");
  return activeSqlite;
}

const toastDanger = vi.hoisted(() => vi.fn<(message: string) => void>());
vi.mock("@heroui/react", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, toast: { ...(actual.toast as object), danger: toastDanger } };
});

function wsSocketFactory(url: string): RemoteSocketLike {
  const raw = new NodeWebSocket(url);
  liveSockets.push({ url, raw });
  raw.on("error", () => {});
  let onopen: (() => void) | null = null;
  let onmessage: ((event: { readonly data: unknown }) => void) | null = null;
  let onclose: ((event?: { readonly code?: number; readonly reason?: string }) => void) | null =
    null;
  raw.on("open", () => onopen?.());
  raw.on("message", (data) => onmessage?.({ data: data.toString() }));
  raw.on("close", () => onclose?.());
  return {
    close: () => raw.close(),
    send: (data: string) => raw.send(data),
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
    set onclose(
      handler: ((event?: { readonly code?: number; readonly reason?: string }) => void) | null,
    ) {
      onclose = handler;
    },
  };
}

function seed(): void {
  const sqlite = getSqlite();
  const insertProject = sqlite.prepare(
    "INSERT INTO projects (id, name, location_kind, location_path, sort_order, created_at) VALUES (?, ?, 'posix', ?, ?, '2026-01-01T00:00:00.000Z')",
  );
  const insertThread = sqlite.prepare(
    `INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, sort_order, created_at, updated_at)
     VALUES (?, ?, ?, 'claude', '{"model":"sonnet"}', 'idle', 'none', ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
  );
  sqlite.transaction(() => {
    ["p-a", "p-b", "p-c"].forEach((id, index) => {
      insertProject.run(id, id, `/tmp/${id}`, index);
    });
    ["t-a", "t-b", "t-c"].forEach((id, index) => {
      insertThread.run(id, "p-a", id, index);
    });
  })();
}

function seedPrependProject(id: string): void {
  getSqlite()
    .prepare(
      "INSERT INTO projects (id, name, location_kind, location_path, sort_order, created_at) VALUES (?, ?, 'posix', ?, -1, '2026-01-01T00:00:00.000Z')",
    )
    .run(id, id, `/tmp/${id}`);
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
      const msg = raw as { id?: string; type?: string; payload?: Record<string, unknown> };
      if (!msg.id || !msg.type) return;
      const payload = msg.payload ?? {};
      let data: unknown = { ok: true };
      if (msg.type === "getAgentStatuses") data = { windows: [], wsl: [] };
      else if (msg.type === "dbGetLatestThreadGoalItem") data = null;
      else if (msg.type === "dbGetThreadContextUsage") data = null;
      else if (msg.type === "readTerminalScrollback") data = "";
      else if (msg.type === "readTerminalSize") data = { cols: 80, rows: 24 };
      else if (msg.type === "readThreadBackgroundTasks") data = [];
      else if (msg.type === "getThreadFollowUpQueue") data = null;
      else if (msg.type === "startThread") {
        const threadId = String(payload.threadId);
        const projectId = String(payload.projectId);
        const now = new Date().toISOString();
        getSqlite()
          .prepare(
            `INSERT OR IGNORE INTO threads (id, project_id, title, agent_kind, config, status, attention, sort_order, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, 'idle', 'none', -1, ?, ?)`,
          )
          .run(
            threadId,
            projectId,
            threadId,
            String(payload.agentKind ?? "claude"),
            JSON.stringify(payload.config ?? { model: "sonnet" }),
            now,
            now,
          );
        transport.send({ type: "remote-threads-changed", threadIds: [threadId] });
        data = { threadId };
      }
      transport.send({ replyTo: msg.id, ok: true, data });
    });
  });
  await new Promise<void>((resolve) => tcpServer.listen(0, "127.0.0.1", resolve));
  const bridgePort = (tcpServer.address() as net.AddressInfo).port;

  const hostd = await startTestHostd({
    dataRoot: activeDataRoot,
    dbPath: activeDbPath,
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

  const server: TestHostdServer = {
    hostd,
    getInfo: () => ({
      localHttpBaseUrl: hostd.localHttpBaseUrl,
      httpBaseUrl: hostd.httpBaseUrl,
      wsBaseUrl: hostd.wsBaseUrl,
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
      if (!token) throw new Error(`Missing token in pairingUrl: ${json.result.pairingUrl}`);
      return `${hostd.localHttpBaseUrl}/#token=${encodeURIComponent(token)}`;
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
  servers.push(server);
  return server;
}

async function externalClientFor(server: TestHostdServer): Promise<RemoteDesktopClient> {
  const info = server.getInfo();
  const pairingUrl = await server.issuePairingUrl();
  const parsed = new URL(pairingUrl);
  const pairingToken = new URLSearchParams(parsed.hash.replace(/^#(?:\/pair\?)?/, "")).get("token");
  if (!pairingToken) throw new Error("fixture server issued no pairing credential");
  const tokens = await exchangePairingCredential(
    { fetchImpl: fetch, base: info.localHttpBaseUrl, timeoutMs: 10_000 },
    pairingToken,
  );
  return new RemoteDesktopClient(info.localHttpBaseUrl, tokens.accessToken);
}

function hostManualThreadOrder(): string[] {
  return (
    getSqlite()
      .prepare("SELECT id FROM threads WHERE project_id = 'p-a' ORDER BY sort_order ASC, id ASC")
      .all() as Array<{ readonly id: string }>
  ).map((row) => row.id);
}

/** The host creates Home at startup; these tests are about the seeded projects. */
function hostManualProjectOrder(): string[] {
  return (
    getSqlite().prepare("SELECT id FROM projects ORDER BY sort_order ASC, id ASC").all() as Array<{
      readonly id: string;
    }>
  )
    .map((row) => row.id)
    .filter((id) => id !== HOME_PROJECT_ID);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("paired bounded catalog manual order over the real fixture", () => {
  beforeEach(async () => {
    localStorage.clear();
    liveSockets.splice(0);
    toastDanger.mockClear();
    __resetRemoteServersStoreForTest();
    await useRemoteServersStore.persist.rehydrate();
    await useAppStore.persist.rehydrate();
    useAppStore.setState({ threads: [], projects: [] });
    useRemoteServersStore.setState({
      servers: [],
      runtime: {},
      hostUpdates: {},
      hostUpdateRestarts: {},
      excludedProjectIds: {},
      projectWorkspaceIds: {},
      projectNameOverrides: {},
      lastKnownProjects: {},
      openThread: null,
    });
    useRemoteServersStore.getState().setSocketFactory(wsSocketFactory);
    useRemoteServersStore
      .getState()
      .setClientFactory((endpoint, accessToken) => new RemoteDesktopClient(endpoint, accessToken));
    const dir = await mkdtemp(join(tmpdir(), "poracode-paired-order-"));
    dataRoots.push(dir);
    activeDataRoot = dir;
    activeDbPath = join(dir, "poracode.sqlite");
    activeSqlite = createMigratedTestDb(activeDbPath);
    seed();
  });

  afterEach(async () => {
    __resetRemoteServersStoreForTest();
    for (const { raw } of liveSockets.splice(0)) {
      try {
        raw.close();
      } catch {
        // already closed
      }
    }
    await Promise.all(servers.splice(0).map((server) => server.dispose()));
    activeSqlite?.close();
    activeSqlite = undefined;
    await Promise.all(
      dataRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
    );
    useAppStore.setState({ threads: [], projects: [] });
    vi.restoreAllMocks();
    await delay(0);
  });

  it("converges App Controls reorders, prepended rows, and real drag dispatches", async () => {
    const server = await startFixtureServer();
    const info = server.getInfo();
    if (!info) throw new Error("fixture server not started");

    const record = await useRemoteServersStore.getState().pairServer({
      endpoint: info.localHttpBaseUrl,
      token: await server.issuePairingUrl(),
    });
    const key = record.connectionId ?? record.desktopId;
    const localThreadIds = (): string[] =>
      useAppStore
        .getState()
        .threads.filter((thread) => thread.remoteServerId === key)
        .map((thread) => thread.remoteId ?? thread.id);
    const localProjectIds = (): string[] =>
      useAppStore
        .getState()
        .projects.filter((project) => project.remoteServerId === key)
        .map((project) => project.remoteId ?? project.id)
        .filter((id) => id !== HOME_PROJECT_ID);

    await vi.waitFor(
      () => expect(useRemoteServersStore.getState().runtime[key]?.status).toBe("online"),
      { timeout: 20_000 },
    );
    await useRemoteServersStore.getState().refreshServer(key);
    await vi.waitFor(() => expect(localThreadIds()).toEqual(hostManualThreadOrder()), {
      timeout: 20_000,
    });
    await vi.waitFor(() => expect(localProjectIds()).toEqual(hostManualProjectOrder()), {
      timeout: 20_000,
    });

    const external = await externalClientFor(server);

    // ── App Controls reorder, same id set (threads) ─────────────────────────
    await external.sendThreadCommand(
      {
        kind: "reorder",
        threadId: "t-c",
        projectId: "p-a",
        threadIds: ["t-c"],
        targetThreadId: "t-a",
        placement: "before",
      },
      { commandId: "app-thread-order" },
    );
    expect(hostManualThreadOrder()).toEqual(["t-c", "t-a", "t-b"]);
    await vi.waitFor(() => expect(localThreadIds()).toEqual(hostManualThreadOrder()), {
      timeout: 20_000,
    });

    // ── App Controls reorder, same id set (projects) ─────────────────────────
    await external.projectCommand(
      {
        kind: "reorder",
        projectId: "p-c",
        targetProjectId: "p-a",
        placement: "before",
      },
      { commandId: "app-project-order" },
    );
    expect(hostManualProjectOrder()).toEqual(["p-c", "p-a", "p-b"]);
    await vi.waitFor(() => expect(localProjectIds()).toEqual(hostManualProjectOrder()), {
      timeout: 20_000,
    });

    // ── Host-prepended thread row ───────────────────────────────────────────
    await external.sendThreadCommand(
      {
        kind: "start",
        threadId: "t-new",
        projectId: "p-a",
        agentKind: "claude",
        config: { model: "sonnet" },
        prompt: "external prepend",
      },
      { commandId: crypto.randomUUID() },
    );
    await vi.waitFor(() => expect(hostManualThreadOrder()[0]).toBe("t-new"), { timeout: 20_000 });
    await vi.waitFor(() => expect(localThreadIds()).toEqual(hostManualThreadOrder()), {
      timeout: 30_000,
    });

    // ── Host-prepended project row ──────────────────────────────────────────
    seedPrependProject("p-new");
    await external.projectCommand(
      {
        kind: "reorder",
        projectId: "p-a",
        targetProjectId: "p-b",
        placement: "after",
      },
      { commandId: crypto.randomUUID() },
    );
    await vi.waitFor(() => expect(hostManualProjectOrder()[0]).toBe("p-new"), { timeout: 20_000 });
    await vi.waitFor(() => expect(localProjectIds()).toEqual(hostManualProjectOrder()), {
      timeout: 30_000,
    });

    // ── The existing drag dispatch reaches the host (threads) ───────────────
    const threadOrderBefore = hostManualThreadOrder();
    const threadSource = threadOrderBefore[threadOrderBefore.length - 1]!;
    const threadTarget = threadOrderBefore[0]!;
    const viewThreadId = remoteThreadId(key, threadSource);
    const viewTargetThreadId = remoteThreadId(key, threadTarget);
    expect(
      dispatchHostThreadReorder({
        threadId: viewThreadId,
        targetThreadId: viewTargetThreadId,
        placement: "before",
        paint: () =>
          useAppStore.getState().reorderThreads(viewThreadId, viewTargetThreadId, "before"),
      }),
    ).toBe(true);
    await vi.waitFor(
      () =>
        expect(hostManualThreadOrder()).toEqual([threadSource, ...threadOrderBefore.slice(0, -1)]),
      {
        timeout: 20_000,
      },
    );
    await vi.waitFor(() => expect(localThreadIds()).toEqual(hostManualThreadOrder()), {
      timeout: 20_000,
    });

    // ── The existing drag dispatch reaches the host (projects) ──────────────
    const projectOrderBefore = hostManualProjectOrder();
    const projectSource = projectOrderBefore[projectOrderBefore.length - 1]!;
    const projectTarget = projectOrderBefore[0]!;
    const viewProjectId = remoteProjectId(key, projectSource);
    const viewTargetProjectId = remoteProjectId(key, projectTarget);
    expect(
      dispatchHostProjectReorder({
        projectId: viewProjectId,
        targetProjectId: viewTargetProjectId,
        placement: "before",
        paint: () =>
          useAppStore.getState().reorderProjects(viewProjectId, viewTargetProjectId, "before"),
      }),
    ).toBe(true);
    await vi.waitFor(
      () =>
        expect(hostManualProjectOrder()).toEqual([
          projectSource,
          ...projectOrderBefore.slice(0, -1),
        ]),
      { timeout: 20_000 },
    );
    await vi.waitFor(() => expect(localProjectIds()).toEqual(hostManualProjectOrder()), {
      timeout: 20_000,
    });

    // ── A rejected reorder recovers through the bounded paint refresh ───────
    const doomedAnchor = "t-doomed";
    getSqlite()
      .prepare(
        `INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, sort_order, created_at, updated_at)
         VALUES (?, 'p-a', 'Doomed', 'claude', '{"model":"sonnet"}', 'idle', 'none', -1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      )
      .run(doomedAnchor);
    // The local client still sees the row (no event); the next bounded pass
    // does too, then the host row is deleted out-of-band, so the reorder's
    // anchor no longer exists host-side.
    await useRemoteServersStore.getState().refreshServer(key);
    await vi.waitFor(() => expect(localThreadIds()).toContain(doomedAnchor), { timeout: 20_000 });
    getSqlite().prepare("DELETE FROM threads WHERE id = ?").run(doomedAnchor);
    const authoritativeAfterDelete = hostManualThreadOrder();
    const doomedViewId = remoteThreadId(key, doomedAnchor);
    const moveSource = remoteThreadId(key, authoritativeAfterDelete[0]!);
    expect(
      dispatchHostThreadReorder({
        threadId: moveSource,
        targetThreadId: doomedViewId,
        placement: "after",
        paint: () => useAppStore.getState().reorderThreads(moveSource, doomedViewId, "after"),
      }),
    ).toBe(true);
    await vi.waitFor(() => expect(toastDanger).toHaveBeenCalled(), { timeout: 20_000 });
    // The bounded refresh restores the host order (the deleted row is not part
    // of the authoritative order and trails until membership removes it).
    await vi.waitFor(
      () =>
        expect(localThreadIds().filter((id) => id !== doomedAnchor)).toEqual(
          authoritativeAfterDelete,
        ),
      { timeout: 20_000 },
    );

    // No forced reconnect: one socket, still online.
    expect(useRemoteServersStore.getState().runtime[key]?.status).toBe("online");
    expect(liveSockets.length).toBe(1);
  }, 180_000);

  it("keeps last-updated sidebar order aligned after live thread-state on threads beyond manual page 1 without 1s revert", async () => {
    const sqlite = getSqlite();
    sqlite
      .prepare(
        "INSERT INTO projects (id, name, location_kind, location_path, sort_order, created_at) VALUES ('p-many', 'Many', 'posix', '/tmp/p-many', 0, '2026-01-01T00:00:00.000Z')",
      )
      .run();
    const insertThread = sqlite.prepare(
      `INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, sort_order, created_at, updated_at)
       VALUES (?, 'p-many', ?, 'claude', '{"model":"sonnet"}', 'idle', 'none', ?, '2026-01-01T00:00:00.000Z', ?)`,
    );
    sqlite.transaction(() => {
      for (let index = 0; index < 110; index += 1) {
        const second = String(index % 60).padStart(2, "0");
        const minute = String(Math.floor(index / 60)).padStart(2, "0");
        insertThread.run(
          `t-${String(index).padStart(3, "0")}`,
          `Thread ${index}`,
          index,
          `2026-01-01T00:${minute}:${second}.000Z`,
        );
      }
    })();

    const server = await startFixtureServer();
    const info = server.getInfo();
    const record = await useRemoteServersStore.getState().pairServer({
      endpoint: info.localHttpBaseUrl,
      token: await server.issuePairingUrl(),
    });
    const key = record.connectionId ?? record.desktopId;

    await vi.waitFor(
      () => expect(useRemoteServersStore.getState().runtime[key]?.status).toBe("online"),
      { timeout: 20_000 },
    );
    await useRemoteServersStore.getState().refreshServer(key);
    await vi.waitFor(
      () =>
        expect(
          useRemoteServersStore
            .getState()
            .runtime[key]?.threads.filter((thread) => thread.projectId === "p-many"),
        ).toHaveLength(110),
      { timeout: 20_000 },
    );

    const pManyId = remoteProjectId(key, "p-many");
    const updatedOrderIds = () =>
      buildSidebarProjectRows({
        projectId: pManyId,
        projectThreads: useAppStore
          .getState()
          .threads.filter((thread) => thread.projectId === pManyId),
        sortMode: "updated",
        collapsedWorktrees: {},
        visibleLimit: 20,
      }).flatMap((row) => (row.kind === "thread" ? [row.thread.remoteId ?? row.thread.id] : []));

    expect(updatedOrderIds()[0]).toBe("t-109");

    // An earlier manual-order thread (t-000 had the oldest updatedAt, while
    // t-105 sits past page 1 of manual order) becomes active on the host.
    server.publishSupervisorEvent({
      type: "thread-state",
      threadId: "t-105",
      agentKind: "claude",
      status: "working",
      attention: "working",
      canResumeWithConfig: true,
    });
    server.publishSupervisorEvent({
      type: "thread-state",
      threadId: "t-105",
      agentKind: "claude",
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
    });

    await vi.waitFor(() => expect(updatedOrderIds()[0]).toBe("t-105"), { timeout: 20_000 });

    // Wait past the 600ms debounced refreshServer() window and force a page-1
    // manual refresh: t-105 must remain #1 rather than reverting after ~1s.
    await new Promise((resolve) => setTimeout(resolve, 900));
    await useRemoteServersStore.getState().refreshServer(key);
    expect(updatedOrderIds()[0]).toBe("t-105");
  }, 60_000);
});

import "fake-indexeddb/auto";
// Shared test fixture (never shipped): the same node temp-dir/paths access the
// `*.test.ts` lint exemptions grant to the suites that consume this module.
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
import { WebSocket as NodeWebSocket } from "ws";
import { afterAll, expect, vi } from "vitest";
import type { Project, Thread } from "@/shared/contracts";
import type { PersistedRuntimeItem } from "@/shared/ipc/schemas";
import type { ElectronHostBridge } from "@/shared/clientRuntime";
import { PORACODE_CLIENT_RUNTIME_VERSION } from "@/shared/clientRuntime";
import { HOME_PROJECT_ID } from "@/shared/homeScope";
import { resolveHostDbWriterBinary, runRustWriterBatchSync } from "@/shared/host/db/rustWriter";
import { HOST_CONTROL_PROTOCOL_VERSION } from "@/shared/hostControlProtocol";
import { createHostControlRequestProof } from "@/shared/hostOwnership/hostControlAuth";
import type { SupervisorEvent } from "@/shared/ipc";
import { IPC_PROCEDURE_MAP_VERSION, parseIpcProcedureArgs } from "@/shared/ipc";
import { FramedIpcTransport } from "@/shared/ipc/transport/framedIpcTransport";
import { RemoteDesktopClient } from "@/shared/remote/client";
import type SqliteDatabase from "@/shared/sqliteCompat";
import { useAppStore } from "@/renderer/state/appStore";
import {
  composerDraftStorage,
  resetComposerDraftStorageForTest,
} from "@/renderer/state/composerDraftStorage";
import {
  installElectronClientRuntime,
  isDesktopLoopbackIntakeActive,
  resetClientRuntimeForTest,
  resetDesktopLoopbackIntakeForTest,
  startDesktopLoopbackEventIntake,
  __setDesktopLoopbackIntakeTestSeamsForTest,
} from "@/renderer/clientRuntime";
import {
  installManagedRootCatalogRuntime,
  __resetManagedRootCatalogRuntimeForTest,
} from "@/renderer/state/managedRootCatalog/rootCatalogAdapter";
import { exchangePairingCredential } from "@/renderer/state/remoteServers/desktopLoopbackAuth";
import {
  getManagedRootCatalogStatus,
  subscribeManagedRootCatalogStatus,
} from "@/renderer/state/managedRootCatalog/rootCatalogStore";
import { invalidateThreadRuntimeHydration } from "@/renderer/state/chatRuntimePersister";
// Registers the host history readers the persister hydrates managed threads through.
import "@/renderer/state/hostThreadHistory";
import {
  createMigratedTestDb,
  startTestHostd,
  type StartedTestHostd,
} from "../../../../tests/fixtures/hostdTestFixture";

// Keep a cold Cargo build outside the per-test database setup timeout.
resolveHostDbWriterBinary();

/**
 * Shared managed-root integration fixture backed on the real `poracode-hostd`
 * server, `poracode-hostdb-writer` migrations/batch ops, and `SqliteDatabase`,
 * driven through the production renderer runtime installers.
 */

const FIXTURE_AGENT_KIND = "claude";

export interface RemoteExperimentAuthority {
  runThreadMutation<T>(threadId: string, operation: () => Promise<T> | T): Promise<T>;
  retireThread(threadId: string): Promise<boolean>;
}

export interface TestHostdServer {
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

export const servers: TestHostdServer[] = [];
export const dataRoots: string[] = [];
export const preloadCalls: string[] = [];
export const socketUrls: string[] = [];
export const liveSockets: NodeWebSocket[] = [];
export const forwardedCommands: string[] = [];

let activeSqlite: SqliteDatabase | undefined;
let activeDbPath = "";
let activeDataRoot = "";
let activeOnThreadRowCommitted: ((threadId: string) => void) | undefined;

export function setOnThreadRowCommitted(
  listener: ((threadId: string) => void) | undefined,
): () => void {
  activeOnThreadRowCommitted = listener;
  return () => {
    if (activeOnThreadRowCommitted === listener) activeOnThreadRowCommitted = undefined;
  };
}

afterAll(() => {
  activeSqlite?.close();
  activeSqlite = undefined;
});

export function getSqlite(): SqliteDatabase {
  if (!activeSqlite) throw new Error("Managed root fixture SQLite DB is not initialized.");
  return activeSqlite;
}

export function getDbPath(): string {
  if (!activeDbPath) throw new Error("Managed root fixture DB path is not initialized.");
  return activeDbPath;
}

export function dbGetThreads(): Thread[] {
  const [catalog] = runRustWriterBatchSync(getDbPath(), [
    { op: "read_legacy_shell_catalog", params: {} },
  ]) as [{ threads: Thread[] }];
  return catalog.threads;
}

export function dbGetThread(threadId: string): Thread | null {
  return dbGetThreads().find((thread) => thread.id === threadId) ?? null;
}

export function dbUpsertProjects(projects: readonly Project[]): void {
  const results = runRustWriterBatchSync(
    getDbPath(),
    projects.map((project, sortOrder) => ({
      op: "upsert_project",
      params: { project, sortOrder },
    })),
  );
  expect(results).toHaveLength(projects.length);
}

export function dbDeleteThread(threadId: string): void {
  runRustWriterBatchSync(getDbPath(), [{ op: "delete_thread", params: { threadId } }]);
}

export async function dbReplaceThreadRuntimeItems(
  threadId: string,
  items: readonly {
    id: string;
    type: string;
    state: string;
    payload?: Record<string, unknown>;
    streams?: Partial<Record<string, string>>;
  }[],
): Promise<void> {
  const sqlite = getSqlite();
  const insertItem = sqlite.prepare(
    `INSERT INTO thread_runtime_items (thread_id, item_id, position, type, state, payload)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const insertChunk = sqlite.prepare(
    `INSERT INTO thread_runtime_item_stream_chunks (thread_id, item_id, stream, seq, chars, text)
     VALUES (?, ?, ?, 0, ?, ?)`,
  );
  const insertStreamState = sqlite.prepare(
    `INSERT INTO thread_runtime_item_stream_state (thread_id, item_id, stream, next_seq, tail_chars, elided_chars)
     VALUES (?, ?, ?, 1, ?, 0)`,
  );
  sqlite.transaction(() => {
    sqlite.prepare("DELETE FROM thread_runtime_items WHERE thread_id = ?").run(threadId);
    items.forEach((item, index) => {
      insertItem.run(
        threadId,
        item.id,
        index,
        item.type,
        item.state,
        item.payload ? JSON.stringify(item.payload) : null,
      );
      if (item.streams) {
        for (const [stream, text] of Object.entries(item.streams)) {
          if (typeof text !== "string") continue;
          insertChunk.run(threadId, item.id, stream, text.length, text);
          insertStreamState.run(threadId, item.id, stream, text.length);
        }
      }
    });
  })();
}

export function dbGetThreadRuntimeItemCommitted(
  threadId: string,
  itemId: string,
): PersistedRuntimeItem | undefined {
  const sqlite = getSqlite();
  const row = sqlite
    .prepare(
      "SELECT item_id, type, state, payload, streams FROM thread_runtime_items WHERE thread_id = ? AND item_id = ?",
    )
    .get(threadId, itemId) as
    | {
        item_id: string;
        type: string;
        state: string;
        payload: string | null;
        streams: string | null;
      }
    | undefined;
  if (!row) return undefined;
  const chunks = sqlite
    .prepare(
      "SELECT stream, text FROM thread_runtime_item_stream_chunks WHERE thread_id = ? AND item_id = ? ORDER BY stream ASC, seq ASC",
    )
    .all(threadId, itemId) as Array<{ stream: string; text: string }>;
  const streams: Record<string, string> = row.streams ? JSON.parse(row.streams) : {};
  for (const chunk of chunks) {
    streams[chunk.stream] = (streams[chunk.stream] ?? "") + chunk.text;
  }
  return {
    id: row.item_id,
    type: row.type as PersistedRuntimeItem["type"],
    state: row.state as PersistedRuntimeItem["state"],
    ...(row.payload ? { payload: JSON.parse(row.payload) } : {}),
    streams,
  };
}

/** Live supervisor-stub counters and captures, reset by the fixture setup. */
export const supervisorTrace = {
  startThreadFailures: 0,
  startThreadCalls: 0,
  lastStartThreadPayload: null as Record<string, unknown> | null,
  startThreadCommandIds: [] as Array<string | null>,
};

/** A stable fake commit for fixture git answers. */
export const FIXTURE_BASE_COMMIT = "b".repeat(40);

export interface FixtureOverrides {
  readonly dispatchThreadCommand?: (command: unknown) => Promise<boolean>;
  readonly onThreadRowCommitted?: (threadId: string) => void;
  readonly withNotices?: boolean;
  readonly experimentAuthority?: RemoteExperimentAuthority;
  readonly preloadProcedures?: Record<string, (args: unknown[]) => unknown>;
  readonly supervisorObserver?: (procedure: string, payload: Record<string, unknown>) => void;
}

export function seedBase(): void {
  const sqlite = getSqlite();
  sqlite
    .prepare(
      "INSERT INTO projects (id, name, location_kind, location_path, sort_order, created_at) VALUES ('p-1', 'Repo', 'posix', '/tmp/repo', 0, '2026-01-01T00:00:00.000Z')",
    )
    .run();
  sqlite
    .prepare(
      `INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, sort_order, created_at, updated_at)
       VALUES ('t-1', 'p-1', 'Original', '${FIXTURE_AGENT_KIND}', '{"model":"sonnet"}', 'idle', 'none', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    )
    .run();
}

export function seedHomeProjectRow(): void {
  getSqlite()
    .prepare(
      "INSERT INTO projects (id, name, location_kind, location_path, sort_order, created_at) VALUES (?, 'Home', 'posix', '/tmp/home', -1, '2026-01-01T00:00:00.000Z')",
    )
    .run(HOME_PROJECT_ID);
}

export function seedThread(
  id: string,
  projectId = "p-1",
  worktreePath?: string,
  sortOrder = 0,
): void {
  getSqlite()
    .prepare(
      `INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, sort_order, created_at, updated_at${worktreePath ? ", worktree_path" : ""})
       VALUES (?, ?, ?, ?, '{"model":"sonnet"}', 'idle', 'none', ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'${worktreePath ? ", ?" : ""})`,
    )
    .run(
      ...(worktreePath
        ? [id, projectId, id, FIXTURE_AGENT_KIND, sortOrder, worktreePath]
        : [id, projectId, id, FIXTURE_AGENT_KIND, sortOrder]),
    );
}

export function seedProject(id: string, sortOrder: number, name = id): void {
  getSqlite()
    .prepare(
      "INSERT INTO projects (id, name, location_kind, location_path, sort_order, created_at) VALUES (?, ?, 'posix', ?, ?, '2026-01-01T00:00:00.000Z')",
    )
    .run(id, name, `/tmp/${id}`, sortOrder);
}

export function seedRuntimeItems(threadId: string, count: number): void {
  const insert = getSqlite().prepare(
    `INSERT INTO thread_runtime_items (thread_id, item_id, position, type, state, payload)
     VALUES (?, ?, ?, 'user_message', 'completed', ?)`,
  );
  getSqlite().transaction(() => {
    for (let index = 0; index < count; index += 1) {
      insert.run(threadId, `item-${index}`, index, JSON.stringify({ content: `message ${index}` }));
    }
  })();
}

export function seedCompletedTurns(threadId: string, count: number): void {
  const insert = getSqlite().prepare(
    `INSERT INTO thread_completed_turns (thread_id, idx, started_at, ended_at, anchor_item_id)
     VALUES (?, ?, ?, ?, NULL)`,
  );
  getSqlite().transaction(() => {
    for (let index = 0; index < count; index += 1) {
      const started = new Date(Date.parse("2026-01-01T00:00:00.000Z") + index * 10_000);
      insert.run(
        threadId,
        index,
        started.toISOString(),
        new Date(started.getTime() + 5_000).toISOString(),
      );
    }
  })();
}

export function seedGap(threadId: string): void {
  const now = Date.parse("2026-02-01T00:00:00.000Z");
  getSqlite()
    .prepare(
      `INSERT INTO thread_runtime_gaps (thread_id, reason, refused_events, refused_bytes, epoch, created_at, episode_id)
       VALUES (?, 'oversize', 3, 4096, 1, ?, '11111111-1111-4111-8111-111111111111')`,
    )
    .run(threadId, now);
}

async function handleSupervisorProcedure(
  procedure: string,
  payload: Record<string, unknown>,
  overrides: FixtureOverrides,
  transport: FramedIpcTransport,
): Promise<unknown> {
  overrides.supervisorObserver?.(procedure, payload);
  if (procedure === "startThread") {
    supervisorTrace.startThreadCalls += 1;
    supervisorTrace.lastStartThreadPayload = payload;
    if (supervisorTrace.startThreadFailures > 0) {
      supervisorTrace.startThreadFailures -= 1;
      throw new Error("fixture supervisor failure after dispatch");
    }
    const threadId = String(payload.threadId);
    const existing = hostThreadRow(threadId);
    if (!existing) {
      const now = new Date().toISOString();
      const presentationMode = payload.presentationMode === "gui" ? "gui" : "terminal";
      getSqlite()
        .prepare(
          `INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, sort_order, created_at, updated_at, presentation_mode)
           VALUES (?, ?, ?, ?, ?, 'idle', 'none', -1, ?, ?, ?)`,
        )
        .run(
          threadId,
          String(payload.projectId),
          String(payload.title ?? threadId),
          String(payload.agentKind ?? FIXTURE_AGENT_KIND),
          JSON.stringify(payload.config ?? { model: "sonnet" }),
          now,
          now,
          presentationMode,
        );
      overrides.onThreadRowCommitted?.(threadId);
      activeOnThreadRowCommitted?.(threadId);
    }
    transport.send({ type: "remote-threads-changed", threadIds: [threadId] });
    return { threadId };
  }
  if (procedure === "threadCommand") {
    const kind = String(payload.kind ?? "unknown");
    if (overrides.dispatchThreadCommand) {
      forwardedCommands.push(kind);
      const handled = await overrides.dispatchThreadCommand(payload);
      if (handled) return { ok: true };
    }
    if (kind === "create") {
      const threadId = String(payload.threadId);
      const now = new Date().toISOString();
      const presentationMode = payload.presentationMode === "gui" ? "gui" : "terminal";
      getSqlite()
        .prepare(
          `INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, sort_order, created_at, updated_at, worktree_path, worktree_branch, presentation_mode)
           VALUES (?, ?, ?, ?, ?, 'inactive', 'none', -1, ?, ?, ?, ?, ?)`,
        )
        .run(
          threadId,
          String(payload.projectId),
          String(payload.title ?? threadId),
          String(payload.agentKind ?? FIXTURE_AGENT_KIND),
          JSON.stringify(payload.config ?? { model: "sonnet" }),
          now,
          now,
          typeof payload.worktreePath === "string" ? payload.worktreePath : null,
          typeof payload.worktreeBranch === "string" ? payload.worktreeBranch : null,
          presentationMode,
        );
      overrides.onThreadRowCommitted?.(threadId);
      activeOnThreadRowCommitted?.(threadId);
      transport.send({ type: "remote-threads-changed", threadIds: [threadId] });
      return { ok: true };
    }
    if (kind === "set-group" || kind === "clear-group") {
      const ids = Array.isArray(payload.threadIds)
        ? (payload.threadIds as string[])
        : payload.threadId
          ? [String(payload.threadId)]
          : [];
      const groupId = kind === "set-group" ? String(payload.groupId ?? "") : null;
      const update = getSqlite().prepare("UPDATE threads SET group_id = ? WHERE id = ?");
      getSqlite().transaction(() => {
        for (const id of ids) update.run(groupId, id);
      })();
      transport.send({ type: "remote-threads-changed", threadIds: ids });
      return { ok: true };
    }
    if (kind === "set-worktree") {
      const threadId = String(payload.threadId);
      getSqlite()
        .prepare("UPDATE threads SET worktree_path = ?, worktree_branch = ? WHERE id = ?")
        .run(
          typeof payload.worktreePath === "string" ? payload.worktreePath : null,
          typeof payload.worktreeBranch === "string" ? payload.worktreeBranch : null,
          threadId,
        );
      transport.send({ type: "remote-threads-changed", threadIds: [threadId] });
      return { ok: true };
    }
    return { ok: true };
  }
  if (procedure === "readExperimentState") {
    const [snapshot] = runRustWriterBatchSync(getDbPath(), [
      { op: "experiment_snapshot", params: {} },
    ]);
    return snapshot;
  }
  if (procedure === "applyExperimentCommand") {
    if (!overrides.experimentAuthority) {
      throw new Error("Experiment authority is not enabled in this fixture.");
    }
    const [result] = runRustWriterBatchSync(getDbPath(), [
      { op: "experiment_intent", params: payload },
    ]);
    transport.send({ type: "remote-catalog-changed", kind: "remote-catalog-changed" });
    return result;
  }
  if (procedure === "closeThreadConfirmed") return { confirmed: true };
  if (procedure === "gitListWorktrees") {
    const paths = new Map(
      dbGetThreads()
        .filter((thread) => thread.worktreePath)
        .map((thread) => [thread.worktreePath!, thread.worktreeBranch ?? "fixture-worktree"]),
    );
    return {
      worktrees: [...paths].map(([path, branch]) => ({
        path,
        branch,
        commit: FIXTURE_BASE_COMMIT,
        isMain: false,
      })),
    };
  }
  if (procedure === "gitListBranches") {
    return {
      current: "main",
      branches: [{ name: "main", current: true, commit: FIXTURE_BASE_COMMIT, isRemote: false }],
    };
  }
  if (procedure === "readTerminalScrollback") return "";
  if (procedure === "readTerminalSize") return { cols: 80, rows: 24 };
  if (procedure === "readThreadBackgroundTasks") return [];
  if (procedure === "getThreadFollowUpQueue") return null;
  if (procedure === "getAgentStatuses") return { windows: [], wsl: [], fromCache: false };
  return { ok: true };
}

export async function startFixtureServer(
  overrides: FixtureOverrides = {},
): Promise<TestHostdServer> {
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
      void handleSupervisorProcedure(msg.type, msg.payload ?? {}, overrides, transport).then(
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

  const hostd = await startTestHostd({
    dataRoot: activeDataRoot,
    dbPath: getDbPath(),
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
    dataRoot: activeDataRoot,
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

export function bootstrapPayloadFor(server: TestHostdServer): {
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

export function wsSocketFactory(url: string) {
  socketUrls.push(url);
  const socket = new NodeWebSocket(url);
  liveSockets.push(socket);
  socket.on("error", () => {});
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

export function electronHost(
  getBootstrap: () =>
    | ReturnType<typeof bootstrapPayloadFor>
    | null
    | Promise<ReturnType<typeof bootstrapPayloadFor> | null>,
  preloadProcedures?: Record<string, (args: unknown[]) => unknown>,
): ElectronHostBridge {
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
      const override = preloadProcedures?.[name];
      if (override) return override(args);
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
      if (name === "dbGetLatestThreadGoalItem") return null;
      throw new Error(`unexpected IPC procedure ${name}`);
    }) as ElectronHostBridge["invokeProcedure"],
  } as unknown as ElectronHostBridge;
}

export async function activate(overrides: FixtureOverrides = {}): Promise<TestHostdServer> {
  const server = await startFixtureServer(overrides);
  const bootstrap = bootstrapPayloadFor(server);
  const host = electronHost(() => bootstrap, overrides.preloadProcedures);
  // oxlint-disable-next-line no-restricted-properties
  (window as unknown as { poracodeHost?: unknown }).poracodeHost = host;
  installElectronClientRuntime(host);
  __setDesktopLoopbackIntakeTestSeamsForTest({
    socketFactory: wsSocketFactory,
    retryDelayMs: 50,
    discoveryRetryMs: 80,
    descriptorRetryMs: 5_000,
  });
  installManagedRootCatalogRuntime();
  const activeDeadline = performance.now() + 10_000;
  let startupTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      startDesktopLoopbackEventIntake(),
      new Promise<void>((resolve) => {
        startupTimer = setTimeout(() => resolve(), Math.max(0, activeDeadline - performance.now()));
      }),
    ]);
  } finally {
    if (startupTimer) clearTimeout(startupTimer);
  }
  await vi.waitFor(() => expect(isDesktopLoopbackIntakeActive()).toBe(true), {
    timeout: Math.max(0, activeDeadline - performance.now()),
  });
  const catalogDeadline = performance.now() + 15_000;
  await new Promise<void>((resolve) => {
    const unsubscribe = subscribeManagedRootCatalogStatus(() => {
      if (getManagedRootCatalogStatus().status !== "ready") return;
      clearTimeout(timer);
      unsubscribe();
      resolve();
    });
    const timer = setTimeout(
      () => {
        unsubscribe();
        resolve();
      },
      Math.max(0, catalogDeadline - performance.now()),
    );
    if (getManagedRootCatalogStatus().status === "ready") {
      clearTimeout(timer);
      unsubscribe();
      resolve();
    }
  });
  await vi.waitFor(() => expect(getManagedRootCatalogStatus().status).toBe("ready"), {
    timeout: Math.max(0, catalogDeadline - performance.now()),
  });
  return server;
}

/** A real other-client credential over the same fixture host. */
export async function externalClientFor(server: TestHostdServer): Promise<RemoteDesktopClient> {
  const info = server.getInfo();
  const pairingUrl = await server.issuePairingUrl("root-order-external");
  const pairingToken = new URLSearchParams(new URL(pairingUrl).hash.slice(1)).get("token");
  if (!pairingToken) throw new Error("fixture server issued no pairing credential");
  const tokens = await exchangePairingCredential(
    { fetchImpl: fetch, base: info.localHttpBaseUrl, timeoutMs: 10_000 },
    pairingToken,
  );
  return new RemoteDesktopClient(info.localHttpBaseUrl, tokens.accessToken);
}

export function rootThreads() {
  return useAppStore.getState().threads.filter((thread) => thread.remoteServerId === undefined);
}

export function rootProjects() {
  return useAppStore
    .getState()
    .projects.filter(
      (project) => project.remoteServerId === undefined && project.id !== HOME_PROJECT_ID,
    );
}

export function hostSortOrder(threadId: string): number {
  const row = getSqlite().prepare("SELECT sort_order FROM threads WHERE id = ?").get(threadId) as
    | { readonly sort_order: number }
    | undefined;
  return row?.sort_order ?? Number.NaN;
}

export function hostManualThreadOrder(): string[] {
  return (
    getSqlite().prepare("SELECT id FROM threads ORDER BY sort_order ASC, id ASC").all() as Array<{
      readonly id: string;
    }>
  ).map((row) => row.id);
}

/** The host creates Home at startup; like `rootProjects`, this leaves it out. */
export function hostManualProjectOrder(): string[] {
  return (
    getSqlite().prepare("SELECT id FROM projects ORDER BY sort_order ASC, id ASC").all() as Array<{
      readonly id: string;
    }>
  )
    .map((row) => row.id)
    .filter((id) => id !== HOME_PROJECT_ID);
}

export function threadRow(threadId: string) {
  return useAppStore.getState().threads.find((thread) => thread.id === threadId);
}

export function hostThreadRow(threadId: string) {
  return getSqlite().prepare("SELECT * FROM threads WHERE id = ?").get(threadId) as
    | Record<string, unknown>
    | undefined;
}

export async function setupManagedRootFixture(): Promise<void> {
  supervisorTrace.startThreadFailures = 0;
  supervisorTrace.startThreadCalls = 0;
  supervisorTrace.lastStartThreadPayload = null;
  supervisorTrace.startThreadCommandIds = [];
  resetClientRuntimeForTest();
  Reflect.deleteProperty(window, "poracode");
  Reflect.deleteProperty(window, "poracodeHost");
  preloadCalls.splice(0);
  socketUrls.splice(0);
  liveSockets.splice(0);
  forwardedCommands.splice(0);
  activeOnThreadRowCommitted = undefined;
  useAppStore.setState({ threads: [], projects: [] });
  const dir = await mkdtemp(join(tmpdir(), "poracode-root-corrections-"));
  dataRoots.push(dir);
  activeDataRoot = dir;
  activeDbPath = join(dir, "poracode.sqlite");
  activeSqlite?.close();
  activeSqlite = createMigratedTestDb(activeDbPath);
  seedBase();
}

export async function teardownManagedRootFixture(): Promise<void> {
  __resetManagedRootCatalogRuntimeForTest();
  resetDesktopLoopbackIntakeForTest();
  resetClientRuntimeForTest();
  Reflect.deleteProperty(window, "poracode");
  Reflect.deleteProperty(window, "poracodeHost");
  await Promise.all(servers.splice(0).map((server) => server.dispose()));
  activeSqlite?.close();
  activeSqlite = undefined;
  activeDbPath = "";
  activeDataRoot = "";
  activeOnThreadRowCommitted = undefined;
  await Promise.all(dataRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  const storeSnapshot = useAppStore.getState();
  const threadIds = new Set<string>([
    ...storeSnapshot.threads.map((thread) => thread.id),
    ...Object.keys(storeSnapshot.runtimeItemIdsByThread),
    ...Object.keys(storeSnapshot.runtimeItemsByIdByThread),
  ]);
  for (const threadId of threadIds) {
    invalidateThreadRuntimeHydration(threadId);
  }
  useAppStore.setState({
    threads: [],
    projects: [],
    runtimeItemIdsByThread: {},
    runtimeCompletedTurnsByThread: {},
  });
  vi.restoreAllMocks();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await composerDraftStorage()?.flushRequired();
  resetComposerDraftStorageForTest();
}

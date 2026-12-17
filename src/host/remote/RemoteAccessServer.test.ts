import { openNativeTestDatabase } from "@/host/db/nativeWriter.testFixtures";
import { applyThreadMetadataCommand } from "./server/threadMetadataCommands.testFixtures";
import { dissolveGroupMembership } from "@/shared/threadGroups";
import "@/host/remote/server/threadControls.testFixtures";
// The state-event fixture shares the same in-memory catalog as the server.
import { dbAppendThreadCompletedTurn } from "@/host/db/runtimeMutations.testFixtures";
vi.mock("@/host/db/runtimeMutations.testFixtures", async (original) => ({
  ...(await original<typeof import("@/host/db/runtimeMutations.testFixtures")>()),
  dbAppendThreadCompletedTurn: vi.fn<typeof dbAppendThreadCompletedTurn>(),
}));
vi.mock("@/host/db/threadWrites.testFixtures", () => ({
  dbUpsertThread: (...args: Parameters<typeof dbUpsertThread>) => dbUpsertThread(...args),
}));
import {
  dbClaimRemoteCommand,
  dbCompleteRemoteCommand,
  dbFailRemoteCommand,
} from "@/host/remote/server/commandReceiptStore.testFixtures";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import {
  createServer as createHttpServer,
  request as httpRequestNode,
  type IncomingHttpHeaders,
  type Server as HttpServer,
} from "node:http";
import { request as httpsRequestNode } from "node:https";
import { connect, createServer as createNetServer, type AddressInfo, type Socket } from "node:net";
import { join } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useNativeManagedHostFixture } from "@/host/managedHost.testFixtures";
import { AttachmentUploadSessions } from "@/host/attachments/attachmentUploadSessions";
import {
  ATTACHMENT_UPLOAD_CHUNK_BYTES,
  CHUNKED_ATTACHMENT_UPLOAD_VERSION,
  MAX_PARALLEL_ATTACHMENT_CHUNKS,
  PARALLEL_CHUNKED_ATTACHMENT_UPLOAD_VERSION,
  MAX_CHUNKED_ATTACHMENT_BYTES,
} from "@/shared/attachmentUpload";
import {
  REMOTE_PROTOCOL_VERSION_HEADER,
  REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
  isRemoteOmittedField,
  pickRemoteSettings,
  readRemoteImageRef,
  type RemoteHostUpdateStatus,
  type RemoteSettings,
} from "@/shared/remote";
import type {
  BackgroundTask,
  Experiment,
  PrWatch,
  PrWatchAgentSync,
  PrWatchInput,
  ForgePrWatchInput,
  Project,
  ProjectNotes,
  ScheduledTask,
  ScheduledTaskInput,
  ScheduledTaskRun,
  Thread,
} from "@/shared/contracts";
import type { SupervisorEvent } from "@/shared/ipc";
import { REMOTE_PROCEDURE_RESULT_FIXTURES } from "@/shared/remote/contract/goldens/procedureFixtures";
import { defaultSharedSettings } from "@/shared/settings";
import { emptyGitStateSnapshot } from "@/shared/gitState";
import {
  isCleartextLanUrl,
  normalizePairingEndpoint,
  parsePairingCertFingerprint,
  parsePairingUrlParts,
} from "@/shared/remote/pairingUrl";
import type { BrowserPanelManager } from "@/host/browser/types";
import { SettingsWriteRefusedError } from "@/backend/settings/settingsCompatWrites";
import {
  isUnauthorizedRemoteError,
  RemoteClientError,
  RemoteDesktopClient,
} from "@/shared/remote/client";
import {
  dbApplyThreadRuntimeEvents,
  dbDeleteProject,
  dbDeleteThread,
  dbGetProject,
  dbGetProjects,
  dbGetThread,
  dbEditThread,
  dbGetThreadRuntimeItem,
  dbGetThreadRuntimeItemsPage,
  dbGetThreads,
  dbRetargetThread,
  dbReplaceThreadRuntimeSnapshot,
  dbUpdateProject,
  dbRegisterProject,
  dbUpsertThread,
  dbRemoveProjectExperiments,
} from "@/host/db";
import {
  dbGetThreadCompletedTurns,
  dbGetThreadContextUsage,
  dbReadLatestThreadGoalItem,
  dbGetLatestThreadRuntimeAnchorItemId,
  dbReadThreadRuntimeItems,
  dbGetThreadRuntimeItemCommitted,
  dbReadThreadRuntimeItemsPage,
  dbGetThreadRuntimeSummariesCommitted,
} from "@/host/db/runtimeReferenceReads.testFixtures";
// B1 ordering proof uses the real bounded queue (the barrel above is mocked).
import {
  dbDiscardThreadRuntimeWrites as discardRealRuntimeWrites,
  dbHasPendingThreadRuntimeWrites as hasPendingRealRuntimeWrites,
} from "@/host/db/runtimeItems";
import { resetRuntimePersistenceForTests } from "@/host/db/runtimePersistenceRuntime";
import * as runtimePersistence from "@/host/db/runtimePersistenceRuntime";
import {
  RemoteAuthStore,
  MANAGED_RENDERER_ACCESS_TTL_MS,
  type PersistedRemoteAuthFile,
} from "./auth.testFixtures";
import * as remoteConfig from "./config";
import { deriveForwardOwner, ForwardOriginPolicy } from "./portForward/forwardOrigin";
import { createForwardOriginIdentity } from "./portForward/forwardOriginIdentity";
import { PortProxy } from "./portForward/portProxy";
import { generateSelfSignedTlsMaterial } from "./server/tlsMaterial";
import { rawRequestWithAuthority } from "./portForward/testFixtures";
import {
  RemoteAccessServer,
  type RemoteAccessServerInfo,
  type RemoteAccessServerOptions,
} from "./RemoteAccessServer.testFixtures";
import { RemoteBrowserGateway } from "./RemoteBrowserGateway";
import { RemotePortForwardGateway } from "./RemotePortForwardGateway";
import { RELAY_LOOPBACK_HOP_HEADER } from "./server/security";
import { relayLoopbackHopSecret } from "./server/relayHopSecret";

// This HTTP fixture has no SQLite owner; revision admission uses real DB fixtures elsewhere.
vi.mock("@/host/db/runtimeHistoryRevision", () => ({
  noteRuntimeHistoryMutation: vi.fn<() => void>(),
  runtimeHistoryRevision: vi.fn<() => number>(() => 0),
}));

const notesStore = vi.hoisted(() => {
  type Store = ReturnType<typeof import("@/host/db/nativeProjectNotes").nativeProjectNotes>;
  return {
    read: vi.fn<Store["read"]>(),
    compareAndSet: vi.fn<Store["compareAndSet"]>(),
    setLegacy: vi.fn<Store["setLegacy"]>(),
  };
});
vi.mock("@/host/db/nativeProjectNotes", () => ({ nativeProjectNotes: () => notesStore }));

const appState = vi.hoisted(() => new Map<string, string>());
vi.mock("@/host/db", () => {
  // The profile module memoizes core/token stats by this generation counter;
  // it must actually advance on bumpProfileDataGeneration() (as it does with
  // real SQLite) or an identity write would never invalidate the cached read.
  let profileDataGeneration = 0;
  const getProjects = vi.fn<() => Project[]>(() => []);
  const getRuntimeItemCommitted = vi.fn<(...args: unknown[]) => unknown>(() => undefined);
  const readRuntimeItemsPage = vi.fn<typeof dbReadThreadRuntimeItemsPage>(() => ({
    items: [],
    nextCursor: null,
  }));
  return {
    dbAssertNoRunningCheckpointRevert: vi.fn<() => void>(),
    dbApplyThreadRuntimeEvents: vi.fn<(...args: unknown[]) => void>(),
    // Experiment authority: the project-removal guard + exact-id experiment
    // removal that the shared project-command deps now require.
    beginProjectRemoval: vi.fn<(projectId: string) => () => void>(() => () => {}),
    awaitProjectExperimentOperations: vi.fn<(projectId: string) => Promise<void>>(async () => {}),
    beginProjectExperimentOperation: vi.fn<(projectId: string) => () => void>(() => () => {}),
    isProjectRemoving: vi.fn<(projectId: string) => boolean>(() => false),
    dbRemoveProjectExperiments: vi.fn<
      (
        projectId: string,
        recordIds: readonly string[],
      ) => {
        status: "ok";
        removedIds: readonly string[];
      }
    >((_projectId, recordIds) => ({ status: "ok", removedIds: [...recordIds] })),
    dbDeleteThread: vi.fn<(threadId: string) => void>(),
    dbGetProject: vi.fn<(projectId: string) => Project | null>(
      (projectId) => getProjects().find((project) => project.id === projectId) ?? null,
    ),
    dbFindProjectByLocation: vi.fn<() => Project | null>(() => null),
    dbGetProjects: getProjects,
    dbGetThreadCompletedTurns: vi.fn<() => unknown[]>(() => []),
    dbGetThreadContextUsage: vi.fn<() => null>(() => null),
    dbReadLatestThreadGoalItem: vi.fn<() => unknown>(() => null),
    dbGetLatestThreadRuntimeAnchorItemId: vi.fn<() => null>(() => null),
    dbReadThreadRuntimeItems: vi.fn<() => unknown[]>(() => []),
    dbGetThreadRuntimeItemCommitted: getRuntimeItemCommitted,
    dbGetThreadRuntimeItem: vi.fn<(...args: unknown[]) => Promise<unknown>>(async (...args) =>
      getRuntimeItemCommitted(...args),
    ),
    dbReadThreadRuntimeItemsPage: readRuntimeItemsPage,
    dbGetThreadRuntimeItemsPage: vi.fn<typeof dbGetThreadRuntimeItemsPage>(async (...args) =>
      readRuntimeItemsPage(...args),
    ),
    beginRuntimeFence: vi.fn<
      (threadId: string) => { threadId: string; throughPersistSeq: number; generation: number }
    >((threadId) => ({ threadId, throughPersistSeq: 0, generation: 1 })),
    flushRuntimeFence: vi.fn<() => Promise<unknown>>(async () => ({
      kind: "committed" as const,
      persistSeq: 0,
      pendingEvents: 0,
      pendingBytes: 0,
    })),
    readRuntimeFenceAsync: vi.fn<
      (token: unknown, read: () => Promise<unknown>) => Promise<unknown>
    >((_token, read) => read()),
    releaseRuntimeFence: vi.fn<() => void>(),
    dbGetThreadRuntimeSummariesCommitted: vi.fn<() => Record<string, unknown>>(() => ({})),

    dbEditThread: vi.fn<typeof dbEditThread>(),
    dbGetThread: vi.fn<(threadId: string) => unknown>(() => null),
    dbGetThreads: vi.fn<() => unknown[]>(() => []),
    dbReplaceThreadRuntimeSnapshot: vi.fn<(...args: unknown[]) => void>(),
    dbUpdateProject: vi.fn<(project: unknown) => void>(),
    dbRegisterProject: vi.fn<(project: unknown, sortOrder: number) => void>(),
    dbDeleteProject: vi.fn<(projectId: string) => void>(),
    dbUpsertThread: vi.fn<(thread: unknown, sortOrder: number) => void>(),
    dbRetargetThread: vi.fn<typeof dbRetargetThread>(),
    dbGetState: vi.fn<(key: string) => string | null>((key) => appState.get(key) ?? null),
    getProfileDataGeneration: vi.fn<() => number>(() => profileDataGeneration),
    bumpProfileDataGeneration: vi.fn<() => void>(() => {
      profileDataGeneration++;
    }),
  };
});
// Snapshot fixtures import the low-level DB fixture module directly. In this
// owner-free HTTP suite those reads must use the same mocked catalog as remote
// route handlers, rather than falling through to an uninitialized SQLite DB.
vi.mock("@/host/db/projectsThreads.testFixtures", async (original) => {
  const actual = await original<typeof import("@/host/db/projectsThreads.testFixtures")>();
  const db = await vi.importMock<typeof actual>("@/host/db");
  return {
    ...actual,
    dbGetProjects: db.dbGetProjects,
    dbGetProject: db.dbGetProject,
    dbFindProjectByLocation: db.dbFindProjectByLocation,
    dbGetThreads: db.dbGetThreads,
    dbGetThread: db.dbGetThread,
    dbGetState: db.dbGetState,
    dbGetThreadsPage: vi.fn<
      (options: { limit: number; projectId?: string }) => {
        threads: ReturnType<typeof db.dbGetThreads>;
        nextCursor: null;
      }
    >(({ limit, projectId }) => {
      const threads = db
        .dbGetThreads()
        .filter((thread) => projectId === undefined || thread.projectId === projectId)
        .slice(0, limit);
      return { threads, nextCursor: null };
    }),
  };
});
vi.mock("@/host/db/asyncWrites", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/host/db/asyncWrites")>();
  const fixture = await import("@/host/managedHost.testFixtures");
  const writer = {
    required: true,
    isReady: true,
    get managedRoot() {
      return managedRoot.value;
    },
    executeOp: <T>(op: string, params: Record<string, unknown>) =>
      fixture.executeNativeManagedHostTestOperation<T>(managedRoot.value, op, params),
  };
  return {
    ...actual,
    getAsyncDatabaseWrites: () => (managedRoot.value ? writer : actual.getAsyncDatabaseWrites()),
  };
});

vi.mock("@/host/db/usageEvents.testFixtures", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/host/db/usageEvents.testFixtures")>()),
  dbQueryUsageEventsBounds: vi.fn<
    typeof import("@/host/db/usageEvents.testFixtures").dbQueryUsageEventsBounds
  >(() => ({ minId: 0, maxId: 0 })),
  dbQueryUsageAccountCountsUpTo: vi.fn<
    typeof import("@/host/db/usageEvents.testFixtures").dbQueryUsageAccountCountsUpTo
  >(() => []),
  dbIterateCoreUsageEventsInRange: vi.fn<
    typeof import("@/host/db/usageEvents.testFixtures").dbIterateCoreUsageEventsInRange
  >(() => [][Symbol.iterator]()),
  dbIterateTokenUsageScanRowsInRange: vi.fn<
    typeof import("@/host/db/usageEvents.testFixtures").dbIterateTokenUsageScanRowsInRange
  >(() => [][Symbol.iterator]()),
}));

vi.mock("@/host/db/runtimeReferenceReads.testFixtures", async (original) => ({
  ...(await original<typeof import("@/host/db/runtimeReferenceReads.testFixtures")>()),
  ...(await import("@/host/db")),
}));
vi.mock(
  "@/host/db/legacyCatalogReads.testFixtures",
  async () => import("./server/snapshotReads.testFixtures"),
);
vi.mock(
  "@/host/db/runtimeSnapshotRead.testFixtures",
  async () => import("./server/snapshotReads.testFixtures"),
);
vi.mock("@/host/db/asyncReads", async (original) => ({
  ...(await original<typeof import("@/host/db/asyncReads")>()),
  readDatabaseAsync: (await import("./server/snapshotReads.testFixtures")).readFixtureDatabaseAsync,
}));

/**
 * Runs the queued runtime control-write cycle (thread-state rows and
 * completed turns are idempotent control ops with bounded retry since the B1
 * correction, so their durable effect lands on a later macrotask).
 */
async function flushQueuedControlWrites(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

// Most route fixtures have no live supervisor sessions. Implement that startup
// read separately so mutation mocks/counts describe the tested request only.
// Control-seeding tests below construct the server directly with live fixtures.
function createTestServer(options: RemoteAccessServerOptions): RemoteAccessServer {
  return new RemoteAccessServer({
    ...options,
    callSupervisor: (name, payload, callOptions) =>
      name === "getThreadSnapshots"
        ? (Promise.resolve([]) as ReturnType<RemoteAccessServerOptions["callSupervisor"]>)
        : callOptions === undefined
          ? options.callSupervisor(name, payload)
          : options.callSupervisor(name, payload, callOptions),
  });
}

const servers: RemoteAccessServer[] = [];
const managedRoot = vi.hoisted(() => ({ value: "" }));
/** Reserves an ephemeral loopback port so a test can advertise a different
 * origin while still reaching the real listener at a known address. */
function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

function httpsRequestWithAuthority(input: {
  readonly port: number;
  readonly path: string;
  readonly authority: string;
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}): Promise<{
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  text(): Promise<string>;
}> {
  return new Promise((resolve, reject) => {
    const req = httpsRequestNode(
      {
        host: "127.0.0.1",
        port: input.port,
        path: input.path,
        method: input.method ?? "GET",
        rejectUnauthorized: false,
        headers: { host: input.authority, ...input.headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: async () => Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.once("error", reject);
    if (input.body !== undefined) req.write(input.body);
    req.end();
  });
}

afterEach(async () => {
  managedRoot.value = "";
  await Promise.all(servers.splice(0).map((server) => server.dispose()));
  // Synthetic events have no backing rows. Keep their queue local to this test.
  resetRuntimePersistenceForTests();

  vi.mocked(dbDeleteProject).mockReset();
  vi.mocked(dbApplyThreadRuntimeEvents).mockReset();
  vi.mocked(dbClaimRemoteCommand).mockReset().mockReturnValue({ state: "claimed" });
  vi.mocked(dbCompleteRemoteCommand).mockReset();
  vi.mocked(dbFailRemoteCommand).mockReset();
  vi.mocked(dbDeleteThread).mockReset();
  vi.mocked(dbAppendThreadCompletedTurn).mockClear();
  vi.mocked(dbGetThreadCompletedTurns).mockReset().mockReturnValue([]);
  vi.mocked(dbGetProject)
    .mockReset()
    .mockImplementation(
      (projectId) => dbGetProjects().find((project) => project.id === projectId) ?? null,
    );
  notesStore.read.mockReset().mockResolvedValue(null);
  notesStore.compareAndSet.mockReset();
  vi.mocked(dbGetProjects).mockReset().mockReturnValue([]);
  vi.mocked(dbGetThreadContextUsage).mockReset().mockReturnValue(null);
  vi.mocked(dbReadLatestThreadGoalItem).mockReset().mockReturnValue(null);
  vi.mocked(dbGetLatestThreadRuntimeAnchorItemId).mockReset().mockReturnValue(null);
  vi.mocked(dbReadThreadRuntimeItems).mockReset().mockReturnValue([]);
  vi.mocked(dbGetThreadRuntimeItemCommitted).mockReset();
  const syncItemReader = vi.mocked(dbGetThreadRuntimeItemCommitted) as unknown as (
    ...args: unknown[]
  ) => unknown;
  vi.mocked(dbGetThreadRuntimeItem)
    .mockReset()
    .mockImplementation((async (...args: unknown[]) =>
      syncItemReader(...args)) as unknown as typeof dbGetThreadRuntimeItem);
  vi.mocked(dbReadThreadRuntimeItemsPage)
    .mockReset()
    .mockReturnValue({ items: [], nextCursor: null });
  // The page route consumes the fenced async reader; tests configure the
  // sync committed reader, so the async one delegates to it.
  vi.mocked(dbGetThreadRuntimeItemsPage).mockReset();
  const syncPageReader = vi.mocked(dbReadThreadRuntimeItemsPage) as unknown as (
    ...inner: unknown[]
  ) => { items: unknown[]; nextCursor: number | null };
  vi.mocked(dbGetThreadRuntimeItemsPage).mockImplementation((async (...args: unknown[]) =>
    syncPageReader(...args)) as unknown as typeof dbGetThreadRuntimeItemsPage);
  vi.mocked(dbGetThreadRuntimeSummariesCommitted).mockReset().mockReturnValue({});
  vi.mocked(dbGetThread).mockReset().mockReturnValue(null);
  vi.mocked(dbGetThreads).mockReset().mockReturnValue([]);
  vi.mocked(dbReplaceThreadRuntimeSnapshot).mockReset();
  vi.mocked(dbRegisterProject).mockReset();
  vi.mocked(dbEditThread).mockReset();
  vi.mocked(dbUpsertThread).mockReset();
  appState.set("poracode-experiments-v1", "");
  notesStore.setLegacy.mockReset().mockResolvedValue(undefined);
});

function createTestProject(overrides: Partial<Project> = {}): Project {
  return {
    id: "project-1",
    name: "Repo",
    location: { kind: "posix", path: "/repo" },
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function createTestThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "thread-1",
    projectId: "project-1",
    title: "Thread",
    agentKind: "codex",
    config: { model: "gpt-5" },
    status: "idle",
    attention: "none",
    canResumeWithConfig: false,
    archived: false,
    done: false,
    starred: false,
    presentationMode: "terminal",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function persistTestExperiment(overrides: Partial<Experiment> = {}): Experiment {
  const experiment: Experiment = {
    id: "experiment-1",
    projectId: "project-1",
    title: "Experiment",
    prompt: "Implement the change",
    baseBranch: "main",
    baseCommit: "a".repeat(40),
    candidates: [
      {
        threadId: "thread-1",
        agentKind: "codex",
        worktreePath: "/repo/one",
        worktreeBranch: "poracode/experiment-one",
        worktreeOwnerToken: "experiment-1:thread-1",
        worktreeState: "owned",
      },
      {
        threadId: "thread-2",
        agentKind: "claude",
        worktreePath: "/repo/two",
        worktreeBranch: "poracode/experiment-two",
        worktreeOwnerToken: "experiment-1:thread-2",
        worktreeState: "owned",
      },
    ],
    status: "running",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
  appState.set(
    "poracode-experiments-v1",
    JSON.stringify({ state: { experiments: { [experiment.id]: experiment } }, version: 1 }),
  );
  return experiment;
}

function mockThreadDb(initialThreads: Thread[] = []): { readonly threads: () => Thread[] } {
  let threads = [...initialThreads];
  vi.mocked(dbGetThreads).mockImplementation(() => threads);
  vi.mocked(dbGetThread).mockImplementation(
    (threadId) => threads.find((entry) => entry.id === threadId) ?? null,
  );
  vi.mocked(dbUpsertThread).mockImplementation(async (thread) => {
    const parsed = thread as Thread;
    const index = threads.findIndex((entry) => entry.id === parsed.id);
    threads =
      index === -1
        ? [parsed, ...threads]
        : threads.map((entry) => (entry.id === parsed.id ? parsed : entry));
  });
  vi.mocked(dbEditThread).mockImplementation(async (command) => {
    if (!threads.some((thread) => thread.id === command.threadId)) return null;
    if (command.kind === "group") {
      if (command.groupId) throw new Error("Unexpected assignment in group removal fixture.");
      threads = dissolveGroupMembership(threads, command.threadId).threads;
    } else {
      threads = threads.map((thread) =>
        thread.id === command.threadId ? applyThreadMetadataCommand(thread, command) : thread,
      );
    }
    return true as const;
  });
  vi.mocked(dbRetargetThread).mockImplementation(async (threadId, update) => {
    const current = threads.find((entry) => entry.id === threadId);
    const replacement = current && update(current);
    if (replacement) await dbUpsertThread(replacement, 0);
    return replacement;
  });
  vi.mocked(dbDeleteThread).mockImplementation(async (threadId) => {
    threads = threads.filter((thread) => thread.id !== threadId);
  });
  return { threads: () => threads };
}

async function readWsMessage(ws: WebSocket): Promise<unknown> {
  return await new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error("Timed out waiting for websocket message")),
      5_000,
    );
    ws.once("message", (data) => {
      clearTimeout(timeout);
      resolve(JSON.parse(data.toString()) as unknown);
    });
    ws.once("error", reject);
  });
}

async function waitWsClose(ws: WebSocket): Promise<{ code: number; reason: string }> {
  return await new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error("Timed out waiting for websocket close")),
      5_000,
    );
    ws.once("close", (code, reason) => {
      clearTimeout(timeout);
      resolve({ code, reason: reason.toString() });
    });
    ws.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
  });
}

/** Queued reader: back-to-back frames in one tick are not lost between
 * `once("message")` registrations. */
function createWsReader(ws: WebSocket): () => Promise<unknown> {
  const queue: unknown[] = [];
  const waiters: Array<(value: unknown) => void> = [];
  ws.on("message", (data) => {
    const parsed = JSON.parse(data.toString()) as unknown;
    const waiter = waiters.shift();
    if (waiter) waiter(parsed);
    else queue.push(parsed);
  });
  return () =>
    new Promise((resolve, reject) => {
      if (queue.length > 0) {
        resolve(queue.shift());
        return;
      }
      const timeout = setTimeout(
        () => reject(new Error("Timed out waiting for websocket message")),
        5_000,
      );
      waiters.push((value) => {
        clearTimeout(timeout);
        resolve(value);
      });
    });
}

async function openPairedSocket(info: RemoteAccessServerInfo): Promise<{
  readonly ws: WebSocket;
  readonly ready: unknown;
}> {
  const pairing = new URL(info.pairingUrl);
  const credential = new URLSearchParams(pairing.hash.slice(1)).get("token");
  expect(credential).toBeTruthy();

  const tokenResponse = await fetch(new URL("/oauth/token", info.httpBaseUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      grantType: "pairing-token",
      credential,
      scopes: ["session:read"],
      client: { label: "Test mobile", deviceType: "mobile" },
    }),
  });
  expect(tokenResponse.status).toBe(200);
  const token = (await tokenResponse.json()) as { accessToken: string };

  const ticketResponse = await fetch(new URL("/api/auth/websocket-ticket", info.httpBaseUrl), {
    method: "POST",
    headers: {
      authorization: `Bearer ${token.accessToken}`,
      [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
    },
  });
  expect(ticketResponse.status).toBe(200);
  const ticket = (await ticketResponse.json()) as { ticket: string };

  const wsUrl = new URL("/ws", info.wsBaseUrl);
  wsUrl.searchParams.set("ticket", ticket.ticket);
  const ws = new WebSocket(wsUrl);
  const readyPromise = readWsMessage(ws);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  return { ws, ready: await readyPromise };
}

async function issueAccessToken(
  info: RemoteAccessServerInfo,
  scopes: readonly string[] = ["session:read"],
): Promise<string> {
  const pairing = new URL(info.pairingUrl);
  const credential = new URLSearchParams(pairing.hash.slice(1)).get("token");
  expect(credential).toBeTruthy();

  const response = await fetch(new URL("/oauth/token", info.httpBaseUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      grantType: "pairing-token",
      credential,
      scopes,
      client: { label: "Test mobile", deviceType: "mobile" },
    }),
  });
  expect(response.status).toBe(200);
  const token = (await response.json()) as { accessToken: string };
  return token.accessToken;
}

/** Exchanges an independent pairing grant — the start pairing credential is
 * single-use, so a second token for the same server needs a fresh mint. */
async function issueIndependentAccessToken(
  server: RemoteAccessServer,
  info: RemoteAccessServerInfo,
  scopes: readonly string[],
): Promise<string> {
  const pairing = new URL(await server.issueIndependentPairingUrl("Test extra token"));
  const credential = new URLSearchParams(pairing.hash.slice(1)).get("token");
  expect(credential).toBeTruthy();
  const response = await fetch(new URL("/oauth/token", info.httpBaseUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      grantType: "pairing-token",
      credential,
      scopes,
      client: { label: "Test mobile", deviceType: "mobile" },
    }),
  });
  expect(response.status).toBe(200);
  const token = (await response.json()) as { accessToken: string };
  return token.accessToken;
}

async function issueWebSocketTicket(
  info: RemoteAccessServerInfo,
  accessToken: string,
): Promise<string> {
  const ticketResponse = await fetch(new URL("/api/auth/websocket-ticket", info.httpBaseUrl), {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
    },
  });
  expect(ticketResponse.status).toBe(200);
  const ticket = (await ticketResponse.json()) as { ticket: string };
  return ticket.ticket;
}

async function openRawWebSocket(info: RemoteAccessServerInfo, ticket: string): Promise<Socket> {
  const httpUrl = new URL(info.httpBaseUrl);
  const wsUrl = new URL("/ws", info.wsBaseUrl);
  wsUrl.searchParams.set("ticket", ticket);
  const socket = connect(Number(httpUrl.port), httpUrl.hostname);
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });

  const key = randomBytes(16).toString("base64");
  socket.write(
    [
      `GET ${wsUrl.pathname}${wsUrl.search} HTTP/1.1`,
      `Host: ${httpUrl.host}`,
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Key: ${key}`,
      "Sec-WebSocket-Version: 13",
      "",
      "",
    ].join("\r\n"),
  );

  let header = "";
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Timed out waiting for upgrade")), 5_000);
    socket.on("data", function onData(data) {
      header += data.toString("latin1");
      if (!header.includes("\r\n\r\n")) return;
      socket.off("data", onData);
      clearTimeout(timeout);
      if (!header.startsWith("HTTP/1.1 101")) {
        reject(new Error(`Unexpected websocket upgrade response: ${header.split("\r\n")[0]}`));
        return;
      }
      resolve();
    });
    socket.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
  });
  return socket;
}

/** A tiny "dev server" stand-in for the forward-proxy tests: echoes back the
 * request path+query and the `Host` header it received, so tests can assert
 * the proxy rewrote `Host` to `localhost:<port>` and forwarded the path/query
 * verbatim (including a nested path with a query string). Bound to `host`
 * (default `127.0.0.1`; pass `::1` to simulate a dev server that bound
 * IPv6-only, e.g. `vite --port …` on a system where the bare hostname
 * `localhost` resolves to IPv6 first). */
function startUpstreamHttpServer(
  host = "127.0.0.1",
): Promise<{ port: number; server: HttpServer }> {
  return new Promise((resolve, reject) => {
    const server = createHttpServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ url: req.url, host: req.headers.host }));
    });
    server.once("error", reject);
    server.listen(0, host, () => {
      resolve({ port: (server.address() as AddressInfo).port, server });
    });
  });
}

/** Whether this machine can bind an IPv6 loopback listener at all — some CI
 * hosts disable IPv6 entirely, in which case the `::1`-only tests below must
 * skip rather than fail. */
function detectIpv6LoopbackSupport(): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createNetServer();
    probe.once("error", () => resolve(false));
    probe.listen(0, "::1", () => {
      probe.close(() => resolve(true));
    });
  });
}

const ipv6Supported = await detectIpv6LoopbackSupport();

/**
 * A raw (non-`fetch`) GET so the test can inspect a 3xx response's `Location`
 * and `Set-Cookie` headers directly — `fetch`'s `redirect: "manual"` mode
 * returns an opaque-redirect filtered response (status 0, no headers) per the
 * Fetch spec, which would hide exactly what these tests need to assert.
 */
function rawGet(url: URL): Promise<{ status: number; headers: IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequestNode(url, { method: "GET" }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () =>
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        }),
      );
    });
    req.on("error", reject);
    req.end();
  });
}

/** Extracts the `__Host-poracode-forward` cookie value from a raw `Set-Cookie`
 * header. */
function extractForwardCookieValue(setCookieHeader: string): string {
  const match = /^__Host-poracode-forward=([^;]+)/.exec(setCookieHeader);
  if (!match?.[1]) {
    throw new Error(`Expected a __Host-poracode-forward cookie, got: ${setCookieHeader}`);
  }
  return match[1];
}

/** Known fixture origin secret (32 identical bytes) — never a real credential. */
const TEST_ORIGIN_SECRET = Buffer.alloc(32, 1).toString("base64url");
const TEST_BASE = "https://apps.example.test";
const TEST_POLICY = new ForwardOriginPolicy(TEST_BASE);
const TEST_OWNER = deriveForwardOwner(TEST_ORIGIN_SECRET, "desktop-test");

function makeForwardOrigin() {
  return createForwardOriginIdentity({
    baseUrl: TEST_BASE,
    originSecret: TEST_ORIGIN_SECRET,
    serverId: "desktop-test",
  })!;
}

function childOriginFor(forwardId: string): string {
  return TEST_POLICY.originFor(TEST_OWNER, forwardId);
}

function childAuthorityFor(forwardId: string): string {
  return new URL(childOriginFor(forwardId)).host;
}

/** Drives the two-hop browser entry (API-origin enter → child-origin
 * exchange) and returns the child-bound session cookie. */
async function enterChildOrigin(
  serverPort: number,
  enterPath: string,
  forwardId: string,
): Promise<{ childOrigin: string; childAuthority: string; cookie: string }> {
  const info = childOriginFor(forwardId);
  const authority = childAuthorityFor(forwardId);
  const entryResponse = await rawGet(new URL(enterPath, `http://127.0.0.1:${serverPort}`));
  expect(entryResponse.status).toBe(302);
  expect(entryResponse.headers["set-cookie"]).toBeUndefined();
  expect(entryResponse.headers["cache-control"]).toBe("no-store");
  const location = new URL(entryResponse.headers.location!);
  expect(location.origin).toBe(info);
  const exchangeResponse = await rawRequestWithAuthority({
    port: serverPort,
    path: location.pathname + location.search,
    authority,
    headers: { origin: info },
  });
  expect(exchangeResponse.status).toBe(302);
  const setCookie = exchangeResponse.headers["set-cookie"]?.[0]!;
  return {
    childOrigin: info,
    childAuthority: authority,
    cookie: `__Host-poracode-forward=${extractForwardCookieValue(setCookie)}`,
  };
}

describe("RemoteAccessServer", () => {
  it("serves loopback, LAN and Tailscale origins together after network opt-in", async () => {
    const tailnet = vi
      .spyOn(remoteConfig, "detectTailnetIpv4Address")
      .mockReturnValue("100.64.1.20");
    try {
      const server = createTestServer({
        appVersion: "1.0.0",
        identity: { desktopId: "network-test", label: "Network test" },
        host: "0.0.0.0",
        advertisedHost: "192.168.1.20",
        advertisedBaseUrl: "https://desktop.tailnet.ts.net",
        tailscaleHttpBaseUrl: "https://desktop.tailnet.ts.net",
        plaintextLanAcknowledged: true,
        port: 0,
        truncateThreadRuntime: () => {},
        callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
      });
      servers.push(server);
      const info = await server.start();
      const port = new URL(info.localHttpBaseUrl).port;
      expect(info.loopbackHttpBaseUrl).toBe(`http://127.0.0.1:${port}`);
      expect(info.lanHttpBaseUrl).toBe(`http://192.168.1.20:${port}`);
      expect(info.tailnetHttpBaseUrl).toBe(`http://100.64.1.20:${port}`);
      expect((await server.mintLoopbackRendererCredential())?.endpoint).toBe(
        info.loopbackHttpBaseUrl,
      );
      expect(
        (await server.mintLoopbackRendererCredential({ browserExtension: true }))?.endpoint,
      ).toBe(info.loopbackHttpBaseUrl);
      // An independent grant keeps its advertised link and adds one on this
      // listener that a same-machine client (the TUI) can redeem.
      const grant = server.issueIndependentPairingGrant({ preset: "operator" });
      expect(normalizePairingEndpoint(grant.pairingUrl)).toBe("https://desktop.tailnet.ts.net");
      expect(normalizePairingEndpoint(grant.localPairingUrl)).toBe(info.loopbackHttpBaseUrl);
      expect(isCleartextLanUrl(normalizePairingEndpoint(grant.localPairingUrl))).toBe(false);
      expect(parsePairingUrlParts(grant.localPairingUrl)?.token).toBe(
        parsePairingUrlParts(grant.pairingUrl)?.token,
      );
      for (const origin of [
        info.loopbackHttpBaseUrl!,
        info.lanHttpBaseUrl!,
        info.tailnetHttpBaseUrl!,
        "https://desktop.tailnet.ts.net",
      ]) {
        const response = await fetch(info.loopbackHttpBaseUrl!, {
          method: "OPTIONS",
          headers: { origin },
        });
        expect(response.status).toBe(204);
        expect(response.headers.get("access-control-allow-origin")).toBe(origin);
      }
      const untrusted = await fetch(info.loopbackHttpBaseUrl!, {
        method: "OPTIONS",
        headers: { origin: `http://100.64.99.99:${port}` },
      });
      expect(untrusted.status).toBe(403);
    } finally {
      tailnet.mockRestore();
    }
  });

  it("publishes a Tailnet endpoint without replacing loopback access or pairing credentials", async () => {
    const pairingAppUrl = "https://pairing.poracode.test/app";
    const onPairingChanged = vi.fn<() => void>();
    const tls = generateSelfSignedTlsMaterial({
      commonName: "desktop.tailnet.ts.net",
      dnsNames: ["desktop.tailnet.ts.net"],
    });
    const server = createTestServer({
      appVersion: "1.0.0",
      identity: { desktopId: "advertised-endpoint-test", label: "Advertised endpoint test" },
      host: "127.0.0.1",
      port: 0,
      pairingAppUrl,
      tls,
      onPairingChanged,
      truncateThreadRuntime: () => {},
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(server);
    const initial = await server.start();
    const loopbackEndpoint = initial.localHttpBaseUrl;
    const loopbackPort = Number(new URL(loopbackEndpoint).port);
    const desktopPairing = parsePairingUrlParts(initial.pairingUrl);
    expect(desktopPairing).not.toBeNull();
    const rendererGrant = await server.mintLoopbackRendererCredential();
    expect(rendererGrant?.endpoint).toBe(loopbackEndpoint);
    expect(rendererGrant).not.toBeNull();
    const rendererPairing = parsePairingUrlParts(rendererGrant!.pairingUrl);
    expect(rendererPairing).not.toBeNull();

    const tokenResponse = await httpsRequestWithAuthority({
      port: loopbackPort,
      path: "/oauth/token",
      authority: `127.0.0.1:${loopbackPort}`,
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grantType: "pairing-token",
        credential: rendererPairing!.token,
        scopes: ["session:read"],
      }),
    });
    expect(tokenResponse.status).toBe(200);
    const rendererToken = JSON.parse(await tokenResponse.text()) as { accessToken: string };

    const tailnetOrigin = "https://desktop.tailnet.ts.net";
    const beforePublication = await httpsRequestWithAuthority({
      port: loopbackPort,
      path: "/.well-known/poracode/environment",
      authority: "desktop.tailnet.ts.net",
      headers: { origin: tailnetOrigin },
    });
    expect(beforePublication.status).toBe(403);
    await expect(beforePublication.text()).resolves.toContain("origin_not_allowed");

    const tailnetHostBeforePublication = await httpsRequestWithAuthority({
      port: loopbackPort,
      path: "/api/snapshot",
      authority: "desktop.tailnet.ts.net",
      headers: { origin: loopbackEndpoint, authorization: `Bearer ${rendererToken.accessToken}` },
    });
    expect(tailnetHostBeforePublication.status).toBe(403);
    await expect(tailnetHostBeforePublication.text()).resolves.toContain("host_not_allowed");

    onPairingChanged.mockClear();
    const published = server.publishAdvertisedEndpoint({
      advertisedBaseUrl: tailnetOrigin,
      tailscaleHttpBaseUrl: tailnetOrigin,
    });
    expect(published).toMatchObject({
      httpBaseUrl: `${tailnetOrigin}/`,
      localHttpBaseUrl: loopbackEndpoint,
      wsBaseUrl: "wss://desktop.tailnet.ts.net/",
      tailscaleHttpBaseUrl: tailnetOrigin,
      pairingExpiresAt: initial.pairingExpiresAt,
    });
    expect(onPairingChanged).toHaveBeenCalledOnce();
    expect(server.getInfo()).toEqual(published);
    expect(normalizePairingEndpoint(published.pairingUrl)).toBe(tailnetOrigin);
    expect(new URL(published.pairingUrl).origin).toBe(new URL(pairingAppUrl).origin);
    expect(parsePairingUrlParts(published.pairingUrl)?.token).toBe(desktopPairing!.token);
    expect(parsePairingCertFingerprint(published.pairingUrl)).toBe(tls.fingerprint);

    const tailnetPreflight = await httpsRequestWithAuthority({
      port: loopbackPort,
      path: "/api/snapshot",
      authority: `desktop.tailnet.ts.net`,
      method: "OPTIONS",
      headers: {
        origin: tailnetOrigin,
        "access-control-request-method": "GET",
      },
    });
    expect(tailnetPreflight.status).toBe(204);
    expect(tailnetPreflight.headers["access-control-allow-origin"]).toBe(tailnetOrigin);

    const tailnetRequest = await httpsRequestWithAuthority({
      port: loopbackPort,
      path: "/api/snapshot",
      authority: "desktop.tailnet.ts.net",
      headers: {
        origin: tailnetOrigin,
        authorization: `Bearer ${rendererToken.accessToken}`,
      },
    });
    expect(tailnetRequest.status).toBe(200);
    expect(tailnetRequest.headers["access-control-allow-origin"]).toBe(tailnetOrigin);

    const existingLoopbackRequest = await httpsRequestWithAuthority({
      port: loopbackPort,
      path: "/api/snapshot",
      authority: `127.0.0.1:${loopbackPort}`,
      headers: { authorization: `Bearer ${rendererToken.accessToken}` },
    });
    expect(existingLoopbackRequest.status).toBe(200);
    expect(server.getInfo()?.localHttpBaseUrl).toBe(loopbackEndpoint);

    const arbitraryHost = await httpsRequestWithAuthority({
      port: loopbackPort,
      path: "/api/snapshot",
      authority: "attacker.example",
    });
    expect(arbitraryHost.status).toBe(403);
    await expect(arbitraryHost.text()).resolves.toContain("host_not_allowed");

    const arbitraryOrigin = await httpsRequestWithAuthority({
      port: loopbackPort,
      path: "/api/snapshot",
      authority: `127.0.0.1:${loopbackPort}`,
      method: "OPTIONS",
      headers: {
        origin: "https://attacker.example",
        "access-control-request-method": "GET",
      },
    });
    expect(arbitraryOrigin.status).toBe(403);
  });

  it("returns retryable startup errors for unknown hosts and origins while Tailnet publication is pending", async () => {
    let advertisedEndpointPending = true;
    const tls = generateSelfSignedTlsMaterial({
      commonName: "desktop.tailnet.ts.net",
      dnsNames: ["desktop.tailnet.ts.net"],
    });
    const server = createTestServer({
      appVersion: "1.0.0",
      identity: { desktopId: "pending-endpoint-test", label: "Pending endpoint test" },
      host: "127.0.0.1",
      port: 0,
      tls,
      isAdvertisedEndpointPending: () => advertisedEndpointPending,
      truncateThreadRuntime: () => {},
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(server);
    const initial = await server.start();
    const loopbackEndpoint = initial.localHttpBaseUrl;
    const loopbackPort = Number(new URL(loopbackEndpoint).port);
    const rendererGrant = await server.mintLoopbackRendererCredential();
    expect(rendererGrant?.endpoint).toBe(loopbackEndpoint);
    const rendererCredential = parsePairingUrlParts(rendererGrant!.pairingUrl)!.token;
    const tokenResponse = await httpsRequestWithAuthority({
      port: loopbackPort,
      path: "/oauth/token",
      authority: `127.0.0.1:${loopbackPort}`,
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grantType: "pairing-token",
        credential: rendererCredential,
        scopes: ["session:read"],
      }),
    });
    expect(tokenResponse.status).toBe(200);
    const rendererToken = JSON.parse(await tokenResponse.text()) as { accessToken: string };
    const authorization = `Bearer ${rendererToken.accessToken}`;
    const tailnetOrigin = "https://desktop.tailnet.ts.net";
    const tailnetClient = new RemoteDesktopClient(
      tailnetOrigin,
      rendererToken.accessToken,
      async (url, init) => {
        const target = new URL(url);
        const response = await httpsRequestWithAuthority({
          port: loopbackPort,
          path: `${target.pathname}${target.search}`,
          authority: target.host,
          ...(init?.method ? { method: init.method } : {}),
          headers: { ...init?.headers, origin: tailnetOrigin },
        });
        return new Response(await response.text(), {
          status: response.status,
          headers: {
            "content-type": String(response.headers["content-type"] ?? "application/json"),
            ...(response.headers["retry-after"]
              ? { "retry-after": String(response.headers["retry-after"]) }
              : {}),
          },
        });
      },
    );

    const localRequest = await httpsRequestWithAuthority({
      port: loopbackPort,
      path: "/api/snapshot",
      authority: `127.0.0.1:${loopbackPort}`,
      headers: { authorization, origin: loopbackEndpoint },
    });
    expect(localRequest.status).toBe(200);

    const oldTailnetOrigin = await httpsRequestWithAuthority({
      port: loopbackPort,
      path: "/.well-known/poracode/environment",
      authority: `127.0.0.1:${loopbackPort}`,
      headers: { origin: tailnetOrigin },
    });
    expect(oldTailnetOrigin.status).toBe(503);
    expect(oldTailnetOrigin.headers["retry-after"]).toBe("1");
    await expect(oldTailnetOrigin.text()).resolves.toContain("host_starting");

    let hostStartingError: unknown;
    try {
      await tailnetClient.describeHost();
    } catch (error) {
      hostStartingError = error;
    }
    expect(hostStartingError).toBeInstanceOf(RemoteClientError);
    expect(hostStartingError).toMatchObject({ status: 503, code: "host_starting" });
    expect(isUnauthorizedRemoteError(hostStartingError)).toBe(false);

    const oldTailnetHost = await httpsRequestWithAuthority({
      port: loopbackPort,
      path: "/api/snapshot",
      authority: "desktop.tailnet.ts.net",
      headers: { authorization, origin: loopbackEndpoint },
    });
    expect(oldTailnetHost.status).toBe(503);
    expect(oldTailnetHost.headers["retry-after"]).toBe("1");
    await expect(oldTailnetHost.text()).resolves.toContain("host_starting");

    const arbitraryHostWhilePending = await httpsRequestWithAuthority({
      port: loopbackPort,
      path: "/api/snapshot",
      authority: "attacker.example",
      headers: { authorization, origin: loopbackEndpoint },
    });
    expect(arbitraryHostWhilePending.status).toBe(503);
    expect(arbitraryHostWhilePending.headers["retry-after"]).toBe("1");
    await expect(arbitraryHostWhilePending.text()).resolves.toContain("host_starting");

    const arbitraryOriginWhilePending = await httpsRequestWithAuthority({
      port: loopbackPort,
      path: "/api/snapshot",
      authority: `127.0.0.1:${loopbackPort}`,
      method: "OPTIONS",
      headers: {
        origin: "https://attacker.example",
        "access-control-request-method": "GET",
      },
    });
    expect(arbitraryOriginWhilePending.status).toBe(503);
    expect(arbitraryOriginWhilePending.headers["retry-after"]).toBe("1");

    server.publishAdvertisedEndpoint({
      advertisedBaseUrl: tailnetOrigin,
      tailscaleHttpBaseUrl: tailnetOrigin,
    });
    advertisedEndpointPending = false;

    const publishedTailnetRequest = await httpsRequestWithAuthority({
      port: loopbackPort,
      path: "/api/snapshot",
      authority: "desktop.tailnet.ts.net",
      headers: { authorization, origin: tailnetOrigin },
    });
    expect(publishedTailnetRequest.status).toBe(200);
    expect(publishedTailnetRequest.headers["access-control-allow-origin"]).toBe(tailnetOrigin);
    await expect(tailnetClient.describeHost()).resolves.toBeTruthy();

    const arbitraryHostAfterPublication = await httpsRequestWithAuthority({
      port: loopbackPort,
      path: "/api/snapshot",
      authority: "attacker.example",
      headers: { authorization, origin: loopbackEndpoint },
    });
    expect(arbitraryHostAfterPublication.status).toBe(403);
    await expect(arbitraryHostAfterPublication.text()).resolves.toContain("host_not_allowed");

    const arbitraryOriginAfterPublication = await httpsRequestWithAuthority({
      port: loopbackPort,
      path: "/api/snapshot",
      authority: `127.0.0.1:${loopbackPort}`,
      method: "OPTIONS",
      headers: {
        origin: "https://attacker.example",
        "access-control-request-method": "GET",
      },
    });
    expect(arbitraryOriginAfterPublication.status).toBe(403);
  });

  it("holds its loopback port so a second local host cannot take its loopback traffic", async () => {
    const listenOn = (port: number) =>
      new Promise<ReturnType<typeof createNetServer>>((resolve, reject) => {
        const probe = createNetServer();
        probe.once("error", reject);
        probe.listen(port, "127.0.0.1", () => resolve(probe));
      });
    const server = createTestServer({
      appVersion: "1.0.0",
      identity: { desktopId: "loopback-guard-test", label: "Loopback guard test" },
      host: "0.0.0.0",
      plaintextLanAcknowledged: true,
      port: 0,
      truncateThreadRuntime: () => {},
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(server);
    const info = await server.start();
    const port = Number(new URL(info.loopbackHttpBaseUrl!).port);

    // A later loopback-only host on the same port is refused instead of
    // silently receiving this server's own renderer connections.
    await expect(listenOn(port)).rejects.toMatchObject({ code: "EADDRINUSE" });
    // Loopback requests still reach this server.
    const refused = await fetch(`${info.loopbackHttpBaseUrl}/api/snapshot`, {
      headers: { authorization: "Bearer lc_access_unknown" },
    });
    expect(refused.status).toBe(401);
    expect(await refused.json()).toMatchObject({ error: { code: "invalid_access_token" } });

    // Disposal releases the reservation along with the listener.
    await server.dispose();
    const reused = await listenOn(port);
    await new Promise<void>((resolve) => reused.close(() => resolve()));
  });

  it("reports a device connected until its final socket closes and retains its last connection time", async () => {
    const onPairingChanged = vi.fn<() => void>();
    const server = createTestServer({
      appVersion: "1.0.0",
      identity: { desktopId: "presence-test", label: "Presence test" },
      host: "127.0.0.1",
      port: 0,
      onPairingChanged,
      truncateThreadRuntime: () => {},
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info);
    expect(server.listAccessSessions()[0]).toMatchObject({ connected: false });
    expect(server.listAccessSessions()[0]).not.toHaveProperty("lastConnectedAt");
    const sockets: WebSocket[] = [];
    for (let index = 0; index < 2; index += 1) {
      const ticket = await issueWebSocketTicket(info, token);
      const url = new URL("/ws", info.wsBaseUrl);
      url.searchParams.set("ticket", ticket);
      const ws = new WebSocket(url);
      sockets.push(ws);
      await readWsMessage(ws);
    }
    expect(server.listAccessSessions()[0]?.connected).toBe(true);
    const lastConnectedAt = server.listAccessSessions()[0]?.lastConnectedAt;
    expect(lastConnectedAt).toBeTruthy();
    onPairingChanged.mockClear();
    for (const [index, socket] of sockets.entries()) {
      const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
      socket.close();
      await closed;
      await vi.waitFor(() => {
        expect(server.listAccessSessions()[0]?.connected).toBe(index === 0);
        expect(onPairingChanged).toHaveBeenCalledTimes(index + 1);
      });
    }
    expect(server.listAccessSessions()[0]?.lastConnectedAt).toBe(lastConnectedAt);
  });

  it("checks and installs a downloaded host update for manage-scoped clients", async () => {
    let updateStatus: RemoteHostUpdateStatus | null = null;
    const check = vi.fn<() => Promise<void>>(async () => {
      updateStatus = { type: "downloaded", version: "1.1.0" };
    });
    const install = vi.fn<() => void>();
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
      updates: {
        currentVersion: () => "1.0.0",
        status: () => updateStatus,
        check,
        install,
      },
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:read", "projects:manage"]);
    const headers = {
      authorization: `Bearer ${token}`,
      [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
    };

    const checkResponse = await fetch(new URL("/api/host-update/check", info.httpBaseUrl), {
      method: "POST",
      headers,
    });
    expect(checkResponse.status).toBe(200);
    await expect(checkResponse.json()).resolves.toEqual({
      currentVersion: "1.0.0",
      status: { type: "downloaded", version: "1.1.0" },
    });
    expect(check).toHaveBeenCalledOnce();

    const installResponse = await fetch(new URL("/api/host-update/install", info.httpBaseUrl), {
      method: "POST",
      headers,
    });
    expect(installResponse.status).toBe(202);
    await new Promise((resolve) => setImmediate(resolve));
    expect(install).toHaveBeenCalledOnce();
  });

  it("retries the assigned port without falling back to a different endpoint", async () => {
    const blocker = createNetServer();
    await new Promise<void>((resolve, reject) => {
      blocker.once("error", reject);
      blocker.listen(0, "127.0.0.1", resolve);
    });
    const port = (blocker.address() as AddressInfo).port;
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port,
      listenRetryAttempts: 5,
      listenRetryDelayMs: 50,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(server);

    setTimeout(() => blocker.close(), 75);
    const info = await server.start();

    expect(new URL(info.httpBaseUrl).port).toBe(String(port));
  });

  it("persists remotely broadcast thread-state transitions", async () => {
    const initialStartedAt = "2026-01-01T00:00:00.000Z";
    const db = mockThreadDb([
      createTestThread({
        id: "thread-remote",
        status: "launching",
        attention: "none",
        canResumeWithConfig: false,
        presentationMode: "gui",
        threadStatusSource: "server",
        activeTurnStartedAt: initialStartedAt,
      }),
    ]);
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });

    server.publishSupervisorEvent({
      type: "thread-state",
      threadId: "thread-remote",
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
      threadStatusSource: "server",
    });
    await flushQueuedControlWrites();

    expect(db.threads()[0]).toMatchObject({
      id: "thread-remote",
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
      activeTurnStartedAt: undefined,
      lastTurnStartedAt: initialStartedAt,
    });
    expect(db.threads()[0]?.lastTurnEndedAt).toBeTruthy();
    expect(dbAppendThreadCompletedTurn).toHaveBeenCalledExactlyOnceWith("thread-remote", {
      startedAt: initialStartedAt,
      endedAt: db.threads()[0]?.lastTurnEndedAt,
      anchorItemId: null,
    });
  });

  it("preserves current-owner controls after a departed provider publishes its final state", async () => {
    const thread = createTestThread({
      id: "thread-controls-owner",
      agentKind: "current-agent",
      presentationMode: "gui",
    });
    mockThreadDb([thread]);
    const server = createTestServer({
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: async () => null as never,
      truncateThreadRuntime: () => {},
    });
    servers.push(server);
    const info = await server.start();
    const state = {
      type: "thread-state" as const,
      threadId: thread.id,
      status: "idle" as const,
      attention: "none" as const,
      canResumeWithConfig: false,
    };
    server.publishSupervisorEvent({
      ...state,
      agentKind: "current-agent",
      sessionConfigOptions: [],
    });
    server.publishSupervisorEvent({
      ...state,
      agentKind: "departed-agent",
      sessionConfigOptions: null,
    });
    const token = await issueAccessToken(info, ["session:read"]);
    const response = await fetch(new URL(`/api/threads/${thread.id}/history`, info.httpBaseUrl), {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      thread: { agentKind: "current-agent", sessionConfigOptions: [] },
    });
  });

  it("includes the current follow-up queue in thread snapshots for reconnect recovery", async () => {
    const thread = createTestThread({ id: "thread-queue", presentationMode: "gui" });
    const followUpQueue = {
      paused: true,
      items: [{ id: "item-1", prompt: "Continue", stagedAt: 1 }],
    };
    mockThreadDb([thread]);
    const callSupervisor = vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async (name) => {
      if (name === "getThreadSnapshots") return [{ threadId: thread.id }] as never;
      if (name === "getThreadFollowUpQueue") return followUpQueue as never;
      if (name === "readTerminalScrollback") return "" as never;
      if (name === "readTerminalSize") return null as never;
      if (name === "readThreadBackgroundTasks") return [] as never;
      return null as never;
    });
    const server = new RemoteAccessServer({
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor,
      truncateThreadRuntime: vi.fn<RemoteAccessServerOptions["truncateThreadRuntime"]>(),
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:read"]);
    const response = await fetch(new URL("/api/threads/thread-queue/history", info.httpBaseUrl), {
      headers: { authorization: `Bearer ${token}` },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ followUpQueue });
    expect(callSupervisor).toHaveBeenCalledWith("getThreadFollowUpQueue", {
      threadId: "thread-queue",
    });
  });

  it("keeps history responsive during a suspended queue seed and rejects its stale result", async () => {
    const thread = createTestThread({ id: "thread-queue-race", presentationMode: "gui" });
    const followUpQueue = {
      paused: false,
      items: [{ id: "item-1", prompt: "Continue", stagedAt: 1 }],
    };
    mockThreadDb([thread]);

    let markScrollbackStarted!: () => void;
    const scrollbackStarted = new Promise<void>((resolve) => {
      markScrollbackStarted = resolve;
    });
    let releaseScrollback!: () => void;
    const suspendedScrollback = new Promise<string>((resolve) => {
      releaseScrollback = () => resolve("");
    });
    const callSupervisor = vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async (name) => {
      if (name === "getThreadSnapshots") return [{ threadId: thread.id }] as never;
      if (name === "getThreadFollowUpQueue") {
        markScrollbackStarted();
        await suspendedScrollback;
        return followUpQueue as never;
      }
      if (name === "readTerminalScrollback") {
        markScrollbackStarted();
        return suspendedScrollback as never;
      }
      if (name === "readTerminalSize") return null as never;
      if (name === "readThreadBackgroundTasks") return [] as never;
      return null as never;
    });
    const server = new RemoteAccessServer({
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor,
      truncateThreadRuntime: vi.fn<RemoteAccessServerOptions["truncateThreadRuntime"]>(),
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:read"]);
    const historyPromise = fetch(
      new URL("/api/threads/thread-queue-race/history", info.httpBaseUrl),
      { headers: { authorization: `Bearer ${token}` } },
    );

    // A queue seed stays blocked while the host publishes a cancellation.
    // History must resolve before that seed is released.
    await scrollbackStarted;
    server.publishSupervisorEvent({
      type: "thread-follow-up-queue",
      threadId: thread.id,
      queue: null,
    });
    const response = await historyPromise;
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      followUpQueue: null,
    });
    releaseScrollback();
  });

  it("persists thread-state even when the stored row carries no status source", async () => {
    // Rows written before the thread_status_source column existed (or by code
    // paths that never set it) read back with threadStatusSource undefined; a
    // source-tagged event must still persist or the row freezes at its
    // creation status and snapshots re-serve "launching"/"working" forever.
    const db = mockThreadDb([
      createTestThread({ id: "thread-legacy", status: "launching", presentationMode: "gui" }),
    ]);
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });

    server.publishSupervisorEvent({
      type: "thread-state",
      threadId: "thread-legacy",
      status: "idle",
      attention: "none",
      canResumeWithConfig: false,
      threadStatusSource: "server",
    });
    await flushQueuedControlWrites();

    expect(db.threads()[0]).toMatchObject({
      id: "thread-legacy",
      status: "idle",
      threadStatusSource: "server",
    });
  });

  it("persists thread-state across a status source change", async () => {
    const db = mockThreadDb([
      createTestThread({
        id: "thread-terminal",
        status: "working",
        presentationMode: "terminal",
        threadStatusSource: "terminal_parse",
      }),
    ]);
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });

    server.publishSupervisorEvent({
      type: "thread-state",
      threadId: "thread-terminal",
      status: "idle",
      attention: "none",
      canResumeWithConfig: false,
      threadStatusSource: "cli_hook",
    });
    await flushQueuedControlWrites();

    expect(db.threads()[0]).toMatchObject({
      id: "thread-terminal",
      status: "idle",
      threadStatusSource: "cli_hook",
    });
  });

  it("persists runtime event batches immediately before a settling thread-state", async ({
    onTestFinished,
  }) => {
    // This HTTP fixture has no SQLite owner. The database regression tests
    // prove the drain; here verify admission and the requested commit order.
    const commitPrefix = vi
      .spyOn(runtimePersistence, "commitRuntimeThreadPrefixAsync")
      .mockResolvedValue(0);
    const sync = vi.spyOn(runtimePersistence, "commitRuntimeThreadPrefixSync").mockReturnValue(0);
    onTestFinished(() => {
      commitPrefix.mockRestore();
      sync.mockRestore();
    });
    mockThreadDb([
      createTestThread({
        id: "thread-runtime",
        status: "working",
        attention: "working",
        presentationMode: "gui",
        activeTurnStartedAt: "2026-01-01T00:00:00.000Z",
      }),
    ]);
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });

    server.publishSupervisorEvent({
      type: "thread-runtime-events",
      threadId: "thread-runtime",
      events: [
        {
          type: "item.started",
          threadId: "thread-runtime",
          itemId: "assistant-1",
          itemType: "assistant_message",
        },
        {
          type: "content.delta",
          threadId: "thread-runtime",
          itemId: "assistant-1",
          stream: "assistant_text",
          delta: "hello",
        },
        { type: "item.completed", threadId: "thread-runtime", itemId: "assistant-1" },
      ],
    });
    // B1: the batch is admitted to the bounded persistence queue before the
    // thread row is written, so a snapshot taken after the state change cannot
    // observe the settling status without the events that produced it.
    expect(hasPendingRealRuntimeWrites("thread-runtime")).toBe(true);

    let pendingWhenStateWritten = false;
    vi.mocked(dbUpsertThread).mockImplementation(async () => {
      pendingWhenStateWritten = hasPendingRealRuntimeWrites("thread-runtime");
    });
    server.publishSupervisorEvent({
      type: "thread-state",
      threadId: "thread-runtime",
      status: "idle",
      attention: "none",
      canResumeWithConfig: false,
    });
    await flushQueuedControlWrites();

    expect(commitPrefix).toHaveBeenCalledWith("thread-runtime");
    expect(commitPrefix.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(dbUpsertThread).mock.invocationCallOrder[0]!,
    );
    expect(pendingWhenStateWritten).toBe(true);
    expect(hasPendingRealRuntimeWrites("thread-runtime")).toBe(true);
    discardRealRuntimeWrites("thread-runtime");
    resetRuntimePersistenceForTests();
  });

  it.each(["independent", "managed-loopback"] as const)(
    "preserves the displayed QR when an %s grant is issued and redeemed",
    async (kind) => {
      const onPairingChanged = vi.fn<() => void>();
      const server = createTestServer({
        truncateThreadRuntime() {},
        appVersion: "1.0.0",
        identity: { desktopId: "desktop-test", label: "Test Desktop" },
        host: "127.0.0.1",
        port: 0,
        callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
        onPairingChanged,
      });
      servers.push(server);
      const info = await server.start();
      const displayed = { pairingUrl: info.pairingUrl, pairingExpiresAt: info.pairingExpiresAt };
      onPairingChanged.mockClear();
      const url =
        kind === "independent"
          ? await server.issueIndependentPairingUrl("CLI grant", { preset: "viewer" })
          : (await server.mintLoopbackRendererCredential())!.pairingUrl;
      const credential = new URLSearchParams(new URL(url).hash.slice(1)).get("token");
      expect(server.getInfo()).toMatchObject(displayed);
      const exchange = () =>
        fetch(new URL("/oauth/token", info.httpBaseUrl), {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
          },
          body: JSON.stringify({
            grantType: "pairing-token",
            credential,
            scopes: ["session:read"],
          }),
        });
      const response = await exchange();
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ scopes: ["session:read"] });
      expect(server.getInfo()).toMatchObject(displayed);
      expect(onPairingChanged).not.toHaveBeenCalled();
      expect((await exchange()).status).toBe(401);
      expect(server.getInfo()).toMatchObject(displayed);
    },
  );

  it("keeps managed-renderer loopback sessions memory-only and persists browser-extension ones", async () => {
    const writes: PersistedRemoteAuthFile[] = [];
    const authStore = new RemoteAuthStore({
      onPersistedStateChanged: (state) => {
        writes.push(state);
      },
    });
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      authStore,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(server);
    const info = await server.start();
    const exchange = async (pairingUrl: string) => {
      const credential = new URLSearchParams(new URL(pairingUrl).hash.slice(1)).get("token");
      const response = await fetch(new URL("/oauth/token", info.httpBaseUrl), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        },
        body: JSON.stringify({
          grantType: "pairing-token",
          credential,
          scopes: ["session:read"],
        }),
      });
      expect(response.status).toBe(200);
      return (await response.json()) as {
        accessToken: string;
        sessionId?: string;
        expiresAt?: string;
      };
    };

    const managed = await exchange((await server.mintLoopbackRendererCredential())!.pairingUrl);
    // A memory-only exchange writes nothing at all — not even a rewrite without
    // its row — so the file never learns the session existed.
    expect(writes).toEqual([]);
    // It still authenticates for this process's lifetime.
    expect(authStore.authenticateBearerToken(managed.accessToken).sessionId).toBe(
      managed.sessionId,
    );
    // The access deadline covers the host process's whole uptime: the
    // desktop's own leg never meets an expiry mid-session, so the 24-hour
    // rotation and its renewal ladder stay out of the loopback path.
    expect(Date.parse(managed.expiresAt!)).toBeGreaterThan(
      Date.now() + MANAGED_RENDERER_ACCESS_TTL_MS - 60_000,
    );

    const extension = await exchange(
      (await server.mintLoopbackRendererCredential({ browserExtension: true }))!.pairingUrl,
    );
    // The browser extension keeps the 24-hour TTL: it re-mints its credential
    // per activation and recovers through the bridge.
    expect(Date.parse(extension.expiresAt!)).toBeLessThanOrEqual(Date.now() + 24 * 60 * 60 * 1000);
    expect(
      writes.at(-1)?.accessSessions.some((session) => session.id === extension.sessionId),
    ).toBe(true);
  });

  it("rotates the desktop pairing code after exchange and rejects replay", async () => {
    const onPairingChanged = vi.fn<() => void>();
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
      onPairingChanged,
    });
    servers.push(server);
    const info = await server.start();
    const originalCredential = new URLSearchParams(new URL(info.pairingUrl).hash.slice(1)).get(
      "token",
    );
    expect(originalCredential).toBeTruthy();

    const firstExchange = await fetch(new URL("/oauth/token", info.httpBaseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grantType: "pairing-token",
        credential: originalCredential,
      }),
    });
    expect(firstExchange.status).toBe(200);

    const rotatedInfo = server.getInfo();
    expect(rotatedInfo).not.toBeNull();
    const rotatedCredential = new URLSearchParams(
      new URL(rotatedInfo!.pairingUrl).hash.slice(1),
    ).get("token");
    expect(rotatedCredential).toBeTruthy();
    expect(rotatedCredential).not.toBe(originalCredential);
    expect(onPairingChanged).toHaveBeenCalledTimes(1);

    const replay = await fetch(new URL("/oauth/token", info.httpBaseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grantType: "pairing-token",
        credential: originalCredential,
      }),
    });
    expect(replay.status).toBe(401);

    const nextDevice = await fetch(new URL("/oauth/token", info.httpBaseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grantType: "pairing-token",
        credential: rotatedCredential,
      }),
    });
    expect(nextDevice.status).toBe(200);
    expect(onPairingChanged).toHaveBeenCalledTimes(2);
  });

  it("serves descriptor, snapshot, and websocket supervisor events", async () => {
    const callSupervisor = vi.fn<RemoteAccessServerOptions["callSupervisor"]>(
      async () => "" as never,
    );
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor,
    });
    servers.push(server);
    const info = await server.start();
    const pairingUrl = new URL(info.pairingUrl);
    expect(pairingUrl.origin).toBe(new URL(info.httpBaseUrl).origin);
    expect(pairingUrl.pathname).toBe("/");

    const descriptorResponse = await fetch(
      new URL("/.well-known/poracode/environment", info.httpBaseUrl),
    );
    expect(descriptorResponse.status).toBe(200);
    await expect(descriptorResponse.json()).resolves.toMatchObject({
      hostMode: "desktop",
      desktopId: "desktop-test",
      label: "Test Desktop",
      appVersion: "1.0.0",
      platform:
        process.platform === "win32" ||
        process.platform === "darwin" ||
        process.platform === "linux"
          ? process.platform
          : undefined,
    });

    const legacyDescriptorResponse = await fetch(
      new URL("/.well-known/lightcode/environment", info.httpBaseUrl),
    );
    expect(legacyDescriptorResponse.status).toBe(200);
    await expect(legacyDescriptorResponse.json()).resolves.toMatchObject({
      desktopId: "desktop-test",
    });

    const pairingPageResponse = await fetch(info.pairingUrl);
    expect(pairingPageResponse.status).toBe(200);
    const pairingHtml = await pairingPageResponse.text();
    expect(pairingHtml).toContain("Poracode");
    expect(pairingHtml).toContain('rel="manifest"');

    for (const path of [
      "/app",
      "/app/settings/appearance?host=https%3A%2F%2Fdesktop.example",
      "/desktop",
      "/desktop/projects/example",
      "/pair?host=https%3A%2F%2Fdesktop.example",
      "/mobile.html",
    ]) {
      const legacyResponse = await fetch(new URL(path, info.httpBaseUrl), { redirect: "manual" });
      expect(legacyResponse.status).toBe(308);
      expect(legacyResponse.headers.get("location")).toBe(
        path.includes("?") ? `/?${path.split("?")[1]}` : "/",
      );
    }

    const manifestResponse = await fetch(new URL("/manifest.webmanifest", info.httpBaseUrl));
    expect(manifestResponse.status).toBe(200);
    await expect(manifestResponse.json()).resolves.toMatchObject({
      name: "Poracode",
      start_url: "/",
      display: "standalone",
    });

    const serviceWorkerResponse = await fetch(new URL("/service-worker.js", info.httpBaseUrl));
    expect(serviceWorkerResponse.status).toBe(200);
    const serviceWorker = await serviceWorkerResponse.text();
    expect(serviceWorker).toContain("poracode-remote-local-1.0.0");
    expect(serviceWorker).toContain("caches.delete(LEGACY_CACHE_NAME)");
    expect(serviceWorker).not.toContain("self.skipWaiting()");
    expect(serviceWorker).toContain('self.addEventListener("push"');
    expect(serviceWorker).toContain("showNotification");
    expect(serviceWorker).toContain('self.addEventListener("notificationclick"');
    expect(serviceWorker).toContain("if (response.ok)");
    expect(serviceWorker).toContain('url.pathname.startsWith("/assets/")');
    expect(serviceWorker).toContain("caches.match(request, { ignoreVary: true })");
    expect(serviceWorker).toContain("NAVIGATION_FALLBACK_DELAY_MS = 500");
    expect(serviceWorker).toContain('if (request.mode === "navigate")');
    expect(serviceWorker).toContain("if (!isAppRequest && !isPwaStaticRequest) return");
    expect(serviceWorker).toContain('request.mode === "navigate" ? "/" : request');

    const { ws, ready } = await openPairedSocket(info);
    expect(ready).toMatchObject({ type: "ready", seq: 0 });

    const event = {
      type: "thread-state",
      threadId: "thread-1",
      status: "idle",
      attention: "none",
      canResumeWithConfig: false,
    } satisfies SupervisorEvent;
    server.publishSupervisorEvent(event);

    expect(await readWsMessage(ws)).toMatchObject({
      type: "event",
      seq: 1,
      event,
    });
    const queueEvent = {
      type: "thread-follow-up-queue",
      threadId: "thread-1",
      queue: {
        paused: false,
        items: [{ id: "item-1", prompt: "Continue", stagedAt: 1 }],
      },
    } satisfies SupervisorEvent;
    server.publishSupervisorEvent(queueEvent);
    expect(await readWsMessage(ws)).toMatchObject({
      type: "event",
      seq: 2,
      event: queueEvent,
    });
    ws.close();
  });

  it("pages remote thread runtime history while preserving the legacy full response", async () => {
    const thread = createTestThread({ id: "thread-paged", presentationMode: "gui" });
    const fullItems = [
      {
        id: "old",
        type: "assistant_message",
        state: "completed" as const,
        payload: {},
        streams: {},
      },
      {
        id: "tail",
        type: "assistant_message",
        state: "completed" as const,
        payload: {},
        streams: {},
      },
    ];
    const goalItem = {
      id: "goal-outside-tail",
      type: "goal",
      state: "updated" as const,
      payload: { action: "set", objective: "Keep the remote dock visible" },
      streams: {},
    };
    const tailPage = { items: [fullItems[1]!], nextCursor: 41 };
    vi.mocked(dbGetThread).mockReturnValue(thread);
    vi.mocked(dbReadLatestThreadGoalItem).mockReturnValue(goalItem);
    vi.mocked(dbReadThreadRuntimeItems).mockReturnValue(fullItems);
    vi.mocked(dbReadThreadRuntimeItemsPage).mockReturnValue(tailPage);

    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: async () => null as never,
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:read"]);
    const headers = {
      authorization: `Bearer ${token}`,
      [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
    };

    const legacyResponse = await fetch(
      new URL("/api/threads/thread-paged/history", info.httpBaseUrl),
      { headers },
    );
    expect(legacyResponse.status).toBe(200);
    await expect(legacyResponse.json()).resolves.toMatchObject({ runtimeItems: fullItems });

    const tailResponse = await fetch(
      new URL("/api/threads/thread-paged/history?runtimePage=1", info.httpBaseUrl),
      { headers },
    );
    expect(tailResponse.status).toBe(200);
    await expect(tailResponse.json()).resolves.toMatchObject({
      runtimeItems: [goalItem, ...tailPage.items],
      runtimeNextCursor: 41,
    });
    expect(dbReadThreadRuntimeItemsPage).toHaveBeenLastCalledWith(
      "thread-paged",
      undefined,
      500,
      40,
    );

    const tailWithGoal = { items: [goalItem, ...tailPage.items], nextCursor: 41 };
    vi.mocked(dbReadThreadRuntimeItemsPage).mockReturnValue(tailWithGoal);
    const narrowTailResponse = await fetch(
      new URL(
        "/api/threads/thread-paged/history?runtimePage=1&targetTimelineEntryCount=20",
        info.httpBaseUrl,
      ),
      { headers },
    );
    expect(narrowTailResponse.status).toBe(200);
    await expect(narrowTailResponse.json()).resolves.toMatchObject({
      runtimeItems: tailWithGoal.items,
      runtimeNextCursor: 41,
    });
    expect(dbReadThreadRuntimeItemsPage).toHaveBeenLastCalledWith(
      "thread-paged",
      undefined,
      500,
      20,
    );

    vi.mocked(dbReadThreadRuntimeItemsPage).mockReturnValue(tailPage);
    const olderResponse = await fetch(
      new URL(
        "/api/threads/thread-paged/history/items?beforePosition=41&limit=500&targetTimelineEntryCount=40",
        info.httpBaseUrl,
      ),
      { headers },
    );
    expect(olderResponse.status).toBe(200);
    await expect(olderResponse.json()).resolves.toEqual(tailPage);
    expect(dbReadThreadRuntimeItemsPage).toHaveBeenLastCalledWith("thread-paged", 41, 500, 40);
  });

  it("re-reads thread state after asynchronous terminal snapshot calls", async () => {
    const working = createTestThread({ id: "thread-race", status: "working" });
    const idle = createTestThread({ id: "thread-race", status: "idle" });
    vi.mocked(dbGetThread).mockReturnValueOnce(working).mockReturnValue(idle);

    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: async () => null as never,
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:read"]);
    const response = await fetch(new URL("/api/threads/thread-race/history", info.httpBaseUrl), {
      headers: { authorization: `Bearer ${token}` },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ thread: { status: "idle" } });
  });

  it("keeps a live background-task level that races an older supervisor snapshot", async () => {
    const thread = createTestThread({ id: "thread-background-race", status: "working" });
    vi.mocked(dbGetThread).mockReturnValue(thread);
    let resolveTaskRead!: (tasks: BackgroundTask[]) => void;
    let markTaskReadStarted!: () => void;
    const taskReadStarted = new Promise<void>((resolve) => {
      markTaskReadStarted = resolve;
    });
    const taskRead = new Promise<BackgroundTask[]>((resolve) => {
      resolveTaskRead = resolve;
    });
    const server = new RemoteAccessServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: async (name) => {
        if (name === "getThreadSnapshots") return [{ threadId: thread.id }] as never;
        if (name === "readThreadBackgroundTasks") {
          markTaskReadStarted();
          return (await taskRead) as never;
        }
        return null as never;
      },
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:read"]);
    const responsePromise = fetch(
      new URL("/api/threads/thread-background-race/history", info.httpBaseUrl),
      { headers: { authorization: `Bearer ${token}` } },
    );

    await taskReadStarted;
    server.publishSupervisorEvent({
      type: "thread-runtime-event",
      threadId: thread.id,
      event: {
        type: "background_tasks.changed",
        threadId: thread.id,
        tasks: [{ taskId: "new", kind: "command", description: "new level" }],
      },
    });
    resolveTaskRead([{ taskId: "stale", kind: "command", description: "stale level" }]);

    const response = await responsePromise;
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      backgroundTasks: [{ taskId: "new", kind: "command", description: "new level" }],
    });
  });

  it("tracks background-task levels delivered in batch envelopes", async () => {
    const thread = createTestThread({ id: "thread-background-batch", status: "working" });
    vi.mocked(dbGetThread).mockReturnValue(thread);
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: async (name) =>
        name === "readThreadBackgroundTasks" ? ([] as never) : (null as never),
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:read"]);
    const history = async () => {
      const response = await fetch(new URL(`/api/threads/${thread.id}/history`, info.httpBaseUrl), {
        headers: { authorization: `Bearer ${token}` },
      });
      return response.json();
    };

    // Batched events are the common production shape: the runtime event buffer
    // coalesces same-tick events per thread, and multi-thread bursts ride the
    // multi envelope. A level that only arrives there must still update the
    // replayable map the snapshots prefer.
    server.publishSupervisorEvent({
      type: "thread-runtime-events",
      threadId: thread.id,
      events: [
        {
          type: "background_tasks.changed",
          threadId: thread.id,
          tasks: [{ taskId: "b1", kind: "command", description: "batched" }],
        },
      ],
    });
    await expect(history()).resolves.toMatchObject({
      backgroundTasks: [{ taskId: "b1", kind: "command", description: "batched" }],
    });

    server.publishSupervisorEvent({
      type: "thread-runtime-events-multi",
      batches: [
        {
          threadId: thread.id,
          events: [{ type: "background_tasks.changed", threadId: thread.id, tasks: [] }],
        },
      ],
    });
    await expect(history()).resolves.toMatchObject({ backgroundTasks: [] });
  });

  it("drops cached background-task levels when the supervisor resets", async () => {
    const thread = createTestThread({ id: "thread-background-reset", status: "working" });
    vi.mocked(dbGetThread).mockReturnValue(thread);
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: async (name) =>
        name === "readThreadBackgroundTasks" ? ([] as never) : (null as never),
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:read"]);
    const history = async () => {
      const response = await fetch(new URL(`/api/threads/${thread.id}/history`, info.httpBaseUrl), {
        headers: { authorization: `Bearer ${token}` },
      });
      return response.json();
    };

    server.publishSupervisorEvent({
      type: "thread-runtime-event",
      threadId: thread.id,
      event: {
        type: "background_tasks.changed",
        threadId: thread.id,
        tasks: [{ taskId: "b1", kind: "command", description: "from old process" }],
      },
    });
    await expect(history()).resolves.toMatchObject({
      backgroundTasks: [{ taskId: "b1", kind: "command", description: "from old process" }],
    });

    // A supervisor restart emits no `thread-exited` for the sessions that died
    // with it, and the fresh process reports an empty live set — the cached
    // level must not shadow that read forever.
    server.clearBackgroundTaskLevels();
    await expect(history()).resolves.toMatchObject({ backgroundTasks: [] });
  });

  it("keeps enriched background tasks through the no-client cache, two live clients, and reconnect drain", async () => {
    const thread = createTestThread({
      id: "thread-background-enriched",
      status: "working",
      presentationMode: "gui",
      activeTurnStartedAt: "2026-01-01T00:00:00.000Z",
      lastTurnStartedAt: "2026-01-01T00:00:00.000Z",
    });
    vi.mocked(dbGetThread).mockReturnValue(thread);
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: async () => null as never,
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:read"]);
    const history = async () => {
      const response = await fetch(
        new URL(`/api/threads/thread-background-enriched/history`, info.httpBaseUrl),
        { headers: { authorization: `Bearer ${token}` } },
      );
      expect(response.status).toBe(200);
      return (await response.json()) as { backgroundTasks?: BackgroundTask[] };
    };
    const changed = (tasks: BackgroundTask[]) =>
      ({
        type: "thread-runtime-event",
        threadId: thread.id,
        event: {
          type: "background_tasks.changed",
          threadId: thread.id,
          tasks,
        },
      }) satisfies SupervisorEvent;

    const initialTask: BackgroundTask = {
      taskId: "task-enriched",
      kind: "command",
      category: "command",
      description: "Run the enriched fixture command",
      command: "printf 'ENRICHED\\n'",
      outputAction: {
        id: "fixture.background.read.v1",
        payload: { taskId: "task-enriched", token: "owner-token" },
      },
    };

    // No live client is attached yet; the host must retain the whole owner
    // record for the first snapshot and not only replay it on the socket.
    server.publishSupervisorEvent(changed([initialTask]));
    const noClientSnapshot = await history();
    expect(noClientSnapshot.backgroundTasks).toEqual([initialTask]);
    expect(noClientSnapshot.backgroundTasks?.[0]).toMatchObject({
      taskId: "task-enriched",
      category: "command",
      command: "printf 'ENRICHED\\n'",
    });
    expect(noClientSnapshot.backgroundTasks?.[0]?.outputAction?.payload).toEqual({
      taskId: "task-enriched",
      token: "owner-token",
    });

    const openSocket = async (lastSeenSeq?: number) => {
      const ticket = await issueWebSocketTicket(info, token);
      const url = new URL("/ws", info.wsBaseUrl);
      url.searchParams.set("ticket", ticket);
      if (lastSeenSeq !== undefined) url.searchParams.set("lastSeenSeq", String(lastSeenSeq));
      const ws = new WebSocket(url);
      const next = createWsReader(ws);
      await new Promise<void>((resolve, reject) => {
        ws.once("open", resolve);
        ws.once("error", reject);
      });
      const ready = await next();
      return { ws, next, ready } as const;
    };

    const first = await openSocket();
    const second = await openSocket();
    expect(first.ready).toMatchObject({ type: "ready" });
    expect(second.ready).toMatchObject({ type: "ready" });

    const updatedTask: BackgroundTask = {
      ...initialTask,
      kind: "other",
      category: "monitor",
      description: "Watch the enriched fixture",
      command: "printf 'WATCH_ENRICHED\\n'",
    };
    server.publishSupervisorEvent(changed([updatedTask]));
    const firstFrame = (await first.next()) as {
      seq: number;
      event: { event: { tasks: BackgroundTask[] } };
    };
    const secondFrame = (await second.next()) as {
      seq: number;
      event: { event: { tasks: BackgroundTask[] } };
    };
    expect(firstFrame.seq).toBe(secondFrame.seq);
    expect(firstFrame.event.event.tasks).toEqual([updatedTask]);
    expect(secondFrame.event.event.tasks).toEqual([updatedTask]);
    expect(JSON.stringify(firstFrame)).not.toContain("Run the enriched fixture command");

    const updatedSnapshot = await history();
    expect(updatedSnapshot.backgroundTasks).toEqual([updatedTask]);
    expect(updatedSnapshot.backgroundTasks?.[0]?.outputAction?.payload.token).toBe("owner-token");

    first.ws.close();
    await waitWsClose(first.ws);
    server.publishSupervisorEvent(changed([]));
    const drainFrame = (await second.next()) as {
      seq: number;
      event: { event: { tasks: BackgroundTask[] } };
    };
    expect(drainFrame.event.event.tasks).toEqual([]);
    const drainedSnapshot = await history();
    expect(drainedSnapshot.backgroundTasks).toEqual([]);

    // The disconnected client saw the metadata update at firstFrame.seq, so
    // its replay must contain only the later authoritative empty level. No
    // replayed or fresh snapshot may restore the old action descriptor.
    const reconnected = await openSocket(firstFrame.seq);
    const replayFrame = (await reconnected.next()) as {
      seq: number;
      event: { event: { tasks: BackgroundTask[] } };
    };
    expect(replayFrame.seq).toBe(drainFrame.seq);
    expect(replayFrame.event.event.tasks).toEqual([]);
    expect(JSON.stringify(replayFrame)).not.toContain("fixture.background.read.v1");
    const reconnectSnapshot = await history();
    expect(reconnectSnapshot.backgroundTasks).toEqual([]);
    expect(JSON.stringify(reconnectSnapshot)).not.toContain("owner-token");

    reconnected.ws.close();
    second.ws.close();
  });

  it("invokes a neutral session read action without model-turn or thread-runtime effects", async () => {
    const actionId = "fixture.neutral.read.v1";
    const output = { output: "READY\n", totalBytes: 6, truncated: false };
    const thread = createTestThread({
      id: "thread-session-action",
      status: "working",
      presentationMode: "gui",
      activeTurnStartedAt: "2026-01-01T00:00:00.000Z",
      lastTurnStartedAt: "2026-01-01T00:00:00.000Z",
    });
    const threadBefore = JSON.parse(JSON.stringify(thread)) as Thread;
    vi.mocked(dbGetThread).mockReturnValue(thread);
    const callSupervisor = vi.fn<RemoteAccessServerOptions["callSupervisor"]>(
      async (name, payload) => {
        if (name === "listThreadSessionActions") {
          return { actions: [{ id: actionId }] } as never;
        }
        if (name === "invokeThreadSessionAction") {
          if ((payload as { threadId?: string }).threadId === "thread-stale") {
            throw new Error("Session action is unavailable.");
          }
          return output as never;
        }
        throw new Error(`unexpected supervisor call: ${name}`);
      },
    );
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor,
    });
    servers.push(server);
    const info = await server.start();
    const viewer = await issueAccessToken(info, ["session:read"]);
    const operator = await issueIndependentAccessToken(server, info, [
      "session:read",
      "session:operate",
    ]);
    const post = (accessToken: string, procedure: string, payload: unknown) =>
      fetch(new URL("/api/git/call", info.httpBaseUrl), {
        method: "POST",
        headers: {
          [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ procedure, payload }),
      });
    const payload = {
      threadId: thread.id,
      actionId,
      payload: { runKey: "one" },
    };

    const listResponse = await post(viewer, "listThreadSessionActions", { threadId: thread.id });
    expect(listResponse.status).toBe(200);
    await expect(listResponse.json()).resolves.toEqual({ result: { actions: [{ id: actionId }] } });

    const viewerInvoke = await post(viewer, "invokeThreadSessionAction", payload);
    expect(viewerInvoke.status).toBe(403);
    expect(callSupervisor).toHaveBeenCalledTimes(1);

    const malformed = await post(operator, "invokeThreadSessionAction", {
      threadId: thread.id,
      payload: { runKey: "one" },
    });
    expect(malformed.status).toBe(400);
    await expect(malformed.json()).resolves.toMatchObject({
      error: { code: "invalid_request" },
    });
    expect(callSupervisor).toHaveBeenCalledTimes(1);

    const invoked = await post(operator, "invokeThreadSessionAction", payload);
    expect(invoked.status).toBe(200);
    const invokedBody = (await invoked.json()) as { result: Record<string, unknown> };
    expect(invokedBody).toEqual({ result: output });
    expect(Object.keys(invokedBody.result).sort()).toEqual(["output", "totalBytes", "truncated"]);
    expect(callSupervisor).toHaveBeenNthCalledWith(1, "listThreadSessionActions", {
      threadId: thread.id,
    });
    expect(callSupervisor).toHaveBeenNthCalledWith(2, "invokeThreadSessionAction", payload);

    const stale = await post(operator, "invokeThreadSessionAction", {
      ...payload,
      threadId: "thread-stale",
    });
    expect(stale.status).toBe(500);
    await expect(stale.json()).resolves.toEqual({
      error: { code: "internal_error", message: "Internal server error." },
    });
    expect(callSupervisor).toHaveBeenNthCalledWith(3, "invokeThreadSessionAction", {
      ...payload,
      threadId: "thread-stale",
    });
    expect(
      callSupervisor.mock.calls.every(
        ([name]) => name === "listThreadSessionActions" || name === "invokeThreadSessionAction",
      ),
    ).toBe(true);
    expect(JSON.parse(JSON.stringify(thread))).toEqual(threadBefore);
    expect(dbUpsertThread).not.toHaveBeenCalled();
    expect(dbApplyThreadRuntimeEvents).not.toHaveBeenCalled();
    expect(dbGetThreadCompletedTurns).not.toHaveBeenCalled();
  });

  it("builds shell snapshots from aggregated runtime summaries", async () => {
    vi.mocked(dbGetProjects).mockReturnValue([
      createTestProject({
        mcpServers: [
          {
            id: "secret-server",
            name: "private",
            description: "",
            enabled: true,
            timeoutMs: 30_000,
            transport: {
              type: "http",
              url: "https://example.com/mcp",
              headers: { Authorization: "Bearer top-secret" },
            },
          },
        ],
      }),
    ]);
    const visibleThread = createTestThread({ id: "thread-visible", title: "Visible" });
    const archivedThread = createTestThread({
      id: "thread-archived",
      title: "Archived",
      archived: true,
    });
    vi.mocked(dbGetThreads).mockReturnValue([visibleThread, archivedThread]);
    vi.mocked(dbGetThreadRuntimeSummariesCommitted).mockReturnValue({
      "thread-visible": {
        itemCount: 3,
        latestItemId: "item-3",
        latestItemType: "assistant_message",
        latestItemState: "completed",
        contextUsage: { usedTokens: 128, maxTokens: 1000 },
      },
    });
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:read"]);

    const response = await fetch(new URL("/api/snapshot", info.httpBaseUrl), {
      headers: { authorization: `Bearer ${token}` },
    });

    expect(response.status).toBe(200);
    const snapshot = await response.json();
    expect(snapshot).toMatchObject({
      runtimeSummariesByThread: {
        "thread-visible": {
          itemCount: 3,
          latestItemId: "item-3",
          latestItemType: "assistant_message",
          latestItemState: "completed",
          contextUsage: { usedTokens: 128, maxTokens: 1000 },
        },
      },
    });
    expect(JSON.stringify(snapshot)).not.toContain("top-secret");
    expect((snapshot as { threads: Thread[] }).threads).toContainEqual(
      expect.objectContaining({ id: "thread-archived", archived: true }),
    );
    expect((snapshot as { projects: Project[] }).projects[0]).not.toHaveProperty("mcpServers");
    expect(dbGetThreadRuntimeSummariesCommitted).toHaveBeenCalledWith(["thread-visible"]);
    expect(dbReadThreadRuntimeItems).not.toHaveBeenCalled();
    expect(dbGetThreadContextUsage).not.toHaveBeenCalled();
  });

  it("serves host Git state and owns WebSocket interest lifetimes", async () => {
    type GitStateGateway = NonNullable<RemoteAccessServerOptions["gitState"]>;
    const setInterests = vi.fn<GitStateGateway["setInterests"]>();
    const clearInterests = vi.fn<GitStateGateway["clearInterests"]>();
    const gitState: GitStateGateway = {
      getSnapshot: () => ({ ...emptyGitStateSnapshot(), revision: 7 }),
      setInterests,
      clearInterests,
      refreshTarget: vi.fn<GitStateGateway["refreshTarget"]>(async () => {}),
      refreshPullRequestReviewBundle: vi.fn<GitStateGateway["refreshPullRequestReviewBundle"]>(
        async () => {},
      ),
      refreshProjectPullRequests: vi.fn<GitStateGateway["refreshProjectPullRequests"]>(
        async () => {},
      ),
    };
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(
        async () => undefined as never,
      ),
      gitState,
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:read"]);
    const snapshotResponse = await fetch(new URL("/api/snapshot", info.httpBaseUrl), {
      headers: { authorization: `Bearer ${token}` },
    });
    await expect(snapshotResponse.json()).resolves.toMatchObject({
      gitState: { revision: 7 },
    });

    const ticket = await issueWebSocketTicket(info, token);
    const wsUrl = new URL("/ws", info.wsBaseUrl);
    wsUrl.searchParams.set("ticket", ticket);
    const ws = new WebSocket(wsUrl);
    // Register the reader before awaiting `open`: the server sends `ready`
    // immediately on connection, so a listener attached after the open event can
    // miss a frame delivered in the same tick.
    const readyPromise = readWsMessage(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    await readyPromise;
    ws.send(
      JSON.stringify({
        type: "git-state-interests",
        interests: [
          {
            kind: "target",
            projectId: "project-1",
            worktreePath: "/repo/worktree",
            includePrDetails: true,
          },
        ],
      }),
    );
    await vi.waitFor(() => expect(setInterests).toHaveBeenCalledTimes(1));
    const ownerId = setInterests.mock.calls[0]![0] as string;
    expect(setInterests).toHaveBeenCalledWith(ownerId, [
      {
        kind: "target",
        projectId: "project-1",
        worktreePath: "/repo/worktree",
        includePrDetails: true,
      },
    ]);

    const closed = new Promise<void>((resolve) => ws.once("close", () => resolve()));
    ws.close();
    await closed;
    await vi.waitFor(() => expect(clearInterests).toHaveBeenCalledWith(ownerId));
  });

  it("serves and guards the image-reference endpoint", async () => {
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:read"]);

    const refUrl = (path: string, threadId = "thread-1", itemId = "item-1") => {
      const url = new URL(`/api/threads/${threadId}/items/${itemId}/image`, info.httpBaseUrl);
      url.searchParams.set("path", path);
      // Gate 6 item 4.6 (S6): no credential may ride in the URL — the direct
      // fetch authenticates with the bearer header.
      return { url, init: { headers: { authorization: `Bearer ${token}` } } };
    };

    // Unauthenticated requests are rejected before any lookup happens.
    const noToken = new URL("/api/threads/thread-1/items/item-1/image", info.httpBaseUrl);
    noToken.searchParams.set("path", '["images",0]');
    expect((await fetch(noToken)).status).toBe(401);

    // A malformed reference path is a client error, not a lookup.
    expect((await fetch(refUrl("not-json").url, refUrl("not-json").init)).status).toBe(400);
    expect((await fetch(refUrl("[]").url, refUrl("[]").init)).status).toBe(400);

    // These tests have no DB attached, so a well-formed reference resolves to
    // nothing — which must be a clean 404 rather than a crash.
    expect((await fetch(refUrl('["images",0]').url, refUrl('["images",0]').init)).status).toBe(404);
    const imageBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    vi.mocked(dbGetThreadRuntimeItemCommitted).mockReturnValueOnce({
      id: "item-1",
      type: "assistant_message",
      state: "completed",
      streams: {},
      payload: { images: [`data:image/png;base64,${imageBytes.toString("base64")}`] },
    });
    const image = await fetch(refUrl('["images",0]').url, {
      headers: {
        origin: "http://localhost:3100",
        authorization: `Bearer ${token}`,
      },
    });
    expect(image.status).toBe(200);
    expect(image.headers.get("vary")).toBe("Origin, Authorization");
    expect(image.headers.get("access-control-allow-origin")).toBe("http://localhost:3100");
    expect(Buffer.from(await image.arrayBuffer())).toEqual(imageBytes);
  });

  describe("native local image routes", () => {
    const managedHost = useNativeManagedHostFixture();
    const createTempDir = () => {
      const { root } = managedHost();
      managedRoot.value = root;
      return root;
    };

    it("serves local image files over the authenticated image endpoint", async () => {
      const dir = createTempDir();
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const imagePath = join(dir, "pixel.png");
      writeFileSync(imagePath, pngBytes);
      const server = createTestServer({
        truncateThreadRuntime: () => {},
        appVersion: "1.0.0",
        identity: { desktopId: "desktop-test", label: "Test Desktop" },
        host: "127.0.0.1",
        port: 0,
        callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
      });
      servers.push(server);
      const info = await server.start();
      const token = await issueAccessToken(info, ["session:read"]);

      // Gate 6 item 4.6 (S6): <img> tags can't send Authorization headers, and
      // the bearer no longer rides in the query — the credential is the one-time
      // path-scoped image ticket.
      const mintResponse = await fetch(new URL("/api/files/image-ticket", info.httpBaseUrl), {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        },

        body: JSON.stringify({ path: imagePath }),
      });
      expect(mintResponse.status).toBe(200);
      const { ticket } = (await mintResponse.json()) as { ticket: string };
      const ticketUrl = new URL("/api/files/image", info.httpBaseUrl);
      ticketUrl.searchParams.set("path", imagePath);
      ticketUrl.searchParams.set("ticket", ticket);
      const ticketResponse = await fetch(ticketUrl);
      expect(ticketResponse.status).toBe(200);
      expect(ticketResponse.headers.get("content-type")).toBe("image/png");
      expect(ticketResponse.headers.get("cache-control")).toBe("private, max-age=300");
      expect(Buffer.from(await ticketResponse.arrayBuffer())).toEqual(pngBytes);

      // The usual bearer header works too.
      const headerUrl = new URL("/api/files/image", info.httpBaseUrl);
      headerUrl.searchParams.set("path", imagePath);
      const headerResponse = await fetch(headerUrl, {
        headers: { authorization: `Bearer ${token}`, origin: "http://localhost:3100" },
      });
      expect(headerResponse.status).toBe(200);
      expect(headerResponse.headers.get("content-type")).toBe("image/png");
      expect(headerResponse.headers.get("vary")).toBe("Origin, Authorization");
    });

    it("rejects local image requests without a valid access token", async () => {
      const dir = createTempDir();
      const imagePath = join(dir, "pixel.png");
      writeFileSync(imagePath, Buffer.from("png"));
      const server = createTestServer({
        truncateThreadRuntime: () => {},
        appVersion: "1.0.0",
        identity: { desktopId: "desktop-test", label: "Test Desktop" },
        host: "127.0.0.1",
        port: 0,
        callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
      });
      servers.push(server);
      const info = await server.start();

      const url = new URL("/api/files/image", info.httpBaseUrl);
      url.searchParams.set("path", imagePath);
      expect((await fetch(url)).status).toBe(401);

      // A forged query credential of either kind is refused.
      url.searchParams.set("access_token", "lc_access_bogus");
      expect((await fetch(url)).status).toBe(401);
      url.searchParams.delete("access_token");
      url.searchParams.set("ticket", "lc_img_bogus");
      expect((await fetch(url)).status).toBe(401);
    });

    it("rejects local image requests for missing, non-image, or relative paths", async () => {
      const dir = createTempDir();
      const textPath = join(dir, "notes.txt");
      writeFileSync(textPath, Buffer.from("hello"));
      const server = createTestServer({
        truncateThreadRuntime: () => {},
        appVersion: "1.0.0",
        identity: { desktopId: "desktop-test", label: "Test Desktop" },
        host: "127.0.0.1",
        port: 0,
        callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
      });
      servers.push(server);
      const info = await server.start();
      const token = await issueAccessToken(info, ["session:read"]);

      const fetchImage = (path: string) => {
        const url = new URL("/api/files/image", info.httpBaseUrl);
        url.searchParams.set("path", path);
        return fetch(url, { headers: { authorization: `Bearer ${token}` } });
      };

      expect((await fetchImage(join(dir, "missing.png"))).status).toBe(404);
      expect((await fetchImage(textPath)).status).toBe(415);
      expect((await fetchImage("images/pixel.png")).status).toBe(400);
    });

    it("serves <img> consumers through one-time path-scoped image tickets", async () => {
      const dir = createTempDir();
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x08]);
      const imagePath = join(dir, "pixel.png");
      writeFileSync(imagePath, pngBytes);
      const otherPath = join(dir, "other.png");
      writeFileSync(otherPath, pngBytes);
      const server = createTestServer({
        truncateThreadRuntime: () => {},
        appVersion: "1.0.0",
        identity: { desktopId: "desktop-test", label: "Test Desktop" },
        host: "127.0.0.1",
        port: 0,
        callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
      });
      servers.push(server);
      const info = await server.start();
      const token = await issueAccessToken(info, ["session:read"]);

      // Minting requires the Authorization header — the whole point is to keep
      // credentials out of the query strings that land in proxy/relay logs.
      const mintUrl = new URL("/api/files/image-ticket", info.httpBaseUrl);
      expect(
        (
          await fetch(mintUrl, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ path: imagePath }),
          })
        ).status,
      ).toBe(401);

      const minted = await fetch(mintUrl, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        },

        body: JSON.stringify({ path: imagePath }),
      });
      expect(minted.status).toBe(200);
      const { ticket, expiresAt } = (await minted.json()) as { ticket: string; expiresAt: string };
      expect(ticket).toMatch(/^lc_img_/);
      expect(Number.isNaN(Date.parse(expiresAt))).toBe(false);

      // The ticket renders the minted path exactly once.
      const ticketUrl = new URL("/api/files/image", info.httpBaseUrl);
      ticketUrl.searchParams.set("path", imagePath);
      ticketUrl.searchParams.set("ticket", ticket);
      const served = await fetch(ticketUrl);
      expect(served.status).toBe(200);
      expect(Buffer.from(await served.arrayBuffer())).toEqual(pngBytes);

      // Replay, and reuse against a different path, both fail.
      expect((await fetch(ticketUrl)).status).toBe(401);
      const otherUrl = new URL("/api/files/image", info.httpBaseUrl);
      otherUrl.searchParams.set("path", otherPath);
      otherUrl.searchParams.set("ticket", ticket);
      expect((await fetch(otherUrl)).status).toBe(401);
    });

    it("burns a minted image ticket over HTTP when the minting session is revoked", async () => {
      const dir = createTempDir();
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x08]);
      const imagePath = join(dir, "pixel.png");
      writeFileSync(imagePath, pngBytes);
      const server = createTestServer({
        truncateThreadRuntime: () => {},
        appVersion: "1.0.0",
        identity: { desktopId: "desktop-test", label: "Test Desktop" },
        host: "127.0.0.1",
        port: 0,
        callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
      });
      servers.push(server);
      const info = await server.start();
      const token = await issueAccessToken(info, ["session:read"]);

      const minted = await fetch(new URL("/api/files/image-ticket", info.httpBaseUrl), {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        },

        body: JSON.stringify({ path: imagePath }),
      });
      expect(minted.status).toBe(200);
      const { ticket } = (await minted.json()) as { ticket: string };
      const ticketUrl = new URL("/api/files/image", info.httpBaseUrl);
      ticketUrl.searchParams.set("path", imagePath);
      ticketUrl.searchParams.set("ticket", ticket);

      const [session] = server.listAccessSessions();
      expect(session).toBeDefined();
      expect(await server.revokeAccessSession(session!.id)).toBe(true);
      expect((await fetch(ticketUrl)).status).toBe(401);
    });

    it("keeps the Authorization header as the primary image transport and enforces session:read", async () => {
      const dir = createTempDir();
      const imagePath = join(dir, "pixel.png");
      writeFileSync(imagePath, Buffer.from("png"));
      const server = createTestServer({
        truncateThreadRuntime: () => {},
        appVersion: "1.0.0",
        identity: { desktopId: "desktop-test", label: "Test Desktop" },
        host: "127.0.0.1",
        port: 0,
        callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
      });
      servers.push(server);
      const info = await server.start();

      // Session:read is the deliberate scope (B5b): the route stands in for the
      // desktop poracode-local handler, and its absolute-path power is bounded
      // by the image-extension allowlist and size cap, not by a write scope.
      const reader = await issueAccessToken(info, ["session:read"]);
      const url = new URL("/api/files/image", info.httpBaseUrl);
      url.searchParams.set("path", imagePath);
      expect((await fetch(url, { headers: { authorization: `Bearer ${reader}` } })).status).toBe(
        200,
      );

      const operator = await issueIndependentAccessToken(server, info, ["session:operate"]);
      expect((await fetch(url, { headers: { authorization: `Bearer ${operator}` } })).status).toBe(
        403,
      );
    });
  });

  it("accepts authenticated remote attachment uploads", async () => {
    const save = vi.fn<
      (input: { threadId: string; fileName: string; data: Uint8Array }) => Promise<string>
    >(async () => "C:\\attachments\\notes.md");
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      attachments: { save },
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:operate"]);
    const url = new URL("/api/files/attachment", info.httpBaseUrl);
    url.searchParams.set("threadId", "thread-1");
    url.searchParams.set("name", "notes.md");

    const response = await fetch(url, {
      method: "POST",
      headers: {
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        authorization: `Bearer ${token}`,
        "content-type": "application/octet-stream",
      },
      body: new Uint8Array([1, 2, 3]),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ path: "C:\\attachments\\notes.md" });
    expect(save).toHaveBeenCalledWith({
      threadId: "thread-1",
      fileName: "notes.md",
      data: Buffer.from([1, 2, 3]),
    });
  });

  describe("native chunked uploads", () => {
    const managedHost = useNativeManagedHostFixture();
    function createUploads() {
      const { root, paths } = managedHost();
      managedRoot.value = root;
      return new AttachmentUploadSessions({
        attachmentsDir: paths.attachmentsDir,
        managedRoot: root,
      });
    }

    it("accepts chunked attachment uploads and advertises them only when uploads exist", async () => {
      const uploads = createUploads();
      const server = createTestServer({
        truncateThreadRuntime: () => {},
        appVersion: "1.0.0",
        identity: { desktopId: "desktop-test", label: "Test Desktop" },
        host: "127.0.0.1",
        port: 0,
        attachments: { save: async () => "/unused", uploads },
        callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
      });
      servers.push(server);
      const bare = createTestServer({
        truncateThreadRuntime: () => {},
        appVersion: "1.0.0",
        identity: { desktopId: "desktop-test", label: "Test Desktop" },
        host: "127.0.0.1",
        port: 0,
        attachments: { save: async () => "/unused" },
        callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
      });
      servers.push(bare);
      try {
        const info = await server.start();
        const token = await issueAccessToken(info, ["session:operate"]);
        const headers = {
          [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
          authorization: `Bearer ${token}`,
        };
        const descriptor = (await (
          await fetch(new URL("/.well-known/poracode/environment", info.httpBaseUrl))
        ).json()) as {
          capabilities?: { chunkedAttachmentUpload?: unknown };
        };
        expect(descriptor.capabilities?.chunkedAttachmentUpload).toEqual({
          versions: [CHUNKED_ATTACHMENT_UPLOAD_VERSION, PARALLEL_CHUNKED_ATTACHMENT_UPLOAD_VERSION],
          maxBytes: MAX_CHUNKED_ATTACHMENT_BYTES,
          chunkBytes: ATTACHMENT_UPLOAD_CHUNK_BYTES,
          maxParallelChunks: MAX_PARALLEL_ATTACHMENT_CHUNKS,
        });

        const created = await fetch(new URL("/api/files/attachment-uploads", info.httpBaseUrl), {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({
            threadId: "thread-1",
            name: "clip.mp4",
            size: ATTACHMENT_UPLOAD_CHUNK_BYTES + 1,
          }),
        });
        expect(created.status).toBe(200);
        const { uploadId, chunkBytes } = (await created.json()) as {
          uploadId: string;
          chunkBytes: number;
        };
        expect(chunkBytes).toBe(ATTACHMENT_UPLOAD_CHUNK_BYTES);

        const firstUrl = new URL(
          `/api/files/attachment-uploads/${uploadId}/chunk`,
          info.httpBaseUrl,
        );
        firstUrl.searchParams.set("offset", "0");
        const first = await fetch(firstUrl, {
          method: "POST",
          headers: { ...headers, "content-type": "application/octet-stream" },
          body: new Uint8Array(ATTACHMENT_UPLOAD_CHUNK_BYTES).fill(1),
        });
        expect(first.status).toBe(200);
        await expect(first.json()).resolves.toEqual({ received: ATTACHMENT_UPLOAD_CHUNK_BYTES });

        const secondUrl = new URL(
          `/api/files/attachment-uploads/${uploadId}/chunk`,
          info.httpBaseUrl,
        );
        secondUrl.searchParams.set("offset", String(ATTACHMENT_UPLOAD_CHUNK_BYTES));
        const second = await fetch(secondUrl, {
          method: "POST",
          headers: { ...headers, "content-type": "application/octet-stream" },
          body: new Uint8Array([3]),
        });
        expect(second.status).toBe(200);
        const finished = (await second.json()) as { received: number; path: string };
        expect(finished.received).toBe(ATTACHMENT_UPLOAD_CHUNK_BYTES + 1);
        const stored = readFileSync(finished.path);
        expect(stored.length).toBe(ATTACHMENT_UPLOAD_CHUNK_BYTES + 1);
        expect(stored[0]).toBe(1);
        expect(stored[ATTACHMENT_UPLOAD_CHUNK_BYTES]).toBe(3);

        const bareInfo = await bare.start();
        const bareDescriptor = (await (
          await fetch(new URL("/.well-known/poracode/environment", bareInfo.httpBaseUrl))
        ).json()) as { capabilities?: { chunkedAttachmentUpload?: unknown } };
        expect(bareDescriptor.capabilities?.chunkedAttachmentUpload).toBeUndefined();
      } finally {
        await uploads.dispose();
      }
    });

    it("accepts parallel chunk requests in any order and returns the path once", async () => {
      const uploads = createUploads();
      const server = createTestServer({
        truncateThreadRuntime: () => {},
        appVersion: "1.0.0",
        identity: { desktopId: "desktop-test", label: "Test Desktop" },
        host: "127.0.0.1",
        port: 0,
        attachments: { save: async () => "/unused", uploads },
        callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
      });
      servers.push(server);
      try {
        const info = await server.start();
        const token = await issueAccessToken(info, ["session:operate"]);
        const headers = {
          [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
          authorization: `Bearer ${token}`,
        };
        const chunk = ATTACHMENT_UPLOAD_CHUNK_BYTES;
        const created = await fetch(new URL("/api/files/attachment-uploads", info.httpBaseUrl), {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ threadId: "thread-1", name: "par.bin", size: chunk * 2 + 1 }),
        });
        const { uploadId } = (await created.json()) as { uploadId: string };
        const send = async (index: number, bytes: Uint8Array<ArrayBuffer>) => {
          const url = new URL(`/api/files/attachment-uploads/${uploadId}/chunk`, info.httpBaseUrl);
          url.searchParams.set("offset", String(index * chunk));
          const response = await fetch(url, {
            method: "POST",
            headers: { ...headers, "content-type": "application/octet-stream" },
            body: bytes,
          });
          expect(response.status).toBe(200);
          return (await response.json()) as { received: number; path?: string };
        };
        const results = await Promise.all([
          send(2, new Uint8Array([9])),
          send(1, new Uint8Array(chunk).fill(2)),
          send(0, new Uint8Array(chunk).fill(1)),
        ]);
        const finished = results.filter((result) => result.path !== undefined);
        expect(finished).toHaveLength(1);
        expect(finished[0]!.received).toBe(chunk * 2 + 1);
        const stored = readFileSync(finished[0]!.path!);
        expect([stored[0], stored[chunk], stored[chunk * 2]]).toEqual([1, 2, 9]);
        // A duplicate after finalize is a missing upload, as for a v1 client.
        const url = new URL(`/api/files/attachment-uploads/${uploadId}/chunk`, info.httpBaseUrl);
        url.searchParams.set("offset", "0");
        const after = await fetch(url, {
          method: "POST",
          headers: { ...headers, "content-type": "application/octet-stream" },
          body: new Uint8Array(chunk),
        });
        expect(after.status).toBe(404);
      } finally {
        await uploads.dispose();
      }
    });

    it("disposes chunked attachment uploads when the server stops, once", async () => {
      const uploads = createUploads();
      const disposeUploads = vi
        .spyOn(uploads, "dispose")
        .mockRejectedValueOnce(new Error("cleanup"));
      const server = createTestServer({
        truncateThreadRuntime: () => {},
        appVersion: "1.0.0",
        identity: { desktopId: "desktop-test", label: "Test Desktop" },
        host: "127.0.0.1",
        port: 0,
        attachments: { save: async () => "/unused", uploads },
        callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
      });
      servers.push(server);
      await server.start();
      await expect(server.dispose()).resolves.toBeUndefined();
      expect(disposeUploads).toHaveBeenCalledTimes(1);
      await server.dispose();
      expect(disposeUploads).toHaveBeenCalledTimes(1);
    });
  });

  it("drops websocket clients when outbound sends fail", async () => {
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(server);
    const info = await server.start();
    const { ws, ready } = await openPairedSocket(info);
    expect(ready).toMatchObject({ type: "ready", seq: 0 });

    const clients = (server as unknown as { clients: Map<WebSocket, unknown> }).clients;
    const serverSocket = [...clients.keys()][0];
    expect(serverSocket).toBeDefined();
    const closed = new Promise<void>((resolve) => {
      ws.once("close", () => resolve());
    });
    serverSocket!.send = (() => {
      throw new Error("send failed");
    }) as WebSocket["send"];
    const terminate = vi.spyOn(serverSocket!, "terminate");

    expect(() =>
      server.publishSupervisorEvent({
        type: "thread-state",
        threadId: "thread-1",
        status: "idle",
        attention: "none",
        canResumeWithConfig: false,
      }),
    ).not.toThrow();
    expect(terminate).toHaveBeenCalled();
    expect(clients.has(serverSocket!)).toBe(false);
    await closed;
  });

  it("publishes aggregate terminal and runtime interests for connected clients", async () => {
    const onEventInterestsChanged =
      vi.fn<NonNullable<RemoteAccessServerOptions["onEventInterestsChanged"]>>();
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      onEventInterestsChanged,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:read", "terminal:read"]);
    const ticket = await issueWebSocketTicket(info, token);
    const url = new URL("/ws", info.wsBaseUrl);
    url.searchParams.set("ticket", ticket);
    url.searchParams.set("threadItemInterests", JSON.stringify(["chat-1"]));
    const ws = new WebSocket(url);
    const next = createWsReader(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    await next();

    await vi.waitFor(() =>
      expect(onEventInterestsChanged).toHaveBeenLastCalledWith({
        terminalThreadIds: [],
        runtimeThreadIds: ["chat-1"],
        allRuntimeEvents: false,
      }),
    );

    ws.send(JSON.stringify({ type: "terminal-watch", id: "terminal-1" }));
    await vi.waitFor(() =>
      expect(onEventInterestsChanged).toHaveBeenLastCalledWith({
        terminalThreadIds: ["terminal-1"],
        runtimeThreadIds: ["chat-1"],
        allRuntimeEvents: false,
      }),
    );

    ws.send(JSON.stringify({ type: "thread-item-interests", threadIds: ["chat-2"] }));
    await vi.waitFor(() =>
      expect(onEventInterestsChanged).toHaveBeenLastCalledWith({
        terminalThreadIds: ["terminal-1"],
        runtimeThreadIds: ["chat-2"],
        allRuntimeEvents: false,
      }),
    );

    ws.close();
    await vi.waitFor(() =>
      expect(onEventInterestsChanged).toHaveBeenLastCalledWith({
        terminalThreadIds: [],
        runtimeThreadIds: [],
        allRuntimeEvents: false,
      }),
    );
  });

  it("scopes transcript content per connection without breaking approvals or replay", async () => {
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      ownsSupervisorPersistence: false,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(server);
    const info = await server.start();

    // One client watches thread-A; the other never declares interests at all,
    // standing in for an older client that must keep receiving everything. Both
    // ride one access token because a pairing credential is single-use.
    const token = await issueAccessToken(info, ["session:read"]);
    const openSocket = async (options?: {
      readonly lastSeenSeq?: number;
      readonly threadItemInterests?: readonly string[];
    }) => {
      const ticket = await issueWebSocketTicket(info, token);
      const url = new URL("/ws", info.wsBaseUrl);
      url.searchParams.set("ticket", ticket);
      if (options?.lastSeenSeq !== undefined) {
        url.searchParams.set("lastSeenSeq", String(options.lastSeenSeq));
      }
      if (options?.threadItemInterests) {
        url.searchParams.set("threadItemInterests", JSON.stringify(options.threadItemInterests));
      }
      const ws = new WebSocket(url);
      // Reader before `open`: `ready` can arrive in the same tick.
      const next = createWsReader(ws);
      await new Promise<void>((resolve, reject) => {
        ws.once("open", resolve);
        ws.once("error", reject);
      });
      const ready = await next();
      expect(ready).toMatchObject({ type: "ready" });
      return { ws, next, ready };
    };
    const watcher = await openSocket();
    const legacy = await openSocket();
    const watcherNext = watcher.next;
    const legacyNext = legacy.next;
    watcher.ws.send(JSON.stringify({ type: "thread-item-interests", threadIds: ["thread-A"] }));
    await vi.waitFor(() => {
      const interests = (server as unknown as { itemInterests: Map<unknown, ReadonlySet<string>> })
        .itemInterests;
      expect(interests.size).toBe(1);
    });

    const itemEventFor = (threadId: string) =>
      ({
        type: "thread-runtime-event",
        threadId,
        event: {
          type: "item.completed",
          threadId,
          itemId: `${threadId}-item`,
          payload: { name: "bash", result: "R".repeat(5_000) },
        },
      }) as const;

    // Content for the watched thread arrives intact.
    server.publishSupervisorEvent(itemEventFor("thread-A"));
    const watchedFrame = (await watcherNext()) as {
      seq: number;
      event: { event: { payload: { result: string } } };
    };
    expect(watchedFrame.seq).toBe(1);
    expect(watchedFrame.event.event.payload.result).toHaveLength(5_000);
    expect(await legacyNext()).toMatchObject({ seq: 1 });

    // Content for an unwatched thread is emptied for the watcher...
    server.publishSupervisorEvent(itemEventFor("thread-B"));
    const scoped = (await watcherNext()) as {
      seq: number;
      event: { type: string; threadId: string; events: unknown[] };
    };
    expect(scoped.seq).toBe(2);
    expect(scoped.event).toEqual({
      type: "thread-runtime-events",
      threadId: "thread-B",
      events: [],
    });
    // ...while the client that never declared interests still gets it in full.
    const legacyFrame = (await legacyNext()) as {
      seq: number;
      event: { event: { payload: { result: string } } };
    };
    expect(legacyFrame.seq).toBe(2);
    expect(legacyFrame.event.event.payload.result).toHaveLength(5_000);

    // A permission request on an UNWATCHED thread must still reach the watcher,
    // or a background thread would block on an approval nobody can see.
    server.publishSupervisorEvent({
      type: "thread-runtime-event",
      threadId: "thread-B",
      event: {
        type: "request.opened",
        threadId: "thread-B",
        requestId: "req-1",
        requestType: "tool_call_approval",
        payload: { summary: "Allow this tool?" },
      },
    });
    expect(await watcherNext()).toMatchObject({
      seq: 3,
      event: { event: { type: "request.opened", requestId: "req-1" } },
    });

    // Every seq was delivered to both clients, so the replay contiguity check
    // still holds and neither client is forced into a spurious resync.
    const buffer = (server as unknown as { eventBuffer: unknown[] }).eventBuffer;
    expect(buffer).toHaveLength(3);

    const replay = await openSocket({ lastSeenSeq: 0, threadItemInterests: ["thread-A"] });
    expect(replay.ready).toMatchObject({ type: "ready", seq: 3 });
    expect(await replay.next()).toMatchObject({
      type: "event",
      seq: 1,
      event: { threadId: "thread-A", event: { payload: { result: expect.any(String) } } },
    });
    expect(await replay.next()).toEqual({
      type: "event",
      seq: 2,
      // The V6 event envelope names its delivery space on every frame.
      space: "loopback",
      omittedRuntimeThreadIds: ["thread-B"],
      event: { type: "thread-runtime-events", threadId: "thread-B", events: [] },
    });
    expect(await replay.next()).toMatchObject({
      type: "event",
      seq: 3,
      event: { event: { type: "request.opened", requestId: "req-1" } },
    });
    replay.ws.close();
  });

  it("replaces inline images with references on the live event stream", async () => {
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      ownsSupervisorPersistence: false,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(server);
    const info = await server.start();
    const { ws, ready } = await openPairedSocket(info);
    expect(ready).toMatchObject({ type: "ready", seq: 0 });
    const nextMessage = createWsReader(ws);

    const clients = (server as unknown as { clients: Map<WebSocket, unknown> }).clients;
    const serverSocket = [...clients.keys()][0];

    // 3 MB of inline PNG, prefixed with a real 1x1 PNG header so the host can
    // read its intrinsic size. Before the projection this rode the socket in full
    // and was the dominant source of remote traffic.
    const pngHeader =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AABAwMDAwMDAAAAP//AwABAAEAAQABAAEA";
    const inline = `data:image/png;base64,${pngHeader}${"A".repeat(3_000_000)}`;
    server.publishSupervisorEvent({
      type: "thread-runtime-event",
      threadId: "thread-1",
      event: {
        type: "item.completed",
        threadId: "thread-1",
        itemId: "image_view-1",
        payload: { name: "imageView", status: "success", images: [inline] },
      },
    });

    const message = (await nextMessage()) as {
      type: string;
      event: { event: { payload: { images: unknown[]; name: string } } };
    };
    expect(message.type).toBe("event");
    const payload = message.event.event.payload;
    const ref = readRemoteImageRef(payload.images[0]);
    expect(ref).toMatchObject({
      threadId: "thread-1",
      itemId: "image_view-1",
      path: ["images", 0],
      mime: "image/png",
    });
    // Intrinsic size rides along even on the LIVE path, so a streaming image
    // lands in a slot the timeline already reserved instead of shoving the
    // transcript down when its bytes arrive.
    expect(ref?.width).toBe(1);
    expect(ref?.height).toBe(1);
    expect(payload.name).toBe("imageView");
    // The frame is now tiny, so the size cap never had to withhold anything.
    expect(JSON.stringify(message).length).toBeLessThan(4000);
    expect(clients.has(serverSocket!)).toBe(true);
  });

  it("gzips and revalidates the shell snapshot", async () => {
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:read"]);

    const first = await fetch(new URL("/api/snapshot", info.httpBaseUrl), {
      headers: { authorization: `Bearer ${token}`, "accept-encoding": "gzip" },
    });
    expect(first.status).toBe(200);
    expect(first.headers.get("vary")).toBe("Origin, Accept-Encoding, Authorization");
    const etag = first.headers.get("etag");
    expect(etag).toBeTruthy();
    // The snapshot still parses through the transparent gzip decode.
    await expect(first.json()).resolves.toMatchObject({ threads: expect.any(Array) });

    // Unchanged content revalidates to a bodyless 304 instead of resending the
    // whole snapshot — this is the refetch-on-every-status-event path.
    const second = await fetch(new URL("/api/snapshot", info.httpBaseUrl), {
      headers: {
        authorization: `Bearer ${token}`,
        "accept-encoding": "gzip",
        "if-none-match": etag!,
        origin: "http://localhost:3100",
      },
    });
    expect(second.status).toBe(304);
    expect(second.headers.get("vary")).toBe("Origin, Accept-Encoding, Authorization");
    expect(second.headers.get("access-control-allow-origin")).toBe("http://localhost:3100");
    expect(await second.text()).toBe("");

    // A stale tag from a different body must not be honored.
    const third = await fetch(new URL("/api/snapshot", info.httpBaseUrl), {
      headers: { authorization: `Bearer ${token}`, "if-none-match": '"stale-tag"' },
    });
    expect(third.status).toBe(200);
    await third.arrayBuffer();
  });

  it("keeps clients connected when a runtime event exceeds the outbound budget", async () => {
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      ownsSupervisorPersistence: false,
      maxWebSocketOutboundBufferBytes: 200_000,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(server);
    const info = await server.start();
    const { ws, ready } = await openPairedSocket(info);
    expect(ready).toMatchObject({ type: "ready", seq: 0 });
    const nextMessage = createWsReader(ws);

    const clients = (server as unknown as { clients: Map<WebSocket, unknown> }).clients;
    const serverSocket = [...clients.keys()][0];
    expect(serverSocket).toBeDefined();

    // A 400 KB tool result against a 200 KB socket budget: before the size guard
    // this terminated every connected client. Inline images take the lossless
    // reference path instead (covered separately), so this exercises the cap with
    // the payload shape that genuinely cannot be referenced — bulk text.
    server.publishSupervisorEvent({
      type: "thread-runtime-event",
      threadId: "thread-1",
      event: {
        type: "item.completed",
        threadId: "thread-1",
        itemId: "tool_call-1",
        payload: {
          name: "bash",
          args: { command: "cat huge.log" },
          status: "success",
          result: "R".repeat(400_000),
        },
      },
    });

    const message = (await nextMessage()) as {
      type: string;
      seq: number;
      event: { event: { payload: Record<string, unknown> } };
    };
    expect(message.type).toBe("event");
    expect(message.seq).toBe(1);
    // Descriptive fields survive; only the bulk field is withheld.
    const payload = message.event.event.payload;
    expect(payload.name).toBe("bash");
    expect(payload.args).toEqual({ command: "cat huge.log" });
    expect(isRemoteOmittedField(payload.result)).toBe(true);

    // The client is still connected and still on the live stream.
    expect(clients.has(serverSocket!)).toBe(true);
    expect(ws.readyState).toBe(WebSocket.OPEN);

    server.publishSupervisorEvent({
      type: "thread-state",
      threadId: "thread-1",
      status: "idle",
      attention: "none",
      canResumeWithConfig: false,
    });
    expect(await nextMessage()).toMatchObject({ type: "event", seq: 2 });
    expect(clients.has(serverSocket!)).toBe(true);
  });

  it("asks clients to resync when an event cannot be shrunk to fit", async () => {
    const onOversizedEventDropped =
      vi.fn<NonNullable<RemoteAccessServerOptions["onOversizedEventDropped"]>>();
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      ownsSupervisorPersistence: false,
      maxWebSocketOutboundBufferBytes: 200_000,
      onOversizedEventDropped,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(server);
    const info = await server.start();
    const { ws, ready } = await openPairedSocket(info);
    expect(ready).toMatchObject({ type: "ready", seq: 0 });
    const nextMessage = createWsReader(ws);

    const clients = (server as unknown as { clients: Map<WebSocket, unknown> }).clients;
    const serverSocket = [...clients.keys()][0];

    // `remote-git-state` carries no runtime payload the guard can strip, so an
    // oversized patch must degrade to a resync rather than a disconnect.
    server.publishSupervisorEvent({
      type: "remote-git-state",
      patch: { revision: 1, pullRequests: { pr: { diff: "d".repeat(300_000) } } } as never,
    });

    expect(await nextMessage()).toMatchObject({ type: "resync-required", seq: 1 });
    expect(onOversizedEventDropped).toHaveBeenCalledWith(
      expect.objectContaining({ type: "remote-git-state" }),
    );
    expect(clients.has(serverSocket!)).toBe(true);
    expect(ws.readyState).toBe(WebSocket.OPEN);

    // The undeliverable event is not buffered, so a client reconnecting from an
    // older cursor is told to resync instead of being fed it again.
    const eventBuffer = (server as unknown as { eventBuffer: unknown[] }).eventBuffer;
    expect(eventBuffer).toHaveLength(0);
  });

  it("drops websocket clients before outbound buffers grow without bound", async () => {
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      maxWebSocketOutboundBufferBytes: 64,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(server);
    const info = await server.start();
    const { ws, ready } = await openPairedSocket(info);
    expect(ready).toMatchObject({ type: "ready", seq: 0 });

    const clients = (server as unknown as { clients: Map<WebSocket, unknown> }).clients;
    const serverSocket = [...clients.keys()][0];
    expect(serverSocket).toBeDefined();
    const terminate = vi.spyOn(serverSocket!, "terminate");
    const closed = new Promise<void>((resolve) => {
      ws.once("close", () => resolve());
    });

    server.publishSupervisorEvent({
      type: "thread-state",
      threadId: "thread-with-a-long-id-that-makes-the-event-frame-exceed-the-test-limit",
      status: "idle",
      attention: "none",
      canResumeWithConfig: false,
    });

    expect(terminate).toHaveBeenCalled();
    expect(clients.has(serverSocket!)).toBe(false);
    await closed;
  });

  it("closes clients that exceed the inbound websocket payload limit", async () => {
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      maxWebSocketPayloadBytes: 64,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(server);
    const info = await server.start();
    const { ws, ready } = await openPairedSocket(info);
    expect(ready).toMatchObject({ type: "ready", seq: 0 });

    ws.send(JSON.stringify({ type: "ping", id: "x".repeat(128) }));

    await expect(waitWsClose(ws)).resolves.toMatchObject({ code: 1009 });
  });

  it("closes websocket clients when their access session expires", async () => {
    const authStore = new RemoteAuthStore();
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      authStore,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(server);
    const info = await server.start();
    const pairing = authStore.issuePairingCredential({ scopes: ["session:read"] });
    const token = authStore.exchangePairingCredential({
      credential: pairing.credential,
      ttlMs: 250,
    });
    const ticket = authStore.issueWebSocketTicket({
      accessToken: token.accessToken,
      ttlMs: 5_000,
    });

    const wsUrl = new URL("/ws", info.wsBaseUrl);
    wsUrl.searchParams.set("ticket", ticket.ticket);
    const ws = new WebSocket(wsUrl);
    const readyPromise = readWsMessage(ws);
    const closePromise = waitWsClose(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });

    await expect(readyPromise).resolves.toMatchObject({ type: "ready", seq: 0 });
    await expect(closePromise).resolves.toEqual({
      code: 1008,
      reason: "Remote access session expired",
    });
  });

  it("keeps a websocket open when its session is refreshed before the deadline", async () => {
    const authStore = new RemoteAuthStore();
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      authStore,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(server);
    const info = await server.start();
    const pairing = authStore.issuePairingCredential({ scopes: ["session:read"] });
    const token = authStore.exchangePairingCredential({
      credential: pairing.credential,
      ttlMs: 750,
    });
    const ticket = authStore.issueWebSocketTicket({
      accessToken: token.accessToken,
      ttlMs: 5_000,
    });

    const wsUrl = new URL("/ws", info.wsBaseUrl);
    wsUrl.searchParams.set("ticket", ticket.ticket);
    const ws = new WebSocket(wsUrl);
    const readyPromise = readWsMessage(ws);
    const closePromise = waitWsClose(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    await expect(readyPromise).resolves.toMatchObject({ type: "ready", seq: 0 });

    // The session outlives the expiry captured when the ticket was consumed:
    // the renewal of the SAME session moves its access deadline out.
    const refreshed = authStore.refreshAccessToken({
      refreshToken: token.refreshToken!,
      accessTtlMs: 1_500,
    });
    expect(refreshed.sessionId).toBe(token.sessionId);
    // Wait until the ORIGINAL deadline (captured at ticket consumption) is
    // already behind us, so the pong proves the socket follows the renewal.
    await new Promise((resolve) =>
      setTimeout(resolve, Math.max(0, Date.parse(token.expiresAt) + 150 - Date.now())),
    );

    const pongPromise = readWsMessage(ws);
    ws.send(JSON.stringify({ type: "ping", id: "after-refresh" }));
    await expect(pongPromise).resolves.toMatchObject({ type: "pong", id: "after-refresh" });
    expect(
      server.listAccessSessions().find((session) => session.id === token.sessionId)?.connected,
    ).toBe(true);

    // The socket still closes at the RENEWED deadline, not forever.
    await expect(closePromise).resolves.toEqual({
      code: 1008,
      reason: "Remote access session expired",
    });
  });

  it("returns valid JSON after starting a remote terminal shell", async () => {
    const callSupervisor = vi.fn<RemoteAccessServerOptions["callSupervisor"]>(
      async () => undefined as never,
    );
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor,
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["terminal:operate"]);
    const payload = {
      shellId: "shell:test",
      projectLocation: { kind: "posix", path: "/repo" },
      initialSize: { cols: 80, rows: 24 },
    };

    const response = await fetch(new URL("/api/terminal/start", info.httpBaseUrl), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
      },

      body: JSON.stringify(payload),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true });
    expect(callSupervisor).toHaveBeenCalledWith("startShell", payload);
  });

  it("terminates half-open websocket clients that do not pong", async () => {
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      webSocketHeartbeatIntervalMs: 20,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:read"]);
    const ticket = await issueWebSocketTicket(info, token);
    const socket = await openRawWebSocket(info, ticket);

    const closed = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Socket stayed open")), 1_000);
      socket.once("close", () => {
        clearTimeout(timeout);
        resolve();
      });
      socket.once("error", (error) => {
        clearTimeout(timeout);
        reject(error);
      });
    });

    await expect(closed).resolves.toBeUndefined();
  });

  it("limits CORS to trusted origins", async () => {
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      pairingAppUrl: "https://mobile.poracode.test/app",
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(server);
    const info = await server.start();
    const descriptorUrl = new URL("/.well-known/poracode/environment", info.httpBaseUrl);

    const hostedResponse = await fetch(descriptorUrl, {
      headers: { origin: "https://mobile.poracode.test" },
    });
    expect(hostedResponse.status).toBe(200);
    expect(hostedResponse.headers.get("access-control-allow-origin")).toBe(
      "https://mobile.poracode.test",
    );

    const nativeResponse = await fetch(descriptorUrl, {
      headers: { origin: "capacitor://localhost" },
    });
    expect(nativeResponse.status).toBe(200);
    expect(nativeResponse.headers.get("access-control-allow-origin")).toBe("capacitor://localhost");

    const blockedResponse = await fetch(descriptorUrl, {
      headers: { origin: "https://evil.example" },
    });
    expect(blockedResponse.status).toBe(403);
    await expect(blockedResponse.json()).resolves.toMatchObject({
      error: { code: "origin_not_allowed" },
    });
  });

  it("trusts loopback PWA origins in development and production", async () => {
    // The Vite-served canonical browser app pairs without an explicit
    // pairingAppUrl/trustedCorsOrigins entry.
    const devServer = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-dev", label: "Dev Desktop" },
      isDev: true,
      host: "127.0.0.1",
      port: 0,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(devServer);
    const devInfo = await devServer.start();
    const devDescriptorUrl = new URL("/.well-known/poracode/environment", devInfo.httpBaseUrl);
    const devResponse = await fetch(devDescriptorUrl, {
      headers: { origin: "http://localhost:3100" },
    });
    expect(devResponse.status).toBe(200);
    expect(devResponse.headers.get("access-control-allow-origin")).toBe("http://localhost:3100");

    // The same localhost app can pair with a packaged/headless app. The app can
    // be on another machine; authentication still requires its pairing token.
    const prodServer = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-prod", label: "Prod Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(prodServer);
    const prodInfo = await prodServer.start();
    const prodResponse = await fetch(
      new URL("/.well-known/poracode/environment", prodInfo.httpBaseUrl),
      { headers: { origin: "http://127.0.0.1:3100" } },
    );
    expect(prodResponse.status).toBe(200);
    expect(prodResponse.headers.get("access-control-allow-origin")).toBe("http://127.0.0.1:3100");

    const prodPreflight = await fetch(new URL("/api/auth/token", prodInfo.httpBaseUrl), {
      method: "OPTIONS",
      headers: {
        origin: "http://localhost:3100",
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type",
      },
    });
    expect(prodPreflight.status).toBe(204);
    expect(prodPreflight.headers.get("access-control-allow-origin")).toBe("http://localhost:3100");
    expect(prodPreflight.headers.get("access-control-max-age")).toBe("600");
    const deniedPreflight = await fetch(new URL("/api/snapshot", prodInfo.httpBaseUrl), {
      method: "OPTIONS",
      headers: { origin: "https://untrusted.example", "access-control-request-method": "GET" },
    });
    expect(deniedPreflight.status).toBe(403);
    expect(deniedPreflight.headers.get("access-control-max-age")).toBeNull();
    // Preflight caching never authorizes the actual request.
    const unauthenticated = await fetch(new URL("/api/snapshot", prodInfo.httpBaseUrl), {
      headers: { origin: "http://localhost:3100" },
    });
    expect(unauthenticated.status).toBe(401);
  });

  it("advertises a full advertisedBaseUrl over host/port (https → wss)", async () => {
    // The wildcard bind host requires the plaintext-LAN acknowledgement (Gate
    // 6 item 4.1); this test exercises advertised-URL precedence only, so it
    // acknowledges explicitly.
    process.env.PORACODE_ALLOW_PLAINTEXT_LAN = "1";
    try {
      const server = createTestServer({
        truncateThreadRuntime: () => {},
        appVersion: "1.0.0",
        identity: { desktopId: "desktop-test", label: "Test Desktop" },
        host: "0.0.0.0",
        port: 0,
        advertisedHost: "192.168.1.5",
        advertisedBaseUrl: "https://my-machine.tailnet-1234.ts.net",
        tailscaleHttpBaseUrl: "https://my-machine.tailnet-1234.ts.net",
        callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
      });
      servers.push(server);
      const info = await server.start();
      expect(info.httpBaseUrl).toBe("https://my-machine.tailnet-1234.ts.net/");
      expect(info.localHttpBaseUrl).toMatch(/^http:\/\/192\.168\.1\.5:\d+$/);
      expect(info.tailscaleHttpBaseUrl).toBe("https://my-machine.tailnet-1234.ts.net");
      expect(info.wsBaseUrl).toBe("wss://my-machine.tailnet-1234.ts.net/");
      const pairingUrl = new URL(info.pairingUrl);
      expect(pairingUrl.origin).toBe("https://my-machine.tailnet-1234.ts.net");
      expect(pairingUrl.pathname).toBe("/");
    } finally {
      delete process.env.PORACODE_ALLOW_PLAINTEXT_LAN;
    }
  });

  it("refuses to start a plaintext all-interfaces bind without the acknowledgement", async () => {
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "0.0.0.0",
      port: 0,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(server);
    // Gate 6 item 4.1: enforced at the server even when the host was supplied
    // programmatically, not only at config resolution.
    await expect(server.start()).rejects.toThrow(/PORACODE_ALLOW_PLAINTEXT_LAN=1/);

    // The same bind starts once acknowledged, and the wildcard local base
    // still advertises loopback.
    process.env.PORACODE_ALLOW_PLAINTEXT_LAN = "1";
    try {
      const info = await server.start();
      expect(info.localHttpBaseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    } finally {
      delete process.env.PORACODE_ALLOW_PLAINTEXT_LAN;
    }
  });

  it("trusts the advertisedBaseUrl origin for CORS", async () => {
    const port = await getFreePort();
    const advertised = "https://tunnel.example.com";
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port,
      advertisedBaseUrl: advertised,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(server);
    await server.start();
    const localUrl = new URL("/.well-known/poracode/environment", `http://127.0.0.1:${port}/`);

    const allowed = await fetch(localUrl, { headers: { origin: advertised } });
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get("access-control-allow-origin")).toBe(advertised);

    const blocked = await fetch(localUrl, { headers: { origin: "https://evil.example" } });
    expect(blocked.status).toBe(403);
    await expect(blocked.json()).resolves.toMatchObject({ error: { code: "origin_not_allowed" } });
  });

  it("rejects disallowed websocket origins without consuming one-use tickets and accepts allowed origins", async () => {
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      pairingAppUrl: "https://mobile.poracode.test/app",
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:read"]);
    const ticket = await issueWebSocketTicket(info, token);
    const wsUrl = new URL("/ws", info.wsBaseUrl);
    wsUrl.searchParams.set("ticket", ticket);

    const expectRejectedUpgrade = (origin: string, timeoutMessage: string) =>
      new Promise<number>((resolve, reject) => {
        const rejected = new WebSocket(wsUrl, { headers: { Origin: origin } });
        const timeout = setTimeout(() => reject(new Error(timeoutMessage)), 5_000);
        rejected.once("unexpected-response", (_request, response) => {
          clearTimeout(timeout);
          resolve(response.statusCode ?? 0);
          rejected.close();
        });
        rejected.once("open", () => {
          clearTimeout(timeout);
          reject(new Error(`Unexpected websocket connection for ${origin}`));
        });
        rejected.once("error", (error) => {
          clearTimeout(timeout);
          reject(error);
        });
      });

    await expect(
      expectRejectedUpgrade(
        "https://evil.example",
        "Timed out waiting for disallowed websocket origin rejection",
      ),
    ).resolves.toBe(403);

    const socket = new WebSocket(wsUrl, { headers: { Origin: "https://mobile.poracode.test" } });
    const ready = readWsMessage(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    await expect(ready).resolves.toMatchObject({ type: "ready" });
    socket.close();

    await expect(
      expectRejectedUpgrade(
        "https://mobile.poracode.test",
        "Timed out waiting for websocket replay rejection",
      ),
    ).resolves.toBe(401);

    for (const blockedHttpOrigin of ["file://", "null"]) {
      const httpResponse = await fetch(new URL("/healthz", info.httpBaseUrl), {
        headers: { origin: blockedHttpOrigin },
      });
      expect(httpResponse.status).toBe(403);
      await expect(httpResponse.json()).resolves.toMatchObject({
        error: { code: "origin_not_allowed" },
      });
    }

    const fileOriginTicket = await issueWebSocketTicket(info, token);
    const fileOriginWsUrl = new URL("/ws", info.wsBaseUrl);
    fileOriginWsUrl.searchParams.set("ticket", fileOriginTicket);
    const expectRejectedFileUrlUpgrade = (origin: string) =>
      new Promise<number>((resolve, reject) => {
        const rejected = new WebSocket(fileOriginWsUrl, { headers: { Origin: origin } });
        const timeout = setTimeout(
          () => reject(new Error(`Timed out waiting for ${origin} rejection`)),
          5_000,
        );
        rejected.once("unexpected-response", (_request, response) => {
          clearTimeout(timeout);
          resolve(response.statusCode ?? 0);
          rejected.close();
        });
        rejected.once("open", () => {
          clearTimeout(timeout);
          reject(new Error(`Unexpected websocket connection for ${origin}`));
        });
        rejected.once("error", (error) => {
          clearTimeout(timeout);
          reject(error);
        });
      });

    for (const rejectedOrigin of ["null", "file:///etc/passwd"]) {
      await expect(expectRejectedFileUrlUpgrade(rejectedOrigin)).resolves.toBe(403);
    }

    const electronSocket = new WebSocket(fileOriginWsUrl, { headers: { Origin: "file://" } });
    const electronReady = readWsMessage(electronSocket);
    await new Promise<void>((resolve, reject) => {
      electronSocket.once("open", resolve);
      electronSocket.once("error", reject);
    });
    await expect(electronReady).resolves.toMatchObject({ type: "ready" });
    electronSocket.close();
  });

  it("points dev pairing links at the canonical dev app origin", async () => {
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      devWebAppUrl: "http://192.168.1.20:3100/",
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(server);
    const info = await server.start();

    const startupPairing = new URL(info.pairingUrl);
    expect(startupPairing.origin).toBe("http://192.168.1.20:3100");
    expect(startupPairing.pathname).toBe("/");
    expect(startupPairing.searchParams.get("host")).toBe(info.httpBaseUrl);
    expect(new URLSearchParams(startupPairing.hash.slice(1)).get("token")).toMatch(/^lc_pair_/);

    const settingsPairing = new URL(await server.issuePairingUrl("Settings QR"));
    expect(settingsPairing.origin).toBe(startupPairing.origin);
    expect(settingsPairing.pathname).toBe("/");
    expect(settingsPairing.searchParams.get("host")).toBe(info.httpBaseUrl);
  });

  it("points production pairing links at the hosted Poracode app", async () => {
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      pairingAppUrl: "https://poracode.com",
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(server);
    const info = await server.start();

    const startupPairing = new URL(info.pairingUrl);
    expect(startupPairing.origin).toBe("https://poracode.com");
    expect(startupPairing.pathname).toBe("/");
    expect(startupPairing.searchParams.get("host")).toBe(info.httpBaseUrl);
    expect(new URLSearchParams(startupPairing.hash.slice(1)).get("token")).toMatch(/^lc_pair_/);

    const settingsPairing = new URL(await server.issuePairingUrl("Settings QR"));
    expect(settingsPairing.origin).toBe(startupPairing.origin);
    expect(settingsPairing.pathname).toBe("/");
    expect(settingsPairing.searchParams.get("host")).toBe(info.httpBaseUrl);
  });

  it("rejects an unauthenticated /api/git/call before parsing or the procedure allowlist", async () => {
    const callSupervisor = vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => {
      throw new Error("supervisor must not be reached for an unauthenticated call");
    });
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor,
    });
    servers.push(server);
    const info = await server.start();

    // A known-but-unauthenticated procedure and an unknown one must BOTH return
    // 401 — if the allowlist were checked before auth, the unknown one would
    // return 403, leaking which procedures exist to an unauthenticated caller.
    const unknown = await fetch(new URL("/api/git/call", info.httpBaseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ procedure: "definitelyNotAProcedure", payload: {} }),
    });
    const known = await fetch(new URL("/api/git/call", info.httpBaseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ procedure: "readProjectFile", payload: {} }),
    });

    expect(unknown.status).toBe(401);
    expect(known.status).toBe(401);
    expect(callSupervisor).not.toHaveBeenCalled();
  });

  it("allows paired clients to search, list, read, write, and mutate project files through the remote bridge", async () => {
    vi.mocked(dbGetProjects).mockReturnValue([
      createTestProject({ location: { kind: "posix", path: "/tmp/example" } }),
    ]);
    const callSupervisor = vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async (name) => {
      if (name === "searchProjectFiles") {
        return {
          entries: [{ path: "src/app.ts", name: "app.ts", type: "file" }],
          totalIndexed: 1,
        } as never;
      }
      if (name === "readAbsoluteFile") {
        return { status: "ready", modifiedAtMs: 1230, content: "export {};\n" } as never;
      }
      if (name === "writeProjectFile") {
        return { modifiedAtMs: 1234 } as never;
      }
      if (
        name === "createProjectEntry" ||
        name === "renameProjectEntry" ||
        name === "deleteProjectEntry"
      ) {
        return undefined as never;
      }
      return {
        directoryPath: "",
        entries: [{ path: "src", name: "src", type: "directory", hasChildren: true }],
      } as never;
    });
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor,
    });
    servers.push(server);
    const info = await server.start();
    // `readAbsoluteFile` reaches paths outside any project root, so it is gated
    // behind `projects:manage` (like `browseHostDirectory`); the other bridge
    // procedures here only need read/operate. `projects:manage` is part of the
    // standard scope set granted at pairing.
    const token = await issueAccessToken(info, [
      "session:read",
      "session:operate",
      "projects:manage",
    ]);

    const searchResponse = await fetch(new URL("/api/git/call", info.httpBaseUrl), {
      method: "POST",
      headers: {
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        procedure: "searchProjectFiles",
        payload: {
          projectLocation: { kind: "posix", path: "/tmp/example" },
          query: "app",
          limit: 20,
        },
      }),
    });

    expect(searchResponse.status).toBe(200);
    await expect(searchResponse.json()).resolves.toEqual({
      result: {
        entries: [{ path: "src/app.ts", name: "app.ts", type: "file" }],
        totalIndexed: 1,
      },
    });
    expect(callSupervisor).toHaveBeenCalledWith("searchProjectFiles", {
      projectLocation: { kind: "posix", path: "/tmp/example" },
      query: "app",
      limit: 20,
    });

    const listResponse = await fetch(new URL("/api/git/call", info.httpBaseUrl), {
      method: "POST",
      headers: {
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        procedure: "listProjectTree",
        payload: {
          projectLocation: { kind: "posix", path: "/tmp/example" },
          directoryPath: "",
        },
      }),
    });

    expect(listResponse.status).toBe(200);
    await expect(listResponse.json()).resolves.toEqual({
      result: {
        directoryPath: "",
        entries: [{ path: "src", name: "src", type: "directory", hasChildren: true }],
      },
    });
    expect(callSupervisor).toHaveBeenCalledWith("listProjectTree", {
      projectLocation: { kind: "posix", path: "/tmp/example" },
      directoryPath: "",
    });

    const readResponse = await fetch(new URL("/api/git/call", info.httpBaseUrl), {
      method: "POST",
      headers: {
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        procedure: "readAbsoluteFile",
        payload: {
          projectLocation: { kind: "posix", path: "/tmp/example" },
          absolutePath: "src/generated.ts",
        },
      }),
    });

    expect(readResponse.status).toBe(200);
    await expect(readResponse.json()).resolves.toEqual({
      result: { status: "ready", modifiedAtMs: 1230, content: "export {};\n" },
    });
    expect(callSupervisor).toHaveBeenCalledWith("readAbsoluteFile", {
      projectLocation: { kind: "posix", path: "/tmp/example" },
      absolutePath: "src/generated.ts",
    });

    const writeResponse = await fetch(new URL("/api/git/call", info.httpBaseUrl), {
      method: "POST",
      headers: {
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        procedure: "writeProjectFile",
        payload: {
          projectLocation: { kind: "posix", path: "/tmp/example" },
          path: "src/app.ts",
          content: "export {};\n",
          baseModifiedAtMs: 1000,
        },
      }),
    });

    expect(writeResponse.status).toBe(200);
    await expect(writeResponse.json()).resolves.toEqual({
      result: { modifiedAtMs: 1234 },
    });
    expect(callSupervisor).toHaveBeenCalledWith("writeProjectFile", {
      projectLocation: { kind: "posix", path: "/tmp/example" },
      path: "src/app.ts",
      content: "export {};\n",
      baseModifiedAtMs: 1000,
    });

    const createResponse = await fetch(new URL("/api/git/call", info.httpBaseUrl), {
      method: "POST",
      headers: {
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        procedure: "createProjectEntry",
        payload: {
          projectLocation: { kind: "posix", path: "/tmp/example" },
          path: "src/new.ts",
          type: "file",
        },
      }),
    });

    expect(createResponse.status).toBe(200);
    await expect(createResponse.json()).resolves.toEqual({});
    expect(callSupervisor).toHaveBeenCalledWith("createProjectEntry", {
      projectLocation: { kind: "posix", path: "/tmp/example" },
      path: "src/new.ts",
      type: "file",
    });

    const renameResponse = await fetch(new URL("/api/git/call", info.httpBaseUrl), {
      method: "POST",
      headers: {
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        procedure: "renameProjectEntry",
        payload: {
          projectLocation: { kind: "posix", path: "/tmp/example" },
          path: "src/new.ts",
          nextName: "renamed.ts",
        },
      }),
    });

    expect(renameResponse.status).toBe(200);
    await expect(renameResponse.json()).resolves.toEqual({});
    expect(callSupervisor).toHaveBeenCalledWith("renameProjectEntry", {
      projectLocation: { kind: "posix", path: "/tmp/example" },
      path: "src/new.ts",
      nextName: "renamed.ts",
    });

    const deleteResponse = await fetch(new URL("/api/git/call", info.httpBaseUrl), {
      method: "POST",
      headers: {
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        procedure: "deleteProjectEntry",
        payload: {
          projectLocation: { kind: "posix", path: "/tmp/example" },
          path: "src/renamed.ts",
        },
      }),
    });

    expect(deleteResponse.status).toBe(200);
    await expect(deleteResponse.json()).resolves.toEqual({});
    expect(callSupervisor).toHaveBeenCalledWith("deleteProjectEntry", {
      projectLocation: { kind: "posix", path: "/tmp/example" },
      path: "src/renamed.ts",
    });
  });

  it("rejects project entry mutations for unregistered caller-supplied roots", async () => {
    vi.mocked(dbGetProjects).mockReturnValue([createTestProject()]);
    const callSupervisor = vi.fn<RemoteAccessServerOptions["callSupervisor"]>();
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor,
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:operate"]);

    const response = await fetch(new URL("/api/git/call", info.httpBaseUrl), {
      method: "POST",
      headers: {
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        procedure: "deleteProjectEntry",
        payload: {
          projectLocation: { kind: "posix", path: "/arbitrary/host/path" },
          path: "secrets",
        },
      }),
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "project_location_not_registered" },
    });
    expect(callSupervisor).not.toHaveBeenCalled();
  });

  it("rejects readAbsoluteFile for tokens without projects:manage (arbitrary host file read)", async () => {
    const callSupervisor = vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => {
      throw new Error("supervisor should not be reached without projects:manage");
    });
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor,
    });
    servers.push(server);
    const info = await server.start();
    // A broad-but-not-management token: enough for project-relative reads, not
    // enough to read arbitrary absolute paths on the host.
    const token = await issueAccessToken(info, ["session:read", "session:operate"]);

    const response = await fetch(new URL("/api/git/call", info.httpBaseUrl), {
      method: "POST",
      headers: {
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        procedure: "readAbsoluteFile",
        payload: {
          projectLocation: { kind: "posix", path: "/tmp/example" },
          absolutePath: "/home/user/.ssh/id_rsa",
        },
      }),
    });

    expect(response.status).toBe(403);
    expect(callSupervisor).not.toHaveBeenCalled();
  });

  it("allows paired clients to subscribe to subagent overlay streams through the remote bridge", async () => {
    const callSupervisor = vi.fn<RemoteAccessServerOptions["callSupervisor"]>(
      async (name, payload) => {
        if (name === "subagentSubscribe") {
          return (
            "viewerId" in (payload as Record<string, unknown>)
              ? { history: [], leaseMs: 90_000 }
              : { history: [] }
          ) as never;
        }
        if (name === "subagentUnsubscribe") return undefined as never;
        throw new Error(`unexpected supervisor call: ${name}`);
      },
    );
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor,
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:read"]);

    const subscribeResponse = await fetch(new URL("/api/git/call", info.httpBaseUrl), {
      method: "POST",
      headers: {
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        procedure: "subagentSubscribe",
        payload: { threadId: "thread-1", parentItemId: "agent-1" },
      }),
    });

    expect(subscribeResponse.status).toBe(200);
    await expect(subscribeResponse.json()).resolves.toEqual({ result: { history: [] } });
    expect(callSupervisor).toHaveBeenCalledWith("subagentSubscribe", {
      threadId: "thread-1",
      parentItemId: "agent-1",
    });

    const viewerId = "11111111-1111-4111-8111-111111111111";
    const viewerResponse = await fetch(new URL("/api/git/call", info.httpBaseUrl), {
      method: "POST",
      headers: {
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        procedure: "subagentSubscribe",
        payload: { threadId: "thread-1", parentItemId: "agent-1", viewerId },
      }),
    });
    expect(viewerResponse.status).toBe(200);
    await expect(viewerResponse.json()).resolves.toEqual({
      result: { history: [], leaseMs: 90_000 },
    });
    expect(callSupervisor).toHaveBeenCalledWith("subagentSubscribe", {
      threadId: "thread-1",
      parentItemId: "agent-1",
      viewerId,
    });

    const unsubscribeResponse = await fetch(new URL("/api/git/call", info.httpBaseUrl), {
      method: "POST",
      headers: {
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        procedure: "subagentUnsubscribe",
        payload: { threadId: "thread-1", parentItemId: "agent-1" },
      }),
    });

    expect(unsubscribeResponse.status).toBe(200);
    await expect(unsubscribeResponse.json()).resolves.toEqual({});
    expect(callSupervisor).toHaveBeenCalledWith("subagentUnsubscribe", {
      threadId: "thread-1",
      parentItemId: "agent-1",
    });

    const scopedUnsubscribeResponse = await fetch(new URL("/api/git/call", info.httpBaseUrl), {
      method: "POST",
      headers: {
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        procedure: "subagentUnsubscribe",
        payload: { threadId: "thread-1", parentItemId: "agent-1", viewerId },
      }),
    });
    expect(scopedUnsubscribeResponse.status).toBe(200);
    await expect(scopedUnsubscribeResponse.json()).resolves.toEqual({});
    expect(callSupervisor).toHaveBeenCalledWith("subagentUnsubscribe", {
      threadId: "thread-1",
      parentItemId: "agent-1",
      viewerId,
    });
  });

  it("allows paired clients to poll workflow manifests through the remote bridge", async () => {
    vi.mocked(dbGetProjects).mockReturnValue([
      createTestProject({ location: { kind: "posix", path: "/tmp/example" } }),
    ]);
    const callSupervisor = vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async (name) => {
      if (name === "workflowGetRun") return { run: null } as never;
      throw new Error(`unexpected supervisor call: ${name}`);
    });
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor,
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:read"]);

    const response = await fetch(new URL("/api/git/call", info.httpBaseUrl), {
      method: "POST",
      headers: {
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        procedure: "workflowGetRun",
        payload: {
          manifestPath: "/tmp/poracode/workflows/wf_1.json",
          transcriptDir: "/tmp/poracode/subagents/workflows/wf_1",
          includeAgentChats: true,
          location: { kind: "posix", path: "/tmp/example" },
        },
      }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ result: { run: null } });
    expect(callSupervisor).toHaveBeenCalledWith("workflowGetRun", {
      manifestPath: "/tmp/poracode/workflows/wf_1.json",
      transcriptDir: "/tmp/poracode/subagents/workflows/wf_1",
      includeAgentChats: true,
      location: { kind: "posix", path: "/tmp/example" },
    });
  });

  it("allows paired clients to bulk-fetch pull requests through the remote bridge", async () => {
    vi.mocked(dbGetProjects).mockReturnValue([
      createTestProject({ location: { kind: "posix", path: "/tmp/example" } }),
    ]);
    const callSupervisor = vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async (name) => {
      if (name === "ghListPrs") return { prs: {} } as never;
      throw new Error(`unexpected supervisor call: ${name}`);
    });
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor,
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:read"]);

    const response = await fetch(new URL("/api/git/call", info.httpBaseUrl), {
      method: "POST",
      headers: {
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        procedure: "ghListPrs",
        payload: {
          projectLocation: { kind: "posix", path: "/tmp/example" },
        },
      }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ result: { prs: {} } });
    expect(callSupervisor).toHaveBeenCalledWith("ghListPrs", {
      projectLocation: { kind: "posix", path: "/tmp/example" },
    });
  });

  it("allows paired clients to list the global pull request rows", async () => {
    vi.mocked(dbGetProjects).mockReturnValue([
      createTestProject({ location: { kind: "posix", path: "/tmp/example" } }),
    ]);
    const callSupervisor = vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async (name) => {
      if (name === "ghListPullRequests") {
        return { pullRequests: [], viewerLogin: "remote-user" } as never;
      }
      throw new Error(`unexpected supervisor call: ${name}`);
    });
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor,
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:read"]);

    const response = await fetch(new URL("/api/git/call", info.httpBaseUrl), {
      method: "POST",
      headers: {
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        procedure: "ghListPullRequests",
        payload: {
          projectLocation: { kind: "posix", path: "/tmp/example" },
        },
      }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      result: { pullRequests: [], viewerLogin: "remote-user" },
    });
    expect(callSupervisor).toHaveBeenCalledWith("ghListPullRequests", {
      projectLocation: { kind: "posix", path: "/tmp/example" },
    });
  });

  it("rate limits pairing token exchange attempts", async () => {
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      tokenExchangeRateLimit: { maxAttempts: 1, windowMs: 60_000 },
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(server);
    const info = await server.start();
    const tokenUrl = new URL("/oauth/token", info.httpBaseUrl);
    const body = JSON.stringify({ grantType: "pairing-token", credential: "bad-token" });

    const firstResponse = await fetch(tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    expect(firstResponse.status).toBe(401);

    const secondResponse = await fetch(tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    expect(secondResponse.status).toBe(429);
    await expect(secondResponse.json()).resolves.toMatchObject({
      error: { code: "rate_limited" },
    });
  });

  it("keys the pairing rate limit per forwarded client behind a loopback relay hop", async () => {
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      tokenExchangeRateLimit: { maxAttempts: 1, windowMs: 60_000 },
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(server);
    const info = await server.start();
    const tokenUrl = new URL("/oauth/token", info.httpBaseUrl);
    const body = JSON.stringify({ grantType: "pairing-token", credential: "bad-token" });

    // Both requests arrive from loopback (as they would behind the relay) with
    // the hop marker, and carry distinct x-forwarded-for hops, so each gets
    // its own bucket and neither is throttled despite maxAttempts: 1.
    const deviceA = await fetch(tokenUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": "203.0.113.10",
        [RELAY_LOOPBACK_HOP_HEADER]: relayLoopbackHopSecret(),
      },
      body,
    });
    const deviceB = await fetch(tokenUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": "203.0.113.20",
        [RELAY_LOOPBACK_HOP_HEADER]: relayLoopbackHopSecret(),
      },
      body,
    });
    expect(deviceA.status).toBe(401);
    expect(deviceB.status).toBe(401);

    // A second attempt from device A (same forwarded hop + marker) is throttled.
    const deviceARetry = await fetch(tokenUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": "203.0.113.10",
        [RELAY_LOOPBACK_HOP_HEADER]: relayLoopbackHopSecret(),
      },
      body,
    });
    expect(deviceARetry.status).toBe(429);
  });

  it("ignores spoofed X-Forwarded-For on a loopback socket without the relay hop marker", async () => {
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      tokenExchangeRateLimit: { maxAttempts: 1, windowMs: 60_000 },
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(server);
    const info = await server.start();
    const tokenUrl = new URL("/oauth/token", info.httpBaseUrl);
    const body = JSON.stringify({ grantType: "pairing-token", credential: "bad-token" });

    const first = await fetch(tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.10" },
      body,
    });
    const spoofed = await fetch(tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.20" },
      body,
    });
    expect(first.status).toBe(401);
    expect(spoofed.status).toBe(429);
  });

  it("ignores a client-set hop marker plus rotating X-Forwarded-For on one budget", async () => {
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      tokenExchangeRateLimit: { maxAttempts: 1, windowMs: 60_000 },
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(server);
    const info = await server.start();
    const tokenUrl = new URL("/oauth/token", info.httpBaseUrl);
    const body = JSON.stringify({ grantType: "pairing-token", credential: "bad-token" });

    const first = await fetch(tokenUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": "203.0.113.10",
        [RELAY_LOOPBACK_HOP_HEADER]: "1",
      },
      body,
    });
    const rotated = await fetch(tokenUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": "203.0.113.20",
        [RELAY_LOOPBACK_HOP_HEADER]: "1",
      },
      body,
    });
    expect(first.status).toBe(401);
    expect(rotated.status).toBe(429);
  });

  it("honors X-Forwarded-For when the socket matches a trusted proxy (exact address and CIDR)", async () => {
    // The test client dials from loopback, so an exact `127.0.0.1` entry and a
    // `127.0.0.0/8` CIDR both match the socket: distinct forwarded hops get
    // distinct buckets (V6 A.6).
    for (const trustedProxies of [["127.0.0.1"], ["127.0.0.0/8"]]) {
      const server = createTestServer({
        truncateThreadRuntime: () => {},
        appVersion: "1.0.0",
        identity: { desktopId: "desktop-test", label: "Test Desktop" },
        host: "127.0.0.1",
        port: 0,
        trustedProxies,
        tokenExchangeRateLimit: { maxAttempts: 1, windowMs: 60_000 },
        callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
      });
      servers.push(server);
      const info = await server.start();
      const tokenUrl = new URL("/oauth/token", info.httpBaseUrl);
      const body = JSON.stringify({ grantType: "pairing-token", credential: "bad-token" });

      const first = await fetch(tokenUrl, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.10" },
        body,
      });
      const otherHop = await fetch(tokenUrl, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.20" },
        body,
      });
      expect(`${trustedProxies.join()} first ${first.status}`).toBe(
        `${trustedProxies.join()} first 401`,
      );
      expect(`${trustedProxies.join()} otherHop ${otherHop.status}`).toBe(
        `${trustedProxies.join()} otherHop 401`,
      );

      // The first forwarded hop's budget is now spent.
      const retry = await fetch(tokenUrl, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.10" },
        body,
      });
      expect(`${trustedProxies.join()} retry ${retry.status}`).toBe(
        `${trustedProxies.join()} retry 429`,
      );
    }
  });

  it("ignores X-Forwarded-For when no configured trusted proxy matches the socket", async () => {
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      trustedProxies: ["10.0.0.0/8"],
      tokenExchangeRateLimit: { maxAttempts: 1, windowMs: 60_000 },
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(server);
    const info = await server.start();
    const tokenUrl = new URL("/oauth/token", info.httpBaseUrl);
    const body = JSON.stringify({ grantType: "pairing-token", credential: "bad-token" });

    // The loopback socket matches no trusted entry, so rotating forwarded hops
    // share the one socket-address budget.
    const first = await fetch(tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.10" },
      body,
    });
    const rotated = await fetch(tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.20" },
      body,
    });
    expect(first.status).toBe(401);
    expect(rotated.status).toBe(429);
  });

  it("only buffers and broadcasts remotely-consumed supervisor events", async () => {
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(server);
    const info = await server.start();
    const { ws, ready } = await openPairedSocket(info);
    expect(ready).toMatchObject({ type: "ready", seq: 0 });

    // Chatty events no remote client consumes must not advance the seq or reach
    // the socket; the next consumed event should arrive at seq 1.
    server.publishSupervisorEvent({ type: "git-changed", projectId: "project-1" });
    server.publishSupervisorEvent({ type: "project-tree-changed", projectId: "project-1" });
    server.publishSupervisorEvent({ type: "lsp-message", sessionId: "lsp-1", message: {} });

    const consumed = {
      type: "thread-state",
      threadId: "thread-1",
      status: "idle",
      attention: "none",
      canResumeWithConfig: false,
    } satisfies SupervisorEvent;
    server.publishSupervisorEvent(consumed);

    expect(await readWsMessage(ws)).toMatchObject({ type: "event", seq: 1, event: consumed });
    ws.close();
  });

  it("forces a resync when a reconnecting client's cursor exceeds a reset stream", async () => {
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info);
    const ticket = await issueWebSocketTicket(info, token);

    // Fresh server is at seq 0; a client reconnecting with a higher cursor (its
    // desktop restarted, resetting seq) must be told to resync, not silently
    // left with stale state.
    const wsUrl = new URL("/ws", info.wsBaseUrl);
    wsUrl.searchParams.set("ticket", ticket);
    wsUrl.searchParams.set("lastSeenSeq", "42");
    const ws = new WebSocket(wsUrl);
    // `ready` and `resync-required` are sent back-to-back on connect, so collect
    // messages with a persistent listener rather than racing per-message reads.
    const messages: unknown[] = [];
    const gotResync = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Timed out waiting for resync")), 5_000);
      ws.on("message", (data: Buffer) => {
        messages.push(JSON.parse(data.toString()));
        if (messages.some((m) => (m as { type?: string }).type === "resync-required")) {
          clearTimeout(timeout);
          resolve();
        }
      });
      ws.once("error", (error) => {
        clearTimeout(timeout);
        reject(error);
      });
    });
    await gotResync;
    expect(messages).toEqual([
      expect.objectContaining({ type: "ready", seq: 0 }),
      expect.objectContaining({ type: "resync-required", seq: 0 }),
    ]);
    ws.close();
  });

  it("stops accepting websocket work immediately when an access session is revoked", async () => {
    const onEventInterestsChanged =
      vi.fn<NonNullable<RemoteAccessServerOptions["onEventInterestsChanged"]>>();
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      onEventInterestsChanged,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(server);
    const info = await server.start();
    const { ws } = await openPairedSocket(info);
    const serverSocket = [
      ...(server as unknown as { clients: Map<WebSocket, unknown> }).clients.keys(),
    ][0]!;
    const [session] = server.listAccessSessions();
    expect(session).toMatchObject({
      client: { label: "Test mobile", deviceType: "mobile" },
      scopes: ["session:read"],
    });

    const close = new Promise<{ code: number; reason: string }>((resolve) => {
      ws.once("close", (code, reason) => {
        resolve({ code, reason: reason.toString() });
      });
    });
    // Keep the close frame unread while the peer sends another valid message.
    // The server must withdraw authority before the close handshake finishes.
    ws.pause();
    expect(await server.revokeAccessSession(session!.id)).toBe(true);
    expect(serverSocket.readyState).toBe(WebSocket.CLOSING);
    onEventInterestsChanged.mockClear();
    try {
      const delivered = new Promise<void>((resolve) =>
        serverSocket.once("message", () => resolve()),
      );
      ws.send(JSON.stringify({ type: "thread-item-interests", threadIds: ["revoked-work"] }));
      await delivered;
      expect(onEventInterestsChanged).not.toHaveBeenCalled();
    } finally {
      ws.resume();
    }
    await expect(close).resolves.toMatchObject({
      code: 1008,
      reason: "Remote access session revoked",
    });
    expect(server.listAccessSessions()).toEqual([]);
    expect(await server.revokeAccessSession(session!.id)).toBe(false);
  });

  it("revokes the session family, closes live sockets, and audits refresh reuse", async () => {
    const events: Array<{ kind: string; sessionId?: string }> = [];
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      audit: {
        record: (event) => {
          events.push(event);
        },
        rotate: () => {},
      },
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(server);
    const info = await server.start();
    const pairing = new URL(info.pairingUrl);
    const credential = new URLSearchParams(pairing.hash.slice(1)).get("token");
    const tokenResponse = await fetch(new URL("/oauth/token", info.httpBaseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grantType: "pairing-token",
        credential,
        client: { label: "Reuse detector", deviceType: "desktop" },
      }),
    });
    expect(tokenResponse.status).toBe(200);
    const tokens = (await tokenResponse.json()) as {
      accessToken: string;
      refreshToken: string;
    };
    const ticketResponse = await fetch(new URL("/api/auth/websocket-ticket", info.httpBaseUrl), {
      method: "POST",
      headers: {
        authorization: `Bearer ${tokens.accessToken}`,
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
      },
    });
    const ticket = (await ticketResponse.json()) as { ticket: string };
    const wsUrl = new URL("/ws", info.wsBaseUrl);
    wsUrl.searchParams.set("ticket", ticket.ticket);
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    const closed = new Promise<{ code: number }>((resolve) => {
      ws.once("close", (code) => resolve({ code }));
    });

    const rotated = await fetch(new URL("/oauth/token", info.httpBaseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grantType: "refresh_token",
        refreshToken: tokens.refreshToken,
      }),
    });
    expect(rotated.status).toBe(200);
    // The client received the new pair and used it, so the old token is spent.
    const rotatedTokens = (await rotated.json()) as { accessToken: string };
    const used = await fetch(new URL("/api/auth/websocket-ticket", info.httpBaseUrl), {
      method: "POST",
      headers: { authorization: `Bearer ${rotatedTokens.accessToken}` },
    });
    expect(used.status).toBe(200);

    const replay = await fetch(new URL("/oauth/token", info.httpBaseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grantType: "refresh_token",
        refreshToken: tokens.refreshToken,
      }),
    });
    expect(replay.status).toBe(401);
    await expect(replay.json()).resolves.toMatchObject({
      error: { code: "refresh_token_reused" },
    });
    await expect(closed).resolves.toMatchObject({ code: 1008 });
    expect(events.map((event) => event.kind)).toContain("refresh_reuse");
    expect(server.listAccessSessions()).toEqual([]);
    ws.close();
  });

  it("starts remote threads durably before notifying the renderer", async () => {
    const project = createTestProject();
    const mcpSnapshot: ReturnType<
      NonNullable<RemoteAccessServerOptions["resolveMcpLaunchSnapshot"]>
    > = {
      mcpServers: [
        {
          id: "workspace-memory",
          name: "workspace-memory",
          description: "",
          enabled: true,
          timeoutMs: 30_000,
          transport: { type: "stdio", command: "memory-server", args: [], env: {} },
        },
      ],
      disabledBuiltInMcpServerIds: ["browser"],
    };
    vi.mocked(dbGetProjects).mockReturnValue([project]);
    const db = mockThreadDb();
    const dispatched: unknown[] = [];
    const callSupervisor = vi.fn<RemoteAccessServerOptions["callSupervisor"]>(
      async () => ({ threadId: "thread-remote" }) as never,
    );
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor,
      resolveMcpLaunchSnapshot: () => mcpSnapshot,
      dispatchThreadCommand: (command) => {
        dispatched.push(command);
        return true;
      },
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:read", "session:operate"]);

    const response = await fetch(new URL("/api/threads/thread-remote/command", info.httpBaseUrl), {
      method: "POST",
      headers: {
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        kind: "start",
        projectId: "project-1",
        agentKind: "codex",
        config: { model: "gpt-5" },
        prompt: "",
        presentationMode: "terminal",
        userMessageItemId: "user-optimistic",
      }),
    });

    expect(response.status).toBe(200);
    expect(db.threads()).toHaveLength(1);
    expect(db.threads()[0]).toMatchObject({
      id: "thread-remote",
      projectId: "project-1",
      title: "New thread",
      status: "launching",
      presentationMode: "terminal",
    });
    expect(callSupervisor).toHaveBeenCalledWith(
      "startThread",
      expect.objectContaining({
        threadId: "thread-remote",
        projectLocation: project.location,
        agentKind: "codex",
        config: { model: "gpt-5" },
        prompt: "",
        initialSize: { cols: 120, rows: 30 },
        presentationMode: "terminal",
        userMessageItemId: "user-optimistic",
        ...mcpSnapshot,
      }),
      { trustedUserPrompt: true },
    );
    expect(dispatched).toEqual([
      expect.objectContaining({
        kind: "start",
        threadId: "thread-remote",
        projectId: "project-1",
        launchRuntime: false,
        userMessageItemId: "user-optimistic",
      }),
    ]);
  });

  it("reopens with host-owned state despite a legacy creation receipt", async () => {
    const project = createTestProject();
    const thread = createTestThread({
      id: "reopen-existing",
      projectId: project.id,
      status: "inactive",
      config: { model: "host-model" },
      sessionRef: { providerSessionId: "host-session", discoveredAt: "2026-09-08T00:00:00.000Z" },
      worktreePath: "/repo/worktrees/current",
      presentationMode: "gui",
    });
    vi.mocked(dbGetProjects).mockReturnValue([project]);
    vi.mocked(dbGetThread).mockReturnValue(thread);
    vi.mocked(dbClaimRemoteCommand).mockReturnValue({ state: "conflict" });
    const callSupervisor = vi.fn<RemoteAccessServerOptions["callSupervisor"]>(
      async () => ({ threadId: thread.id }) as never,
    );
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor,
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:operate"]);
    const request = (overrides: Record<string, unknown> = {}) =>
      fetch(new URL("/api/threads/start", info.httpBaseUrl), {
        method: "POST",
        headers: {
          [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "x-poracode-command-id": `thread-start:${thread.id}`,
        },
        body: JSON.stringify({
          threadId: thread.id,
          projectLocation: { kind: "posix", path: "/stale" },
          agentKind: thread.agentKind,
          config: { model: "stale-model" },
          prompt: "",
          ensureRunning: true,
          sessionRef: {
            providerSessionId: "stale-session",
            discoveredAt: "2026-09-08T00:00:00.000Z",
          },
          initialSize: { cols: 80, rows: 24 },
          ...overrides,
        }),
      });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await request();
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ threadId: thread.id });
    }
    for (const invalid of [{ prompt: "new input" }, { userMessageItemId: "new-message" }]) {
      const response = await request(invalid);
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ error: { code: "invalid_reopen" } });
    }
    expect(dbClaimRemoteCommand).not.toHaveBeenCalled();
    expect(callSupervisor).toHaveBeenCalledTimes(2);
    expect(callSupervisor).toHaveBeenLastCalledWith(
      "ensureThreadRunning",
      expect.objectContaining({
        threadId: thread.id,
        projectLocation: { ...project.location, path: thread.worktreePath },
        config: thread.config,
        sessionRef: thread.sessionRef,
        prompt: "",
        presentationMode: "gui",
      }),
    );
  });

  it("runs new-worktree setup on the host before launching the remote thread", async () => {
    const project = createTestProject({
      scripts: { actions: [], setupScript: "pnpm install" },
    });
    vi.mocked(dbGetProjects).mockReturnValue([project]);
    mockThreadDb();
    const callSupervisor = vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async (name) => {
      if (name === "startThread") return { threadId: "thread-worktree" } as never;
      return undefined as never;
    });
    const dispatchThreadCommand = vi.fn<
      NonNullable<RemoteAccessServerOptions["dispatchThreadCommand"]>
    >(() => true);
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor,
      dispatchThreadCommand,
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:operate"]);

    const response = await fetch(
      new URL("/api/threads/thread-worktree/command", info.httpBaseUrl),
      {
        method: "POST",
        headers: {
          [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          kind: "start",
          projectId: project.id,
          agentKind: "codex",
          config: { model: "gpt-5" },
          prompt: "start from the PWA",
          worktreePath: "/repo/worktrees/mobile-fix",
          worktreeBranch: "mobile-fix",
          isNewWorktree: true,
        }),
      },
    );

    expect(response.status).toBe(200);
    expect(callSupervisor).toHaveBeenCalledWith(
      "gitWatchWorktrees",
      expect.objectContaining({
        projectId: project.id,
        worktreePaths: ["/repo/worktrees/mobile-fix"],
      }),
    );
    expect(callSupervisor).toHaveBeenCalledWith(
      "startShell",
      expect.objectContaining({ worktreePath: "/repo/worktrees/mobile-fix" }),
    );
    const setupShellId = callSupervisor.mock.calls.find((call) => call[0] === "startShell")?.[1] as
      | { shellId: string }
      | undefined;
    server.publishSupervisorEvent({
      type: "thread-output",
      threadId: setupShellId!.shellId,
      data: "\u001B]133;B\u001B\\",
      outputLength: 1,
      terminalInstanceId: "gen",
    });
    await vi.waitFor(() => {
      expect(callSupervisor).toHaveBeenCalledWith(
        "writeTerminal",
        expect.objectContaining({
          threadId: setupShellId!.shellId,
          data: "pnpm install && exit\r",
        }),
      );
    });
    expect(callSupervisor).toHaveBeenCalledWith(
      "startThread",
      expect.objectContaining({ threadId: "thread-worktree" }),
      { trustedUserPrompt: true },
    );
    const startShellOrder =
      callSupervisor.mock.invocationCallOrder[
        callSupervisor.mock.calls.findIndex((call) => call[0] === "startShell")
      ]!;
    const startThreadOrder =
      callSupervisor.mock.invocationCallOrder[
        callSupervisor.mock.calls.findIndex((call) => call[0] === "startThread")
      ]!;
    expect(startShellOrder).toBeLessThan(startThreadOrder);
    expect(dispatchThreadCommand).toHaveBeenNthCalledWith(1, {
      kind: "prepare-worktree",
      threadId: "thread-worktree",
      projectId: project.id,
      worktreePath: "/repo/worktrees/mobile-fix",
    });
    expect(dispatchThreadCommand).toHaveBeenNthCalledWith(
      2,
      expect.not.objectContaining({ isNewWorktree: true }),
    );
  });

  it("prepares a new worktree on the host when the desktop window is gone", async () => {
    const project = createTestProject({
      scripts: { actions: [], setupScript: "pnpm install" },
    });
    vi.mocked(dbGetProjects).mockReturnValue([project]);
    mockThreadDb();
    const callSupervisor = vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async (name) => {
      if (name === "startThread") return { threadId: "thread-offline" } as never;
      return undefined as never;
    });
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor,
      dispatchThreadCommand: () => false,
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:operate"]);

    const response = await fetch(new URL("/api/threads/thread-offline/command", info.httpBaseUrl), {
      method: "POST",
      headers: {
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        kind: "start",
        projectId: project.id,
        agentKind: "codex",
        config: { model: "gpt-5" },
        prompt: "start offline",
        worktreePath: "/repo/worktrees/offline",
        isNewWorktree: true,
      }),
    });

    expect(response.status).toBe(200);
    expect(callSupervisor).toHaveBeenCalledWith(
      "startShell",
      expect.objectContaining({ worktreePath: "/repo/worktrees/offline" }),
    );
    const setupShellId = callSupervisor.mock.calls.find((call) => call[0] === "startShell")?.[1] as
      | { shellId: string }
      | undefined;
    server.publishSupervisorEvent({
      type: "thread-output",
      threadId: setupShellId!.shellId,
      data: "\u001B]133;B\u001B\\",
      outputLength: 1,
      terminalInstanceId: "gen",
    });
    await vi.waitFor(() => {
      expect(callSupervisor).toHaveBeenCalledWith(
        "writeTerminal",
        expect.objectContaining({
          threadId: setupShellId!.shellId,
          data: "pnpm install && exit\r",
        }),
      );
    });
    expect(callSupervisor).toHaveBeenCalledWith(
      "startThread",
      expect.objectContaining({ threadId: "thread-offline" }),
      { trustedUserPrompt: true },
    );
  });

  it("does not enqueue setup when a remote thread reuses an existing worktree", async () => {
    const project = createTestProject();
    vi.mocked(dbGetProjects).mockReturnValue([project]);
    mockThreadDb();
    const dispatchThreadCommand = vi.fn<
      NonNullable<RemoteAccessServerOptions["dispatchThreadCommand"]>
    >(() => true);
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(
        async () => ({ threadId: "thread-existing" }) as never,
      ),
      dispatchThreadCommand,
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:operate"]);

    const response = await fetch(
      new URL("/api/threads/thread-existing/command", info.httpBaseUrl),
      {
        method: "POST",
        headers: {
          [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          kind: "start",
          projectId: project.id,
          agentKind: "codex",
          config: { model: "gpt-5" },
          prompt: "reuse from the PWA",
          worktreePath: "/repo/worktrees/existing",
          worktreeBranch: "existing",
        }),
      },
    );

    expect(response.status).toBe(200);
    expect(dispatchThreadCommand).toHaveBeenCalledTimes(1);
    expect(dispatchThreadCommand).not.toHaveBeenCalledWith(
      expect.objectContaining({ kind: "prepare-worktree" }),
    );
  });

  it("truncates durable remote runtime history during a PWA checkpoint revert", async () => {
    // The route delegates to the injected host operation, which owns the DB
    // mutation and publishes the canonical event; mirror it here so the
    // broadcast flow under test matches the real composition.
    let server: RemoteAccessServer;
    const truncateThreadRuntime = vi.fn<RemoteAccessServerOptions["truncateThreadRuntime"]>(
      (threadId, itemId) => {
        server.publishSupervisorEvent({
          type: "thread-runtime-event",
          threadId,
          event: {
            type: "runtime.truncated",
            threadId,
            itemId,
            removedCompletedTurnAnchors: [],
          },
        });
      },
    );
    server = createTestServer({
      truncateThreadRuntime,
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(
        async () => undefined as never,
      ),
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:read", "session:operate"]);
    const ticket = await issueWebSocketTicket(info, token);
    const wsUrl = new URL("/ws", info.wsBaseUrl);
    wsUrl.searchParams.set("ticket", ticket);
    const ws = new WebSocket(wsUrl);
    const readWs = createWsReader(ws);
    try {
      await new Promise<void>((resolve, reject) => {
        ws.once("open", resolve);
        ws.once("error", reject);
      });
      await expect(readWs()).resolves.toMatchObject({ type: "ready" });

      const response = await fetch(
        new URL("/api/threads/thread-1/runtime/truncate", info.httpBaseUrl),
        {
          method: "POST",
          headers: {
            [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ itemId: "user-2" }),
        },
      );

      expect(response.status).toBe(200);
      // The route never writes the DB directly — the injected operation is the
      // single mutation + publication owner.
      expect(truncateThreadRuntime).toHaveBeenCalledWith("thread-1", "user-2");
      // The canonical truncate rides the replayable runtime-event stream so
      // connected clients converge, followed by the sidebar refresh signal.
      await expect(readWs()).resolves.toMatchObject({
        type: "event",
        event: {
          type: "thread-runtime-event",
          threadId: "thread-1",
          event: {
            type: "runtime.truncated",
            threadId: "thread-1",
            itemId: "user-2",
            removedCompletedTurnAnchors: [],
          },
        },
      });
      await expect(readWs()).resolves.toMatchObject({
        type: "event",
        event: { type: "remote-threads-changed", threadIds: ["thread-1"] },
      });
    } finally {
      ws.close();
    }
  });

  it("only restarts existing remote threads through the legacy start endpoint", async () => {
    const toolChoices = {
      mcpServerOverrides: { custom: true },
      pluginOverrides: { github: false },
    };
    const project = createTestProject({ location: { kind: "posix", path: "/repo" } });
    vi.mocked(dbGetProjects).mockReturnValue([project]);
    mockThreadDb([
      createTestThread({
        projectId: project.id,
        config: { model: "gpt-5", ...toolChoices },
        presentationMode: "terminal",
      }),
    ]);
    const callSupervisor = vi.fn<RemoteAccessServerOptions["callSupervisor"]>(
      async () => ({ threadId: "thread-1" }) as never,
    );
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor,
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:operate"]);
    const headers = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
    };
    const payload = {
      projectLocation: { kind: "posix", path: "/repo" },
      agentKind: "codex",
      config: { model: "gpt-5" },
      prompt: "",
      initialSize: { cols: 120, rows: 30 },
      presentationMode: "terminal",
    };

    const missingThreadResponse = await fetch(new URL("/api/threads/start", info.httpBaseUrl), {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });
    expect(missingThreadResponse.status).toBe(400);
    await expect(missingThreadResponse.json()).resolves.toMatchObject({
      error: { code: "thread_id_required" },
    });

    const unknownThreadResponse = await fetch(new URL("/api/threads/start", info.httpBaseUrl), {
      method: "POST",
      headers,
      body: JSON.stringify({ ...payload, threadId: "missing-thread" }),
    });
    expect(unknownThreadResponse.status).toBe(404);
    await expect(unknownThreadResponse.json()).resolves.toMatchObject({
      error: { code: "thread_not_found" },
    });

    const response = await fetch(new URL("/api/threads/start", info.httpBaseUrl), {
      method: "POST",
      headers,
      body: JSON.stringify({
        ...payload,
        threadId: "thread-1",
        mcpServers: [
          {
            id: "client-injected",
            name: "client-injected",
            transport: { type: "stdio", command: "untrusted-command" },
          },
        ],
        disabledBuiltInMcpServerIds: ["chrome"],
      }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ threadId: "thread-1" });
    expect(callSupervisor).toHaveBeenCalledTimes(1);
    expect(callSupervisor).toHaveBeenCalledWith(
      "startThread",
      {
        ...payload,
        config: { ...payload.config, ...toolChoices },
        disabledBuiltInMcpServerIds: [],
        disabledBuiltInMcpTools: {},
        mcpServers: [],
        threadId: "thread-1",
      },
      { trustedUserPrompt: true },
    );
  });

  it("replays a completed remote start receipt without launching twice", async () => {
    mockThreadDb([createTestThread()]);
    const result = { threadId: "thread-1" };
    vi.mocked(dbClaimRemoteCommand)
      .mockReturnValueOnce({ state: "claimed" })
      .mockReturnValueOnce({ state: "completed", response: result });
    const callSupervisor = vi.fn<RemoteAccessServerOptions["callSupervisor"]>(
      async () => result as never,
    );
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor,
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:operate"]);
    const headers = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "x-poracode-command-id": "prompt-item-1",
      [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
    };
    const body = JSON.stringify({
      threadId: "thread-1",
      projectLocation: { kind: "posix", path: "/repo" },
      agentKind: "codex",
      config: { model: "gpt-5" },
      prompt: "continue",
      initialSize: { cols: 120, rows: 30 },
    });

    const first = await fetch(new URL("/api/threads/start", info.httpBaseUrl), {
      method: "POST",
      headers,
      body,
    });
    const retry = await fetch(new URL("/api/threads/start", info.httpBaseUrl), {
      method: "POST",
      headers,
      body,
    });

    expect(first.status).toBe(200);
    expect(retry.status).toBe(200);
    await expect(retry.json()).resolves.toEqual(result);
    expect(callSupervisor).toHaveBeenCalledTimes(1);
    expect(dbCompleteRemoteCommand).toHaveBeenCalledWith("prompt-item-1", result);
  });

  it("flips the durable row before a switched remote start and mirrors the retarget", async () => {
    const db = mockThreadDb([
      createTestThread({
        agentKind: "claude",
        config: { model: "opus" },
        presentationMode: "gui",
        threadStatusSource: "server",
        sessionRef: {
          providerSessionId: "claude-session",
          discoveredAt: "2026-08-29T00:00:00.000Z",
        },
      }),
    ]);
    const dispatched: unknown[] = [];
    let supervisorStarted = false;
    const callSupervisor = vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => {
      // The new session's first state events persist DURING the supervisor
      // call — the row must already name the new provider by then.
      expect(db.threads()[0]).toMatchObject({ agentKind: "codex", status: "launching" });
      supervisorStarted = true;
      return { threadId: "thread-1" } as never;
    });
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor,
      dispatchThreadCommand: (command) => {
        dispatched.push(command);
        return true;
      },
    });
    servers.push(server);
    const info = await server.start();

    const token = await issueAccessToken(info, ["session:read", "session:operate"]);
    const ticket = await issueWebSocketTicket(info, token);
    const wsUrl = new URL("/ws", info.wsBaseUrl);
    wsUrl.searchParams.set("ticket", ticket);
    const ws = new WebSocket(wsUrl);
    const readWs = createWsReader(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    await expect(readWs()).resolves.toMatchObject({ type: "ready" });

    const response = await fetch(new URL("/api/threads/start", info.httpBaseUrl), {
      method: "POST",
      headers: {
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        threadId: "thread-1",
        projectLocation: { kind: "posix", path: "/repo" },
        agentKind: "codex",
        config: { model: "gpt-5-codex" },
        prompt: "",
        initialSize: { cols: 120, rows: 30 },
        presentationMode: "gui",
        providerSwitch: { fromAgentKind: "claude" },
      }),
    });

    expect(response.status).toBe(200);
    expect(supervisorStarted).toBe(true);
    const switched = db.threads()[0];
    expect(switched).toMatchObject({
      agentKind: "codex",
      status: "launching",
      config: { model: "gpt-5-codex" },
      presentationMode: "gui",
    });
    // The old session's ref belongs to the provider being left behind.
    expect(switched?.sessionRef).toBeUndefined();
    // The renderer mirror rides the start command, launch-runtime suppressed:
    // the HTTP path owns the supervisor call.
    expect(dispatched).toEqual([
      {
        kind: "start",
        threadId: "thread-1",
        projectId: "project-1",
        agentKind: "codex",
        config: { model: "gpt-5-codex" },
        prompt: "",
        presentationMode: "gui",
        launchRuntime: false,
        providerSwitch: { fromAgentKind: "claude" },
      },
    ]);
    // Paired clients learn the row changed and refresh their projections.
    await expect(readWs()).resolves.toMatchObject({
      type: "event",
      event: { type: "remote-threads-changed", threadIds: ["thread-1"] },
    });
    ws.close();
  });

  it("restores the previous provider row when a switched remote start fails", async () => {
    const db = mockThreadDb([
      createTestThread({
        agentKind: "claude",
        config: { model: "opus" },
        status: "working",
        attention: "working",
        activeTurnStartedAt: "2026-08-29T00:00:00.000Z",
        presentationMode: "gui",
        sessionRef: {
          providerSessionId: "claude-session",
          discoveredAt: "2026-08-29T00:00:00.000Z",
        },
      }),
    ]);
    const dispatched: unknown[] = [];
    const callSupervisor = vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => {
      throw new Error("no such adapter");
    });
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor,
      dispatchThreadCommand: (command) => {
        dispatched.push(command);
        return true;
      },
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:operate"]);

    const response = await fetch(new URL("/api/threads/start", info.httpBaseUrl), {
      method: "POST",
      headers: {
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        threadId: "thread-1",
        projectLocation: { kind: "posix", path: "/repo" },
        agentKind: "codex",
        config: { model: "gpt-5-codex" },
        prompt: "",
        initialSize: { cols: 120, rows: 30 },
        presentationMode: "gui",
        providerSwitch: { fromAgentKind: "claude" },
      }),
    });

    // No command id was supplied, so no durable receipt exists. H1: without a
    // receipt the engine classifies ONLY admission refusals — a post-mark
    // non-admission failure keeps its raw definite error (the historical
    // behavior), so this is a plain 500, never the typed uncertain 409. The
    // row rollback below still proves the failure was handled without effect.
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      error: { code: "internal_error" },
    });
    // The row is authoritative about provider and config again; the restored
    // session ref is dead either way (the supervisor closes the session before
    // the failure point) but the row must not keep the failed target's shape.
    expect(db.threads()[0]).toMatchObject({
      agentKind: "claude",
      status: "inactive",
      attention: "none",
      config: { model: "opus" },
    });
    expect(db.threads()[0]?.activeTurnStartedAt).toBeUndefined();
    expect(db.threads()[0]).toMatchObject({
      canResumeWithConfig: false,
      done: false,
    });
    expect(db.threads()[0]?.sessionRef).toBeUndefined();
    expect(dispatched.at(-1)).toMatchObject({
      kind: "start",
      threadId: "thread-1",
      agentKind: "claude",
      launchRuntime: false,
      providerSwitch: { fromAgentKind: "codex", previousStatus: "inactive" },
    });
  });

  it("rejects a provider switch that carries the previous provider session", async () => {
    mockThreadDb([createTestThread({ presentationMode: "gui" })]);
    const callSupervisor = vi.fn<RemoteAccessServerOptions["callSupervisor"]>();
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor,
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:operate"]);

    const response = await fetch(new URL("/api/threads/start", info.httpBaseUrl), {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
      },

      body: JSON.stringify({
        threadId: "thread-1",
        projectLocation: { kind: "posix", path: "/repo" },
        agentKind: "codex",
        config: { model: "gpt-5" },
        prompt: "continue",
        initialSize: { cols: 120, rows: 30 },
        presentationMode: "gui",
        sessionRef: {
          providerSessionId: "claude-session",
          discoveredAt: "2026-08-29T00:00:00.000Z",
        },
        providerSwitch: { fromAgentKind: "claude" },
      }),
    });

    expect(response.status).toBe(400);
    expect(callSupervisor).not.toHaveBeenCalled();
  });

  it("rejects internal provider-switch metadata on the new-thread command route", async () => {
    const callSupervisor = vi.fn<RemoteAccessServerOptions["callSupervisor"]>();
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor,
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:operate"]);

    const response = await fetch(new URL("/api/threads/thread-1/command", info.httpBaseUrl), {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
      },

      body: JSON.stringify({
        kind: "start",
        projectId: "project-1",
        agentKind: "codex",
        config: { model: "gpt-5" },
        prompt: "continue",
        presentationMode: "gui",
        providerSwitch: { fromAgentKind: "claude", previousStatus: "idle" },
      }),
    });

    expect(response.status).toBe(400);
    expect(callSupervisor).not.toHaveBeenCalled();
  });

  it("rejects in-place switches for terminal threads and stale providers", async () => {
    const db = mockThreadDb([createTestThread({ presentationMode: "terminal" })]);
    const callSupervisor = vi.fn<RemoteAccessServerOptions["callSupervisor"]>();
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor,
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:operate"]);
    const request = (fromAgentKind: string) =>
      fetch(new URL("/api/threads/start", info.httpBaseUrl), {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        },

        body: JSON.stringify({
          threadId: "thread-1",
          projectLocation: { kind: "posix", path: "/repo" },
          agentKind: "codex",
          config: { model: "gpt-5" },
          prompt: "continue",
          initialSize: { cols: 120, rows: 30 },
          presentationMode: "gui",
          providerSwitch: { fromAgentKind },
        }),
      });

    expect((await request("claude")).status).toBe(409);
    db.threads()[0]!.presentationMode = "gui";
    expect((await request("claude")).status).toBe(409);
    expect(callSupervisor).not.toHaveBeenCalled();
  });

  it("serializes overlapping provider switches for the same thread", async () => {
    const db = mockThreadDb([createTestThread({ agentKind: "claude", presentationMode: "gui" })]);
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let supervisorCalls = 0;
    const callSupervisor = vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => {
      supervisorCalls += 1;
      if (supervisorCalls === 1) await firstGate;
      return { threadId: "thread-1" } as never;
    });
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor,
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:operate"]);
    const request = (agentKind: string, fromAgentKind: string) =>
      fetch(new URL("/api/threads/start", info.httpBaseUrl), {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        },

        body: JSON.stringify({
          threadId: "thread-1",
          projectLocation: { kind: "posix", path: "/repo" },
          agentKind,
          config: { model: `${agentKind}-model` },
          prompt: "continue",
          initialSize: { cols: 120, rows: 30 },
          presentationMode: "gui",
          providerSwitch: { fromAgentKind },
        }),
      });

    const first = request("codex", "claude");
    await vi.waitFor(() => expect(callSupervisor).toHaveBeenCalledTimes(1));
    const second = request("copilot", "codex");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(callSupervisor).toHaveBeenCalledTimes(1);
    expect(db.threads()[0]?.agentKind).toBe("codex");

    releaseFirst();
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);
    expect(callSupervisor).toHaveBeenCalledTimes(2);
    expect(db.threads()[0]?.agentKind).toBe("copilot");
  });

  it("persists an explicit title and group from a remote start command", async () => {
    vi.mocked(dbGetProjects).mockReturnValue([createTestProject()]);
    const db = mockThreadDb();
    const callSupervisor = vi.fn<RemoteAccessServerOptions["callSupervisor"]>(
      async () => ({ threadId: "thread-fork" }) as never,
    );
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor,
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:operate"]);

    const response = await fetch(new URL("/api/threads/thread-fork/command", info.httpBaseUrl), {
      method: "POST",
      headers: {
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        kind: "start",
        projectId: "project-1",
        agentKind: "codex",
        config: { model: "gpt-5" },
        prompt: "Pick up the task",
        title: "TICKET-1 (fork)",
        groupId: "group-1",
        groupName: "Incident",
      }),
    });

    expect(response.status).toBe(200);
    // A remote fork inherits its source's title and group; the durable row
    // must carry both or the next client snapshot strips them.
    expect(db.threads()[0]).toMatchObject({
      id: "thread-fork",
      title: "TICKET-1 (fork)",
      groupId: "group-1",
      groupName: "Incident",
    });
  });

  it("persists simple thread commands and mirrors them to the renderer", async () => {
    vi.mocked(dbGetProjects).mockReturnValue([createTestProject()]);
    const db = mockThreadDb([
      createTestThread({
        worktreePath: "/repo/wt",
        worktreeBranch: "feat/x",
        groupId: "group-1",
        groupName: "Grouped work",
      }),
      createTestThread({
        id: "thread-2",
        worktreePath: "/repo/wt",
        worktreeBranch: "feat/x",
        groupId: "group-1",
        groupName: "Grouped work",
      }),
    ]);
    const dispatched: unknown[] = [];
    let rendererAvailable = true;
    const callSupervisor = vi.fn<RemoteAccessServerOptions["callSupervisor"]>(
      async (name) =>
        (name === "gitListWorktrees"
          ? {
              worktrees: [{ path: "/repo/wt", branch: "feat/x", commit: "abc123", isMain: false }],
            }
          : undefined) as never,
    );
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor,
      dispatchThreadCommand: async (command) => {
        if (!rendererAvailable) return false;
        dispatched.push(command);
        return true;
      },
    });
    servers.push(server);
    const info = await server.start();

    const token = await issueAccessToken(info, ["session:read", "session:operate"]);
    const ticket = await issueWebSocketTicket(info, token);
    const wsUrl = new URL("/ws", info.wsBaseUrl);
    wsUrl.searchParams.set("ticket", ticket);
    const ws = new WebSocket(wsUrl);
    const readWs = createWsReader(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    await expect(readWs()).resolves.toMatchObject({ type: "ready" });

    const headers = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
    };

    const clearGroupResponse = await fetch(
      new URL("/api/threads/thread-1/command", info.httpBaseUrl),
      {
        method: "POST",
        headers,
        body: JSON.stringify({ kind: "clear-group" }),
      },
    );
    expect(clearGroupResponse.status).toBe(200);
    expect(dispatched).toEqual([{ kind: "clear-group", threadId: "thread-1" }]);
    expect(db.threads()).toHaveLength(2);
    expect(db.threads().every((thread) => !thread.groupId && !thread.groupName)).toBe(true);
    await expect(readWs()).resolves.toMatchObject({
      type: "event",
      event: { type: "remote-threads-changed", threadIds: ["thread-1"] },
    });

    const renameResponse = await fetch(new URL("/api/threads/thread-1/command", info.httpBaseUrl), {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "rename", title: "New title" }),
    });
    expect(renameResponse.status).toBe(200);
    expect(dispatched[1]).toEqual({ kind: "rename", threadId: "thread-1", title: "New title" });
    expect(db.threads()[0]).toMatchObject({
      title: "New title",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    await expect(readWs()).resolves.toMatchObject({
      type: "event",
      event: { type: "remote-threads-changed", threadIds: ["thread-1"] },
    });

    const doneResponse = await fetch(new URL("/api/threads/thread-1/command", info.httpBaseUrl), {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "set-done", done: true }),
    });
    expect(doneResponse.status).toBe(200);
    expect(dispatched[2]).toEqual({ kind: "set-done", threadId: "thread-1", done: true });
    expect(db.threads()[0]).toMatchObject({ done: true, starred: false });
    expect(callSupervisor).toHaveBeenCalledWith("closeThread", { threadId: "thread-1" });
    await expect(readWs()).resolves.toMatchObject({
      type: "event",
      event: { type: "remote-threads-changed", threadIds: ["thread-1"] },
    });

    rendererAvailable = false;
    const archiveResponse = await fetch(
      new URL("/api/threads/thread-1/command", info.httpBaseUrl),
      { method: "POST", headers, body: JSON.stringify({ kind: "archive" }) },
    );
    expect(archiveResponse.status).toBe(200);
    expect(db.threads()[0]).toMatchObject({ archived: true, archivedAt: expect.any(String) });
    await expect(readWs()).resolves.toMatchObject({
      type: "event",
      event: { type: "remote-threads-changed", threadIds: ["thread-1"] },
    });

    rendererAvailable = true;
    const deleteWorktreeResponse = await fetch(
      new URL("/api/threads/thread-1/command", info.httpBaseUrl),
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          kind: "delete-worktree-group",
          projectId: "project-1",
          worktreePath: "/repo/wt",
          threadIds: ["thread-1", "thread-2"],
        }),
      },
    );
    expect(deleteWorktreeResponse.status).toBe(200);
    expect(dispatched[3]).toEqual({
      kind: "delete-worktree-group",
      threadId: "thread-1",
      projectId: "project-1",
      worktreePath: "/repo/wt",
      threadIds: ["thread-1", "thread-2"],
    });
    expect(db.threads()).toEqual([]);
    expect(callSupervisor).toHaveBeenCalledWith(
      "gitRemoveWorktree",
      expect.objectContaining({ path: "/repo/wt", force: true }),
    );
    expect(callSupervisor).toHaveBeenCalledWith(
      "gitDeleteBranch",
      expect.objectContaining({ branch: "feat/x", force: true }),
    );

    await dbUpsertThread(
      createTestThread({
        id: "thread-1",
        projectId: "project-1",
        worktreePath: "/repo/wt",
        worktreeBranch: "feat/x",
      }),
      0,
    );
    rendererAvailable = false;
    const offlineDeleteResponse = await fetch(
      new URL("/api/threads/thread-1/command", info.httpBaseUrl),
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          kind: "delete-worktree-group",
          projectId: "project-1",
          worktreePath: "/repo/wt",
          threadIds: ["thread-1"],
        }),
      },
    );
    expect(offlineDeleteResponse.status).toBe(200);
    ws.close();
  });

  it("rejects deleting a worktree when its linked thread set changed", async () => {
    vi.mocked(dbGetProjects).mockReturnValue([createTestProject()]);
    const threads = [
      createTestThread({ worktreePath: "/repo/wt" }),
      createTestThread({ id: "thread-2", worktreePath: "/repo/wt" }),
      createTestThread({ id: "thread-3", worktreePath: "/repo/wt" }),
    ];
    const db = mockThreadDb(threads);
    const dispatchThreadCommand = vi.fn<
      NonNullable<RemoteAccessServerOptions["dispatchThreadCommand"]>
    >(() => true);
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(
        async () => undefined as never,
      ),
      dispatchThreadCommand,
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:operate"]);

    const response = await fetch(new URL("/api/threads/thread-1/command", info.httpBaseUrl), {
      method: "POST",
      headers: {
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        kind: "delete-worktree-group",
        projectId: "project-1",
        worktreePath: "/repo/wt",
        threadIds: ["thread-1", "thread-2"],
      }),
    });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "worktree_threads_changed" },
    });
    expect(dispatchThreadCommand).not.toHaveBeenCalled();
    expect(db.threads()).toEqual(threads);
  });

  it("acknowledges a finished thread in the source DB and renderer", async () => {
    const db = mockThreadDb([createTestThread({ status: "finished" })]);
    const dispatched: unknown[] = [];
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(
        async () => undefined as never,
      ),
      dispatchThreadCommand: (command) => {
        dispatched.push(command);
        return true;
      },
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:operate"]);
    const publishSpy = vi.spyOn(server, "publishSupervisorEvent");

    const response = await fetch(new URL("/api/threads/thread-1/command", info.httpBaseUrl), {
      method: "POST",
      headers: {
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ kind: "acknowledge" }),
    });

    expect(response.status).toBe(200);
    expect(db.threads()[0]?.status).toBe("idle");
    expect(dispatched).toEqual([{ kind: "acknowledge", threadId: "thread-1" }]);
    expect(publishSpy).toHaveBeenCalledWith({
      type: "remote-threads-changed",
      threadIds: ["thread-1"],
      viewedThreadIds: ["thread-1"],
    });
  });

  it("rejects destructive remote commands for experiment candidates before persistence", async () => {
    const candidate = createTestThread({
      groupId: "experiment-1",
      worktreePath: "/repo/one",
      worktreeBranch: "poracode/experiment-one",
    });
    const sibling = createTestThread({ id: "thread-2", groupId: "experiment-1" });
    const ordinary = createTestThread({ id: "ordinary", groupId: "normal" });
    const db = mockThreadDb([candidate, sibling, ordinary]);
    persistTestExperiment();
    vi.mocked(dbGetProjects).mockReturnValue([createTestProject()]);
    const callSupervisor = vi.fn<RemoteAccessServerOptions["callSupervisor"]>(
      async () => undefined as never,
    );
    const dispatchThreadCommand = vi.fn<
      NonNullable<RemoteAccessServerOptions["dispatchThreadCommand"]>
    >(() => true);
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor,
      dispatchThreadCommand,
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:read", "session:operate"]);
    const headers = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
    };
    const commands = [
      { threadId: "thread-1", body: { kind: "set-group" } },
      { threadId: "thread-2", body: { kind: "set-group" } },
      { threadId: "thread-1", body: { kind: "set-group", groupId: "normal" } },
      { threadId: "ordinary", body: { kind: "set-group", groupId: "experiment-1" } },
      {
        threadId: "thread-1",
        body: {
          kind: "start",
          projectId: "project-1",
          agentKind: "codex",
          config: { model: "gpt-5" },
          prompt: "replace candidate",
        },
      },
      { threadId: "thread-1", body: { kind: "set-done", done: true } },
      {
        threadId: "thread-1",
        body: { kind: "set-worktree", worktreePath: "/repo/reassigned" },
      },
      { threadId: "thread-1", body: { kind: "archive" } },
      { threadId: "thread-1", body: { kind: "delete" } },
      {
        threadId: "thread-3",
        body: {
          kind: "delete-worktree-group",
          projectId: "project-1",
          worktreePath: "/repo/one",
          threadIds: ["thread-3", "thread-1"],
        },
      },
    ] as const;

    for (const command of commands) {
      const response = await fetch(
        new URL(`/api/threads/${command.threadId}/command`, info.httpBaseUrl),
        { method: "POST", headers, body: JSON.stringify(command.body) },
      );
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toMatchObject({
        error: { code: "experiment_owned" },
      });
    }

    expect(db.threads()).toEqual([candidate, sibling, ordinary]);
    expect(dbUpsertThread).not.toHaveBeenCalled();
    expect(dbDeleteThread).not.toHaveBeenCalled();
    expect(callSupervisor).not.toHaveBeenCalled();
    expect(dispatchThreadCommand).not.toHaveBeenCalled();

    const restartResponse = await fetch(new URL("/api/threads/start", info.httpBaseUrl), {
      method: "POST",
      headers,
      body: JSON.stringify({
        threadId: "thread-1",
        projectLocation: { kind: "posix", path: "/repo/one" },
        agentKind: "codex",
        config: { model: "gpt-5" },
        prompt: "",
        initialSize: { cols: 120, rows: 30 },
        presentationMode: "terminal",
      }),
    });
    expect(restartResponse.status).toBe(409);
    await expect(restartResponse.json()).resolves.toMatchObject({
      error: { code: "experiment_owned" },
    });

    appState.set("poracode-experiments-v1", "{");
    const unreadableResponse = await fetch(
      new URL("/api/threads/thread-1/command", info.httpBaseUrl),
      { method: "POST", headers, body: JSON.stringify({ kind: "archive" }) },
    );
    expect(unreadableResponse.status).toBe(503);
    await expect(unreadableResponse.json()).resolves.toMatchObject({
      error: { code: "experiment_state_unavailable" },
    });
    expect(db.threads()).toEqual([candidate, sibling, ordinary]);
  });

  it("forwards thread close through the session route and keeps terminal close as an alias", async () => {
    const callSupervisor = vi.fn<RemoteAccessServerOptions["callSupervisor"]>(
      async () => undefined as never,
    );
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor,
    });
    servers.push(server);
    const info = await server.start();

    async function pair(scopes: readonly string[]): Promise<string> {
      const pairing = new URL(await server.issuePairingUrl());
      const credential = new URLSearchParams(pairing.hash.slice(1)).get("token");
      const response = await fetch(new URL("/oauth/token", info.httpBaseUrl), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ grantType: "pairing-token", credential, scopes }),
      });
      expect(response.status).toBe(200);
      const token = (await response.json()) as { accessToken: string };
      return token.accessToken;
    }

    const sessionToken = await pair(["session:read", "session:operate"]);
    const closeResponse = await fetch(new URL("/api/threads/thread-1/close", info.httpBaseUrl), {
      method: "POST",
      headers: {
        authorization: `Bearer ${sessionToken}`,
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
      },
    });
    expect(closeResponse.status).toBe(200);
    expect(callSupervisor).toHaveBeenCalledWith("closeThread", { threadId: "thread-1" });

    const readOnlyToken = await pair(["session:read"]);
    const forbiddenResponse = await fetch(
      new URL("/api/threads/thread-2/close", info.httpBaseUrl),
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${readOnlyToken}`,
          [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        },
      },
    );
    expect(forbiddenResponse.status).toBe(403);
    expect(callSupervisor).not.toHaveBeenCalledWith("closeThread", { threadId: "thread-2" });

    const terminalToken = await pair(["terminal:operate"]);
    const terminalCloseResponse = await fetch(
      new URL("/api/threads/shell%3Aone/terminal/close", info.httpBaseUrl),
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${terminalToken}`,
          [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        },
      },
    );
    expect(terminalCloseResponse.status).toBe(200);
    expect(callSupervisor).toHaveBeenCalledWith("closeThread", { threadId: "shell:one" });
  });

  it("applies project commands only for projects:manage tokens and broadcasts changes", async () => {
    let projects: Project[] = [];
    const onProjectsChanged = vi.fn<(projects: readonly Project[]) => void>();
    vi.mocked(dbGetProjects).mockImplementation(() => projects);
    vi.mocked(dbRegisterProject).mockImplementation(async (project) => {
      const parsed = project as Project;
      projects = [parsed, ...projects.filter((entry) => entry.id !== parsed.id)];
      return null;
    });
    vi.mocked(dbUpdateProject).mockImplementation(async (project) => {
      const parsed = project as Project;
      projects = projects.map((entry) => (entry.id === parsed.id ? parsed : entry));
      return parsed;
    });
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
      onProjectsChanged,
    });
    servers.push(server);
    const info = await server.start();

    async function pair(scopes: readonly string[]): Promise<string> {
      const pairing = new URL(await server.issuePairingUrl());
      const credential = new URLSearchParams(pairing.hash.slice(1)).get("token");
      const response = await fetch(new URL("/oauth/token", info.httpBaseUrl), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ grantType: "pairing-token", credential, scopes }),
      });
      expect(response.status).toBe(200);
      const token = (await response.json()) as { accessToken: string };
      return token.accessToken;
    }

    const readOnlyToken = await pair(["session:read"]);
    const forbiddenResponse = await fetch(new URL("/api/projects/command", info.httpBaseUrl), {
      method: "POST",
      headers: {
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        authorization: `Bearer ${readOnlyToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ kind: "add-existing", path: "/repo/new-app" }),
    });
    expect(forbiddenResponse.status).toBe(403);
    expect(dbRegisterProject).not.toHaveBeenCalled();

    const manageToken = await pair(["session:read", "projects:manage"]);
    const ticketResponse = await fetch(new URL("/api/auth/websocket-ticket", info.httpBaseUrl), {
      method: "POST",
      headers: {
        authorization: `Bearer ${manageToken}`,
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
      },
    });
    expect(ticketResponse.status).toBe(200);
    const ticket = (await ticketResponse.json()) as { ticket: string };
    const wsUrl = new URL("/ws", info.wsBaseUrl);
    wsUrl.searchParams.set("ticket", ticket.ticket);
    const ws = new WebSocket(wsUrl);
    const read = createWsReader(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    expect(await read()).toMatchObject({ type: "ready" });

    const commandResponse = await fetch(new URL("/api/projects/command", info.httpBaseUrl), {
      method: "POST",
      headers: {
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        authorization: `Bearer ${manageToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ kind: "add-existing", path: "/repo/new-app" }),
    });
    expect(commandResponse.status).toBe(200);
    // The server derives the location kind from the host platform.
    const locationKind = process.platform === "win32" ? "windows" : "posix";
    await expect(commandResponse.json()).resolves.toMatchObject({
      project: {
        name: "new-app",
        location: { kind: locationKind, path: "/repo/new-app" },
      },
      projects: [
        {
          name: "new-app",
          location: { kind: locationKind, path: "/repo/new-app" },
        },
      ],
    });
    expect(dbRegisterProject).toHaveBeenCalledWith(
      expect.objectContaining({ name: "new-app" }),
      expect.any(Number),
    );
    expect(onProjectsChanged).toHaveBeenCalledWith([expect.objectContaining({ name: "new-app" })]);
    expect(await read()).toMatchObject({
      type: "event",
      event: {
        type: "remote-projects-changed",
        projects: [
          {
            name: "new-app",
            location: { kind: locationKind, path: "/repo/new-app" },
          },
        ],
      },
    });

    const createdProject = projects[0]!;
    const projectWithMcp: Project = {
      ...createdProject,
      mcpServers: [
        {
          id: "memory-id",
          name: "memory",
          description: "Memory tools",
          enabled: true,
          timeoutMs: 30_000,
          transport: {
            type: "stdio",
            command: "node",
            args: ["server.js"],
            env: { API_KEY: "route-secret-value" },
          },
        },
      ],
    };
    projects = [projectWithMcp];
    const updateResponse = await fetch(new URL("/api/projects/command", info.httpBaseUrl), {
      method: "POST",
      headers: {
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        authorization: `Bearer ${manageToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        kind: "update",
        projectId: createdProject.id,
        patch: { name: "new-app-updated" },
      }),
    });
    expect(updateResponse.status).toBe(200);
    const updateResult = (await updateResponse.json()) as { project: Project };
    expect(updateResult.project).not.toHaveProperty("mcpServers");
    expect(onProjectsChanged).toHaveBeenLastCalledWith([
      expect.objectContaining({
        name: "new-app-updated",
        mcpServers: [expect.objectContaining({ id: "memory-id" })],
      }),
    ]);
    expect(await read()).toMatchObject({
      type: "event",
      event: {
        type: "remote-projects-changed",
        projects: [expect.not.objectContaining({ mcpServers: expect.anything() })],
      },
    });

    vi.mocked(dbGetProject).mockImplementation(
      (projectId) => projects.find((project) => project.id === projectId) ?? null,
    );
    const settingsUrl = new URL(
      `/api/projects/${encodeURIComponent(createdProject.id)}/settings`,
      info.httpBaseUrl,
    );
    const forbiddenSettings = await fetch(settingsUrl, {
      headers: { authorization: `Bearer ${readOnlyToken}` },
    });
    expect(forbiddenSettings.status).toBe(403);
    const settingsResponse = await fetch(settingsUrl, {
      headers: { authorization: `Bearer ${manageToken}` },
    });
    expect(settingsResponse.status).toBe(200);
    const settingsBody = (await settingsResponse.json()) as { mcpServers?: Project["mcpServers"] };
    expect(settingsBody).toMatchObject({
      mcpServers: [
        {
          id: "memory-id",
          name: "memory",
          transport: { type: "stdio", env: { API_KEY: "«redacted»" } },
        },
      ],
    });
    // The masked read must never leak the stored secret anywhere in the body.
    expect(JSON.stringify(settingsBody)).not.toContain("route-secret-value");
    ws.close();
  });

  it("removes durable experiments before remotely removing their project", async () => {
    const project = createTestProject();
    let projects = [project];
    vi.mocked(dbGetProjects).mockImplementation(() => projects);
    vi.mocked(dbDeleteProject).mockImplementation(async (projectId) => {
      projects = projects.filter((candidate) => candidate.id !== projectId);
    });
    vi.mocked(dbGetThreads).mockReturnValue([createTestThread()]);
    persistTestExperiment();
    const callSupervisor = vi.fn<RemoteAccessServerOptions["callSupervisor"]>(
      async (name) =>
        (name === "removeExperimentWorktrees"
          ? {
              candidates: [
                { threadId: "thread-1", branch: "poracode/experiment-one" },
                { threadId: "thread-2", branch: "poracode/experiment-two" },
              ],
            }
          : undefined) as never,
    );
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor,
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:read", "projects:manage"]);
    const response = await fetch(new URL("/api/projects/command", info.httpBaseUrl), {
      method: "POST",
      headers: {
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ kind: "remove", projectId: project.id }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      projects: [],
    });
    expect(callSupervisor).toHaveBeenNthCalledWith(
      1,
      "removeExperimentWorktrees",
      expect.objectContaining({ projectLocation: project.location }),
    );
    expect(callSupervisor).toHaveBeenCalledWith(
      "closeThreadConfirmed",
      { threadId: "thread-1" },
      { requestTimeoutMs: expect.any(Number) },
    );
    expect(dbDeleteProject).toHaveBeenCalledWith(project.id);
    // Exact-id removal: the recorded experiment ids go through the dedicated
    // helper (raw per-record splice) instead of a whole-map dbSetState write.
    expect(vi.mocked(dbRemoveProjectExperiments)).toHaveBeenCalledWith(project.id, [
      "experiment-1",
    ]);
  });

  it("serves browser state/commands and streams mirror status to watchers", async () => {
    const navigated: unknown[] = [];
    const moved: unknown[] = [];
    const createTab = vi.fn<() => Promise<{ tabId: string }>>(async () => ({ tabId: "tab-2" }));
    const revealPanel = vi.fn<() => void>();
    let activeTabAttached = false;
    const cdpSend = vi.fn<() => Promise<Record<string, never>>>(async () => ({}));
    const activeTab = {
      tabId: "tab-1",
      isAttached: () => activeTabAttached,
      isDestroyed: () => false,
      cdp: {
        attach: vi.fn<() => Promise<void>>(async () => {}),
        detach: vi.fn<() => void>(),
        isAttached: () => true,
        on: vi.fn<() => () => void>(() => () => {}),
        send: cdpSend,
      },
      webContents: {
        once: vi.fn<() => void>(),
        removeListener: vi.fn<() => void>(),
      },
    };
    const setAutomationSession = vi.fn<(_sessionId: string, active: boolean) => boolean>(
      (_sessionId, active) => {
        if (active)
          setTimeout(() => {
            activeTabAttached = true;
          }, 0);
        return false;
      },
    );
    const fakeManager = {
      snapshot: () => ({
        tabs: [
          {
            tabId: "tab-1",
            url: "https://example.com",
            title: "Example",
            loading: false,
            canGoBack: false,
            canGoForward: true,
            devToolsOpen: false,
          },
        ],
        activeTabId: "tab-1",
      }),
      addEventListener: () => () => {},
      // The automation session simulates BrowserHost mounting the webview in
      // background mode on the next task, without revealing the desktop panel.
      getActiveTab: () => activeTab,
      createTab,
      revealPanel,
      setAutomationSession,
      navigate: (tabId: string, url: string) => {
        navigated.push({ tabId, url });
        return Promise.resolve();
      },
      moveTab: (tabId: string, targetTabId: string, position: "before" | "after") => {
        moved.push({ tabId, targetTabId, position });
      },
    } as unknown as BrowserPanelManager;

    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
      browser: new RemoteBrowserGateway(() => fakeManager),
    });
    servers.push(server);
    const info = await server.start();

    const pairing = new URL(info.pairingUrl);
    const credential = new URLSearchParams(pairing.hash.slice(1)).get("token");
    const tokenResponse = await fetch(new URL("/oauth/token", info.httpBaseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grantType: "pairing-token",
        credential,
        scopes: ["session:read", "session:operate"],
        client: { label: "Test mobile", deviceType: "mobile" },
      }),
    });
    const token = (await tokenResponse.json()) as { accessToken: string };
    const headers = {
      authorization: `Bearer ${token.accessToken}`,
      "content-type": "application/json",
      [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
    };

    const stateResponse = await fetch(new URL("/api/browser/state", info.httpBaseUrl), {
      headers,
    });
    expect(stateResponse.status).toBe(200);
    // devToolsOpen is desktop-only and must not leak into the remote shape.
    await expect(stateResponse.json()).resolves.toEqual({
      state: {
        tabs: [
          {
            tabId: "tab-1",
            url: "https://example.com",
            title: "Example",
            loading: false,
            canGoBack: false,
            canGoForward: true,
          },
        ],
        activeTabId: "tab-1",
      },
    });

    const commandResponse = await fetch(new URL("/api/browser/command", info.httpBaseUrl), {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "navigate", tabId: "tab-1", url: "https://example.org" }),
    });
    expect(commandResponse.status).toBe(200);
    expect(navigated).toEqual([{ tabId: "tab-1", url: "https://example.org" }]);

    const createTabResponse = await fetch(new URL("/api/browser/command", info.httpBaseUrl), {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "create-tab", url: "https://example.net" }),
    });
    expect(createTabResponse.status).toBe(200);
    expect(createTab).toHaveBeenCalledWith({ url: "https://example.net", activate: true });
    expect(revealPanel).not.toHaveBeenCalled();

    const moveResponse = await fetch(new URL("/api/browser/command", info.httpBaseUrl), {
      method: "POST",
      headers,
      body: JSON.stringify({
        kind: "move-tab",
        tabId: "tab-1",
        targetTabId: "tab-2",
        position: "after",
      }),
    });
    expect(moveResponse.status).toBe(200);
    expect(moved).toEqual([{ tabId: "tab-1", targetTabId: "tab-2", position: "after" }]);

    const ticketResponse = await fetch(new URL("/api/auth/websocket-ticket", info.httpBaseUrl), {
      method: "POST",
      headers,
    });
    const ticket = (await ticketResponse.json()) as { ticket: string };
    const wsUrl = new URL("/ws", info.wsBaseUrl);
    wsUrl.searchParams.set("ticket", ticket.ticket);
    const ws = new WebSocket(wsUrl);
    const read = createWsReader(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    expect(await read()).toMatchObject({ type: "ready" });

    ws.send(JSON.stringify({ type: "browser-watch" }));
    expect(await read()).toMatchObject({
      type: "browser-state",
      state: { activeTabId: "tab-1" },
    });
    expect(await read()).toMatchObject({
      type: "browser-mirror-status",
      status: { status: "starting" },
    });
    expect(await read()).toMatchObject({
      type: "browser-mirror-status",
      status: { status: "active" },
    });
    expect(setAutomationSession).toHaveBeenCalledWith("remote-browser-mirror", true);
    expect(revealPanel).not.toHaveBeenCalled();
    ws.close();
    await vi.waitFor(() => {
      expect(setAutomationSession).toHaveBeenCalledWith("remote-browser-mirror", false);
    });
  });

  it("serves port discovery/forwarding via the injected gateway, scope-gated", async () => {
    // A real loopback TCP echo server stands in for a "dev server" the phone
    // wants to reach through the forward.
    const echo = createNetServer((socket) => socket.pipe(socket));
    await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
    const targetPort = (echo.address() as AddressInfo).port;

    const gateway = new RemotePortForwardGateway({
      bindHost: "127.0.0.1",
      // The forward allowlist (shared with the discovery scan): this test's
      // stand-in dev server port, in place of the curated dev-port list.
      candidatePorts: [targetPort],
    });
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
      portForward: gateway,
    });
    servers.push(server);
    const info = await server.start();

    const forwardToken = await issueAccessToken(info, ["ports:forward"]);
    // The startup pairing credential is one-time-use; mint a fresh one for
    // the second (scope-limited) token exchange.
    const readOnlyCredential = new URLSearchParams(
      new URL(await server.issuePairingUrl()).hash.slice(1),
    ).get("token");
    const readOnlyTokenResponse = await fetch(new URL("/oauth/token", info.httpBaseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grantType: "pairing-token",
        credential: readOnlyCredential,
        scopes: ["session:read"],
      }),
    });
    const readOnlyToken = ((await readOnlyTokenResponse.json()) as { accessToken: string })
      .accessToken;

    // Missing the ports:forward scope is rejected.
    const forbidden = await fetch(new URL("/api/ports", info.httpBaseUrl), {
      headers: { authorization: `Bearer ${readOnlyToken}` },
    });
    expect(forbidden.status).toBe(403);

    const headers = {
      authorization: `Bearer ${forwardToken}`,
      "content-type": "application/json",
      [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
    };

    const emptyState = await fetch(new URL("/api/ports", info.httpBaseUrl), { headers });
    expect(emptyState.status).toBe(200);
    // The discovery scan probes the SAME allowlist the forward gate admits
    // (here: just the echo server's port, which it detects).
    await expect(emptyState.json()).resolves.toEqual({
      detected: [{ port: targetPort, protocol: "unknown" }],
      forwards: [],
    });

    const forwardResponse = await fetch(new URL("/api/ports/forward", info.httpBaseUrl), {
      method: "POST",
      headers,
      body: JSON.stringify({ targetPort }),
    });
    expect(forwardResponse.status).toBe(200);
    const forwardResult = (await forwardResponse.json()) as {
      forward: { id: string; targetPort: number; listenPort: number };
    };
    expect(forwardResult.forward.targetPort).toBe(targetPort);

    // Idempotent: forwarding the same target port again returns the same forward.
    // The connect ticket is deliberately NOT compared: each forward call mints
    // a fresh credential (old tickets stay valid until their own TTL), so
    // only the forward identity and presence of a ticket are stable.
    const secondForwardResponse = await fetch(new URL("/api/ports/forward", info.httpBaseUrl), {
      method: "POST",
      headers,
      body: JSON.stringify({ targetPort }),
    });
    const secondResult = (await secondForwardResponse.json()) as {
      forward: { id: string; targetPort: number; listenPort: number };
      connectTicket: string;
    };
    expect(secondResult.forward).toEqual(forwardResult.forward);
    expect(typeof secondResult.connectTicket).toBe("string");
    expect(secondResult.connectTicket.length).toBeGreaterThan(0);

    // Raw forward connections are credential-gated (plan item 4.5): an
    // unauthenticated connect is destroyed without reaching the echo server.
    const unauthenticated = connect(forwardResult.forward.listenPort, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      unauthenticated.once("connect", () => resolve());
      unauthenticated.once("error", reject);
    });
    const unauthClosed = new Promise<"closed">((resolve) =>
      unauthenticated.once("close", () => resolve("closed")),
    );
    unauthenticated.write("GET / HTTP/1.1\r\nHost: t\r\n\r\n");
    expect(await unauthClosed).toBe("closed");
    unauthenticated.end();

    // The paired client authenticates with the per-forward connect ticket
    // minted through the authenticated gateway API, then bytes round-trip
    // through the forward to the echo server.
    const connectTicket = gateway.mintConnectTicket(forwardResult.forward.id, "test-session");
    const client = connect(forwardResult.forward.listenPort, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      client.once("connect", () => resolve());
      client.once("error", reject);
    });
    const echoed = await new Promise<string>((resolve) => {
      client.once("data", (data) => resolve(data.toString("utf8")));
      client.write(`${connectTicket}\nping`);
    });
    expect(echoed).toBe("ping");
    client.end();

    const stateWithForward = await fetch(new URL("/api/ports", info.httpBaseUrl), { headers });
    await expect(stateWithForward.json()).resolves.toMatchObject({
      forwards: [{ id: forwardResult.forward.id, targetPort }],
    });

    const unforwardResponse = await fetch(new URL("/api/ports/unforward", info.httpBaseUrl), {
      method: "POST",
      headers,
      body: JSON.stringify({ id: forwardResult.forward.id }),
    });
    expect(unforwardResponse.status).toBe(200);
    await expect(unforwardResponse.json()).resolves.toEqual({ ok: true });

    const stateAfterUnforward = await fetch(new URL("/api/ports", info.httpBaseUrl), { headers });
    await expect(stateAfterUnforward.json()).resolves.toMatchObject({ forwards: [] });

    await new Promise<void>((resolve) => echo.close(() => resolve()));
  });

  it("returns ports_unavailable when no port-forward gateway is injected", async () => {
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["ports:forward"]);

    const response = await fetch(new URL("/api/ports", info.httpBaseUrl), {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "ports_unavailable" },
    });
  });

  it("proxies HTTP requests to a forwarded dev server through the isolated child-origin session", async () => {
    const upstream = await startUpstreamHttpServer();
    const gateway = new RemotePortForwardGateway({
      bindHost: "127.0.0.1",
      candidatePorts: [upstream.port],
    });
    const forwardOrigin = makeForwardOrigin();
    const portProxy = new PortProxy({ gateway, forwardOrigin });
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
      portForward: gateway,
      portProxy,
      forwardOrigin,
    });
    servers.push(server);
    const info = await server.start();
    const serverPort = Number(new URL(info.httpBaseUrl).port);

    const token = await issueAccessToken(info, ["ports:forward"]);
    const headers = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
    };

    const forwardResponse = await fetch(new URL("/api/ports/forward", info.httpBaseUrl), {
      method: "POST",
      headers,
      body: JSON.stringify({ targetPort: upstream.port }),
    });
    const forwardResult = (await forwardResponse.json()) as {
      forward: { id: string };
      enterPath: string;
    };
    expect(forwardResult.enterPath).toMatch(
      new RegExp(`^/forward/${forwardResult.forward.id}/enter\\?fwt=.+`),
    );

    // `POST /api/ports/enter` mints a fresh token for an already-open forward
    // (what the browser client calls right before opening the tab).
    const enterMintResponse = await fetch(new URL("/api/ports/enter", info.httpBaseUrl), {
      method: "POST",
      headers,
      body: JSON.stringify({ id: forwardResult.forward.id }),
    });
    expect(enterMintResponse.status).toBe(200);
    const enterMintResult = (await enterMintResponse.json()) as { enterPath: string };
    expect(enterMintResult.enterPath).not.toBe(forwardResult.enterPath);

    // Two-hop entry: the API-origin enter route redirects (no cookie!) to the
    // isolated child origin's exchange, which mints the __Host- session there.
    const session = await enterChildOrigin(
      serverPort,
      enterMintResult.enterPath,
      forwardResult.forward.id,
    );

    const rootResponse = await rawRequestWithAuthority({
      port: serverPort,
      path: "/",
      authority: session.childAuthority,
      headers: { cookie: session.cookie },
    });
    expect(rootResponse.status).toBe(200);
    await expect(rootResponse.text()).resolves.toContain('"url":"/"');
    await expect(rootResponse.text()).resolves.toContain(`"host":"localhost:${upstream.port}"`);

    // Absolute nested path + query string proxy verbatim, and the upstream
    // sees the rewritten Host (not the remote-access server's own host:port).
    const nestedResponse = await rawRequestWithAuthority({
      port: serverPort,
      path: "/some/nested/path?q=1",
      authority: session.childAuthority,
      headers: { cookie: session.cookie },
    });
    expect(nestedResponse.status).toBe(200);
    await expect(nestedResponse.text()).resolves.toContain('"url":"/some/nested/path?q=1"');
    await expect(nestedResponse.text()).resolves.toContain(`"host":"localhost:${upstream.port}"`);

    await new Promise<void>((resolve) => upstream.server.close(() => resolve()));
  });

  // Reproduces the real-world defect this pair of IPv6 tests guards against:
  // `vite --port …` (and other tools that bind the bare hostname `localhost`)
  // can end up bound to `::1` only on some systems, so the HTTP reverse proxy
  // must fall back from 127.0.0.1 to ::1, not just the raw TCP forward.
  it.skipIf(!ipv6Supported)(
    "proxies HTTP requests to an IPv6-only forwarded dev server through the isolated child-origin session",
    async () => {
      const upstream = await startUpstreamHttpServer("::1");
      const gateway = new RemotePortForwardGateway({
        bindHost: "127.0.0.1",
        candidatePorts: [upstream.port],
      });
      const forwardOrigin = makeForwardOrigin();
      const portProxy = new PortProxy({ gateway, forwardOrigin });
      const server = createTestServer({
        truncateThreadRuntime: () => {},
        appVersion: "1.0.0",
        identity: { desktopId: "desktop-test", label: "Test Desktop" },
        host: "127.0.0.1",
        port: 0,
        callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
        portForward: gateway,
        portProxy,
        forwardOrigin,
      });
      servers.push(server);
      const info = await server.start();
      const serverPort = Number(new URL(info.httpBaseUrl).port);

      const token = await issueAccessToken(info, ["ports:forward"]);
      const forwardResponse = await fetch(new URL("/api/ports/forward", info.httpBaseUrl), {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        },

        body: JSON.stringify({ targetPort: upstream.port }),
      });
      const forwardResult = (await forwardResponse.json()) as {
        forward: { id: string };
        enterPath: string;
      };

      const session = await enterChildOrigin(
        serverPort,
        forwardResult.enterPath,
        forwardResult.forward.id,
      );
      const rootResponse = await rawRequestWithAuthority({
        port: serverPort,
        path: "/",
        authority: session.childAuthority,
        headers: { cookie: session.cookie },
      });
      expect(rootResponse.status).toBe(200);
      await expect(rootResponse.text()).resolves.toContain('"url":"/"');
      await expect(rootResponse.text()).resolves.toContain(`"host":"localhost:${upstream.port}"`);

      await new Promise<void>((resolve) => upstream.server.close(() => resolve()));
    },
  );

  it("keeps forwarded assets on the child origin and never proxies the API origin", async () => {
    const upstream = await startUpstreamHttpServer();
    const gateway = new RemotePortForwardGateway({
      bindHost: "127.0.0.1",
      candidatePorts: [upstream.port],
    });
    const forwardOrigin = makeForwardOrigin();
    const portProxy = new PortProxy({ gateway, forwardOrigin });
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
      portForward: gateway,
      portProxy,
      forwardOrigin,
    });
    servers.push(server);
    const info = await server.start();
    const serverPort = Number(new URL(info.httpBaseUrl).port);

    const token = await issueAccessToken(info, ["ports:forward"]);
    const forwardResponse = await fetch(new URL("/api/ports/forward", info.httpBaseUrl), {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
      },

      body: JSON.stringify({ targetPort: upstream.port }),
    });
    const forwardResult = (await forwardResponse.json()) as {
      forward: { id: string };
      enterPath: string;
    };
    const session = await enterChildOrigin(
      serverPort,
      forwardResult.enterPath,
      forwardResult.forward.id,
    );

    // On the child origin, `/assets/app.js` reaches the forwarded dev server:
    // the upstream stand-in echoes the request url/host as distinctive JSON,
    // which is nothing the bundled client would ever serve at that path.
    const assetOnChild = await rawRequestWithAuthority({
      port: serverPort,
      path: "/assets/app.js",
      authority: session.childAuthority,
      headers: { cookie: session.cookie },
    });
    expect(assetOnChild.status).toBe(200);
    await expect(assetOnChild.text()).resolves.toContain('"url":"/assets/app.js"');

    // On the API/PWA origin there is no proxy fallback at all: `/assets/*`
    // falls through to the bundled-client lookup — which 404s here since
    // there is no built renderer dist in this test environment — exactly as
    // if no forward existed, even with a valid child-origin cookie attached.
    const assetOnApiOrigin = await fetch(new URL("/assets/app.js", info.httpBaseUrl), {
      headers: { cookie: session.cookie },
    });
    expect(assetOnApiOrigin.status).toBe(404);

    await new Promise<void>((resolve) => upstream.server.close(() => resolve()));
  });

  it("rejects an invalid or expired forward enter token with a plain error page and no cookie", async () => {
    const upstream = await startUpstreamHttpServer();
    const gateway = new RemotePortForwardGateway({
      bindHost: "127.0.0.1",
      candidatePorts: [upstream.port],
    });
    const forwardOrigin = makeForwardOrigin();
    const portProxy = new PortProxy({ gateway, forwardOrigin, enterTokenTtlMs: 0 });
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
      portForward: gateway,
      portProxy,
      forwardOrigin,
    });
    servers.push(server);
    const info = await server.start();

    // An outright bogus token/forward id.
    const invalidResponse = await fetch(
      new URL("/forward/nonexistent-id/enter?fwt=bogus", info.httpBaseUrl),
    );
    expect(invalidResponse.status).toBe(400);
    expect(invalidResponse.headers.getSetCookie()).toEqual([]);
    await expect(invalidResponse.text()).resolves.toContain("<html");

    // A real token configured to expire immediately.
    const token = await issueAccessToken(info, ["ports:forward"]);
    const forwardResponse = await fetch(new URL("/api/ports/forward", info.httpBaseUrl), {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
      },

      body: JSON.stringify({ targetPort: upstream.port }),
    });
    const forwardResult = (await forwardResponse.json()) as { enterPath: string };
    const expiredResponse = await fetch(new URL(forwardResult.enterPath, info.httpBaseUrl));
    expect(expiredResponse.status).toBe(400);
    expect(expiredResponse.headers.getSetCookie()).toEqual([]);

    await new Promise<void>((resolve) => upstream.server.close(() => resolve()));
  });

  it("invalidates a forward's child-origin sessions as soon as the forward is stopped", async () => {
    const upstream = await startUpstreamHttpServer();
    const gateway = new RemotePortForwardGateway({
      bindHost: "127.0.0.1",
      candidatePorts: [upstream.port],
    });
    const forwardOrigin = makeForwardOrigin();
    const portProxy = new PortProxy({ gateway, forwardOrigin });
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
      portForward: gateway,
      portProxy,
      forwardOrigin,
    });
    servers.push(server);
    const info = await server.start();
    const serverPort = Number(new URL(info.httpBaseUrl).port);

    const token = await issueAccessToken(info, ["ports:forward"]);
    const headers = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
    };
    const forwardResponse = await fetch(new URL("/api/ports/forward", info.httpBaseUrl), {
      method: "POST",
      headers,
      body: JSON.stringify({ targetPort: upstream.port }),
    });
    const forwardResult = (await forwardResponse.json()) as {
      forward: { id: string };
      enterPath: string;
    };
    const session = await enterChildOrigin(
      serverPort,
      forwardResult.enterPath,
      forwardResult.forward.id,
    );

    const beforeStop = await rawRequestWithAuthority({
      port: serverPort,
      path: "/",
      authority: session.childAuthority,
      headers: { cookie: session.cookie },
    });
    expect(beforeStop.status).toBe(200);

    const unforwardResponse = await fetch(new URL("/api/ports/unforward", info.httpBaseUrl), {
      method: "POST",
      headers,
      body: JSON.stringify({ id: forwardResult.forward.id }),
    });
    expect(unforwardResponse.status).toBe(200);

    // The recognized child origin never falls through after revocation: the
    // stale session gets a bounded error, never the Poracode PWA page.
    const afterStop = await rawRequestWithAuthority({
      port: serverPort,
      path: "/",
      authority: session.childAuthority,
      headers: { cookie: session.cookie },
    });
    expect(afterStop.status).toBe(404);
    const body = await afterStop.text();
    expect(body).toContain("forward_not_found");
    expect(body).not.toContain("<!doctype html>");

    await new Promise<void>((resolve) => upstream.server.close(() => resolve()));
  });

  it("proxies WebSocket upgrades (e.g. Vite/webpack HMR) on the child origin via the origin-bound session", async () => {
    const upstreamWss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => upstreamWss.once("listening", resolve));
    upstreamWss.on("connection", (ws) => {
      ws.on("message", (data) => ws.send(data.toString()));
    });
    const upstreamPort = (upstreamWss.address() as AddressInfo).port;

    const gateway = new RemotePortForwardGateway({
      bindHost: "127.0.0.1",
      candidatePorts: [upstreamPort],
    });
    const forwardOrigin = makeForwardOrigin();
    const portProxy = new PortProxy({ gateway, forwardOrigin });
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
      portForward: gateway,
      portProxy,
      forwardOrigin,
    });
    servers.push(server);
    const info = await server.start();
    const serverPort = Number(new URL(info.httpBaseUrl).port);

    const token = await issueAccessToken(info, ["ports:forward"]);
    const headers = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
    };
    const forwardResponse = await fetch(new URL("/api/ports/forward", info.httpBaseUrl), {
      method: "POST",
      headers,
      body: JSON.stringify({ targetPort: upstreamPort }),
    });
    const forwardResult = (await forwardResponse.json()) as {
      forward: { id: string };
      enterPath: string;
    };
    const session = await enterChildOrigin(
      serverPort,
      forwardResult.enterPath,
      forwardResult.forward.id,
    );

    // Browser WebSocket: dials loopback but presents the child authority and
    // the exact child Origin (enforced), with the origin-bound session cookie.
    const wsUrl = new URL("/anything", info.httpBaseUrl);
    wsUrl.protocol = "ws:";
    const client = new WebSocket(wsUrl, {
      headers: {
        host: session.childAuthority,
        origin: session.childOrigin,
        cookie: session.cookie,
      },
    });
    await new Promise<void>((resolve, reject) => {
      client.once("open", resolve);
      client.once("error", reject);
    });
    const echoed = await new Promise<string>((resolve, reject) => {
      client.once("message", (data) => resolve(data.toString()));
      client.once("error", reject);
      client.send("ping-through-the-proxy");
    });
    expect(echoed).toBe("ping-through-the-proxy");
    client.close();

    // A foreign Origin is rejected even with the session cookie.
    const foreign = new WebSocket(wsUrl, {
      headers: {
        host: session.childAuthority,
        origin: "https://evil.example",
        cookie: session.cookie,
      },
    });
    await expect(
      new Promise<void>((resolve, reject) => {
        foreign.once("open", resolve);
        foreign.once("error", reject);
      }),
    ).rejects.toBeInstanceOf(Error);

    await new Promise<void>((resolve) => upstreamWss.close(() => resolve()));
  });

  it("never lets a child-origin session cookie satisfy or proxy reserved app routes on the API origin", async () => {
    const upstream = await startUpstreamHttpServer();
    const gateway = new RemotePortForwardGateway({
      bindHost: "127.0.0.1",
      candidatePorts: [upstream.port],
    });
    const forwardOrigin = makeForwardOrigin();
    const portProxy = new PortProxy({ gateway, forwardOrigin });
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
      portForward: gateway,
      portProxy,
      forwardOrigin,
    });
    servers.push(server);
    const info = await server.start();
    const serverPort = Number(new URL(info.httpBaseUrl).port);

    const token = await issueAccessToken(info, ["ports:forward"]);
    const headers = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
    };
    const forwardResponse = await fetch(new URL("/api/ports/forward", info.httpBaseUrl), {
      method: "POST",
      headers,
      body: JSON.stringify({ targetPort: upstream.port }),
    });
    const forwardResult = (await forwardResponse.json()) as {
      forward: { id: string };
      enterPath: string;
    };
    const session = await enterChildOrigin(
      serverPort,
      forwardResult.enterPath,
      forwardResult.forward.id,
    );

    // `/api/snapshot` on the API origin is a reserved app route: a forward
    // session cookie alone must not satisfy it — it still requires its own
    // bearer token.
    const snapshotResponse = await fetch(new URL("/api/snapshot", info.httpBaseUrl), {
      headers: { cookie: session.cookie },
    });
    expect(snapshotResponse.status).toBe(401);

    // And `/` on the API origin serves the Poracode app entry, never the
    // forwarded dev server — the session is bound to the child origin only.
    const rootResponse = await fetch(new URL("/", info.httpBaseUrl), {
      headers: { cookie: session.cookie },
    });
    expect(rootResponse.status).toBe(200);
    await expect(rootResponse.text()).resolves.toContain("<!doctype html>");

    await new Promise<void>((resolve) => upstream.server.close(() => resolve()));
  });

  it("404s the proxy fallthrough path when there is no forward session cookie", async () => {
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(server);
    const info = await server.start();

    const response = await fetch(new URL("/some/random/path", info.httpBaseUrl));
    expect(response.status).toBe(404);
  });

  it("serves and updates remote-editable settings", async () => {
    let stored: RemoteSettings = pickRemoteSettings({
      ...defaultSharedSettings,
      enabledMcpServers: { browser: true, crossagents: false },
      disabledBuiltInMcpServers: { chrome: true },
    });
    const update = vi.fn<(patch: Partial<RemoteSettings>) => RemoteSettings>((patch) => {
      stored = { ...stored, ...patch };
      return stored;
    });
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
      settings: {
        read: () => stored,
        update,
        readMcpServers: () => ({ servers: [] }),
        commandMcpServers: async () => ({ servers: [] }),
        resolveScope: () => ({ servers: [] }),
        resolveServer: () => {
          throw new Error("not used");
        },
      },
    });
    servers.push(server);
    const info = await server.start();

    const pairing = new URL(info.pairingUrl);
    const credential = new URLSearchParams(pairing.hash.slice(1)).get("token");
    const tokenResponse = await fetch(new URL("/oauth/token", info.httpBaseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ grantType: "pairing-token", credential }),
    });
    const token = (await tokenResponse.json()) as { accessToken: string };
    const auth = {
      authorization: `Bearer ${token.accessToken}`,
      [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
    };

    const getResponse = await fetch(new URL("/api/settings", info.httpBaseUrl), {
      headers: auth,
    });
    expect(getResponse.status).toBe(200);
    await expect(getResponse.json()).resolves.toMatchObject({
      settings: {
        titleGenProvider: defaultSharedSettings.titleGenProvider,
        enabledMcpServers: { browser: true, crossagents: false },
        disabledBuiltInMcpServers: { chrome: true },
      },
    });

    const postResponse = await fetch(new URL("/api/settings", info.httpBaseUrl), {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({
        titleGenProvider: "claude",
        titleGenModel: "claude-haiku-4-5-20251001",
        enabledMcpServers: { browser: true, crossagents: true },
        // Unknown keys are stripped by the schema, not persisted.
        providerConfigs: { evil: true },
      }),
    });
    expect(postResponse.status).toBe(200);
    await expect(postResponse.json()).resolves.toMatchObject({
      settings: {
        titleGenProvider: "claude",
        titleGenModel: "claude-haiku-4-5-20251001",
        enabledMcpServers: { browser: true, crossagents: true },
      },
    });
    expect(update).toHaveBeenCalledWith({
      titleGenProvider: "claude",
      titleGenModel: "claude-haiku-4-5-20251001",
      enabledMcpServers: { browser: true, crossagents: true },
    });
    expect(stored.titleGenProvider).toBe("claude");
    expect(stored.enabledMcpServers).toEqual({ browser: true, crossagents: true });
  });

  it("maps settings authority conflict and overload refusals to explicit 409/429", async () => {
    const stored: RemoteSettings = pickRemoteSettings({ ...defaultSharedSettings });
    const refusals: SettingsWriteRefusedError[] = [
      new SettingsWriteRefusedError("conflict", "settings patch conflicted and was not applied."),
      new SettingsWriteRefusedError(
        "overloaded",
        "refused by the settings authority; retry later.",
      ),
    ];
    let refusalIndex = 0;
    const update = vi.fn<(patch: Partial<RemoteSettings>) => Promise<RemoteSettings>>(() =>
      Promise.reject(refusals[refusalIndex++]!),
    );
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
      settings: {
        read: () => stored,
        update,
        readMcpServers: () => ({ servers: [] }),
        commandMcpServers: async () => ({ servers: [] }),
        resolveScope: () => ({ servers: [] }),
        resolveServer: () => {
          throw new Error("not used");
        },
      },
    });
    servers.push(server);
    const info = await server.start();

    const pairing = new URL(info.pairingUrl);
    const credential = new URLSearchParams(pairing.hash.slice(1)).get("token");
    const tokenResponse = await fetch(new URL("/oauth/token", info.httpBaseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ grantType: "pairing-token", credential }),
    });
    const token = (await tokenResponse.json()) as { accessToken: string };
    const auth = {
      authorization: `Bearer ${token.accessToken}`,
      [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
    };

    // Conflict: conflict-explicit status and payload, never a generic 500.
    const conflictResponse = await fetch(new URL("/api/settings", info.httpBaseUrl), {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ titleGenProvider: "claude" }),
    });
    expect(conflictResponse.status).toBe(409);
    await expect(conflictResponse.json()).resolves.toMatchObject({
      error: { code: "settings_conflict" },
    });

    // Overload: retry-later semantics on the wire (429), non-committing.
    const overloadResponse = await fetch(new URL("/api/settings", info.httpBaseUrl), {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ titleGenProvider: "claude" }),
    });
    expect(overloadResponse.status).toBe(429);
    await expect(overloadResponse.json()).resolves.toMatchObject({
      error: { code: "settings_overloaded" },
    });

    // An unrelated gateway failure is still an internal error, not a conflict.
    const broken = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
      settings: {
        read: () => stored,
        update: () => Promise.reject(new Error("disk on fire")),
        readMcpServers: () => ({ servers: [] }),
        commandMcpServers: async () => ({ servers: [] }),
        resolveScope: () => ({ servers: [] }),
        resolveServer: () => {
          throw new Error("not used");
        },
      },
    });
    servers.push(broken);
    const brokenInfo = await broken.start();
    const brokenPairing = new URL(brokenInfo.pairingUrl);
    const brokenCredential = new URLSearchParams(brokenPairing.hash.slice(1)).get("token");
    const brokenTokenResponse = await fetch(new URL("/oauth/token", brokenInfo.httpBaseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ grantType: "pairing-token", credential: brokenCredential }),
    });
    const brokenToken = (await brokenTokenResponse.json()) as { accessToken: string };
    const internalResponse = await fetch(new URL("/api/settings", brokenInfo.httpBaseUrl), {
      method: "POST",
      headers: {
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        authorization: `Bearer ${brokenToken.accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ titleGenProvider: "claude" }),
    });
    expect(internalResponse.status).toBe(500);
    await expect(internalResponse.json()).resolves.toMatchObject({
      error: { code: "internal_error" },
    });
  });

  it("keeps MCP operation credentials on the host and requires project management", async () => {
    const secretServer = {
      id: "secret-server",
      name: "Secret Server",
      description: "",
      enabled: true,
      timeoutMs: 30_000,
      transport: {
        type: "http" as const,
        url: "https://mcp.example.test/api?token=url-secret",
        headers: { Authorization: "Bearer header-secret" },
      },
    };
    const callSupervisor = vi.fn<
      (name: string, payload: unknown) => Promise<Record<string, unknown>>
    >(async (name) => {
      if (name === "probeMcpServer") {
        return {
          status: "available",
          latencyMs: 12,
          environment: { runtime: "host", projectScoped: false },
          toolCount: 1,
          tools: ["read"],
        };
      }
      if (name === "getMcpOauthStatus") {
        return { authenticatedUrls: [secretServer.transport.url] };
      }
      throw new Error(`Unexpected supervisor procedure: ${name}`);
    });
    const stored = pickRemoteSettings(defaultSharedSettings);
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: callSupervisor as unknown as RemoteAccessServerOptions["callSupervisor"],
      settings: {
        read: () => stored,
        update: () => stored,
        readMcpServers: () => ({ servers: [] }),
        commandMcpServers: async () => ({ servers: [] }),
        resolveScope: () => ({ servers: [secretServer] }),
        resolveServer: () => ({ server: secretServer }),
      },
    });
    servers.push(server);
    const info = await server.start();
    const readOnlyToken = await issueAccessToken(info, ["session:read"]);
    const manageToken = await issueAccessToken(
      { ...info, pairingUrl: await server.issuePairingUrl() },
      ["projects:manage"],
    );
    const endpoint = new URL("/api/settings/mcp-servers/operation", info.httpBaseUrl);

    const forbidden = await fetch(endpoint, {
      method: "POST",
      headers: {
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        authorization: `Bearer ${readOnlyToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        kind: "probe",
        scope: { kind: "global" },
        serverId: "secret-server",
      }),
    });
    expect(forbidden.status).toBe(403);
    expect(callSupervisor).not.toHaveBeenCalled();

    const probe = await fetch(endpoint, {
      method: "POST",
      headers: {
        authorization: `Bearer ${manageToken}`,
        "content-type": "application/json",
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
      },

      body: JSON.stringify({
        kind: "probe",
        scope: { kind: "global" },
        serverId: "secret-server",
      }),
    });
    expect(probe.status).toBe(200);
    const probeBody = JSON.stringify(await probe.json());
    expect(probeBody).not.toContain("url-secret");
    expect(probeBody).not.toContain("header-secret");

    const status = await fetch(endpoint, {
      method: "POST",
      headers: {
        authorization: `Bearer ${manageToken}`,
        "content-type": "application/json",
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
      },

      body: JSON.stringify({ kind: "oauth-status", scope: { kind: "global" } }),
    });
    await expect(status.json()).resolves.toEqual({
      kind: "oauth-status",
      authenticatedServerIds: ["secret-server"],
    });
    expect(callSupervisor).toHaveBeenNthCalledWith(1, "probeMcpServer", {
      server: secretServer,
    });
    expect(callSupervisor).toHaveBeenNthCalledWith(2, "getMcpOauthStatus", {});
  });

  it("serves and updates project notes with read and operate scopes", async () => {
    const project = createTestProject();
    const notes: ProjectNotes = {
      projectId: project.id,
      doc: { type: "doc", content: [] },
      todos: [
        {
          id: "todo-1",
          text: "Review the panel",
          done: false,
          createdAt: "2026-07-23T00:00:00.000Z",
        },
      ],
      updatedAt: "2026-07-23T00:00:00.000Z",
    };
    vi.mocked(dbGetProject).mockReturnValue(project);
    notesStore.read.mockResolvedValue(notes);

    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(server);
    const info = await server.start();

    const readToken = await issueAccessToken(info, ["session:read"]);
    const readHeaders = {
      authorization: `Bearer ${readToken}`,
      "content-type": "application/json",
      [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
    };
    const getResponse = await fetch(
      new URL(`/api/projects/${project.id}/notes`, info.httpBaseUrl),
      { headers: readHeaders },
    );
    expect(getResponse.status).toBe(200);
    await expect(getResponse.json()).resolves.toEqual({ notes, guardedWrites: 1 });

    const deniedWrite = await fetch(
      new URL(`/api/projects/${project.id}/notes`, info.httpBaseUrl),
      {
        method: "POST",
        headers: readHeaders,
        body: JSON.stringify(notes),
      },
    );
    expect(deniedWrite.status).toBe(403);

    const operateToken = await issueAccessToken(
      { ...info, pairingUrl: await server.issuePairingUrl() },
      ["session:operate"],
    );
    const writeResponse = await fetch(
      new URL(`/api/projects/${project.id}/notes`, info.httpBaseUrl),
      {
        method: "POST",
        headers: {
          [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
          authorization: `Bearer ${operateToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(notes),
      },
    );
    expect(writeResponse.status).toBe(200);
    expect(notesStore.setLegacy).toHaveBeenCalledWith(notes);

    const replacement = { doc: notes.doc, todos: notes.todos };
    const saved = { ...notes, revision: "next" };
    notesStore.compareAndSet
      .mockResolvedValueOnce({ status: "saved", notes: saved })
      .mockResolvedValueOnce({ status: "conflict", notes: saved });
    for (const status of ["saved", "conflict"]) {
      const response = await fetch(new URL(`/api/projects/${project.id}/notes`, info.httpBaseUrl), {
        method: "POST",
        headers: { ...readHeaders, authorization: `Bearer ${operateToken}` },
        body: JSON.stringify({ baseRevision: null, replacement }),
      });
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ result: { status, notes: saved } });
    }
    expect(notesStore.compareAndSet).toHaveBeenCalledWith({
      projectId: project.id,
      baseRevision: null,
      replacement,
    });
    expect(notesStore.setLegacy).toHaveBeenCalledTimes(1);
  });

  it("lists and modifies device schedules with read and operate scopes", async () => {
    let stored: ScheduledTask[] = [];
    const input: ScheduledTaskInput = {
      name: "Daily brief",
      prompt: "Summarize my priorities.",
      agentKind: "claude:home",
      config: { model: "claude-fable-5", effort: "high" },
      recurrence: { kind: "weekly", days: [1, 2, 3, 4, 5], time: "08:00" },
      enabled: true,
    };
    const create = vi.fn<(task: ScheduledTaskInput) => ScheduledTask>((task) => {
      const created: ScheduledTask = {
        id: "d2ac39e9-14ac-4776-9279-37a1e455a5db",
        ...task,
        nextRunAt: "2026-07-13T15:00:00.000Z",
        lastRunAt: null,
        lastCompletedAt: null,
        lastStatus: "never",
        lastResult: null,
        lastError: null,
        createdAt: "2026-07-10T12:00:00.000Z",
        updatedAt: "2026-07-10T12:00:00.000Z",
      };
      stored = [created];
      return created;
    });
    const scheduleRuns: ScheduledTaskRun[] = [
      {
        id: "995f9ee6-83de-44da-a90a-4f4e3425bbac",
        scheduleId: "d2ac39e9-14ac-4776-9279-37a1e455a5db",
        threadId: "085f4c5f-b8cf-407e-ae52-f53dbfb34fcb",
        startedAt: "2026-07-10T12:00:00.000Z",
        completedAt: null,
        status: "running",
        summary: null,
        error: null,
      },
    ];
    const runs = vi.fn<(id: string) => ScheduledTaskRun[]>((id) =>
      scheduleRuns.filter((run) => run.scheduleId === id),
    );
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
      schedules: {
        list: async () => stored,
        runs,
        create,
        update: (id, task) => {
          const next = { ...stored[0]!, ...task, id };
          stored = [next];
          return next;
        },
        delete: (id) => {
          stored = stored.filter((task) => task.id !== id);
        },
        runNow: (id) => {
          const next = { ...stored[0]!, id, lastStatus: "running" as const };
          stored = [next];
          return next;
        },
      },
    });
    servers.push(server);
    const info = await server.start();

    const readToken = await issueAccessToken(info, ["session:read"]);
    const readHeaders = {
      authorization: `Bearer ${readToken}`,
      [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
    };
    const emptyResponse = await fetch(new URL("/api/schedules", info.httpBaseUrl), {
      headers: readHeaders,
    });
    expect(emptyResponse.status).toBe(200);
    await expect(emptyResponse.json()).resolves.toEqual({ schedules: [] });

    const runsURL = new URL("/api/schedules/runs", info.httpBaseUrl);
    runsURL.searchParams.set("id", "d2ac39e9-14ac-4776-9279-37a1e455a5db");
    const runsResponse = await fetch(runsURL, { headers: readHeaders });
    expect(runsResponse.status).toBe(200);
    await expect(runsResponse.json()).resolves.toEqual({ runs: scheduleRuns });
    expect(runs).toHaveBeenCalledWith("d2ac39e9-14ac-4776-9279-37a1e455a5db");

    const denied = await fetch(new URL("/api/schedules/command", info.httpBaseUrl), {
      method: "POST",
      headers: { ...readHeaders, "content-type": "application/json" },
      body: JSON.stringify({ kind: "create", task: input }),
    });
    expect(denied.status).toBe(403);

    const pairing = new URL(await server.issuePairingUrl());
    const credential = new URLSearchParams(pairing.hash.slice(1)).get("token");
    const tokenResponse = await fetch(new URL("/oauth/token", info.httpBaseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grantType: "pairing-token",
        credential,
        scopes: ["session:operate"],
      }),
    });
    const operateToken = ((await tokenResponse.json()) as { accessToken: string }).accessToken;
    const createResponse = await fetch(new URL("/api/schedules/command", info.httpBaseUrl), {
      method: "POST",
      headers: {
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        authorization: `Bearer ${operateToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ kind: "create", task: input }),
    });
    expect(createResponse.status).toBe(200);
    await expect(createResponse.json()).resolves.toMatchObject({
      schedule: { name: "Daily brief", agentKind: "claude:home" },
      schedules: [{ name: "Daily brief" }],
    });
    expect(create).toHaveBeenCalledWith(input);
  });

  it("reads and modifies PR automation with read and operate scopes", async () => {
    let stored: PrWatch | null = null;
    const upsert = vi.fn<(input: PrWatchInput) => PrWatch>((input) => {
      stored = {
        ...input,
        lastCommentCursor: null,
        lastReviewCommentCursor: null,
        lastReviewCursor: null,
        lastCheckKey: null,
        activeThreadId: null,
        lastError: null,
        blockedReason: null,
      };
      return stored;
    });
    const remove = vi.fn<(projectId: string, prNumber: number) => void>(() => {
      stored = null;
    });
    const requestCheck = vi.fn<(projectId: string, prNumber: number) => void>();
    const syncAgent = vi.fn<(agent: PrWatchAgentSync) => void>();
    const upsertScoped = vi.fn<(input: ForgePrWatchInput) => Promise<PrWatch>>(async (input) =>
      upsert(input),
    );
    const prWatches: NonNullable<RemoteAccessServerOptions["prWatches"]> = {
      get: () => stored,
      requestCheck,
      upsert,
      upsertScoped,
      delete: remove,
      syncAgent,
    };
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
      prWatches,
    });
    servers.push(server);
    const info = await server.start();

    const readToken = await issueAccessToken(info, ["session:read"]);
    const readHeaders = {
      authorization: `Bearer ${readToken}`,
      "content-type": "application/json",
      [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
    };
    const emptyResponse = await fetch(
      new URL("/api/pr-watches?projectId=project-1&prNumber=42", info.httpBaseUrl),
      { headers: readHeaders },
    );
    expect(emptyResponse.status).toBe(200);
    await expect(emptyResponse.json()).resolves.toEqual({ watch: null });

    const input: PrWatchInput = {
      projectId: "project-1",
      prNumber: 42,
      headBranch: "feature/mobile",
      worktreePath: "/repo/worktree",
      watchEnabled: true,
      autoMerge: true,
      agentKind: "codex",
      config: { model: "gpt-5.6-sol", effort: "high" },
    };
    const deniedWrite = await fetch(new URL("/api/pr-watches", info.httpBaseUrl), {
      method: "POST",
      headers: readHeaders,
      body: JSON.stringify(input),
    });
    expect(deniedWrite.status).toBe(403);

    const operateToken = await issueAccessToken(
      { ...info, pairingUrl: await server.issuePairingUrl() },
      ["session:operate"],
    );
    const operateHeaders = {
      authorization: `Bearer ${operateToken}`,
      "content-type": "application/json",
      [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
    };
    const upsertResponse = await fetch(new URL("/api/pr-watches", info.httpBaseUrl), {
      method: "POST",
      headers: operateHeaders,
      body: JSON.stringify(input),
    });
    expect(upsertResponse.status).toBe(200);
    await expect(upsertResponse.json()).resolves.toMatchObject({
      watch: {
        projectId: "project-1",
        prNumber: 42,
        autoMerge: true,
      },
    });
    expect(upsert).toHaveBeenCalledWith(input);

    const scopedInput: ForgePrWatchInput = {
      ...input,
      reviewScope: {
        version: 1,
        forge: "gitlab",
        host: "https://git.example/gitlab",
        repository: "group/app",
        account: { forge: "gitlab", host: "https://git.example/gitlab", login: "alice" },
      },
    };
    const deniedScoped = await fetch(new URL("/api/pr-watches/scoped", info.httpBaseUrl), {
      method: "POST",
      headers: readHeaders,
      body: JSON.stringify(scopedInput),
    });
    expect(deniedScoped.status).toBe(403);
    expect(upsertScoped).not.toHaveBeenCalled();
    const scopedResponse = await fetch(new URL("/api/pr-watches/scoped", info.httpBaseUrl), {
      method: "POST",
      headers: operateHeaders,
      body: JSON.stringify(scopedInput),
    });
    expect(scopedResponse.status).toBe(200);
    await expect(scopedResponse.json()).resolves.toMatchObject({
      watch: { reviewScope: scopedInput.reviewScope },
    });
    expect(upsertScoped).toHaveBeenCalledExactlyOnceWith(scopedInput);
    const futureScope = await fetch(new URL("/api/pr-watches/scoped", info.httpBaseUrl), {
      method: "POST",
      headers: operateHeaders,
      body: JSON.stringify({ ...scopedInput, reviewScope: { version: 999, opaque: "preserve" } }),
    });
    expect(futureScope.status).toBe(400);
    expect(upsertScoped).toHaveBeenCalledTimes(1);

    delete prWatches.upsertScoped;
    const unsupportedScope = await fetch(new URL("/api/pr-watches/scoped", info.httpBaseUrl), {
      method: "POST",
      headers: operateHeaders,
      body: JSON.stringify(scopedInput),
    });
    expect(unsupportedScope.status).toBe(501);
    await expect(unsupportedScope.json()).resolves.toMatchObject({
      error: { code: "forge_watch_scope_unavailable" },
    });
    expect(upsertScoped).toHaveBeenCalledTimes(1);
    expect(upsert).toHaveBeenCalledTimes(2);

    const checkResponse = await fetch(new URL("/api/pr-watches/check", info.httpBaseUrl), {
      method: "POST",
      headers: operateHeaders,
      body: JSON.stringify({ projectId: "project-1", prNumber: 42 }),
    });
    expect(checkResponse.status).toBe(200);
    expect(requestCheck).toHaveBeenCalledWith("project-1", 42);

    const agent = {
      projectId: "project-1",
      agentKind: "codex",
      config: { model: "gpt-5.6-sol", effort: "high" },
    };
    const syncResponse = await fetch(new URL("/api/pr-watches/agent", info.httpBaseUrl), {
      method: "POST",
      headers: operateHeaders,
      body: JSON.stringify(agent),
    });
    expect(syncResponse.status).toBe(200);
    expect(syncAgent).toHaveBeenCalledWith(agent);

    const deleteResponse = await fetch(new URL("/api/pr-watches", info.httpBaseUrl), {
      method: "DELETE",
      headers: operateHeaders,
      body: JSON.stringify({ projectId: "project-1", prNumber: 42 }),
    });
    expect(deleteResponse.status).toBe(200);
    expect(remove).toHaveBeenCalledWith("project-1", 42);
    expect(stored).toBeNull();
  });

  it("serves profile devices/stats reads and the identity write, gated by scope", async ({
    onTestFinished,
  }) => {
    onTestFinished(await openNativeTestDatabase());
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(server);
    const info = await server.start();

    async function pair(scopes: readonly string[]): Promise<string> {
      const pairing = new URL(await server.issuePairingUrl());
      const credential = new URLSearchParams(pairing.hash.slice(1)).get("token");
      const tokenResponse = await fetch(new URL("/oauth/token", info.httpBaseUrl), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ grantType: "pairing-token", credential, scopes }),
      });
      const token = (await tokenResponse.json()) as { accessToken: string };
      return token.accessToken;
    }

    const readToken = await pair(["session:read"]);
    const readHeaders = {
      authorization: `Bearer ${readToken}`,
      "content-type": "application/json",
      [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
    };

    const devicesResponse = await fetch(new URL("/api/profile/devices", info.httpBaseUrl), {
      headers: readHeaders,
    });
    expect(devicesResponse.status).toBe(200);
    const devices = (await devicesResponse.json()) as {
      devices: Array<{ id: string; isCurrent?: boolean }>;
      currentDeviceId: string;
    };
    expect(devices.currentDeviceId).toBeTruthy();
    expect(devices.devices.some((d) => d.id === devices.currentDeviceId)).toBe(true);

    const coreStatsResponse = await fetch(new URL("/api/profile/core-stats", info.httpBaseUrl), {
      method: "POST",
      headers: readHeaders,
      body: JSON.stringify({ utcOffsetMinutes: 0 }),
    });
    expect(coreStatsResponse.status).toBe(200);
    await expect(coreStatsResponse.json()).resolves.toMatchObject({
      scope: "device",
      identity: { plan: "Local" },
    });

    const tokenStatsResponse = await fetch(new URL("/api/profile/token-stats", info.httpBaseUrl), {
      method: "POST",
      headers: readHeaders,
      body: JSON.stringify({ utcOffsetMinutes: 0 }),
    });
    expect(tokenStatsResponse.status).toBe(200);
    await expect(tokenStatsResponse.json()).resolves.toMatchObject({ available: false });

    // A malformed stats request (missing the required utcOffsetMinutes) is a
    // client error, not a 500.
    const invalidStatsResponse = await fetch(new URL("/api/profile/core-stats", info.httpBaseUrl), {
      method: "POST",
      headers: readHeaders,
      body: JSON.stringify({}),
    });
    expect(invalidStatsResponse.status).toBe(400);
    await expect(invalidStatsResponse.json()).resolves.toMatchObject({
      error: { code: "invalid_request" },
    });

    // Identity writes require session:operate; a read-only token is refused.
    const deniedIdentityResponse = await fetch(new URL("/api/profile/identity", info.httpBaseUrl), {
      method: "POST",
      headers: readHeaders,
      body: JSON.stringify({ name: "Ada", handle: "ada", avatarColor: "oklch(0.6 0.1 200)" }),
    });
    expect(deniedIdentityResponse.status).toBe(403);
    await expect(deniedIdentityResponse.json()).resolves.toMatchObject({
      error: { code: "missing_scope" },
    });

    const operateToken = await pair(["session:read", "session:operate"]);
    const operateHeaders = {
      authorization: `Bearer ${operateToken}`,
      "content-type": "application/json",
      [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
    };
    const identityResponse = await fetch(new URL("/api/profile/identity", info.httpBaseUrl), {
      method: "POST",
      headers: operateHeaders,
      body: JSON.stringify({
        name: "Ada Lovelace",
        handle: "@Ada!",
        avatarColor: "oklch(0.6 0.1 200)",
      }),
    });
    expect(identityResponse.status).toBe(200);
    await expect(identityResponse.json()).resolves.toMatchObject({
      identity: { name: "Ada Lovelace", handle: "ada" },
    });

    // The write persisted: a fresh core-stats read echoes the updated identity.
    const afterWriteResponse = await fetch(new URL("/api/profile/core-stats", info.httpBaseUrl), {
      method: "POST",
      headers: readHeaders,
      body: JSON.stringify({ utcOffsetMinutes: 0 }),
    });
    await expect(afterWriteResponse.json()).resolves.toMatchObject({
      identity: { name: "Ada Lovelace", handle: "ada" },
    });
  });

  it("forwards allowlisted git calls and enforces scope + allowlist", async () => {
    const calls: Array<{ name: string; payload: unknown }> = [];
    const callSupervisor = vi.fn<RemoteAccessServerOptions["callSupervisor"]>(
      async (name, payload) => {
        calls.push({ name, payload });
        return REMOTE_PROCEDURE_RESULT_FIXTURES[
          name as keyof typeof REMOTE_PROCEDURE_RESULT_FIXTURES
        ] as never;
      },
    );
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor,
    });
    servers.push(server);
    const info = await server.start();

    async function pair(scopes: readonly string[]): Promise<string> {
      // Pairing credentials are single-use, so mint a fresh one per pairing.
      const pairing = new URL(await server.issuePairingUrl());
      const credential = new URLSearchParams(pairing.hash.slice(1)).get("token");
      const response = await fetch(new URL("/oauth/token", info.httpBaseUrl), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ grantType: "pairing-token", credential, scopes }),
      });
      const token = (await response.json()) as { accessToken: string };
      return token.accessToken;
    }

    const fullToken = await pair(["session:read", "session:operate"]);
    const fullHeaders = {
      authorization: `Bearer ${fullToken}`,
      "content-type": "application/json",
      [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
    };
    const projectLocation = { kind: "posix", path: "/tmp/repo" };
    vi.mocked(dbGetProjects).mockReturnValue([
      createTestProject({ location: { kind: "posix", path: "/tmp/repo" } }),
    ]);

    // A read procedure forwards to the supervisor with the validated payload.
    const statusResponse = await fetch(new URL("/api/git/call", info.httpBaseUrl), {
      method: "POST",
      headers: fullHeaders,
      body: JSON.stringify({ procedure: "getGitStatus", payload: { projectLocation } }),
    });
    expect(statusResponse.status).toBe(200);
    await expect(statusResponse.json()).resolves.toEqual({
      result: REMOTE_PROCEDURE_RESULT_FIXTURES.getGitStatus,
    });
    expect(calls).toContainEqual({ name: "getGitStatus", payload: { projectLocation } });

    const dispatchPayload = {
      projectLocation,
      workflowId: 12,
      ref: "main",
      inputs: { release: "true" },
    };
    const cancelPayload = { projectLocation, runId: 34 };
    const forwardedCalls = [
      {
        procedure: "ghListWorkflows",
        payload: { projectLocation },
      },
      {
        procedure: "ghDispatchWorkflow",
        payload: dispatchPayload,
      },
      {
        procedure: "ghCancelWorkflowRun",
        payload: cancelPayload,
      },
      {
        procedure: "rollbackThreadConversation",
        payload: {
          threadId: "thread-1",
          numTurns: 1,
          config: {
            model: "gpt-5.6-terra",
            approvalPolicy: "on-request",
            sandboxMode: "workspace-write",
          },
        },
      },
      {
        procedure: "listFileCheckpoints",
        payload: { threadId: "thread-1", projectLocation },
      },
      {
        procedure: "restoreFileCheckpoint",
        payload: { threadId: "thread-1", checkpointItemId: "user-2", projectLocation },
      },
      {
        procedure: "stageThreadInput",
        payload: { threadId: "thread-1", prompt: "selected element" },
      },
    ] as const;
    for (const call of forwardedCalls) {
      const response = await fetch(new URL("/api/git/call", info.httpBaseUrl), {
        method: "POST",
        headers: fullHeaders,
        body: JSON.stringify(call),
      });
      expect(response.status).toBe(200);
      const result = REMOTE_PROCEDURE_RESULT_FIXTURES[call.procedure];
      await expect(response.json()).resolves.toEqual(result === undefined ? {} : { result });
      expect(calls).toContainEqual({ name: call.procedure, payload: call.payload });
    }

    const pushPayload = {
      projectLocation,
      remote: "origin",
      branch: "feature/mobile",
      setUpstream: true,
    };
    const pushResponse = await fetch(new URL("/api/git/call", info.httpBaseUrl), {
      method: "POST",
      headers: fullHeaders,
      body: JSON.stringify({ procedure: "gitPush", payload: pushPayload }),
    });
    expect(pushResponse.status).toBe(200);
    await expect(pushResponse.json()).resolves.toEqual({});
    expect(calls).toContainEqual({ name: "gitPush", payload: pushPayload });

    // Payload/schema errors are client errors, not hidden as 500s.
    const invalidPayloadResponse = await fetch(new URL("/api/git/call", info.httpBaseUrl), {
      method: "POST",
      headers: fullHeaders,
      body: JSON.stringify({ procedure: "getGitStatus", payload: {} }),
    });
    expect(invalidPayloadResponse.status).toBe(400);
    await expect(invalidPayloadResponse.json()).resolves.toMatchObject({
      error: { code: "invalid_request" },
    });

    // A non-allowlisted supervisor procedure is rejected before it can run.
    // (startThread joined the remote allowlist, so this uses a procedure that
    // stays supervisor-only.)
    const blockedResponse = await fetch(new URL("/api/git/call", info.httpBaseUrl), {
      method: "POST",
      headers: fullHeaders,
      body: JSON.stringify({ procedure: "getCrossagentRouting", payload: {} }),
    });
    expect(blockedResponse.status).toBe(403);
    await expect(blockedResponse.json()).resolves.toMatchObject({
      error: { code: "git_procedure_not_allowed" },
    });
    expect(calls.some((c) => c.name === "getCrossagentRouting")).toBe(false);

    // A mutation requires session:operate; a read-only token is refused.
    const readToken = await pair(["session:read"]);
    const stageResponse = await fetch(new URL("/api/git/call", info.httpBaseUrl), {
      method: "POST",
      headers: {
        authorization: `Bearer ${readToken}`,
        "content-type": "application/json",
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
      },

      body: JSON.stringify({
        procedure: "gitStage",
        payload: { projectLocation, filePath: "a.ts" },
      }),
    });
    expect(stageResponse.status).toBe(403);
    await expect(stageResponse.json()).resolves.toMatchObject({ error: { code: "missing_scope" } });
    expect(calls.some((c) => c.name === "gitStage")).toBe(false);

    const pushWithoutOperateResponse = await fetch(new URL("/api/git/call", info.httpBaseUrl), {
      method: "POST",
      headers: {
        authorization: `Bearer ${readToken}`,
        "content-type": "application/json",
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
      },

      body: JSON.stringify({ procedure: "gitPush", payload: pushPayload }),
    });
    expect(pushWithoutOperateResponse.status).toBe(403);
    await expect(pushWithoutOperateResponse.json()).resolves.toMatchObject({
      error: { code: "missing_scope" },
    });
    expect(calls.filter((c) => c.name === "gitPush")).toHaveLength(1);

    const dispatchWithoutOperateResponse = await fetch(new URL("/api/git/call", info.httpBaseUrl), {
      method: "POST",
      headers: {
        authorization: `Bearer ${readToken}`,
        "content-type": "application/json",
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
      },

      body: JSON.stringify({ procedure: "ghDispatchWorkflow", payload: dispatchPayload }),
    });
    expect(dispatchWithoutOperateResponse.status).toBe(403);
    await expect(dispatchWithoutOperateResponse.json()).resolves.toMatchObject({
      error: { code: "missing_scope" },
    });
    expect(calls.filter((c) => c.name === "ghDispatchWorkflow")).toHaveLength(1);

    const cancelWithoutOperateResponse = await fetch(new URL("/api/git/call", info.httpBaseUrl), {
      method: "POST",
      headers: {
        authorization: `Bearer ${readToken}`,
        "content-type": "application/json",
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
      },

      body: JSON.stringify({ procedure: "ghCancelWorkflowRun", payload: cancelPayload }),
    });
    expect(cancelWithoutOperateResponse.status).toBe(403);
    await expect(cancelWithoutOperateResponse.json()).resolves.toMatchObject({
      error: { code: "missing_scope" },
    });
    expect(calls.filter((c) => c.name === "ghCancelWorkflowRun")).toHaveLength(1);
  });

  it("rejects remote Git lifecycle mutations for experiment-owned branches and worktrees", async () => {
    persistTestExperiment();
    vi.mocked(dbGetProjects).mockReturnValue([createTestProject()]);
    const callSupervisor = vi.fn<RemoteAccessServerOptions["callSupervisor"]>(
      async () => undefined as never,
    );
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor,
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:read", "session:operate"]);
    const headers = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
    };
    const projectLocation = { kind: "posix", path: "/repo" } as const;
    const worktreeLocation = { kind: "posix", path: "/repo/one" } as const;
    const calls = [
      {
        procedure: "gitSwitchBranch",
        payload: {
          projectLocation: { kind: "posix", path: `${worktreeLocation.path}/./` },
          branch: "feature/other",
        },
      },
      {
        procedure: "gitDeleteBranch",
        payload: { projectLocation, branch: "poracode/experiment-one" },
      },
      {
        procedure: "gitRemoveWorktree",
        payload: { projectLocation, path: "/repo/one" },
      },
      {
        procedure: "gitRemoveWorktree",
        payload: {
          projectLocation: { kind: "windows", path: "/repo" },
          path: "/REPO/ONE",
          force: true,
        },
      },
      {
        procedure: "gitMergeToSource",
        payload: {
          projectLocation,
          worktreeLocation,
          worktreeBranch: "poracode/experiment-one",
          sourceBranch: "main",
        },
      },
      {
        procedure: "gitRevertAll",
        payload: { projectLocation: worktreeLocation },
      },
      {
        procedure: "gitRevertAll",
        payload: { projectLocation: { kind: "windows", path: worktreeLocation.path } },
      },
      {
        procedure: "writeProjectFile",
        payload: {
          projectLocation: worktreeLocation,
          path: "src/index.ts",
          content: "changed",
          baseModifiedAtMs: 0,
        },
      },
      {
        procedure: "gitPruneWorktrees",
        payload: { projectLocation, activeWorktreePaths: [] },
      },
      {
        procedure: "rollbackThreadConversation",
        payload: { threadId: "thread-1", numTurns: 1 },
      },
    ] as const;

    for (const call of calls) {
      const response = await fetch(new URL("/api/git/call", info.httpBaseUrl), {
        method: "POST",
        headers,
        body: JSON.stringify(call),
      });
      const body = await response.json();
      expect(response.status, `${call.procedure}: ${JSON.stringify(body)}`).toBe(409);
      expect(body).toMatchObject({
        error: { code: "experiment_owned" },
      });
    }
    expect(callSupervisor).not.toHaveBeenCalled();
  });

  it("fails closed for remote worktree mutations while candidate ownership has no path", async () => {
    const experiment = persistTestExperiment();
    delete experiment.candidates[0]!.worktreePath;
    appState.set(
      "poracode-experiments-v1",
      JSON.stringify({ state: { experiments: { [experiment.id]: experiment } }, version: 1 }),
    );
    vi.mocked(dbGetProjects).mockReturnValue([createTestProject()]);
    const callSupervisor = vi.fn<RemoteAccessServerOptions["callSupervisor"]>(
      async () => undefined as never,
    );
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor,
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:read", "session:operate"]);
    const headers = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
    };
    const calls = [
      {
        procedure: "gitSwitchBranch",
        payload: {
          projectLocation: { kind: "posix", path: "/repo/recovered" },
          branch: "feature/other",
        },
      },
      {
        procedure: "gitRemoveWorktree",
        payload: {
          projectLocation: { kind: "posix", path: "/repo" },
          path: "/repo/recovered",
        },
      },
    ] as const;

    for (const call of calls) {
      const response = await fetch(new URL("/api/git/call", info.httpBaseUrl), {
        method: "POST",
        headers,
        body: JSON.stringify(call),
      });
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toMatchObject({
        error: { code: "experiment_owned" },
      });
    }
    expect(callSupervisor).not.toHaveBeenCalled();
  });

  it("rejects settings endpoints when no gateway is configured", async () => {
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(server);
    const info = await server.start();

    const pairing = new URL(info.pairingUrl);
    const credential = new URLSearchParams(pairing.hash.slice(1)).get("token");
    const tokenResponse = await fetch(new URL("/oauth/token", info.httpBaseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ grantType: "pairing-token", credential }),
    });
    const token = (await tokenResponse.json()) as { accessToken: string };

    const response = await fetch(new URL("/api/settings", info.httpBaseUrl), {
      headers: { authorization: `Bearer ${token.accessToken}` },
    });
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "settings_unavailable" },
    });
  });

  it("rejects browser endpoints when no gateway is configured", async () => {
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(server);
    const info = await server.start();

    const pairing = new URL(info.pairingUrl);
    const credential = new URLSearchParams(pairing.hash.slice(1)).get("token");
    const tokenResponse = await fetch(new URL("/oauth/token", info.httpBaseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ grantType: "pairing-token", credential }),
    });
    const token = (await tokenResponse.json()) as { accessToken: string };

    const stateResponse = await fetch(new URL("/api/browser/state", info.httpBaseUrl), {
      headers: { authorization: `Bearer ${token.accessToken}` },
    });
    expect(stateResponse.status).toBe(503);
    await expect(stateResponse.json()).resolves.toMatchObject({
      error: { code: "browser_unavailable" },
    });
  });

  it("registers and unregisters push tokens via the injected sink", async () => {
    const pushRegistrations = {
      webPublicKey: vi.fn<() => Promise<string>>(async () => "vapid-public-key"),
      upsert: vi.fn<(registration: unknown) => void>(),
      remove: vi.fn<(deviceId: string, routing?: unknown) => void>(),
    };
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
      pushRegistrations,
    });
    servers.push(server);
    const info = await server.start();
    const environment = await (
      await fetch(new URL("/.well-known/poracode/environment", info.httpBaseUrl))
    ).json();
    expect(environment).toMatchObject({ capabilities: { pushRouting: { versions: [1] } } });

    // No token → 401.
    const anonResponse = await fetch(new URL("/api/push/register", info.httpBaseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deviceId: "device-abcdef", platform: "ios" }),
    });
    expect(anonResponse.status).toBe(401);
    expect(pushRegistrations.upsert).not.toHaveBeenCalled();

    // session:read only → 403 (register requires session:operate). Mint a fresh
    // pairing credential since each is single-use.
    const readPairing = new URL(await server.issuePairingUrl());
    const readCredential = new URLSearchParams(readPairing.hash.slice(1)).get("token");
    const readTokenResponse = await fetch(new URL("/oauth/token", info.httpBaseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grantType: "pairing-token",
        credential: readCredential,
        scopes: ["session:read"],
      }),
    });
    const readToken = (await readTokenResponse.json()) as { accessToken: string };
    const forbidden = await fetch(new URL("/api/push/register", info.httpBaseUrl), {
      method: "POST",
      headers: {
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        "content-type": "application/json",
        authorization: `Bearer ${readToken.accessToken}`,
      },
      body: JSON.stringify({ deviceId: "device-abcdef", platform: "ios" }),
    });
    expect(forbidden.status).toBe(403);
    expect(pushRegistrations.upsert).not.toHaveBeenCalled();

    // session:operate → happy path (consumes the automatically rotated credential).
    const token = await issueAccessToken(server.getInfo()!, ["session:read", "session:operate"]);
    const configResponse = await fetch(new URL("/api/push/config", info.httpBaseUrl), {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(configResponse.status).toBe(200);
    await expect(configResponse.json()).resolves.toEqual({ publicKey: "vapid-public-key" });
    const registration = {
      deviceId: "device-abcdef",
      platform: "ios",
      deviceToken: "dev-token",
      activityTokens: { activity1: "act-token" },
      routing: {
        version: 1,
        clientConnectionId: "11111111-1111-4111-8111-111111111111",
        desktopId: "desktop-test",
      },
    };
    const registerResponse = await fetch(new URL("/api/push/register", info.httpBaseUrl), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
      },

      body: JSON.stringify(registration),
    });
    expect(registerResponse.status).toBe(200);
    await expect(registerResponse.json()).resolves.toEqual({
      ok: true,
      routing: { version: 1 },
    });
    expect(pushRegistrations.upsert).toHaveBeenCalledWith(registration);

    const unregisterResponse = await fetch(new URL("/api/push/unregister", info.httpBaseUrl), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
      },

      body: JSON.stringify({ deviceId: "device-abcdef", routing: registration.routing }),
    });
    expect(unregisterResponse.status).toBe(200);
    expect(pushRegistrations.remove).toHaveBeenCalledWith("device-abcdef", registration.routing);
  });

  it("rejects a routed push registration bound to another desktop", async () => {
    const pushRegistrations = {
      webPublicKey: vi.fn<() => Promise<string>>(async () => "vapid-public-key"),
      upsert: vi.fn<(registration: unknown) => void>(),
      remove: vi.fn<(deviceId: string, routing?: unknown) => void>(),
    };
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
      pushRegistrations,
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:read", "session:operate"]);

    const response = await fetch(new URL("/api/push/register", info.httpBaseUrl), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
      },

      body: JSON.stringify({
        deviceId: "device-abcdef",
        platform: "ios",
        routing: {
          version: 1,
          clientConnectionId: "11111111-1111-4111-8111-111111111111",
          desktopId: "another-desktop",
        },
      }),
    });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "push_routing_desktop_mismatch" },
    });
    expect(pushRegistrations.upsert).not.toHaveBeenCalled();
  });

  it("rejects push endpoints when no registration sink is configured", async () => {
    const server = createTestServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:read", "session:operate"]);

    const response = await fetch(new URL("/api/push/register", info.httpBaseUrl), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
      },

      body: JSON.stringify({ deviceId: "device-abcdef", platform: "ios" }),
    });
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "push_unavailable" },
    });
  });

  it("serves the per-agent slash-command catalog and omits it from agent-statuses on request", async () => {
    const agentStatus = {
      kind: "claude",
      label: "Claude Code",
      installed: true,
      authState: "authenticated",
      envKind: "posix",
      version: "2.1.266",
      capabilities: {
        models: [{ id: "m1", label: "M1" }],
        efforts: [],
        settingDefs: [],
        slashCommands: [{ id: "review", label: "review — review the change" }],
      },
    };
    const server = createTestServer({
      appVersion: "1.0.0",
      identity: { desktopId: "desktop-test", label: "Test Desktop" },
      host: "127.0.0.1",
      port: 0,
      truncateThreadRuntime: async () => {},
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(
        async () => ({ windows: [agentStatus], wsl: [] }) as never,
      ),
    });
    servers.push(server);
    const info = await server.start();
    const token = await issueAccessToken(info, ["session:read"]);
    const auth = {
      authorization: `Bearer ${token}`,
      [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
    };

    // Default payload keeps the catalogs.
    const full = await (
      await fetch(new URL("/api/agent-statuses", info.httpBaseUrl), { headers: auth })
    ).json();
    expect(full.windows[0].capabilities.slashCommands).toHaveLength(1);

    // Opted-out payload omits them.
    const slim = await (
      await fetch(new URL("/api/agent-statuses?slashCommands=0", info.httpBaseUrl), {
        headers: auth,
      })
    ).json();
    expect(slim.windows[0].capabilities.slashCommands).toBeUndefined();

    // The per-agent route serves the catalog.
    const commandsResponse = await fetch(
      new URL("/api/agents/claude/slash-commands", info.httpBaseUrl),
      { headers: auth },
    );
    expect(commandsResponse.status).toBe(200);
    const commands = await commandsResponse.json();
    expect(commands).toMatchObject({ kind: "claude", commands: [{ id: "review" }] });

    // Unknown kinds 404.
    const missing = await fetch(new URL("/api/agents/unknown/slash-commands", info.httpBaseUrl), {
      headers: auth,
    });
    expect(missing.status).toBe(404);
  });
});

vi.mock("@/host/db/terminalScrollback.testFixtures", () => ({
  dbGetThreadTerminalScrollback: () => "",
}));

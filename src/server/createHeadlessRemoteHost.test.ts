import Database from "better-sqlite3";
import { resolveBetterSqliteNativeBindingOptions } from "@/host/db/nativeBinding";
import { createSchema as createV1Custody } from "@/backend/executionCustody/schema.v1.fixture";
import {
  readAndValidateSchema,
  EXECUTION_CUSTODY_SCHEMA_VERSION,
} from "@/backend/executionCustody/schema";
import { probeTlsCertificateFingerprint } from "@/host/remote/certFingerprintProbe";
import { generateSelfSignedTlsMaterial } from "@/host/remote/server/tlsMaterial";
import { parsePairingCertFingerprint } from "@/shared/remote/pairingUrl";
import "@/host/remote/server/commandReceiptStore.testFixtures";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { rawRequestWithAuthority } from "@/host/remote/portForward/testFixtures";
import { RelayServer } from "./relay/relayServer";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  REMOTE_PROTOCOL_VERSION_HEADER,
  REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
  PORACODE_REMOTE_PROTOCOL_VERSION,
} from "@/shared/remote";
import { defaultSharedSettings, type SharedSettings } from "@/shared/settings";
import { writeSharedSettingsFile } from "@/host/sharedSettingsFile";
import type { SupervisorEvent } from "@/shared/ipc";
import { createHeadlessRemoteHost, resolveLocalProxyBase } from "./createHeadlessRemoteHost";
import { RemoteAccessServer } from "@/host/remote/RemoteAccessServer";
import { BackendDurableServices } from "@/backend/BackendDurableServices";
import { HostOwnerController } from "@/backend/ownership/HostOwnerController";
import { HostRootInUseError } from "@/backend/ownership/hostOwnerLease";
import { requestPairingFromRunningServer } from "./pairingControl";
import {
  PushRegistrationStore,
  pushRegistrationsFilePath,
} from "@/host/remote/push/PushRegistrationStore.testFixtures";
import type { SendPush } from "@/host/remote/push/pushGateway";
import * as remoteConfig from "@/host/remote/config";
import { requestHostAdministration } from "./cliAdmin";
import { callHostControl } from "@/backend/ownership/hostControlClient";
import { resolveHostRootPaths } from "@/backend/ownership/hostRootPaths";
import { tryResolveCredStoreBinary } from "@/backend/ownership/rustCredStore";
import { ExecutionCustodyJournal } from "@/backend/executionCustody/ExecutionCustodyJournal";

// Mutable state shared with the hoisted vi.mock factories.
const h = vi.hoisted(() => ({
  tmpBase: "",
  tmpRoot: "",
  capturedOnEvent: undefined as ((event: unknown) => void) | undefined,
  capturedOnReset: undefined as (() => void | Promise<void>) | undefined,
  capturedOnStarted: undefined as (() => void) | undefined,
  supervisorStart: vi.fn<() => void>(),
  supervisorDispose: vi.fn<() => Promise<void>>(),
  supervisorCall: vi.fn<() => Promise<unknown>>(async () => ({})),
  supervisorProvenAbsent: vi.fn<() => boolean>(() => false),
  initDatabase: vi.fn<(dbPath: string) => void>(),
  closeDatabase: vi.fn<() => void>(),
  discardPendingCrossHostReads: vi.fn<() => void>(),
  assertPreparedDatabaseForWrite: vi.fn<(dataRoot: string) => void>(),
  dbMarkLiveThreadsInactive:
    vi.fn<
      (
        pending: readonly string[],
        blocked: readonly string[],
        only?: readonly string[],
        admitted?: readonly unknown[],
      ) => void
    >(),
  projects: [] as unknown[],
  threads: [] as unknown[],
  sharedSettings: {} as SharedSettings,
  sendPush: vi.fn<SendPush>(async () => ({ ok: true, status: 200, unregistered: false })),
}));

vi.mock("@/host/db/crossHostThreadGrants", () => ({
  dbActivateCrossHostThreadReads: vi.fn<() => void>(),
  dbDiscardPendingCrossHostThreadReads: h.discardPendingCrossHostReads,
  dbGrantCrossHostThreadReads: vi.fn<() => void>(),
  dbHasCrossHostThreadReadGrant: vi.fn<() => boolean>(() => false),
  dbCrossHostGrantState: vi.fn<() => Promise<"missing">>(async () => "missing"),
  dbRevokeCrossHostThreadReads: vi.fn<() => void>(),
}));

// This fixture mocks the application DB. Admission is an explicit unit dependency;
// real SQLite/Core qualification lives in BackendHostCore.settingsAdmission.test.ts.
vi.mock("@/host/db/preparedDatabaseWriteAdmission", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/host/db/preparedDatabaseWriteAdmission")>()),
  capturePreparedDatabaseWriteAdmission: () => h.assertPreparedDatabaseForWrite,
}));

vi.mock("@/host/remote/push", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/host/remote/push")>();
  return { ...actual, createPushGateway: () => h.sendPush };
});

// The one deliberate mock for the host application database. The E1 import
// migration collapsed two registrations onto the same specifier: the
// `@/host/db` importOriginal proxy with its inert `db*` fallback (V6 F.1: any
// DB function the synthetic host could reach is inert — reads see an empty
// world, writes record nothing) and the fixed app-DB fixture the composition
// calls (`initDatabase`/`closeDatabase` stay observable spies and the thread /
// project / schedule / remote-command return values stay synthetic). This is
// their union: a superset that keeps the fixture's empty world and the
// lifecycle call assertions. Each managed close shuts admission, so the
// synthetic attach must re-arm the controller without opening SQLite.
// The real `HostPersistenceProducerControl`
// still runs against them. The ownership lease keeps its real temporary SQLite
// file through the separate ownership connection.
vi.mock("@/host/db/profileConnection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/host/db/profileConnection")>()),
  attachManagedProfile: (dbPath: string) => h.initDatabase(dbPath),
}));
vi.mock("@/host/db/asyncReads", async (original) => ({
  ...(await original<typeof import("@/host/db/asyncReads")>()),
  async readDatabaseAsync(operation: string, args: unknown[]) {
    if (operation === "locationRegistry") return { projects: h.projects, worktrees: h.threads };
    if (operation === "project")
      return h.projects.find((p) => (p as { id: string }).id === args[0]) ?? null;
    const { readFixtureDatabaseAsync } =
      await import("@/host/remote/server/snapshotReads.testFixtures");
    return readFixtureDatabaseAsync(operation as never, args as never);
  },
}));

vi.mock("@/host/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/host/db")>();
  const { resetRuntimePersistenceForTests } = await import("@/host/db/runtimePersistenceRuntime");
  const overrides: Record<string, unknown> = {
    closeDatabase: () => h.closeDatabase(),
    attachRuntimePersistenceDurableGapFromCurrentConnection: resetRuntimePersistenceForTests,
    armRuntimeThreadForLaunch: vi.fn<(threadId: string) => void>(),
    addRuntimePersistenceHealthListener: vi.fn<() => () => void>(() => () => undefined),
    setRuntimePersistenceInFlightWindowBytes: vi.fn<(bytes: number | null) => void>(),
    dbGetThread: (threadId: string) =>
      h.threads.find(
        (thread) =>
          typeof thread === "object" && thread !== null && "id" in thread && thread.id === threadId,
      ) ?? null,
    dbGetThreads: () => h.threads,
    dbGetProjects: () => h.projects,
    dbGetProject: (projectId: string) =>
      h.projects.find(
        (project) =>
          typeof project === "object" &&
          project !== null &&
          "id" in project &&
          project.id === projectId,
      ) ?? null,
    dbGetProjectNotes: () => "",
    dbUpdateProject: () => undefined,
    dbRegisterProject: async () => null,
    dbDeleteProject: () => undefined,
    dbGetThreadRuntimeItems: () => [],
    dbGetThreadCompletedTurns: () => [],
    dbGetThreadContextUsage: () => null,
    dbGetLatestThreadRuntimeAnchorItemId: () => null,
    dbAppendThreadCompletedTurn: () => undefined,
    dbApplyThreadRuntimeEvents: () => undefined,
    dbReplaceThreadRuntimeSnapshot: () => undefined,
    dbUpsertThread: () => undefined,
    dbMarkLiveThreadsInactive: h.dbMarkLiveThreadsInactive,
    dbRecoverLiveThreads: h.dbMarkLiveThreadsInactive,
    dbProjectRecovery: async ({ blocked }: { blocked: string[] }) => {
      h.dbMarkLiveThreadsInactive([], blocked, undefined, []);
      const rows = h.threads as import("@/shared/contracts").Thread[];
      return {
        queue: rows.filter((row) => !blocked.includes(row.id)).map((row) => row.id),
        updates: rows.filter((row) => row.status === "error" || row.status === "inactive"),
      };
    },
    dbAppendThreadTerminalOutput: () => undefined,
    dbClearThreadTerminalScrollback: () => undefined,
    dbGetThreadTerminalScrollback: () => null,
    dbDeleteThread: () => undefined,
    dbGetSchedules: () => [],
    dbGetSchedule: () => null,
    dbUpsertSchedule: () => undefined,
    dbDeleteSchedule: () => undefined,
    dbInsertScheduleRun: () => undefined,
    dbUpdateScheduleRun: () => undefined,
    dbListScheduleRuns: () => [],
    dbDeleteScheduleRuns: () => undefined,
    dbInterruptScheduleRuns: () => undefined,
    dbGetPrWatches: () => [],
    dbGetPrWatch: () => null,
  };
  return new Proxy(actual, {
    get(target, property, receiver) {
      if (typeof property === "string" && property in overrides) return overrides[property];
      const value = Reflect.get(target, property, receiver);
      if (
        typeof value === "function" &&
        typeof property === "string" &&
        property.startsWith("db")
      ) {
        return () => undefined;
      }
      return value;
    },
  });
});

vi.mock("@/host/supervisor/SupervisorClient", () => ({
  SupervisorClient: class {
    start = h.supervisorStart;
    dispose = h.supervisorDispose;
    call = h.supervisorCall;
    isSupervisorProvenAbsent = h.supervisorProvenAbsent;
    constructor(options: {
      onEvent: (event: unknown) => void;
      onReset: () => void | Promise<void>;
      onStarted?: () => void;
    }) {
      h.capturedOnEvent = options.onEvent;
      h.capturedOnReset = options.onReset;
      h.capturedOnStarted = options.onStarted;
    }
  },
}));

vi.mock("@/host/sharedSettingsFile", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/host/sharedSettingsFile")>();
  return {
    readSharedSettingsFile: () => h.sharedSettings,
    createSharedSettingsFileReader: () => () => h.sharedSettings,
    patchSharedSettingsFile: () => ({}),
    writeSharedSettingsFile: (path: string, settings: SharedSettings) => {
      actual.writeSharedSettingsFile(path, settings);
      h.sharedSettings = settings;
    },
  };
});

type HeadlessHostOptions = Parameters<typeof createHeadlessRemoteHost>[0];

/** Loopback without an explicit port: the host chooses its own. */
function automaticPortHostOptions(
  overrides: Partial<HeadlessHostOptions> = {},
): HeadlessHostOptions {
  return {
    appVersion: "9.9.9-test",
    baseDir: h.tmpBase,
    supervisorPath: "/dev/null/supervisor.cjs",
    wslHelpersDir: "/dev/null/wsl",
    environmentKey: Buffer.alloc(32, 7).toString("base64"),
    host: "127.0.0.1",
    advertisedHost: "127.0.0.1",
    ...overrides,
  };
}

function makeHost(overrides: Partial<HeadlessHostOptions> = {}) {
  // Loopback + ephemeral port: no LAN probing, no port conflicts.
  return createHeadlessRemoteHost(automaticPortHostOptions({ port: 0, ...overrides }));
}

describe("createHeadlessRemoteHost", () => {
  beforeEach(() => {
    h.tmpRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "lc-headless-")));
    h.tmpBase = join(h.tmpRoot, "profile");
    h.capturedOnEvent = undefined;
    h.capturedOnReset = undefined;
    h.capturedOnStarted = undefined;
    h.supervisorStart.mockReset();
    h.supervisorDispose.mockReset();
    h.supervisorDispose.mockResolvedValue();
    h.initDatabase.mockReset();
    h.closeDatabase.mockReset();
    h.discardPendingCrossHostReads.mockReset();
    h.assertPreparedDatabaseForWrite.mockReset();
    h.dbMarkLiveThreadsInactive.mockReset();
    h.supervisorCall.mockReset();
    h.supervisorCall.mockResolvedValue({});
    h.supervisorProvenAbsent.mockReset();
    h.supervisorProvenAbsent.mockReturnValue(false);
    h.sendPush.mockReset();
    h.sendPush.mockResolvedValue({ ok: true, status: 200, unregistered: false });
    h.projects = [];
    h.threads = [];
    h.sharedSettings = { ...defaultSharedSettings, mcpServers: [], disabledBuiltInMcpServers: {} };
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(h.tmpRoot, { recursive: true, force: true });
  });

  it("leaves startup grant recovery to the native owner transaction", async () => {
    const host = await makeHost();
    try {
      expect(h.initDatabase).toHaveBeenCalledOnce();
      expect(h.discardPendingCrossHostReads).not.toHaveBeenCalled();
    } finally {
      await host.dispose();
    }
  });

  async function existingCustodyPath() {
    const owner = await HostOwnerController.acquireHeadless(h.tmpBase);
    try {
      const { paths } = await owner.initialize({
        mode: "headless",
        environmentKey: Buffer.alloc(32, 7).toString("base64"),
      });
      return join(paths.baseDir, "execution-custody.sqlite");
    } finally {
      await owner.close();
    }
  }

  it("upgrades v1 execution custody once and preserves prior launches across restarts", async () => {
    const path = await existingCustodyPath();
    const rootId = randomUUID();
    const authority = [rootId, randomUUID(), randomUUID(), randomUUID()];
    const previous = new Database(path, resolveBetterSqliteNativeBindingOptions());
    try {
      createV1Custody(previous);
      previous.prepare("INSERT INTO execution_authority VALUES(1,?,1,?,?,?,1,1)").run(...authority);
      previous.prepare("INSERT INTO execution_epochs VALUES(1,?,?,?,?,1)").run(...authority);
      for (const state of ["prepared", "running"]) {
        const id = randomUUID();
        const digest = "f".repeat(64);
        previous
          .prepare(
            "INSERT INTO execution_claims(execution_generation_id,root_id,scope_kind,scope_key,launch_digest,launch_schema_version,state,desired_state,created_at,updated_at) VALUES(?,?,'controlled-windows-terminal',?,?,1,?,'run',1,1)",
          )
          .run(id, rootId, state, digest, state);
        previous
          .prepare(
            "INSERT INTO execution_operations(operation_id,execution_generation_id,scope_kind,scope_key,kind,request_digest,state,created_at,updated_at) VALUES(?,?,'controlled-windows-terminal',?,'launch',?,?,1,1)",
          )
          .run(id, id, state, digest, state === "prepared" ? "prepared" : "completed");
      }
    } finally {
      previous.close();
    }
    for (const epoch of [2, 3]) {
      const host = await makeHost();
      try {
        const db = new Database(path, {
          ...resolveBetterSqliteNativeBindingOptions(),
          readonly: true,
        });
        try {
          expect(readAndValidateSchema(db)).toBe(EXECUTION_CUSTODY_SCHEMA_VERSION);
          expect(db.prepare("SELECT root_id,root_epoch FROM execution_authority").get()).toEqual({
            root_id: rootId,
            root_epoch: epoch,
          });
          expect(db.prepare("SELECT COUNT(*) FROM execution_epochs").pluck().get()).toBe(epoch);
          expect(
            db.prepare("SELECT scope_key,state FROM execution_claims ORDER BY scope_key").all(),
          ).toEqual([
            { scope_key: "prepared", state: "retired" },
            { scope_key: "running", state: "reconciling" },
          ]);
          expect(
            db
              .prepare("SELECT state FROM execution_operations WHERE scope_key='prepared'")
              .pluck()
              .get(),
          ).toBe("rejected");
        } finally {
          db.close();
        }
      } finally {
        await host.dispose();
      }
    }
  });

  it("refuses a future execution custody schema without rewriting the file", async () => {
    const path = await existingCustodyPath();
    const db = new Database(path, resolveBetterSqliteNativeBindingOptions());
    try {
      db.pragma("user_version = 999");
    } finally {
      db.close();
    }
    const bytes = readFileSync(path);
    await expect(makeHost()).rejects.toThrow(/unsupported execution custody schema/i);
    expect(readFileSync(path)).toEqual(bytes);
  });

  it("advertises the native TLS fingerprint served by the headless listener", async () => {
    const { cert, key, fingerprint } = generateSelfSignedTlsMaterial();
    const certPath = join(h.tmpRoot, "cert.pem");
    const keyPath = join(h.tmpRoot, "key.pem");
    writeFileSync(certPath, cert);
    writeFileSync(keyPath, key, { mode: 0o600 });
    vi.stubEnv("PORACODE_REMOTE_TLS_CERT", certPath);
    vi.stubEnv("PORACODE_REMOTE_TLS_KEY", keyPath);
    const host = await makeHost();
    try {
      const info = await host.start();
      expect(new URL(info.httpBaseUrl).protocol).toBe("https:");
      expect(parsePairingCertFingerprint(info.pairingUrl)).toBe(fingerprint);
      expect(await probeTlsCertificateFingerprint(info.httpBaseUrl)).toBe(fingerprint);
    } finally {
      await host.dispose();
    }
  });

  it("releases the owner when the configured TLS key is missing", async () => {
    vi.stubEnv("PORACODE_REMOTE_TLS_CERT", join(h.tmpRoot, "configured.pem"));
    vi.stubEnv("PORACODE_REMOTE_TLS_KEY", undefined);
    await expect(makeHost()).rejects.toThrow(/PORACODE_REMOTE_TLS_KEY/);
    const successor = HostOwnerController.acquire(h.tmpBase, "desktop");
    await successor.close();
  });

  it("checks host and origin before spending the native pairing budget", async () => {
    const host = await makeHost();
    try {
      const info = await host.start();
      const url = new URL("/oauth/token", info.httpBaseUrl);
      const credential = new URLSearchParams(new URL(info.pairingUrl).hash.slice(1)).get("token");
      const exchange = async (origin: string) => {
        const response = await fetch(url, {
          method: "POST",
          headers: { origin, "content-type": "application/json" },
          body: JSON.stringify({ grantType: "pairing-token", credential }),
        });
        await response.arrayBuffer();
        return response.status;
      };
      const blocked = await rawRequestWithAuthority({
        port: Number(url.port),
        authority: "untrusted.example",
        path: "/healthz",
      });
      expect(blocked.status).toBe(403);
      await blocked.text();
      const preflight = await fetch(url, { method: "OPTIONS", headers: { origin: url.origin } });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("access-control-allow-origin")).toBe(url.origin);
      expect(await exchange("https://untrusted.example")).toBe(403);
      expect(await exchange(url.origin)).toBe(200);
      // Replay attempts are counted, even though the one-use token is spent.
      for (let n = 1; n < 20; n++) expect(await exchange(url.origin)).toBe(401);
      expect(await exchange(url.origin)).toBe(429);
      await host.server.dispose();
      const events = readFileSync(join(host.dataRoot, "remote-audit.jsonl"), "utf8");
      expect(events).toContain('"kind":"pair"');
      expect(events).not.toContain(credential!);
    } finally {
      await host.dispose();
    }
  });

  it("blocks a failed durable revoke until retry without denying other clients", async () => {
    const host = await makeHost();
    try {
      const info = await host.start();
      const post = (path: string, payload: object, bearer?: string) =>
        fetch(new URL(path, info.httpBaseUrl), {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(bearer ? { authorization: "Bearer " + bearer } : {}),
          },
          body: JSON.stringify(payload),
        });
      const credential = new URLSearchParams(new URL(info.pairingUrl).hash.slice(1)).get("token");
      const response = await post("/oauth/token", { grantType: "pairing-token", credential });
      expect(response.status).toBe(200);
      const paired = (await response.json()) as {
        sessionId: string;
        accessToken: string;
        refreshToken: string;
      };
      const auth = join(host.dataRoot, "remote-access-auth.json");
      renameSync(auth, auth + ".saved");
      mkdirSync(auth);
      try {
        await expect(host.server.revokeAccessSession(paired.sessionId)).rejects.toThrow();
        expect(host.server.listAccessSessions().map((s) => s.id)).toContain(paired.sessionId);
        expect((await post("/api/auth/websocket-ticket", {}, paired.accessToken)).status).toBe(401);
        expect(
          (
            await post("/oauth/token", {
              grantType: "refresh_token",
              refreshToken: paired.refreshToken,
            })
          ).status,
        ).toBe(401);
        const rendererUrl = (await host.server.mintLoopbackRendererCredential())!.pairingUrl;
        const renderer = new URLSearchParams(new URL(rendererUrl).hash.slice(1)).get("token");
        expect(
          (await post("/oauth/token", { grantType: "pairing-token", credential: renderer })).status,
        ).toBe(200);
      } finally {
        rmSync(auth, { recursive: true });
        renameSync(auth + ".saved", auth);
      }
      expect(await host.server.revokeAccessSession(paired.sessionId)).toBe(true);
      expect(readFileSync(auth, "utf8")).not.toContain(paired.sessionId);
    } finally {
      await host.dispose();
    }
  });

  it("keeps paired credentials across native restarts and discards temporary renderer grants", async () => {
    let host = await makeHost();
    try {
      let info = await host.start();
      const post = (path: string, payload: object, bearer?: string) =>
        fetch(new URL(path, info.httpBaseUrl), {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(bearer ? { authorization: "Bearer " + bearer } : {}),
          },
          body: JSON.stringify(payload),
        });
      async function pair(url: string) {
        const credential = new URLSearchParams(new URL(url).hash.slice(1)).get("token");
        const response = await post("/oauth/token", { grantType: "pairing-token", credential });
        expect(response.status).toBe(200);
        const body = (await response.json()) as {
          sessionId: string;
          accessToken: string;
          refreshToken: string;
        };
        expect(body.sessionId).toBeTruthy();
        expect(
          (await post("/oauth/token", { grantType: "pairing-token", credential })).status,
        ).toBe(401);
        return body;
      }
      const paired = await pair(info.pairingUrl);
      const renderer = await pair((await host.server.mintLoopbackRendererCredential())!.pairingUrl);
      const ticket = (token: string) => post("/api/auth/websocket-ticket", {}, token);
      expect((await ticket(renderer.accessToken)).status).toBe(200);
      await host.dispose();
      const stored = readFileSync(join(host.dataRoot, "remote-access-auth.json"), "utf8");
      expect(stored).toContain(paired.sessionId);
      expect(stored).not.toContain(renderer.sessionId);
      expect(stored).not.toContain(paired.accessToken);
      expect(stored).not.toContain(paired.refreshToken);
      host = await makeHost();
      info = await host.start();
      expect((await ticket(renderer.accessToken)).status).toBe(401);
      expect((await ticket(paired.accessToken)).status).toBe(200);
      const refresh = () =>
        post("/oauth/token", { grantType: "refresh_token", refreshToken: paired.refreshToken });
      const rotated = await refresh();
      expect(rotated.status).toBe(200);
      const next = (await rotated.json()) as { accessToken: string };
      expect((await ticket(paired.accessToken)).status).toBe(401);
      expect((await ticket(next.accessToken)).status).toBe(200);
      expect((await refresh()).status).toBe(401);
      expect((await ticket(next.accessToken)).status).toBe(401);
    } finally {
      await host.dispose();
    }
  });

  it("rejects pre-cancelled construction before acquiring or preparing a root", async () => {
    const cancellation = new AbortController();
    cancellation.abort(new Error("Synthetic startup cancellation."));
    let host: Awaited<ReturnType<typeof makeHost>> | undefined;
    let failure: unknown;
    try {
      try {
        host = await makeHost({ signal: cancellation.signal });
      } catch (error) {
        failure = error;
      }
      expect(failure).toEqual(cancellation.signal.reason);
      expect(h.initDatabase).not.toHaveBeenCalled();
      expect(existsSync(`${h.tmpBase}.host-owner.sqlite`)).toBe(false);
      expect(existsSync(`${h.tmpBase}.host-v1`)).toBe(false);
    } finally {
      await host?.dispose();
    }
  });

  it("joins cancelled port resolution before owner release without constructing SQLite", async () => {
    const cancellation = new AbortController();
    const entered = Promise.withResolvers<void>();
    const port = Promise.withResolvers<number>();
    const resolvePort = vi.spyOn(remoteConfig, "resolveRemoteAccessPort").mockImplementation(() => {
      entered.resolve();
      return port.promise;
    });
    let host: Awaited<ReturnType<typeof makeHost>> | undefined;
    const creating = makeHost({ signal: cancellation.signal }).then(
      (value) => {
        host = value;
        return value;
      },
      (error: unknown) => error,
    );
    try {
      await entered.promise;
      cancellation.abort(new Error("Synthetic startup cancellation."));
      expect(() => HostOwnerController.acquire(h.tmpBase, "desktop")).toThrow(HostRootInUseError);
      expect(h.initDatabase).not.toHaveBeenCalled();
      port.resolve(0);
      const result = await creating;
      expect(result instanceof Error).toBe(true);
      expect((result as Error).message).toBe(cancellation.signal.reason.message);
      expect(h.initDatabase).not.toHaveBeenCalled();
      const successor = HostOwnerController.acquire(h.tmpBase, "desktop");
      await successor.close();
    } finally {
      port.resolve(0);
      await creating;
      await host?.dispose();
      resolvePort.mockRestore();
    }
  });

  it("joins admitted push delivery before closing SQLite or releasing its owner", async () => {
    const held = Promise.withResolvers<Awaited<ReturnType<SendPush>>>();
    h.sendPush.mockReturnValue(held.promise);
    h.sharedSettings = { ...h.sharedSettings, remotePushEnabled: true };
    mkdirSync(h.tmpBase, { recursive: true });
    writeSharedSettingsFile(join(h.tmpBase, "settings.json"), h.sharedSettings);
    const host = await makeHost();
    let closing: Promise<void> | undefined;
    let successor: HostOwnerController | undefined;
    try {
      const file = pushRegistrationsFilePath(host.dataRoot);
      const info = await host.start();
      const credential = new URLSearchParams(new URL(info.pairingUrl).hash.slice(1)).get("token");
      const pairing = await fetch(new URL("/oauth/token", info.httpBaseUrl), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ grantType: "pairing-token", credential }),
      });
      expect(pairing.status).toBe(200);
      const { accessToken } = (await pairing.json()) as { accessToken: string };
      const registration = await fetch(new URL("/api/push/register", info.httpBaseUrl), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer " + accessToken,
          [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        },
        body: JSON.stringify({
          deviceId: "synthetic-first",
          platform: "android",
          deviceToken: "synthetic-first-token",
        }),
      });
      expect(registration.status).toBe(200);
      h.capturedOnEvent?.({
        type: "thread-state",
        threadId: "synthetic-thread",
        status: "finished",
        attention: "none",
        canResumeWithConfig: false,
      });
      await vi.waitFor(() => expect(h.sendPush).toHaveBeenCalledOnce());
      closing = host.dispose();
      let closed = false;
      void closing.then(() => {
        closed = true;
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(closed).toBe(false);
      expect(h.closeDatabase).not.toHaveBeenCalled();
      expect(() => HostOwnerController.acquire(h.tmpBase, "desktop")).toThrow(HostRootInUseError);
      const before = readFileSync(file, "utf8");
      held.resolve({ ok: false, status: 410, unregistered: true });
      await closing;
      expect(h.closeDatabase).toHaveBeenCalledOnce();
      expect(readFileSync(file, "utf8")).toBe(before);
      successor = HostOwnerController.acquire(h.tmpBase, "desktop");
      new PushRegistrationStore(host.dataRoot).upsert({
        deviceId: "synthetic-successor",
        platform: "android",
        deviceToken: "synthetic-successor-token",
      });
      const after = readFileSync(file, "utf8");
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(readFileSync(file, "utf8")).toBe(after);
    } finally {
      held.resolve({ ok: true, status: 200, unregistered: false });
      await (closing ?? host.dispose());
      await successor?.close();
    }
  });

  it("refuses headless startup before root, key or database side effects when desktop owns the namespace", async () => {
    const desktop = HostOwnerController.acquire(h.tmpBase, "desktop");
    let host: Awaited<ReturnType<typeof makeHost>> | undefined;
    let failure: unknown;
    try {
      try {
        host = await makeHost();
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(HostRootInUseError);
      expect(h.initDatabase).not.toHaveBeenCalled();
      expect(existsSync(h.tmpBase)).toBe(false);
      expect(existsSync(desktop.lease.paths.dataRoot)).toBe(false);
    } finally {
      await host?.dispose();
      await desktop.close();
    }
  });

  it("refuses desktop acquisition when headless owns the namespace", async () => {
    const host = await makeHost();
    let desktop: HostOwnerController | undefined;
    let failure: unknown;
    try {
      try {
        desktop = HostOwnerController.acquire(h.tmpBase, "desktop");
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(HostRootInUseError);
    } finally {
      await desktop?.close();
      await host.dispose();
    }
  });

  it("preserves a nonempty legacy namespace and refuses before database initialization", async () => {
    mkdirSync(h.tmpBase);
    const candidate = '{"syntheticLegacySetting":true}\n';
    writeFileSync(join(h.tmpBase, "settings.json"), candidate);
    let host: Awaited<ReturnType<typeof makeHost>> | undefined;
    let failure: unknown;
    try {
      try {
        host = await makeHost();
      } catch (error) {
        failure = error;
      }
      expect(failure).toMatchObject({ code: "HOST_IMPORT_REQUIRED" });
      expect(h.initDatabase).not.toHaveBeenCalled();
      expect(readFileSync(join(h.tmpBase, "settings.json"), "utf8")).toBe(candidate);
      expect(existsSync(`${h.tmpBase}.host-v1`)).toBe(false);
    } finally {
      await host?.dispose();
    }
  });

  it("retains ownership until the headless supervisor and database have joined disposal", async () => {
    const host = await makeHost();
    const stopped = Promise.withResolvers<void>();
    h.supervisorDispose.mockReturnValue(stopped.promise);
    const disposing = host.dispose();
    let desktop: HostOwnerController | undefined;
    let failure: unknown;
    try {
      await vi.waitFor(() => expect(h.supervisorDispose).toHaveBeenCalledOnce());
      try {
        desktop = HostOwnerController.acquire(h.tmpBase, "desktop");
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(HostRootInUseError);
      expect(h.closeDatabase).not.toHaveBeenCalled();
    } finally {
      await desktop?.close();
      stopped.resolve();
      await disposing;
    }
    desktop = HostOwnerController.acquire(h.tmpBase, "desktop");
    expect(h.closeDatabase).toHaveBeenCalledOnce();
    await desktop.close();
  });

  it("refuses a second root before replacing process-wide database or credential state", async () => {
    const first = await makeHost();
    const secondNamespace = join(h.tmpRoot, "other");
    let second: Awaited<ReturnType<typeof makeHost>> | undefined;
    let failure: unknown;
    try {
      try {
        second = await makeHost({ baseDir: secondNamespace });
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(Error);
      expect(h.initDatabase).toHaveBeenCalledOnce();
      expect(existsSync(secondNamespace)).toBe(false);
      expect(existsSync(`${secondNamespace}.host-v1`)).toBe(false);
    } finally {
      await second?.dispose();
      await first.dispose();
    }
    second = await makeHost({ baseDir: secondNamespace });
    await second.dispose();
  });

  it("closes partial construction before releasing the namespace after invalid forward configuration", async () => {
    vi.stubEnv("PORACODE_REMOTE_FORWARD_BASE_URL", "http://invalid-forward.test");
    try {
      await expect(makeHost()).rejects.toThrow(/https/i);
      expect(h.initDatabase).toHaveBeenCalledOnce();
      expect(h.supervisorDispose).toHaveBeenCalledOnce();
      expect(h.closeDatabase).toHaveBeenCalledOnce();
      const successor = HostOwnerController.acquire(h.tmpBase, "desktop");
      await successor.close();
      expect(existsSync(h.tmpBase)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("restarts an automatically chosen listener on the port its paired clients know", async () => {
    // The resolver's preference is the unit under test elsewhere; here it
    // resolves to an ephemeral port so the restart proves the round trip.
    const resolvePort = vi.spyOn(remoteConfig, "resolveRemoteAccessPort").mockResolvedValue(0);
    const automatic = automaticPortHostOptions();
    let servedPort = 0;
    try {
      const first = await createHeadlessRemoteHost(automatic);
      try {
        await first.start();
        servedPort = Number(new URL(first.server.getInfo()!.localHttpBaseUrl).port);
      } finally {
        await first.dispose();
      }
      expect(resolvePort).toHaveBeenLastCalledWith(
        expect.objectContaining({ preferredPort: remoteConfig.DEFAULT_REMOTE_ACCESS_PORT }),
      );

      const second = await createHeadlessRemoteHost(automatic);
      await second.dispose();
      expect(servedPort).toBeGreaterThan(0);
      expect(resolvePort).toHaveBeenLastCalledWith(
        expect.objectContaining({ preferredPort: servedPort }),
      );
    } finally {
      resolvePort.mockRestore();
    }
  });

  it("starts the durable background services (host housekeeping) after the listener is up", async () => {
    const startBackgroundServices = vi
      .spyOn(BackendDurableServices.prototype, "startBackgroundServices")
      .mockImplementation(() => {});
    const host = await makeHost();
    try {
      await host.start();
      expect(startBackgroundServices).toHaveBeenCalledTimes(1);
    } finally {
      startBackgroundServices.mockRestore();
      await host.dispose();
    }
  });

  it.each([false, true])(
    "joins held startup before releasing the owner (local-only: %s)",
    async (localOnly) => {
      const host = await makeHost({ localAdministrationOnly: localOnly });
      const ingress = Promise.withResolvers<void>();
      const startIngress = vi
        .spyOn(BackendDurableServices.prototype, "startIngress")
        .mockReturnValue(ingress.promise);
      const startHttp = vi.spyOn(RemoteAccessServer.prototype, "start");
      const starting = localOnly ? host.startLocalAdministration() : host.start();
      const startOutcome = starting.catch((error: unknown) => error);
      const closing = host.dispose();
      let closed = false;
      void closing.then(() => {
        closed = true;
      });
      try {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        expect(closed).toBe(false);
        expect(h.closeDatabase).not.toHaveBeenCalled();
        expect(() => HostOwnerController.acquire(h.tmpBase, "desktop")).toThrow(HostRootInUseError);
        ingress.resolve();
        expect(await startOutcome).toBeInstanceOf(Error);
        await closing;
        expect(startHttp).not.toHaveBeenCalled();
        expect(h.closeDatabase).toHaveBeenCalledOnce();
      } finally {
        ingress.resolve();
        await startOutcome;
        await closing;
        startIngress.mockRestore();
        startHttp.mockRestore();
      }
    },
  );

  it("starts local administration without paired access, deployment TLS or background jobs", async () => {
    vi.stubEnv("PORACODE_REMOTE_TLS_CERT", "/missing/cert.pem");
    vi.stubEnv("PORACODE_REMOTE_TLS_KEY", "/missing/key.pem");
    vi.stubEnv("PORACODE_REMOTE_FORWARD_BASE_URL", "invalid-deployment-url");
    vi.stubEnv("PORACODE_REMOTE_ACCESS_HOST", "invalid-deployment-host");
    const http = vi.spyOn(RemoteAccessServer.prototype, "start");
    const background = vi.spyOn(BackendDurableServices.prototype, "startBackgroundServices");
    const host = await makeHost({ localAdministrationOnly: true });
    try {
      await Promise.all([host.startLocalAdministration(), host.startLocalAdministration()]);
      const reply = await callHostControl(resolveHostRootPaths(h.tmpBase), "describe");
      expect(reply.result.state).toBe("ready");
      expect(reply.result.endpoint).toBeNull();
      expect(host.server.getInfo()).toBeNull();
      expect(http).not.toHaveBeenCalled();
      expect(background).not.toHaveBeenCalled();
      await expect(host.start()).rejects.toThrow("cannot start paired access");
      expect(() => HostOwnerController.acquire(h.tmpBase, "desktop")).toThrow(HostRootInUseError);
    } finally {
      await host.dispose();
      http.mockRestore();
      background.mockRestore();
    }
  });

  it("refuses to switch a normal host into local-task mode", async () => {
    const host = await makeHost();
    try {
      await expect(host.startLocalAdministration()).rejects.toThrow("server access");
      expect(host.server.getInfo()).toBeNull();
    } finally {
      await host.dispose();
    }
  });

  it.each([
    { staging: true },
    { relayUrl: "wss://unused.invalid" },
    { registerChromeNativeHost: true },
  ])("refuses incompatible task ownership before root preparation: %j", async (change) => {
    await expect(makeHost({ localAdministrationOnly: true, ...change })).rejects.toThrow(
      "Local task ownership cannot",
    );
    expect(existsSync(h.tmpBase)).toBe(false);
    expect(existsSync(resolveHostRootPaths(h.tmpBase).dataRoot)).toBe(false);
  });

  it.each(["success", "failure"])(
    "stops durable admission and joins supervisor work while HTTP shutdown is held (%s)",
    async (outcome) => {
      const host = await makeHost();
      await host.start();
      const http = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      const supervisor = Promise.withResolvers<void>();
      h.supervisorDispose.mockReturnValue(supervisor.promise);
      const originalDispose = RemoteAccessServer.prototype.dispose;
      const stopHttp = vi
        .spyOn(RemoteAccessServer.prototype, "dispose")
        .mockImplementation(async function (this: RemoteAccessServer) {
          entered.resolve();
          await http.promise;
          // Close the real fixture listener even when injecting a shutdown failure.
          await originalDispose.call(this);
          if (outcome === "failure") throw new Error("synthetic HTTP shutdown failure");
        });
      const stopDurable = vi.spyOn(BackendDurableServices.prototype, "dispose");
      let settled = false;
      const closing = host.dispose();
      void closing.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      try {
        await entered.promise;
        await expect.soft(host.start()).rejects.toThrow("shutting down");
        expect.soft(stopDurable).toHaveBeenCalledOnce();
        await vi.waitFor(() => expect(h.supervisorDispose).toHaveBeenCalledOnce());
        expect(h.closeDatabase).not.toHaveBeenCalled();
        http.resolve();
        // Give a rejected HTTP stop the opportunity to incorrectly break the join.
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        expect.soft(settled).toBe(false);
        expect(h.closeDatabase).not.toHaveBeenCalled();
        supervisor.resolve();
        const result = await closing.then(
          () => ({ ok: true, aggregateError: false }),
          (error: unknown) => ({ ok: false, aggregateError: error instanceof AggregateError }),
        );
        expect(result).toEqual({
          ok: outcome === "success",
          aggregateError: outcome === "failure",
        });
        expect(h.closeDatabase).toHaveBeenCalledTimes(outcome === "success" ? 1 : 0);
        let successor: HostOwnerController | undefined;
        let ownerState = "owned";
        try {
          successor = HostOwnerController.acquire(h.tmpBase, "desktop");
        } catch {
          ownerState = "refused";
        } finally {
          await successor?.close();
        }
        expect(ownerState).toBe(outcome === "success" ? "owned" : "refused");
      } finally {
        http.resolve();
        supervisor.resolve();
        await closing.catch(() => undefined);
        stopHttp.mockRestore();
        stopDurable.mockRestore();
        // A reported failure retained SQLite; retry fixture cleanup with the real
        // HTTP disposer after inspecting the failed-join state.
        await host.dispose();
      }
    },
  );

  it("persists routing and confirms it before any external event observer in a headless host", async () => {
    const observed = vi.fn<(event: SupervisorEvent) => void>();
    const host = await makeHost({ onSupervisorEvent: observed });
    const override = { tags: ["review"], agentKind: "fixture-agent", updatedAt: 1 };
    try {
      h.capturedOnEvent?.({
        type: "crossagent-routing-override-changed",
        requestId: "fixture-set",
        change: { action: "set", override },
      });
      // The routing edit commits on the settings authority's queue; both the
      // persisted document and the confirmation follow that settlement.
      await vi.waitFor(() => {
        expect(
          JSON.parse(readFileSync(join(host.dataRoot, "settings.json"), "utf8"))
            .crossagentRoutingOverrides,
        ).toEqual([override]);
        expect(h.supervisorCall).toHaveBeenCalledExactlyOnceWith(
          "confirmCrossagentRoutingOverride",
          { requestId: "fixture-set", ok: true },
        );
      });
      expect(h.assertPreparedDatabaseForWrite).toHaveBeenCalledWith(host.dataRoot);
      expect(observed).not.toHaveBeenCalled();
    } finally {
      await host.dispose();
    }
  });

  const specificAddress = Object.values(networkInterfaces())
    .flat()
    .find((address) => address?.family === "IPv4" && !address.internal)?.address;
  it.each(["127.0.0.1", ...(specificAddress ? [specificAddress] : [])])(
    "serves a relay-only browser forward through production composition bound to %s",
    async (bindHost) => {
      vi.stubEnv("PORACODE_REMOTE_FORWARD_BASE_URL", undefined);
      if (bindHost !== "127.0.0.1") {
        // A.4 refuses plaintext LAN binds; this case is the relay-forward
        // composition, not TLS, so ack the bind class for the fixture.
        vi.stubEnv("PORACODE_ALLOW_PLAINTEXT_LAN", "1");
      }
      const relay = new RelayServer({
        host: "127.0.0.1",
        port: 0,
        forwardBaseUrl: "https://apps.relay.test",
        publicBaseUrl: "https://api.relay.test",
      });
      const upstream = createServer((_req, res) => res.end("relay-only upstream"));
      const registered = Promise.withResolvers<string>();
      let host: Awaited<ReturnType<typeof makeHost>> | undefined;
      let relayStopped = false;
      try {
        const relayInfo = await relay.start();
        await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
        host = await makeHost({
          host: bindHost,
          advertisedHost: bindHost,
          relayUrl: `ws://127.0.0.1:${relayInfo.port}/host`,
          relaySecret: "fixture-relay-secret",
          onRelayRegistered: registered.resolve,
          // Gate 6: the ephemeral fixture upstream must be on the host's
          // forwardable-port allowlist for the forward to start.
          forwardablePorts: [(upstream.address() as AddressInfo).port],
        });
        const info = await host.start();
        const advertisedUrl = new URL(await registered.promise);
        const relayOrigin = advertisedUrl.origin;
        const publicUrl = `http://127.0.0.1:${relayInfo.port}${advertisedUrl.pathname}`;
        expect(host.server.forwardOriginAvailability().available).toBe(false);
        const credential = new URLSearchParams(new URL(info.pairingUrl).hash.slice(1)).get("token");
        const tokenResponse = await fetch(new URL("oauth/token", publicUrl), {
          method: "POST",
          headers: { "content-type": "application/json", origin: relayOrigin },
          body: JSON.stringify({
            grantType: "pairing-token",
            credential,
            scopes: ["ports:forward"],
          }),
        });
        const tokenReply =
          tokenResponse.status === 200
            ? { status: 200 }
            : { status: tokenResponse.status, error: await tokenResponse.text() };
        expect(tokenReply).toEqual({ status: 200 });
        const { accessToken } = (await tokenResponse.json()) as { accessToken: string };
        const created = await fetch(new URL("api/ports/forward", publicUrl), {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${accessToken}`,
            origin: relayOrigin,
            [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
          },
          body: JSON.stringify({ targetPort: (upstream.address() as AddressInfo).port }),
        });
        expect(created.status).toBe(200);
        const { enterPath } = (await created.json()) as { enterPath: string };
        const entered = await fetch(new URL(enterPath.slice(1), publicUrl), { redirect: "manual" });
        expect(entered.status).toBe(302);
        const child = new URL(entered.headers.get("location")!);
        expect(child.hostname.endsWith(".apps.relay.test")).toBe(true);
        const exchanged = await rawRequestWithAuthority({
          port: relayInfo.port,
          authority: child.host,
          path: child.pathname + child.search,
        });
        expect(exchanged.status).toBe(302);
        const cookie = exchanged.headers["set-cookie"]?.[0]?.split(";")[0];
        expect(cookie).toMatch(/^__Host-poracode-forward=/);
        const response = await rawRequestWithAuthority({
          port: relayInfo.port,
          authority: child.host,
          path: "/",
          headers: { cookie: cookie! },
        });
        expect(response.status).toBe(200);
        expect(await response.text()).toBe("relay-only upstream");
        const environmentUrl = new URL("/.well-known/poracode/environment", info.httpBaseUrl);
        expect(
          (await fetch(environmentUrl, { headers: { origin: "https://foreign.example.test" } }))
            .status,
        ).toBe(403);
        await relay.dispose();
        relayStopped = true;
        await vi.waitFor(async () => {
          expect((await fetch(environmentUrl, { headers: { origin: relayOrigin } })).status).toBe(
            403,
          );
        });
        expect((await fetch(environmentUrl)).status).toBe(200);
      } finally {
        await host?.dispose();
        if (!relayStopped) await relay.dispose();
        upstream.closeAllConnections();
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
        vi.unstubAllEnvs();
      }
    },
  );

  /** Host options with no injected environment key (headless-file custody). */
  function headlessFileHostOptions(): Pick<
    HeadlessHostOptions,
    Exclude<keyof HeadlessHostOptions, "environmentKey">
  > {
    const { environmentKey: _injectedKey, ...rest } = automaticPortHostOptions({ port: 0 });
    return rest;
  }

  /** Boot once with no injected key and no test vault, leaving a headless-file install. */
  async function createExistingHeadlessInstall(): Promise<string> {
    const first = await createHeadlessRemoteHost(headlessFileHostOptions());
    const key = readFileSync(join(first.dataRoot, "secret-key.headless"), "utf8");
    await first.dispose();
    return key;
  }

  it.skipIf(!tryResolveCredStoreBinary())(
    "migrates an existing headless install to OS-native custody on the next boot",
    async () => {
      const originalKey = await createExistingHeadlessInstall();
      expect(originalKey.trim().length).toBeGreaterThan(0);
      const vault = mkdtempSync(join(tmpdir(), "poracode-headless-vault-"));
      vi.stubEnv("PORACODE_CREDSTORE_TEST_VAULT_DIR", vault);
      let host: Awaited<ReturnType<typeof makeHost>> | undefined;
      try {
        host = await createHeadlessRemoteHost(headlessFileHostOptions());
        const dataRoot = host.dataRoot;
        // The plaintext headless key was retired only after the native
        // record verified; custody metadata records the completed cutover.
        expect(existsSync(join(dataRoot, "secret-key.headless"))).toBe(false);
        expect(JSON.parse(readFileSync(join(dataRoot, "host-credentials.json"), "utf8")).mode).toBe(
          "os-sealed",
        );
        expect(
          JSON.parse(readFileSync(join(dataRoot, "host-root.json"), "utf8")).layoutVersion,
        ).toBe(2);
        expect(
          JSON.parse(readFileSync(join(dataRoot, "credential-migration.json"), "utf8")).phase,
        ).toBe("native-only");
        await host.dispose();
        host = undefined;
        // A further boot opens the same root through native custody alone.
        host = await createHeadlessRemoteHost(headlessFileHostOptions());
        expect(existsSync(join(host.dataRoot, "secret-key.headless"))).toBe(false);
      } finally {
        await host?.dispose();
        vi.unstubAllEnvs();
        rmSync(vault, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!tryResolveCredStoreBinary())(
    "keeps headless custody when the OS credential store is unavailable",
    async () => {
      const originalKey = await createExistingHeadlessInstall();
      // A vault path that cannot be used as a directory makes the store
      // unavailable, so the existing headless install must boot unchanged.
      const vaultFile = join(h.tmpRoot, "vault-is-a-file");
      writeFileSync(vaultFile, "not a directory\n");
      vi.stubEnv("PORACODE_CREDSTORE_TEST_VAULT_DIR", vaultFile);
      let host: Awaited<ReturnType<typeof makeHost>> | undefined;
      try {
        host = await createHeadlessRemoteHost(headlessFileHostOptions());
        expect(readFileSync(join(host.dataRoot, "secret-key.headless"), "utf8")).toBe(originalKey);
        expect(
          JSON.parse(readFileSync(join(host.dataRoot, "host-credentials.json"), "utf8")).mode,
        ).toBe("headless-file");
        expect(
          JSON.parse(readFileSync(join(host.dataRoot, "host-root.json"), "utf8")).layoutVersion,
        ).toBe(1);
      } finally {
        await host?.dispose();
        vi.unstubAllEnvs();
      }
    },
  );

  it("opens the database and starts serving without forking the supervisor", async () => {
    const host = await makeHost();
    const info = await host.start();

    expect(h.initDatabase).toHaveBeenCalledWith(join(host.dataRoot, "state.sqlite"));
    expect(h.supervisorStart).not.toHaveBeenCalled();
    expect(info.httpBaseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    expect(info.wsBaseUrl).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/$/);
    // The startup pairing link is minted against the advertised loopback host.
    expect(info.pairingUrl).toContain("token=");
    const descriptor = await fetch(
      new URL("/.well-known/poracode/environment", info.httpBaseUrl),
    ).then((response) => response.json());
    expect(descriptor).toMatchObject({
      protocolVersion: PORACODE_REMOTE_PROTOCOL_VERSION,
      hostMode: "helper",
      appVersion: "9.9.9-test",
    });

    await host.dispose();
  });

  it("does not fork the supervisor across repeated start() calls", async () => {
    const host = await makeHost();
    await host.start();
    await host.start();
    expect(h.supervisorStart).not.toHaveBeenCalled();
    await host.dispose();
  });

  it("exchanges two concurrent owner-control credentials without revoking either client", async () => {
    const host = await makeHost();
    try {
      const info = await host.start();
      const firstRequestId = randomUUID();
      const pairings = await Promise.all([
        requestPairingFromRunningServer(h.tmpBase, { requestId: firstRequestId }),
        requestPairingFromRunningServer(h.tmpBase),
      ]);
      expect(pairings[0]!.pairingUrl).not.toBe(pairings[1]!.pairingUrl);
      expect(host.server.getInfo()?.pairingUrl).toBe(info.pairingUrl);
      await expect(
        requestPairingFromRunningServer(h.tmpBase, { requestId: firstRequestId }),
      ).resolves.toEqual(pairings[0]);
      for (const pairing of pairings) {
        expect(Object.keys(pairing).sort()).toEqual(["pairingUrl", "requestId"]);
        const credential = new URLSearchParams(new URL(pairing.pairingUrl).hash.slice(1)).get(
          "token",
        );
        expect(credential).toBeTruthy();
        const tokenResponse = await fetch(new URL("oauth/token", info.httpBaseUrl), {
          method: "POST",
          headers: { "content-type": "application/json", origin: new URL(info.httpBaseUrl).origin },
          body: JSON.stringify({
            grantType: "pairing-token",
            credential,
            scopes: ["ports:forward"],
          }),
        });
        expect(tokenResponse.status).toBe(200);
        const { accessToken } = (await tokenResponse.json()) as { accessToken: string };
        expect(accessToken).toBeTruthy();
      }
      const firstCredential = new URLSearchParams(
        new URL(pairings[0]!.pairingUrl).hash.slice(1),
      ).get("token");
      const replay = await fetch(new URL("oauth/token", info.httpBaseUrl), {
        method: "POST",
        headers: { "content-type": "application/json", origin: new URL(info.httpBaseUrl).origin },
        body: JSON.stringify({ grantType: "pairing-token", credential: firstCredential }),
      });
      expect(replay.status).toBe(401);
      expect(h.supervisorStart).not.toHaveBeenCalled();
    } finally {
      await host.dispose();
    }
    await expect(requestPairingFromRunningServer(h.tmpBase)).rejects.toThrow("unavailable");
  });

  it("does not launch a proven-absent supervisor for the startup live snapshot seed", async () => {
    h.supervisorProvenAbsent.mockReturnValue(true);
    const host = await makeHost();
    try {
      await host.start();
      expect(h.supervisorProvenAbsent).toHaveBeenCalled();
      expect(h.supervisorCall).not.toHaveBeenCalled();
      expect(h.supervisorStart).not.toHaveBeenCalled();
    } finally {
      await host.dispose();
    }
  });

  it("does not warm Git state through the supervisor for existing idle threads", async () => {
    h.threads = [
      {
        id: "thread-1",
        projectId: "project-1",
        worktreePath: null,
        status: "idle",
        archived: false,
        updatedAt: "2026-08-10T00:00:00.000Z",
      },
    ];
    const host = await makeHost();

    await host.start();

    expect(h.supervisorCall).toHaveBeenCalledExactlyOnceWith("getThreadSnapshots", {});
    await host.dispose();
  });

  it("serves App Controls catalog and lifecycle mutations without a renderer", async () => {
    const startIngress = BackendDurableServices.prototype.startIngress;
    let ingressEnv: Record<string, string> | undefined;
    const start = vi
      .spyOn(BackendDurableServices.prototype, "startIngress")
      .mockImplementation(async function (this: BackendDurableServices) {
        await startIngress.call(this);
        ingressEnv = this.getSupervisorExtraEnv();
      });
    let host: Awaited<ReturnType<typeof makeHost>> | undefined;
    try {
      host = await makeHost();
      const move = vi.spyOn(host.server, "moveAppThreadToWorktree").mockResolvedValue({
        threadId: "target",
        branch: "poracode/moved",
        worktreePath: "/fixture/moved",
        outcome: "moved",
        runtime: "not_reopened",
      });
      const handoff = vi.spyOn(host.server, "handoffAppThread").mockResolvedValue({
        threadId: "target",
        sourceThreadId: "target",
        mode: "in_place",
        context: "thread-transcript",
        sourceDisposition: "continued",
      });
      const reorder = vi.spyOn(host.server, "editAppCatalog").mockResolvedValue({ changed: true });
      await host.start();
      const invoke = (operation: string, params: Record<string, unknown>) =>
        fetch(`${ingressEnv?.PORACODE_APP_CONTROLS_MCP_URL}/mcp?thread=caller`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${ingressEnv?.PORACODE_APP_CONTROLS_MCP_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "poracode_run", arguments: { operation, params } },
          }),
        });
      const response = await invoke("move_thread_to_worktree", {
        threadId: "target",
        operationKey: "move-1234",
      });
      expect(response.ok).toBe(true);
      await expect(response.json()).resolves.toMatchObject({
        result: { content: [{ text: expect.stringContaining("/fixture/moved") }] },
      });
      expect(move).toHaveBeenCalledExactlyOnceWith({
        threadId: "target",
        operationKey: "move-1234",
        withChanges: false,
      });
      const args = {
        sourceThreadId: "target",
        agentKind: "fixture-target",
        config: { model: "target-model" },
        presentationMode: "gui",
        intent: "switch",
        operationKey: "handoff-1234",
      };
      const continued = await invoke("handoff_thread", args);
      expect(continued.ok).toBe(true);
      await expect(continued.json()).resolves.toMatchObject({
        result: { content: [{ text: expect.stringContaining("in_place") }] },
      });
      expect(handoff).toHaveBeenCalledExactlyOnceWith(
        { ...args, withoutContext: false },
        expect.any(String),
      );
      const order = {
        projectId: "source",
        threadId: "target",
        targetThreadId: "reference",
        placement: "before",
      };
      const reordered = await invoke("reorder_thread", { ...order, operationKey: "reorder-1234" });
      expect(reordered.ok).toBe(true);
      await expect(reordered.json()).resolves.toMatchObject({
        result: { content: [{ text: expect.stringMatching(/"changed":\s*true/) }] },
      });
      expect(reorder).toHaveBeenCalledExactlyOnceWith(
        { kind: "reorder", threadIds: ["target"], ...order },
        "reorder-1234",
      );
    } finally {
      start.mockRestore();
      await host?.dispose();
    }
  });

  it("routes supervisor events to the server event stream", async () => {
    const host = await makeHost();
    try {
      await host.start();
      const publish = vi.spyOn(host.server, "publishSupervisorEvent");
      const event: SupervisorEvent = {
        type: "thread-state",
        threadId: "thread-1",
        status: "finished",
        attention: "none",
        canResumeWithConfig: false,
      };

      expect(h.capturedOnEvent).toBeTypeOf("function");
      h.capturedOnEvent?.(event);

      expect(publish.mock.calls).toEqual([
        [
          {
            type: "thread-state",
            threadId: "thread-1",
            status: "finished",
            attention: "none",
            canResumeWithConfig: false,
          },
        ],
      ]);
    } finally {
      await host.dispose();
    }
  });

  it("broadcasts follow-up queue clears when the supervisor resets", async () => {
    const host = await makeHost();
    try {
      await host.start();
      h.threads = [{ id: "thread-1" }, { id: "thread-2" }];
      const publish = vi.spyOn(host.server, "publishSupervisorEvent");

      await h.capturedOnReset?.();

      expect(publish.mock.calls).toHaveLength(2);
      expect(publish.mock.calls).toEqual(
        expect.arrayContaining([
          [{ type: "thread-follow-up-queue", threadId: "thread-1", queue: null }],
          [{ type: "thread-follow-up-queue", threadId: "thread-2", queue: null }],
        ]),
      );
    } finally {
      await host.dispose();
    }
  });

  it("publishes unresolved custody on reset without inactivating that thread", async () => {
    const open = vi.spyOn(ExecutionCustodyJournal, "openManaged");
    const observed = vi.fn<(event: SupervisorEvent) => void>();
    const host = await makeHost({ onSupervisorEvent: observed });
    try {
      await host.start();
      const journal = await open.mock.results.at(-1)!.value;
      const operationId = randomUUID();
      await journal.admitControlledLaunch({ operationId, launch: { threadId: "blocked" } });
      await journal.transition({ action: "markOwnerLost", operationId: operationId });
      const base = {
        projectId: "project",
        title: "Fixture",
        agentKind: "fixture",
        config: { model: "model" },
        status: "working",
        attention: "working",
        canResumeWithConfig: true,
        archived: false,
        done: false,
        starred: false,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      };
      h.threads = [
        { ...base, id: "blocked" },
        { ...base, id: "unrelated" },
      ];
      h.dbMarkLiveThreadsInactive.mockImplementation((_pending, blocked) => {
        h.threads = (h.threads as Array<typeof base & { id: string }>).map((thread) =>
          blocked.includes(thread.id)
            ? {
                ...thread,
                status: "error",
                attention: "error",
                errorMessage: "Execution custody is unresolved.",
              }
            : { ...thread, status: "inactive", attention: "none" },
        );
      });
      const publish = vi.spyOn(host.server, "publishSupervisorEvent");

      await h.capturedOnReset?.();

      expect(h.dbMarkLiveThreadsInactive).toHaveBeenLastCalledWith([], ["blocked"], undefined, []);
      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({ threadId: "blocked", status: "error" }),
      );
      expect(publish).not.toHaveBeenCalledWith(
        expect.objectContaining({ threadId: "blocked", status: "inactive" }),
      );
      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({ threadId: "unrelated", status: "inactive" }),
      );
      expect(observed).toHaveBeenCalledWith(
        expect.objectContaining({
          threadId: "blocked",
          errorMessage: expect.stringContaining("custody is unresolved"),
        }),
      );
    } finally {
      await host.dispose();
      open.mockRestore();
    }
  });

  it("routes paired watch procedures through the durable leases and restores them on supervisor start", async () => {
    const root = { kind: "posix", path: "/repo" };
    h.projects = [{ id: "project-1", name: "Repo", location: root, createdAt: "2026-01-01" }];
    const host = await makeHost();
    await host.start();
    try {
      const info = host.server.getInfo()!;
      const exchange = async (pairingUrl: string) => {
        const url = new URL(pairingUrl);
        const response = await fetch(new URL("/oauth/token", info.httpBaseUrl), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            grantType: "pairing-token",
            credential: new URLSearchParams(url.hash.slice(1)).get("token"),
            scopes: ["session:read", "session:operate"],
          }),
        });
        expect(response.status).toBe(200);
        return ((await response.json()) as { accessToken: string }).accessToken;
      };
      const call = (token: string, procedure: string, payload: Record<string, unknown>) =>
        fetch(new URL("/api/git/call", info.httpBaseUrl), {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
          },
          body: JSON.stringify({ procedure, payload }),
        });
      const supervisorNames = () =>
        (h.supervisorCall.mock.calls as unknown as Array<[string, unknown]>).map(([name]) => name);
      const first = await exchange(info.pairingUrl);
      const second = await exchange(await host.server.issueIndependentPairingUrl("Second client"));

      const watched = await call(first, "gitWatchProject", {
        projectId: "project-1",
        projectLocation: root,
      });
      expect(watched.status, await watched.text()).toBe(200);
      expect((await call(second, "gitUnwatchProject", { projectId: "project-1" })).status).toBe(
        200,
      );
      expect(supervisorNames()).toContain("gitWatchProject");
      expect(supervisorNames()).not.toContain("gitUnwatchProject");

      // A restarted supervisor gets the watches back from its start callback,
      // with no lease change and without starting a supervisor itself.
      h.supervisorCall.mockClear();
      await h.capturedOnReset?.();
      expect(h.capturedOnStarted).toBeTypeOf("function");
      h.capturedOnStarted?.();
      await vi.waitFor(() => expect(h.supervisorCall).toHaveBeenCalled());
      expect(h.supervisorCall.mock.calls as unknown[]).toEqual([
        [
          "gitWatchProject",
          { projectId: "project-1", projectLocation: root },
          { startIfNeeded: false },
        ],
      ]);
    } finally {
      await host.dispose();
    }
    h.supervisorCall.mockClear();
    await h.capturedOnReset?.();
    h.capturedOnStarted?.();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(h.supervisorCall).not.toHaveBeenCalled();
  });

  it("resolves MCP launch settings from the headless settings file and project row", async () => {
    const globalServer: SharedSettings["mcpServers"][number] = {
      id: "global-memory",
      name: "memory",
      description: "global",
      enabled: true,
      timeoutMs: 30_000,
      transport: { type: "stdio", command: "global-memory", args: [], env: {} },
    };
    const projectServer = {
      ...globalServer,
      id: "project-memory",
      name: "MEMORY",
      description: "project override",
      transport: { ...globalServer.transport, command: "project-memory" },
    };
    h.projects = [
      {
        id: "project-1",
        name: "Project",
        location: { kind: "posix", path: "/repo" },
        createdAt: "2026-01-01T00:00:00.000Z",
        mcpServers: [projectServer],
      },
    ];
    h.sharedSettings = {
      ...defaultSharedSettings,
      mcpServers: [globalServer],
      disabledBuiltInMcpServers: { chrome: true },
    };
    mkdirSync(h.tmpBase, { recursive: true });
    writeSharedSettingsFile(join(h.tmpBase, "settings.json"), h.sharedSettings);

    const host = await makeHost();
    const resolver = (
      host.server as unknown as {
        options: {
          resolveMcpLaunchSnapshot?: (projectId: string) => unknown;
        };
      }
    ).options.resolveMcpLaunchSnapshot;

    expect(resolver?.("project-1")).toEqual({
      mcpServers: [projectServer],
      disabledBuiltInMcpServerIds: ["chrome"],
      disabledBuiltInMcpTools: {},
      projectPluginOverrides: {},
    });
    await host.dispose();
  });

  it("persists remote attachment uploads without Electron", async () => {
    const host = await makeHost();
    const save = (
      host.server as unknown as {
        options: {
          attachments?: {
            save(input: { threadId: string; fileName: string; data: Uint8Array }): Promise<string>;
          };
        };
      }
    ).options.attachments?.save;

    const path = await save?.({
      threadId: "thread-1",
      fileName: "notes.md",
      data: new TextEncoder().encode("helper upload"),
    });

    expect(path).toBe(join(host.dataRoot, "attachments", "thread-1", "notes.md"));
    expect(readFileSync(path!, "utf8")).toBe("helper upload");
    await host.dispose();
  });

  it("tears down the supervisor and database on dispose", async () => {
    const host = await makeHost();
    await host.start();
    await host.dispose();

    expect(h.supervisorDispose).toHaveBeenCalledTimes(1);
    expect(h.closeDatabase).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    "joins held authentication cancellation before supervisor/lease release (caller abort: %s)",
    async (cancelCaller) => {
      const entered = Promise.withResolvers<void>();
      const cancelling = Promise.withResolvers<void>();
      const retired = Promise.withResolvers<void>();
      let operationId: string | undefined;
      h.supervisorCall.mockImplementation(async (...args: unknown[]) => {
        const [name, payload] = args as [string, { action?: string; operationId?: string }];
        if (name === "refreshAgentStatuses")
          return {
            windows: [
              {
                kind: "fixture",
                installed: true,
                authMethods: [{ id: "approval", name: "Fixture approval" }],
              },
            ],
            wsl: [],
            fromCache: false,
          };
        if (name === "controlAcpAuthentication") {
          if (payload.action === "start") {
            operationId = payload.operationId;
            entered.resolve();
            await retired.promise;
            throw new Error("Fixture authentication cancelled");
          }
          if (payload.operationId !== operationId)
            throw new Error("Fixture cancellation ID did not match its start");
          cancelling.resolve();
          await retired.promise;
        }
        return {};
      });
      const host = await makeHost();
      await host.start();
      const controller = new AbortController();
      const login = requestHostAdministration(
        host.profileNamespace,
        { action: "auth-login", agentKind: "fixture" },
        controller.signal,
      ).then(
        () => "unexpected success",
        (error: unknown) => error,
      );
      let disposal: Promise<void> | undefined;
      try {
        await entered.promise;
        if (cancelCaller) controller.abort();
        disposal = host.dispose();
        await cancelling.promise;
        expect(h.supervisorDispose).not.toHaveBeenCalled();
        expect(h.closeDatabase).not.toHaveBeenCalled();
        expect(() => HostOwnerController.acquire(host.profileNamespace, "headless")).toThrow(
          HostRootInUseError,
        );
        retired.resolve();
        expect(await login).toBeInstanceOf(Error);
        await disposal;
        expect(h.supervisorDispose).toHaveBeenCalledOnce();
        expect(h.closeDatabase).toHaveBeenCalledOnce();
      } finally {
        retired.resolve();
        await login;
        await (disposal ?? host.dispose());
      }
    },
  );

  it("does not resolve headless disposal or close SQLite before the supervisor joins", async () => {
    let finishSupervisor!: () => void;
    h.supervisorDispose.mockReturnValue(
      new Promise<void>((resolve) => {
        finishSupervisor = resolve;
      }),
    );
    const host = await makeHost();
    await host.start();
    let disposed = false;
    const disposal = host.dispose().then(() => {
      disposed = true;
    });
    await vi.waitFor(() => expect(h.supervisorDispose).toHaveBeenCalledOnce());
    expect(disposed).toBe(false);
    expect(h.closeDatabase).not.toHaveBeenCalled();
    finishSupervisor();
    await disposal;
    expect(h.closeDatabase).toHaveBeenCalledOnce();
  });
});

describe("resolveLocalProxyBase", () => {
  it("uses 127.0.0.1 for wildcard bind hosts (server also listens on loopback)", () => {
    for (const wildcard of ["0.0.0.0", "::", "::0", "", "   ", undefined]) {
      expect(resolveLocalProxyBase(wildcard, "http://0.0.0.0:38987/")).toBe(
        "http://127.0.0.1:38987",
      );
    }
  });

  it("uses the specific IPv4 bind host so relay proxy reaches the actual listener", () => {
    // A Tailscale/VPN IP: the server does NOT listen on 127.0.0.1 here.
    expect(resolveLocalProxyBase("100.64.1.2", "http://100.64.1.2:38987/")).toBe(
      "http://100.64.1.2:38987",
    );
  });

  it("brackets IPv6 literal bind hosts", () => {
    expect(resolveLocalProxyBase("fd7a:115c:a1e0::1", "http://[fd7a:115c:a1e0::1]:38987/")).toBe(
      "http://[fd7a:115c:a1e0::1]:38987",
    );
    // Already-bracketed literals are left as-is.
    expect(resolveLocalProxyBase("[fd7a:115c:a1e0::1]", "http://[fd7a:115c:a1e0::1]:38987/")).toBe(
      "http://[fd7a:115c:a1e0::1]:38987",
    );
  });

  it("passes hostnames through unchanged", () => {
    expect(resolveLocalProxyBase("my-server.local", "http://my-server.local:38987/")).toBe(
      "http://my-server.local:38987",
    );
  });

  it("always takes the port from the actually-listening httpBaseUrl", () => {
    // Ephemeral-port bind (port 0 requested) resolves to a real port at listen.
    expect(resolveLocalProxyBase("0.0.0.0", "http://0.0.0.0:54321/")).toBe(
      "http://127.0.0.1:54321",
    );
  });
});

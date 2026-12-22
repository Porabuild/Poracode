import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PORACODE_REMOTE_PROTOCOL_VERSION } from "@/shared/remote";
import { hostServiceCapabilities } from "@/shared/hostControlProtocol";
import type { RemoteDesktopClient } from "@/shared/remote/client";
import type { RemoteTokenLifecycle } from "@/shared/remote/clientTypes";
import type { SshConnectionConfig } from "@/shared/ssh";
import {
  __resetRemoteServersStoreForTest,
  migrateRemoteServersPersistedState,
  useRemoteServersStore,
} from "@/renderer/state/remoteServersStore";
import {
  __resetEnvironmentSessionsForTest,
  environmentSessionForServer,
  parentClientForConnection,
} from "@/renderer/state/remoteServers/environmentSessions";
import {
  __forgetRefreshTokenForTest,
  __resetRefreshTokensForTest,
  connectionRefreshSubject,
  hydrateRefreshTokens,
  readSharedCredential,
  refreshTokenForSubject,
  writeRefreshTokenToVault,
  type RefreshSubject,
} from "@/renderer/state/remoteServers/refreshTokens";
import { forgetCertPin } from "@/renderer/state/remoteServers/pairing";
import {
  __closeRecentHistoryCacheForTest,
  cacheRecentHistory,
  pairedRecentHistoryAuthority,
  readRecentHistory,
} from "@/renderer/browser/recentHistoryCache";
import { currentRemoteServerGeneration } from "@/renderer/state/remoteServers/eventSocketRegistry";
import type { CachedThreadHistory } from "@/shared/remote/historyReadSchemas";
import {
  __resetTokenVaultForTest,
  getDesktopToken,
  setDesktopToken,
} from "@/renderer/state/remoteServers/tokenVault";
import type {
  RemoteClientFactory,
  RemoteServerRecord,
  RemoteSocketLike,
} from "@/renderer/state/remoteServers/types";
import {
  failVaultKeyReads,
  failVaultReads,
  webKitKeyRestoreError,
} from "./webKitResultFailure.testFixtures";
import { createSecureRemoteServersStorage } from "./secureStorage";

/**
 * The connection incarnation across the REAL store actions (C1 managed-parent
 * review F1 corrections): an explicit re-pair through any pairing route
 * (direct, SSH, standalone attach) and a removal retire the long-lived parent
 * session and its refresh fence, so a delayed rotation can neither overwrite
 * the newly paired grant nor resurrect a deleted one — in memory AND in the
 * real encrypted vault.
 *
 * The pairing, removal, and parent-session lookups all run through the actual
 * `useRemoteServersStore` actions; only the network client is a fixture, and
 * the refresh vault is the real fake-indexeddb-backed custody.
 */

const bridge = vi.hoisted(() => ({
  sshConnect: vi.fn<() => Promise<unknown>>(),
  sshDisconnect: vi.fn<() => Promise<void>>(async () => {}),
}));
vi.mock("@/renderer/bridge", () => ({ readBridge: () => bridge }));

const PARENT_KEY = "parent-desktop";
const PARENT_ENDPOINT = "http://127.0.0.1:49153/";
const ENVIRONMENT_ID = "11111111-1111-4111-8111-111111111111";
const CHILD_KEY = "environment-child-connection";
const connectionSubject = connectionRefreshSubject(PARENT_KEY);

function parentRecord(overrides: Partial<RemoteServerRecord> = {}): RemoteServerRecord {
  return {
    connectionId: PARENT_KEY,
    desktopId: PARENT_KEY,
    label: "Parent",
    endpoint: PARENT_ENDPOINT,
    accessToken: "parent-access",
    scopes: ["session:read", "session:operate", "projects:manage"],
    transport: { kind: "direct" },
    ...overrides,
  } as RemoteServerRecord;
}

function childRecord(): RemoteServerRecord {
  return {
    connectionId: CHILD_KEY,
    desktopId: "child-desktop",
    label: "Child",
    endpoint: `${PARENT_ENDPOINT}api/environments/${ENVIRONMENT_ID}/proxy/`,
    accessToken: "child-access",
    scopes: ["session:read"],
    transport: {
      kind: "environment",
      parentConnectionId: PARENT_KEY,
      environmentId: ENVIRONMENT_ID,
      childDesktopId: "child-desktop",
    },
  } as unknown as RemoteServerRecord;
}

interface CapturedClient {
  readonly pins: string[];
  lifecycle: RemoteTokenLifecycle | null;
  client: RemoteDesktopClient;
}

let created: CapturedClient[] = [];

function descriptor(): Awaited<ReturnType<RemoteDesktopClient["environment"]>> {
  return {
    protocolVersion: PORACODE_REMOTE_PROTOCOL_VERSION,
    hostMode: "desktop",
    desktopId: PARENT_KEY,
    label: "Parent",
    appVersion: "1.0",
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["bearer-access-token"],
      scopes: ["session:read", "projects:manage"],
    },
    endpoints: {
      httpBaseUrl: PARENT_ENDPOINT,
      wsBaseUrl: "ws://127.0.0.1:49153/",
    },
  };
}

function fakeClient(): RemoteDesktopClient {
  const snapshot: RemoteDesktopClient["snapshot"] = async () => ({
    snapshotSeq: 1,
    projects: [],
    threads: [],
    runtimeSummariesByThread: {},
    updatedAt: "now",
  });
  const entry: CapturedClient = {
    pins: [],
    lifecycle: null,
    client: null as unknown as RemoteDesktopClient,
  };
  const client = {
    setTokenLifecycle: (lifecycle: RemoteTokenLifecycle) => {
      entry.lifecycle = lifecycle;
    },
    setCertFingerprintPin: (fingerprint: string) => {
      entry.pins.push(fingerprint);
    },
    refreshTokens: async () => null,
    exchangePairingCredential: async () => ({
      accessToken: "fresh-access",
      tokenType: "Bearer",
      expiresAt: "2099-01-01T00:00:00.000Z",
      scopes: ["session:read", "projects:manage"],
      refreshToken: "fresh-grant",
    }),
    environment: async () => descriptor(),
    boundedShellSnapshot: async () => ({ negotiation: "legacy", page: await snapshot() }),
    snapshot,
    agentStatuses: async () => ({ windows: [], wsl: [], updatedAt: "now" }),
    describeHost: async () => hostServiceCapabilities({}),
    websocketTicket: async () => "ticket-1",
    websocketUrl: () => "ws://127.0.0.1:49153/ws?ticket=ticket-1",
    parseSocketMessage: (value: string) => JSON.parse(value),
  } as unknown as RemoteDesktopClient;
  entry.client = client;
  created.push(entry);
  return client;
}

function makeSocket(): RemoteSocketLike {
  return { close: () => {}, onmessage: null, onclose: null };
}

async function deleteVaultDatabase(): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase("lightcode-mobile-vault");
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error ?? new Error("Could not delete the token vault."));
    request.onblocked = () => reject(new Error("The token vault delete was blocked."));
  });
}

/** Hydrates from the real vault and asserts the persisted slot value. */
async function expectVault(subject: RefreshSubject, token: string | undefined): Promise<void> {
  await vi.waitFor(
    async () => {
      __forgetRefreshTokenForTest(subject);
      await hydrateRefreshTokens({ subjects: [subject] });
      expect(refreshTokenForSubject(subject)).toBe(token);
    },
    { timeout: 5_000 },
  );
}

const RE_PAIR_FINGERPRINT = "c".repeat(64);

async function rePairVia(route: "direct" | "ssh" | "standalone"): Promise<void> {
  if (route === "direct") {
    await useRemoteServersStore.getState().pairServer({
      endpoint: PARENT_ENDPOINT,
      token: `${PARENT_ENDPOINT}#token=lc_pair_test&fp=sha256%3A${RE_PAIR_FINGERPRINT}`,
    });
    return;
  }
  if (route === "ssh") {
    bridge.sshConnect.mockResolvedValueOnce({
      endpoint: PARENT_ENDPOINT,
      pairingCredential: "lc_pair_ssh",
    });
    await useRemoteServersStore
      .getState()
      .pairSshServer({ id: "ssh-connection" } as SshConnectionConfig);
    return;
  }
  await useRemoteServersStore.getState().ensureStandaloneOwner({
    endpoint: PARENT_ENDPOINT,
    pairingUrl: `${PARENT_ENDPOINT}#token=lc_pair_standalone&fp=sha256%3A${RE_PAIR_FINGERPRINT}`,
    ownerGeneration: "owner-generation-1",
    remoteProtocolVersion: PORACODE_REMOTE_PROTOCOL_VERSION,
  });
}

beforeEach(async () => {
  localStorage.clear();
  // The pin map is module state: drop the previous route's pin so each pairing
  // case starts from the record's own assertion.
  forgetCertPin(PARENT_KEY);
  __resetRemoteServersStoreForTest();
  __resetRefreshTokensForTest();
  __resetTokenVaultForTest();
  // Each case owns a fresh fake-indexeddb factory: a vault write still in
  // flight on a retired connection can never land in the next case's vault.
  vi.stubGlobal("indexedDB", new IDBFactory());
  // __resetRemoteServersStoreForTest() leaves `servers`/`runtime` in memory, so
  // a predecessor's child record can otherwise be appended to by this case's
  // first pairing and leak into the persisted metadata document.
  useRemoteServersStore.setState({ servers: [], runtime: {} });
  // Join the real persist queue (the existing storage completion barrier) so
  // the baseline is durable before the case runs; no speculative timer sleeps.
  await useRemoteServersStore.persist.getOptions().storage!.getItem("poracode-remote-servers");
  await setDesktopToken("vault-warmup", "warm");
  created = [];
  bridge.sshConnect.mockReset();
  bridge.sshDisconnect.mockClear();
  useRemoteServersStore.getState().setClientFactory(() => fakeClient());
  useRemoteServersStore.getState().setSocketFactory(() => makeSocket());
});

afterEach(async () => {
  vi.restoreAllMocks();
  __resetEnvironmentSessionsForTest();
  __resetRemoteServersStoreForTest();
  try {
    // Join the real persist queue (the existing storage completion barrier)
    // BEFORE the refresh/vault cache resets: getItem hydrates the persisted
    // servers and can reopen the token vault, so those resets and the stubbed
    // factory teardown must run only after the join has settled.
    await useRemoteServersStore.persist.getOptions().storage!.getItem("poracode-remote-servers");
  } finally {
    __resetRefreshTokensForTest();
    __resetTokenVaultForTest();
    localStorage.clear();
    vi.unstubAllGlobals();
  }
});

describe("cold pairing recovery", () => {
  it.each(["refresh", "token"] as const)(
    "repairs an undecryptable saved %s slot with a fresh QR pairing",
    async (prefix) => {
      await useRemoteServersStore.persist.getOptions().storage!.getItem("poracode-remote-servers");
      await setDesktopToken(PARENT_KEY, "saved-access");
      await writeRefreshTokenToVault(connectionSubject, "saved-refresh");
      // Released v2 metadata and v1 vault slots survive an upgrade. A stale
      // ciphertext must not require clearing this origin's other pairings.
      localStorage.setItem(
        "poracode-remote-servers",
        JSON.stringify({ state: { servers: [parentRecord({ accessToken: "" })] }, version: 2 }),
      );
      await setDesktopToken("other-desktop", "other-access");
      const otherSubject = connectionRefreshSubject("other-desktop");
      await writeRefreshTokenToVault(otherSubject, "other-refresh");
      const database = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open("lightcode-mobile-vault");
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        await new Promise<void>((resolve, reject) => {
          const transaction = database.transaction("entries", "readwrite");
          transaction.objectStore("entries").put({
            key: `${prefix}.${PARENT_KEY}`,
            iv: crypto.getRandomValues(new Uint8Array(12)),
            data: new ArrayBuffer(32),
          });
          transaction.oncomplete = () => resolve();
          transaction.onerror = () => reject(transaction.error);
          transaction.onabort = () => reject(transaction.error);
        });
      } finally {
        database.close();
      }
      __resetRefreshTokensForTest();
      __resetTokenVaultForTest();
      vi.spyOn(console, "warn").mockImplementation(() => {});
      expect(await readSharedCredential(connectionSubject, PARENT_KEY)).toEqual({
        status: "failed",
      });
      await useRemoteServersStore.persist.rehydrate();

      await rePairVia("direct");

      expect(useRemoteServersStore.getState().runtime[PARENT_KEY]?.status).toBe("online");
      __resetRefreshTokensForTest();
      __resetTokenVaultForTest();
      const coldStorage = createSecureRemoteServersStorage<{ servers: RemoteServerRecord[] }>();
      const restored = await coldStorage.getItem("poracode-remote-servers");
      expect(restored?.state.servers[0]).toMatchObject({
        desktopId: PARENT_KEY,
        accessToken: "fresh-access",
      });
      await hydrateRefreshTokens({ subjects: [connectionSubject, otherSubject] });
      expect(refreshTokenForSubject(connectionSubject)).toBe("fresh-grant");
      expect(await getDesktopToken("other-desktop")).toBe("other-access");
      expect(refreshTokenForSubject(otherSubject)).toBe("other-refresh");
    },
  );

  it.each(
    ["cryptoKey", `refresh.${PARENT_KEY}`].flatMap((vaultKey) =>
      [true, false].map((cachedKey) => ({ vaultKey, cachedKey })),
    ),
  )(
    "preserves the saved pair when $vaultKey cannot be read (cached key: $cachedKey)",
    async ({ vaultKey, cachedKey }) => {
      useRemoteServersStore.setState({
        servers: [parentRecord({ accessToken: "saved-access" })],
        runtime: {},
      });
      await useRemoteServersStore.persist.getOptions().storage!.getItem("poracode-remote-servers");
      await setDesktopToken(PARENT_KEY, "saved-access");
      await writeRefreshTokenToVault(connectionSubject, "saved-refresh");
      __resetRefreshTokensForTest();
      if (!cachedKey) __resetTokenVaultForTest();
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const escaped: unknown[] = [];
      const failure = failVaultReads(vaultKey, webKitKeyRestoreError(), escaped);

      await expect(rePairVia("direct")).rejects.toThrow(
        "The saved remote credentials could not be confirmed.",
      );

      expect(useRemoteServersStore.getState().servers[0]?.accessToken).toBe("saved-access");
      expect(useRemoteServersStore.getState().runtime[PARENT_KEY]?.status).toBe("error");
      expect(escaped).toEqual([]);
      failure.mockRestore();
      expect(await readSharedCredential(connectionSubject, PARENT_KEY)).toMatchObject({
        status: "ok",
        accessToken: "saved-access",
        refreshToken: "saved-refresh",
      });
    },
  );

  it("commits both credentials before a first pairing succeeds", async () => {
    await useRemoteServersStore.persist.getOptions().storage!.getItem("poracode-remote-servers");
    __resetRefreshTokensForTest();
    __resetTokenVaultForTest();
    await deleteVaultDatabase();

    await rePairVia("direct");
    __resetRefreshTokensForTest();
    __resetTokenVaultForTest();
    expect(await getDesktopToken(PARENT_KEY)).toBe("fresh-access");
    await hydrateRefreshTokens({ subjects: [connectionSubject] });
    expect(refreshTokenForSubject(connectionSubject)).toBe("fresh-grant");
    const coldStorage = createSecureRemoteServersStorage<{ servers: RemoteServerRecord[] }>();
    const restored = await coldStorage.getItem("poracode-remote-servers");
    expect(restored?.state.servers[0]).toMatchObject({
      desktopId: PARENT_KEY,
      accessToken: "fresh-access",
    });
  });

  it("stays connecting until the first pairing's metadata is durable", async () => {
    useRemoteServersStore.setState({ servers: [], runtime: {} });
    await useRemoteServersStore.persist.getOptions().storage!.getItem("poracode-remote-servers");
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const priorLocks = Object.getOwnPropertyDescriptor(navigator, "locks");
    let held = false;
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        request: async <T>(name: string, run: () => Promise<T>): Promise<T> => {
          if (
            !held &&
            name.startsWith("poracode.remote-servers.storage.") &&
            (await getDesktopToken(PARENT_KEY)) === "fresh-access"
          ) {
            held = true;
            started.resolve();
            await gate.promise;
          }
          return run();
        },
      },
    });
    const pairing = rePairVia("direct");
    try {
      await started.promise;
      expect(useRemoteServersStore.getState().runtime[PARENT_KEY]?.status).toBe("connecting");
      expect(useRemoteServersStore.getState().servers).toEqual([]);
    } finally {
      gate.resolve();
      try {
        await pairing;
      } finally {
        if (priorLocks) Object.defineProperty(navigator, "locks", priorLocks);
        else Reflect.deleteProperty(navigator, "locks");
      }
    }
    expect(useRemoteServersStore.getState().runtime[PARENT_KEY]?.status).toBe("online");
    expect(JSON.parse(localStorage.getItem("poracode-remote-servers")!).state.servers).toHaveLength(
      1,
    );
  });

  it("persists a re-pair after its first metadata save failed", async () => {
    useRemoteServersStore.setState({ servers: [], runtime: {} });
    await useRemoteServersStore.persist.getOptions().storage!.getItem("poracode-remote-servers");
    const setItem = Storage.prototype.setItem;
    const quotaFailure = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      key,
      value,
    ) {
      if (key === "poracode-remote-servers")
        throw new DOMException("Storage full", "QuotaExceededError");
      setItem.call(this, key, value);
    });

    await expect(rePairVia("direct")).rejects.toThrow(
      "The saved remote credentials could not be confirmed.",
    );
    expect(useRemoteServersStore.getState().runtime[PARENT_KEY]).toMatchObject({ status: "error" });
    expect(JSON.parse(localStorage.getItem("poracode-remote-servers")!).state.servers).toEqual([]);
    quotaFailure.mockRestore();

    await rePairVia("direct");
    expect(useRemoteServersStore.getState().runtime[PARENT_KEY]?.status).toBe("online");
    __resetTokenVaultForTest();
    const coldStorage = createSecureRemoteServersStorage<{ servers: RemoteServerRecord[] }>();
    const restored = await coldStorage.getItem("poracode-remote-servers");
    expect(restored?.state.servers).toHaveLength(1);
    expect(restored?.state.servers[0]).toMatchObject({
      desktopId: PARENT_KEY,
      accessToken: "fresh-access",
    });
  });

  it("does not publish a green pairing if its encrypted credential commit fails", async () => {
    useRemoteServersStore.setState({ servers: [], runtime: {} });
    await useRemoteServersStore.persist.getOptions().storage!.getItem("poracode-remote-servers");
    const { IDBObjectStore } = await import("fake-indexeddb");
    const put = IDBObjectStore.prototype.put;
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
      this: IDBObjectStore,
      value,
      key,
    ) {
      if ((value as { key: string }).key === `token.${PARENT_KEY}`) {
        throw new DOMException("The vault is unavailable", "UnknownError");
      }
      return put.call(this, value, key);
    });

    await expect(rePairVia("direct")).rejects.toThrow(
      "The saved remote credentials could not be confirmed.",
    );
    expect(useRemoteServersStore.getState().servers).toEqual([]);
    expect(useRemoteServersStore.getState().runtime[PARENT_KEY]?.status).toBe("error");
    __resetTokenVaultForTest();
    expect(await getDesktopToken(PARENT_KEY)).toBeNull();
    await hydrateRefreshTokens({ subjects: [connectionSubject] });
    expect(refreshTokenForSubject(connectionSubject)).toBeUndefined();
  });

  it.each(["connectAll", "reconnectServer"] as const)(
    "restores a released v2 pairing before %s makes its first host request",
    async (action) => {
      await useRemoteServersStore.persist.getOptions().storage!.getItem("poracode-remote-servers");
      await setDesktopToken(PARENT_KEY, "saved-access");
      await writeRefreshTokenToVault(connectionSubject, "saved-refresh");
      localStorage.setItem(
        "poracode-remote-servers",
        JSON.stringify({ state: { servers: [parentRecord({ accessToken: "" })] }, version: 2 }),
      );
      __resetRefreshTokensForTest();
      __resetTokenVaultForTest();
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const failure = failVaultKeyReads(webKitKeyRestoreError(), []);
      await useRemoteServersStore.persist.rehydrate();
      expect(useRemoteServersStore.getState().servers[0]?.accessToken).toBe("");

      if (action === "connectAll") await useRemoteServersStore.getState().connectAll();
      else await useRemoteServersStore.getState().reconnectServer(PARENT_KEY);
      expect(created).toHaveLength(0);
      // An unreadable vault is retried, never a terminal state.
      expect(useRemoteServersStore.getState().runtime[PARENT_KEY]).toMatchObject({
        status: "offline",
        message: "The saved remote credentials could not be confirmed.",
      });
      failure.mockRestore();
      const factory = vi.fn<RemoteClientFactory>((_endpoint, accessToken) => {
        expect(accessToken).toBe("saved-access");
        expect(refreshTokenForSubject(connectionSubject)).toBe("saved-refresh");
        return fakeClient();
      });
      useRemoteServersStore.getState().setClientFactory(factory);

      if (action === "connectAll") await useRemoteServersStore.getState().connectAll();
      else await useRemoteServersStore.getState().reconnectServer(PARENT_KEY);
      expect(factory).toHaveBeenCalled();
      expect(useRemoteServersStore.getState().runtime[PARENT_KEY]?.status).toBe("online");
      expect(useRemoteServersStore.getState().servers[0]?.accessToken).toBe("saved-access");
    },
  );
});

describe("connection incarnation across store re-pair and removal", () => {
  it.each(
    [
      { route: "direct" as const, assertsNewPin: true },
      // The SSH route carries no QR fingerprint, so only the session/token
      // adoption is asserted (its pin handling is unchanged).
      { route: "ssh" as const, assertsNewPin: false },
      { route: "standalone" as const, assertsNewPin: true },
    ].flatMap((entry) => [
      { ...entry, clientKind: "parent" as const },
      { ...entry, clientKind: "request" as const },
    ]),
  )(
    "retires the captured $clientKind incarnation on a $route re-pair before the commit",
    async ({ route, assertsNewPin, clientKind }) => {
      useRemoteServersStore.setState({ servers: [parentRecord(), childRecord()] });
      const firstParent = parentClientForConnection(PARENT_KEY);
      expect(firstParent).toBeDefined();
      if (clientKind === "request") {
        await useRemoteServersStore.getState().withClient(PARENT_KEY, async (client) => client);
      }
      const retired = created.at(-1)!;
      expect(retired.lifecycle).not.toBeNull();

      await retired.lifecycle!.onTokensRefreshed({
        accessToken: "old-access",
        refreshToken: "old-grant",
      });
      await expectVault(connectionSubject, "old-grant");
      expect(useRemoteServersStore.getState().servers[0]?.accessToken).toBe("old-access");

      await rePairVia(route);
      await expectVault(connectionSubject, "fresh-grant");

      // The old session is gone: the next lookup is a different client that
      // carries the new QR pin (direct/standalone) and serves the new bearer.
      const repaired = parentClientForConnection(PARENT_KEY);
      expect(repaired).not.toBe(firstParent);
      expect(created.at(-1)!.pins.includes(RE_PAIR_FINGERPRINT)).toBe(assertsNewPin);
      const childSession = environmentSessionForServer(childRecord())!;
      expect(childSession.parentAuthority.accessToken()).toBe("fresh-access");

      // A delayed rotation from the retired pairing is inert in memory and in
      // the vault: the fresh grant survives.
      await retired.lifecycle!.onTokensRefreshed({
        accessToken: "stale",
        refreshToken: "stale-old",
      });
      expect(refreshTokenForSubject(connectionSubject)).toBe("fresh-grant");
      expect(
        useRemoteServersStore
          .getState()
          .servers.find((server) => server.connectionId === PARENT_KEY)?.accessToken,
      ).toBe("fresh-access");
      await expectVault(connectionSubject, "fresh-grant");
    },
    30_000,
  );

  it.each(["parent", "request"] as const)(
    "keeps a re-pair's durable bearer when a %s rotation was already encrypting",
    async (clientKind) => {
      await useRemoteServersStore.persist
        .getOptions()
        .storage!.removeItem("poracode-remote-servers");
      useRemoteServersStore.setState({ servers: [parentRecord(), childRecord()] });
      parentClientForConnection(PARENT_KEY);
      if (clientKind === "request") {
        await useRemoteServersStore.getState().withClient(PARENT_KEY, async (client) => client);
      }
      const retired = created.at(-1)!;
      await retired.lifecycle!.onTokensRefreshed({ accessToken: "live", refreshToken: "grant-1" });
      await expectVault(connectionSubject, "grant-1");

      const gate = Promise.withResolvers<void>();
      const realEncrypt = crypto.subtle.encrypt.bind(crypto.subtle);
      let held = false;
      const encryptSpy = vi.spyOn(crypto.subtle, "encrypt").mockImplementation(async (...args) => {
        if (!held) {
          held = true;
          await gate.promise;
        }
        return realEncrypt(...args);
      });
      try {
        const inFlight = retired.lifecycle!.runExclusive!(async () => {
          await retired.lifecycle!.onTokensRefreshed({
            accessToken: "orphaned-access",
            refreshToken: "orphaned-grant",
          });
        });
        await vi.waitFor(() => expect(held).toBe(true));
        const rePairing = rePairVia("direct");
        await vi.waitFor(async () => {
          expect(await getDesktopToken(PARENT_KEY)).toBe("fresh-access");
        });

        gate.resolve();
        await Promise.all([inFlight, rePairing]);
        await expectVault(connectionSubject, "fresh-grant");
        __resetTokenVaultForTest();
        expect(await getDesktopToken(PARENT_KEY)).toBe("fresh-access");
        expect(
          useRemoteServersStore
            .getState()
            .servers.find((server) => server.connectionId === PARENT_KEY)?.accessToken,
        ).toBe("fresh-access");
      } finally {
        gate.resolve();
        encryptSpy.mockRestore();
      }
    },
  );

  it.each(["parent", "request"] as const)(
    "fences removed %s clients, including an in-flight vault write",
    async (clientKind) => {
      useRemoteServersStore.setState({ servers: [parentRecord(), childRecord()] });
      parentClientForConnection(PARENT_KEY);
      if (clientKind === "request") {
        await useRemoteServersStore.getState().withClient(PARENT_KEY, async (client) => client);
      }
      const retired = created.at(-1)!;
      await retired.lifecycle!.onTokensRefreshed({ accessToken: "live", refreshToken: "grant-1" });
      await expectVault(connectionSubject, "grant-1");

      // Hold the next encryption, so a rotation is mid-write when removal runs.
      const realEncrypt = crypto.subtle.encrypt.bind(crypto.subtle);
      let release: (() => void) | null = null;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let held = false;
      const encryptSpy = vi.spyOn(crypto.subtle, "encrypt").mockImplementation(async (...args) => {
        if (!held) {
          held = true;
          await gate;
        }
        return realEncrypt(...args);
      });
      try {
        const inFlight = retired.lifecycle!.onTokensRefreshed({
          accessToken: "live-2",
          refreshToken: "grant-2",
        });
        await vi.waitFor(() => expect(held).toBe(true), { timeout: 5_000 });

        // The actual store removal (the dependent child needs the explicit
        // cascade confirmation).
        useRemoteServersStore.getState().removeServer(PARENT_KEY, { cascadeEnvironments: true });
        expect(useRemoteServersStore.getState().servers).toHaveLength(0);
        expect(refreshTokenForSubject(connectionSubject)).toBeUndefined();

        // A delayed rotation after removal is refused outright.
        await retired.lifecycle!.onTokensRefreshed({
          accessToken: "stale",
          refreshToken: "resurrected",
        });
        expect(refreshTokenForSubject(connectionSubject)).toBeUndefined();

        // The in-flight write lands first, then the removal's queued delete
        // wins: the deleted grant stays deleted.
        release!();
        await inFlight;
        await expectVault(connectionSubject, undefined);
      } finally {
        release!();
        encryptSpy.mockRestore();
      }
    },
    30_000,
  );
});

describe("recent history tails across removal and re-pair", () => {
  const tail: CachedThreadHistory = {
    revision: "hc1.fixture",
    runtimeNextCursor: null,
    completedTurns: [],
    completedTurnsNextCursor: null,
    contextUsage: null,
    runtimeItems: [
      {
        id: "reply",
        type: "assistant_message",
        state: "completed",
        streams: { assistant_text: "Cached tail" },
      },
    ],
  };
  const parentAuthority = pairedRecentHistoryAuthority(PARENT_KEY, "old-pair", PARENT_KEY);
  const childAuthority = pairedRecentHistoryAuthority(CHILD_KEY, "old-pair", "child-desktop");
  const otherAuthority = pairedRecentHistoryAuthority(
    "other-connection",
    "old-pair",
    "other-desktop",
  );
  const managedAuthority = "managed:desktop";

  async function seed(): Promise<void> {
    for (const authority of [parentAuthority, childAuthority, otherAuthority, managedAuthority])
      await cacheRecentHistory(authority, "thread", tail, () => true);
  }

  afterEach(async () => {
    await __closeRecentHistoryCacheForTest();
  });

  it("drops the removed connection and its cascaded children, nothing else", async () => {
    useRemoteServersStore.setState({
      servers: [parentRecord({ recentHistoryCacheId: "old-pair" }), childRecord()],
    });
    await seed();
    const generation = currentRemoteServerGeneration(PARENT_KEY);

    useRemoteServersStore.getState().removeServer(PARENT_KEY, { cascadeEnvironments: true });

    await vi.waitFor(async () => {
      expect(await readRecentHistory(parentAuthority, "thread")).toBeNull();
      expect(await readRecentHistory(childAuthority, "thread")).toBeNull();
    });
    expect(await readRecentHistory(otherAuthority, "thread")).toEqual(tail);
    expect(await readRecentHistory(managedAuthority, "thread")).toEqual(tail);

    // A write begun on the removed incarnation is fenced by its generation.
    await cacheRecentHistory(
      parentAuthority,
      "late",
      tail,
      () => currentRemoteServerGeneration(PARENT_KEY) === generation,
    );
    expect(await readRecentHistory(parentAuthority, "late")).toBeNull();
  });

  const recordOf = () =>
    useRemoteServersStore.getState().servers.find((server) => server.connectionId === PARENT_KEY)!;

  it("a fresh pairing cannot admit the previous pairing's tail", async () => {
    useRemoteServersStore.setState({
      servers: [parentRecord({ recentHistoryCacheId: "old-pair" })],
    });
    await seed();

    await rePairVia("direct");

    await vi.waitFor(async () => {
      expect(await readRecentHistory(parentAuthority, "thread")).toBeNull();
    });
    expect(recordOf().recentHistoryCacheId).toEqual(expect.any(String));
    expect(recordOf().recentHistoryCacheId).not.toBe("old-pair");
    expect(await readRecentHistory(otherAuthority, "thread")).toEqual(tail);
    expect(await readRecentHistory(managedAuthority, "thread")).toEqual(tail);
  });

  it("a failed physical purge leaves the old tail unreachable from the new grant", async () => {
    useRemoteServersStore.setState({
      servers: [parentRecord({ recentHistoryCacheId: "old-pair" })],
    });
    await seed();
    const failingDelete = vi.spyOn(IDBObjectStore.prototype, "delete").mockImplementation(() => {
      throw new Error("simulated purge failure");
    });
    try {
      await rePairVia("direct");
      // The purge is best-effort and runs beside the pairing: wait for its failed attempt.
      await vi.waitFor(() => expect(failingDelete).toHaveBeenCalled());
    } finally {
      failingDelete.mockRestore();
    }

    // The old rows survived the failed cleanup (physical garbage)...
    expect(await readRecentHistory(parentAuthority, "thread")).toEqual(tail);
    // ...but the new grant resolves a different authority and cannot see them.
    const next = pairedRecentHistoryAuthority(
      PARENT_KEY,
      recordOf().recentHistoryCacheId!,
      PARENT_KEY,
    );
    expect(next).not.toBe(parentAuthority);
    expect(await readRecentHistory(next, "thread")).toBeNull();
  });

  it("keeps its cache id across reconnect, and a pre-id record gains one only after a verified read", async () => {
    // An old v2 document: no recentHistoryCacheId. It is valid and unchanged by hydration.
    const legacy = parentRecord();
    expect(migrateRemoteServersPersistedState({ servers: [legacy] }, 2)).toEqual({
      servers: [legacy],
    });
    useRemoteServersStore.setState({ servers: [legacy] });
    expect(recordOf().recentHistoryCacheId).toBeUndefined();

    await useRemoteServersStore.getState().reconnectServer(PARENT_KEY);
    const minted = recordOf().recentHistoryCacheId;
    expect(minted).toEqual(expect.any(String));

    await useRemoteServersStore.getState().reconnectServer(PARENT_KEY);
    expect(recordOf().recentHistoryCacheId).toBe(minted);
  });

  it("never mints a cache id for a host whose verified identity differs from the record", async () => {
    useRemoteServersStore.setState({ servers: [parentRecord({ desktopId: "another-host" })] });

    await useRemoteServersStore.getState().reconnectServer(PARENT_KEY);

    expect(recordOf().recentHistoryCacheId).toBeUndefined();
  });
});

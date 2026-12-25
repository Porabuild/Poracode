import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStore } from "zustand/vanilla";
import { persist, type StorageValue } from "zustand/middleware";
import type { RemoteServerRecord } from "./types";

import {
  createSecureRemoteServersStorage,
  type RemoteServersDurableChanges,
} from "./secureStorage";
import * as tokenVault from "./tokenVault";
import {
  __resetTokenVaultForTest,
  deleteDesktopToken,
  getDesktopToken,
  setDesktopToken,
} from "./tokenVault";

interface PersistedState {
  servers: RemoteServerRecord[];
  marker: string;
  homeThreadWorkspaceIds?: Record<string, string | null>;
}

function server(desktopId: string, accessToken: string): RemoteServerRecord {
  return {
    desktopId,
    label: desktopId,
    endpoint: "https://desktop.example",
    accessToken,
    scopes: [],
  };
}

function value(record: RemoteServerRecord): StorageValue<PersistedState> {
  return { state: { servers: [record], marker: "kept" }, version: 1 };
}

function stateValue(servers: RemoteServerRecord[]): StorageValue<PersistedState> {
  return { state: { servers, marker: "kept" }, version: 2 };
}

/** A direct pairing of the child host: connection key === host identity. */
function directChild(accessToken: string): RemoteServerRecord {
  return {
    connectionId: "child-desktop",
    desktopId: "child-desktop",
    label: "Direct child",
    endpoint: "https://child.example",
    accessToken,
    scopes: [],
    transport: { kind: "direct" },
  };
}

/** The same child host reached through a parent-owned environment. */
function environmentChild(
  accessToken: string,
  overrides: { readonly connectionId?: string; readonly parentConnectionId?: string } = {},
): RemoteServerRecord {
  return {
    connectionId: overrides.connectionId ?? "conn-env",
    desktopId: "child-desktop",
    label: "Environment child",
    endpoint: "https://child.example/api/environments/e1/proxy/",
    accessToken,
    scopes: [],
    transport: {
      kind: "environment",
      parentConnectionId: overrides.parentConnectionId ?? "conn-parent",
      environmentId: "e1",
      childDesktopId: "child-desktop",
    },
  };
}

async function createLegacyDexieVault(): Promise<void> {
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("lightcode-mobile-vault", 10);
    request.onupgradeneeded = () => request.result.createObjectStore("entries", { keyPath: "key" });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  database.close();
}

async function writeLegacyDesktop(record: RemoteServerRecord): Promise<void> {
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("lightcode-mobile", 1);
    request.onupgradeneeded = () =>
      request.result.createObjectStore("desktops", { keyPath: "desktopId" });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  await new Promise<void>((resolve, reject) => {
    const transaction = database.transaction("desktops", "readwrite");
    transaction.objectStore("desktops").put(record);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
  });
  database.close();
}

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  __resetTokenVaultForTest();
  vi.stubGlobal("indexedDB", new IDBFactory());
});

afterEach(async () => {
  await Promise.all([
    deleteDesktopToken("web-1"),
    deleteDesktopToken("legacy-1"),
    deleteDesktopToken("legacy-db-1"),
    deleteDesktopToken("child-desktop"),
    deleteDesktopToken("conn-env"),
    deleteDesktopToken("conn-env-a"),
    deleteDesktopToken("conn-env-b"),
  ]);
  __resetTokenVaultForTest();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("secure remote-server persistence", () => {
  it("opens a vault created by the retired Dexie schema", async () => {
    await createLegacyDexieVault();
    const storage = createSecureRemoteServersStorage<PersistedState>();

    await storage.setItem("servers", value(server("web-1", "browser-secret")));
    __resetTokenVaultForTest();

    expect((await storage.getItem("servers"))?.state.servers[0]?.accessToken).toBe(
      "browser-secret",
    );
  });

  it("commits a fresh pairing after a failed save without restoring the previous plaintext bearer", async () => {
    const storage = createSecureRemoteServersStorage<PersistedState>();
    await storage.getItem("servers");
    const old = { ...server("web-1", "retired-plaintext"), platform: "win32" as const };
    const other = server("other-host", "");
    localStorage.setItem("servers", JSON.stringify(stateValue([old, other])));
    await setDesktopToken("web-1", "fresh-bearer");
    const fresh = server("web-1", "fresh-bearer");
    const quotaFailure = vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
      throw new DOMException("Storage full", "QuotaExceededError");
    });
    await expect(storage.setItem("servers", stateValue([fresh]))).rejects.toThrow("Storage full");
    quotaFailure.mockRestore();

    await storage.commitPairing(fresh);
    expect(localStorage.getItem("servers")).not.toContain("retired-plaintext");
    __resetTokenVaultForTest();
    const coldStorage = createSecureRemoteServersStorage<PersistedState>();
    const restored = await coldStorage.getItem("servers");
    expect(restored?.state.servers[0]).toMatchObject({
      desktopId: "web-1",
      accessToken: "fresh-bearer",
    });
    expect(restored?.state.servers[0]?.platform).toBeUndefined();
    expect(restored?.state.servers[1]).toEqual(other);
  });

  it("encrypts browser bearer tokens outside localStorage and restores them", async () => {
    const storage = createSecureRemoteServersStorage<PersistedState>();
    await storage.setItem("servers", value(server("web-1", "browser-secret")));

    expect(localStorage.getItem("servers")).not.toContain("browser-secret");
    __resetTokenVaultForTest();

    const restored = await storage.getItem("servers");
    expect(restored?.state.servers[0]?.accessToken).toBe("browser-secret");
    expect(restored?.state.marker).toBe("kept");
  });

  it("migrates an existing plaintext localStorage token into the vault", async () => {
    const storage = createSecureRemoteServersStorage<PersistedState>();
    localStorage.setItem("servers", JSON.stringify(value(server("legacy-1", "legacy-secret"))));

    const restored = await storage.getItem("servers");

    expect(restored?.state.servers[0]?.accessToken).toBe("legacy-secret");
    expect(localStorage.getItem("servers")).not.toContain("legacy-secret");
  });

  it("retries plaintext migration after the secure vault becomes available", async () => {
    const indexedDbDescriptor = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
    Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: undefined });
    __resetTokenVaultForTest();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const storage = createSecureRemoteServersStorage<PersistedState>();
    localStorage.setItem("servers", JSON.stringify(value(server("legacy-1", "legacy-secret"))));

    // Vault unavailable: the token still resolves for this session, but the
    // plaintext copy must stay put rather than being dropped on the floor.
    expect((await storage.getItem("servers"))?.state.servers[0]?.accessToken).toBe("legacy-secret");
    expect(localStorage.getItem("servers")).toContain("legacy-secret");

    if (indexedDbDescriptor) {
      Object.defineProperty(globalThis, "indexedDB", indexedDbDescriptor);
    }
    __resetTokenVaultForTest();

    expect((await storage.getItem("servers"))?.state.servers[0]?.accessToken).toBe("legacy-secret");
    expect(localStorage.getItem("servers")).not.toContain("legacy-secret");

    // The retry actually landed in the vault, not just in the live snapshot.
    __resetTokenVaultForTest();
    expect((await storage.getItem("servers"))?.state.servers[0]?.accessToken).toBe("legacy-secret");
  });

  it("imports pairings from the retired mobile IndexedDB on first launch", async () => {
    await writeLegacyDesktop(server("legacy-db-1", "legacy-database-secret"));
    const storage = createSecureRemoteServersStorage<PersistedState>((servers) => ({
      servers,
      marker: "migrated",
    }));

    const restored = await storage.getItem("servers");

    expect(restored?.state.servers[0]?.desktopId).toBe("legacy-db-1");
    expect(restored?.state.servers[0]?.accessToken).toBe("legacy-database-secret");
    expect(restored?.state.marker).toBe("migrated");
    expect(localStorage.getItem("servers")).not.toContain("legacy-database-secret");
  });

  it("isolates the access token per connection for the same child host (C1 F7)", async () => {
    const storage = createSecureRemoteServersStorage<PersistedState>();
    await storage.setItem(
      "servers",
      stateValue([directChild("direct-token"), environmentChild("environment-token")]),
    );
    __resetTokenVaultForTest();

    const restored = await storage.getItem("servers");
    expect(restored?.state.servers.map((entry) => entry.accessToken)).toEqual([
      "direct-token",
      "environment-token",
    ]);
  });

  it("keeps two parents' environments of the same copied child identity isolated (C1 F7)", async () => {
    const storage = createSecureRemoteServersStorage<PersistedState>();
    await storage.setItem(
      "servers",
      stateValue([
        environmentChild("token-a", { connectionId: "conn-env-a", parentConnectionId: "parent-a" }),
        environmentChild("token-b", { connectionId: "conn-env-b", parentConnectionId: "parent-b" }),
      ]),
    );
    __resetTokenVaultForTest();

    const restored = await storage.getItem("servers");
    expect(restored?.state.servers.map((entry) => entry.accessToken)).toEqual([
      "token-a",
      "token-b",
    ]);
  });

  it("never copies a shared legacy slot into two connections of one child host (C1 F7)", async () => {
    await setDesktopToken("child-desktop", "shared-bearer");
    const storage = createSecureRemoteServersStorage<PersistedState>();
    await storage.setItem("servers", stateValue([directChild(""), environmentChild("")]));
    __resetTokenVaultForTest();

    const restored = await storage.getItem("servers");
    // The direct pairing owns the `token.<desktopId>` slot; the environment
    // connection must not inherit the shared bearer from it.
    expect(restored?.state.servers[0]?.accessToken).toBe("shared-bearer");
    expect(restored?.state.servers[1]?.accessToken).toBe("");
  });

  it("recovers a unique-claim legacy slot for an environment record (C1 F7)", async () => {
    await setDesktopToken("child-desktop", "legacy-child-bearer");
    localStorage.setItem("servers", JSON.stringify(stateValue([environmentChild("")])));
    const storage = createSecureRemoteServersStorage<PersistedState>();

    const restored = await storage.getItem("servers");
    expect(restored?.state.servers[0]?.accessToken).toBe("legacy-child-bearer");
  });

  it("purges vault slots by connection key, not host identity (C1 F7)", async () => {
    const storage = createSecureRemoteServersStorage<PersistedState>();
    await storage.setItem(
      "servers",
      stateValue([directChild("direct-token"), environmentChild("environment-token")]),
    );
    await storage.setItem("servers", stateValue([directChild("direct-token")]));
    __resetTokenVaultForTest();

    expect(await getDesktopToken("conn-env")).toBeNull();
    expect(await getDesktopToken("child-desktop")).toBe("direct-token");
  });

  it("purges a stale legacy shared slot once no record claims the child identity (C1 F7)", async () => {
    const storage = createSecureRemoteServersStorage<PersistedState>();
    await storage.setItem("servers", stateValue([environmentChild("environment-token")]));
    await setDesktopToken("child-desktop", "legacy-shared");
    await storage.setItem("servers", stateValue([]));
    __resetTokenVaultForTest();

    expect(await getDesktopToken("conn-env")).toBeNull();
    expect(await getDesktopToken("child-desktop")).toBeNull();
  });

  it("never falls back to plaintext localStorage when the secure vault is unavailable", async () => {
    const indexedDbDescriptor = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
    Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: undefined });
    __resetTokenVaultForTest();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const storage = createSecureRemoteServersStorage<PersistedState>();
      await storage.setItem("servers", value(server("web-1", "must-not-leak")));

      expect(localStorage.getItem("servers")).not.toContain("must-not-leak");
      expect((await storage.getItem("servers"))?.state.servers[0]?.accessToken).toBe("");
    } finally {
      if (indexedDbDescriptor) {
        Object.defineProperty(globalThis, "indexedDB", indexedDbDescriptor);
      }
      __resetTokenVaultForTest();
      vi.restoreAllMocks();
    }
  });
  it("keeps a released pairing through automatic version migration and retries after a cold hydration", async () => {
    const indexedDb = globalThis.indexedDB;
    vi.stubGlobal("indexedDB", undefined);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    localStorage.setItem("servers", JSON.stringify(value(server("legacy-1", "legacy-secret"))));
    const hydrate = async () => {
      const store = createStore(
        persist<PersistedState>(() => ({ servers: [], marker: "" }), {
          name: "servers",
          version: 2,
          storage: createSecureRemoteServersStorage<PersistedState>(),
          migrate: (state) => state as PersistedState,
          skipHydration: true,
        }),
      );
      await store.persist.rehydrate();
      return store.getState();
    };

    expect((await hydrate()).servers[0]?.accessToken).toBe("legacy-secret");
    expect(JSON.parse(localStorage.getItem("servers")!).version).toBe(2);
    expect(localStorage.getItem("servers")).toContain("legacy-secret");
    __resetTokenVaultForTest();
    expect((await hydrate()).servers[0]?.accessToken).toBe("legacy-secret");

    vi.stubGlobal("indexedDB", indexedDb);
    __resetTokenVaultForTest();
    expect((await hydrate()).servers[0]?.accessToken).toBe("legacy-secret");
    expect(localStorage.getItem("servers")).not.toContain("legacy-secret");
    __resetTokenVaultForTest();
    expect((await hydrate()).servers[0]?.accessToken).toBe("legacy-secret");
  });

  it("retains only an identical existing token when a vault write fails", async () => {
    vi.stubGlobal("indexedDB", undefined);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const storage = createSecureRemoteServersStorage<PersistedState>();
    localStorage.setItem("servers", JSON.stringify(value(server("legacy-1", "legacy-secret"))));
    await storage.setItem("servers", stateValue([server("legacy-1", "legacy-secret")]));
    expect(localStorage.getItem("servers")).toContain("legacy-secret");

    await storage.setItem("servers", stateValue([server("legacy-1", "replacement-secret")]));
    expect(localStorage.getItem("servers")).not.toContain("replacement-secret");
    expect(localStorage.getItem("servers")).not.toContain("legacy-secret");

    localStorage.setItem("servers", JSON.stringify(value(server("legacy-1", "legacy-secret"))));
    await storage.setItem("servers", stateValue([server("web-1", "legacy-secret")]));
    expect(localStorage.getItem("servers")).not.toContain("legacy-secret");
    await storage.setItem("servers", stateValue([]));
    expect(JSON.parse(localStorage.getItem("servers")!).state.servers).toEqual([]);
  });

  it("writes only each realm's own changes onto the shared document", async () => {
    const main = createSecureRemoteServersStorage<PersistedState>();
    const sideChat = createSecureRemoteServersStorage<PersistedState>();
    await main.setItem("servers", stateValue([server("web-1", "token-1")]));
    await main.getItem("servers");
    await sideChat.getItem("servers");

    // The main window renames, rotates and pairs another host.
    await main.setItem(
      "servers",
      stateValue([
        { ...server("web-1", "token-2"), label: "Renamed" },
        server("legacy-1", "second-host"),
      ]),
    );
    // The side chat persists an unrelated change from its older view.
    await sideChat.setItem("servers", {
      ...stateValue([server("web-1", "token-1")]),
      state: { servers: [server("web-1", "token-1")], marker: "changed" },
    });
    __resetTokenVaultForTest();

    const restored = await createSecureRemoteServersStorage<PersistedState>().getItem("servers");
    expect(restored?.state.marker).toBe("changed");
    expect(restored?.state.servers).toEqual([
      { ...server("web-1", "token-2"), label: "Renamed" },
      server("legacy-1", "second-host"),
    ]);

    // A removal in one realm is not revived by another realm's later write.
    await main.setItem(
      "servers",
      stateValue([{ ...server("web-1", "token-2"), label: "Renamed" }]),
    );
    await sideChat.setItem("servers", {
      ...stateValue([server("web-1", "token-1")]),
      state: { servers: [server("web-1", "token-1")], marker: "again" },
    });
    __resetTokenVaultForTest();
    expect(
      (await createSecureRemoteServersStorage<PersistedState>().getItem("servers"))?.state.servers,
    ).toEqual([{ ...server("web-1", "token-2"), label: "Renamed" }]);
    expect(await getDesktopToken("legacy-1")).toBeNull();
  });

  it("merges Home thread filings written by different windows entry by entry", async () => {
    const main = createSecureRemoteServersStorage<PersistedState>();
    const sideChat = createSecureRemoteServersStorage<PersistedState>();
    await main.setItem("servers", {
      ...stateValue([server("web-1", "token-1")]),
      state: {
        servers: [server("web-1", "token-1")],
        marker: "kept",
        homeThreadWorkspaceIds: {},
      },
    });
    await main.getItem("servers");
    await sideChat.getItem("servers");

    await main.setItem("servers", {
      ...stateValue([server("web-1", "token-1")]),
      state: {
        servers: [server("web-1", "token-1")],
        marker: "kept",
        homeThreadWorkspaceIds: { "remote:d1:thread:t1": "client-work" },
      },
    });
    // The second window persists from its older view, which never saw t1.
    await sideChat.setItem("servers", {
      ...stateValue([server("web-1", "token-1")]),
      state: {
        servers: [server("web-1", "token-1")],
        marker: "kept",
        homeThreadWorkspaceIds: { "remote:d1:thread:t2": null },
      },
    });

    const restored = await createSecureRemoteServersStorage<PersistedState>().getItem("servers");
    expect(restored?.state.homeThreadWorkspaceIds).toEqual({
      "remote:d1:thread:t1": "client-work",
      "remote:d1:thread:t2": null,
    });
    expect(restored?.state.servers).toEqual([server("web-1", "token-1")]);
  });

  it("keeps both windows' changes when encryption pauses one save", async () => {
    const contended = Promise.withResolvers<void>();
    let tail = Promise.resolve();
    let queued = 0;
    vi.stubGlobal("navigator", {
      locks: {
        request: <T>(_name: string, run: () => Promise<T>): Promise<T> => {
          if (queued > 0) contended.resolve();
          queued += 1;
          const result = tail.then(run);
          tail = result.then(
            () => {
              queued -= 1;
            },
            () => {
              queued -= 1;
            },
          );
          return result;
        },
      },
    });
    const main = createSecureRemoteServersStorage<PersistedState>();
    const other = createSecureRemoteServersStorage<PersistedState>();
    await main.setItem("servers", stateValue([server("web-1", "token-1")]));
    await other.getItem("servers");
    const gate = Promise.withResolvers<void>();
    const encrypting = Promise.withResolvers<void>();
    const writeToken = tokenVault.setDesktopToken;
    vi.spyOn(tokenVault, "setDesktopToken").mockImplementation(async (key, token) => {
      if (token === "token-2") {
        encrypting.resolve();
        await gate.promise;
      }
      return writeToken(key, token);
    });
    const renamed = { ...server("web-1", "token-2"), label: "Renamed" };
    const first = main.setItem("servers", stateValue([renamed]));
    await encrypting.promise;
    const second = other.setItem(
      "servers",
      stateValue([server("web-1", "token-1"), server("legacy-1", "new-pairing")]),
    );
    try {
      await Promise.race([second, contended.promise]);
    } finally {
      gate.resolve();
    }
    await Promise.all([first, second]);
    __resetTokenVaultForTest();
    expect((await main.getItem("servers"))?.state.servers).toEqual([
      renamed,
      server("legacy-1", "new-pairing"),
    ]);
  });

  it("reconciles other realms' changes but leaves keys with pending local writes", async () => {
    const main = createSecureRemoteServersStorage<PersistedState>();
    const sideChat = createSecureRemoteServersStorage<PersistedState>();
    await main.setItem("servers", stateValue([server("web-1", "token-1")]));
    await sideChat.getItem("servers");
    await main.setItem(
      "servers",
      stateValue([{ ...server("web-1", "token-1"), label: "Renamed" }, server("legacy-1", "b")]),
    );

    const apply = vi.fn<(changes: RemoteServersDurableChanges) => void>();
    await sideChat.reconcile("servers", apply);
    expect(apply).toHaveBeenCalledExactlyOnceWith({
      added: [server("legacy-1", "b")],
      changed: [{ key: "web-1", fields: { label: "Renamed" } }],
      removed: [],
      fields: [],
    });
    // Reconciled state is this realm's view now; re-reading finds nothing new.
    apply.mockClear();
    await sideChat.reconcile("servers", apply);
    expect(apply).not.toHaveBeenCalled();
  });

  it("adds a last-connected time to a record saved before it existed", async () => {
    const main = createSecureRemoteServersStorage<PersistedState>();
    const sideChat = createSecureRemoteServersStorage<PersistedState>();
    await main.setItem("servers", stateValue([server("web-1", "token-1")]));
    const [saved] = (await sideChat.getItem("servers"))!.state.servers;
    expect(saved).toEqual(server("web-1", "token-1"));

    await main.setItem(
      "servers",
      stateValue([{ ...server("web-1", "token-1"), lastConnectedAt: 5 }]),
    );
    const apply = vi.fn<(changes: RemoteServersDurableChanges) => void>();
    await sideChat.reconcile("servers", apply);
    expect(apply).toHaveBeenCalledExactlyOnceWith({
      added: [],
      changed: [{ key: "web-1", fields: { lastConnectedAt: 5 } }],
      removed: [],
      fields: [],
    });
    __resetTokenVaultForTest();
    expect((await main.getItem("servers"))?.state.servers).toEqual([
      { ...server("web-1", "token-1"), lastConnectedAt: 5 },
    ]);
  });

  it("keeps a failed legacy migration alongside a successfully encrypted pairing", async () => {
    const writeToken = tokenVault.setDesktopToken;
    vi.spyOn(tokenVault, "setDesktopToken").mockImplementation((key, token) =>
      key === "legacy-1" ? Promise.resolve(false) : writeToken(key, token),
    );
    localStorage.setItem(
      "servers",
      JSON.stringify(
        stateValue([server("legacy-1", "retry-secret"), server("web-1", "saved-secret")]),
      ),
    );
    const storage = createSecureRemoteServersStorage<PersistedState>();
    const hydrated = await storage.getItem("servers");
    await storage.setItem("servers", hydrated!);
    expect(localStorage.getItem("servers")).toContain("retry-secret");
    expect(localStorage.getItem("servers")).not.toContain("saved-secret");

    vi.restoreAllMocks();
    __resetTokenVaultForTest();
    expect((await storage.getItem("servers"))?.state.servers.map((row) => row.accessToken)).toEqual(
      ["retry-secret", "saved-secret"],
    );
    expect(localStorage.getItem("servers")).not.toContain("retry-secret");
  });
});

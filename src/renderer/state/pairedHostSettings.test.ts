import { useExperimentalRuntime } from "./experimentalRuntime";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RemoteSettings, RemoteSettingsPatch } from "@/shared/remote";
import type { RemoteServerRecord, RemoteServerRuntime } from "./remoteServers/types";

const session = vi.hoisted(() => ({
  remote: true,
  bridgeKey: undefined as string | undefined,
  settingsGeneration: 41,
  clients: {} as Record<string, FakeClient>,
  mirror: vi.fn<(settings: RemoteSettings, keys: readonly string[], generation: number) => void>(),
}));

type FakeClient = {
  settings: ReturnType<typeof vi.fn<() => Promise<RemoteSettings>>>;
  updateSettings: ReturnType<typeof vi.fn<(patch: RemoteSettingsPatch) => Promise<RemoteSettings>>>;
};

const host = (key: string): RemoteServerRecord => ({
  desktopId: key,
  connectionId: key,
  label: key,
  endpoint: `https://${key}.test`,
  accessToken: "token",
  scopes: ["session:read", "session:operate"],
});

vi.mock("@/renderer/bridge", () => ({ isRemoteSession: () => session.remote }));
vi.mock("./sharedSettingsStore", () => ({ useSharedSettings: () => undefined }));
vi.mock("./remoteServers/browserBridge", () => ({
  selectBrowserBridgeClientServer: () => (session.bridgeKey ? host(session.bridgeKey) : undefined),
}));
vi.mock("@/renderer/browser/remoteSettingsSync", () => ({
  mirrorDesktopSettingsEdit: session.mirror,
  readDesktopSettingsGeneration: () => session.settingsGeneration,
}));
vi.mock("./remoteServersStore", async () => {
  const { create } = await import("zustand");
  return {
    useRemoteServersStore: create(() => ({
      servers: [] as RemoteServerRecord[],
      runtime: {} as Record<string, { status: string }>,
      withClient: (key: string, invoke: (client: FakeClient) => Promise<void>) =>
        invoke(session.clients[key]!),
    })),
  };
});

import {
  editPairedHostSettings,
  readPairedHostSettings,
  refreshPairedHostSettings,
  refreshPairedRuntimeAvailability,
} from "./pairedHostSettings";
import { currentRemoteServerGeneration } from "./remoteServers/eventSocketRegistry";
import { useRemoteServersStore } from "./remoteServersStore";

const online: RemoteServerRuntime = { status: "online", projects: [], threads: [] };
const remote = (overrides: object): RemoteSettings =>
  ({ titleGenProvider: "v0", ...overrides }) as unknown as RemoteSettings;

function clientFor(before: RemoteSettings, after: RemoteSettings): FakeClient {
  return {
    settings: vi.fn<() => Promise<RemoteSettings>>().mockResolvedValue(before),
    updateSettings: vi
      .fn<(patch: RemoteSettingsPatch) => Promise<RemoteSettings>>()
      .mockResolvedValue(after),
  };
}

describe("editPairedHostSettings on the bridge host", () => {
  beforeEach(() => {
    session.remote = true;
    session.bridgeKey = "bridge";
    session.clients = {};
    session.mirror.mockClear();
    useRemoteServersStore.setState({
      servers: [host("bridge"), host("other")],
      runtime: { bridge: online, other: online },
    });
  });

  it.each([false, true])(
    "tracks only online paired runtimes without copying their settings (remote %s)",
    async (remoteSession) => {
      session.remote = remoteSession;
      const nightly = remote({
        bloodHelpersBackend: "blood",
        experimentalRuntime: { activeBackend: "blood", available: true },
      });
      session.clients.other = clientFor(nightly, nightly);
      await editPairedHostSettings("other", () => undefined);
      expect(useExperimentalRuntime.getState().pairedAvailable).toBe(true);
      expect(useExperimentalRuntime.getState().local).toBeUndefined();
      expect(session.mirror).not.toHaveBeenCalled();
      useRemoteServersStore.setState({ runtime: { bridge: online } });
      refreshPairedRuntimeAvailability();
      expect(useExperimentalRuntime.getState().pairedAvailable).toBe(false);
      useRemoteServersStore.setState({ runtime: { bridge: online, other: online } });
      session.clients.other = clientFor(remote({}), remote({}));
      await editPairedHostSettings("other", () => undefined);
      expect(useExperimentalRuntime.getState().pairedAvailable).toBe(false);
    },
  );

  it("mirrors an edit of the bridge host into the bridge's settings sync", async () => {
    const after = remote({ searchUseIgnoreFiles: false });
    session.clients.bridge = clientFor(remote({ searchUseIgnoreFiles: true }), after);

    await editPairedHostSettings("bridge", () => ({ searchUseIgnoreFiles: false }));

    expect(session.clients.bridge.updateSettings).toHaveBeenCalledExactlyOnceWith({
      searchUseIgnoreFiles: false,
    });
    expect(session.mirror).toHaveBeenCalledExactlyOnceWith(
      after,
      ["searchUseIgnoreFiles"],
      session.settingsGeneration,
    );
  });

  it("leaves the bridge's settings alone when another paired host is edited", async () => {
    session.clients.other = clientFor(remote({}), remote({ searchExclude: { "**/dist": true } }));

    await editPairedHostSettings("other", () => ({ searchExclude: { "**/dist": true } }));

    expect(session.clients.other.updateSettings).toHaveBeenCalledTimes(1);
    expect(session.mirror).not.toHaveBeenCalled();
  });

  it("does not mirror on the desktop app, whose bridge is the local machine", async () => {
    session.remote = false;
    session.clients.bridge = clientFor(remote({}), remote({ searchExclude: { "**/dist": true } }));

    await editPairedHostSettings("bridge", () => ({ searchExclude: { "**/dist": true } }));

    expect(session.clients.bridge.updateSettings).toHaveBeenCalledTimes(1);
    expect(session.mirror).not.toHaveBeenCalled();
  });

  it("does not mirror an edit that changes nothing", async () => {
    session.clients.bridge = clientFor(remote({ searchExclude: { "**/dist": true } }), remote({}));

    await editPairedHostSettings("bridge", () => undefined);

    expect(session.clients.bridge.updateSettings).not.toHaveBeenCalled();
    expect(session.mirror).not.toHaveBeenCalled();
  });
});

describe("editPairedHostSettings optimistic view", () => {
  const key = "optimistic";
  const doc = (overrides: object) => remote({ searchUseIgnoreFiles: true, ...overrides });

  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  async function hydrate(settings: RemoteSettings) {
    session.clients[key]!.settings.mockResolvedValue(settings);
    refreshPairedHostSettings(key, currentRemoteServerGeneration(key));
    await vi.waitFor(() => expect(readPairedHostSettings(key)).toEqual(settings));
  }

  beforeEach(async () => {
    session.remote = false;
    session.bridgeKey = undefined;
    session.mirror.mockClear();
    session.clients = {
      [key]: clientFor(doc({ searchExclude: {} }), doc({ searchExclude: {} })),
    };
    useRemoteServersStore.setState({ servers: [host(key)], runtime: { [key]: online } });
    // Each case starts from a host document with nothing pending.
    await hydrate(doc({ searchExclude: {} }));
  });

  it("shows the edit before the host answers", async () => {
    const write = deferred<RemoteSettings>();
    session.clients[key]!.updateSettings.mockReturnValue(write.promise);

    const edit = editPairedHostSettings(key, () => ({ searchUseIgnoreFiles: false }));

    expect(readPairedHostSettings(key)?.searchUseIgnoreFiles).toBe(false);
    expect(session.clients[key]!.updateSettings).not.toHaveBeenCalled();

    await vi.waitFor(() => expect(session.clients[key]!.updateSettings).toHaveBeenCalled());
    expect(readPairedHostSettings(key)?.searchUseIgnoreFiles).toBe(false);

    write.resolve(doc({ searchUseIgnoreFiles: false, searchExclude: {} }));
    await edit;
    expect(readPairedHostSettings(key)).toEqual(
      doc({ searchUseIgnoreFiles: false, searchExclude: {} }),
    );
  });

  it("rolls the edit back and rejects when the host refuses it", async () => {
    const write = deferred<RemoteSettings>();
    session.clients[key]!.updateSettings.mockReturnValue(write.promise);

    const edit = editPairedHostSettings(key, () => ({ searchUseIgnoreFiles: false }));
    const outcome = edit.catch((error: unknown) => error);
    expect(readPairedHostSettings(key)?.searchUseIgnoreFiles).toBe(false);

    await vi.waitFor(() => expect(session.clients[key]!.updateSettings).toHaveBeenCalled());
    write.reject(new Error("refused"));
    expect(await outcome).toEqual(new Error("refused"));

    expect(readPairedHostSettings(key)?.searchUseIgnoreFiles).toBe(true);
  });

  it("composes rapid edits and keeps them through a stale push of the host document", async () => {
    const first = deferred<RemoteSettings>();
    const second = deferred<RemoteSettings>();
    session.clients[key]!.updateSettings.mockReturnValueOnce(first.promise).mockReturnValueOnce(
      second.promise,
    );

    const a = editPairedHostSettings(key, () => ({ searchUseIgnoreFiles: false }));
    const b = editPairedHostSettings(key, (current) => ({
      searchExclude: { ...current.searchExclude, "**/dist": true },
    }));

    expect(readPairedHostSettings(key)).toEqual(
      doc({ searchUseIgnoreFiles: false, searchExclude: { "**/dist": true } }),
    );

    // A read of the host's older document lands while both edits are pending.
    session.clients[key]!.settings.mockResolvedValue(doc({ searchExclude: {} }));
    refreshPairedHostSettings(key, currentRemoteServerGeneration(key));
    await vi.waitFor(() => expect(session.clients[key]!.updateSettings).toHaveBeenCalledTimes(1));
    expect(readPairedHostSettings(key)).toEqual(
      doc({ searchUseIgnoreFiles: false, searchExclude: { "**/dist": true } }),
    );

    // The first write lands; the second is still shown on top of it.
    first.resolve(doc({ searchUseIgnoreFiles: false, searchExclude: {} }));
    await a;
    expect(readPairedHostSettings(key)).toEqual(
      doc({ searchUseIgnoreFiles: false, searchExclude: { "**/dist": true } }),
    );

    await vi.waitFor(() => expect(session.clients[key]!.updateSettings).toHaveBeenCalledTimes(2));
    second.resolve(doc({ searchUseIgnoreFiles: false, searchExclude: { "**/dist": true } }));
    await b;
    expect(readPairedHostSettings(key)).toEqual(
      doc({ searchUseIgnoreFiles: false, searchExclude: { "**/dist": true } }),
    );
  });

  it("drops only the failed edit and keeps one queued behind it", async () => {
    session.clients[key]!.updateSettings.mockRejectedValueOnce(
      new Error("refused"),
    ).mockResolvedValueOnce(doc({ searchExclude: { "**/dist": true } }));

    const a = editPairedHostSettings(key, () => ({ searchUseIgnoreFiles: false }));
    const outcome = a.catch((error: unknown) => error);
    const b = editPairedHostSettings(key, () => ({ searchExclude: { "**/dist": true } }));

    expect(await outcome).toEqual(new Error("refused"));
    await b;
    expect(readPairedHostSettings(key)).toEqual(doc({ searchExclude: { "**/dist": true } }));
  });
});

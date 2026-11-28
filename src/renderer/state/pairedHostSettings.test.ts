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

import { editPairedHostSettings } from "./pairedHostSettings";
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

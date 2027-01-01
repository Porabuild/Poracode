import type { RemoteJsonRequestInit, RemoteJsonRefreshState } from "@/shared/remote/clientTypes";
import { RemoteDesktopClient } from "@/shared/remote/client";
import { hasAnyClientBridge, readClientRuntime } from "@/renderer/clientRuntime";
import { mainProcessFetch } from "./mainProcessFetch";
import { electronCertFingerprintProbe } from "./certFingerprintProbe";
import type { RemoteClientFactory, RemoteSocketFactory, RemoteSocketLike } from "./types";

// Standalone hosts launched with an explicit CLI mode advertise "cli".
// Normalize just that alias before the shared client validates the descriptor.
// Pairing, reattachment and capability probes all use this factory.
class RendererRemoteClient extends RemoteDesktopClient {
  protected override async requestJson(
    path: string,
    init?: RemoteJsonRequestInit,
    refreshState?: RemoteJsonRefreshState,
  ): Promise<unknown> {
    const raw = await super.requestJson(path, init, refreshState);
    if (
      (path === "/.well-known/poracode/environment" ||
        path === "/.well-known/lightcode/environment") &&
      raw &&
      typeof raw === "object" &&
      "hostMode" in raw &&
      raw.hostMode === "cli"
    ) {
      return { ...raw, hostMode: "helper" };
    }
    return raw;
  }
}

/** A surface can constrain all clients before store hydration, including cached callers. */
let policy:
  | {
      client: RemoteClientFactory;
      socket: RemoteSocketFactory;
      isAuthorized?: (endpoint: string, accessToken: string) => boolean;
    }
  | undefined;
export function installRemoteTransportFactories(value: NonNullable<typeof policy>): () => void {
  const previous = policy;
  policy = value;
  return () => {
    if (policy === value) policy = previous;
  };
}
export const defaultClientFactory: RemoteClientFactory = (endpoint, accessToken) =>
  policy
    ? policy.client(endpoint, accessToken)
    : new RendererRemoteClient(endpoint, accessToken, mainProcessFetch, {
        certFingerprintProbe: electronCertFingerprintProbe,
        transportEnforcesCertPin: !(hasAnyClientBridge() && readClientRuntime().host === "browser"),
      });
export const defaultSocketFactory: RemoteSocketFactory = (url) =>
  policy ? policy.socket(url) : (new WebSocket(url) as unknown as RemoteSocketLike);

/** Optional surface authority also constrains browser selection; online is reachability only. */
export function isRemoteConnectionAuthorized(endpoint: string, accessToken: string): boolean {
  return policy?.isAuthorized?.(endpoint, accessToken) ?? true;
}

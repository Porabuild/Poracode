import { closeAllRemoteServerEventSockets } from "@/renderer/state/remoteServers/sessionReconnect";
import { bumpRemoteServerGeneration } from "@/renderer/state/remoteServers/eventSocketRegistry";
import { syncDesktopBrowserBridgeClient } from "@/renderer/state/remoteServers/browserBridge";
import { managedLoopbackBootstrapSchema } from "@/shared/managedLoopback";
import { chromeSidebarClientIssueSchema } from "@/shared/chromeSidebarProtocol";
import {
  useRemoteServersStore,
  selectBrowserBridgeServer,
} from "@/renderer/state/remoteServersStore";

import { sidebarTransportPolicy } from "./installTransportPolicy";
import { sidebarWorkerMessage } from "./transportPolicy";
import { installRemoteServerLifecycle } from "@/renderer/state/remoteServers/lifecycle";
import { RemoteClientError } from "@/shared/remote/client";

const takeOverRequests = new Set<() => void>();
const RETRY_MS = 4000;
/**
 * The sidebar client ships inside the extension, so a different remote
 * protocol lasts until the app or the extension updates. Each attempt spends a
 * pairing credential, so retry that rarely; a resume still retries at once.
 */
const VERSION_MISMATCH_RETRY_MS = 60_000;

/** Status for an app whose remote protocol differs from this sidebar build's. */
export const SIDEBAR_VERSION_MISMATCH = "versionMismatch";

function isVersionMismatch(error: unknown): boolean {
  return error instanceof RemoteClientError && error.code === "protocol_version_mismatch";
}

/**
 * Takes the app's connection back from another browser's extension. Only this
 * user action does: automatic retries leave the other browser connected.
 */
export function takeOverSidebarConnection(): void {
  for (const request of takeOverRequests) request();
}

/** Discovery stays in the worker; credentials are never logged or put in page URLs. */
export function installSidebarAutoConnect(onStatus: (error: unknown | null) => void): () => void {
  const stopRetirement = sidebarTransportPolicy.onRetire(() => {
    closeAllRemoteServerEventSockets();
    const state = useRemoteServersStore.getState();
    for (const key of Object.keys(state.runtime)) bumpRemoteServerGeneration(key);
    useRemoteServersStore.setState({
      runtime: Object.fromEntries(
        Object.entries(state.runtime).map(([key, value]) => [
          key,
          { ...value, status: "offline" as const },
        ]),
      ),
    });
    syncDesktopBrowserBridgeClient(useRemoteServersStore.getState());
  });
  let disposed = false;
  let running = false;
  let takeOver = false;
  let pausedUntil = 0;
  const attempt = async () => {
    if (disposed || running) return;
    running = true;
    try {
      if (await sidebarTransportPolicy.isCurrent()) {
        if (selectBrowserBridgeServer(useRemoteServersStore.getState())) {
          onStatus(null);
          return;
        }
      }
      sidebarTransportPolicy.retire();
      const response = await sidebarWorkerMessage(
        "getChatBootstrap",
        takeOver ? { takeOver: true } : {},
      );
      takeOver = false;
      if (disposed) return;
      const issue = chromeSidebarClientIssueSchema.safeParse(response);
      if (issue.success) {
        onStatus(issue.data.issue);
        return;
      }
      const parsed = managedLoopbackBootstrapSchema.safeParse(response);
      if (!parsed.success) {
        onStatus(null);
        return;
      }
      await sidebarTransportPolicy.authorize(parsed.data);
      if (disposed) {
        sidebarTransportPolicy.retire();
        return;
      }
      await useRemoteServersStore
        .getState()
        .pairServer({ endpoint: parsed.data.endpoint, token: parsed.data.pairingUrl });
      pausedUntil = 0;
      if (!disposed) onStatus(null);
    } catch (error) {
      sidebarTransportPolicy.retire();
      const mismatch = isVersionMismatch(error);
      pausedUntil = mismatch ? Date.now() + VERSION_MISMATCH_RETRY_MS : 0;
      if (!disposed) onStatus(mismatch ? SIDEBAR_VERSION_MISMATCH : error);
    } finally {
      running = false;
    }
  };
  const requestTakeOver = () => {
    takeOver = true;
    void attempt();
  };
  takeOverRequests.add(requestTakeOver);
  void attempt();
  const stopLifecycle = installRemoteServerLifecycle(attempt);
  const interval = setInterval(() => {
    if (Date.now() >= pausedUntil) void attempt();
  }, RETRY_MS);
  return () => {
    disposed = true;
    takeOverRequests.delete(requestTakeOver);
    clearInterval(interval);
    stopLifecycle();
    sidebarTransportPolicy.retire();
    stopRetirement();
  };
}

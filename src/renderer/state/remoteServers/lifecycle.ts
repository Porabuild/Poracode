interface LifecycleEventTarget {
  addEventListener(type: string, listener: (event: Event) => void): void;
  removeEventListener(type: string, listener: (event: Event) => void): void;
}

interface LifecycleDocument extends LifecycleEventTarget {
  readonly visibilityState: DocumentVisibilityState;
}

export interface RemoteServerLifecycleEnvironment {
  readonly window: LifecycleEventTarget;
  readonly document: LifecycleDocument;
}

export type RemoteServerResumeReason = "visible" | "online" | "bfcache";

/**
 * Stronger resume evidence outranks weaker evidence when an event burst is
 * coalesced into one pass: a bfcache restore supersedes any other signal, and
 * a network change supersedes a plain visibility return.
 */
const RESUME_REASON_SEVERITY: Record<RemoteServerResumeReason, number> = {
  visible: 0,
  online: 1,
  bfcache: 2,
};

export interface RemoteServerResumeSignal {
  readonly reason: RemoteServerResumeReason;
  /** True only for bfcache restores where live sockets are presumed frozen. */
  readonly forceTransportReconnect: boolean;
}

/**
 * Reconnect persisted remote servers as soon as a suspended browser becomes
 * usable again. Event bursts are coalesced so pageshow + online + visible do
 * not start three concurrent passes; the strongest signal in a burst wins.
 * A plain visibility return probes live sockets, a network change probes them
 * and re-establishes non-live hosts on the new network, and only a bfcache
 * restore (where live sockets are presumed frozen) replaces every transport.
 */
export function installRemoteServerLifecycle(
  reconnect: (signal: RemoteServerResumeSignal) => void | Promise<void>,
  environment: RemoteServerLifecycleEnvironment = { window, document },
): () => void {
  let disposed = false;
  let scheduled = false;
  let pendingReason: RemoteServerResumeReason | null = null;

  const requestReconnect = (reason: RemoteServerResumeReason): void => {
    if (
      pendingReason === null ||
      RESUME_REASON_SEVERITY[reason] > RESUME_REASON_SEVERITY[pendingReason]
    ) {
      pendingReason = reason;
    }
    if (disposed || environment.document.visibilityState === "hidden" || scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      const pending = pendingReason;
      pendingReason = null;
      if (disposed || environment.document.visibilityState === "hidden" || pending === null) return;
      void Promise.resolve(
        reconnect({ reason: pending, forceTransportReconnect: pending === "bfcache" }),
      ).catch(() => undefined);
    });
  };
  const handlePageShow = (event: Event): void => {
    // A fresh load is the initial mount, which already connects; only a page
    // restored from the back/forward cache holds stale transports.
    if ((event as PageTransitionEvent).persisted === true) requestReconnect("bfcache");
  };
  const handleOnline = (): void => requestReconnect("online");
  const handleVisibility = (): void => {
    if (environment.document.visibilityState !== "visible") return;
    requestReconnect("visible");
  };

  environment.window.addEventListener("pageshow", handlePageShow);
  environment.window.addEventListener("online", handleOnline);
  environment.document.addEventListener("visibilitychange", handleVisibility);

  return () => {
    disposed = true;
    environment.window.removeEventListener("pageshow", handlePageShow);
    environment.window.removeEventListener("online", handleOnline);
    environment.document.removeEventListener("visibilitychange", handleVisibility);
  };
}

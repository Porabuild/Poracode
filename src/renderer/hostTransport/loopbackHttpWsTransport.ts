import type { HostServiceCapabilities } from "@/shared/hostControlProtocol";
import {
  setAgentVisionSocketSender,
  handleAgentVisionServerMessage,
} from "@/renderer/browser/agentVisionStream";
import { parseIpcProcedureArgs, type IpcProcedureName } from "@/shared/ipc";
import { msg } from "@/shared/messages";
import { msg as linguiMsg } from "@lingui/core/macro";
import { TERMINAL_CURSOR_SYNC_V2_VERSION } from "@/shared/remote/protocol";
import {
  REMOTE_OPERATOR_SCOPES,
  remoteThreadsChangedEventSchema,
  type RemoteWebSocketClientMessage,
  type RemoteWebSocketServerMessage,
} from "@/shared/remote";
import { RemoteClientError, RemoteDesktopClient } from "@/shared/remote/client";
import type { ManagedLoopbackBootstrap } from "@/shared/managedLoopback";
import {
  DesktopLoopbackIntake,
  isLoopbackEndpoint,
  parsePairingCredential,
  type DesktopLoopbackSocket,
} from "@/renderer/state/remoteServers/desktopLoopbackIntake";
import {
  clearManagedLoopbackOwnerRow,
  clearManagedParentAuthority,
  failManagedParentAuthority,
  markManagedParentRetrying,
  publishManagedParentAuthority,
  setManagedLoopbackOwnerRow,
} from "@/renderer/state/remoteServers/managedLoopbackOwner";
import { i18n } from "@/renderer/i18n/i18n";
import {
  resetLiveStreamCapacityStore,
  useLiveStreamCapacityStore,
} from "@/renderer/state/liveStreamCapacityStore";
import { MANAGED_LOOPBACK_DESKTOP_ID, managedLoopbackNoticeAuthority } from "./managedIdentity";
import {
  environmentAdvertisesRuntimeHistoryNotices,
  forgetRuntimeHistoryNoticesCapability,
  noteRuntimeHistoryNoticesCapability,
} from "@/renderer/state/remote/historyNoticeCapability";
import {
  clearManagedLoopbackBoundedCatalogChangesAdoption,
  environmentAdvertisesBoundedCatalogChanges,
  managedLoopbackBoundedCatalogChangesAdopted,
  noteManagedLoopbackBoundedCatalogChangesVerdict,
  __resetBoundedCatalogChangesCapabilityForTest,
} from "@/renderer/state/remote/boundedCatalogChangesCapability";
import { environmentAdvertisesBulkThreadRemoval } from "@/renderer/state/remote/bulkThreadRemovalCapability";
import { hostSupportsCrossHostThreadReads } from "@/shared/remote/protocol/core";
import { isBoundedCatalogControllerConfigured } from "@/renderer/state/remoteServers/catalog/boundedCatalogController";
import {
  isPassthroughRemoteProcedure,
  isRemoteRoutableProcedure,
} from "@/renderer/remoteProcedureRoutes";
import {
  readManagedLoopbackProcedureHost,
  readRegisteredRemoteProcedureHost,
  registerManagedLoopbackProcedureHost,
  routeRemoteProcedure,
  stampRemoteOwnerOntoPayload,
  type ManagedLoopbackProcedureHostRegistration,
  type RemoteProcedureHost,
} from "@/renderer/remoteProcedureRouter";
import type { PreloadIpcTransport } from "./preloadIpcTransport";
import { LoopbackIntakeStartup } from "./loopbackIntakeStartup";
import {
  HOST_TRANSPORT_VERSION,
  type HostEventListener,
  type HostIdentity,
  type HostTransport,
} from "./types";

/**
 * Snapshot of the installed Electron runtime the loopback intake needs.
 * Bound from `clientRuntime` so this module never reads the global runtime.
 */
export type ManagedLoopbackRuntimeSnapshot = {
  host: "electron" | "browser";
  transport: string;
  procedures: {
    getManagedLoopbackBootstrap: () => Promise<unknown>;
  };
};

let getRuntime: (() => ManagedLoopbackRuntimeSnapshot | null) | null = null;

export function bindManagedLoopbackRuntime(
  getter: () => ManagedLoopbackRuntimeSnapshot | null,
): void {
  getRuntime = getter;
}

/**
 * The renderer terminal feed, loaded lazily at intake start instead of at
 * module scope: that module reads the bridge, which evaluates the client
 * runtime, which imports this barrel — a module-scope import here would close
 * a module-evaluation cycle and leave the barrel's bindings uninitialized
 * (V6 B.1). The intake's dispatch callbacks stay synchronous because the
 * module is fully loaded before the intake is constructed.
 */
type RemoteTerminalFeedModule = typeof import("@/renderer/state/remoteTerminalFeed");
let terminalFeed: RemoteTerminalFeedModule | null = null;

async function loadTerminalFeed(): Promise<RemoteTerminalFeedModule> {
  terminalFeed ??= await import("@/renderer/state/remoteTerminalFeed");
  return terminalFeed;
}

const managedLoopbackStartupListeners = new Set<() => void>();

function notifyManagedLoopbackStartupChanged(): void {
  for (const listener of [...managedLoopbackStartupListeners]) listener();
}

/**
 * The managed window's event transports (V5 plan 2.5 / V6 B.6): the loopback
 * intake is the live data plane. Held so
 * {@link startDesktopLoopbackEventIntake} can wire them after install.
 */
const managedLoopback: {
  transport: PreloadIpcTransport | null;
  intake: DesktopLoopbackIntake | null;
  discoveryTimer: ReturnType<typeof setTimeout> | null;
  discoveryRetryAttempt: number;
  /** Replaces the current leg through a fresh bootstrap. */
  recoverIntake: (() => void) | null;
  /** The host reported a restart while the leg still looked alive. */
  hostReset: boolean;
} = {
  transport: null,
  intake: null,
  discoveryTimer: null,
  discoveryRetryAttempt: 0,
  recoverIntake: null,
  hostReset: false,
};
const intakeStartup = new LoopbackIntakeStartup(notifyManagedLoopbackStartupChanged);

/** Test seams for the wiring-created intake (real-server loopback tests drive
 * the socket with the `ws` package instead of the DOM WebSocket). */
const managedLoopbackTestSeams: {
  socketFactory?: (url: string) => DesktopLoopbackSocket;
  retryDelayMs?: number;
  discoveryRetryMs?: number;
  descriptorRetryMs?: number;
  preflightTimeoutMs?: number;
} = {};

/** Test seam: inject the intake's socket factory / retry cadence. */
export function __setDesktopLoopbackIntakeTestSeamsForTest(seams: {
  readonly socketFactory?: (url: string) => DesktopLoopbackSocket;
  readonly retryDelayMs?: number;
  readonly discoveryRetryMs?: number | null;
  readonly descriptorRetryMs?: number;
  readonly preflightTimeoutMs?: number;
}): void {
  if (seams.socketFactory !== undefined)
    managedLoopbackTestSeams.socketFactory = seams.socketFactory;
  if (seams.retryDelayMs !== undefined) managedLoopbackTestSeams.retryDelayMs = seams.retryDelayMs;
  if (seams.discoveryRetryMs === null) {
    delete managedLoopbackTestSeams.discoveryRetryMs;
  } else if (seams.discoveryRetryMs !== undefined) {
    managedLoopbackTestSeams.discoveryRetryMs = seams.discoveryRetryMs;
  }
  if (seams.descriptorRetryMs !== undefined) {
    managedLoopbackTestSeams.descriptorRetryMs = seams.descriptorRetryMs;
  }
  if (seams.preflightTimeoutMs !== undefined) {
    managedLoopbackTestSeams.preflightTimeoutMs = seams.preflightTimeoutMs;
  }
}

/** Test seam: whether the managed loopback intake is currently serving. */
export function isDesktopLoopbackIntakeActive(): boolean {
  return managedLoopback.intake?.isActive() ?? false;
}

/** Test seam: install the wiring's current intake, which the managed client's
 * `onUnauthorized` escalation fence reads. Tests pass the same stub they
 * built their client with; `resetDesktopLoopbackIntakeForTest` clears it. */
export function __setManagedLoopbackIntakeForTest(
  intake: Pick<DesktopLoopbackIntake, "isActive"> | null,
): void {
  managedLoopback.intake = intake as DesktopLoopbackIntake | null;
}

/** Exponential discovery backoff when the loopback server is still starting
 * or its bootstrap credential was momentarily unavailable: retries quickly at
 * first (500 ms -> 1 s -> 2 s -> …) and caps at 30 s. */
const LOOPBACK_DISCOVERY_RETRY_BASE_MS = 500;
const LOOPBACK_DISCOVERY_RETRY_MAX_MS = 30_000;
export const MANAGED_LOOPBACK_STARTUP_WAIT_MS = 8_000;

/**
 * The managed loopback routing host (V5 plan 2.5 completion). Mirrors attach
 * mode's owner row for the DESKTOP'S OWN entities: while the loopback leg is
 * active, local threads/projects/locations resolve to the loopback identity
 * (id-preserving — managed rows are not projected), and requests execute
 * through a lean loopback `RemoteDesktopClient`. Persisted paired owners keep
 * resolving through the registered host first, so desktop-as-client routing
 * is unchanged.
 */
export function createManagedLoopbackProcedureHost(
  client: RemoteDesktopClient,
  persisted: RemoteProcedureHost | null | undefined,
): RemoteProcedureHost {
  return {
    resolveThreadOwner: (threadId) => {
      const persistedOwner = persisted?.resolveThreadOwner(threadId);
      if (persistedOwner) return persistedOwner;
      return { desktopId: MANAGED_LOOPBACK_DESKTOP_ID, remoteId: threadId };
    },
    resolveProjectOwner: (projectId) => {
      const persistedOwner = persisted?.resolveProjectOwner(projectId);
      if (persistedOwner) return persistedOwner;
      return { desktopId: MANAGED_LOOPBACK_DESKTOP_ID, remoteId: projectId };
    },
    resolveDesktopOwner: () => ({ desktopId: MANAGED_LOOPBACK_DESKTOP_ID }),
    withClient: (desktopId, invoke) => {
      if (desktopId !== MANAGED_LOOPBACK_DESKTOP_ID) {
        if (!persisted) throw new Error(msg("remote.server.unreachable"));
        return persisted.withClient(desktopId, invoke);
      }
      // Lean path: no runtime-row bookkeeping and no failure wrapping — raw
      // transport failures reach the caller (V6 B.6: no IPC retry).
      return invoke(client);
    },
  };
}

/**
 * The ONE managed loopback client. It backs both procedure routing and the
 * managed parent authority, so environment management rides the same live
 * credential lifecycle as every managed `call-*`. Rotation is fenced by
 * activation identity: a delayed rotation from a retired intake never
 * reinstall the owner row.
 */
export function createManagedLoopbackClient(
  endpoint: string,
  accessToken: string,
  intake: Pick<
    DesktopLoopbackIntake,
    "getAccessToken" | "getRefreshToken" | "applyTokens" | "isActive" | "noteBearerRefused"
  >,
): RemoteDesktopClient {
  return new RemoteDesktopClient(endpoint, accessToken, undefined, {
    tokenLifecycle: {
      // Each activation builds a client, and a retired one can still send. They
      // all read the intake's current bearer: otherwise a stale client's 401
      // spends the refresh token again, which deletes the bearer its sibling
      // holds, and the two rotate in turns until the host's token rate limit
      // refuses the refresh and requests fail with "Invalid access token".
      accessToken: () => intake.getAccessToken() ?? undefined,
      refreshToken: () => intake.getRefreshToken() ?? undefined,
      onTokensRefreshed: (tokens) => {
        intake.applyTokens({
          accessToken: tokens.accessToken,
          ...(tokens.refreshToken !== undefined ? { refreshToken: tokens.refreshToken } : {}),
          ...(tokens.accessTokenExpiresAt !== undefined
            ? { accessTokenExpiresAt: tokens.accessTokenExpiresAt }
            : {}),
        });
        if (managedLoopback.intake !== intake || !intake.isActive()) return;
        setManagedLoopbackOwnerRow({
          endpoint,
          accessToken: tokens.accessToken,
          scopes: [...REMOTE_OPERATOR_SCOPES],
        });
      },
      // A request 401 the refresh path could not repair means the leg's
      // session is dead server-side while the socket can still look healthy
      // (the host only reaps it at the session's deadline). Escalate to the
      // intake: its rate-limited re-proof renews, re-pairs, or re-bootstraps
      // instead of every UI surface showing "Invalid access token".
      onUnauthorized: () => {
        if (managedLoopback.intake !== intake || !intake.isActive()) return;
        intake.noteBearerRefused();
      },
    },
  });
}

/**
 * Renews a managed loopback session through the shared, coalesced client
 * refresh, which reports the rotation back through the intake's `applyTokens`.
 * Resolves false when the host refused the grant (401/403); rejects on
 * transport-class failures, including 429.
 */
export async function renewManagedLoopbackSession(
  endpoint: string,
  intake: Pick<
    DesktopLoopbackIntake,
    "getAccessToken" | "getRefreshToken" | "applyTokens" | "isActive" | "noteBearerRefused"
  >,
): Promise<boolean> {
  try {
    const renewed = await createManagedLoopbackClient(
      endpoint,
      intake.getAccessToken() ?? "",
      intake,
    ).refreshTokens();
    return renewed !== null;
  } catch (error) {
    if (error instanceof RemoteClientError && (error.status === 401 || error.status === 403)) {
      return false;
    }
    throw error;
  }
}

/**
 * Monotonic activation fence: incremented on every deactivation/dispose. A
 * descriptor response (or its retry) is applied only while the activation that
 * started it is still the live intake — a delayed response from a retired
 * intake, including a restart on the SAME port, is discarded.
 */
let managedParentActivationSeq = 0;

interface ManagedParentActivation {
  readonly intake: DesktopLoopbackIntake;
  readonly client: RemoteDesktopClient;
  readonly endpoint: string;
  readonly seq: number;
  /** Single-flight: one descriptor resolution run per live activation. */
  descriptorRun: Promise<void> | null;
}

let managedParentActivation: ManagedParentActivation | null = null;

function isCurrentManagedParentActivation(activation: ManagedParentActivation): boolean {
  return (
    managedParentActivation === activation &&
    managedParentActivationSeq === activation.seq &&
    managedLoopback.intake === activation.intake &&
    activation.intake.isActive()
  );
}

/**
 * Read-only activation accessor (B4 S1 seam): the endpoint and the ONE
 * managed loopback client of the live activation, fenced by the same
 * activation sequence as the managed parent descriptor. The client instance
 * is stable across token rotation (rotation updates it in place), and no
 * second client/credential is ever created. Consumers get `null` while the
 * leg is down; a delayed callback from a retired activation can never observe
 * the successor's identity.
 */
export interface ManagedLoopbackActivationSnapshot {
  readonly seq: number;
  readonly endpoint: string;
  readonly client: RemoteDesktopClient;
  /**
   * Opaque per-activation notice authority (C1 identity custody), minted by
   * this module from the process-managed identity. Consumers carry it
   * opaquely — as a history-notice ownership stamp and capability key — and
   * never re-derive it from the identity, which stays inside `hostTransport/`.
   */
  readonly authority: string;
}

let managedLoopbackActivation: ManagedLoopbackActivationSnapshot | null = null;
const managedLoopbackActivationListeners = new Set<
  (activation: ManagedLoopbackActivationSnapshot | null) => void
>();

export function readManagedLoopbackActivation(): ManagedLoopbackActivationSnapshot | null {
  return managedLoopbackActivation;
}

export function subscribeManagedLoopbackActivation(
  listener: (activation: ManagedLoopbackActivationSnapshot | null) => void,
): () => void {
  managedLoopbackActivationListeners.add(listener);
  return () => {
    managedLoopbackActivationListeners.delete(listener);
  };
}

function publishManagedLoopbackActivation(
  activation: ManagedLoopbackActivationSnapshot | null,
): void {
  managedLoopbackActivation = activation;
  for (const listener of [...managedLoopbackActivationListeners]) listener(activation);
}

/**
 * True only once the co-located loopback leg has lost its connection or failed
 * bootstrap/recovery (distinct from initial startup while still connecting).
 */
let managedLoopbackOffline = false;
const managedLoopbackOfflineListeners = new Set<(offline: boolean) => void>();

export function isManagedLoopbackOffline(): boolean {
  return managedLoopbackOffline;
}

export function subscribeManagedLoopbackOffline(listener: (offline: boolean) => void): () => void {
  managedLoopbackOfflineListeners.add(listener);
  return () => {
    managedLoopbackOfflineListeners.delete(listener);
  };
}

function setManagedLoopbackOffline(offline: boolean): void {
  if (managedLoopbackOffline === offline) return;
  managedLoopbackOffline = offline;
  for (const listener of [...managedLoopbackOfflineListeners]) listener(offline);
}

/** True while the co-located loopback leg is actively in its initial startup
 * handshake (bootstrap, pairing, or discovery retry) and has neither activated
 * nor entered offline failure. */
export function isManagedLoopbackStarting(): boolean {
  return (
    managedLoopbackActivation === null &&
    !managedLoopbackOffline &&
    (intakeStartup.isPending() ||
      managedLoopback.intake !== null ||
      managedLoopback.discoveryTimer !== null)
  );
}

/**
 * Waits up to `timeoutMs` for an in-flight initial loopback startup to
 * produce its activation snapshot. Returns immediately with the live activation
 * when already connected, or immediately with `null` when loopback is offline
 * or no startup attempt is in flight.
 */
export function waitForManagedLoopbackActivation(
  timeoutMs = MANAGED_LOOPBACK_STARTUP_WAIT_MS,
): Promise<ManagedLoopbackActivationSnapshot | null> {
  if (managedLoopbackActivation) return Promise.resolve(managedLoopbackActivation);
  if (!isManagedLoopbackStarting()) return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let unsubscribeActivation: (() => void) | null = null;
    let unsubscribeOffline: (() => void) | null = null;
    const onStartupChange = () => evaluate();
    const finish = (result: ManagedLoopbackActivationSnapshot | null) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      unsubscribeActivation?.();
      unsubscribeOffline?.();
      managedLoopbackStartupListeners.delete(onStartupChange);
      resolve(result);
    };
    const evaluate = () => {
      if (managedLoopbackActivation) {
        finish(managedLoopbackActivation);
        return;
      }
      if (managedLoopbackOffline || !isManagedLoopbackStarting()) {
        finish(null);
      }
    };
    unsubscribeActivation = subscribeManagedLoopbackActivation((activation) => {
      if (activation) finish(activation);
    });
    unsubscribeOffline = subscribeManagedLoopbackOffline((offline) => {
      if (offline) finish(null);
    });
    managedLoopbackStartupListeners.add(onStartupChange);
    timer = setTimeout(
      () => {
        finish(managedLoopbackActivation);
      },
      Math.max(1, timeoutMs),
    );
    timer.unref?.();
    evaluate();
  });
}

/** Catalog-membership event types the managed root schedules a pass for. */
export type ManagedLoopbackMembershipEventType =
  | "remote-threads-changed"
  | "remote-projects-changed"
  | "resync-required";

const MANAGED_LOOPBACK_MEMBERSHIP_EVENT_TYPES = new Set<string>([
  "remote-threads-changed",
  "remote-projects-changed",
  "resync-required",
]);

const managedLoopbackMembershipListeners = new Set<
  (eventType: ManagedLoopbackMembershipEventType, deletedThreadIds?: readonly string[]) => void
>();

/**
 * Narrow membership-event subscription for the managed root catalog (B4 S1).
 * Fed from the SAME intake dispatch the desktop event reducer consumes, so a
 * host membership broadcast schedules a follow-up bounded pass without a
 * second socket, a second client, or any renderer write. A delayed frame from
 * a retired intake cannot reach listeners because the intake stops dispatching
 * on dispose.
 */
export function subscribeManagedLoopbackMembershipEvents(
  listener: (
    eventType: ManagedLoopbackMembershipEventType,
    deletedThreadIds?: readonly string[],
  ) => void,
): () => void {
  managedLoopbackMembershipListeners.add(listener);
  return () => {
    managedLoopbackMembershipListeners.delete(listener);
  };
}

function publishManagedLoopbackMembershipEvent(type: unknown, event?: unknown): void {
  if (typeof type !== "string" || !MANAGED_LOOPBACK_MEMBERSHIP_EVENT_TYPES.has(type)) return;
  const membership =
    type === "remote-threads-changed"
      ? remoteThreadsChangedEventSchema.safeParse(event).data
      : undefined;
  const deletedThreadIds = membership?.deleted ? membership.threadIds : undefined;
  for (const listener of [...managedLoopbackMembershipListeners]) {
    listener(type as ManagedLoopbackMembershipEventType, deletedThreadIds);
  }
}

/**
 * Truthful manual retry for the managed root catalog: asks the loopback intake
 * to (re)start through the same discovery/bootstrap path the boot uses. It is
 * a no-op while an intake is already live.
 */
export function retryManagedLoopbackIntake(): void {
  managedLoopback.discoveryRetryAttempt = 0;
  cancelLoopbackDiscoveryRetry();
  void startDesktopLoopbackEventIntake();
}

const MANAGED_DESCRIPTOR_MAX_ATTEMPTS = 3;
const MANAGED_DESCRIPTOR_RETRY_DELAY_MS = 5_000;

/**
 * Resolve and publish the managed parent authority from the co-located
 * server's descriptor, over the SAME client that routes managed procedures.
 * The owner row and local routing are already installed before this runs, so a
 * descriptor failure never stops local work: it retries boundedly while the
 * activation is live, then records a truthful failure the UI can retry.
 */
async function runManagedParentDescriptorResolution(
  activation: ManagedParentActivation,
): Promise<void> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < MANAGED_DESCRIPTOR_MAX_ATTEMPTS; attempt += 1) {
    if (!isCurrentManagedParentActivation(activation)) return;
    try {
      const descriptor = await activation.client.environment();
      if (!isCurrentManagedParentActivation(activation)) return;
      // B1: the advertised notice capability is a per-activation fact from
      // this descriptor; the managed root's bounded reads declare `notices=v1`
      // and its explicit recovery actions run only when this is true.
      noteRuntimeHistoryNoticesCapability(
        managedLoopbackNoticeAuthority(activation.seq),
        environmentAdvertisesRuntimeHistoryNotices(descriptor),
      );
      // boundedCatalogChanges v1: re-record the endpoint verdict from the
      // activation's authoritative descriptor. Adoption itself already
      // happened on the preflight before this socket opened; this pass only
      // re-proves the fact and, when it now contradicts a LIVE declared
      // socket, re-opens that socket to DROP the declaration — never to adopt:
      // forcing a bounce while the authority is healthy would retire and
      // re-resolve the activation (the C1 single-flight/publish contract must
      // stay intact).
      const advertisesCatalogChanges = environmentAdvertisesBoundedCatalogChanges(descriptor);
      noteManagedLoopbackBoundedCatalogChangesVerdict(
        activation.endpoint,
        advertisesCatalogChanges,
      );
      const intake = managedLoopback.intake;
      if (intake && intake.boundedCatalogChangesDeclared() && !advertisesCatalogChanges) {
        intake.refreshCapabilityDeclaration();
      }
      publishManagedParentAuthority({
        hostDesktopId: descriptor.desktopId,
        endpoint: activation.endpoint,
        sshEnvironments: descriptor.capabilities?.sshEnvironments !== undefined,
        bulkThreadRemoval: environmentAdvertisesBulkThreadRemoval(descriptor),
        crossHostThreadReads: hostSupportsCrossHostThreadReads(
          descriptor.capabilities?.crossHostThreadReads,
        ),
        scopes: [...REMOTE_OPERATOR_SCOPES],
        client: activation.client,
        accessToken: () => activation.intake.getAccessToken() ?? undefined,
      });
      return;
    } catch (error) {
      if (!isCurrentManagedParentActivation(activation)) return;
      lastError = error;
    }
    if (attempt < MANAGED_DESCRIPTOR_MAX_ATTEMPTS - 1) {
      await new Promise<void>((resolve) => {
        setTimeout(
          resolve,
          managedLoopbackTestSeams.descriptorRetryMs ?? MANAGED_DESCRIPTOR_RETRY_DELAY_MS,
        );
      });
    }
  }
  if (!isCurrentManagedParentActivation(activation)) return;
  failManagedParentAuthority(
    lastError instanceof Error && lastError.message
      ? lastError.message
      : i18n._(linguiMsg`Unable to verify the desktop's own server.`),
  );
}

/**
 * Single-flight per activation: boot and every manual retry coalesce onto one
 * resolution run, so a second retry can neither start a competing loop nor let
 * a stale loop's terminal failure clobber a fresh `ready` publish from a
 * successful sibling. A retired activation's run is fenced by
 * {@link isCurrentManagedParentActivation} before either publish or failure.
 */
function resolveManagedParentDescriptor(activation: ManagedParentActivation): Promise<void> {
  activation.descriptorRun ??= runManagedParentDescriptorResolution(activation).finally(() => {
    activation.descriptorRun = null;
  });
  return activation.descriptorRun;
}

/**
 * Truthful manual retry: joins/restarts the single resolution run for the live
 * activation (no-op once the leg is down; the next activation resolves its
 * own). The failure surface shows the in-flight retry instead of accepting a
 * competing one.
 */
export function retryManagedParentDescriptor(): void {
  const activation = managedParentActivation;
  if (!activation || !isCurrentManagedParentActivation(activation)) return;
  markManagedParentRetrying();
  void resolveManagedParentDescriptor(activation);
}

/**
 * A restarted host listens on a new port, so retrying the old one only spends
 * the local budget. A supervisor-only reset keeps the socket: act on the reset
 * once the leg is down, whichever the window hears about first.
 */
function noteManagedHostReset(): void {
  if (!managedLoopback.intake) return;
  if (managedLoopback.intake.isActive()) managedLoopback.hostReset = true;
  else managedLoopback.recoverIntake?.();
}

export function attachManagedLoopbackPreload(transport: PreloadIpcTransport): void {
  if (managedLoopback.transport && managedLoopback.transport !== transport) {
    managedLoopback.discoveryRetryAttempt = 0;
    cancelLoopbackDiscoveryRetry();
    managedLoopback.intake?.dispose();
    managedLoopback.intake = null;
    intakeStartup.invalidate();
    setManagedLoopbackOffline(false);
    notifyManagedLoopbackStartupChanged();
  }
  managedLoopback.transport = transport;
  transport.onHostReset = () => {
    if (managedLoopback.transport === transport) noteManagedHostReset();
  };
}

/**
 * Routes one remote-routable managed request over the loopback HTTP leg.
 * Returns `undefined` only for procedures that are not the loopback leg's to
 * execute (non-passthrough handlers resolving local, and the not-current-leg
 * gate checked by `shouldRouteManagedLoopbackRequest`). V6 B.6: transport
 * failures are not retried over preload IPC — the loopback HTTP leg is the
 * only data plane for these names.
 *
 * The composed host is read from the router registration — the same object
 * the router selects for managed-owned routes from the bridge — so request
 * and terminal routing share exactly one composed host and one client per
 * activation (no per-reconnect wrappers).
 */
function routeManagedLoopbackRequest(
  name: IpcProcedureName,
  args: unknown[],
): Promise<unknown> | undefined {
  const registration = readManagedLoopbackProcedureHost();
  if (!registration?.isCurrent()) return undefined;
  const payload = parseIpcProcedureArgs(name, args);
  const stamped = stampRemoteOwnerOntoPayload(
    payload,
    MANAGED_LOOPBACK_DESKTOP_ID,
  ) as typeof payload;
  const decision = routeRemoteProcedure(name, stamped, registration.host);
  if (decision.kind === "remote") return decision.result;
  return executeLocalResolvingPassthrough(registration, name, payload);
}

/**
 * A routable name whose stamped payload still resolves LOCAL (no owner in the
 * payload: the skills page's global `{}` scan, `owner: "none"` shapes) has no
 * stamped route — and preload deliberately refuses every routable name, so
 * without an executor here the call has no data plane at all. For PASSTHROUGH
 * handlers the co-located server IS this desktop's supervisor authority, so
 * the call executes there over the SAME client the stamped path uses, with
 * the ORIGINAL unstamped payload — byte-identical to what the stamped path
 * puts on the wire (the router strips the stamp it added). Non-passthrough
 * handlers (adapter / clipboard / handoff / shell) keep their existing
 * ownership and return `undefined` (preload refusal, unchanged). Failures
 * propagate raw (the composed host's lean managed branch never wraps), so a
 * loopback HTTP failure is never retried over IPC.
 */
function executeLocalResolvingPassthrough(
  registration: ManagedLoopbackProcedureHostRegistration,
  name: IpcProcedureName,
  payload: unknown,
): Promise<unknown> | undefined {
  if (!isPassthroughRemoteProcedure(name)) return undefined;
  return registration.host.withClient(registration.desktopId, (client) =>
    client.callRemoteProcedure(name, payload),
  );
}

function shouldRouteManagedLoopbackRequest(name: IpcProcedureName): boolean {
  return (
    isRemoteRoutableProcedure(name) && readManagedLoopbackProcedureHost()?.isCurrent() === true
  );
}

/**
 * Starts the managed window's loopback intake (V5 plan 2.5, completed by the
 * always-on guarantee). Fire-and-forget: main mints this launch's attach
 * payload at readiness (`getManagedLoopbackBootstrap`), so the first ask
 * normally succeeds; until then (backend still starting) discovery retries in
 * the background. V6 B.6: there is no IPC event/PTY/non-shell request
 * fallback — the window has no live data plane until this intake is active.
 *
 * A4 escalation: transport-class failures retry inside the intake with the
 * shared local policy; only an exhausted local retry budget or a rejected
 * pairing credential re-resolves the bootstrap (port rediscovery / fresh
 * credential) through a fresh call to this function. A transport hiccup no
 * longer disposes the leg and waits out a discovery interval.
 *
 * No-op unless the managed Electron runtime is installed (attached and browser
 * flavors already run their own remote stacks).
 */
export function startDesktopLoopbackEventIntake(): Promise<void> {
  return intakeStartup.run(async (isCurrent) => {
    try {
      await startOwnedDesktopLoopbackIntake(isCurrent);
    } catch (error) {
      if (!isCurrent()) return;
      managedLoopback.intake?.dispose();
      managedLoopback.intake = null;
      console.error(error);
      setManagedLoopbackOffline(true);
      scheduleLoopbackDiscoveryRetry();
    }
  });
}

async function startOwnedDesktopLoopbackIntake(isCurrentStartup: () => boolean): Promise<void> {
  const { transport } = managedLoopback;
  const installedRuntime = getRuntime?.() ?? null;
  if (!transport || !installedRuntime) return;
  if (
    installedRuntime.host !== "electron" ||
    installedRuntime.transport !== "electron-backend-host"
  ) {
    return;
  }
  if (managedLoopback.intake) return;
  const isCurrentBootstrap = () =>
    isCurrentStartup() &&
    managedLoopback.transport === transport &&
    getRuntime?.() === installedRuntime;
  // The runtime is installed, so these module imports are now safe and can
  // overlap host readiness instead of forming a startup waterfall.
  const [bootstrap, feed, eventInterests] = await Promise.all([
    installedRuntime.procedures
      .getManagedLoopbackBootstrap()
      .catch(() => null) as Promise<ManagedLoopbackBootstrap | null>,
    loadTerminalFeed(),
    import("@/renderer/state/rendererEventInterests"),
  ]);
  if (!isCurrentBootstrap()) return;
  const pairingToken = bootstrap ? parsePairingCredential(bootstrap.pairingUrl) : null;
  if (!bootstrap || !pairingToken || !isLoopbackEndpoint(bootstrap.endpoint)) {
    console.warn(
      "[loopback] managed loopback bootstrap unavailable; retrying discovery in the background",
    );
    scheduleLoopbackDiscoveryRetry();
    return;
  }
  const endpoint = bootstrap.endpoint;
  let intake: DesktopLoopbackIntake | null = null;
  const isCurrentIntake = () =>
    isCurrentStartup() &&
    managedLoopback.transport === transport &&
    intake !== null &&
    managedLoopback.intake === intake;
  const recoverIntake = (): void => {
    if (managedLoopback.intake !== intake || intake === null) return;
    console.warn(
      "[loopback] disposing the leg for a fresh bootstrap (new pairing credential + session)",
    );
    setManagedLoopbackOffline(true);
    intake.dispose();
    managedLoopback.intake = null;
    intake = null;
    intakeStartup.invalidate();
    void startDesktopLoopbackEventIntake();
  };
  intake = new DesktopLoopbackIntake({
    endpoint,
    pairingToken,
    ...(managedLoopbackTestSeams.socketFactory
      ? { socketFactory: managedLoopbackTestSeams.socketFactory }
      : {}),
    ...(managedLoopbackTestSeams.retryDelayMs !== undefined
      ? { retryDelayMs: managedLoopbackTestSeams.retryDelayMs }
      : {}),
    ...(managedLoopbackTestSeams.preflightTimeoutMs !== undefined
      ? { preflightTimeoutMs: managedLoopbackTestSeams.preflightTimeoutMs }
      : {}),
    // This socket carries only the managed host's own threads; each paired
    // host's socket carries its own.
    readItemInterests: () =>
      eventInterests
        .snapshotRendererEventInterests()
        .runtimeThreadIds.filter(eventInterests.isManagedHostEventInterest),
    subscribeItemInterests: (listener) => eventInterests.subscribeRendererEventInterests(listener),
    onItemInterestsTruncated: (droppedCount) => {
      if (!isCurrentIntake()) return;
      // Truthful window-local capacity state (A1): the thread surface shows the
      // overload with recovery guidance instead of a console-only warning, and
      // the state clears as soon as the wire carries every retained thread.
      useLiveStreamCapacityStore
        .getState()
        .setDroppedRuntimeThreadCount(droppedCount, eventInterests.MANAGED_EVENT_INTEREST_WIRE);
    },
    onItemInterestsApplied: (threadIds) => {
      if (!isCurrentIntake()) return;
      // The registry's only wire-coverage input: a lease's `continuous` must
      // never claim coverage the bounded array did not carry.
      eventInterests.noteRendererEventInterestWireCoverage(threadIds);
    },
    onCredentialExhausted: recoverIntake,
    onRecoveryExhausted: recoverIntake,
    // Renewal rides the shared client refresh, which coalesces with in-flight
    // request refreshes on the same refresh token: spending it twice would
    // revoke the session family. A refused grant (401/403) means re-pair;
    // anything else (429, network) is transport-class, and the intake retries
    // it on its local ladder instead of re-pairing at once.
    renewSession: () => {
      const owner = intake;
      return owner && isCurrentIntake()
        ? renewManagedLoopbackSession(endpoint, owner)
        : Promise.resolve(false);
    },
    dispatch: (event, seq, space) => {
      if (!isCurrentIntake()) return;
      // Catalog membership rides the same dispatch as the desktop reducer:
      // the root adapter schedules a bounded follow-up pass, never a write.
      publishManagedLoopbackMembershipEvent(event.type, event);
      // Terminal lifecycle rides the feed while the leg is up: mirror
      // reset/exit into it before the desktop reducer (no-ops for ids with no
      // watchers).
      if (event.type === "thread-stream-generation") {
        feed.emitRemoteTerminalGenerationBoundary(feed.managedTerminalFeedId(), event.threadId, {
          generation: event.generation,
          fromCursor: event.fromCursor,
        });
      } else if (event.type === "thread-reset" || event.type === "thread-scrollback-resync") {
        feed.emitRemoteTerminalReset(feed.managedTerminalFeedId(), event.threadId);
      } else if (event.type === "thread-exited") {
        feed.emitRemoteTerminalExited(
          feed.managedTerminalFeedId(),
          event.threadId,
          typeof event.exitCode === "number" ? event.exitCode : null,
        );
      }
      transport.dispatchSequencedEvent(event, seq, space ?? "loopback");
    },
    requestRebuild: (threadIds) => {
      if (isCurrentIntake()) transport.rebuildSubscribedState(threadIds);
    },
    onActiveChanged: (active) => {
      const owner = intake;
      if (!owner || !isCurrentIntake()) return;
      if (active) {
        managedLoopback.discoveryRetryAttempt = 0;
        cancelLoopbackDiscoveryRetry();
        // Terminal leg first: watchers switch to the feed before the
        // transport's rebuild dispatch runs (the baseline supersedes the
        // resync on activation).
        feed.setManagedLoopbackTerminalLeg(true);
        const accessToken = owner.getAccessToken();
        if (accessToken) {
          const client = createManagedLoopbackClient(endpoint, accessToken, owner);
          const procedureHost = createManagedLoopbackProcedureHost(
            client,
            readRegisteredRemoteProcedureHost(),
          );
          // One composed host per activation, shared by the transport request
          // path and the router's managed-owned routes. The fence is the
          // live intake, so a retired registration can never serve a request.
          registerManagedLoopbackProcedureHost({
            desktopId: MANAGED_LOOPBACK_DESKTOP_ID,
            host: procedureHost,
            isCurrent: () => managedLoopback.intake === owner && owner.isActive(),
          });
          setManagedLoopbackOwnerRow({
            endpoint,
            accessToken,
            scopes: [...REMOTE_OPERATOR_SCOPES],
          });
          // Activation fence captured BEFORE the await; publication after the
          // await requires the same intake, still active, same sequence.
          const activation: ManagedParentActivation = {
            intake: owner,
            client,
            endpoint,
            seq: managedParentActivationSeq,
            descriptorRun: null,
          };
          managedParentActivation = activation;
          publishManagedLoopbackActivation({
            seq: activation.seq,
            endpoint,
            client,
            authority: managedLoopbackNoticeAuthority(activation.seq),
          });
          void resolveManagedParentDescriptor(activation);
        }
        setManagedLoopbackOffline(false);
        // Rebuilds synchronously start transcript hydration. Publish the
        // client and its authority first, so the initial read uses the bounded
        // history route instead of the separate legacy DB adapter reads.
        transport.setLoopbackActive(true);
      } else {
        feed.setManagedLoopbackTerminalLeg(false);
        transport.setLoopbackActive(false);
        registerManagedLoopbackProcedureHost(null);
        // The retired activation's authority/capability state must clear BEFORE
        // publishing `null`, so activation listeners never copy a stale failed
        // authority into the deactivated catalog status.
        const retiring = managedParentActivation;
        if (retiring) {
          forgetRuntimeHistoryNoticesCapability(managedLoopbackNoticeAuthority(retiring.seq));
        }
        // F5: neither is its bounded-catalog adoption — the successor proves
        // the capability again from its own preflight before it may declare.
        clearManagedLoopbackBoundedCatalogChangesAdoption();
        managedParentActivation = null;
        managedParentActivationSeq += 1;
        clearManagedParentAuthority();
        clearManagedLoopbackOwnerRow();
        publishManagedLoopbackActivation(null);
        setManagedLoopbackOffline(true);
        // A4: deactivation is not an escalation signal. The intake retries
        // transport-class failures locally with the shared policy, and only a
        // rejected credential or an exhausted local budget calls back into
        // `recoverIntake` for a fresh bootstrap.
        if (managedLoopback.hostReset) {
          // After the intake finishes closing: recovery disposes it.
          queueMicrotask(() => {
            if (isCurrentIntake()) recoverIntake();
          });
        }
      }
    },
    onTerminalReady: (send) => {
      if (!isCurrentIntake()) return;
      setAgentVisionSocketSender(undefined, send);
      feed.setRemoteTerminalSocketSender(
        feed.managedTerminalFeedId(),
        send as (message: RemoteWebSocketClientMessage) => boolean,
        { cursorSyncVersion: TERMINAL_CURSOR_SYNC_V2_VERSION },
      );
    },
    onTerminalLost: () => {
      if (!isCurrentIntake()) return;
      setAgentVisionSocketSender(undefined, null);
      feed.setRemoteTerminalSocketSender(feed.managedTerminalFeedId(), null);
    },
    onServerFrame: (message) => {
      if (!isCurrentIntake()) return false;
      if (handleAgentVisionServerMessage(undefined, message as RemoteWebSocketServerMessage))
        return true;
      return feed.handleRemoteTerminalServerMessage(
        feed.managedTerminalFeedId(),
        message as RemoteWebSocketServerMessage,
      );
    },
    // The declaration gate reads the endpoint adoption recorded by the
    // authenticated descriptor preflight plus the installed bounded consumer.
    // The preflight runs before every ticket mint/upgrade, so each upgrade
    // consults the endpoint's freshest verdict; deactivation clears the
    // adoption, so a successor activation on the same endpoint cannot inherit
    // its predecessor's declaration before proving it again.
    declaresBoundedCatalogChanges: (endpointUrl) =>
      isBoundedCatalogControllerConfigured() &&
      managedLoopbackBoundedCatalogChangesAdopted(endpointUrl),
    // F1: resolve the endpoint descriptor on the authenticated HTTP leg BEFORE
    // the first ticket/open (and before every later reconnect's upgrade), so a
    // capable host's first socket declares the payload-less signal instead of
    // waiting out a reconnect. The preflight creates no activation and
    // publishes no authority — the C1 single-flight descriptor run stays the
    // only activation resolver. Failures are swallowed by the intake: the
    // socket opens with the currently recorded facts and the activation's own
    // descriptor resolution remains authoritative.
    preflightBoundedCatalogChanges: async ({ base, accessToken, timeoutMs, signal }) => {
      const descriptor = await new RemoteDesktopClient(base, accessToken, undefined, {
        requestTimeoutMs: timeoutMs,
      }).environment();
      if (signal.aborted || !isCurrentIntake()) return;
      noteManagedLoopbackBoundedCatalogChangesVerdict(
        endpoint,
        environmentAdvertisesBoundedCatalogChanges(descriptor),
      );
    },
    // A private resync-required frame covers both the shared stream restart and
    // a catalog change the host could not deliver on this socket: restart the
    // bounded catalog passes through the existing membership seam (the
    // adapter's resync branch) in addition to the subscribed-thread rebuild.
    onResyncRequired: () => {
      if (isCurrentIntake()) publishManagedLoopbackMembershipEvent("resync-required");
    },
  });
  managedLoopback.intake = intake;
  managedLoopback.recoverIntake = recoverIntake;
  managedLoopback.hostReset = false;
  // A4: activation failure is not terminal. The intake owns its bounded local
  // retry (and reports credential exhaustion / recovery exhaustion through
  // `recoverIntake`), so the wiring does not dispose it here.
  await intake.activate();
}

function scheduleLoopbackDiscoveryRetry(): void {
  if (managedLoopback.discoveryTimer || managedLoopback.intake) return;
  const delayMs =
    managedLoopbackTestSeams.discoveryRetryMs ??
    Math.min(
      LOOPBACK_DISCOVERY_RETRY_BASE_MS * 2 ** managedLoopback.discoveryRetryAttempt,
      LOOPBACK_DISCOVERY_RETRY_MAX_MS,
    );
  managedLoopback.discoveryRetryAttempt += 1;
  managedLoopback.discoveryTimer = setTimeout(() => {
    managedLoopback.discoveryTimer = null;
    void startDesktopLoopbackEventIntake();
  }, delayMs);
  managedLoopback.discoveryTimer.unref?.();
}

function cancelLoopbackDiscoveryRetry(): void {
  if (!managedLoopback.discoveryTimer) return;
  clearTimeout(managedLoopback.discoveryTimer);
  managedLoopback.discoveryTimer = null;
  notifyManagedLoopbackStartupChanged();
}

/** Test seam: forget the managed loopback wiring. */
export function resetDesktopLoopbackIntakeForTest(): void {
  managedLoopback.discoveryRetryAttempt = 0;
  if (managedLoopback.discoveryTimer) {
    clearTimeout(managedLoopback.discoveryTimer);
    managedLoopback.discoveryTimer = null;
  }
  managedLoopback.intake?.dispose();
  intakeStartup.invalidate();
  managedLoopback.intake = null;
  managedLoopback.transport = null;
  registerManagedLoopbackProcedureHost(null);
  managedParentActivation = null;
  managedParentActivationSeq += 1;
  clearManagedParentAuthority();
  clearManagedLoopbackOwnerRow();
  publishManagedLoopbackActivation(null);
  setManagedLoopbackOffline(false);
  notifyManagedLoopbackStartupChanged();
  resetLiveStreamCapacityStore();
  __resetBoundedCatalogChangesCapabilityForTest();
  // The feed module may never have loaded (no intake started): then the leg
  // was never armed either.
  terminalFeed?.setManagedLoopbackTerminalLeg(false);
}

/**
 * Loopback HTTP/WS hop for the managed desktop. Owns the intake, request
 * router, and module state so `ManagedElectronHostTransport` can delegate
 * without `clientRuntime` forking those legs.
 */
export class LoopbackHttpWsTransport implements HostTransport {
  readonly version = HOST_TRANSPORT_VERSION;
  readonly identity: HostIdentity = { kind: "managed" };

  constructor(
    private readonly preload: PreloadIpcTransport,
    readonly capabilities: HostServiceCapabilities,
  ) {
    attachManagedLoopbackPreload(preload);
  }

  request(name: IpcProcedureName, args: unknown[]): Promise<unknown> {
    if (shouldRouteManagedLoopbackRequest(name)) {
      const routed = routeManagedLoopbackRequest(name, args);
      if (routed !== undefined) return routed;
    }
    return this.preload.request(name, args);
  }

  /** Bootstrap / local-shell path when loopback routing is not yet active. */
  preloadRequest(name: IpcProcedureName, args: unknown[]): Promise<unknown> {
    return this.preload.request(name, args);
  }

  subscribeEvents(listener: HostEventListener): () => void {
    return this.preload.subscribeEvents(listener);
  }

  start(): Promise<void> {
    return startDesktopLoopbackEventIntake();
  }

  resetForTest(): void {
    resetDesktopLoopbackIntakeForTest();
  }
}

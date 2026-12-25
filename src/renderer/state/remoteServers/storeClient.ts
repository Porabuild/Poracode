import { msg } from "@lingui/core/macro";
import { toast } from "@heroui/react";
import { msg as sharedMsg } from "@/shared/messages";
import {
  isRemoteBoundedReadProtocolError,
  isRemoteTransportFailure,
  isRefusedRefreshGrantError,
  type RemoteDesktopClient,
} from "@/shared/remote/client";
import { isRecoverableAuthFailure, remoteServerFailureMessage } from "./failureMessage";
import { i18n } from "@/renderer/i18n/i18n";
import { isTemporaryRemoteReadRefusal } from "@/shared/remote/requestScheduler";
import { syncDesktopBrowserBridgeClient } from "./browserBridge";
import { environmentSessionForServer } from "./environmentSessions";
import { directImageSessionFor } from "./directImages";
import { remoteConnectionKey } from "./types";
import {
  nextRemoteHostUpdateSequence,
  remoteHostUpdateRequestSeq,
  setRemoteHostUpdateRequestSeq,
} from "./connectionRefresh";
import {
  connectionRefreshSubject,
  deleteRefreshTokenFromVault,
  ensureConnectionIncarnation,
  forgetRefreshTokenForSubject,
  ownsConnectionIncarnation,
  readSharedCredential,
  refreshSlotWritesSettled,
  refreshTokenHydrationFailed,
  refreshTokenForDesktop,
  rememberRefreshToken,
} from "./refreshTokens";
import {
  commitSharedRefresh,
  runCredentialExclusive,
  runSharedRefresh,
  SharedCredentialRefusedError,
  type SharedCredentialCustody,
} from "./sharedCredentials";
import { withHostUpdate } from "./hostUpdateChecks";
import { noteDesktopTokenCommitted } from "./tokenVault";
import { SessionRenewal } from "./sessionRenewal";
import {
  deferTransportFailureToLiveEventSocket,
  nudgeRemoteServerEventSocket,
} from "./eventSocketLiveness";
import type { RemoteClientFactory, RemoteServerRecord, RemoteServersState } from "./types";
import type { TerminalConnectionCapabilities } from "./terminalCapabilities";

export type RemoteServersStoreSet = (
  partial:
    | RemoteServersState
    | Partial<RemoteServersState>
    | ((state: RemoteServersState) => RemoteServersState | Partial<RemoteServersState>),
) => void;

export type RemoteServersStoreGet = () => RemoteServersState;

export interface RemoteServersStoreApi {
  readonly set: RemoteServersStoreSet;
  readonly get: RemoteServersStoreGet;
}

/** The shared persisted copy every renderer realm of this origin writes. */
export interface SharedServerRecords {
  /** The record now in shared storage; undefined once another realm removed it. */
  durableServer(connectionKey: string): RemoteServerRecord | undefined;
  /** A bearer custody already committed, so persisting the store skips it. */
  acknowledgeBearer(connectionKey: string, accessToken: string): void;
}

export function createRemoteServerClientBindings(
  api: RemoteServersStoreApi,
  certPinForDesktop: (desktopId: string) => string | undefined,
  shared?: SharedServerRecords,
) {
  const { set, get } = api;

  const setRemoteServerFailure = (
    desktopId: string,
    status: "offline" | "error",
    message: string,
  ) => {
    set((state) => {
      const current = state.runtime[desktopId];
      if (!current) return {};
      if (current.status === status && current.message === message) return state;
      return {
        runtime: { ...state.runtime, [desktopId]: { ...current, status, message } },
      };
    });
    // Offline/error drops re-arm unknown-checkpoint reload budgets without
    // clearing installed authoritative baselines (transport flap, not a
    // server restart).
    syncDesktopBrowserBridgeClient(get());
  };

  /** Surface a remote-server action failure without ever rejecting: toast it
   * and reflect the server's runtime status/message so the sidebar shows it
   * offline/errored. The renderer's global unhandledrejection handler would
   * otherwise crash-screen on any stray rejection from a `void action(...)`. */
  const reportRemoteServerError = (desktopId: string, error: unknown, fallback: string) => {
    // A bounded-read protocol violation is a typed contract failure whose SDK
    // prose is English-only: the caller's localized fallback is the message,
    // and the host stays reachable (error, never offline).
    const protocolViolation = isRemoteBoundedReadProtocolError(error);
    // A 401 the held grant can still repair is a reconnect, not "pair again".
    const server = get().servers.find((entry) => remoteConnectionKey(entry) === desktopId);
    const recoverableAuth = !protocolViolation && isRecoverableAuthFailure(error, server);
    const message = protocolViolation
      ? fallback
      : recoverableAuth
        ? sharedMsg("remote.server.unreachable")
        : remoteServerFailureMessage(error, fallback);
    const transportFailure =
      !protocolViolation && (isRemoteTransportFailure(error) || recoverableAuth);
    toast.danger(message);
    if (
      (transportFailure || isTemporaryRemoteReadRefusal(error)) &&
      deferTransportFailureToLiveEventSocket(desktopId)
    )
      return;
    setRemoteServerFailure(desktopId, transportFailure ? "offline" : "error", message);
    if (recoverableAuth) nudgeRemoteServerEventSocket(desktopId);
  };

  const persistAccessToken = (connectionKey: string, accessToken: string): void => {
    if (
      !get().servers.some(
        (entry) =>
          remoteConnectionKey(entry) === connectionKey && entry.accessToken !== accessToken,
      )
    )
      return;
    // Use the store's existing secure persistence path so future clients and
    // reloads use the rotated bearer without storing credentials in plaintext.
    set((state) => ({
      servers: state.servers.map((entry) =>
        remoteConnectionKey(entry) === connectionKey ? { ...entry, accessToken } : entry,
      ),
    }));
  };

  /** A transient startup vault failure must not become a permanently empty
   * bearer. Retry custody before making requests, without overwriting a
   * connection removed, re-paired or rotated while the read was pending. */
  const restoreStoredCredentials = (connectionKey: string): Promise<void> | undefined => {
    const server = get().servers.find((entry) => remoteConnectionKey(entry) === connectionKey);
    const subject = connectionRefreshSubject(connectionKey);
    if (
      !server ||
      server.transport?.kind === "environment" ||
      (server.accessToken && !refreshTokenHydrationFailed(subject))
    )
      return;
    const incarnation = ensureConnectionIncarnation(connectionKey);
    return runCredentialExclusive(subject, async () => {
      await refreshSlotWritesSettled(subject);
      const read = await readSharedCredential(subject, connectionKey);
      const current = get().servers.find((entry) => remoteConnectionKey(entry) === connectionKey);
      if (
        !ownsConnectionIncarnation(connectionKey, incarnation) ||
        !current ||
        current.endpoint !== server.endpoint ||
        current.accessToken !== server.accessToken
      )
        return;
      if (read.status === "failed") throw new SharedCredentialRefusedError();
      if (read.status !== "ok") return;
      if (shared && shared.durableServer(connectionKey)?.endpoint !== server.endpoint) {
        throw new SharedCredentialRefusedError();
      }
      if (read.refreshToken) rememberRefreshToken(connectionKey, read.refreshToken);
      if (read.accessToken) {
        noteDesktopTokenCommitted(connectionKey, read.accessToken);
        shared?.acknowledgeBearer(connectionKey, read.accessToken);
        persistAccessToken(connectionKey, read.accessToken);
      }
    });
  };

  const cachedClients = new Map<
    string,
    {
      readonly endpoint: string;
      readonly accessToken: string | undefined;
      readonly pin: string | undefined;
      readonly incarnation: ReturnType<typeof ensureConnectionIncarnation>;
      readonly factory: RemoteClientFactory;
      readonly client: RemoteDesktopClient;
    }
  >();

  /**
   * Builds (or reuses) a client for a server record with the Gate 6 lifecycle
   * attached: the refresh-token lifecycle (4.6) reads the in-memory token and
   * persists rotations back to the encrypted vault, and the pinned certificate
   * fingerprint (4.2) is enforced by the client's transport hook when one is
   * available. Reusing the instance per credential/endpoint/pin/incarnation
   * keeps the ETag revalidation cache warm across `withClient` calls.
   */
  const clientForServer = (server: RemoteServerRecord): RemoteDesktopClient => {
    if (server.transport?.kind === "environment") {
      const session = environmentSessionForServer(server);
      if (!session) {
        throw new Error(
          i18n._(msg`The paired server that owns this environment is not connected.`),
        );
      }
      return session.client;
    }
    // The refresh grant is per connection, like every other session map. For
    // direct/ssh records the connection key equals the host identity, so v1
    // `refresh.<desktopId>` slots keep their exact key.
    const connectionKey = remoteConnectionKey(server);
    // One legitimate incarnation per connection record, shared by every live
    // client of this connection (including the long-lived parent session), so
    // clients never revoke each other's valid rotation. A record removed during
    // this client's life has no incarnation: its callback stays inert.
    const current = get().servers.find((entry) => remoteConnectionKey(entry) === connectionKey);
    // Reconnect callbacks can retain a record from before a rotation. Read the
    // current bearer only for the same endpoint; never send it to a stale one.
    const accessToken =
      current?.endpoint === server.endpoint ? current.accessToken : server.accessToken;
    const factory = get().clientFactory;
    const incarnation = current ? ensureConnectionIncarnation(connectionKey) : undefined;
    const pin = certPinForDesktop(connectionKey);
    const cacheable = current?.endpoint === server.endpoint && incarnation !== undefined;
    if (cacheable) {
      const cached = cachedClients.get(connectionKey);
      if (
        cached &&
        cached.endpoint === server.endpoint &&
        cached.accessToken === accessToken &&
        cached.pin === pin &&
        cached.incarnation === incarnation &&
        cached.factory === factory &&
        ownsConnectionIncarnation(connectionKey, cached.incarnation)
      ) {
        return cached.client;
      }
    }
    const client = factory(server.endpoint, accessToken);
    const isCurrent = () =>
      incarnation !== undefined &&
      ownsConnectionIncarnation(connectionKey, incarnation) &&
      get().servers.some(
        (entry) =>
          remoteConnectionKey(entry) === connectionKey && entry.endpoint === server.endpoint,
      );
    const currentAccessToken = () =>
      isCurrent()
        ? get().servers.find(
            (entry) =>
              remoteConnectionKey(entry) === connectionKey && entry.endpoint === server.endpoint,
          )?.accessToken
        : undefined;
    const subject = connectionRefreshSubject(connectionKey);
    // A delayed rotation from a removed or re-paired connection can neither
    // resurrect a deleted grant nor overwrite a freshly paired one (`isCurrent`
    // fences memory; the vault commit is a compare-and-set).
    const custody: SharedCredentialCustody = {
      subject,
      bearerConnectionKey: connectionKey,
      isCurrent,
      canAdopt: () => !shared || shared.durableServer(connectionKey)?.endpoint === server.endpoint,
      current: () => ({
        accessToken: currentAccessToken(),
        refreshToken: refreshTokenForDesktop(connectionKey),
      }),
      apply: (pair, durable) => {
        if (pair.refreshToken !== undefined) rememberRefreshToken(connectionKey, pair.refreshToken);
        else forgetRefreshTokenForSubject(subject);
        if (pair.accessToken === undefined) return;
        if (durable) noteDesktopTokenCommitted(connectionKey, pair.accessToken);
        shared?.acknowledgeBearer(connectionKey, pair.accessToken);
        persistAccessToken(connectionKey, pair.accessToken);
      },
    };
    client.setTokenLifecycle({
      accessToken: currentAccessToken,
      refreshToken: () => (isCurrent() ? refreshTokenForDesktop(connectionKey) : undefined),
      onTokensRefreshed: (tokens) => {
        // A rotation reports the new bearer's deadline: renew a lead before it,
        // as the desktop host's session does, instead of meeting the expiry.
        if (isCurrent()) sessionRenewalFor(connectionKey).schedule(tokens.accessTokenExpiresAt);
        return commitSharedRefresh(custody, tokens);
      },
      runExclusive: (run) => runSharedRefresh(custody, run),
      onUnauthorized: (refreshFailure) => {
        if (!isCurrent()) return;
        // Only the token endpoint's definite refusal proves the grant dead. A
        // proxy/origin 401 or 403, a timeout, a vault read failure or a lost
        // response keeps the grant: the ladder's next attempt can still renew.
        if (!isRefusedRefreshGrantError(refreshFailure)) return;
        forgetRefreshTokenForSubject(subject);
        void deleteRefreshTokenFromVault(subject).catch(() => undefined);
        setRemoteServerFailure(server.desktopId, "error", sharedMsg("remote.session.expired"));
      },
    });
    if (pin) client.setCertFingerprintPin(pin);
    if (cacheable) {
      cachedClients.set(connectionKey, {
        endpoint: server.endpoint,
        accessToken,
        pin,
        incarnation,
        factory,
        client,
      });
    }
    return client;
  };

  /** Resolve the paired server and build a client for it, or throw the
   * shared "not found" error the action callers already surface. An
   * offline runtime is deliberately still probeable: explicit refresh and
   * retry actions are how a paired server proves it has recovered. */
  const requireClient = (connectionKey: string): RemoteDesktopClient => {
    const state = get();
    const server = state.servers.find((entry) => remoteConnectionKey(entry) === connectionKey);
    if (!server) throw new Error(i18n._(msg`Remote server not found.`));
    return clientForServer(server);
  };

  const directImagesFor = (connectionKey: string) => {
    const server = get().servers.find((entry) => remoteConnectionKey(entry) === connectionKey);
    if (!server || server.transport?.kind === "environment") return undefined;
    const identity = `${server.endpoint}\0${server.accessToken}\0${certPinForDesktop(connectionKey) ?? ""}`;
    return directImageSessionFor(connectionKey, identity, () => clientForServer(server));
  };

  const sessionRenewals = new Map<string, SessionRenewal>();
  /** The proactive renewal of one connection's session, through its current client. */
  const sessionRenewalFor = (connectionKey: string): SessionRenewal => {
    let renewal = sessionRenewals.get(connectionKey);
    if (!renewal) {
      const owned = new SessionRenewal(async () => {
        if (!get().servers.some((entry) => remoteConnectionKey(entry) === connectionKey)) {
          // The connection was removed: nothing left to renew.
          owned.dispose();
          sessionRenewals.delete(connectionKey);
          return false;
        }
        try {
          // Straight through the client, not `withClient`: a transport hiccup
          // in a background renewal must not flip a healthy host to offline.
          return (await requireClient(connectionKey).refreshTokens()) !== null;
        } catch (error) {
          // A refused grant is dead (re-pair); anything else is retried.
          if (isRefusedRefreshGrantError(error)) return false;
          throw error;
        }
      }, "remote");
      renewal = owned;
      sessionRenewals.set(connectionKey, renewal);
    }
    return renewal;
  };

  /** Stops a removed connection's renewal, so a re-paired one never inherits its timer. */
  const disposeSessionRenewal = (connectionKey: string): void => {
    cachedClients.delete(connectionKey);
    sessionRenewals.get(connectionKey)?.dispose();
    sessionRenewals.delete(connectionKey);
  };

  const withClient = async <Result>(
    desktopId: string,
    invoke: (client: RemoteDesktopClient) => Promise<Result>,
  ): Promise<Result> => {
    try {
      const restore = restoreStoredCredentials(desktopId);
      if (restore) await restore;
      const result = await invoke(requireClient(desktopId));
      const status = get().runtime[desktopId]?.status;
      // With a socket session whose live channel is down, a successful request
      // is evidence to retry the socket now, not proof of a live connection:
      // the socket's activation marks the host online.
      if (status === "offline" && nudgeRemoteServerEventSocket(desktopId)) return result;
      if (status === "error" || status === "offline") {
        set((state) => {
          const current = state.runtime[desktopId];
          if (current?.status !== "error" && current?.status !== "offline") return {};
          return {
            runtime: {
              ...state.runtime,
              [desktopId]: {
                status: "online",
                projects: current.projects,
                threads: current.threads,
                ...(current.agentStatuses ? { agentStatuses: current.agentStatuses } : {}),
              },
            },
          };
        });
        // Reactivation re-arms bounded reloads (offline cleared them, but
        // an explicit success proves reachability again) and refreshes
        // potentially missed state across the offline gap.
        syncDesktopBrowserBridgeClient(get());
        get().scheduleServerRefresh?.(desktopId, { includeAgentStatuses: true });
      }
      return result;
    } catch (error) {
      if (!isRemoteTransportFailure(error) || deferTransportFailureToLiveEventSocket(desktopId)) {
        throw error;
      }
      const message = sharedMsg("remote.server.unreachable");
      if (get().runtime[desktopId]?.status !== "connecting") {
        setRemoteServerFailure(desktopId, "offline", message);
      }
      throw new Error(message, { cause: error });
    }
  };

  const checkHostUpdateInBackground = (server: RemoteServerRecord): void => {
    if (server.hostCapabilities?.autoUpdate !== true || !server.scopes.includes("projects:manage"))
      return;
    const connectionKey = remoteConnectionKey(server);
    const requestSeq = nextRemoteHostUpdateSequence();
    setRemoteHostUpdateRequestSeq(connectionKey, requestSeq);
    void clientForServer(server)
      .checkHostUpdate()
      .then((update) => {
        if (remoteHostUpdateRequestSeq(connectionKey) !== requestSeq) return;
        set((state) => withHostUpdate(state, connectionKey, update));
      })
      .catch(() => undefined);
  };

  return {
    setRemoteServerFailure,
    reportRemoteServerError,
    persistAccessToken,
    restoreStoredCredentials,
    clientForServer,
    requireClient,
    directImagesFor,
    withClient,
    disposeSessionRenewal,
    checkHostUpdateInBackground,
  };
}

export type RemoteServerClientBindings = ReturnType<typeof createRemoteServerClientBindings>;

export type StartRemoteServerEventStream = (
  server: RemoteServerRecord,
  initialCapabilities?: TerminalConnectionCapabilities,
  options?: {
    readonly resyncInterestedThreads?: boolean;
    readonly deferInitialConnect?: boolean;
    readonly recoverTransport?: () => Promise<void>;
  },
) => Promise<void>;

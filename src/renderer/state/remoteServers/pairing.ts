import {
  PORACODE_REMOTE_PROTOCOL_VERSION,
  REMOTE_BROWSER_FORWARD_VERSION,
} from "@/shared/remote/protocol";
import { parsePairingCertFingerprint, parsePairingUrlParts } from "@/shared/remote/pairingUrl";
import type { StandaloneAttachInfo } from "@/shared/standaloneAttach";
import { msg } from "@lingui/core/macro";
import { filterKnownRemoteAccessScopes, REMOTE_OPERATOR_SCOPES } from "@/shared/remote";
import { REMOTE_MEMORY_CATALOG_VERSION } from "@/shared/memory";
import { hostSupportsAutomationOptions } from "@/shared/remote/protocol/core";
import { i18n } from "@/renderer/i18n/i18n";
import { readBridge } from "@/renderer/bridge";
import {
  environmentAdvertisesRuntimeHistoryNotices,
  noteRuntimeHistoryNoticesCapability,
} from "@/renderer/state/remote/historyNoticeCapability";
import {
  environmentAdvertisesBoundedCatalogChanges,
  noteBoundedCatalogChangesCapability,
} from "@/renderer/state/remote/boundedCatalogChangesCapability";
import {
  environmentAdvertisesProjectCommandResults,
  noteProjectCommandResultsCapability,
} from "@/renderer/state/remote/projectCommandResultsCapability";
import {
  environmentAdvertisesCatalogMutations,
  noteCatalogMutationsCapability,
} from "@/renderer/state/remote/catalogMutationsCapability";
import {
  environmentAdvertisesBulkThreadRemoval,
  noteBulkThreadRemovalCapability,
} from "@/renderer/state/remote/bulkThreadRemovalCapability";
import { forgetHistoryBaselines } from "@/renderer/state/historyBaselines";
import { purgeRecentHistoryForConnection } from "@/renderer/browser/recentHistoryCache";
import { refreshSlashCommandCatalogs } from "./slashCommandCatalogs";
import {
  beginBoundedCatalogAttempt,
  boundedCatalogRemovalMark,
  installBoundedCatalogShellPage,
  noteBoundedCatalogLegacy,
} from "./catalog/boundedCatalogController";
import { syncRemoteGitSummaries } from "./gitSummaries";
import { replaceCachedProjects } from "./projectCache";
import { syncRemoteGitStateSnapshot } from "./gitState";
import { syncRemoteAppRows } from "./appRows";
import { recordHostWorkspaces } from "./hostWorkspacePlacement";
import {
  bumpRemoteServerGeneration,
  clearRemoteThreadAppliedSeqs,
  setRemoteServerSnapshotSeq,
  remoteServerHostSession,
} from "./eventSocketRegistry";
import { syncDesktopBrowserBridgeClient } from "./browserBridge";
import {
  nextRemoteHostUpdateSequence,
  remoteHostUpdateReconnectSeq,
  setRemoteHostUpdateReconnectSeq,
} from "./connectionRefresh";
import { terminalCapabilitiesFromEnvironment } from "./terminalCapabilities";
import { disposeEnvironmentParentSession } from "./environmentSessions";
import { disposeDirectImageSession } from "./directImages";
import {
  acquireConnectionIncarnation,
  commitSharedCredential,
  connectionRefreshSubject,
  forgetRefreshTokenForSubject,
  ownsConnectionIncarnation,
  readSharedRefreshSlot,
  rememberRefreshToken,
} from "./refreshTokens";
import { SharedCredentialRefusedError } from "./sharedCredentials";
import { noteDesktopTokenCommitted } from "./tokenVault";
import type { SshConnectionConfig } from "@/shared/ssh";
import type {
  RemoteServerClientBindings,
  RemoteServersStoreApi,
  StartRemoteServerEventStream,
} from "./storeClient";
import type { RemoteServerRecord } from "./types";

/**
 * Standalone-attach session memo (in-memory only, never persisted): the
 * authenticated owner generation from main's HMAC-verified describe plus the
 * pairing-time check, and the desktopId paired from it. Genuine only at
 * describe+pairing: persisted bearers survive a same-root restart (the auth
 * store restores unexpired token hashes), so authentication alone never
 * proves continuous generation pin. No production reader enforces this memo
 * after pairing — continuous owner/epoch enforcement is a Gate 2 remainder.
 */
let standaloneOwnerGeneration: string | null = null;
let standaloneOwnerDesktopId: string | null = null;

export function getStandaloneOwnerGeneration(): string | null {
  return standaloneOwnerGeneration;
}

export function getStandaloneOwnerDesktopId(): string | null {
  return standaloneOwnerDesktopId;
}

export function __resetStandaloneOwnerForTest(): void {
  standaloneOwnerGeneration = null;
  standaloneOwnerDesktopId = null;
}

/**
 * Bounded shell-snapshot thread list (Gate 4 hazard #3): the client opts into
 * a first page plus cursor-paged continuations instead of transferring the
 * whole host list on every pair/refresh. 100 rows keeps each page response
 * inside the 64 KiB bound at realistic thread sizes (asserted by the
 * snapshots pagination acceptance test). Hosts without the capability ignore
 * the parameter and answer with the full list, which the client accepts.
 */
export const REMOTE_SHELL_THREAD_PAGE_LIMIT = 100;

export function normalizeEndpoint(raw: string): string {
  const trimmed = raw.trim();
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  // Normalize to an origin with a trailing slash so relative URLs resolve.
  return new URL(withScheme).toString();
}

/**
 * Gate 6 item 4.2: pinned server-certificate fingerprints, keyed by desktopId.
 * A pin is public data (a SHA-256 over the certificate the QR already
 * publishes), so localStorage beside the server records is the right custody.
 */
const CERT_PIN_STORAGE_KEY = "poracode.remoteServerCertPins";
const certPinsByDesktopId: Record<string, string> = (() => {
  try {
    const raw = localStorage.getItem(CERT_PIN_STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    if (parsed && typeof parsed === "object") {
      return Object.fromEntries(
        Object.entries(parsed as Record<string, unknown>).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string",
        ),
      );
    }
  } catch {
    // Corrupt pins degrade to "unpinned" — the platform TLS check still runs.
  }
  return {};
})();

function persistCertPins(): void {
  try {
    localStorage.setItem(CERT_PIN_STORAGE_KEY, JSON.stringify(certPinsByDesktopId));
  } catch {
    // Quota failures must not break pairing; the pin just stays memory-only.
  }
}

function rememberCertPin(desktopId: string, fingerprint: string): void {
  certPinsByDesktopId[desktopId] = fingerprint;
  persistCertPins();
}

export function forgetCertPin(desktopId: string): void {
  if (delete certPinsByDesktopId[desktopId]) persistCertPins();
}

export function certPinForDesktop(desktopId: string): string | undefined {
  return certPinsByDesktopId[desktopId];
}

/**
 * Gate 6 item 4.2: a scanned pairing value is either the bare credential or a
 * full pairing link that also carries the server's `#fp=sha256:<hex>`
 * certificate-fingerprint assertion. Returns both, whichever shape arrived.
 */
function splitPairingCredential(value: string): {
  readonly credential: string;
  readonly certFingerprint?: string;
} {
  const trimmed = value.trim();
  const parts = parsePairingUrlParts(trimmed);
  const certFingerprint = parsePairingCertFingerprint(trimmed) ?? undefined;
  return {
    credential: parts?.token ?? trimmed,
    ...(certFingerprint ? { certFingerprint } : {}),
  };
}

export interface PairingActionDeps extends RemoteServersStoreApi {
  readonly persistPairing: (server: RemoteServerRecord) => Promise<void>;
  readonly setRemoteServerFailure: RemoteServerClientBindings["setRemoteServerFailure"];
  readonly checkHostUpdateInBackground: RemoteServerClientBindings["checkHostUpdateInBackground"];
  readonly startRemoteServerEventStream: StartRemoteServerEventStream;
  readonly closeRemoteServerEventSocket: (desktopId: string) => void;
}

export function createPairingActions(deps: PairingActionDeps) {
  const {
    set,
    get,
    setRemoteServerFailure,
    checkHostUpdateInBackground,
    startRemoteServerEventStream,
    closeRemoteServerEventSocket,
    persistPairing,
  } = deps;

  const pairAtEndpoint = async (input: {
    endpoint: string;
    token: string;
    transport: NonNullable<RemoteServerRecord["transport"]>;
    /** Gate 6 item 4.2: the `#fp=` certificate assertion carried by the
     * scanned pairing link, when present. The client refuses a mismatch
     * before the one-time credential is spent. */
    certFingerprint?: string;
  }): Promise<RemoteServerRecord> => {
    const normalized = normalizeEndpoint(input.endpoint);
    const factory = get().clientFactory;
    const tokenResult = await factory(normalized).exchangePairingCredential({
      credential: input.token,
      // Gate 6 item 4.3 (S2): pairings carry scopes. This client requests
      // the operator preset by name (the pairing credential remains the
      // ceiling — the exchange rejects requests beyond it). A read-only
      // device UI would request REMOTE_VIEWER_SCOPES instead.
      scopes: REMOTE_OPERATOR_SCOPES,
      client: { label: "Poracode Desktop", deviceType: "desktop" },
      ...(input.certFingerprint ? { certFingerprint: input.certFingerprint } : {}),
    });
    const client = factory(normalized, tokenResult.accessToken);
    if (input.certFingerprint) client.setCertFingerprintPin(input.certFingerprint);
    const removalMark = boundedCatalogRemovalMark();
    const [environment, shell, agentStatuses, hostCapabilities] = await Promise.all([
      client.environment(),
      client.boundedShellSnapshot({
        order: "manual",
        threadLimit: REMOTE_SHELL_THREAD_PAGE_LIMIT,
        summaries: false,
      }),
      client
        .agentStatuses({ omitSlashCommands: true })
        .then((statuses) =>
          refreshSlashCommandCatalogs(normalized, statuses, (kind) =>
            client.agentSlashCommands(kind).then((result) => result.commands),
          ),
        ),
      client.describeHost().catch(() => undefined),
    ]);
    const snapshot =
      shell.negotiation === "bounded"
        ? shell.page
        : await client.snapshot({ threadListPageLimit: REMOTE_SHELL_THREAD_PAGE_LIMIT });
    // v2 connection key: direct/ssh records keep `connectionId === desktopId`,
    // so persisted vault keys, pins, and projections stay byte-identical.
    const connectionId = environment.desktopId;
    recordHostWorkspaces(connectionId, snapshot.workspaces);
    // B1: negotiate the durable-notice capability from the same descriptor the
    // record is built from (process-local; re-proven on every reconnect).
    noteRuntimeHistoryNoticesCapability(
      connectionId,
      environmentAdvertisesRuntimeHistoryNotices(environment),
    );
    // Same per-connection descriptor facts for the bounded notification
    // declaration and the bounded project-command result mode.
    noteBoundedCatalogChangesCapability(
      connectionId,
      environmentAdvertisesBoundedCatalogChanges(environment),
    );
    noteProjectCommandResultsCapability(
      connectionId,
      environmentAdvertisesProjectCommandResults(environment),
    );
    noteBulkThreadRemovalCapability(
      connectionId,
      environmentAdvertisesBulkThreadRemoval(environment),
    );
    // Narrow catalog mutations (the paired sidebar's reorder intents) are the
    // same kind of per-connection descriptor fact: recorded at pairing so the
    // very first drag after pairing reaches a host that advertised them.
    noteCatalogMutationsCapability(
      connectionId,
      environmentAdvertisesCatalogMutations(environment),
    );
    // A pairing commit IS a new incarnation of this connection. Retire the
    // previous long-lived parent session and its credential fence BEFORE any
    // vault/record commit (direct, SSH, and standalone attach all commit
    // through here), so a delayed rotation from the old pairing can neither
    // resurrect its grant nor overwrite this one, and the new pin/token are
    // adopted by the next parent lookup.
    disposeEnvironmentParentSession(connectionId);
    disposeDirectImageSession(connectionId);
    const incarnation = acquireConnectionIncarnation(connectionId);
    const record: RemoteServerRecord = {
      ...(hostCapabilities ? { hostCapabilities } : {}),
      connectionId,
      desktopId: environment.desktopId,
      // Every fresh authorization gets its own cache identity.
      recentHistoryCacheId: crypto.randomUUID(),
      label: environment.label,
      remoteLabel: environment.label,
      endpoint: normalized,
      accessToken: tokenResult.accessToken,
      scopes: filterKnownRemoteAccessScopes(tokenResult.scopes),
      appVersion: environment.appVersion,
      browserForwardAvailable:
        environment.capabilities?.browserForward?.versions.includes(
          REMOTE_BROWSER_FORWARD_VERSION,
        ) ?? false,
      memoryCatalogAvailable:
        environment.capabilities?.memoryCatalog?.versions.includes(REMOTE_MEMORY_CATALOG_VERSION) ??
        false,
      automationOptionsAvailable: hostSupportsAutomationOptions(
        environment.capabilities?.automationOptions,
      ),
      ...(environment.platform ? { platform: environment.platform } : {}),
      ...(environment.hostMode ? { hostMode: environment.hostMode } : {}),
      transport: input.transport,
    };
    const pendingRuntime = {
      status: "connecting" as const,
      projects: snapshot.projects,
      threads: snapshot.threads,
      agentStatuses,
    };
    set((state) => ({ runtime: { ...state.runtime, [connectionId]: pendingRuntime } }));
    const rejectPairing = (): never => {
      const failure = new SharedCredentialRefusedError();
      if (ownsConnectionIncarnation(connectionId, incarnation)) {
        setRemoteServerFailure(connectionId, "error", failure.message);
      }
      throw failure;
    };
    // Commit both halves before publishing a successful pairing. A failed
    // vault write must not leave a green, memory-only connection which loses
    // its credentials when the installed PWA restarts. Existing vault slots
    // and legacy hosts without refresh grants keep the same format.
    const subject = connectionRefreshSubject(connectionId);
    // Re-pairing retires the old incarnation and must not wait for its
    // suspended refresh lock/encryption; its late commit is fenced by CAS.
    const previous = await readSharedRefreshSlot(subject);
    if (!ownsConnectionIncarnation(connectionId, incarnation)) return record;
    if (previous.status === "failed") rejectPairing();
    const outcome = await commitSharedCredential({
      subject,
      expected: previous.status === "ok" ? previous.refreshSlot : null,
      refreshToken: tokenResult.refreshToken,
      bearer: { connectionKey: connectionId, accessToken: tokenResult.accessToken },
      isCurrent: () => ownsConnectionIncarnation(connectionId, incarnation),
      supersedePendingWrites: true,
    });
    if (!ownsConnectionIncarnation(connectionId, incarnation)) return record;
    if (outcome !== "committed") rejectPairing();
    noteDesktopTokenCommitted(connectionId, tokenResult.accessToken);
    if (tokenResult.refreshToken) {
      rememberRefreshToken(connectionId, tokenResult.refreshToken);
    } else {
      forgetRefreshTokenForSubject(subject);
    }
    // Gate 6 item 4.2: pin the QR-asserted certificate fingerprint (TOFU
    // anchored by the link the desktop itself rendered) beside the server
    // record. Re-pairing with a fresh QR replaces the pin.
    if (input.certFingerprint) rememberCertPin(connectionId, input.certFingerprint);
    const reconnectSeq = nextRemoteHostUpdateSequence();
    setRemoteHostUpdateReconnectSeq(connectionId, reconnectSeq);
    closeRemoteServerEventSocket(connectionId);
    bumpRemoteServerGeneration(connectionId);
    // The new cache id already makes an earlier pairing's tail unreachable, so
    // the purge only reclaims it: a failed cleanup is never a leak, and pairing
    // must not wait on (or fail with) optional derived-cache I/O.
    void purgeRecentHistoryForConnection(connectionId);
    try {
      await persistPairing(record);
    } catch {
      if (!ownsConnectionIncarnation(connectionId, incarnation)) return record;
      rejectPairing();
    }
    if (!ownsConnectionIncarnation(connectionId, incarnation)) return record;
    if (remoteHostUpdateReconnectSeq(connectionId) !== reconnectSeq) return record;
    set((state) => ({
      servers: [...state.servers.filter((s) => s.connectionId !== connectionId), record],
      lastKnownProjects: replaceCachedProjects(
        state.lastKnownProjects,
        connectionId,
        snapshot.projects,
      ),
      runtime: {
        ...state.runtime,
        [connectionId]: pendingRuntime,
      },
    }));
    setRemoteServerSnapshotSeq(connectionId, snapshot.snapshotSeq, snapshot.snapshotEpoch);
    // Pairing overwrites the seq baseline; stale per-thread marks from a
    // previous pairing of the same host must not refuse this snapshot.
    clearRemoteThreadAppliedSeqs(connectionId);
    if (shell.negotiation === "bounded") {
      beginBoundedCatalogAttempt(connectionId);
      installBoundedCatalogShellPage(connectionId, shell.page, removalMark);
    } else {
      noteBoundedCatalogLegacy(connectionId);
      syncRemoteAppRows(connectionId, snapshot.projects, snapshot.threads);
    }
    if (snapshot.gitSummariesByThread) {
      syncRemoteGitSummaries(connectionId, snapshot.gitSummariesByThread);
    }
    if (snapshot.gitState) syncRemoteGitStateSnapshot(connectionId, snapshot.gitState);
    forgetHistoryBaselines(remoteServerHostSession(connectionId));
    syncDesktopBrowserBridgeClient(get());
    await startRemoteServerEventStream(record, terminalCapabilitiesFromEnvironment(environment));
    checkHostUpdateInBackground(record);
    return record;
  };

  return {
    pairServer: ({ endpoint, token }: { endpoint: string; token: string }) => {
      const { credential, certFingerprint } = splitPairingCredential(token);
      return pairAtEndpoint({
        endpoint,
        token: credential,
        transport: { kind: "direct" },
        ...(certFingerprint ? { certFingerprint } : {}),
      });
    },

    ensureStandaloneOwner: async (attach: StandaloneAttachInfo) => {
      if (attach.remoteProtocolVersion !== PORACODE_REMOTE_PROTOCOL_VERSION) {
        throw new Error("Invalid standalone attach configuration.");
      }
      const parts = parsePairingUrlParts(attach.pairingUrl);
      if (!parts) throw new Error("Invalid standalone attach configuration.");
      const attachFingerprint = parsePairingCertFingerprint(attach.pairingUrl) ?? undefined;
      const record = await pairAtEndpoint({
        endpoint: attach.endpoint,
        token: parts.token,
        transport: { kind: "direct" },
        ...(attachFingerprint ? { certFingerprint: attachFingerprint } : {}),
      });
      standaloneOwnerGeneration = attach.ownerGeneration;
      standaloneOwnerDesktopId = record.connectionId ?? record.desktopId;
      return record;
    },

    pairSshServer: async (connection: SshConnectionConfig) => {
      const launched = await readBridge().sshConnect({
        connection,
        issuePairingCredential: true,
      });
      if (!launched.pairingCredential) {
        await readBridge().sshDisconnect({ connectionId: connection.id });
        throw new Error(i18n._(msg`The remote server returned no pairing credential.`));
      }
      try {
        return await pairAtEndpoint({
          endpoint: launched.endpoint,
          token: launched.pairingCredential,
          transport: { kind: "ssh", connection },
        });
      } catch (error) {
        await readBridge().sshDisconnect({ connectionId: connection.id });
        throw error;
      }
    },
  };
}

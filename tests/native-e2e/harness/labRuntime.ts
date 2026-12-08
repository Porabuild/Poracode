import type { IncomingMessage } from "node:http";
import type { WebSocket } from "ws";
import type { CoverageLedger } from "./coverageLedger.ts";
import type { FaultEngine } from "./faultEngine.ts";
import type { LabAuthStore, AuthenticatedSession } from "./labAuth.ts";
import type { LabProcedureWorkspace } from "./contractFixtures.ts";
import type { LabLifecycleState } from "./lifecycleState.ts";
import type { LabRouteWorkspace } from "./routeFixtures.ts";
import type { ProtocolManifest } from "./manifest.ts";
import type { ReplayRing } from "./replayRing.ts";
import type { RemoteScope } from "./constants.ts";
import type { ObservationLedger } from "./observationLedger.ts";
import type { CrossHostReadRelayRegistration } from "../../../src/shared/contracts/appCrossHostThreadRead.ts";

export interface LabConnection {
  readonly ws: WebSocket;
  readonly socketId: string;
  readonly sessionId: string;
  readonly session: AuthenticatedSession;
  interests: ReadonlySet<string> | null;
  readonly terminalWatches: Set<string>;
  readonly pendingTerminalBaseline: Map<string, string>;
  browserWatching: boolean;
  gitStateInterests: readonly Record<string, unknown>[];
  /** True when the `/ws` upgrade opted into the desktop-internal stream
   * (`?desktopInternal=1`). The wire lab only admits loopback peers, which is
   * exactly the real server's admission gate, so the flag is honored as-is;
   * ordinary native clients never set it and never observe desktop frames. */
  desktopInternal: boolean;
  relayNonce?: string;
  relayRegistration?: CrossHostReadRelayRegistration;
}

export interface LabRuntime {
  readonly auth: LabAuthStore;
  readonly faults: FaultEngine;
  readonly ring: ReplayRing;
  readonly observationLedger: ObservationLedger;
  readonly ledger: CoverageLedger;
  readonly manifest: ProtocolManifest;
  readonly workspace: LabProcedureWorkspace;
  readonly lifecycle: LabLifecycleState;
  readonly routes: LabRouteWorkspace;
  readonly connections: Set<LabConnection>;
  readonly basePath: string;
  readonly httpBaseUrl: string;
  readonly wsBaseUrl: string;
  allocateConnectionIdentity(authSessionId: string): {
    readonly socketId: string;
    readonly sessionId: string;
  };
  /** Next monotonic cursor for the desktop-internal stream, independent of
   * the shared replayable `event` sequence (protocolFacts.desktopInternalStream). */
  allocateDesktopSeq(): number;
  environment(): Record<string, unknown>;
  publishEvent(event: Record<string, unknown>): number;
  send(ws: WebSocket, message: Record<string, unknown>): void;
  requireRouteAuth(
    req: IncomingMessage,
    url: URL,
    auth: string,
    scopes: readonly string[],
  ): AuthenticatedSession | null;
  bearerToken(req: IncomingMessage, url: URL): string;
  issuePairingCredential(scopes?: readonly RemoteScope[]): {
    credential: string;
    expiresAt: string;
  };
  consumePairingSecretFile(): void;
}

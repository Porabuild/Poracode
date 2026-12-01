import type { z } from "zod";
import type { RemoteAccessScope } from "../protocol";
import type { RemoteProcedureOwner } from "../procedures";
import type { QueryParameterCodec } from "./queryCodecs";
import type { RemoteRouteAudit } from "../auditKinds";

export type RemoteHttpMethod = "GET" | "POST" | "DELETE";

export type RemoteRouteAuth =
  | "public"
  | "pairing-token"
  | "bearer"
  | "bearer-or-query"
  | "forward-enter-token";

export type RemoteRequestBodyKind = "json" | "empty" | "raw-upload";

export type RemoteResponseWireKind =
  | "json"
  | "binary"
  | "empty"
  | "unit"
  | "redirect-html"
  | "procedure-result";

export type RemoteIdempotency =
  | "command-id-header"
  | "command-id-header-for-start-kind"
  | "command-id-header-unless-ensure-running"
  // The header is REQUIRED for the narrow catalog-mutation kinds
  // (`reorder` / `set-workspace` on the thread route; `reorder` /
  // `set-workspace` / `set-draft-config` on the project route): the host
  // refuses such a command without it before any effect, because a relative
  // move is only retry-safe under the caller's per-action id. Legacy kinds
  // keep their historical optional/non-receipted dispatch. Separately, on the
  // project route a request that declares the bounded result mode
  // (`x-poracode-project-command-result: bounded-v1` — a per-request header
  // not modeled by this descriptor) requires the id for EVERY kind, since the
  // receipt is then the only retry-safety identity; there too the missing-id
  // refusal happens before any effect.
  | "command-id-header-for-start-and-catalog-kinds"
  | "command-id-header-for-catalog-kinds";

/** Protocol-level compatibility for unknown object fields on the wire. */
export type RemoteProtocolUnknownFieldPolicy = "ignore" | "reject";

/**
 * Per-object Zod/JSON-Schema policy. Distinct from the protocol-level
 * `unknownObjectFields: ignore` compatibility knob.
 *
 * - `strip`: Zod default object — extra keys are dropped (forward-compatible).
 * - `reject`: `z.strict()` / `z.strictObject()` — extra keys fail validation.
 * - `passthrough`: `z.passthrough()` / `z.looseObject()` — extra keys kept.
 */
export type RemoteObjectUnknownFieldPolicy = "strip" | "reject" | "passthrough";

export interface RemoteHttpRequestContract {
  readonly bodyKind: RemoteRequestBodyKind;
  readonly jsonSchema?: z.ZodType;
  readonly querySchema?: z.ZodType;
  readonly pathSchema?: z.ZodType;
}

export interface RemoteHttpResponseContract {
  readonly wireKind: RemoteResponseWireKind;
  readonly status: number;
  readonly jsonSchema?: z.ZodType;
  /** Present when `wireKind` is `binary`. */
  readonly contentType?: string;
  /** Alternate status for the documented error page of redirect/html routes. */
  readonly errorStatus?: number;
  readonly errorBodyKind?: "html";
}

export interface RemoteHttpRouteContract {
  readonly id: string;
  readonly method: RemoteHttpMethod;
  readonly path: string;
  readonly auth: RemoteRouteAuth;
  readonly scopes: readonly RemoteAccessScope[];
  readonly scopeResolution?: "procedure-defined";
  readonly queryParameters?: readonly string[];
  readonly queryCodecs?: readonly QueryParameterCodec[];
  readonly pathParameters?: readonly string[];
  readonly legacy?: true;
  readonly idempotency?: RemoteIdempotency;
  /**
   * Host-only per-route writer-generation admission (protocol 13). Declared
   * exactly on the direct host-mutating routes; `true` requires the dispatcher
   * to refuse an authenticated request unless it carries
   * `x-poracode-protocol-version` with the exact current
   * `PORACODE_REMOTE_PROTOCOL_VERSION` string, before any effect. This is an
   * unshipped REQUIREMENT pending host admission qualification: this flag is
   * the declaration the future dispatcher reads; no host gate enforces it yet.
   * Auth-free, ticket/read-class, and GET routes never declare it, and the
   * generic `procedure-call` route does not either — its reads and writes are
   * to be admitted per resolved procedure scope, not per route. Not part of
   * the native wire IR: native clients declare the same generation through
   * their own ProtocolConstants mirror, and an unknown host ignores the header
   * harmlessly.
   */
  readonly requiresCurrentProtocol?: true;
  readonly request: RemoteHttpRequestContract;
  readonly response: RemoteHttpResponseContract;
  /** Host-side only; not part of the native wire IR. */
  readonly audit: RemoteRouteAudit;
}

export type RemoteProcedureResultKind = "json" | "omitted";

export interface RemoteProcedureContract {
  readonly name: string;
  readonly scope: RemoteAccessScope;
  readonly owner: RemoteProcedureOwner;
  readonly timeout?: "long";
  readonly retryableRead?: true;
  readonly requestSchema: z.ZodType;
  readonly resultKind: RemoteProcedureResultKind;
  readonly resultSchema: z.ZodType;
}

export interface RemoteContractInventory {
  readonly routes: number;
  readonly procedures: number;
  readonly voidProcedureResults: number;
  readonly jsonProcedureResults: number;
  readonly blockedProcedureResults: readonly string[];
  readonly webSocketClientMessages: number;
  readonly webSocketServerMessages: number;
  readonly replayableEventTypes: number;
  readonly runtimeEventTypes: number;
}

export interface RemoteContractRegistry {
  readonly contract: "poracode.remote";
  readonly protocolVersion: number;
  readonly bindingFormatVersion: number;
  readonly generatorVersion: number;
  readonly unknownObjectFields: RemoteProtocolUnknownFieldPolicy;
  readonly routes: readonly RemoteHttpRouteContract[];
  readonly procedures: readonly RemoteProcedureContract[];
  readonly inventory: RemoteContractInventory;
}

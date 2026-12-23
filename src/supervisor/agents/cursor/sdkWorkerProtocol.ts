import type { AgentCapability } from "@/shared/contracts";
import type {
  CursorSdkInteractionUpdate,
  CursorSdkMessage,
  CursorSdkRunResult,
} from "./sdkProtocol";
import type { CursorSdkPackageSource, CursorSdkPinHint } from "./sdkLoaderSupport";

/**
 * The SDK 1.5.0 shell chunk is additive. Version 8 workers already forward
 * unrecognized onDelta payloads, and older hosts ignore this new event type.
 *
 * Version 9 adds a package-only probe. An older worker would ignore the
 * flag and could make account requests with its inherited credentials.
 *
 * Version 8 adds `sdk.pinFallbackOnly` (so detection probes query active global
 * package managers before falling back to a recorded `pinnedRoot`) and optional
 * `CursorSdkWorkerError.sdk` metadata (so post-discovery auth/catalog errors
 * still report the newly discovered package version and root). A stale staged
 * worker would ignore `pinFallbackOnly` and omit `error.sdk`, staying pinned to
 * an outdated prefix after an update installs into a different active root.
 *
 * Version 7 adds `InitializeResult.sdkVersion` (reported from both discovered
 * and explicit-entry manifests) so the host knows whether the loaded SDK uses
 * inclusive `inputTokens` (`@cursor/sdk` 1.1.0–1.4.0+: `totalTokens = input +
 * output`, instead of adding cache reads/writes a second time). A stale staged
 * helper must fail the handshake rather than omit `sdkVersion` and miscount
 * cached turn usage.
 *
 * Version 6 adds the `summarize` RPC and the additive
 * `InitializeResult.supportsSummarize` capability flag (feature-detected on
 * the real agent handle, present on `@cursor/sdk` 1.2.0+). A stale staged
 * helper has no `summarize` implementation, so it must fail the handshake
 * rather than reject the unknown method at call time.
 *
 * Version 5 requires Windows long-path handling for the SDK's SQLite stores
 * and native Max Mode qualification: workers decorate the public
 * `ModelSelection.maxMode` field, the supported SDK window starts at 1.0.38
 * where the field is forwarded into the local request, and long store paths
 * are opened through a namespaced prefix. A stale staged helper still
 * qualifies through in-memory source patching, which the 1.0.38 executor
 * chunk rejects, and fails every local run.
 *
 * Version 4 requires local Max Mode compatibility, native steering, and the
 * SDK-provided state root after its FIPS-safe store migration. Pre-upgrade
 * staged workers cannot honor long-context selections or the new operations.
 *
 * Version 3 requires the worker's detached-cancellation handling: a staged
 * pre-fix helper can otherwise terminate a parent and all its subagents on
 * an SDK transport abort. Message shapes remain compatible with version 2.
 *
 * Version 2 added the additive `sdk.pinnedRoot` request field and
 * `packageRoot` probe result field: the host now hands the worker a previously
 * resolved installation to try before probing for one, and needs the absolute
 * root back to record it. Both ends ship in this app and the handshake
 * requires an exact version match, so a stale staged helper fails the boot
 * loudly instead of silently ignoring the new fields — that failure is what
 * gets it re-staged from current source (the SSH runtime bundle re-installs
 * whenever the built worker bytes change).
 */
export const CURSOR_SDK_WORKER_PROTOCOL_VERSION = 9;

export interface CursorSdkWorkerModelParameter {
  id: string;
  value: string;
}

export interface CursorSdkWorkerModelSelection {
  id: string;
  params?: CursorSdkWorkerModelParameter[];
  /** See `CursorSdkModelSelection.maxMode`; set by the worker, never the host. */
  maxMode?: boolean;
}

export interface CursorSdkWorkerModelParameterDefinition {
  id: string;
  displayName?: string;
  values: Array<{ value: string; displayName?: string }>;
}

export interface CursorSdkWorkerModelVariant {
  params: CursorSdkWorkerModelParameter[];
  displayName: string;
  description?: string;
  isDefault?: boolean;
}

export interface CursorSdkWorkerModel {
  id: string;
  displayName: string;
  description?: string;
  aliases?: string[];
  parameters?: CursorSdkWorkerModelParameterDefinition[];
  variants?: CursorSdkWorkerModelVariant[];
}

export interface CursorSdkWorkerProbeResult {
  /** Optional for existing v9 workers. Native discovery uses the same grouping as chat. */
  capabilities?: Partial<AgentCapability>;
  models: CursorSdkWorkerModel[];
  sdkVersion: string;
  source: CursorSdkPackageSource | "explicit-entry";
  /** Account the probed API key belongs to, from `Cursor.me()`. */
  authenticatedAs?: string;
  /**
   * Absolute directory of the resolved package, so the host can record it for
   * later probes. Absent when the worker loaded an explicit entry path rather
   * than discovering an installation.
   */
  packageRoot?: string;
}

export type CursorSdkWorkerMcpServer =
  | {
      type?: "stdio";
      command: string;
      args?: string[];
      env?: Record<string, string>;
      cwd?: string;
    }
  | {
      type?: "http" | "sse";
      url: string;
      headers?: Record<string, string>;
      auth?: {
        CLIENT_ID: string;
        CLIENT_SECRET?: string;
        scopes?: string[];
      };
    };

export type CursorSdkWorkerSettingSource = "project" | "user" | "team" | "mdm" | "plugins" | "all";

export interface CursorSdkWorkerLocalOptions {
  cwd: string | string[];
  settingSources?: CursorSdkWorkerSettingSource[];
  sandboxOptions?: { enabled: boolean };
  autoReview?: boolean;
  enableAgentRetries?: boolean;
}

/**
 * Serializable subset of Cursor's public AgentOptions.
 *
 * `local.customTools` is deliberately absent because it contains executable
 * callbacks and cannot cross a process boundary. Poracode exposes external
 * tools through serializable MCP server definitions instead.
 */
export interface CursorSdkWorkerAgentOptions {
  model?: CursorSdkWorkerModelSelection;
  name?: string;
  local: CursorSdkWorkerLocalOptions;
  mcpServers?: Record<string, CursorSdkWorkerMcpServer>;
  mode?: "agent" | "plan";
  agentId?: string;
  idempotencyKey?: string;
}

export type CursorSdkWorkerImage =
  | {
      url: string;
      dimension?: { width: number; height: number };
    }
  | {
      data: string;
      mimeType: string;
      dimension?: { width: number; height: number };
    };

export interface CursorSdkWorkerUserMessage {
  text: string;
  images?: CursorSdkWorkerImage[];
}

export interface CursorSdkWorkerSendOptions {
  model?: CursorSdkWorkerModelSelection;
  mcpServers?: Record<string, CursorSdkWorkerMcpServer>;
  mode?: "agent" | "plan";
  local?: { force?: boolean };
  idempotencyKey?: string;
}

export interface CursorSdkWorkerInitializeInput {
  /**
   * Normally omitted so the worker resolves SDK API-key aliases inside the target
   * environment. Useful for callers that already hold a scoped key.
   */
  apiKey?: string;
  resumeAgentId?: string;
  createOptions: CursorSdkWorkerAgentOptions;
}

export interface CursorSdkWorkerInitializeResult {
  agentId: string;
  model?: CursorSdkWorkerModelSelection;
  /** SDK-owned location; changed from MD5 to SHA-256 in 1.0.35. */
  stateRoot?: string;
  /** Fresh create found the deterministic local agent and resumed it instead. */
  recoveredExisting?: boolean;
  /** The agent handle exposes `summarize()` (`@cursor/sdk` 1.2.0+). */
  supportsSummarize?: boolean;
  /** Installed `@cursor/sdk` version when known from the package manifest. */
  sdkVersion?: string;
}

export interface CursorSdkWorkerStartInput {
  message: string | CursorSdkWorkerUserMessage;
  options?: CursorSdkWorkerSendOptions;
}

export interface CursorSdkWorkerStartResult {
  runId: string;
}

/**
 * Local-run steering outcomes forwarded across the worker boundary.
 * `@cursor/sdk` 1.4.0 widened `SteerAckOutcome` with `{ outcome: "queued"; run?: Run }`
 * for cloud runs; local `LocalRun.steer` continues returning only these two strings.
 */
export type CursorSdkWorkerSteerResult = "complete_delivered" | "revert_to_followup";

export interface CursorSdkWorkerAgentMessage {
  type: "user" | "assistant";
  uuid: string;
  agent_id: string;
  message: unknown;
}

export type CursorSdkWorkerResolvedMetadata = Pick<
  CursorSdkWorkerProbeResult,
  "sdkVersion" | "source" | "packageRoot"
>;

export interface CursorSdkWorkerError {
  name: string;
  message: string;
  code?: string;
  /**
   * Resolved package metadata when discovery and validation already succeeded
   * before an auth or catalog error occurred.
   */
  sdk?: CursorSdkWorkerResolvedMetadata;
}

export type CursorSdkWorkerEvent =
  | {
      type: "delta";
      requestId: string;
      runId: string;
      update: CursorSdkInteractionUpdate;
    }
  | {
      type: "message";
      requestId: string;
      runId: string;
      message: CursorSdkMessage;
    }
  | {
      type: "result";
      requestId: string;
      runId: string;
      result: CursorSdkRunResult;
    }
  | {
      type: "run-error";
      requestId: string;
      runId: string;
      error: CursorSdkWorkerError;
    };

export interface CursorSdkWorkerDiscovery {
  configuredPath?: string;
  /**
   * An installation the host already resolved and recorded, tried after every
   * freely re-derivable candidate and before the package-manager probes.
   * Keeps a working install resolvable when the package manager is not
   * reachable from this process' `PATH`.
   */
  pinnedRoot?: CursorSdkPinHint;
  /**
   * Try `pinnedRoot` only after global package-manager probes find nothing, so
   * detection/rediscovery picks up an install or update written to a different
   * active `npm`/`pnpm` global root.
   */
  pinFallbackOnly?: boolean;
  /**
   * Test/fast-path only. Normal callers let the worker discover the package
   * inside its own execution environment.
   */
  entryPath?: string;
  packageRoot?: string;
}

export interface CursorSdkWorkerInitializeParams extends CursorSdkWorkerInitializeInput {
  sdk: CursorSdkWorkerDiscovery;
}

export interface CursorSdkWorkerModelsListParams {
  /** Native discovery alone can refresh the host installation record. */
  nativeDiscovery?: true;
  installOnly?: true;
  apiKey?: string;
  sdk: CursorSdkWorkerDiscovery;
  projectCwd: string;
}

export type CursorSdkWorkerMethod =
  | "initialize"
  | "start"
  | "summarize"
  | "steer"
  | "cancel"
  | "reload"
  | "messages.list"
  | "models.list"
  | "dispose";

export type CursorSdkWorkerRequest =
  | CursorSdkWorkerRequestFor<"initialize", CursorSdkWorkerInitializeParams>
  | CursorSdkWorkerRequestFor<"start", CursorSdkWorkerStartInput>
  | CursorSdkWorkerRequestFor<"summarize", Record<string, never>>
  | CursorSdkWorkerRequestFor<"steer", { runId: string; text: string }>
  | CursorSdkWorkerRequestFor<"cancel", { runId?: string }>
  | CursorSdkWorkerRequestFor<"reload", Record<string, never>>
  | CursorSdkWorkerRequestFor<"messages.list", { limit?: number; offset?: number }>
  | CursorSdkWorkerRequestFor<"models.list", CursorSdkWorkerModelsListParams>
  | CursorSdkWorkerRequestFor<"dispose", Record<string, never>>;

interface CursorSdkWorkerRequestFor<Method extends CursorSdkWorkerMethod, Params> {
  type: "request";
  id: string;
  method: Method;
  params: Params;
}

export type CursorSdkWorkerWireMessage =
  | {
      type: "ready";
      protocolVersion: typeof CURSOR_SDK_WORKER_PROTOCOL_VERSION;
    }
  | {
      type: "response";
      id: string;
      ok: true;
      result: unknown;
    }
  | {
      type: "response";
      id: string;
      ok: false;
      error: CursorSdkWorkerError;
    }
  | {
      type: "event";
      event: CursorSdkWorkerEvent;
    };

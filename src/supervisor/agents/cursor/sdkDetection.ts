import { authStateForPresentation, capabilitiesForPresentation } from "@/shared/agentSelection";
import {
  agentCapabilitySchema,
  type AgentRuntimeVariant,
  type AgentStatus,
  type AuthState,
} from "@/shared/contracts";
import { assertAgentLaunchAllowed } from "@/supervisor/agentLaunchGuard";
import { detectProbeLocation, type AgentEnvContext } from "../base";
import {
  forgetCursorSdkInstallPin,
  readCursorSdkInstallPin,
  recordCursorSdkInstallPin,
  shouldRecordCursorSdkInstall,
} from "./sdkInstallPin";
import type { GrokSdkCredentials } from "./sdkCredentials";
import { cursorSdkGuiCapabilities, type CursorSdkModel } from "./sdkModels";
import { CURSOR_SDK_SESSION_PREFIX } from "./structuredRuntime";
import {
  CursorSdkWorkerRpcError,
  spawnCursorSdkWorker,
  type CursorSdkWorkerClient,
  type CursorSdkWorkerSpawnOptions,
} from "./sdkWorkerClient";

const NOT_INSTALLED_CODES = new Set([
  "configured_path_invalid",
  "module_api_incompatible",
  "module_load_failed",
  "node_incompatible",
  "package_invalid",
  "package_missing",
  "platform_helper_incompatible",
  "platform_helper_missing",
  "platform_unsupported",
  "version_incompatible",
]);

const MISSING_AUTH_CODES = new Set([
  "auth_invalid",
  "auth_missing",
  "401",
  "403",
  "unauthenticated",
  "bad_api_key",
  "bad_user_api_key",
]);

export interface CursorSdkRuntimeProbe {
  installed: boolean;
  authState: AuthState;
  models: CursorSdkModel[];
  version?: string;
  source?: string;
  diagnosticCode?: string;
  diagnosticMessage?: string;
  authenticatedAs?: string;
}

export interface CursorSdkDetectionDependencies {
  spawnWorker?(
    options: CursorSdkWorkerSpawnOptions,
  ): Promise<
    Pick<CursorSdkWorkerClient, "probe" | "dispose"> &
      Partial<Pick<CursorSdkWorkerClient, "terminate">>
  >;
}

/** Publish both structured lanes using the CLI/ACP provider's public identity. */
export function applyGrokSdkProbe(
  cliStatus: AgentStatus,
  sdkProbe: CursorSdkRuntimeProbe,
): AgentStatus {
  const {
    loginCommand,
    loginCommandDisplay,
    authMethods,
    preferTerminalLogin,
    authLogoutSupported,
  } = cliStatus;
  const { presentationCapabilities: _nested, ...acpSurface } = capabilitiesForPresentation(
    cliStatus.capabilities,
    "gui",
  );
  const cliModes = cliStatus.capabilities.presentationModes ?? [
    cliStatus.capabilities.presentationMode,
  ];
  const acpInstalled = cliStatus.installed && cliModes.includes("gui");
  const acp: AgentRuntimeVariant = {
    installed: acpInstalled,
    authState: authStateForPresentation(cliStatus, "gui"),
    presentationMode: "gui",
    authUsesProviderLogin: cliStatus.presentationAuthUsesProviderLogin?.gui !== false,
    capabilities: {
      ...acpSurface,
      runtimeLabel: "ACP",
      presentationMode: "gui",
      presentationModes: ["gui"],
    },
    ...(cliStatus.version ? { version: cliStatus.version } : {}),
    ...(cliStatus.providerMetadata ? { providerMetadata: cliStatus.providerMetadata } : {}),
    ...(loginCommand !== undefined ? { loginCommand } : {}),
    ...(loginCommandDisplay !== undefined ? { loginCommandDisplay } : {}),
    ...(authMethods !== undefined ? { authMethods } : {}),
    ...(preferTerminalLogin !== undefined ? { preferTerminalLogin } : {}),
    ...(authLogoutSupported !== undefined ? { authLogoutSupported } : {}),
  };
  const sdk: AgentRuntimeVariant = {
    installed: sdkProbe.installed,
    authState: sdkProbe.authState,
    presentationMode: "gui",
    authUsesProviderLogin: false,
    capabilities: agentCapabilitySchema.parse({
      ...cursorSdkGuiCapabilities(sdkProbe.models),
      presentationModes: ["gui"],
      supportsOneShot: false,
      mcpScope: { gui: "always" },
    }),
    ...(sdkProbe.version ? { version: sdkProbe.version } : {}),
    ...(sdkProbe.source ? { installationSource: sdkProbe.source } : {}),
    ...(sdkProbe.authenticatedAs
      ? { providerMetadata: { authenticatedAs: sdkProbe.authenticatedAs } }
      : {}),
  };
  const defaultGui = acpInstalled ? acp : sdk;
  const presentationModes = new Set(cliStatus.installed ? cliModes : []);
  if (sdk.installed && sdk.authState === "authenticated") presentationModes.add("gui");
  const rootCapabilities = cliStatus.installed ? cliStatus.capabilities : defaultGui.capabilities;
  return {
    ...cliStatus,
    installed: cliStatus.installed || sdk.installed,
    authState: cliStatus.installed ? cliStatus.authState : sdk.authState,
    capabilities: {
      ...rootCapabilities,
      presentationModes: [...presentationModes],
      presentationCapabilities: {
        ...cliStatus.capabilities.presentationCapabilities,
        gui: defaultGui.capabilities,
      },
    },
    presentationAuthStates: {
      ...cliStatus.presentationAuthStates,
      ...(cliStatus.installed && cliModes.includes("terminal")
        ? { terminal: authStateForPresentation(cliStatus, "terminal") }
        : {}),
      gui: defaultGui.authState,
    },
    presentationAuthUsesProviderLogin: {
      ...cliStatus.presentationAuthUsesProviderLogin,
      gui: defaultGui.authUsesProviderLogin,
    },
    runtimeVariants: { acp, sdk },
    sessionRuntimeRouting: {
      prefixes: { [CURSOR_SDK_SESSION_PREFIX]: "sdk" },
      fallbackRuntime: "acp",
    },
  };
}

/** Probe a Grok SDK lane without lending the base credential to a profile. */
export async function probeGrokSdkRuntime(
  ctx: AgentEnvContext | undefined,
  credentials: GrokSdkCredentials = { kind: "base" },
  dependencies: CursorSdkDetectionDependencies = {},
): Promise<CursorSdkRuntimeProbe> {
  if (credentials.kind === "base") return probeCursorSdkRuntime(ctx, dependencies);
  const apiKey = credentials.apiKey?.trim();
  return apiKey
    ? probeCursorSdkRuntime(ctx, dependencies, apiKey)
    : probeCursorSdkRuntime(ctx, dependencies, undefined, true);
}

/**
 * Probe the external SDK from the environment where it will actually run.
 *
 * This is intentionally worker-backed even on the native host: importing the
 * SDK into the supervisor would run its local agent loop in the app process,
 * and importing a Linux optional package from Windows is impossible for WSL.
 */
export async function probeCursorSdkRuntime(
  ctx: AgentEnvContext | undefined,
  dependencies: CursorSdkDetectionDependencies = {},
  explicitApiKey?: string,
  installOnly?: true,
): Promise<CursorSdkRuntimeProbe> {
  const projectLocation = detectProbeLocation(ctx);
  // Read once, before the probe: the same record both steers discovery inside
  // the worker and backs the reported state if the probe never reaches one.
  // The record describes this host's native environment only — a root valid
  // here says nothing about a WSL distro and vice versa, and detection probes
  // both in one process. WSL workers resolve inside their own login shell, so
  // those probes never read, record, or drop the shared record.
  const pinsApply = projectLocation.kind !== "wsl";
  const recordedInstall = pinsApply ? readCursorSdkInstallPin() : undefined;
  const configuredApiKey =
    explicitApiKey?.trim() ||
    (typeof ctx?.agentSettings?.sdkApiKey === "string" ? ctx.agentSettings.sdkApiKey.trim() : "");
  let worker:
    | (Pick<CursorSdkWorkerClient, "probe" | "dispose"> &
        Partial<Pick<CursorSdkWorkerClient, "terminate">>)
    | undefined;
  const abortProbe = () => worker?.terminate?.();
  ctx?.signal?.addEventListener("abort", abortProbe, { once: true });
  try {
    ctx?.signal?.throwIfAborted();
    // Mock-QA enforcement: the worker runs the real Cursor SDK (account and
    // model-catalog requests), so mock sessions refuse it; the probe reports
    // an unavailable runtime like any other worker boot failure.
    assertAgentLaunchAllowed("session-probe");
    worker = await (dependencies.spawnWorker ?? spawnCursorSdkWorker)({
      projectLocation,
      ...(recordedInstall ? { pinnedRoot: recordedInstall, pinFallbackOnly: true } : {}),
    });
    ctx?.signal?.throwIfAborted();
    const result = installOnly
      ? await worker.probe(undefined, true)
      : await worker.probe(configuredApiKey || undefined);
    // Recording where this resolved to lets session launches skip subprocess
    // package-manager probes and gives later detection passes a fallback if
    // `npm`/`pnpm` disappear from PATH. Only PATH-dependent sources are
    // recorded: anything re-derivable for free would freeze a stale copy ahead
    // of fresher installs. A WSL probe never records — its root is not a path
    // this host can use.
    if (pinsApply && result.packageRoot && shouldRecordCursorSdkInstall(result.source)) {
      recordCursorSdkInstallPin({
        packageRoot: result.packageRoot,
        source: result.source,
        version: result.sdkVersion,
      });
    }
    return {
      installed: true,
      authState: installOnly ? "missing" : "authenticated",
      models: installOnly ? [] : result.models,
      ...(installOnly ? { diagnosticCode: "auth_missing" } : {}),
      version: result.sdkVersion,
      source: result.source,
      ...(!installOnly && result.authenticatedAs
        ? { authenticatedAs: result.authenticatedAs }
        : {}),
    };
  } catch (error) {
    const code = cursorSdkProbeErrorCode(error);
    const normalizedCode = code?.toLowerCase();
    if (normalizedCode === "package_missing" && pinsApply) forgetCursorSdkInstallPin();
    if (normalizedCode && NOT_INSTALLED_CODES.has(normalizedCode)) {
      return {
        installed: false,
        authState: "unknown",
        models: [],
        ...(code ? { diagnosticCode: code } : {}),
        diagnosticMessage: cursorSdkProbeErrorMessage(error),
      };
    }
    const resolvedSdk = error instanceof CursorSdkWorkerRpcError ? error.sdk : undefined;
    if (resolvedSdk) {
      if (
        pinsApply &&
        resolvedSdk.packageRoot &&
        shouldRecordCursorSdkInstall(resolvedSdk.source)
      ) {
        recordCursorSdkInstallPin({
          packageRoot: resolvedSdk.packageRoot,
          source: resolvedSdk.source,
          version: resolvedSdk.sdkVersion,
        });
      }
      return {
        installed: true,
        authState: normalizedCode && MISSING_AUTH_CODES.has(normalizedCode) ? "missing" : "unknown",
        models: [],
        version: resolvedSdk.sdkVersion,
        source: resolvedSdk.source,
        ...(code ? { diagnosticCode: code } : {}),
        diagnosticMessage: cursorSdkProbeErrorMessage(error),
      };
    }
    // No verdict was reached about the package: the helper never booted, the
    // host environment was rejected, or an account request failed. None of that
    // says the installation is gone, so a recorded one keeps reporting as
    // installed instead of erasing an install the user can still use. An auth
    // failure is still an auth failure, and keeps its own auth state.
    if (recordedInstall) {
      return {
        installed: true,
        authState: normalizedCode && MISSING_AUTH_CODES.has(normalizedCode) ? "missing" : "unknown",
        models: [],
        version: recordedInstall.version,
        source: recordedInstall.source,
        ...(code ? { diagnosticCode: code } : {}),
        diagnosticMessage: cursorSdkProbeErrorMessage(error),
      };
    }
    return {
      // Once the helper booted, an unclassified failure is normally the
      // account catalog request (network/service), not package discovery.
      // Loader failures have stable codes and are classified above.
      installed: normalizedCode ? !NOT_INSTALLED_CODES.has(normalizedCode) : worker !== undefined,
      authState: normalizedCode && MISSING_AUTH_CODES.has(normalizedCode) ? "missing" : "unknown",
      models: [],
      ...(code ? { diagnosticCode: code } : {}),
      diagnosticMessage: cursorSdkProbeErrorMessage(error),
    };
  } finally {
    ctx?.signal?.removeEventListener("abort", abortProbe);
    await worker?.dispose().catch(() => undefined);
  }
}

function cursorSdkProbeErrorCode(error: unknown): string | undefined {
  if (error instanceof CursorSdkWorkerRpcError) return error.code;
  if (error && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" || typeof code === "number") return String(code);
  }
  return undefined;
}

function cursorSdkProbeErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  return "The Grok Build SDK runtime probe failed.";
}

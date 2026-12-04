import {
  THREAD_RUNTIME_SELECTION_UNSUPPORTED_CODE,
  hasExplicitThreadRuntimeSelection,
} from "@/shared/remote/protocol";
import {
  normalizeProviderRuntimeSelection,
  type ProviderRuntimeSelection,
} from "@/shared/providerRuntimeSelection";
import { RemoteHttpError } from "../auth";

/** The versioned routes and the plain V15 routes must never alias on old hosts. */
export function requireThreadRuntimeSelectionRoute(
  payload: unknown,
  versionedRoute: boolean,
): void {
  if (hasExplicitThreadRuntimeSelection(payload) === versionedRoute) return;
  throw new RemoteHttpError(
    THREAD_RUNTIME_SELECTION_UNSUPPORTED_CODE,
    versionedRoute
      ? "This launch requires an explicit runtime selection."
      : "Use the versioned thread runtime route for an explicit runtime selection.",
    400,
  );
}

/** Reopen is a desired-state operation, with no authority to choose a new runtime. */
export function assertOwnedThreadReopenRuntime(
  requested: ProviderRuntimeSelection,
  saved: ProviderRuntimeSelection | null | undefined,
): void {
  const owned = saved && normalizeProviderRuntimeSelection(saved);
  if (
    owned?.agentKind === requested.agentKind &&
    owned.config.runtimeVariant === requested.config.runtimeVariant
  )
    return;
  throw new RemoteHttpError(
    "unsupported_runtime_selection",
    "The selected runtime does not match the saved thread. Start a new thread to select a runtime.",
    409,
  );
}

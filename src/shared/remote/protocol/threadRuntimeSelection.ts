import { CREW_BINDING_RUNTIME_VERSION, CREW_BINDING_VERSION } from "../../crew";

export const REMOTE_THREAD_RUNTIME_SELECTION_VERSION = 1 as const;

// V15 hosts do not recognize these paths. Even if the host changes after
// discovery, an explicit runtime start cannot fall through to a legacy parser
// that strips the selection and then launches the default runtime.
const prefix = `/api/v${REMOTE_THREAD_RUNTIME_SELECTION_VERSION}/thread-runtime`;
export const REMOTE_RUNTIME_START_PATH = `${prefix}/start`;
export const REMOTE_RUNTIME_COMMAND_PATH = `${prefix}/{threadId}/command`;
export const REMOTE_RUNTIME_PROCEDURE_PATH = `${prefix}/procedure`;

export function isRemoteThreadRuntimeSelectionPath(path: string): boolean {
  return path.startsWith(`${prefix}/`);
}

export function hostSupportsThreadRuntimeSelection(
  capability: { readonly versions: readonly number[] } | undefined,
): boolean {
  return capability?.versions.includes(REMOTE_THREAD_RUNTIME_SELECTION_VERSION) === true;
}

export function hasExplicitThreadRuntimeSelection(payload: unknown): boolean {
  if (!payload || typeof payload !== "object" || !("config" in payload)) return false;
  const { config } = payload;
  if (!config || typeof config !== "object") return false;
  if ("runtimeVariant" in config && config.runtimeVariant !== undefined) return true;
  const crew = "crew" in config ? config.crew : undefined;
  // Versions 2 and 3 can pin runtime variants; version 3 only adds size limits.
  return (
    !!crew &&
    typeof crew === "object" &&
    "version" in crew &&
    typeof crew.version === "number" &&
    crew.version >= CREW_BINDING_RUNTIME_VERSION &&
    crew.version <= CREW_BINDING_VERSION
  );
}

export function isThreadRuntimeLaunchProcedure(procedure: string): boolean {
  return procedure === "startThread" || procedure === "ensureThreadRunning";
}

export const THREAD_RUNTIME_SELECTION_UNSUPPORTED_CODE = "thread_runtime_selection_unsupported";
export const THREAD_RUNTIME_SELECTION_UNSUPPORTED_MESSAGE =
  "This host does not support selecting a thread runtime. Update the host and try again.";

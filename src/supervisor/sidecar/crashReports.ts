import { initializeSupervisorSentry } from "../diagnostics/sentry";

/**
 * Starts crash reporting for the data root the host names. Without one there
 * is no consent to read, so nothing is reported.
 */
export function startSidecarCrashReports(env: NodeJS.ProcessEnv): boolean {
  const baseDir = env.PORACODE_SIDECAR_DATA_DIR;
  const appVersion = env.PORACODE_SIDECAR_APP_VERSION ?? env.PORACODE_APP_VERSION ?? "dev";
  // Provider CLIs inherit this environment and have no use for either.
  delete env.PORACODE_SIDECAR_DATA_DIR;
  delete env.PORACODE_SIDECAR_APP_VERSION;
  if (!baseDir) return false;
  return initializeSupervisorSentry({
    baseDir,
    appVersion,
    isDev: env.PORACODE_IS_DEV === "1" || Boolean(env.VITE_DEV_SERVER_URL),
  });
}

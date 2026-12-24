import { captureSupervisorException, flushSupervisorSentry } from "../diagnostics/sentry";
import { startSidecarCrashReports } from "./crashReports";
import { createProductionSidecarDriver } from "./productionDriver";
import { runSidecarLoop } from "./sidecarEntry";

const crashReports = startSidecarCrashReports(process.env);

async function main(): Promise<void> {
  // Keep stdout reserved exclusively for NDJSON sidecar protocol frames so
  // provider libraries or warnings never corrupt host-sidecar framing.
  console.log = console.error;
  console.info = console.error;
  console.debug = console.error;

  const result = await runSidecarLoop(
    process.stdin,
    process.stdout,
    createProductionSidecarDriver(),
  );
  process.exitCode = result.reason === "fatal" ? 1 : 0;
  if (crashReports) await flushSupervisorSentry();
}

main().catch((error: unknown) => {
  captureSupervisorException(error, { "poracode.feature_area": "supervisor" });
  if (crashReports) void flushSupervisorSentry();
  const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
  process.stderr.write(`poracode-sidecar fatal error: ${message}\n`);
  process.exitCode = 1;
});

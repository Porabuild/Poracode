// Zero-client continuity drill child backed onto the real `poracode-hostd`
// daemon (`--serve --host-control --profile-namespace <ns>`).
// Forked by `zeroClientContinuity.test.ts`; not a vitest file.
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { callHostControl } from "@/shared/hostOwnership/hostControlClient";
import { resolveHostRootPaths } from "@/shared/hostOwnership/hostRootPaths";
import { createMigratedTestDb, startTestHostd } from "../../fixtures/hostdTestFixture";

const profileNamespace: string = process.argv[2] ?? "";
const effectMarker: string = process.argv[3] ?? "";
if (!profileNamespace || !effectMarker) {
  throw new Error("usage: zeroClientOwnerChild.ts <profileNamespace> <effectMarkerPath>");
}

async function serve(): Promise<void> {
  const paths = resolveHostRootPaths(profileNamespace);
  const dbPath = join(paths.dataRoot, "state.sqlite");
  const hostd = await startTestHostd({
    dataRoot: paths.dataRoot,
    dbPath,
    hostControl: true,
    mintPairingToken: false,
    extraArgs: ["--profile-namespace", paths.profileNamespace],
  });
  createMigratedTestDb(dbPath).close();

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await hostd.dispose();
    process.exit(0);
  };
  process.on("message", (message: unknown) => {
    if (
      message &&
      typeof message === "object" &&
      (message as { type?: string }).type === "shutdown"
    )
      void shutdown();
  });
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
  process.on("disconnect", () => void shutdown());

  process.send?.({
    type: "ready",
    ownerGeneration: hostd.ownerGeneration,
    profileNamespace: paths.profileNamespace,
    dataRoot: paths.dataRoot,
  });

  // Exercise a zero-client durable settings mutation through `poracode-hostd`'s
  // own `HostControlServer` -> `HostAdminService` -> `SettingsAuthority`.
  await callHostControl(paths, "admin", {
    expectedGeneration: hostd.ownerGeneration,
    payload: {
      adminVersion: 16,
      command: {
        action: "custom-providers",
        command: {
          version: 1,
          action: "add",
          id: "zero-client-probe",
          displayName: "Zero Client Probe",
          definition: { binary: "/bin/echo", cwd: "project", authMode: "none" },
        },
      },
    } as never,
  });
  appendFileSync(effectMarker, `${new Date().toISOString()} zero-client-effect\n`);
}

serve().catch((error: unknown) => {
  console.error("[poracode-zero-client] failed to start:", error);
  process.exit(1);
});

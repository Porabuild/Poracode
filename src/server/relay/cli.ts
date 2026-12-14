import { installShutdown, reportFatalStartupError } from "../cliRuntime";
import {
  requireRelayBinary,
  spawnRustRelayServer,
  type RustRelayLaunchOptions,
} from "./rustRelayServer";
import { startNodePerformanceDiagnostics } from "@/shared/diagnostics/nodePerformanceDiagnostics";

const performanceDiagnostics = startNodePerformanceDiagnostics("relay");

/**
 * Standalone, self-hostable Poracode relay (docs/REMOTE_ARCHITECTURE.md, Phase
 * 5). Run it on a public host; Poracode servers behind NAT dial it and devices
 * reach them at `<publicBaseUrl>/s/<serverId>/`.
 *
 *   PORACODE_RELAY_HOST            bind host (default 0.0.0.0)
 *   PORACODE_RELAY_PORT            bind port (default 38990)
 *   PORACODE_RELAY_PUBLIC_BASE_URL public base advertised to hosts/devices
 *   PORACODE_RELAY_FORWARD_BASE_URL HTTPS origin with wildcard DNS/TLS for forwards
 *   PORACODE_RELAY_BIN             explicit poracode-relay binary
 */

function relayLaunchOptions(): RustRelayLaunchOptions {
  const port = Number(process.env.PORACODE_RELAY_PORT?.trim() || "38990");
  const forwardBaseUrl = process.env.PORACODE_RELAY_FORWARD_BASE_URL?.trim();
  return {
    host: process.env.PORACODE_RELAY_HOST?.trim() || "0.0.0.0",
    port: Number.isSafeInteger(port) ? port : 38990,
    ...(forwardBaseUrl ? { forwardBaseUrl } : {}),
  };
}

/**
 * Run the staged Rust relay as a child and mirror its lifecycle: signals drain
 * the child through `stop()`, and a child that exits on its own forwards its
 * exit code (a signal-terminated child exits 1).
 */
async function runRustRelay(binaryPath: string, options: RustRelayLaunchOptions): Promise<void> {
  const relay = await spawnRustRelayServer({ binaryPath, ...options });
  console.log("[poracode-relay] listening on port %d", relay.ready.port);
  console.log("[poracode-relay] public base:   %s", relay.ready.url);
  console.log("[poracode-relay] host control:  %s/host", relay.ready.url.replace(/^http/, "ws"));

  let stopping = false;
  const shutdown = installShutdown("[poracode-relay]", async () => {
    stopping = true;
    try {
      await relay.stop();
    } finally {
      await performanceDiagnostics?.stop();
    }
  });
  const exit = await relay.exited;
  if (stopping) return;
  shutdown.uninstall();
  await performanceDiagnostics?.stop();
  process.exit(exit.code ?? 1);
}

async function main(): Promise<void> {
  await runRustRelay(requireRelayBinary(), relayLaunchOptions());
}

main().catch(async (error) => {
  await performanceDiagnostics?.stop();
  reportFatalStartupError("[poracode-relay]", error);
});

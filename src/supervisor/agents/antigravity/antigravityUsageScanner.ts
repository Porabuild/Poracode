import type { UsageSnapshot } from "@poracode/agents-usage";
import type { AgentStatus, ProjectLocation } from "@/shared/contracts";
import { readAntigravityCliUsage } from "./antigravityCliUsage";

/**
 * Antigravity quota collection uses the vendor's supported CLI report:
 * `agy -p /usage --output-format json`. Chat requires agy 1.5.4+, so the CLI
 * lane (1.1.11+) is always present wherever Antigravity is usable. Internal
 * local language-server RPCs are deliberately not part of this scanner.
 */

export interface AntigravityUsageRuntime {
  status: AgentStatus;
}

export interface AntigravityUsageScannerDeps {
  getRuntime?(): Promise<AntigravityUsageRuntime | undefined>;
  readCliUsage?: typeof readAntigravityCliUsage;
  signal?: AbortSignal;
}

const defaultDeps: AntigravityUsageScannerDeps = {
  readCliUsage: readAntigravityCliUsage,
};

function unavailable(nowMs: number, status: UsageSnapshot["status"]): UsageSnapshot {
  return { providerId: "antigravity", status, windows: [], fetchedAt: nowMs };
}

function runtimeLocation(status: AgentStatus): ProjectLocation {
  if (status.envKind === "wsl" && status.envDistro) {
    return {
      kind: "wsl",
      distro: status.envDistro,
      linuxPath: "/tmp",
      uncPath: `\\\\wsl.localhost\\${status.envDistro}\\tmp`,
    };
  }
  if (isNativeWindows(status)) return { kind: "windows", path: process.cwd() };
  return { kind: "posix", path: process.cwd() };
}

function isNativeWindows(status: AgentStatus): boolean {
  return status.envKind === "windows" || (!status.envKind && process.platform === "win32");
}

function cliExecutable(status: AgentStatus): string | undefined {
  const variant = status.runtimeVariants?.cli;
  if (variant?.installed !== true || variant.authState !== "authenticated") return undefined;
  if (!status.executablePath) return undefined;
  // CLI detection auth is only the config-directory soft signal. Native
  // Windows browser suppression is unqualified, so never start the CLI there;
  // usage stays unavailable on that lane rather than risking a stray browser.
  if (isNativeWindows(status) && variant.authUsesProviderLogin) {
    return undefined;
  }
  return status.executablePath;
}

function isUsableSnapshot(snapshot: UsageSnapshot | undefined): snapshot is UsageSnapshot {
  return snapshot?.status === "ok" && snapshot.windows.length > 0;
}

/**
 * Collect Antigravity quota from the signed-in CLI's `/usage` printout — the
 * only supported quota source now that Chat is the built-in `agy acp` server,
 * which has no usage command of its own.
 */
export async function scanAntigravityUsage(
  nowMs: number,
  deps: Partial<AntigravityUsageScannerDeps> = {},
): Promise<UsageSnapshot> {
  const settings = { ...defaultDeps, ...deps };
  if (settings.signal?.aborted) return unavailable(nowMs, "error");

  const runtime = await settings.getRuntime?.().catch(() => undefined);
  let attemptedSupportedRead = false;
  if (runtime) {
    const location = runtimeLocation(runtime.status);
    const executable = cliExecutable(runtime.status);
    if (executable) {
      attemptedSupportedRead = true;
      const cli = await settings
        .readCliUsage?.(executable, location, nowMs, {
          ...(settings.signal ? { signal: settings.signal } : {}),
        })
        .catch(() => undefined);
      if (isUsableSnapshot(cli)) return cli;
    }
  }
  return unavailable(nowMs, attemptedSupportedRead ? "error" : "auth-missing");
}

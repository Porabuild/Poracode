import { readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ProjectLocation, ResolvedMcpServer } from "@/shared/contracts";
import { prepareAgentLocationEnvironment, readAgentCommandOutput } from "../base";
import { resolveAgentBinaryPath } from "../binaryResolver";
import { museDetectionSpec, museHelpSupportsConfigFlag } from "./detection";
import { buildMuseTerminalMcpLaunch } from "./mcpLaunch";

/**
 * Resolve the terminal binary once for both the contributor preflight and the
 * real launch. An unresolvable binary keeps the ordinary `muse` name (the
 * shell resolves it at spawn), and the Windows shim handling stays here so
 * the same executable is used everywhere.
 */
async function resolveMuseTerminalBinary(location: ProjectLocation): Promise<string> {
  let binary = resolveAgentBinaryPath(location, "muse") ?? "muse";
  if (location.kind === "windows" && /(?:^|[\\/])muse\.cmd$/i.test(binary)) {
    // The official shim forwards through PowerShell 5.1, which strips JSON
    // quotes. Follow its installed-version marker instead; no updater runs.
    const directory = dirname(binary);
    const version = await readFile(join(directory, ".muse-version"), "utf8").catch(() => "");
    if (/^\d+\.\d+\.\d+-R\d+(?:\.\d+)?$/.test(version.trim())) {
      const executable = join(directory, `muse-bin-${version.trim()}.exe`);
      if (
        await stat(executable).then(
          (file) => file.isFile(),
          () => false,
        )
      )
        binary = executable;
    }
  }
  return binary;
}

/**
 * Check the binary in the launch cwd, including WSL and project shell setup.
 * Discovery can finish in another target or still be refreshing a cached status;
 * rechecking at each process launch also handles an independently updated CLI.
 * The binary is resolved even without MCP servers: the contributor preflight
 * must probe the exact executable the launch will use.
 */
export async function buildMuseTerminalMcpForLocation(
  location: ProjectLocation,
  servers: readonly ResolvedMcpServer[],
) {
  await prepareAgentLocationEnvironment(location);
  const binary = await resolveMuseTerminalBinary(location);
  if (servers.length === 0) return { binary, ...buildMuseTerminalMcpLaunch([]) };
  const help = await readAgentCommandOutput(location, binary, ["--help"], {
    timeoutMs: 8_000,
    ...(museDetectionSpec.baseSpawnEnv ? { env: museDetectionSpec.baseSpawnEnv } : {}),
  }).catch(() => undefined);
  const supported = help?.ok && museHelpSupportsConfigFlag(`${help.stdout}\n${help.stderr}`);
  return { binary, ...buildMuseTerminalMcpLaunch(supported ? servers : []) };
}

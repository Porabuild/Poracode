import { join } from "node:path";
import type { ProjectLocation } from "@/shared/contracts";
import { stageLaunchFiles } from "../base/launchFiles";
import type { ClaudeMcpServerConfig } from "../userMcp";

export interface ClaudeMcpConfigFile {
  path: string;
  /**
   * Removes the file and its directory and resolves whether that succeeded;
   * never rejects. Concurrent calls share one removal, and a call after a
   * failed removal tries again.
   */
  dispose(): Promise<boolean>;
}

/**
 * Writes MCP servers to a private file for the CLI's `--mcp-config` flag. The
 * file keeps bearer headers and env values out of the process argv, where
 * `ps` would show them. It lives in a private launch directory (owner-only mode
 * on POSIX, an owner-only ACL on Windows). Callers pass a host location, not WSL:
 * the file's host path would not resolve inside a distro.
 */
export async function writeClaudeMcpConfigFile(
  location: ProjectLocation,
  servers: Record<string, ClaudeMcpServerConfig>,
): Promise<ClaudeMcpConfigFile> {
  const { directory, cleanup } = await stageLaunchFiles(location, "claude-mcp", {
    "mcp.json": JSON.stringify({ mcpServers: servers }),
  });
  let disposal: Promise<boolean> | undefined;
  const dispose = (): Promise<boolean> =>
    (disposal ??= Promise.resolve()
      .then(cleanup)
      .then(
        () => true,
        () => {
          disposal = undefined;
          return false;
        },
      ));
  return { path: join(directory, "mcp.json"), dispose };
}

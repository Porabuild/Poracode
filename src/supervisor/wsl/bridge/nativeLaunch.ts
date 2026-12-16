import type { ChildProcess } from "node:child_process";
import { spawnWslLineChild, type WslLineChildOpts } from "../wslChild";
import { stageWslexecHelper, type WslexecHelperOptions } from "../wslexec/helper";

export const NATIVE_BRIDGE_VERSION = "3.0.0";
export const NATIVE_BRIDGE_ARGS = ["--bridge-v1"] as const;

export interface NativeBridgeLaunchOptions extends WslexecHelperOptions {
  secret: string;
  protocolVersion: number;
  onLine: (line: string) => void;
  onError?: (error: Error) => void;
  browserMcpUrl?: string;
  browserMcpToken?: string;
  shouldCancel?: () => boolean;
  spawn?: (options: WslLineChildOpts) => ChildProcess;
}

/** Stage the static Linux helper and start the native WSL bridge process. */
export async function launchNativeBridge(
  distro: string,
  options: NativeBridgeLaunchOptions,
): Promise<ChildProcess | null> {
  const staged = await stageWslexecHelper(distro, options).catch(() => null);
  if (!staged || options.shouldCancel?.()) return null;

  const env: Record<string, string> = {
    PORACODE_HOOK_SECRET: options.secret,
    PORACODE_HOOK_PROTOCOL_VERSION: String(options.protocolVersion),
    ...(options.browserMcpUrl ? { PORACODE_BROWSER_MCP_URL: options.browserMcpUrl } : {}),
    ...(options.browserMcpToken ? { PORACODE_BROWSER_MCP_TOKEN: options.browserMcpToken } : {}),
  };
  const spawn = options.spawn ?? spawnWslLineChild;
  return spawn({
    distro,
    argv: [staged.linuxBinary, ...NATIVE_BRIDGE_ARGS],
    env,
    stderr: "ignore",
    stdin: "pipe",
    onLine: options.onLine,
    ...(options.onError ? { onError: options.onError } : {}),
  });
}

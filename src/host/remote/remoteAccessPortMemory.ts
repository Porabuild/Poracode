import { bindManagedHost } from "@/host/managedHost";
import { DEFAULT_REMOTE_ACCESS_PORT } from "./config";

/**
 * The remote-access port each bind host last served on, kept in the host data
 * root. Paired clients store the full endpoint, so a host that restarts on
 * another port leaves every paired client offline until it is re-paired.
 * Startup therefore prefers this port over the first free one in the range.
 *
 * Version 1 is the first shape. A missing or malformed file means no memory:
 * startup prefers the default port, which is where every host before this
 * file served unless that port was taken. A future-version file is read as
 * no memory and never overwritten, so a downgrade cannot clobber it.
 */
export const REMOTE_ACCESS_PORT_MEMORY_VERSION = 1;
export const REMOTE_ACCESS_PORT_MEMORY_FILE = "remote-access-port.json";

export async function preferredRemoteAccessPort(baseDir: string, host: string) {
  return (
    (await bindManagedHost(baseDir)<number | null>("host.remote.preferredPort", { host })) ??
    DEFAULT_REMOTE_ACCESS_PORT
  );
}
export async function rememberRemoteAccessPort(baseDir: string, host: string, port: number) {
  try {
    await bindManagedHost(baseDir)("host.remote.rememberPort", { host, port });
  } catch (error) {
    console.warn("[poracode] could not remember the remote access port:", error);
  }
}

/** The port a started server actually listens on, from its local base URL. */
export function listeningPortOf(localHttpBaseUrl: string): number | null {
  try {
    const port = Number(new URL(localHttpBaseUrl).port);
    return Number.isSafeInteger(port) && port > 0 ? port : null;
  } catch {
    return null;
  }
}

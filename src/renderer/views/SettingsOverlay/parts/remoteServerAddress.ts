import type { RemoteServerRecord } from "@/renderer/state/remoteServers/types";

/**
 * Short address for a saved connection: the SSH target, or the endpoint's host
 * ("http://172.16.21.25:49152/" → "172.16.21.25:49152"). Null for a host-owned
 * environment, whose loopback endpoint means nothing to the user.
 */
export function remoteServerAddress(server: RemoteServerRecord): string | null {
  if (server.transport?.kind === "environment") return null;
  if (server.transport?.kind === "ssh") return server.transport.connection.target;
  try {
    return new URL(server.endpoint).host;
  } catch {
    return "";
  }
}

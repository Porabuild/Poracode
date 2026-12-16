import { hostname } from "node:os";
import { bindManagedHost } from "@/host/managedHost";
export interface RemoteAccessIdentity {
  readonly desktopId: string;
  readonly label: string;
}

function defaultLabel(): string {
  const host = hostname().trim();
  return host ? `Poracode on ${host}` : "Poracode Desktop";
}

export function readOrCreateRemoteAccessIdentity(baseDir: string) {
  return bindManagedHost(baseDir)<RemoteAccessIdentity>("host.remote.identity", {
    label: defaultLabel(),
  });
}

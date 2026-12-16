import { bindManagedHost } from "@/host/managedHost";

/** File name and schema version are shared with native hostd persistence. */
export const FORWARD_ORIGIN_SECRET_FILE = "forward-origin-secret.v1.json";
export const FORWARD_ORIGIN_SECRET_FILE_VERSION = 1;

/** Read or securely provision this profile's persistent forward-origin key. */
export function readOrCreateForwardOriginSecret(baseDir: string): Promise<string> {
  const invoke = bindManagedHost(baseDir);
  return invoke<string>("host.forwardOriginSecret", {});
}

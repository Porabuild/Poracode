import { getAsyncDatabaseWrites } from "./db/asyncWrites";

type HostOperation = `host.${string}`;

/** Long-lived services must never follow the global pointer across a restart,
 * even if the same profile reopens. Refuse stale work without retrying. */
export function bindManagedHost(root: string) {
  const owner = getAsyncDatabaseWrites();
  if (!owner?.required || owner.managedRoot !== root) {
    throw new Error("Managed host does not own the requested profile.");
  }
  const assertActive = () => {
    if (getAsyncDatabaseWrites() !== owner || !owner.isReady)
      throw new Error("Managed host generation is no longer active.");
  };
  const invoke = async <T>(op: HostOperation, params: Record<string, unknown>): Promise<T> => {
    assertActive();
    if (!op.startsWith("host.")) throw new Error("Invalid managed host operation.");
    const result = await owner.executeOp<T>(op, params);
    assertActive();
    return result;
  };
  return Object.assign(invoke, { assertActive });
}

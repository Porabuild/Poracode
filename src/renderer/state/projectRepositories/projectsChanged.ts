/**
 * Tells listeners that a paired host reported a change to its projects. The
 * desktop's own host has `subscribeManagedLoopbackMembershipEvents` for this.
 */
type Listener = (connectionKey: string) => void;

const listeners = new Set<Listener>();

export function subscribePairedProjectsChanged(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function publishPairedProjectsChanged(connectionKey: string): void {
  for (const listener of listeners) listener(connectionKey);
}

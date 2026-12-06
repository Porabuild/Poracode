/**
 * `interrupted` is an explicit parent Stop: live runs are cancelled and queued
 * work is fenced, while the parent stays registered for future delegation.
 * `closed` is terminal and drops every listener after delivery.
 */
export type RunLifecycleEvent = "changed" | "interrupted" | "closed";

/** Internal notifications for queued work; never injects a parent model message. */
export class RunLifecycle {
  private readonly listeners = new Map<string, Set<(event: RunLifecycleEvent) => void>>();

  subscribe(parentId: string, listener: (event: RunLifecycleEvent) => void): () => void {
    const listeners = this.listeners.get(parentId) ?? new Set();
    listeners.add(listener);
    this.listeners.set(parentId, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.listeners.delete(parentId);
    };
  }

  emit(parentId: string, event: RunLifecycleEvent): void {
    for (const listener of [...(this.listeners.get(parentId) ?? [])]) listener(event);
    if (event === "closed") this.listeners.delete(parentId);
  }
}

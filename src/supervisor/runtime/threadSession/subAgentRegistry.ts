import type { RuntimeEvent } from "@/shared/contracts";
import { appendCoalescedRuntimeEvent } from "@/shared/coalesce";
import { childKey, subAgentKey } from "./helpers";
import { estimateRuntimeEventBytes } from "@/shared/runtimeEventSize";

export interface SubAgentBufferLimits {
  maxBytesPerParent?: number;
  maxBytesGlobal?: number;
  maxEventsPerParent?: number;
  maxEventsGlobal?: number;
  /** Maximum simultaneous viewer leases across every parent (default 512). */
  maxLiveViewers?: number;
  /** Granted/ renewed viewer lease duration (default 90 seconds). */
  viewerLeaseMs?: number;
  /** Injectable clock for deterministic expiry tests. */
  now?: () => number;
}

export interface SubAgentSubscription {
  history: RuntimeEvent[];
  /** Present only when `viewerId` was granted or renewed. */
  leaseMs?: number;
}

export const SUB_AGENT_VIEWER_LEASE_MS = 90_000;
export const MAX_LIVE_SUB_AGENT_VIEWERS = 512;
export const MAX_CHILD_TO_PARENT_ENTRIES = 10_000;

export interface BufferedSubAgentEvents {
  threadId: string;
  parentItemId: string;
  events: RuntimeEvent[];
}

interface BufferedParent extends BufferedSubAgentEvents {
  bytes: number;
  admittedEvents: number;
}

/**
 * Owns sub-agent gating state: child→parent index, renderer subscriptions, and
 * per-parent buffered child events. The manager uses this to decide whether to
 * stream a child event live, buffer it, or drain the buffer on parent
 * completion.
 */
export class SubAgentRegistry {
  /** Renderer-subscribed sub-agents (`${threadId}\0${parentItemId}`). */
  private readonly subscribed = new Set<string>();
  /** Scoped viewer leases: parent key → viewer UUID → expiration epoch ms. */
  private readonly viewers = new Map<string, Map<string, number>>();
  /** Buffered child events per sub-agent parent. Drained on subscribe; cleared on parent completion. */
  private readonly buffers = new Map<string, BufferedParent>();
  /** `${threadId}\0${itemId}` → `parentItemId`. Built from `item.started` with `parentItemId`. */
  private readonly childToParent = new Map<string, string>();
  /** Reverse index: `${threadId}\0${parentItemId}` → set of child keys in `childToParent`. */
  private readonly childrenByParent = new Map<string, Set<string>>();
  private bytes = 0;
  private admittedEvents = 0;

  constructor(private readonly limits: SubAgentBufferLimits = {}) {}

  private now(): number {
    return this.limits.now?.() ?? Date.now();
  }

  private viewerLeaseMs(): number {
    return this.limits.viewerLeaseMs ?? SUB_AGENT_VIEWER_LEASE_MS;
  }

  private maxLiveViewers(): number {
    return this.limits.maxLiveViewers ?? MAX_LIVE_SUB_AGENT_VIEWERS;
  }

  /** Drop expired viewer entries; runs lazily on reads and admissions. */
  private sweepExpiredViewers(now = this.now()): void {
    for (const [key, leases] of this.viewers) {
      for (const [viewerId, expiresAt] of leases) {
        if (expiresAt <= now) leases.delete(viewerId);
      }
      if (leases.size === 0) this.viewers.delete(key);
    }
  }

  private liveViewerCount(): number {
    let count = 0;
    for (const leases of this.viewers.values()) count += leases.size;
    return count;
  }

  /** Diagnostic snapshot of non-expired viewer leases after lazy sweeping. */
  liveViewerLeaseCount(): number {
    this.sweepExpiredViewers();
    return this.liveViewerCount();
  }

  isSubscribed(threadId: string, parentItemId: string): boolean {
    const key = subAgentKey(threadId, parentItemId);
    if (this.subscribed.has(key)) return true;
    const leases = this.viewers.get(key);
    if (!leases) return false;
    // Prune only the parent being queried; new admissions still sweep the
    // whole map, so unrelated expired leases cannot accumulate past a read.
    const now = this.now();
    for (const [viewerId, expiresAt] of leases) {
      if (expiresAt <= now) leases.delete(viewerId);
    }
    if (leases.size === 0) {
      this.viewers.delete(key);
      return false;
    }
    return true;
  }

  hasBuffer(threadId: string, parentItemId: string): boolean {
    return this.buffers.has(subAgentKey(threadId, parentItemId));
  }

  /**
   * For a runtime event that targets a known sub-agent CHILD item, return the
   * parent item id; otherwise undefined. Maintains the child→parent lookup
   * map opportunistically as events flow through:
   *  - `item.started` with `parentItemId` registers the child
   *  - child→parent routing stays intact until `clear()` / `clearAllForThread()`
   *    so trailing child events stay ordered behind buffered child history
   *  - any other event on a registered child is matched against the map
   */
  private registerChild(threadId: string, itemId: string, parentItemId: string): void {
    const ckey = childKey(threadId, itemId);
    const pkey = subAgentKey(threadId, parentItemId);
    const existingParent = this.childToParent.get(ckey);
    if (existingParent !== undefined) {
      if (existingParent === parentItemId) return;
      const prevSet = this.childrenByParent.get(subAgentKey(threadId, existingParent));
      prevSet?.delete(ckey);
      if (prevSet && prevSet.size === 0) {
        this.childrenByParent.delete(subAgentKey(threadId, existingParent));
      }
      this.childToParent.delete(ckey);
    }
    while (this.childToParent.size >= MAX_CHILD_TO_PARENT_ENTRIES) {
      const oldest = this.childToParent.entries().next().value as [string, string] | undefined;
      if (!oldest) break;
      const [oldestChildKey, oldestParentId] = oldest;
      this.childToParent.delete(oldestChildKey);
      const sep = oldestChildKey.indexOf("\0");
      if (sep !== -1) {
        const oldestParentKey = subAgentKey(oldestChildKey.slice(0, sep), oldestParentId);
        const oldestSet = this.childrenByParent.get(oldestParentKey);
        oldestSet?.delete(oldestChildKey);
        if (oldestSet && oldestSet.size === 0) this.childrenByParent.delete(oldestParentKey);
      }
    }
    this.childToParent.set(ckey, parentItemId);
    let children = this.childrenByParent.get(pkey);
    if (!children) {
      children = new Set();
      this.childrenByParent.set(pkey, children);
    }
    children.add(ckey);
  }

  resolveParent(threadId: string, event: RuntimeEvent): string | undefined {
    if (event.type === "item.started") {
      if (!("parentItemId" in event) || typeof event.parentItemId !== "string") return undefined;
      this.registerChild(threadId, event.itemId, event.parentItemId);
      return event.parentItemId;
    }
    if (
      event.type !== "item.updated" &&
      event.type !== "item.completed" &&
      event.type !== "content.delta"
    ) {
      return undefined;
    }
    const itemId = (event as { itemId?: unknown }).itemId;
    if (typeof itemId !== "string") return undefined;
    const ckey = childKey(threadId, itemId);
    return this.childToParent.get(ckey);
  }

  /**
   * Return prefixes that must enter the normal canonical admission path now.
   * Gating is a transport optimization, never permission to retain unbounded
   * unopened child output or discard it. Charge original admissions even when
   * coalesced: this conservative upper bound avoids rescanning growing text.
   */
  bufferEvent(
    threadId: string,
    parentItemId: string,
    event: RuntimeEvent,
  ): BufferedSubAgentEvents[] {
    const key = subAgentKey(threadId, parentItemId);
    const bytes = estimateRuntimeEventBytes(event);
    const maxParentBytes = this.limits.maxBytesPerParent ?? 256 * 1024;
    const maxGlobalBytes = this.limits.maxBytesGlobal ?? 2 * 1024 * 1024;
    const maxParentEvents = this.limits.maxEventsPerParent ?? 256;
    const maxGlobalEvents = this.limits.maxEventsGlobal ?? 2_048;
    const released: BufferedSubAgentEvents[] = [];
    const release = (releaseKey: string) => {
      const batch = this.removeBuffer(releaseKey);
      if (batch) released.push(batch);
    };
    const prior = this.buffers.get(key);
    if (
      prior &&
      (prior.bytes + bytes > maxParentBytes || prior.admittedEvents + 1 > maxParentEvents)
    ) {
      release(key);
    }
    // An indivisible large event goes directly through the canonical buffer's
    // existing oversize/refusal and producer-stop policy, after its prefix.
    if (
      bytes > maxParentBytes ||
      bytes > maxGlobalBytes ||
      maxParentEvents < 1 ||
      maxGlobalEvents < 1
    ) {
      release(key);
      released.push({ threadId, parentItemId, events: [event] });
      return released;
    }
    while (this.bytes + bytes > maxGlobalBytes || this.admittedEvents + 1 > maxGlobalEvents) {
      const oldest = this.buffers.keys().next().value;
      if (oldest === undefined) break;
      release(oldest);
    }
    let batch = this.buffers.get(key);
    if (!batch) {
      batch = { threadId, parentItemId, events: [], bytes: 0, admittedEvents: 0 };
      this.buffers.set(key, batch);
    }
    appendCoalescedRuntimeEvent(batch.events, event);
    batch.bytes += bytes;
    batch.admittedEvents += 1;
    this.bytes += bytes;
    this.admittedEvents += 1;
    return released;
  }

  pendingStats(): { bytes: number; admittedEvents: number; parents: number } {
    return { bytes: this.bytes, admittedEvents: this.admittedEvents, parents: this.buffers.size };
  }

  private removeBuffer(key: string): BufferedParent | undefined {
    const batch = this.buffers.get(key);
    if (!batch) return undefined;
    this.buffers.delete(key);
    this.bytes -= batch.bytes;
    this.admittedEvents -= batch.admittedEvents;
    return batch;
  }

  /** Drain and remove the buffer for `parentItemId`. Returns `[]` if none. */
  drainBuffered(threadId: string, parentItemId: string): RuntimeEvent[] {
    const key = subAgentKey(threadId, parentItemId);
    return this.removeBuffer(key)?.events ?? [];
  }

  /** Remove all private tails before a thread's ordered stop/release boundary. */
  drainThread(threadId: string): BufferedSubAgentEvents[] {
    const batches: BufferedSubAgentEvents[] = [];
    for (const [key, batch] of this.buffers) {
      if (batch.threadId !== threadId) continue;
      this.removeBuffer(key);
      batches.push(batch);
    }
    return batches;
  }

  /** Shutdown must persist private tails even when no overlay subscribed. */
  drainAll(): BufferedSubAgentEvents[] {
    const batches = [...this.buffers.values()];
    for (const key of this.buffers.keys()) this.removeBuffer(key);
    return batches;
  }

  /**
   * Renderer-facing: subscribe a sub-agent overlay. Returns buffered child
   * events for hydration; subsequent events stream live. With `viewerId`, the
   * admission is a renewable scoped lease; ID-less callers keep legacy
   * parent-only subscription semantics.
   */
  subscribe(threadId: string, parentItemId: string, viewerId?: string): RuntimeEvent[] {
    return this.subscribeWithLease(threadId, parentItemId, viewerId).history;
  }

  subscribeWithLease(
    threadId: string,
    parentItemId: string,
    viewerId?: string,
  ): SubAgentSubscription {
    const key = subAgentKey(threadId, parentItemId);
    if (viewerId === undefined) {
      this.subscribed.add(key);
      return { history: this.removeBuffer(key)?.events ?? [] };
    }

    const now = this.now();
    this.sweepExpiredViewers(now);
    const leaseMs = this.viewerLeaseMs();
    const existing = this.viewers.get(key);
    if (existing?.has(viewerId)) {
      // Renewal is idempotent: it extends expiry without another admission or drain.
      existing.set(viewerId, now + leaseMs);
      return { history: [], leaseMs };
    }
    if (this.liveViewerCount() >= this.maxLiveViewers()) {
      throw new Error(
        `Too many active subagent viewers (${this.maxLiveViewers()}); ` +
          "retry after an existing viewer expires or unsubscribes.",
      );
    }
    const leases = existing ?? new Map<string, number>();
    leases.set(viewerId, now + leaseMs);
    this.viewers.set(key, leases);
    return { history: this.removeBuffer(key)?.events ?? [], leaseMs };
  }

  unsubscribe(threadId: string, parentItemId: string, viewerId?: string): void {
    const key = subAgentKey(threadId, parentItemId);
    if (viewerId === undefined) {
      // Legacy release must never evict a scoped viewer.
      this.subscribed.delete(key);
      return;
    }
    const leases = this.viewers.get(key);
    if (!leases) return;
    leases.delete(viewerId);
    if (leases.size === 0) this.viewers.delete(key);
  }

  /**
   * Drop all sub-agent state for a single parent: both subscription forms,
   * buffer, and its child→parent index entries.
   */
  clear(threadId: string, parentItemId: string): void {
    const key = subAgentKey(threadId, parentItemId);
    this.subscribed.delete(key);
    this.viewers.delete(key);
    this.removeBuffer(key);
    const children = this.childrenByParent.get(key);
    if (!children) return;
    for (const ckey of children) {
      this.childToParent.delete(ckey);
    }
    this.childrenByParent.delete(key);
  }

  /** Drop all sub-agent state for a thread (called on thread close). */
  clearAllForThread(threadId: string): void {
    const subPrefix = `${threadId}\0`;
    for (const key of this.subscribed) {
      if (key.startsWith(subPrefix)) this.subscribed.delete(key);
    }
    for (const key of this.viewers.keys()) {
      if (key.startsWith(subPrefix)) this.viewers.delete(key);
    }
    for (const key of this.buffers.keys()) {
      if (key.startsWith(subPrefix)) this.removeBuffer(key);
    }
    for (const [key, children] of this.childrenByParent) {
      if (!key.startsWith(subPrefix)) continue;
      for (const ckey of children) this.childToParent.delete(ckey);
      this.childrenByParent.delete(key);
    }
  }
}

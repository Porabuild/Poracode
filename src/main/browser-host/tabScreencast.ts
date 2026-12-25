import type { HostBrowserCdp } from "@/shared/host/browser/types";
import { CDP_DETACHED_EVENT } from "./cdp/session";

/**
 * One Chromium screencast per tab, shared by everything that watches it.
 * Chromium refuses a second `Page.startScreencast` on the same target, so the
 * remote browser mirror and the Agent vision preview must not each own one.
 */

export interface ScreencastFrame {
  /** Base64 JPEG. */
  readonly data: string;
  readonly metadata: Record<string, unknown>;
}

export interface ScreencastSubscriber {
  /** Longest edge this subscriber needs. The largest request wins. */
  readonly maxSize: number;
  /** Accepts at most one frame per interval. Without it, frames are unlimited. */
  readonly minIntervalMs?: number;
  onFrame(frame: ScreencastFrame): void;
  /** The screencast ended by itself. Subscribe again to resume. */
  onEnded?(): void;
}

const SCREENCAST_QUALITY = 60;

class TabScreencast {
  private readonly subscribers = new Set<ScreencastSubscriber>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private unlisten: (() => void) | null = null;
  private activeSize = 0;
  private nextAckAt = 0;
  private latest: ScreencastFrame | null = null;
  /** Serializes start and stop so quick changes cannot overlap. */
  private transition: Promise<void> = Promise.resolve();

  constructor(private readonly cdp: HostBrowserCdp) {}

  async subscribe(subscriber: ScreencastSubscriber): Promise<() => void> {
    this.subscribers.add(subscriber);
    const running = this.activeSize;
    try {
      await this.apply();
    } catch (error) {
      this.subscribers.delete(subscriber);
      // The failed restart also stopped the cast the others were watching.
      this.ended();
      throw error;
    }
    // A restart sends a frame by itself. Joining a running cast does not, and a
    // still page might not paint again.
    if (running === this.activeSize && this.latest && this.subscribers.has(subscriber))
      subscriber.onFrame(this.latest);
    return () => {
      if (this.subscribers.delete(subscriber)) void this.apply().catch(() => this.ended());
    };
  }

  private apply(): Promise<void> {
    const next = this.transition.then(() => this.reconcile());
    this.transition = next.catch(() => {});
    return next;
  }

  private async reconcile(): Promise<void> {
    // A detached debugger already ended the cast.
    if (!this.cdp.isAttached()) this.reset();
    const size = Math.max(0, ...[...this.subscribers].map((subscriber) => subscriber.maxSize));
    if (size === this.activeSize) return;
    if (this.activeSize > 0) {
      this.reset();
      await this.cdp.send("Page.stopScreencast");
    }
    if (size === 0) return;
    const unlisteners = [
      this.cdp.on("Page.screencastFrame", (params) => this.receive(params)),
      this.cdp.on(CDP_DETACHED_EVENT, () => this.ended()),
    ];
    this.unlisten = () => {
      for (const unlisten of unlisteners) unlisten();
    };
    this.activeSize = size;
    try {
      await this.cdp.send("Page.startScreencast", {
        format: "jpeg",
        quality: SCREENCAST_QUALITY,
        maxWidth: size,
        maxHeight: size,
        everyNthFrame: 1,
      });
    } catch (error) {
      this.reset();
      throw error;
    }
  }

  private reset(): void {
    this.unlisten?.();
    this.unlisten = null;
    this.activeSize = 0;
    this.nextAckAt = 0;
    this.latest = null;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }

  private ended(): void {
    this.reset();
    for (const subscriber of [...this.subscribers]) {
      try {
        subscriber.onEnded?.();
      } catch {}
    }
  }

  private receive(params: unknown): void {
    const frame = params as { data?: unknown; sessionId?: unknown; metadata?: unknown };
    if (typeof frame.sessionId === "number") this.acknowledge(frame.sessionId);
    if (typeof frame.data !== "string" || frame.data.length === 0) return;
    this.latest = {
      data: frame.data,
      metadata: (frame.metadata ?? {}) as Record<string, unknown>,
    };
    for (const subscriber of this.subscribers) {
      try {
        subscriber.onFrame(this.latest);
      } catch {}
    }
  }

  /**
   * Chromium keeps a few frames in flight and drops the rest until they are
   * acknowledged, so evenly spaced acknowledgements cap the frame rate on any
   * display. A dropped frame can be the last one before the page goes still.
   */
  private acknowledge(sessionId: number): void {
    const send = () => void this.cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
    const interval = Math.min(
      ...[...this.subscribers].map((subscriber) => subscriber.minIntervalMs ?? 0),
    );
    const now = Date.now();
    const at = Math.max(now, this.nextAckAt);
    this.nextAckAt = at + (Number.isFinite(interval) ? interval : 0);
    if (interval === 0 || at === now) {
      send();
      return;
    }
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      send();
    }, at - now);
    this.timers.add(timer);
  }
}

const screencasts = new WeakMap<HostBrowserCdp, TabScreencast>();

/** Watch a tab. Resolves with the unsubscribe once the screencast runs. */
export function subscribeTabScreencast(
  cdp: HostBrowserCdp,
  subscriber: ScreencastSubscriber,
): Promise<() => void> {
  let screencast = screencasts.get(cdp);
  if (!screencast) {
    screencast = new TabScreencast(cdp);
    screencasts.set(cdp, screencast);
  }
  return screencast.subscribe(subscriber);
}

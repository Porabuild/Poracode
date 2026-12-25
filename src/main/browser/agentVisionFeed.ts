import { AGENT_VISION_FRAME_INTERVAL_MS } from "@/shared/agentVision";
import type { HostBrowserCdp } from "@/shared/host/browser/types";
import { subscribeTabScreencast } from "@/main/browser-host/tabScreencast";

export const AGENT_VISION_MAX_SIZE = 960;
/** Reads closer together than this come from a live stream, not a slow poll. */
const STREAMING_READ_GAP_MS = 500;
/** The screencast stops once nothing has read the feed for this long. */
const IDLE_RELEASE_MS = 3_000;
/** A paced screencast can drop the last frame, so check once motion stops... */
const SETTLE_MS = 250;
/** ...and now and then after that, in case the screencast ended silently. */
const CONFIRM_MS = 2_000;

interface FeedSource {
  /** Takes one screenshot. `viewportOnly` forbids the full-page fallback. */
  capture(viewportOnly: boolean): Promise<string | null>;
  /** True while a screenshot hides the agent cursor. */
  cursorHidden(): boolean;
}

/**
 * Frames of one tab for the Agent vision preview. A live stream reads pushed
 * screencast frames, which cost nothing while the page is still. Screenshots
 * cover slow readers, the first frame, and the end of motion.
 */
class AgentVisionFeed {
  private image: string | null = null;
  private lastFrameAt = 0;
  /** Something was pushed that no capture has confirmed yet. */
  private unconfirmed = false;
  private lastCaptureAt = 0;
  private lastReadAt = 0;
  private subscription: Promise<(() => void) | null> | null = null;
  private releaseTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly cdp: HostBrowserCdp) {}

  async read(source: FeedSource): Promise<string | null> {
    if (source.cursorHidden()) return null;
    const now = Date.now();
    const streaming = now - this.lastReadAt < STREAMING_READ_GAP_MS;
    this.lastReadAt = now;
    if (!this.cdp.isAttached()) this.release();
    if (streaming) this.keepSubscribed(source);
    const live = this.lastFrameAt > 0;
    if (live && !this.captureDue(now)) return this.image;

    this.lastCaptureAt = now;
    this.unconfirmed = false;
    const subscription = this.subscription;
    const captured = await source.capture(live);
    if (source.cursorHidden()) return null;
    // Only a feed that stayed live may keep pictures. Another thread can read
    // this tab later and must not get what an earlier one saw.
    if (!subscription || this.subscription !== subscription) return captured;
    // A frame pushed during the capture is newer than the capture.
    if (captured !== null && !this.unconfirmed) this.image = captured;
    return live || this.lastFrameAt > 0 ? this.image : captured;
  }

  private captureDue(now: number): boolean {
    return this.unconfirmed
      ? now - this.lastFrameAt >= SETTLE_MS
      : now - this.lastCaptureAt >= CONFIRM_MS;
  }

  private keepSubscribed(source: FeedSource): void {
    clearTimeout(this.releaseTimer);
    this.releaseTimer = setTimeout(() => this.release(), IDLE_RELEASE_MS);
    if (this.subscription) return;
    const subscription = subscribeTabScreencast(this.cdp, {
      maxSize: AGENT_VISION_MAX_SIZE,
      minIntervalMs: AGENT_VISION_FRAME_INTERVAL_MS,
      onFrame: ({ data }) => {
        if (this.subscription !== subscription) return;
        this.unconfirmed = true;
        if (source.cursorHidden()) return;
        this.image = `data:image/jpeg;base64,${data}`;
        this.lastFrameAt = Date.now();
      },
      onEnded: () => {
        if (this.subscription === subscription) this.release();
      },
    }).catch(() => null);
    this.subscription = subscription;
  }

  private release(): void {
    clearTimeout(this.releaseTimer);
    void this.subscription?.then((unsubscribe) => unsubscribe?.());
    this.subscription = null;
    this.image = null;
    this.lastFrameAt = 0;
    this.unconfirmed = false;
  }
}

const feeds = new WeakMap<HostBrowserCdp, AgentVisionFeed>();

export function readAgentVisionFeed(
  cdp: HostBrowserCdp,
  source: FeedSource,
): Promise<string | null> {
  let feed = feeds.get(cdp);
  if (!feed) {
    feed = new AgentVisionFeed(cdp);
    feeds.set(cdp, feed);
  }
  return feed.read(source);
}

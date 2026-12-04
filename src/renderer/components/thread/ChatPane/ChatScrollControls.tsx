import {
  useContext,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal, flushSync } from "react-dom";
import { Button } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import { ArrowDown } from "lucide-react";
import { isCompactLayoutViewport } from "@/renderer/adaptiveLayout";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import { floatingBubbleIconClass } from "@/renderer/components/layout/floatingGlass";
import { useAppStore } from "@/renderer/state/appStore";
import { useComposerBubbleSlotStore } from "@/renderer/state/composerBubbleSlotStore";
import { isPanelResizing, subscribePanelResize } from "@/renderer/state/panelResizeSignal";
import { isIosTouchScroll } from "@/renderer/utils/iosScroll";
import {
  BOTTOM_EPSILON_PX,
  isElementAtBottom,
  nextShowScrollDown,
  shouldCoalesceLayoutSync,
  shouldIgnoreProgrammaticPinScroll,
  shouldReenableStickToBottom,
  shouldReleaseStickToBottom,
  shouldSkipScrollToBottomWrite,
  shouldTrustCachedAtBottom,
  nextAtBottomCacheUntil,
  shouldRepinForContentGrowth,
  THREAD_OPEN_COALESCE_MS,
} from "./chatScrollGeometry";
import { useChatScrollResizeObserver } from "./useChatScrollResizeObserver";
import { ChatReaderFollowContext } from "./chatReaderFollow";

type ScrollGeometry = Pick<HTMLElement, "scrollHeight" | "clientHeight">;
type InitialRevealGeometry = ScrollGeometry & {
  scrollTop: number;
  virtualizerLayoutChangeEpoch: number;
};

const USER_SCROLL_INTENT_MS = 750;
const IOS_MOMENTUM_SETTLE_MS = 260;
const TOUCH_DRAG_THRESHOLD_PX = 6;
const VIRTUALIZER_LAYOUT_SETTLE_MS = 250;
const INITIAL_SCROLL_REVEAL_WATCHDOG_MS = 1_000;
/** Minimum at-bottom cache when no coalesce window is active. */
const AT_BOTTOM_CACHE_MS = 16;
const TOUCH_FIRST_POINTER_QUERY = "(hover: none) and (pointer: coarse)";
/**
 * How long sticky pins pause after an untagged upward scroll that release
 * logic classified as layout-driven. Long enough to bridge the gap between a
 * native scrollbar-thumb drag's scroll events, short enough that a one-shot
 * virtualizer adjustment recovers on the next streaming pin.
 */
const PIN_HOLDOFF_MS = 150;

/** Blank reply space LegendList reserves below an anchored prompt. */
function reservedReplySpace(el: HTMLElement | null) {
  return Number(el?.dataset.chatEndSpaceSize ?? 0);
}

export type ChatScrollControlsHandle = {
  beginVirtualizerLayoutChange(): void;
  beginLiveVirtualizerLayoutChange(): void;
  disableStickToBottom(): void;
  anchorToPrompt(): void;
  isStickToBottom(): boolean;
  markUserScrollIntent(): void;
  /** A downward wheel: reaching the end resumes following even mid-stream. */
  markUserScrollTowardEnd(): void;
  hasRecentUserScrollIntent(): boolean;
  /** Mark the next scroll event matching this scrollTop as our own write. */
  noteProgrammaticScroll(scrollTop: number): void;
  /**
   * True while the thread-open measurement storm is assumed to still be
   * running. Single shared epoch — keyed to the thread opening (and ended
   * early by a user scroll-away), not to any individual row's mount.
   */
  isThreadOpenSettling(): boolean;
  onContentHeightChange(): void;
};

// React 19 accepts ref as a prop. Keeping this a plain function also lets the
// installed reconciler refresh Effect Events after startup props change.
export function ChatScrollControls(props: {
  ref?: React.Ref<ChatScrollControlsHandle>;
  scrollRef: React.RefObject<HTMLDivElement | null>;
  contentRef: React.RefObject<HTMLDivElement | null>;
  layoutChangeToken: string | null | undefined;
  tailEntryId: string | null;
  threadId: string;
  historyLoading?: boolean;
  tailLoaderVisible: boolean;
  initialScrollSettled: boolean;
  /** The owning virtualizer already completed its measured initial scroll. */
  initialLayoutReady?: boolean;
  initialScrollRevealDelayMs: number;
  virtualScrollToBottomRef: React.RefObject<(() => void) | null>;
  onInitialScrollSettled: () => void;
}) {
  const { t } = useLingui();
  const initialLayoutReady = props.initialLayoutReady ?? false;
  const readerFollow = useContext(ChatReaderFollowContext);
  const {
    ref,
    scrollRef,
    contentRef,
    layoutChangeToken,
    tailEntryId,
    threadId,
    tailLoaderVisible,
    initialScrollSettled,
    initialScrollRevealDelayMs,
    virtualScrollToBottomRef,
    onInitialScrollSettled,
  } = props;
  const scrollToBottomToken = useAppStore((s) => s.chatScrollToBottomTokens[threadId] ?? 0);
  const clearChatPromptAnchor = useAppStore((s) => s.clearChatPromptAnchor);
  // When the thread's composer publishes a bubble-row slot, the button joins
  // that row; otherwise it floats over the pane (sub-agent overlays, previews).
  const bubbleSlot = useComposerBubbleSlotStore((s) => s.control[threadId] ?? null);
  const initialLayoutChangeTokenRef = useRef(layoutChangeToken);
  const initializedThreadRef = useRef<string | null>(null);
  const lastScrollTopRef = useRef(0);
  const stickToBottomRef = useRef(true);
  const promptAnchoredRef = useRef(false);
  // LegendList reserved reply space below the anchored prompt and the reader
  // has not taken over since; filling that space hands the view back to the tail.
  const promptReplySpaceShownRef = useRef(false);
  const pinRafRef = useRef<number | null>(null);
  const layoutSyncRafRef = useRef<number | null>(null);
  const layoutSyncSecondRafRef = useRef<number | null>(null);
  const initialSettleRafRef = useRef<number | null>(null);
  const initialSettleSecondRafRef = useRef<number | null>(null);
  const initialSettleRevealRafRef = useRef<number | null>(null);
  const initialSettleRevealTimeoutRef = useRef<number | null>(null);
  const checkInitialRevealRef = useRef<(() => void) | null>(null);
  const initialRevealGeometryRef = useRef<InitialRevealGeometry | null>(null);
  const initialRevealLayoutChangeEpochRef = useRef(0);
  const explicitPinRafRef = useRef<number | null>(null);
  const explicitPinSecondRafRef = useRef<number | null>(null);
  const virtualizerLayoutChangeUntilRef = useRef(0);
  const initialRevealLayoutChangeUntilRef = useRef(0);
  const userScrollIntentUntilRef = useRef(0);
  const userScrollTowardEndUntilRef = useRef(0);
  const programmaticScrollTopRef = useRef<number | null>(null);
  const programmaticScrollUntilRef = useRef(0);
  const threadOpenCoalesceUntilRef = useRef(0);
  const atBottomCachedUntilRef = useRef(0);
  const lastPinnedScrollHeightRef = useRef(0);
  const lastPinnedClientHeightRef = useRef(0);
  const lastSeenScrollHeightRef = useRef(0);
  const lastSeenClientHeightRef = useRef(0);
  const previousInitialScrollSettledRef = useRef(initialScrollSettled);
  const disableStickToBottomRef = useRef<() => void>(() => undefined);
  const pinHoldoffUntilRef = useRef(0);
  const touchActiveRef = useRef(false);
  const iosMomentumUntilRef = useRef(0);
  const iosTouchScroll = isIosTouchScroll();
  const touchFirstPointer = window.matchMedia(TOUCH_FIRST_POINTER_QUERY).matches;
  const [showScrollDown, setShowScrollDown] = useState(false);
  const observeScrollElements = useChatScrollResizeObserver({
    scrollRef,
    contentRef,
    threadId,
    onResize: syncLayoutNowAndAfterPaint,
  });

  function invalidateBottomPin() {
    atBottomCachedUntilRef.current = 0;
    lastPinnedScrollHeightRef.current = 0;
    lastPinnedClientHeightRef.current = 0;
  }

  function cancelVirtualizerLayoutChange() {
    virtualizerLayoutChangeUntilRef.current = 0;
    initialRevealLayoutChangeUntilRef.current = 0;
  }

  function cancelScheduledPin() {
    if (pinRafRef.current !== null) {
      cancelAnimationFrame(pinRafRef.current);
      pinRafRef.current = null;
    }
  }

  function markVirtualizerLayoutChange(extendInitialReveal: boolean) {
    // LegendList applies measured sizes and visible-content compensation over
    // multiple animation frames. A short deadline is more robust than counting
    // paints because its MVCP recalculation can itself be deferred by rAF.
    const settleUntil = performance.now() + VIRTUALIZER_LAYOUT_SETTLE_MS;
    virtualizerLayoutChangeUntilRef.current = settleUntil;
    if (extendInitialReveal) initialRevealLayoutChangeUntilRef.current = settleUntil;
  }

  function beginVirtualizerLayoutChange() {
    initialRevealLayoutChangeEpochRef.current += 1;
    markVirtualizerLayoutChange(true);
  }

  function beginLiveVirtualizerLayoutChange() {
    // Streaming rows can grow continuously. Their LegendList compensation
    // still needs the scroll-safety guard above, but must not keep the initial
    // transcript hidden until the stream ends.
    markVirtualizerLayoutChange(false);
  }

  function syncBottomStateFromLayout() {
    const el = scrollRef.current;
    if (!el) return;
    const isAtBottom = isElementAtBottom(el);
    const readerPaused = readerFollow?.isFollowing() === false;
    if (promptAnchoredRef.current && !readerPaused && followReplyPastPromptSpace(el)) return;
    if (isAtBottom && !readerPaused && !promptAnchoredRef.current) stickToBottomRef.current = true;
    setShowScrollDown(
      readerPaused ||
        nextShowScrollDown({
          stickToBottom: stickToBottomRef.current,
          isAtBottom: isContentAtBottom(el),
        }),
    );
  }

  /**
   * A sent prompt stays parked at the top only while its reply fits the space
   * reserved below it. Once the reply fills that space, follow the tail again,
   * unless the reader took over in the meantime.
   */
  function followReplyPastPromptSpace(el: HTMLElement): boolean {
    if (
      !promptReplySpaceShownRef.current ||
      el.dataset.chatEndSpaceSize === undefined ||
      reservedReplySpace(el) > 0
    )
      return false;
    promptReplySpaceShownRef.current = false;
    // Keyboard navigation arms intent without a takeover; keep that reader's place.
    if (hasRecentUserScrollIntent()) return false;
    resumeReaderFollowing();
    writeBottomPin(el);
    return true;
  }

  function isContentAtBottom(el: HTMLElement) {
    // Reserved reply space permits top-aligned prompts without hiding messages.
    return isElementAtBottom({
      scrollHeight: el.scrollHeight - reservedReplySpace(el),
      scrollTop: el.scrollTop,
      clientHeight: el.clientHeight,
    });
  }

  function disableStickToBottom() {
    // Wheel, pointer and jump takeovers keep a parked prompt parked.
    promptReplySpaceShownRef.current = false;
    if (!stickToBottomRef.current) return;
    cancelVirtualizerLayoutChange();
    cancelScheduledInitialSettle();
    cancelScheduledExplicitPin();
    cancelScheduledLayoutSync();
    pinHoldoffUntilRef.current = 0;
    cancelScheduledPin();
    // End the open-storm coalesce immediately so a first scroll-away is not
    // still treated as a measurement settle that wants to re-pin / coalesce.
    threadOpenCoalesceUntilRef.current = 0;
    invalidateBottomPin();
    stickToBottomRef.current = false;
    const el = scrollRef.current;
    setShowScrollDown(!el || !isContentAtBottom(el));
    if (!initialScrollSettled && initialScrollRevealDelayMs === 0) {
      // Cancel the pending tail reconciliation without leaving the transcript
      // hidden until the watchdog fires.
      scheduleInitialRevealFrameCheck();
    }
  }
  disableStickToBottomRef.current = disableStickToBottom;

  function markUserScrollIntent() {
    userScrollIntentUntilRef.current = performance.now() + USER_SCROLL_INTENT_MS;
  }

  function hasRecentUserScrollIntent() {
    return performance.now() <= userScrollIntentUntilRef.current;
  }

  function markUserScrollTowardEnd() {
    userScrollTowardEndUntilRef.current = performance.now() + USER_SCROLL_INTENT_MS;
  }

  function noteProgrammaticScroll(scrollTop: number) {
    // Cover the async scroll event that follows a scrollTop write. Match the
    // written value so a later user thumb-drag (different scrollTop) is never
    // mistaken for our pin/compensation write.
    programmaticScrollTopRef.current = scrollTop;
    programmaticScrollUntilRef.current = performance.now() + 48;
  }

  function consumeProgrammaticScroll(nextScrollTop: number): boolean {
    if (performance.now() > programmaticScrollUntilRef.current) {
      programmaticScrollTopRef.current = null;
      return false;
    }
    const expected = programmaticScrollTopRef.current;
    if (expected === null) return false;
    if (Math.abs(nextScrollTop - expected) > BOTTOM_EPSILON_PX) return false;
    programmaticScrollTopRef.current = null;
    return true;
  }

  function writeBottomPin(el: HTMLElement, geometry: ScrollGeometry = el) {
    const { scrollHeight, clientHeight } = geometry;
    el.scrollTop = scrollHeight;
    const scrollTop = el.scrollTop;
    // The browser clamps a bottom write to scrollHeight - clientHeight. Tag
    // that actual destination so its later scroll event matches our write.
    noteProgrammaticScroll(scrollTop);
    lastPinnedScrollHeightRef.current = scrollHeight;
    lastPinnedClientHeightRef.current = clientHeight;
    lastSeenScrollHeightRef.current = scrollHeight;
    lastSeenClientHeightRef.current = clientHeight;
    lastScrollTopRef.current = scrollTop;
    stickToBottomRef.current = !promptAnchoredRef.current;
    setShowScrollDown(false);
  }

  function scrollToBottom(
    options: { reconcileVirtualizer?: boolean } = {},
    geometry?: ScrollGeometry,
  ) {
    const el = scrollRef.current;
    if (!el) return;
    const { scrollHeight, clientHeight } = geometry ?? el;
    const scrollTop = el.scrollTop;
    // User is actively scrolling away (wheel / scrollbar / pointer drag).
    // Never re-pin — ResizeObserver and streaming anchors must not fight the
    // gesture. Intent alone used to leave sticky on until the first scroll
    // event; this guard covers that race and any missed disable.
    if (
      hasRecentUserScrollIntent() &&
      !isElementAtBottom({ scrollHeight, clientHeight, scrollTop })
    ) {
      stickToBottomRef.current = false;
      setShowScrollDown(!isContentAtBottom(el));
      return;
    }
    const now = performance.now();
    // On iOS WebKit, writing scrollTop during an active touch drag or inertial
    // momentum glide cancels momentum and snaps the viewport. Defer automatic
    // pins until the gesture finishes; explicit user/open reconciles still run.
    if (
      iosTouchScroll &&
      options.reconcileVirtualizer !== true &&
      (touchActiveRef.current || now < iosMomentumUntilRef.current)
    ) {
      return;
    }
    // An untagged upward scroll was recently suppressed as layout-driven. It
    // may equally be a native scrollbar-thumb drag (Windows overlay thumbs emit
    // no pointer events) — hold pins off briefly so a real drag is not yanked.
    // A continuing drag keeps re-arming the holdoff via its scroll events; a
    // one-shot virtualizer adjustment lets it lapse and the next growth pin
    // reattaches the transcript.
    if (options.reconcileVirtualizer !== true && now < pinHoldoffUntilRef.current) {
      if (!isElementAtBottom({ scrollHeight, clientHeight, scrollTop })) return;
      pinHoldoffUntilRef.current = 0;
    }
    const reconcileVirtualizer = options.reconcileVirtualizer === true;
    // Stick-to-bottom storms (thread switch / row measure) call this many times
    // per frame. If we are already pinned at the same content height, skip
    // scrollTop writes — they still fire scroll listeners and force style recalc.
    // Never skip when reconcileVirtualizer is set: open/settle must drive the
    // virtualizer to the last row. Never skip when scrollHeight grew either —
    // otherwise chats open mid-transcript after rows measure taller.
    if (
      scrollTop === lastScrollTopRef.current &&
      shouldTrustCachedAtBottom({
        now,
        cachedUntil: atBottomCachedUntilRef.current,
        scrollHeight,
        lastPinnedScrollHeight: lastPinnedScrollHeightRef.current,
        clientHeight,
        lastPinnedClientHeight: lastPinnedClientHeightRef.current,
        reconcileVirtualizer,
      })
    ) {
      stickToBottomRef.current = true;
      setShowScrollDown(false);
      return;
    }
    // During the open storm while sticky, only re-pin when scrollHeight grew.
    if (
      !reconcileVirtualizer &&
      scrollTop === lastScrollTopRef.current &&
      !shouldRepinForContentGrowth({
        stickToBottom: stickToBottomRef.current,
        now,
        coalesceUntil: threadOpenCoalesceUntilRef.current,
        scrollHeight,
        lastPinnedScrollHeight: lastPinnedScrollHeightRef.current,
        clientHeight,
        lastPinnedClientHeight: lastPinnedClientHeightRef.current,
      })
    ) {
      atBottomCachedUntilRef.current = nextAtBottomCacheUntil({
        now,
        frameCacheMs: AT_BOTTOM_CACHE_MS,
        coalesceUntil: threadOpenCoalesceUntilRef.current,
      });
      stickToBottomRef.current = true;
      setShowScrollDown(false);
      return;
    }
    if (
      !reconcileVirtualizer &&
      shouldSkipScrollToBottomWrite({
        scrollHeight,
        scrollTop,
        clientHeight,
        lastPinnedScrollHeight: lastPinnedScrollHeightRef.current,
      })
    ) {
      // Once pinned, trust that until the coalesce window ends — but only for
      // this scrollHeight (see shouldTrustCachedAtBottom).
      atBottomCachedUntilRef.current = nextAtBottomCacheUntil({
        now,
        frameCacheMs: AT_BOTTOM_CACHE_MS,
        coalesceUntil: threadOpenCoalesceUntilRef.current,
      });
      lastPinnedScrollHeightRef.current = scrollHeight;
      lastPinnedClientHeightRef.current = clientHeight;
      lastScrollTopRef.current = scrollTop;
      stickToBottomRef.current = true;
      setShowScrollDown(false);
      return;
    }
    atBottomCachedUntilRef.current = 0;
    const virtualScrollToBottom = virtualScrollToBottomRef.current;
    // Reconcile LegendList only for explicit/open-settle pins. During normal
    // streaming growth its scrollToEnd request settles asynchronously against
    // virtualizer state, which can lag the DOM row measurement by a frame and
    // leave the transcript visibly above the end. A direct tagged write pins
    // the already-laid-out scroller synchronously; its scroll event keeps the
    // virtualizer's offset in sync.
    if (reconcileVirtualizer && virtualScrollToBottom) {
      beginVirtualizerLayoutChange();
      virtualScrollToBottom();
    }
    // Reconciliation can synchronously change geometry. Only the normal direct
    // pin may reuse this pass's snapshot; never retain it across callbacks.
    writeBottomPin(el, reconcileVirtualizer ? el : { scrollHeight, clientHeight });
  }

  function syncLayoutNow(geometry?: ScrollGeometry) {
    if (stickToBottomRef.current) {
      scrollToBottom({}, geometry);
      return;
    }
    syncBottomStateFromLayout();
  }

  function cancelScheduledLayoutSync() {
    if (layoutSyncRafRef.current !== null) {
      cancelAnimationFrame(layoutSyncRafRef.current);
      layoutSyncRafRef.current = null;
    }
    if (layoutSyncSecondRafRef.current !== null) {
      cancelAnimationFrame(layoutSyncSecondRafRef.current);
      layoutSyncSecondRafRef.current = null;
    }
  }

  function hasScheduledLayoutSync() {
    return layoutSyncRafRef.current !== null || layoutSyncSecondRafRef.current !== null;
  }

  function syncLayoutNowAndAfterPaint() {
    observeScrollElements();
    if (!stickToBottomRef.current && hasScheduledLayoutSync()) return;
    const el = scrollRef.current;
    const geometry =
      el && stickToBottomRef.current
        ? { scrollHeight: el.scrollHeight, clientHeight: el.clientHeight }
        : undefined;
    const layoutHeightChanged =
      !!geometry &&
      (geometry.scrollHeight !== lastPinnedScrollHeightRef.current ||
        geometry.clientHeight !== lastPinnedClientHeightRef.current);

    // Height-driven sticky pins must run in this frame. Cancel any pending
    // coalesce so an earlier open-storm schedule cannot defer the write.
    if (layoutHeightChanged && stickToBottomRef.current) {
      cancelScheduledLayoutSync();
      syncLayoutNow(geometry);
      return;
    }

    if (hasScheduledLayoutSync()) return;
    // During an active panel/divider drag the viewport changes every frame.
    // Collapse ResizeObserver updates to a single coalesced rAF (no synchronous
    // read, no chained settle passes) so the content still reflows and stays
    // bottom-pinned live, but we do at most one forced reflow per frame. The
    // drag-end reconcile below runs the full settle.
    //
    // Same coalescing while the initial thread-open settle is still running, and
    // for a short window after open while the virtualizer finishes measuring
    // mounted rows — otherwise each ResizeObserver tick stacks sync
    // scrollToBottom + two follow-up paints.
    if (
      shouldCoalesceLayoutSync({
        isPanelResizing: isPanelResizing(),
        initialScrollSettled,
        now: performance.now(),
        threadOpenCoalesceUntil: threadOpenCoalesceUntilRef.current,
      })
    ) {
      layoutSyncRafRef.current = requestAnimationFrame(() => {
        layoutSyncRafRef.current = null;
        syncLayoutNow();
      });
      return;
    }
    syncLayoutNow(geometry);
    layoutSyncRafRef.current = requestAnimationFrame(() => {
      layoutSyncRafRef.current = null;
      syncLayoutNow();
      layoutSyncSecondRafRef.current = requestAnimationFrame(() => {
        layoutSyncSecondRafRef.current = null;
        syncLayoutNow();
      });
    });
  }

  function cancelScheduledInitialSettle() {
    if (initialSettleRafRef.current !== null) {
      cancelAnimationFrame(initialSettleRafRef.current);
      initialSettleRafRef.current = null;
    }
    if (initialSettleSecondRafRef.current !== null) {
      cancelAnimationFrame(initialSettleSecondRafRef.current);
      initialSettleSecondRafRef.current = null;
    }
    if (initialSettleRevealRafRef.current !== null) {
      cancelAnimationFrame(initialSettleRevealRafRef.current);
      initialSettleRevealRafRef.current = null;
    }
    if (initialSettleRevealTimeoutRef.current !== null) {
      window.clearTimeout(initialSettleRevealTimeoutRef.current);
      initialSettleRevealTimeoutRef.current = null;
    }
    initialRevealGeometryRef.current = null;
  }

  function cancelScheduledExplicitPin() {
    if (explicitPinRafRef.current !== null) {
      cancelAnimationFrame(explicitPinRafRef.current);
      explicitPinRafRef.current = null;
    }
    if (explicitPinSecondRafRef.current !== null) {
      cancelAnimationFrame(explicitPinSecondRafRef.current);
      explicitPinSecondRafRef.current = null;
    }
  }

  function hasInitialRevealTakeover() {
    return (
      promptAnchoredRef.current ||
      !stickToBottomRef.current ||
      readerFollow?.isFollowing() === false
    );
  }

  function scheduleInitialRevealFrameCheck() {
    initialSettleRevealRafRef.current = requestAnimationFrame(() => {
      initialSettleRevealRafRef.current = null;
      checkInitialRevealRef.current?.();
    });
  }

  const checkInitialRevealGeometry = useEffectEvent(() => {
    if (initialScrollSettled) return;
    const el = scrollRef.current;
    if (!el || el.clientHeight <= 0) {
      scheduleInitialRevealFrameCheck();
      return;
    }
    const current = {
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      scrollTop: el.scrollTop,
      virtualizerLayoutChangeEpoch: initialRevealLayoutChangeEpochRef.current,
    };
    const previous = initialRevealGeometryRef.current;
    const geometryStable =
      previous !== null &&
      current.scrollHeight === previous.scrollHeight &&
      current.clientHeight === previous.clientHeight &&
      current.scrollTop === previous.scrollTop &&
      current.virtualizerLayoutChangeEpoch === previous.virtualizerLayoutChangeEpoch;
    // A reader, search jump, or anchored prompt can take over while hidden.
    // In that case reveal its position without pinning to the tail.
    if (
      geometryStable ||
      hasInitialRevealTakeover() ||
      (hasRecentUserScrollIntent() && !isElementAtBottom(current))
    ) {
      initialRevealGeometryRef.current = null;
      if (geometryStable && initialLayoutReady && !isCompactLayoutViewport()) {
        // Stable measured rows can commit before the current paint.
        flushSync(onInitialScrollSettled);
      } else {
        onInitialScrollSettled();
      }
      return;
    }

    // LegendList's hidden anchor adjustments can arm the anti-drag holdoff
    // without any real reader takeover. The direct write below is tagged and
    // synchronous; no post-onLoad scrollToEnd is allowed to defer past reveal.
    pinHoldoffUntilRef.current = 0;
    writeBottomPin(el, current);
    initialRevealGeometryRef.current = { ...current, scrollTop: lastScrollTopRef.current };
    scheduleInitialRevealFrameCheck();
  });
  useLayoutEffect(() => {
    checkInitialRevealRef.current = () => checkInitialRevealGeometry();
    return () => {
      checkInitialRevealRef.current = null;
    };
  }, []);

  function scheduleExplicitPinSettle() {
    cancelScheduledExplicitPin();
    explicitPinRafRef.current = requestAnimationFrame(() => {
      explicitPinRafRef.current = null;
      const el = scrollRef.current;
      if (!el || !stickToBottomRef.current || hasRecentUserScrollIntent()) return;
      // LegendList's scrollToEnd can apply its measured end offset after the
      // synchronous DOM pin, leaving the viewport one row-gap above the real
      // bottom. Reassert the direct pin after that virtualizer update, then
      // once more after the following paint for late row measurement.
      writeBottomPin(el);
      explicitPinSecondRafRef.current = requestAnimationFrame(() => {
        explicitPinSecondRafRef.current = null;
        const settledEl = scrollRef.current;
        if (!settledEl || !stickToBottomRef.current || hasRecentUserScrollIntent()) return;
        writeBottomPin(settledEl);
      });
    });
  }

  const scheduleInitialScrollSettle = useEffectEvent(() => {
    cancelScheduledInitialSettle();
    initialSettleRafRef.current = requestAnimationFrame(() => {
      initialSettleRafRef.current = null;
      scrollToBottom({ reconcileVirtualizer: true });
      initialSettleSecondRafRef.current = requestAnimationFrame(() => {
        initialSettleSecondRafRef.current = null;
        scrollToBottom({ reconcileVirtualizer: true });
        // LegendList applies the second scrollToEnd reconciliation on its own
        // next animation frame. Keep the initially hidden transcript hidden
        // through that frame, then pin once more before revealing it. Safari
        // otherwise exposes one paint at the estimated offset before the
        // measured tail moves into its final position.
        initialSettleRevealRafRef.current = requestAnimationFrame(() => {
          initialSettleRevealRafRef.current = null;
          const revealSettledTranscript = (forceBottomPin: boolean) => {
            initialSettleRevealTimeoutRef.current = null;
            // The hidden settle passes above already reconciled LegendList.
            // Finish with a direct DOM pin only: another scrollToEnd here
            // schedules a deferred virtualizer offset that can overwrite the
            // correct pin on the first visible paint.
            if (forceBottomPin) {
              const el = scrollRef.current;
              if (el) {
                // The delayed PWA transcript is still hidden and cannot have
                // meaningful user scroll intent. LegendList can nevertheless
                // emit an upward anchor-adjustment scroll and arm the normal
                // anti-drag holdoff. Clear that synthetic state and make the
                // final pre-reveal pin unconditional.
                userScrollIntentUntilRef.current = 0;
                pinHoldoffUntilRef.current = 0;
                writeBottomPin(el);
              }
            } else {
              // The hidden reconcile passes are done. Finish only after the
              // direct-pinned viewport stays unchanged for a consecutive frame.
              checkInitialRevealGeometry();
              return;
            }
            onInitialScrollSettled();
          };
          if (initialScrollRevealDelayMs > 0) {
            const revealAfterLatestVirtualizerSettle = () => {
              const remainingMs =
                initialRevealLayoutChangeUntilRef.current +
                initialScrollRevealDelayMs -
                performance.now();
              if (remainingMs > 0) {
                // A later LegendList measurement can extend the deadline after
                // this timer was armed. Re-check at every wake-up so reveal is
                // always delayMs after the final initial-layout signal. Live
                // stream growth uses a separate scroll-safety deadline.
                initialSettleRevealTimeoutRef.current = window.setTimeout(
                  revealAfterLatestVirtualizerSettle,
                  remainingMs,
                );
                return;
              }
              revealSettledTranscript(true);
            };
            // The opt-in mobile delay begins after the virtualizer's actual
            // layout-settle deadline, not merely after the rAF that requested
            // scrollToEnd. Safari/LegendList can apply its measured anchor
            // later inside this window.
            revealAfterLatestVirtualizerSettle();
          } else {
            revealSettledTranscript(false);
          }
        });
      });
    });
  });

  const forceInitialScrollReveal = useEffectEvent(() => {
    if (initialScrollSettled) return;
    cancelScheduledInitialSettle();
    const el = scrollRef.current;
    if (el && !hasInitialRevealTakeover() && !hasRecentUserScrollIntent()) {
      pinHoldoffUntilRef.current = 0;
      writeBottomPin(el);
    }
    onInitialScrollSettled();
  });

  useImperativeHandle(ref, () => ({
    beginVirtualizerLayoutChange,
    beginLiveVirtualizerLayoutChange,
    disableStickToBottom,
    anchorToPrompt: () => {
      disableStickToBottom();
      userScrollIntentUntilRef.current = 0;
      userScrollTowardEndUntilRef.current = 0;
      promptAnchoredRef.current = true;
      // The ready callback re-anchors after LegendList reports the reply space.
      promptReplySpaceShownRef.current = reservedReplySpace(scrollRef.current) > 0;
    },
    isStickToBottom: () => stickToBottomRef.current,
    markUserScrollIntent,
    markUserScrollTowardEnd,
    hasRecentUserScrollIntent,
    noteProgrammaticScroll,
    isThreadOpenSettling: () => performance.now() < threadOpenCoalesceUntilRef.current,
    onContentHeightChange: syncLayoutNowAndAfterPaint,
  }));

  useLayoutEffect(() => {
    // Activity reconnects effects without opening a new thread or resetting its reader.
    if (initializedThreadRef.current === threadId) return;
    initializedThreadRef.current = threadId;
    promptAnchoredRef.current = false;
    readerFollow?.resume();
    cancelScheduledPin();
    cancelScheduledLayoutSync();
    cancelScheduledExplicitPin();
    threadOpenCoalesceUntilRef.current = performance.now() + THREAD_OPEN_COALESCE_MS;
    invalidateBottomPin();
    lastSeenScrollHeightRef.current = scrollRef.current?.scrollHeight ?? 0;
    lastSeenClientHeightRef.current = scrollRef.current?.clientHeight ?? 0;
    scrollToBottom({ reconcileVirtualizer: true });
    scheduleInitialScrollSettle();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- scroll reset is keyed to thread changes; the helper reads refs/state setters only.
  }, [threadId]);

  const revealMeasuredInitialLayout = useEffectEvent(() => {
    const el = scrollRef.current;
    if (!el || el.clientHeight <= 0) return;
    // LegendList's onLoad follows row measurement and initial scrolling, but
    // the rest of the virtual tail can still be positioned over the next
    // paints. Replace only the fallback's reconciling frames; the shared
    // pre-reveal check still pins directly and waits for stable geometry.
    cancelScheduledInitialSettle();
    cancelScheduledPin();
    scheduleInitialRevealFrameCheck();
  });
  useLayoutEffect(() => {
    if (!initialLayoutReady || initialScrollSettled || initialScrollRevealDelayMs > 0) return;
    revealMeasuredInitialLayout();
  }, [initialLayoutReady, initialScrollSettled, initialScrollRevealDelayMs, threadId]);

  useEffect(() => {
    if (initialScrollSettled) return;
    const watchdog = window.setTimeout(forceInitialScrollReveal, INITIAL_SCROLL_REVEAL_WATCHDOG_MS);
    return () => window.clearTimeout(watchdog);
  }, [initialScrollSettled, threadId]);

  // Preserve the bottom pin when the surrounding thread layout changes, but
  // keep the user's place if they already scrolled up. Run synchronously —
  // dock expand/collapse can shift scrollTop without changing scrollHeight,
  // and open-storm coalesce would otherwise leave the view stranded for a frame.
  useLayoutEffect(() => {
    if (layoutChangeToken === initialLayoutChangeTokenRef.current) return;
    initialLayoutChangeTokenRef.current = layoutChangeToken;
    cancelScheduledLayoutSync();
    invalidateBottomPin();
    syncLayoutNow();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- effect is keyed to layout token changes; the helper reads refs/state setters only.
  }, [layoutChangeToken]);

  // Scroll to bottom when the composer signals a fresh user submission.
  // Token increments per submit, so consecutive sends still re-trigger.
  const initialScrollTokenRef = useRef(scrollToBottomToken);
  useLayoutEffect(() => {
    if (scrollToBottomToken === initialScrollTokenRef.current) return;
    initialScrollTokenRef.current = scrollToBottomToken;
    promptAnchoredRef.current = false;
    // A fresh submission explicitly resumes following the tail, even if it
    // lands inside the short scroll-away intent window.
    userScrollIntentUntilRef.current = 0;
    readerFollow?.resume();
    scrollToBottom({ reconcileVirtualizer: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- helper reads refs/state setters only.
  }, [scrollToBottomToken]);

  const resumeReaderAtEnd = useEffectEvent(() => {
    resumeReaderFollowing();
    scrollToBottom({ reconcileVirtualizer: true });
    scheduleExplicitPinSettle();
  });

  // eslint-disable-next-line react-hooks/exhaustive-deps -- scroll listener is keyed to the scroller/thread; helpers close over refs.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const handleScroll = () => {
      const prevScrollTop = lastScrollTopRef.current;
      const nextScrollTop = el.scrollTop;
      lastScrollTopRef.current = nextScrollTop;
      const isProgrammaticScroll = consumeProgrammaticScroll(nextScrollTop);
      if (
        iosTouchScroll &&
        !isProgrammaticScroll &&
        (touchActiveRef.current || performance.now() < iosMomentumUntilRef.current)
      ) {
        iosMomentumUntilRef.current = performance.now() + IOS_MOMENTUM_SETTLE_MS;
      }
      // The direct pin already recorded this exact destination and geometry.
      // Its asynchronous scroll event acknowledges that write; reading layout
      // again can flush the next streamed commit before the resize observer.
      // Compensations that move the offset, upward moves, and reader scrolls
      // still take the full geometry path below.
      if (
        isProgrammaticScroll &&
        stickToBottomRef.current &&
        nextScrollTop === prevScrollTop &&
        lastSeenScrollHeightRef.current === lastPinnedScrollHeightRef.current &&
        lastSeenClientHeightRef.current === lastPinnedClientHeightRef.current
      ) {
        return;
      }
      const nextScrollHeight = el.scrollHeight;
      const scrollHeightShrunk = nextScrollHeight < lastSeenScrollHeightRef.current;
      const scrollHeightGrew = nextScrollHeight > lastSeenScrollHeightRef.current;
      lastSeenScrollHeightRef.current = nextScrollHeight;
      const nextClientHeight = el.clientHeight;
      const viewportHeightChanged = nextClientHeight !== lastSeenClientHeightRef.current;
      lastSeenClientHeightRef.current = nextClientHeight;
      if (!isProgrammaticScroll && nextScrollTop !== prevScrollTop) invalidateBottomPin();
      const hasRecentUserIntent = hasRecentUserScrollIntent();
      // Programmatic stick-to-bottom only moves down. Skip layout reads / button
      // updates for those events — CDP profiles spent tens of ms here per switch.
      if (
        shouldIgnoreProgrammaticPinScroll({
          stickToBottom: stickToBottomRef.current,
          prevScrollTop,
          nextScrollTop,
        })
      ) {
        return;
      }
      const isVirtualizerLayoutChange =
        performance.now() <= virtualizerLayoutChangeUntilRef.current;
      const isAtBottom = isElementAtBottom({
        scrollHeight: nextScrollHeight,
        clientHeight: nextClientHeight,
        scrollTop: nextScrollTop,
      });
      // Release on upward scroll away from the bottom (native scrollbar thumb —
      // often no pointerdown). Layout clamps that shrink scrollHeight and
      // virtualizer anchor adjustments keep sticky, including the frame where
      // LegendList moves scrollTop before scrollHeight updates. A real
      // wheel/touch/pointer gesture is still allowed to release during those
      // layout windows. Our own scrollTop writes are tagged via
      // noteProgrammaticScroll.
      if (
        shouldReleaseStickToBottom({
          prevScrollTop,
          nextScrollTop,
          isAtBottom,
          isProgrammaticScroll,
          scrollHeightShrunk,
          scrollHeightGrew,
          viewportHeightChanged,
          isVirtualizerLayoutChange,
          hasRecentUserScrollIntent: hasRecentUserIntent,
        })
      ) {
        // Arm intent so ResizeObserver / streaming re-pins stay blocked for the
        // rest of the thumb drag (which may never have set intent itself).
        markUserScrollIntent();
        promptAnchoredRef.current = false;
        disableStickToBottomRef.current();
        if (!isContentAtBottom(el)) readerFollow?.pause();
      } else if (
        shouldReenableStickToBottom({
          prevScrollTop,
          nextScrollTop,
          isAtBottom,
          hasRecentUserScrollIntent: hasRecentUserIntent,
        })
      ) {
        // Don't re-enable sticky when the user is actively scrolling upward but
        // is still within `BOTTOM_EPSILON_PX` of the bottom — otherwise a tiny
        // wheel-up gets snapped back by the next streaming delta.
        if (readerFollow?.isFollowing() === false || promptAnchoredRef.current) {
          // Streaming keeps a layout window open almost continuously, so a
          // downward wheel is what identifies the reader during it.
          const userReturnedToEnd =
            !isProgrammaticScroll &&
            nextScrollTop > prevScrollTop &&
            (hasRecentUserIntent ||
              performance.now() <= userScrollTowardEndUntilRef.current ||
              (!scrollHeightShrunk &&
                !scrollHeightGrew &&
                !viewportHeightChanged &&
                !isVirtualizerLayoutChange));
          if (userReturnedToEnd) {
            if (
              iosTouchScroll &&
              (touchActiveRef.current || performance.now() < iosMomentumUntilRef.current)
            ) {
              // Resume following without calling scrollTop mid-momentum (which
              // would cancel iOS bottom rubber-band physics).
              promptAnchoredRef.current = false;
              stickToBottomRef.current = true;
              readerFollow?.resume();
              setShowScrollDown(false);
              return;
            }
            resumeReaderAtEnd();
            return;
          }
        } else {
          stickToBottomRef.current = true;
        }
      }
      if (
        stickToBottomRef.current &&
        !isAtBottom &&
        !isProgrammaticScroll &&
        !viewportHeightChanged &&
        nextScrollTop < prevScrollTop
      ) {
        if (touchFirstPointer) {
          // Only re-pin immediately when no touch drag or iOS momentum glide is
          // active; a touch drag that started on a button/disclosure skips
          // pointerdown intent and must not be yanked back to the bottom.
          if (touchActiveRef.current || performance.now() < iosMomentumUntilRef.current) {
            markUserScrollIntent();
            promptAnchoredRef.current = false;
            disableStickToBottomRef.current();
            if (!isContentAtBottom(el)) readerFollow?.pause();
          } else {
            pinHoldoffUntilRef.current = 0;
            atBottomCachedUntilRef.current = 0;
            writeBottomPin(el);
          }
        } else {
          // Desktop native scrollbar thumbs can emit scroll without pointer
          // events. Hold pins off briefly so a real drag keeps re-arming the
          // guard, while a one-shot virtualizer adjustment lets it lapse and
          // the next streaming pin reattaches. See scrollToBottom.
          pinHoldoffUntilRef.current = performance.now() + PIN_HOLDOFF_MS;
        }
      }
      setShowScrollDown(
        readerFollow?.isFollowing() === false ||
          nextShowScrollDown({
            stickToBottom: stickToBottomRef.current,
            isAtBottom: isContentAtBottom(el),
          }),
      );
    };

    let touchStartY: number | null = null;
    const handleTouchStart = (event: TouchEvent) => {
      touchActiveRef.current = true;
      touchStartY = event.touches[0]?.clientY ?? null;
    };
    const handleTouchMove = (event: TouchEvent) => {
      const y = event.touches[0]?.clientY;
      if (y === undefined || touchStartY === null) return;
      const dy = y - touchStartY;
      if (Math.abs(dy) < TOUCH_DRAG_THRESHOLD_PX) return;
      markUserScrollIntent();
      if (dy > 0) {
        // Dragging finger downward scrolls toward older messages. Always
        // release sticky mode even if the touch started on a button/link.
        disableStickToBottomRef.current();
      } else {
        markUserScrollTowardEnd();
      }
    };
    const handleTouchEnd = () => {
      touchActiveRef.current = false;
      touchStartY = null;
      if (iosTouchScroll) {
        iosMomentumUntilRef.current = performance.now() + IOS_MOMENTUM_SETTLE_MS;
      }
    };

    lastScrollTopRef.current = el.scrollTop;
    lastSeenScrollHeightRef.current = el.scrollHeight;
    lastSeenClientHeightRef.current = el.clientHeight;
    handleScroll();
    el.addEventListener("scroll", handleScroll, { passive: true });
    if (touchFirstPointer || iosTouchScroll) {
      el.addEventListener("touchstart", handleTouchStart, { passive: true });
      el.addEventListener("touchmove", handleTouchMove, { passive: true });
      el.addEventListener("touchend", handleTouchEnd, { passive: true });
      el.addEventListener("touchcancel", handleTouchEnd, { passive: true });
    }
    return () => {
      el.removeEventListener("scroll", handleScroll);
      if (touchFirstPointer || iosTouchScroll) {
        el.removeEventListener("touchstart", handleTouchStart);
        el.removeEventListener("touchmove", handleTouchMove);
        el.removeEventListener("touchend", handleTouchEnd);
        el.removeEventListener("touchcancel", handleTouchEnd);
      }
      touchActiveRef.current = false;
      iosMomentumUntilRef.current = 0;
    };
  }, [scrollRef, threadId, touchFirstPointer, iosTouchScroll, readerFollow]);

  const syncPinnedContentChange = useEffectEvent((initialReveal: boolean) => {
    atBottomCachedUntilRef.current = 0;
    if (initialScrollSettled && !initialReveal) {
      // Actual content/scroller resizes pin pre-paint through the observer.
      // Keep one fallback for same-size changes and late content attachment,
      // without reconciling the virtualizer on every structural stream update.
      if (pinRafRef.current !== null) return;
      pinRafRef.current = requestAnimationFrame(() => {
        pinRafRef.current = null;
        observeScrollElements();
        if (!stickToBottomRef.current || hasRecentUserScrollIntent()) return;
        scrollToBottom();
      });
      return;
    }
    cancelScheduledPin();
    if (stickToBottomRef.current) {
      scrollToBottom({ reconcileVirtualizer: true });
      if (!initialScrollSettled) {
        scheduleInitialScrollSettle();
      }
    }
    pinRafRef.current = requestAnimationFrame(() => {
      pinRafRef.current = null;
      if (!stickToBottomRef.current) return;
      scrollToBottom({ reconcileVirtualizer: true });
      if (!initialScrollSettled) {
        scheduleInitialScrollSettle();
      }
    });
  });

  useLayoutEffect(() => {
    const becameSettled = initialScrollSettled && !previousInitialScrollSettledRef.current;
    previousInitialScrollSettledRef.current = initialScrollSettled;
    // Measured readiness already owns the pending reveal. A second settle
    // here would re-arm the frames that its layout effect just cancelled.
    if (initialLayoutReady && !initialScrollSettled && initialScrollRevealDelayMs === 0) return;
    // Both measured readiness and the delayed reveal already pinned the DOM.
    // Re-running scrollToEnd because the reveal state changed would let
    // LegendList apply another deferred anchor offset to the visible viewport.
    if (becameSettled && (initialScrollRevealDelayMs > 0 || initialLayoutReady)) {
      cancelScheduledInitialSettle();
      cancelScheduledPin();
      return;
    }
    syncPinnedContentChange(becameSettled);
    // The submit signal can arrive before the optimistic user row is mounted.
    // Keying this settle to the tail entry as well re-pins after that row
    // actually changes the virtualized content height. Manual scrollback stays
    // untouched because syncPinnedContentChange only follows an active sticky
    // bottom anchor.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- pinning is keyed to tail/loader visibility changes; the effect event reads latest layout refs.
  }, [tailEntryId, tailLoaderVisible, initialScrollSettled, initialLayoutReady]);

  // When a panel/divider drag ends, the coalesced in-drag syncs above skipped
  // the full settle pass. Run it once now so the final bottom-pin / scroll-down
  // button state is correct against the settled layout.
  useLayoutEffect(
    () =>
      subscribePanelResize((resizing) => {
        if (resizing) return;
        cancelScheduledLayoutSync();
        syncLayoutNowAndAfterPaint();
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- subscribe once; the callback reads mutable layout refs and stable store actions.
    [],
  );

  useEffect(() => cancelScheduledLayoutSync, []);
  useEffect(() => cancelScheduledInitialSettle, []);
  useEffect(() => cancelScheduledExplicitPin, []);
  useEffect(() => cancelScheduledPin, []);

  function resumeReaderFollowing() {
    promptAnchoredRef.current = false;
    // Keep reply space the prompt still has; clearing it would shrink the
    // transcript under the reader and pull the prompt down.
    if (reservedReplySpace(scrollRef.current) <= 0) {
      clearChatPromptAnchor(threadId);
    }
    // The button is an explicit request to resume following the tail. Do not
    // let the short scroll-away intent window discard the first press.
    userScrollIntentUntilRef.current = 0;
    if (readerFollow?.isFollowing() === false) {
      // Commit the live page before reading/pinning its refreshed row geometry.
      flushSync(() => readerFollow.resume());
    }
  }

  function handleScrollButtonPress() {
    resumeReaderFollowing();
    scrollToBottom({ reconcileVirtualizer: true });
    scheduleExplicitPinSettle();
  }

  const showControl = showScrollDown || props.historyLoading === true;
  const button = (
    <span className="contents" aria-hidden={!showControl}>
      <Button
        isIconOnly
        variant="tertiary"
        size="sm"
        aria-label={t`Scroll to bottom`}
        isDisabled={!showControl}
        onPress={handleScrollButtonPress}
        /* Same 28px glass pill as the composer bubbles. In the fallback it is
         centered via a negative margin, not `-translate-x-1/2`: HeroUI's pressed
         state animates `transform`, which would fight a translate and snap the
         button sideways on click. */
        className={`${floatingBubbleIconClass} text-muted transition-[opacity,color] duration-200 ease-out hover:text-foreground ${
          bubbleSlot ? "" : "absolute bottom-4 left-1/2 z-10 -ml-3.5"
        } ${showControl ? "opacity-100" : "pointer-events-none opacity-0"}`}
      >
        {props.historyLoading ? (
          <span aria-hidden="true" className="flex" data-chat-history-status="loading">
            <PixelLoader size="xs" />
          </span>
        ) : (
          <ArrowDown className="size-3.5" strokeWidth={2.5} />
        )}
      </Button>
      {props.historyLoading ? (
        <span role="status" className="sr-only">
          <Trans>Loading earlier messages…</Trans>
        </span>
      ) : null}
    </span>
  );

  return bubbleSlot ? createPortal(button, bubbleSlot) : button;
}

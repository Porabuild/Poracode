import { describe, expect, it } from "vitest";
import {
  BOTTOM_EPSILON_PX,
  distanceFromBottom,
  isElementAtBottom,
  nextShowScrollDown,
  shouldCoalesceLayoutSync,
  shouldIgnoreProgrammaticPinScroll,
  shouldMarkUserScrollIntentFromPointerTarget,
  shouldReenableStickToBottom,
  shouldReleaseStickToBottom,
  shouldSkipScrollToBottomWrite,
  shouldTrustCachedAtBottom,
  nextAtBottomCacheUntil,
  shouldRepinForContentGrowth,
  readChatEndSpaceSize,
  writeChatEndSpaceSize,
} from "./chatScrollGeometry";

function scroller(partial: { scrollHeight: number; scrollTop: number; clientHeight: number }) {
  return partial;
}

describe("chatScrollGeometry", () => {
  it("treats within-epsilon distance as at bottom", () => {
    // distance = scrollHeight - scrollTop - clientHeight = 1000 - 896 - 100 = 4
    expect(
      isElementAtBottom(scroller({ scrollHeight: 1000, scrollTop: 896, clientHeight: 100 })),
    ).toBe(true);
    expect(
      distanceFromBottom(scroller({ scrollHeight: 1000, scrollTop: 896, clientHeight: 100 })),
    ).toBe(4);
    expect(BOTTOM_EPSILON_PX).toBe(4);
  });

  describe("shouldSkipScrollToBottomWrite", () => {
    describe("skips scrollTop writes when already pinned at the same content height", () => {
      it("scrollHeight 1000, scrollTop 900, clientHeight 100, lastPinnedScrollHeight 1000", () => {
        expect(
          shouldSkipScrollToBottomWrite({
            scrollHeight: 1000,
            scrollTop: 900,
            clientHeight: 100,
            lastPinnedScrollHeight: 1000,
          }),
        ).toBe(true);
      });

      it("scrollHeight 1000, scrollTop 800, clientHeight 100, lastPinnedScrollHeight 1000", () => {
        expect(
          shouldSkipScrollToBottomWrite({
            scrollHeight: 1000,
            scrollTop: 800,
            clientHeight: 100,
            lastPinnedScrollHeight: 1000,
          }),
        ).toBe(false);
      });

      it("scrollHeight 0, scrollTop 0, clientHeight 0, lastPinnedScrollHeight 0", () => {
        expect(
          shouldSkipScrollToBottomWrite({
            scrollHeight: 0,
            scrollTop: 0,
            clientHeight: 0,
            lastPinnedScrollHeight: 0,
          }),
        ).toBe(false);
      });
    });

    describe("does not skip the pin write when content height shrinks (tool collapse)", () => {
      it("scrollTop 700", () => {
        // Sticky + collapse: scrollHeight drops while scrollTop may still look
        // "at bottom" (or overscrolled). Skipping the write stranded the view.
        expect(
          shouldSkipScrollToBottomWrite({
            scrollHeight: 800,
            scrollTop: 700,
            clientHeight: 100,
            lastPinnedScrollHeight: 1000,
          }),
        ).toBe(false);
      });

      it("scrollTop 800", () => {
        expect(
          shouldSkipScrollToBottomWrite({
            scrollHeight: 800,
            scrollTop: 800,
            clientHeight: 100,
            lastPinnedScrollHeight: 1000,
          }),
        ).toBe(false);
      });
    });
  });

  it("does not skip the pin write when content height grows", () => {
    expect(
      shouldSkipScrollToBottomWrite({
        scrollHeight: 1200,
        scrollTop: 1100,
        clientHeight: 100,
        lastPinnedScrollHeight: 1000,
      }),
    ).toBe(false);
  });

  describe("shouldIgnoreProgrammaticPinScroll", () => {
    describe("ignores downward programmatic pin scrolls while sticky", () => {
      it("stickToBottom true, prevScrollTop 100, nextScrollTop 120", () => {
        expect(
          shouldIgnoreProgrammaticPinScroll({
            stickToBottom: true,
            prevScrollTop: 100,
            nextScrollTop: 120,
          }),
        ).toBe(true);
      });

      it("stickToBottom true, prevScrollTop 120, nextScrollTop 120", () => {
        expect(
          shouldIgnoreProgrammaticPinScroll({
            stickToBottom: true,
            prevScrollTop: 120,
            nextScrollTop: 120,
          }),
        ).toBe(true);
      });

      it("stickToBottom true, prevScrollTop 120, nextScrollTop 100", () => {
        expect(
          shouldIgnoreProgrammaticPinScroll({
            stickToBottom: true,
            prevScrollTop: 120,
            nextScrollTop: 100,
          }),
        ).toBe(false);
      });

      it("stickToBottom false, prevScrollTop 100, nextScrollTop 120", () => {
        expect(
          shouldIgnoreProgrammaticPinScroll({
            stickToBottom: false,
            prevScrollTop: 100,
            nextScrollTop: 120,
          }),
        ).toBe(false);
      });
    });
  });

  describe("shouldReleaseStickToBottom", () => {
    // releases sticky on upward user scroll but ignores layout-driven height changes.
    it("an upward scroll at a stable height", () => {
      // Native scrollbar thumbs often never fire pointerdown — only scroll — so
      // stable-height movement must not require a prior user-scroll-intent flag.
      // Layout clamps and virtualizer anchor adjustments keep sticky.
      expect(
        shouldReleaseStickToBottom({
          prevScrollTop: 200,
          nextScrollTop: 150,
          isAtBottom: false,
          isProgrammaticScroll: false,
          scrollHeightShrunk: false,
          scrollHeightGrew: false,
          viewportHeightChanged: false,
          isVirtualizerLayoutChange: false,
          hasRecentUserScrollIntent: false,
        }),
      ).toBe(true);
    });

    it("a programmatic upward scroll", () => {
      expect(
        shouldReleaseStickToBottom({
          prevScrollTop: 200,
          nextScrollTop: 150,
          isAtBottom: false,
          isProgrammaticScroll: true,
          scrollHeightShrunk: false,
          scrollHeightGrew: false,
          viewportHeightChanged: false,
          isVirtualizerLayoutChange: false,
          hasRecentUserScrollIntent: false,
        }),
      ).toBe(false);
    });

    it("an upward scroll when content shrinks", () => {
      expect(
        shouldReleaseStickToBottom({
          prevScrollTop: 200,
          nextScrollTop: 150,
          isAtBottom: false,
          isProgrammaticScroll: false,
          scrollHeightShrunk: true,
          scrollHeightGrew: false,
          viewportHeightChanged: false,
          isVirtualizerLayoutChange: false,
          hasRecentUserScrollIntent: false,
        }),
      ).toBe(false);
    });

    it("an upward scroll that stays at the bottom", () => {
      expect(
        shouldReleaseStickToBottom({
          prevScrollTop: 200,
          nextScrollTop: 150,
          isAtBottom: true,
          isProgrammaticScroll: false,
          scrollHeightShrunk: false,
          scrollHeightGrew: false,
          viewportHeightChanged: false,
          isVirtualizerLayoutChange: false,
          hasRecentUserScrollIntent: false,
        }),
      ).toBe(false);
    });

    it("content growth without recent user scroll", () => {
      expect(
        shouldReleaseStickToBottom({
          prevScrollTop: 200,
          nextScrollTop: 150,
          isAtBottom: false,
          isProgrammaticScroll: false,
          scrollHeightShrunk: false,
          scrollHeightGrew: true,
          viewportHeightChanged: false,
          isVirtualizerLayoutChange: false,
          hasRecentUserScrollIntent: false,
        }),
      ).toBe(false);
    });

    it("content growth with recent user scroll", () => {
      expect(
        shouldReleaseStickToBottom({
          prevScrollTop: 200,
          nextScrollTop: 150,
          isAtBottom: false,
          isProgrammaticScroll: false,
          scrollHeightShrunk: false,
          scrollHeightGrew: true,
          viewportHeightChanged: false,
          isVirtualizerLayoutChange: false,
          hasRecentUserScrollIntent: true,
        }),
      ).toBe(true);
    });

    it("a virtualizer layout change without recent user scroll", () => {
      expect(
        shouldReleaseStickToBottom({
          prevScrollTop: 200,
          nextScrollTop: 150,
          isAtBottom: false,
          isProgrammaticScroll: false,
          scrollHeightShrunk: false,
          scrollHeightGrew: false,
          viewportHeightChanged: false,
          isVirtualizerLayoutChange: true,
          hasRecentUserScrollIntent: false,
        }),
      ).toBe(false);
    });

    it("a virtualizer layout change with recent user scroll", () => {
      expect(
        shouldReleaseStickToBottom({
          prevScrollTop: 200,
          nextScrollTop: 150,
          isAtBottom: false,
          isProgrammaticScroll: false,
          scrollHeightShrunk: false,
          scrollHeightGrew: false,
          viewportHeightChanged: false,
          isVirtualizerLayoutChange: true,
          hasRecentUserScrollIntent: true,
        }),
      ).toBe(true);
    });

    it("a viewport resize without recent user scroll", () => {
      expect(
        shouldReleaseStickToBottom({
          prevScrollTop: 200,
          nextScrollTop: 150,
          isAtBottom: false,
          isProgrammaticScroll: false,
          scrollHeightShrunk: false,
          scrollHeightGrew: false,
          viewportHeightChanged: true,
          isVirtualizerLayoutChange: false,
          hasRecentUserScrollIntent: false,
        }),
      ).toBe(false);
    });
  });

  it("does not arm scroll-intent for in-chat control clicks", () => {
    const button = document.createElement("button");
    const nested = document.createElement("span");
    button.append(nested);
    document.body.append(button);
    expect(shouldMarkUserScrollIntentFromPointerTarget(button)).toBe(false);
    expect(shouldMarkUserScrollIntentFromPointerTarget(nested)).toBe(false);

    const link = document.createElement("a");
    link.href = "#";
    document.body.append(link);
    expect(shouldMarkUserScrollIntentFromPointerTarget(link)).toBe(false);

    const blank = document.createElement("div");
    document.body.append(blank);
    expect(shouldMarkUserScrollIntentFromPointerTarget(blank)).toBe(true);
    expect(shouldMarkUserScrollIntentFromPointerTarget(null)).toBe(false);

    button.remove();
    link.remove();
    blank.remove();
  });

  it("does not arm scroll-intent for ARIA-role controls (React Aria / HeroUI)", () => {
    for (const role of [
      "button",
      "link",
      "checkbox",
      "radio",
      "switch",
      "option",
      "tab",
      "slider",
      "menuitem",
      "menuitemcheckbox",
      "menuitemradio",
    ]) {
      const el = document.createElement("div");
      el.setAttribute("role", role);
      const nested = document.createElement("span");
      el.append(nested);
      document.body.append(el);
      expect(shouldMarkUserScrollIntentFromPointerTarget(nested), `role=${role}`).toBe(false);
      el.remove();
    }
  });

  describe("shouldReenableStickToBottom", () => {
    describe("re-enables sticky at bottom unless the user is still scrolling up", () => {
      it("prevScrollTop 100, nextScrollTop 120, hasRecentUserScrollIntent true", () => {
        expect(
          shouldReenableStickToBottom({
            prevScrollTop: 100,
            nextScrollTop: 120,
            isAtBottom: true,
            hasRecentUserScrollIntent: true,
          }),
        ).toBe(true);
      });

      it("prevScrollTop 120, nextScrollTop 118, hasRecentUserScrollIntent true", () => {
        expect(
          shouldReenableStickToBottom({
            prevScrollTop: 120,
            nextScrollTop: 118,
            isAtBottom: true,
            hasRecentUserScrollIntent: true,
          }),
        ).toBe(false);
      });

      it("prevScrollTop 120, nextScrollTop 118, hasRecentUserScrollIntent false", () => {
        expect(
          shouldReenableStickToBottom({
            prevScrollTop: 120,
            nextScrollTop: 118,
            isAtBottom: true,
            hasRecentUserScrollIntent: false,
          }),
        ).toBe(true);
      });
    });
  });

  describe("nextShowScrollDown", () => {
    describe("shows the scroll-down button only when unpinned and not at bottom", () => {
      it("stickToBottom false, isAtBottom false", () => {
        expect(nextShowScrollDown({ stickToBottom: false, isAtBottom: false })).toBe(true);
      });

      it("stickToBottom true, isAtBottom false", () => {
        expect(nextShowScrollDown({ stickToBottom: true, isAtBottom: false })).toBe(false);
      });

      it("stickToBottom false, isAtBottom true", () => {
        expect(nextShowScrollDown({ stickToBottom: false, isAtBottom: true })).toBe(false);
      });
    });
  });

  describe("shouldTrustCachedAtBottom", () => {
    describe("trusts a recent at-bottom cache until its deadline when height is unchanged", () => {
      it("now 100, scrollHeight 1000, clientHeight 200", () => {
        expect(
          shouldTrustCachedAtBottom({
            now: 100,
            cachedUntil: 400,
            scrollHeight: 1000,
            lastPinnedScrollHeight: 1000,
            clientHeight: 200,
            lastPinnedClientHeight: 200,
          }),
        ).toBe(true);
      });

      it("now 400, scrollHeight 1000, clientHeight 200", () => {
        expect(
          shouldTrustCachedAtBottom({
            now: 400,
            cachedUntil: 400,
            scrollHeight: 1000,
            lastPinnedScrollHeight: 1000,
            clientHeight: 200,
            lastPinnedClientHeight: 200,
          }),
        ).toBe(false);
      });

      it("now 100, scrollHeight 1200, clientHeight 200", () => {
        expect(
          shouldTrustCachedAtBottom({
            now: 100,
            cachedUntil: 400,
            scrollHeight: 1200,
            lastPinnedScrollHeight: 1000,
            clientHeight: 200,
            lastPinnedClientHeight: 200,
          }),
        ).toBe(false);
      });

      it("now 100, scrollHeight 1000, clientHeight 200, reconcileVirtualizer true", () => {
        expect(
          shouldTrustCachedAtBottom({
            now: 100,
            cachedUntil: 400,
            scrollHeight: 1000,
            lastPinnedScrollHeight: 1000,
            clientHeight: 200,
            lastPinnedClientHeight: 200,
            reconcileVirtualizer: true,
          }),
        ).toBe(false);
      });

      it("now 100, scrollHeight 1000, clientHeight 240", () => {
        expect(
          shouldTrustCachedAtBottom({
            now: 100,
            cachedUntil: 400,
            scrollHeight: 1000,
            lastPinnedScrollHeight: 1000,
            clientHeight: 240,
            lastPinnedClientHeight: 200,
          }),
        ).toBe(false);
      });
    });
  });

  describe("nextAtBottomCacheUntil", () => {
    describe("extends the at-bottom cache through the open coalesce window", () => {
      it("coalesceUntil 500", () => {
        expect(nextAtBottomCacheUntil({ now: 100, frameCacheMs: 16, coalesceUntil: 500 })).toBe(
          500,
        );
      });

      it("coalesceUntil 50", () => {
        expect(nextAtBottomCacheUntil({ now: 100, frameCacheMs: 16, coalesceUntil: 50 })).toBe(116);
      });
    });
  });

  describe("shouldRepinForContentGrowth", () => {
    describe("only re-pins during open storm when content or viewport height changes", () => {
      it("stickToBottom true, now 100, scrollHeight 1000, clientHeight 200", () => {
        expect(
          shouldRepinForContentGrowth({
            stickToBottom: true,
            now: 100,
            coalesceUntil: 400,
            scrollHeight: 1000,
            lastPinnedScrollHeight: 1000,
            clientHeight: 200,
            lastPinnedClientHeight: 200,
          }),
        ).toBe(false);
      });

      it("stickToBottom true, now 100, scrollHeight 1100, clientHeight 200", () => {
        expect(
          shouldRepinForContentGrowth({
            stickToBottom: true,
            now: 100,
            coalesceUntil: 400,
            scrollHeight: 1100,
            lastPinnedScrollHeight: 1000,
            clientHeight: 200,
            lastPinnedClientHeight: 200,
          }),
        ).toBe(true);
      });

      it("stickToBottom true, now 100, scrollHeight 1000, clientHeight 240", () => {
        expect(
          shouldRepinForContentGrowth({
            stickToBottom: true,
            now: 100,
            coalesceUntil: 400,
            scrollHeight: 1000,
            lastPinnedScrollHeight: 1000,
            clientHeight: 240,
            lastPinnedClientHeight: 200,
          }),
        ).toBe(true);
      });

      it("stickToBottom true, now 500, scrollHeight 1000, clientHeight 200", () => {
        expect(
          shouldRepinForContentGrowth({
            stickToBottom: true,
            now: 500,
            coalesceUntil: 400,
            scrollHeight: 1000,
            lastPinnedScrollHeight: 1000,
            clientHeight: 200,
            lastPinnedClientHeight: 200,
          }),
        ).toBe(true);
      });

      it("stickToBottom false, now 100, scrollHeight 1000, clientHeight 200", () => {
        expect(
          shouldRepinForContentGrowth({
            stickToBottom: false,
            now: 100,
            coalesceUntil: 400,
            scrollHeight: 1000,
            lastPinnedScrollHeight: 1000,
            clientHeight: 200,
            lastPinnedClientHeight: 200,
          }),
        ).toBe(true);
      });
    });
  });

  describe("shouldCoalesceLayoutSync", () => {
    // coalesces layout sync during panel resize and thread-open storms.
    it("a panel resize", () => {
      expect(
        shouldCoalesceLayoutSync({
          isPanelResizing: true,
          initialScrollSettled: true,
          now: 1000,
          threadOpenCoalesceUntil: 0,
        }),
      ).toBe(true);
    });

    it("initial scroll that has yet to settle", () => {
      expect(
        shouldCoalesceLayoutSync({
          isPanelResizing: false,
          initialScrollSettled: false,
          now: 1000,
          threadOpenCoalesceUntil: 0,
        }),
      ).toBe(true);
    });

    it("settled scroll during the open window", () => {
      expect(
        shouldCoalesceLayoutSync({
          isPanelResizing: false,
          initialScrollSettled: true,
          now: 100,
          threadOpenCoalesceUntil: 400,
        }),
      ).toBe(true);
    });

    it("settled scroll after the open window", () => {
      expect(
        shouldCoalesceLayoutSync({
          isPanelResizing: false,
          initialScrollSettled: true,
          now: 500,
          threadOpenCoalesceUntil: 400,
        }),
      ).toBe(false);
    });
  });

  describe("chatEndSpaceSize dataset helpers", () => {
    it("reads null when unreported and numeric values when reported", () => {
      const el = document.createElement("div");
      expect(readChatEndSpaceSize(null)).toBeNull();
      expect(readChatEndSpaceSize(el)).toBeNull();

      writeChatEndSpaceSize(el, 0);
      expect(el.dataset.chatEndSpaceSize).toBe("0");
      expect(readChatEndSpaceSize(el)).toBe(0);

      writeChatEndSpaceSize(el, 240);
      expect(readChatEndSpaceSize(el)).toBe(240);

      writeChatEndSpaceSize(el, null);
      expect(el.dataset.chatEndSpaceSize).toBeUndefined();
      expect(readChatEndSpaceSize(el)).toBeNull();
    });
  });
});

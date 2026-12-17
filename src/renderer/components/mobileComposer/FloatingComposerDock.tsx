import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties, FocusEvent as ReactFocusEvent, ReactNode } from "react";
import { keyboardDebug } from "./composerKeyboardDebug";
import { recallKeyboardHeight } from "./keyboardFocusShared";
import { isAndroidRuntime } from "./mobilePlatform";
import { isTouchLikePointerEvent } from "./pointerModality";
import { suppressNextGhostTap } from "./suppressGhostTap";
import { useBubbleGrowAnimation } from "./useBubbleGrowAnimation";
import { getComposerInput, useComposerKeyboard } from "./useComposerKeyboard";
import { useMobileBackHandler } from "@/renderer/components/common/mobileSheetStack";

const KEYBOARD_VISIBILITY_OFFSET_VAR = "--m-keyboard-visibility-offset";
const COLLAPSE_CONTENT_SWAP_MS = 100;
const NON_COMPOSER_INPUT_SELECTOR =
  ".poracode-composer-send, [data-composer-voice], .poracode-composer-add-menu, .poracode-selection-chip, [data-selection-preview-dialog]";
const COLLAPSE_FOCUS_GUARD_MS = 250;
const COMPOSER_OVERLAY_SELECTOR = [
  '[data-slot^="popover-"]',
  '[data-slot$="-popover"]',
  '[role="menu"]',
  '[role="listbox"]',
  ".poracode-mention-popover",
  ".m-sheet",
  ".m-sheet-backdrop",
].join(",");

/** Presses/focuses that belong to the composer UI, not to the collapsed launcher tap. */
function isComposerOwnedTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    (target.closest(NON_COMPOSER_INPUT_SELECTOR) !== null ||
      target.closest(COMPOSER_OVERLAY_SELECTOR) !== null)
  );
}

function resetCompactComposerScroll(
  root: HTMLElement | null,
  // Identifies the composer document being reset: thread switches reuse the
  // same collapsed bubble for another draft, so the caller's effect re-runs on
  // its change. Traced (not branched on) — every document's collapsed input
  // restarts at its first line.
  composerKey: string | null | undefined,
): void {
  const input = getComposerInput(root);
  if (!input) return;
  keyboardDebug("dock-reset-compact-scroll", { composerKey });
  input.scrollTop = 0;
  input.scrollLeft = 0;
}

export function FloatingComposerDock(props: {
  readonly children: ReactNode;
  /**
   * Content pinned above the composer bubble, inside the dock. The bubble clips
   * its own overflow to the collapsed control line, so chrome that must stay
   * visible while collapsed (info chips, pending steer, runtime requests) lives
   * here — still inside the dock, so it rides the same keyboard
   * lift and sits above the collapse scrim.
   */
  readonly aboveBubble?: ReactNode | undefined;
  readonly keyboardKey: string | null | undefined;
  readonly scrimLabel: string;
  readonly collapsedTapLabel?: string | undefined;
  readonly dockClassName?: string | undefined;
  readonly bubbleClassName?: string | undefined;
  readonly expanded?: boolean | undefined;
  /**
   * Pin the dock collapsed: no expansion from a tap, a focus, or a controlled
   * `expanded`. Used while a blocking approval/question is open above the bubble
   * — the card owns the surface, and the composer must not open over it. The
   * collapsed pill stays usable as a one-line input (deny-with-feedback), so it
   * still takes the keyboard lift while focused.
   */
  readonly expansionLocked?: boolean | undefined;
  readonly focusOnExpand?: boolean | undefined;
  /** Semantic editor state; unlike DOM emptiness this is stable across WebKit's filler `<br>`. */
  readonly inputHasContent?: boolean | undefined;
  /**
   * The thread's agent turn is running. The collapsed empty pill keeps its
   * pinned stop control visible for this state, so the turn can be interrupted
   * without typing first.
   */
  readonly working?: boolean | undefined;
  /**
   * When to flip the collapsing content to its compact metrics
   * (data-compact-content), in ms from the start of the collapse. Must land
   * inside the transparent window of the host's content-collapse keyframes;
   * defaults to the shared midpoint swap.
   */
  readonly collapseContentSwapMs?: number | undefined;
  /**
   * Collapse on an outside press without mounting the blocking scrim, allowing
   * the original background interaction to continue. Used by desktop PWA
   * layouts; touch layouts retain the modal scrim and keyboard choreography.
   */
  readonly nonBlockingOutsidePress?: boolean | undefined;
  /** Collapse (and drop the scrim) when the composer input loses focus. */
  readonly collapseOnFocusLoss?: boolean | undefined;
  readonly onExpandedChange?: ((expanded: boolean) => void) | undefined;
  readonly onComposerFocusChange?: ((focused: boolean) => void) | undefined;
  /**
   * Reports the dock's rendered height (border-box px) as it grows and shrinks,
   * so the host view can keep floating chrome (e.g. the scroll-to-bottom pin,
   * the info chips) clear of the composer. Covers `aboveBubble` too — chrome
   * anchored to this height must clear the whole dock, not just the bubble.
   */
  readonly onDockHeightChange?: ((height: number, dock: HTMLElement) => void) | undefined;
}) {
  const dockRef = useRef<HTMLDivElement | null>(null);
  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const [internalExpanded, setInternalExpanded] = useState(false);
  // Suppresses the expand transitions for the guarded-focus path: the input
  // must sit at its FINAL geometry before focus() runs inside the gesture, or
  // iOS evaluates the mid-animation position and pans the layout viewport to
  // reveal it (reads as the keyboard pushing the page). Cleared after the
  // expansion has painted so later offset reconciliation animates normally.
  const [instantExpand, setInstantExpand] = useState(false);
  const instantExpandVersionRef = useRef(0);
  const instantExpandReleaseRafRef = useRef(0);
  // Latches a focus-loss collapse so the owned-state reset below can adjust
  // during render while the callback + blur still fire once from an effect.
  const [focusLossCollapsed, setFocusLossCollapsed] = useState(false);
  const expansionLocked = props.expansionLocked === true;
  const expanded = expansionLocked ? false : (props.expanded ?? internalExpanded);
  const wasExpandedRef = useRef(expanded);
  const collapsedUntilRef = useRef(0);
  // One-shot guard for the focus-on-expand path below: the guarded-focus
  // choreography focuses the composer itself, so the expansion it caused must
  // not trigger a second programmatic focus. Owned state (reset during render
  // on document switches, set from event paths) with a ref mirror for stable
  // reads inside effects and callbacks.
  const [skipNextFocusOnExpand, setSkipNextFocusOnExpand] = useState(false);
  const skipNextFocusOnExpandRef = useRef(skipNextFocusOnExpand);
  useLayoutEffect(() => {
    skipNextFocusOnExpandRef.current = skipNextFocusOnExpand;
  }, [skipNextFocusOnExpand]);
  const onComposerFocusChange = props.onComposerFocusChange;
  const androidRuntime = isAndroidRuntime();

  // The expanded contenteditable scrolls internally to keep the caret at the
  // end of a multiline draft. WebKit preserves that scrollTop after the editor
  // is clamped to one line, which makes the compact pill show whichever line
  // was last under the caret instead of the draft's first line. Reset before
  // the collapsed commit paints so the real first line is the one centered in
  // the compact control.
  useLayoutEffect(() => {
    if (expanded) return;
    resetCompactComposerScroll(bubbleRef.current, props.keyboardKey);
  }, [expanded, props.keyboardKey]);

  const setExpanded = (next: boolean) => {
    if (next && expansionLocked) return;
    if (next) {
      setFocusLossCollapsed(false);
    } else {
      setSkipNextFocusOnExpand(false);
    }
    if (props.expanded === undefined) {
      setInternalExpanded(next);
    }
    props.onExpandedChange?.(next);
  };
  const preseedAndroidKeyboardOffset = () => {
    if (!androidRuntime) return;
    const rememberedHeight = recallKeyboardHeight();
    if (rememberedHeight > 0) {
      document.documentElement.style.setProperty(
        KEYBOARD_VISIBILITY_OFFSET_VAR,
        `${rememberedHeight}px`,
      );
    }
  };
  const beginInstantExpand = () => {
    instantExpandVersionRef.current += 1;
    window.cancelAnimationFrame(instantExpandReleaseRafRef.current);
    setInstantExpand(true);
  };
  const releaseInstantExpandAfterFocus = () => {
    const version = instantExpandVersionRef.current;
    window.cancelAnimationFrame(instantExpandReleaseRafRef.current);
    instantExpandReleaseRafRef.current = window.requestAnimationFrame(() => {
      if (instantExpandVersionRef.current === version) setInstantExpand(false);
    });
  };

  const { focusComposer, dismissKeyboard, inputFocused, liftOffset, measuringKeyboard } =
    useComposerKeyboard(bubbleRef, props.keyboardKey, {
      onBeforeGuardedFocus: () => {
        preseedAndroidKeyboardOffset();
        keyboardDebug("dock-before-guarded-focus-expand", {
          expanded,
          controlled: props.expanded !== undefined,
        });
        skipNextFocusOnExpandRef.current = true;
        beginInstantExpand();
        setExpanded(true);
        onComposerFocusChange?.(true);
      },
      onAfterGuardedFocus: releaseInstantExpandAfterFocus,
      onGuardedFocusCancelled: releaseInstantExpandAfterFocus,
      onKeyboardProbeExpand: () => {
        preseedAndroidKeyboardOffset();
        keyboardDebug("dock-direct-focus-expand-animated", {
          expanded,
          controlled: props.expanded !== undefined,
        });
        setSkipNextFocusOnExpand(true);
        setExpanded(true);
        onComposerFocusChange?.(true);
      },
      onRememberedKeyboardProbeExpand: () => {
        // A remembered keyboard height lets the dock occupy its final lifted
        // position while the fixed primer raises the keyboard. Keep this flip
        // instant too: if the dock animates up from the page edge, the thread
        // composer visibly rides the keyboard and can still be mid-transition
        // when the real editable takes focus. The completion path repeats the
        // instant commit with the freshly measured height before the caret
        // lands.
        preseedAndroidKeyboardOffset();
        keyboardDebug("dock-probe-expand-instant", {
          expanded,
          controlled: props.expanded !== undefined,
        });
        skipNextFocusOnExpandRef.current = true;
        beginInstantExpand();
        setExpanded(true);
        onComposerFocusChange?.(true);
      },
      onKeyboardProbeStart: () => {
        preseedAndroidKeyboardOffset();
        keyboardDebug("dock-keyboard-probe-start-no-expand", {
          expanded,
          controlled: props.expanded !== undefined,
        });
        onComposerFocusChange?.(true);
      },
      onKeyboardDismiss: () => {
        // When the user dismisses the iOS software keyboard (Done/dismiss key),
        // collapse the dock unless a composer menu or sheet is open on top of it.
        if (!expanded || document.querySelector(COMPOSER_OVERLAY_SELECTOR) !== null) return;
        collapsedUntilRef.current = performance.now() + COLLAPSE_FOCUS_GUARD_MS;
        setExpanded(false);
        onComposerFocusChange?.(false);
        const active = document.activeElement;
        if (active instanceof HTMLElement && bubbleRef.current?.contains(active)) {
          active.blur();
        }
      },
    });

  useEffect(() => () => window.cancelAnimationFrame(instantExpandReleaseRafRef.current), []);

  // Hiding the keyboard (dismiss key, tapping the iOS "Done" bar) never taps
  // the scrim, so nothing would collapse the dock: the shell compacts via
  // :focus-within CSS while the backdrop lingers. `inputFocused` is already
  // debounced against the guarded-focus dance, so its falling edge is the
  // collapse signal. Toolbar taps don't blur (React Aria presses keep the
  // editable focused), so they never trip this.
  const collapseOnFocusLoss = props.collapseOnFocusLoss;
  const onExpandedChange = props.onExpandedChange;
  const expandedControlled = props.expanded !== undefined;
  // The owned-state reset adjusts during render (not in an effect); the latch
  // below carries the collapse into an effect that still fires the callback +
  // blur exactly once per falling edge.
  const [prevCollapseFocus, setPrevCollapseFocus] = useState(inputFocused);
  if (prevCollapseFocus !== inputFocused) {
    setPrevCollapseFocus(inputFocused);
    if (collapseOnFocusLoss && prevCollapseFocus && !inputFocused && expanded) {
      if (!expandedControlled) setInternalExpanded(false);
      setFocusLossCollapsed(true);
    } else if (inputFocused) {
      setFocusLossCollapsed(false);
    }
  }
  useEffect(() => {
    if (!focusLossCollapsed) return;
    onExpandedChange?.(false);
    const active = document.activeElement;
    // The dismiss key hides the keyboard WITHOUT blurring; drop the leftover
    // focus so the :focus-within chrome collapses together with the dock.
    if (active instanceof HTMLElement && bubbleRef.current?.contains(active)) {
      active.blur();
    }
  }, [focusLossCollapsed, onExpandedChange]);

  // Reset per-document composer state when the keyboard document switches
  // (thread switches reuse this dock). Adjusted during render with identical
  // mount semantics (every mount-time reset is a no-op against the lazy
  // initializers above).
  const [prevKeyboardKey, setPrevKeyboardKey] = useState(props.keyboardKey);
  if (prevKeyboardKey !== props.keyboardKey) {
    setPrevKeyboardKey(props.keyboardKey);
    if (props.expanded === undefined) {
      setInternalExpanded(false);
    }
    setFocusLossCollapsed(false);
    setSkipNextFocusOnExpand(false);
  }
  const [prevExpandedProp, setPrevExpandedProp] = useState(props.expanded);
  if (prevExpandedProp !== props.expanded) {
    setPrevExpandedProp(props.expanded);
    if (props.expanded === undefined) {
      setInternalExpanded(false);
    }
  }

  useEffect(() => {
    if (props.focusOnExpand && expanded && !wasExpandedRef.current) {
      if (skipNextFocusOnExpandRef.current) {
        keyboardDebug("dock-skip-focus-on-expand-after-guarded-focus");
      } else {
        onComposerFocusChange?.(true);
        focusComposer("focus-on-expand");
      }
    } else if (!expanded && wasExpandedRef.current) {
      // Programmatic collapse (e.g. after sending a message) must disarm any
      // in-flight guarded-focus settle timer or cold keyboard probe so a late
      // blur/focusout cannot re-focus the editable and pop the composer back open.
      collapsedUntilRef.current = performance.now() + COLLAPSE_FOCUS_GUARD_MS;
      dismissKeyboard();
      onComposerFocusChange?.(false);
    }
    wasExpandedRef.current = expanded;
  }, [dismissKeyboard, expanded, focusComposer, props.focusOnExpand, onComposerFocusChange]);

  useEffect(() => {
    onComposerFocusChange?.(inputFocused);
  }, [inputFocused, onComposerFocusChange]);

  const onDockHeightChange = props.onDockHeightChange;
  useEffect(() => {
    const dock = dockRef.current;
    if (!onDockHeightChange || !dock) return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (entry) onDockHeightChange(entry.borderBoxSize?.[0]?.blockSize ?? dock.offsetHeight, dock);
    });
    observer.observe(dock);
    // The keyboard lift moves the dock with a transform, which resizes nothing;
    // report again once that motion settles or the viewport changes.
    const report = () => onDockHeightChange(dock.offsetHeight, dock);
    const onTransitionEnd = (event: TransitionEvent) => {
      if (event.target === dock) report();
    };
    dock.addEventListener("transitionend", onTransitionEnd);
    window.addEventListener("resize", report);
    return () => {
      observer.disconnect();
      dock.removeEventListener("transitionend", onTransitionEnd);
      window.removeEventListener("resize", report);
    };
  }, [onDockHeightChange]);

  // An instant keyboard lift has no transition to end; re-measure once per lift.
  const reportedLiftRef = useRef<number | null>(null);
  useEffect(() => {
    const dock = dockRef.current;
    if (!dock || !onDockHeightChange || reportedLiftRef.current === liftOffset) return;
    reportedLiftRef.current = liftOffset;
    onDockHeightChange(dock.offsetHeight, dock);
  }, [liftOffset, onDockHeightChange]);

  useEffect(
    () => () => {
      onComposerFocusChange?.(false);
    },
    [onComposerFocusChange],
  );

  const collapse = () => {
    keyboardDebug("dock-scrim-collapse", { expanded, measuringKeyboard });
    collapsedUntilRef.current = performance.now() + COLLAPSE_FOCUS_GUARD_MS;
    setExpanded(false);
    dismissKeyboard();
    onComposerFocusChange?.(false);
  };

  useMobileBackHandler(expanded, collapse);

  const expandAndFocus = (pointerType?: string) => {
    collapsedUntilRef.current = 0;
    focusComposer("compact-composer", pointerType);
  };

  const handleFocusCapture = (event: ReactFocusEvent<HTMLDivElement>) => {
    if (expansionLocked) return;
    if (performance.now() < collapsedUntilRef.current) return;
    if (isComposerOwnedTarget(event.target)) return;
    if (event.target instanceof HTMLElement && !expanded) {
      setExpanded(true);
    }
  };
  // The backdrop belongs to the whole focus sequence: it rises with the
  // keyboard during the cold measurement probe and stays up through the
  // expansion, so the probe → expand handoff never blinks it.
  const showScrim = expanded || measuringKeyboard;
  const nonBlockingOutsidePress = props.nonBlockingOutsidePress === true;
  useEffect(() => {
    if (!showScrim || !nonBlockingOutsidePress) return;

    const handlePointerDown = (event: PointerEvent) => {
      if (event.button !== 0) return;
      const target = event.target;
      // Containment is tested against the whole dock, not just the bubble: the
      // action docks (approvals, pending steer) render above the bubble but are
      // part of this composer surface. Answering an approval on the desktop PWA
      // must not read as an outside press and collapse the composer under it.
      if (!(target instanceof Node) || dockRef.current?.contains(target)) return;
      // Composer menus are portaled outside the bubble. They belong to the
      // current interaction and must not collapse their owning composer.
      if (target instanceof Element && target.closest(COMPOSER_OVERLAY_SELECTOR)) return;

      keyboardDebug("dock-background-collapse", { expanded, measuringKeyboard });
      setSkipNextFocusOnExpand(false);
      if (!expandedControlled) setInternalExpanded(false);
      onExpandedChange?.(false);
      onComposerFocusChange?.(false);
      (document.activeElement as HTMLElement | null)?.blur?.();
    };

    document.addEventListener("pointerdown", handlePointerDown, true);
    return () => document.removeEventListener("pointerdown", handlePointerDown, true);
  }, [
    expanded,
    expandedControlled,
    measuringKeyboard,
    nonBlockingOutsidePress,
    onComposerFocusChange,
    onExpandedChange,
    showScrim,
  ]);
  // A remembered keyboard height pre-positions the expanded dock during the
  // probe (liftOffset pins to it), so only a truly unknown height — a zero
  // lift — hides the dock until the measurement lands.
  const hideDockForMeasuring = measuringKeyboard && liftOffset === 0;
  // Measured-px height pin for the expand/collapse flip; null lets the CSS
  // (auto height, control-line/viewport max-height caps) own the bubble.
  const bubblePin = useBubbleGrowAnimation(bubbleRef, expanded, instantExpand);
  // Keep the expanded inner layout mounted while the outer bubble shrinks —
  // dropping data-expanded at the start would snap the toolbar/input to their
  // compact absolute positions inside a still-tall wrapper. data-collapsing
  // marks the shrink window so the CSS can cross-fade the chrome (toolbar out,
  // summary in, compact input metrics) in sync with the height tween; by the
  // time the pin releases everything already sits at compact values.
  const visuallyExpanded = expanded || bubblePin !== null;
  const collapsing = !expanded && bubblePin !== null;
  const collapseContentSwapMs = props.collapseContentSwapMs ?? COLLAPSE_CONTENT_SWAP_MS;
  const [compactCollapseContent, setCompactCollapseContent] = useState(false);
  // Reset during render so every collapse opens its single 0.2s envelope with
  // full content before the timer below flips to compact metrics mid-fade.
  // The timer itself stays in the effect (a side effect); only the synchronous
  // reset moves out of it.
  const [prevCollapsing, setPrevCollapsing] = useState(collapsing);
  if (prevCollapsing !== collapsing) {
    setPrevCollapsing(collapsing);
    setCompactCollapseContent(false);
  }
  useEffect(() => {
    if (!collapsing) return;
    const timeout = window.setTimeout(() => {
      setCompactCollapseContent(true);
    }, collapseContentSwapMs);
    return () => window.clearTimeout(timeout);
  }, [collapsing, collapseContentSwapMs]);
  const bubbleStyle: CSSProperties = {};
  if (bubblePin !== null) {
    bubbleStyle.height = bubblePin.height;
    if (bubblePin.maxHeight !== null) bubbleStyle.maxHeight = bubblePin.maxHeight;
  }

  return (
    <>
      {showScrim && !nonBlockingOutsidePress ? (
        <button
          type="button"
          className="m-compose-scrim"
          aria-label={props.scrimLabel}
          onClick={collapse}
        />
      ) : null}
      <div
        ref={dockRef}
        className={props.dockClassName ?? "m-compose-dock"}
        data-expanded={visuallyExpanded || undefined}
        data-locked={expansionLocked || undefined}
        {...(expansionLocked && inputFocused && liftOffset > 0 ? { "data-lifted": "" } : {})}
        data-collapsing={collapsing || undefined}
        data-compact-content={(collapsing && compactCollapseContent) || undefined}
        data-input-has-content={props.inputHasContent || undefined}
        data-thread-working={props.working || undefined}
        data-android-runtime={androidRuntime || undefined}
        data-instant-expand={instantExpand || undefined}
        data-measuring-keyboard={hideDockForMeasuring || undefined}
        style={{ "--m-keyboard-offset": `${liftOffset}px` } as CSSProperties}
      >
        {props.aboveBubble}
        <div
          ref={bubbleRef}
          className={["m-compose-bubble", props.bubbleClassName].filter(Boolean).join(" ")}
          style={bubbleStyle}
          data-height-animating={bubblePin !== null || undefined}
          onFocusCapture={handleFocusCapture}
          onPointerDownCapture={(event) => {
            if (!props.collapsedTapLabel || visuallyExpanded || expansionLocked) return;
            if (isComposerOwnedTarget(event.target)) return;
            event.preventDefault();
            event.stopPropagation();
            expandAndFocus(event.pointerType);
            if (isTouchLikePointerEvent(event.nativeEvent)) suppressNextGhostTap();
          }}
        >
          {props.children}
          {props.collapsedTapLabel && !visuallyExpanded ? (
            <button
              type="button"
              className="m-compose-tap"
              aria-label={props.collapsedTapLabel}
              onPointerDown={(event) => {
                event.preventDefault();
                event.stopPropagation();
                expandAndFocus(event.pointerType);
                // Only touch gestures fire the delayed synthetic tap-end click;
                // arming for a mouse press would swallow a real next click.
                if (isTouchLikePointerEvent(event.nativeEvent)) suppressNextGhostTap();
              }}
              onClick={(event) => {
                const pointerType =
                  event.nativeEvent instanceof PointerEvent
                    ? event.nativeEvent.pointerType
                    : undefined;
                expandAndFocus(pointerType);
              }}
            />
          ) : null}
        </div>
      </div>
    </>
  );
}

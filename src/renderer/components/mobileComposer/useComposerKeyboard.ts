import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { RefObject } from "react";
import { describeElement, keyboardDebug } from "./composerKeyboardDebug";
import { focusWithoutScroll, lockComposeScroll, unlockComposeScroll } from "./composeScrollLock";
import {
  COLD_KEYBOARD_PROBE_TIMEOUT_MS,
  COLD_KEYBOARD_STABLE_MS,
  KEYBOARD_OPEN_THRESHOLD_PX,
  MIRRORED_POINTER_WINDOW_MS,
  SUB_KEYBOARD_PROBE_MIN_PX,
  afterNextFrame,
  afterTwoFrames,
  computeGuardedLiftOffset,
  focusKeyboardPrimer,
  getFocusSentinel,
  getKeyboardPrimer,
  isKeyboardPrimer,
  isPrimerAbandoned,
  recallKeyboardHeight,
  rememberKeyboardHeight,
  resetKeyboardHeightMemoryForTests,
} from "./keyboardFocusShared";
import { isAndroidRuntime } from "./mobilePlatform";
import { isTouchCapableDevice, isTouchLikePointerEvent } from "./pointerModality";
import { suppressNextGhostTap } from "./suppressGhostTap";
import { useKeyboardGeometry } from "./useKeyboardOffset";

/** True when the element lives in the input area that summons the keyboard. */
function isKeyboardTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    !target.closest(".poracode-selection-chip") &&
    target.closest("[data-composer-input-anchor]") !== null
  );
}

/*
 * The keyboard's height only becomes measurable AFTER its appear animation
 * ends (iOS reports the visual-viewport change once, at the end). A composer
 * sitting at the bottom edge would spend that whole animation underneath the
 * keyboard — and iOS pans the visual viewport to reveal a focused editable it
 * considers hidden, which reads as the page sliding. The height is stable per
 * device, so remember the last measured one and lift by it on later focuses.
 * Whenever a focus must raise the keyboard from closed, raise it with a fixed
 * hidden primer and focus the real composer input only after the measured
 * value arrives: focusing the editable while the keyboard is still rising
 * makes iOS pan the layout viewport (scrollY/innerHeight jump mid-animation)
 * and emit interim viewport sizes — on the first focus after load and on
 * every later focus from a dismissed keyboard alike. A remembered height
 * doesn't skip that probe — it pre-positions the visible dock during it, so
 * only the caret waits. A probe that ends with no measurable keyboard (a
 * hardware keyboard: at most its assistant bar appears) still completes the
 * focus against the real input — with no keyboard there is nothing to pan
 * for — but records the keyboard as absent: the remembered height must not
 * lift the dock over a keyboard-less screen, and further probes are skipped
 * until any keyboard height is observed again.
 *
 * The primer element, thresholds, and height memory live in
 * keyboardFocusShared.ts, shared with the files-search guarded focus
 * (useGuardedInputKeyboard).
 */
const GUARDED_FOCUS_SETTLE_MS = 450;

export function resetComposerKeyboardMemoryForTests(): void {
  resetKeyboardHeightMemoryForTests();
}

/** Focus the composer's input (a contenteditable) inside `root`. */
export function getComposerInput(root: HTMLElement | null): HTMLElement | null {
  return (
    root?.querySelector<HTMLElement>(
      '[data-composer-input-anchor] [contenteditable="true"], textarea:not(:disabled)',
    ) ?? null
  );
}

/** Programmatic compact-composer focus has no native tap location for WebKit
 * to turn into a selection, so explicitly continue the draft at its end. */
function placeComposerCaretAtEnd(input: HTMLElement): void {
  if (input.getAttribute("contenteditable") !== "true") return;
  const selection = input.ownerDocument.defaultView?.getSelection();
  if (!selection) return;
  const range = input.ownerDocument.createRange();
  range.selectNodeContents(input);
  range.collapse(false);
  selection.removeAllRanges();
  selection.addRange(range);

  // Selection placement alone does not make WebKit reveal that selection in
  // a previously scrolled contenteditable. Push its internal viewport to the
  // bottom now, then reassert after the expanded layout paints because focus
  // can restore the old compact scroll position asynchronously.
  const scrollToEnd = () => {
    input.scrollTop = input.scrollHeight;
  };
  scrollToEnd();
  input.ownerDocument.defaultView?.requestAnimationFrame(() => {
    if (input.isConnected && input.ownerDocument.activeElement === input) scrollToEnd();
  });
}

/** Focus through a fixed non-editable target so iOS does not pan before edit focus. */
function focusComposerInputFromNeutralTarget(root: HTMLElement | null): void {
  if (!root) return;
  const input = getComposerInput(root);
  if (!input) return;
  focusWithoutScroll(getFocusSentinel(root));
  focusWithoutScroll(input);
  placeComposerCaretAtEnd(input);
}

interface ComposerKeyboardOptions {
  readonly onBeforeGuardedFocus?: () => void;
  /** The real editor has received guarded focus at its final keyboard-safe geometry. */
  readonly onAfterGuardedFocus?: () => void;
  /** A primer probe ended without transferring focus to the real editor. */
  readonly onGuardedFocusCancelled?: () => void;
  readonly onKeyboardProbeStart?: () => void;
  readonly onRememberedKeyboardProbeExpand?: () => void;
  readonly onKeyboardProbeExpand?: () => void;
  /** Fired when the software keyboard dismisses (e.g. iOS Done key) while focused. */
  readonly onKeyboardDismiss?: () => void;
}

function focusComposerInputWithScrollLock(root: HTMLElement): void {
  lockComposeScroll(root);
  focusComposerInputFromNeutralTarget(root);
  lockComposeScroll(root);
}

/**
 * The one keyboard behavior shared by every mobile composer (the home bubble
 * and the live-thread composer host the same desktop composer, and must feel
 * like the same component):
 *
 * - A natively tap-focused input makes iOS pan the overflow-locked document,
 *   and the offset lingers after the keyboard goes. Taps over the input area
 *   are intercepted in the capture phase and re-issued as a programmatic
 *   focus with preventScroll — still inside the gesture, so the keyboard
 *   rises. Taps while already focused pass through (native caret placement).
 * - While the input holds focus, a scroll lock re-asserts the page offset
 *   (and keeps re-asserting across the keyboard-dismiss settle window).
 * - `liftOffset` is the keyboard height to translate the composer up by,
 *   gated on focus: iOS reports the visual-viewport change only AFTER the
 *   keyboard's dismiss animation, which would leave the composer hanging
 *   mid-screen — losing focus drops the lift immediately so the composer's
 *   transform transition animates down together with the keyboard.
 *
 * `key` retriggers the listener wiring when the hosting element is swapped
 * (e.g. the thread id changes or an empty state gives way to content).
 */
export function useComposerKeyboard(
  ref: RefObject<HTMLElement | null>,
  key: string | null | undefined,
  options: ComposerKeyboardOptions = {},
): {
  readonly focusComposer: (source?: string, pointerType?: string) => void;
  readonly dismissKeyboard: () => void;
  readonly inputFocused: boolean;
  readonly liftOffset: number;
  readonly measuringKeyboard: boolean;
} {
  const keyboardGeometry = useKeyboardGeometry();
  const rawKeyboardOffset = keyboardGeometry.visibilityOffset;
  const keyboardOffset = rawKeyboardOffset > KEYBOARD_OPEN_THRESHOLD_PX ? rawKeyboardOffset : 0;
  const rawKeyboardLiftOffset = keyboardGeometry.liftOffset;
  const keyboardLiftOffset =
    rawKeyboardLiftOffset > KEYBOARD_OPEN_THRESHOLD_PX ? rawKeyboardLiftOffset : 0;
  const useColdKeyboardPrimer = !isAndroidRuntime();
  const touchCapable = isTouchCapableDevice();
  const keyboardOffsetRef = useRef(keyboardOffset);
  const keyboardLiftOffsetRef = useRef(keyboardLiftOffset);
  const [inputFocused, setInputFocused] = useState(false);
  const [coldKeyboardProbeActive, setColdKeyboardProbeActive] = useState(false);
  const suppressNextFocusOutUnlockRef = useRef(false);
  const suppressNextKeyboardGoneCleanupRef = useRef(false);
  const guardedFocusSettleRef = useRef(false);
  const guardedFocusSettleTimerRef = useRef(0);
  const coldKeyboardStableTimerRef = useRef(0);
  const coldKeyboardProbeTimerRef = useRef(0);
  const pendingColdFocusRef = useRef(false);
  // Lift used while the probe runs, captured when it starts: the remembered
  // height must not shift under the visible dock mid-probe (interim
  // measurements update the remembered value only after the probe resolves).
  const coldProbeLiftRef = useRef(0);
  // True after a probe completed with no keyboard measurement — a hardware
  // keyboard is attached, so further probes would stall every focus. Any
  // observed keyboard height flips it back.
  const probeFutileRef = useRef(false);
  // True when the last probe proved no liftable keyboard exists on this
  // device right now. The remembered per-device height must not lift the dock
  // then — it would hang mid-air over a keyboard-less screen. Any observed
  // keyboard height flips it back.
  const keyboardAbsentRef = useRef(false);
  const onBeforeGuardedFocusRef = useRef(options.onBeforeGuardedFocus);
  const onAfterGuardedFocusRef = useRef(options.onAfterGuardedFocus);
  const onGuardedFocusCancelledRef = useRef(options.onGuardedFocusCancelled);
  const onKeyboardProbeStartRef = useRef(options.onKeyboardProbeStart);
  const onRememberedKeyboardProbeExpandRef = useRef(options.onRememberedKeyboardProbeExpand);
  const onKeyboardProbeExpandRef = useRef(options.onKeyboardProbeExpand);
  const onKeyboardDismissRef = useRef(options.onKeyboardDismiss);
  keyboardOffsetRef.current = keyboardOffset;
  keyboardLiftOffsetRef.current = keyboardLiftOffset;
  onBeforeGuardedFocusRef.current = options.onBeforeGuardedFocus;
  onAfterGuardedFocusRef.current = options.onAfterGuardedFocus;
  onGuardedFocusCancelledRef.current = options.onGuardedFocusCancelled;
  onKeyboardProbeStartRef.current = options.onKeyboardProbeStart;
  onRememberedKeyboardProbeExpandRef.current = options.onRememberedKeyboardProbeExpand;
  onKeyboardProbeExpandRef.current = options.onKeyboardProbeExpand;
  onKeyboardDismissRef.current = options.onKeyboardDismiss;

  const armGuardedFocusSettle = () => {
    guardedFocusSettleRef.current = true;
    window.clearTimeout(guardedFocusSettleTimerRef.current);
    guardedFocusSettleTimerRef.current = window.setTimeout(() => {
      guardedFocusSettleRef.current = false;
    }, GUARDED_FOCUS_SETTLE_MS);
  };

  const shouldProbeColdKeyboard = () =>
    window.visualViewport !== undefined &&
    window.visualViewport !== null &&
    keyboardOffsetRef.current === 0 &&
    useColdKeyboardPrimer &&
    !probeFutileRef.current;

  const cancelColdKeyboardProbe = (reason: string) => {
    const wasActive = pendingColdFocusRef.current || coldKeyboardProbeActive;
    if (wasActive) {
      keyboardDebug("probe-cancel", { reason });
    }
    pendingColdFocusRef.current = false;
    window.clearTimeout(coldKeyboardStableTimerRef.current);
    window.clearTimeout(coldKeyboardProbeTimerRef.current);
    setColdKeyboardProbeActive(false);
    if (wasActive) onGuardedFocusCancelledRef.current?.();
  };

  const focusComposerAfterColdKeyboardProbe = (root: HTMLElement) => {
    if (!pendingColdFocusRef.current) {
      keyboardDebug("real-focus-skip", { reason: "no-pending-probe" });
      return;
    }
    keyboardDebug("real-focus-prepare", {
      rootConnected: root.isConnected,
      keyboardOffset: keyboardOffsetRef.current,
      keyboardLiftOffset: keyboardLiftOffsetRef.current,
      recalledHeight: recallKeyboardHeight(),
    });
    pendingColdFocusRef.current = false;
    window.clearTimeout(coldKeyboardStableTimerRef.current);
    window.clearTimeout(coldKeyboardProbeTimerRef.current);
    // The offset has now been stable for the settle window — this is the
    // trustworthy per-device height (interim mid-animation values are not).
    rememberKeyboardHeight(keyboardLiftOffsetRef.current);
    // A probe that ends with no liftable offset proved there is no software
    // keyboard right now (hardware keyboard: at most its ~44px assistant bar
    // showed up). Complete the focus without any lift and skip future probes
    // until a real keyboard height is ever observed.
    const keyboardAbsent = keyboardOffsetRef.current === 0;
    keyboardAbsentRef.current = keyboardAbsent;
    if (keyboardAbsent) probeFutileRef.current = true;
    armGuardedFocusSettle();
    // The expansion (and the full-screen scrim) render hundreds of ms after
    // the tap that started the probe — past the ghost-tap guard armed at
    // pointerdown. iOS can still deliver the gesture's delayed synthesized
    // click at the original coordinates, which the scrim would catch as a
    // collapse (blurring the freshly focused input). Re-arm for that click.
    suppressNextGhostTap();
    flushSync(() => {
      onBeforeGuardedFocusRef.current?.();
      setColdKeyboardProbeActive(false);
      setInputFocused(true);
    });
    afterTwoFrames(() => {
      if (!root.isConnected) {
        keyboardDebug("real-focus-skip", { reason: "root-disconnected" });
        return;
      }
      keyboardDebug("real-focus-run", {
        keyboardOffset: keyboardOffsetRef.current,
        input: describeElement(getComposerInput(root)),
      });
      focusComposerInputWithScrollLock(root);
      onAfterGuardedFocusRef.current?.();
      keyboardDebug("real-focus-done");
    });
  };

  const scheduleColdKeyboardStableFocus = (root: HTMLElement) => {
    window.clearTimeout(coldKeyboardStableTimerRef.current);
    keyboardDebug("stable-focus-scheduled", {
      delayMs: COLD_KEYBOARD_STABLE_MS,
      keyboardOffset,
      rawKeyboardOffset,
      pendingColdFocus: pendingColdFocusRef.current,
    });
    coldKeyboardStableTimerRef.current = window.setTimeout(() => {
      keyboardDebug("stable-focus-fired", {
        keyboardOffset: keyboardOffsetRef.current,
        pendingColdFocus: pendingColdFocusRef.current,
      });
      focusComposerAfterColdKeyboardProbe(root);
    }, COLD_KEYBOARD_STABLE_MS);
  };

  const scheduleColdKeyboardProbeTimeout = (root: HTMLElement) => {
    window.clearTimeout(coldKeyboardProbeTimerRef.current);
    keyboardDebug("probe-timeout-scheduled", { delayMs: COLD_KEYBOARD_PROBE_TIMEOUT_MS });
    coldKeyboardProbeTimerRef.current = window.setTimeout(() => {
      keyboardDebug("probe-timeout-fired", {
        keyboardOffset: keyboardOffsetRef.current,
        pendingColdFocus: pendingColdFocusRef.current,
      });
      // No keyboard responded at all — the tap must still work. Complete the
      // guarded focus against the real input: with no software keyboard there
      // is nothing for iOS to pan for. The completion path records the
      // keyboard as absent, which drops any remembered-height lift and skips
      // future probes until a real keyboard height is observed.
      focusComposerAfterColdKeyboardProbe(root);
    }, COLD_KEYBOARD_PROBE_TIMEOUT_MS);
  };

  const runGuardedFocus = (
    root: HTMLElement,
    source: string,
    event?: PointerEvent | TouchEvent,
  ): boolean => {
    const target = event?.target ?? null;
    if (event && !isKeyboardTarget(target)) return false;
    keyboardDebug("start-keyboard-target", {
      source,
      target: describeElement(target instanceof Element ? target : null),
      rawKeyboardOffset,
      keyboardOffset: keyboardOffsetRef.current,
      recalledHeight: recallKeyboardHeight(),
      probeFutile: probeFutileRef.current,
      programmatic: event === undefined,
    });
    // A disabled composer (inactive thread) renders its editable with
    // contentEditable=false, so nothing here can take focus — expanding
    // would only relocate the dock with no keyboard behind it.
    const composerInput = getComposerInput(root);
    if (!composerInput) {
      keyboardDebug("start-skip", { source, reason: "no-composer-input" });
      return false;
    }

    if (pendingColdFocusRef.current) {
      event?.preventDefault();
      event?.stopPropagation();
      lockComposeScroll(root);
      keyboardDebug("start-skip", { source, reason: "pending-cold-focus" });
      focusKeyboardPrimer(root);
      return true;
    }

    const active = document.activeElement;
    const activeIsKeyboardTarget = isKeyboardTarget(active);
    if (activeIsKeyboardTarget && keyboardOffsetRef.current > 0) {
      keyboardDebug(event ? "start-native-caret" : "start-skip", {
        source,
        reason: "already-focused-keyboard-visible",
      });
      return false;
    }
    // Never let the input take the native tap-focus (iOS pans the page for
    // it); focus programmatically inside the gesture instead, with the page
    // locked first — iOS pans in the frames before any effect could run.
    event?.preventDefault();
    event?.stopPropagation();
    lockComposeScroll(root);
    if (activeIsKeyboardTarget && active instanceof HTMLElement) {
      suppressNextFocusOutUnlockRef.current = true;
    }
    // Match the collapsed composer path: never focus from the editable's
    // native tap. When this is a cold first focus, raise the keyboard through
    // a fixed primer first and wait for visualViewport before touching the
    // real composer input; otherwise focus the real input immediately.
    suppressNextKeyboardGoneCleanupRef.current = true;
    const probeColdKeyboard = shouldProbeColdKeyboard();
    keyboardDebug("guarded-focus-decision", {
      source,
      probeColdKeyboard,
      activeIsKeyboardTarget,
      keyboardOffset: keyboardOffsetRef.current,
      recalledHeight: recallKeyboardHeight(),
      probeFutile: probeFutileRef.current,
      input: describeElement(composerInput),
    });
    if (probeColdKeyboard) {
      // A device with a proven-absent keyboard must not pre-lift the dock by
      // the remembered height — nothing will occupy that space.
      const probeLift = keyboardAbsentRef.current ? 0 : recallKeyboardHeight();
      coldProbeLiftRef.current = probeLift;
      flushSync(() => {
        // With a remembered height the dock can expand right away at that
        // lift while the primer raises the keyboard — only the caret waits
        // for the measurement. The focused element during the probe is the
        // fixed primer, so iOS won't pan for the composer geometry. The dock
        // can therefore occupy the remembered final position immediately
        // (onRememberedKeyboardProbeExpand) while only the caret waits for
        // measurement. The probe-completion path calls onBeforeGuardedFocus
        // again to assert the freshly measured final geometry before the caret
        // lands.
        // Without a remembered height there is no safe position, so the
        // probe-start path keeps the dock hidden until the offset is known.
        if (recallKeyboardHeight() > 0) {
          (
            onRememberedKeyboardProbeExpandRef.current ??
            onKeyboardProbeExpandRef.current ??
            onBeforeGuardedFocusRef.current
          )?.();
        } else {
          onKeyboardProbeStartRef.current?.();
        }
        setColdKeyboardProbeActive(true);
        setInputFocused(true);
      });
      pendingColdFocusRef.current = true;
      scheduleColdKeyboardProbeTimeout(root);
      keyboardDebug("primer-focus-run", { primer: describeElement(getKeyboardPrimer(root)) });
      focusKeyboardPrimer(root);
      keyboardDebug("primer-focus-done");
    } else {
      armGuardedFocusSettle();
      flushSync(() => {
        onBeforeGuardedFocusRef.current?.();
        setColdKeyboardProbeActive(false);
        setInputFocused(true);
      });
      cancelColdKeyboardProbe("warm-focus");
      keyboardDebug("warm-real-focus-run", { input: describeElement(composerInput) });
      focusComposerInputWithScrollLock(root);
      onAfterGuardedFocusRef.current?.();
      keyboardDebug("warm-real-focus-done");
    }
    // Focusing expands the composer while the finger is still down; the
    // gesture's synthetic tap-end click would land on whatever control the
    // expansion slid under the finger (opening a menu, or blurring the
    // input and collapsing right back). Swallow that one click.
    if (event) suppressNextGhostTap();
    return true;
  };

  // Mouse input needs none of the software-keyboard choreography — no primer
  // probe, no scroll lock, no ghost-tap guard. The unfocused-input tap shield
  // (present on touch-capable devices) blocks native focus, so focus
  // programmatically and fire the expand callback synchronously like the
  // guarded path does. The keyboard-probe expand variant is preferred: with no
  // software keyboard rising there is nothing to pan for, so the expansion can
  // animate.
  const runDirectFocus = (root: HTMLElement, source: string, event?: PointerEvent): boolean => {
    if (event && !isKeyboardTarget(event.target)) return false;
    const composerInput = getComposerInput(root);
    if (!composerInput) return false;
    // Already focused → native caret placement.
    if (isKeyboardTarget(document.activeElement)) return false;
    event?.preventDefault();
    keyboardDebug("direct-focus-run", { source, input: describeElement(composerInput) });
    flushSync(() => {
      (onKeyboardProbeExpandRef.current ?? onBeforeGuardedFocusRef.current)?.();
      setColdKeyboardProbeActive(false);
      setInputFocused(true);
    });
    composerInput.focus({ preventScroll: true });
    placeComposerCaretAtEnd(composerInput);
    return true;
  };

  const dismissKeyboard = () => {
    guardedFocusSettleRef.current = false;
    window.clearTimeout(guardedFocusSettleTimerRef.current);
    suppressNextFocusOutUnlockRef.current = false;
    cancelColdKeyboardProbe("dismiss");
    unlockComposeScroll();
    setInputFocused(false);
    const active = document.activeElement;
    if (
      active instanceof HTMLElement &&
      (ref.current?.contains(active) || isKeyboardPrimer(active))
    ) {
      active.blur();
    }
  };

  const focusComposer = (source = "programmatic", pointerType?: string) => {
    const root = ref.current;
    keyboardDebug("programmatic-focus-request", {
      source,
      pointerType,
      rootConnected: root?.isConnected ?? false,
    });
    if (!root) return;
    // An explicit touch/pen pointer always takes the guarded path (even if
    // device detection failed); an explicit mouse pointer always bypasses it.
    // Without a pointer, fall back to the device classification.
    const touchPointer = pointerType === "touch" || pointerType === "pen";
    if (pointerType === "mouse" || (!touchPointer && !touchCapable)) {
      runDirectFocus(root, source);
      return;
    }
    runGuardedFocus(root, source);
  };

  useEffect(() => {
    keyboardDebug("offset-change", {
      rawKeyboardOffset,
      rawKeyboardLiftOffset,
      keyboardOffset,
      keyboardLiftOffset,
      pendingColdFocus: pendingColdFocusRef.current,
      coldKeyboardProbeActive,
      inputFocused,
      recalledHeight: recallKeyboardHeight(),
    });
    if (keyboardOffset > 0) {
      // A software keyboard exists after all — probes work on this device.
      probeFutileRef.current = false;
      keyboardAbsentRef.current = false;
      // A probe in flight sees interim mid-animation sizes; it remembers the
      // stable value itself when it resolves.
      if (!pendingColdFocusRef.current) {
        rememberKeyboardHeight(useColdKeyboardPrimer ? keyboardLiftOffset : keyboardOffset);
      }
      keyboardDebug("keyboard-measured", {
        rawKeyboardOffset,
        rawKeyboardLiftOffset,
        keyboardOffset,
        keyboardLiftOffset,
        pendingColdFocus: pendingColdFocusRef.current,
      });
      const root = ref.current;
      if (root) {
        scheduleColdKeyboardStableFocus(root);
      } else {
        cancelColdKeyboardProbe("measured-without-root");
      }
    } else if (pendingColdFocusRef.current && rawKeyboardOffset > SUB_KEYBOARD_PROBE_MIN_PX) {
      // The viewport shrank a little but never past the keyboard threshold —
      // a hardware keyboard's input-assistant bar. That IS the keyboard's
      // full response, so finish the probe once it holds stable instead of
      // stalling to the timeout. The completion path sees keyboardOffset 0
      // and records the keyboard as absent (no lift).
      const root = ref.current;
      if (root) scheduleColdKeyboardStableFocus(root);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- debug logs and helper closures read current refs; this effect is keyed to viewport offset changes
  }, [keyboardLiftOffset, keyboardOffset, rawKeyboardLiftOffset, rawKeyboardOffset, ref]);

  // iOS's keyboard-dismiss key hides the keyboard WITHOUT blurring, leaving
  // the editable as document.activeElement. Drop our lifted/locked state when
  // that happens, but don't blur the editor: the guarded pointerdown below can
  // safely refocus through the neutral sentinel. A delayed blur here races the
  // next touch-focus and can close the keyboard right after it opens.
  const prevOffsetRef = useRef(keyboardOffset);
  useEffect(() => {
    const prev = prevOffsetRef.current;
    prevOffsetRef.current = keyboardOffset;
    if (keyboardOffset > 0) {
      suppressNextKeyboardGoneCleanupRef.current = false;
      return;
    }
    if (prev > 0 && keyboardOffset === 0) {
      if (suppressNextKeyboardGoneCleanupRef.current) {
        keyboardDebug("keyboard-gone-cleanup-suppressed", { prev, keyboardOffset });
        suppressNextKeyboardGoneCleanupRef.current = false;
        return;
      }
      keyboardDebug("keyboard-gone-cleanup", { prev, keyboardOffset });
      guardedFocusSettleRef.current = false;
      window.clearTimeout(guardedFocusSettleTimerRef.current);
      unlockComposeScroll();
      cancelColdKeyboardProbe("keyboard-gone");
      // A toolbar press can blur the editor well before the viewport grows
      // back. Only a keyboard dismissal while still editing closes the dock.
      if (inputFocused) {
        setInputFocused(false);
        onKeyboardDismissRef.current?.();
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- cleanup helper reads current refs; this effect is keyed to keyboard open/close state
  }, [keyboardOffset, inputFocused]);

  useEffect(() => {
    const root = ref.current;
    if (!root) return;

    let lastGuardedTouchStartAt = 0;

    const handleTouchStart = (event: TouchEvent) => {
      if (!isKeyboardTarget(event.target)) return;
      // Only suppress a mirrored pointer event when this touch actually
      // intercepted focus. Native caret taps and selection drags must survive.
      lastGuardedTouchStartAt = runGuardedFocus(root, "touchstart", event) ? Date.now() : 0;
    };
    const handlePointerDown = (event: PointerEvent) => {
      // A new press elsewhere in the bubble is intentional, even when Safari
      // supplies no relatedTarget on blur. Let the control take focus.
      if (!isKeyboardTarget(event.target)) {
        guardedFocusSettleRef.current = false;
        window.clearTimeout(guardedFocusSettleTimerRef.current);
        return;
      }
      // Pure mouse devices carry no tap shield (see pointerModality), so the
      // click focuses natively; hybrids keep the shield for touch and need the
      // programmatic direct focus for mouse clicks.
      if (!isTouchLikePointerEvent(event)) {
        if (touchCapable) runDirectFocus(root, "pointerdown-mouse", event);
        return;
      }
      if (
        lastGuardedTouchStartAt > 0 &&
        Date.now() - lastGuardedTouchStartAt < MIRRORED_POINTER_WINDOW_MS
      ) {
        keyboardDebug("pointerdown-skip-after-touchstart", {
          target: describeElement(event.target instanceof Element ? event.target : null),
        });
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      runGuardedFocus(root, "pointerdown", event);
    };
    const handleFocusIn = (event: FocusEvent) => {
      if (!isKeyboardTarget(event.target)) return;
      keyboardDebug("focusin-composer", {
        target: describeElement(event.target instanceof Element ? event.target : null),
      });
      // No software keyboard means no post-focus viewport churn to fight.
      if (touchCapable) lockComposeScroll(root);
      setInputFocused(true);
    };
    const handleFocusOut = (event: FocusEvent) => {
      if (isKeyboardTarget(event.target) && !isKeyboardTarget(event.relatedTarget)) {
        keyboardDebug("focusout-composer", {
          target: describeElement(event.target instanceof Element ? event.target : null),
          relatedTarget: describeElement(
            event.relatedTarget instanceof Element ? event.relatedTarget : null,
          ),
          guardedSettle: guardedFocusSettleRef.current,
          suppressNext: suppressNextFocusOutUnlockRef.current,
        });
        if (suppressNextFocusOutUnlockRef.current) {
          suppressNextFocusOutUnlockRef.current = false;
          return;
        }
        if (guardedFocusSettleRef.current) {
          lockComposeScroll(root);
          afterNextFrame(() => {
            if (!root.isConnected || isKeyboardTarget(document.activeElement)) return;
            focusComposerInputWithScrollLock(root);
          });
          return;
        }
        unlockComposeScroll();
        cancelColdKeyboardProbe("composer-focusout");
        setInputFocused(false);
      }
    };
    const handleDocumentFocusOut = (event: FocusEvent) => {
      if (!pendingColdFocusRef.current) return;
      if (!isPrimerAbandoned(event, isKeyboardTarget)) return;
      keyboardDebug("primer-focusout-cancel", {
        relatedTarget: describeElement(
          event.relatedTarget instanceof Element ? event.relatedTarget : null,
        ),
      });
      cancelColdKeyboardProbe("primer-focusout");
      unlockComposeScroll();
      setInputFocused(false);
    };

    root.addEventListener("touchstart", handleTouchStart, { capture: true });
    root.addEventListener("pointerdown", handlePointerDown, true);
    root.addEventListener("focusin", handleFocusIn);
    root.addEventListener("focusout", handleFocusOut);
    document.addEventListener("focusout", handleDocumentFocusOut);
    return () => {
      root.removeEventListener("touchstart", handleTouchStart, true);
      root.removeEventListener("pointerdown", handlePointerDown, true);
      root.removeEventListener("focusin", handleFocusIn);
      root.removeEventListener("focusout", handleFocusOut);
      document.removeEventListener("focusout", handleDocumentFocusOut);
      window.clearTimeout(guardedFocusSettleTimerRef.current);
      window.clearTimeout(coldKeyboardStableTimerRef.current);
      window.clearTimeout(coldKeyboardProbeTimerRef.current);
      pendingColdFocusRef.current = false;
      guardedFocusSettleRef.current = false;
      setColdKeyboardProbeActive(false);
      unlockComposeScroll();
      setInputFocused(false);
      keyboardDebug("cleanup");
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- listeners are scoped to the composer root/key; handlers read current refs
  }, [ref, key]);

  const measuringKeyboard = inputFocused && coldKeyboardProbeActive;
  const liftOffset = computeGuardedLiftOffset({
    focused: inputFocused,
    probing: measuringKeyboard,
    coldProbeLift: coldProbeLiftRef.current,
    keyboardOffset: keyboardLiftOffset,
    recalledHeight:
      useColdKeyboardPrimer && !keyboardAbsentRef.current ? recallKeyboardHeight() : 0,
  });
  return {
    focusComposer,
    dismissKeyboard,
    inputFocused,
    liftOffset,
    measuringKeyboard,
  };
}

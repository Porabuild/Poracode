import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
  type TransitionEvent as ReactTransitionEvent,
} from "react";
import {
  DISMISS_CLOSE_EASING,
  DISMISS_CLOSE_MS,
  DISMISS_SNAP_BACK_EASING,
  DISMISS_SNAP_BACK_MS,
  dismissOffset,
  dismissProgress,
  dismissVisuals,
  shouldCommitDismiss,
} from "./lightboxDismissMath";
import { prefersReducedMotion } from "./useImageLightboxPager";

/** `transitionend` is the normal finish; this covers a transition the browser never runs. */
const SETTLE_FALLBACK_MS = 400;
/** Below this many pixels of offset there is nothing to animate back. */
const SETTLE_MIN_TRAVEL_PX = 1;

/**
 * The CSS the lightbox applies to the stage, backdrop and chrome lives behind
 * the `data-dismiss` attribute in `styles.css` and reads these custom
 * properties. At rest the attribute and every property are absent.
 */
const DISMISS_ATTRIBUTE = "dismiss";
const VAR_Y = "--lightbox-dismiss-y";
const VAR_SCALE = "--lightbox-dismiss-scale";
const VAR_BACKDROP = "--lightbox-dismiss-backdrop";
const VAR_CHROME = "--lightbox-dismiss-chrome";
const VAR_DURATION = "--lightbox-dismiss-duration";
const VAR_EASING = "--lightbox-dismiss-easing";
const ALL_VARS = [VAR_Y, VAR_SCALE, VAR_BACKDROP, VAR_CHROME, VAR_DURATION, VAR_EASING] as const;

type DismissPhase = "idle" | "dragging" | "settling" | "closing";

interface Frame {
  /** Vertical offset of the image, in px. */
  y: number;
  scale: number;
  backdrop: number;
  chrome: number;
}

const REST_FRAME: Frame = { y: 0, scale: 1, backdrop: 1, chrome: 1 };

function dragFrame(offset: number, height: number): Frame {
  const visuals = dismissVisuals(dismissProgress(offset, height));
  return {
    y: offset,
    scale: visuals.scale,
    backdrop: visuals.backdropOpacity,
    chrome: visuals.chromeOpacity,
  };
}

/** Where the close animation ends: the image off the bottom edge, the backdrop gone. */
function closeFrame(height: number): Frame {
  return { y: height, scale: dismissVisuals(1).scale, backdrop: 0, chrome: 0 };
}

interface FrameTransition {
  ms: number;
  easing: string;
}

function applyFrame(
  root: HTMLElement,
  phase: Exclude<DismissPhase, "idle">,
  frame: Frame,
  transition: FrameTransition | null,
) {
  root.dataset[DISMISS_ATTRIBUTE] = phase;
  root.style.setProperty(VAR_Y, `${frame.y}px`);
  root.style.setProperty(VAR_SCALE, String(frame.scale));
  root.style.setProperty(VAR_BACKDROP, String(frame.backdrop));
  root.style.setProperty(VAR_CHROME, String(frame.chrome));
  root.style.setProperty(VAR_DURATION, `${transition?.ms ?? 0}ms`);
  root.style.setProperty(VAR_EASING, transition?.easing ?? "linear");
}

function clearFrame(root: HTMLElement) {
  delete root.dataset[DISMISS_ATTRIBUTE];
  for (const name of ALL_VARS) root.style.removeProperty(name);
}

/** What the zoom hook's pointer handling drives; the dismiss hook owns the visuals and the close. */
export interface LightboxDismissController {
  /** The vertical lock holds; `dy` is the raw drag since the touch started. */
  drag: (dy: number) => void;
  /** The finger lifted at downward `velocity` (px/ms). Returns whether the release closes the lightbox. */
  release: (dy: number, velocity: number) => boolean;
  /** The gesture was abandoned (second finger, cancel, lost capture): snap back in place. */
  cancel: () => void;
}

/**
 * Swipe-down-to-close for the lightbox. A drag moves the image down (a little
 * up, stretched), shrinks it and fades the backdrop and chrome; a release past
 * the distance or flick threshold slides the image off and closes, any other
 * snaps back. Everything is written as custom properties on the dialog element,
 * so a drag renders nothing in React; React state exists only to arm the
 * fallback timer of a settle. A change of the open page ends a drag or snap-back
 * at once but never a committed close, and the caller's `onClose` runs at most
 * once per commit.
 */
export function useImageLightboxDismiss(options: {
  dialogRef: RefObject<HTMLElement | null>;
  /** Identity of the open page; a drag or snap-back never outlives it, a committed close does. */
  pageKey: string;
  onClose: () => void;
  onConfirmClose?: (() => void) | undefined;
}) {
  const { dialogRef, pageKey, onClose } = options;
  const phaseRef = useRef<DismissPhase>("idle");
  // Displayed offset and viewport height at the latest drag sample; a cancel settles back from here.
  const offsetRef = useRef(0);
  const heightRef = useRef(0);
  // Every settle takes the next token, so a late `transitionend` or timer of an
  // earlier settle can never finish a later one.
  const tokenRef = useRef(0);
  const pendingRef = useRef<{ token: number; kind: "close" | "snap-back" } | null>(null);
  const [settle, setSettle] = useState<{ readonly token: number } | null>(null);

  function rest() {
    pendingRef.current = null;
    phaseRef.current = "idle";
    offsetRef.current = 0;
    const root = dialogRef.current;
    if (root) clearFrame(root);
  }

  /** Ends the settle `token` names; a callback from any other settle does nothing. */
  function finish(token: number) {
    const pending = pendingRef.current;
    if (!pending || pending.token !== token) return;
    pendingRef.current = null;
    // A closed lightbox stays at its final frame until the caller unmounts it.
    if (pending.kind === "close") onClose();
    else rest();
  }

  const finishFromTimer = useEffectEvent(finish);
  useEffect(() => {
    if (!settle) return;
    const { token } = settle;
    const timer = setTimeout(() => finishFromTimer(token), SETTLE_FALLBACK_MS);
    return () => clearTimeout(timer);
  }, [settle]);

  // A drag or snap-back does not survive the open page changing. A committed close
  // does: the user already dismissed the lightbox, so an arrow key or a live gallery
  // update during its animation must not leave it open. (An unmount takes the dialog
  // and the settle's fallback timer with it.)
  const restPageKeyRef = useRef(pageKey);
  useLayoutEffect(() => {
    if (restPageKeyRef.current === pageKey) return;
    restPageKeyRef.current = pageKey;
    if (phaseRef.current === "closing") return;
    pendingRef.current = null;
    phaseRef.current = "idle";
    offsetRef.current = 0;
    const root = dialogRef.current;
    if (root) clearFrame(root);
  }, [pageKey, dialogRef]);

  function beginSettle(
    kind: "close" | "snap-back",
    root: HTMLElement,
    frame: Frame,
    transition: FrameTransition,
  ) {
    const token = tokenRef.current + 1;
    tokenRef.current = token;
    const phase = kind === "close" ? "closing" : "settling";
    pendingRef.current = { token, kind };
    phaseRef.current = phase;
    applyFrame(root, phase, frame, transition);
    setSettle({ token });
  }

  function snapBack(fromOffset: number) {
    const root = dialogRef.current;
    if (!root || prefersReducedMotion() || Math.abs(fromOffset) < SETTLE_MIN_TRAVEL_PX) {
      rest();
      return;
    }
    beginSettle("snap-back", root, REST_FRAME, {
      ms: DISMISS_SNAP_BACK_MS,
      easing: DISMISS_SNAP_BACK_EASING,
    });
  }

  function close(root: HTMLElement, height: number) {
    if (prefersReducedMotion()) {
      pendingRef.current = null;
      phaseRef.current = "closing";
      onClose();
      return;
    }
    beginSettle("close", root, closeFrame(height), {
      ms: DISMISS_CLOSE_MS,
      easing: DISMISS_CLOSE_EASING,
    });
  }

  const controller: LightboxDismissController = {
    drag(dy) {
      if (phaseRef.current === "closing") return;
      const root = dialogRef.current;
      if (!root) return;
      const height = root.clientHeight || window.innerHeight;
      if (!(height > 0)) return;
      if (phaseRef.current !== "dragging") {
        // A drag that starts over a snap-back takes it over: that settle never finishes.
        pendingRef.current = null;
        phaseRef.current = "dragging";
      }
      heightRef.current = height;
      const offset = dismissOffset(dy);
      offsetRef.current = offset;
      applyFrame(root, "dragging", dragFrame(offset, height), null);
    },
    release(dy, velocity) {
      if (phaseRef.current !== "dragging") return false;
      const root = dialogRef.current;
      const offset = dismissOffset(dy);
      if (!root || !shouldCommitDismiss(offset, velocity, heightRef.current)) {
        snapBack(offset);
        return false;
      }
      if (options.onConfirmClose) {
        snapBack(offset);
        options.onConfirmClose();
        return false;
      }
      close(root, heightRef.current);
      return true;
    },
    cancel() {
      if (phaseRef.current !== "dragging") return;
      snapBack(offsetRef.current);
    },
  };

  return {
    controller,
    onTransitionEnd(event: ReactTransitionEvent<HTMLElement>) {
      // The dialog's own backdrop fade runs for exactly as long as the image's
      // move and starts with it, so it is the settle's clock. Transitions of
      // the stage, the slides' images and the chrome bubble up and do not count.
      if (event.target !== event.currentTarget || event.propertyName !== "background-color") {
        return;
      }
      const pending = pendingRef.current;
      if (pending) finish(pending.token);
    },
  };
}

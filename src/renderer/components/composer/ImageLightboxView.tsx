import { useEffect, useEffectEvent, useState } from "react";
import { createPortal } from "react-dom";
import { Brush, ChevronLeft, ChevronRight, X, ZoomIn, ZoomOut } from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import { ImageCanvasEditor } from "./ImageCanvasEditor";
import { EMPTY_CANVAS_HISTORY, type CanvasHistory } from "./imageCanvasHistory";
import { ImageLightboxActions } from "./ImageLightboxActions";
import { lightboxBarClass, LightboxBarButton, LightboxBarDivider } from "./ImageLightboxChrome";
import { floatingGlassSurfaceClass } from "@/renderer/components/layout/floatingGlass";
import { ImageLightboxOriginalStatus } from "./ImageLightboxOriginalStatus";
import { ImageLightboxSlide } from "./ImageLightboxSlide";
import { LightboxThumbnailStrip } from "./ImageLightboxThumbnailStrip";
import { useLightboxSlideRegistry, useLightboxSlideSource } from "./lightboxSlideSource";
import {
  lightboxImageKey,
  lightboxSlideKeys,
  lightboxStageKey,
  type LightboxImage,
} from "./lightboxTypes";
import { useImageLightboxDismiss } from "./useImageLightboxDismiss";
import { trapDialogTab, useImageLightboxFocus } from "./useImageLightboxFocus";
import { useImageLightboxPager } from "./useImageLightboxPager";
import { MIN_SCALE, useImageLightboxZoom } from "./useImageLightboxZoom";

/** Clicks landing on these layers are clicks on the backdrop, not on the image. */
const BACKDROP_CLASSES = [
  "poracode-image-lightbox__stage",
  "poracode-image-lightbox__track",
  "poracode-image-lightbox__slide",
];

/**
 * Source-agnostic fullscreen image and video viewer. Accepts already-resolved
 * image URLs (`data:`, `poracode-local://`, remote) as well as video entries.
 * A gallery pages through a track of up to three slides (previous, current,
 * next) that swipes on touch and stops at both ends; keyboard, buttons and the
 * thumbnail strip switch instantly. A single item renders without that chrome.
 */
export function ImageLightboxView(props: {
  images: readonly LightboxImage[];
  initialIndex: number;
  /** Composer that takes an edited image; defaults to the focused one. */
  composerId?: string | undefined;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const { images, initialIndex, onClose } = props;
  const [index, setIndex] = useState(initialIndex);
  const count = images.length;
  const selected = images[index];
  const isVideo = selected?.kind === "video";
  // Swiping out of a video stage is unsupported, so a video has no neighbors.
  const previousImage = !isVideo && index > 0 ? images[index - 1] : undefined;
  const nextImage = !isVideo ? images[index + 1] : undefined;
  const registry = useLightboxSlideRegistry();
  // Canvas mode keeps the image it was opened with, whatever the gallery does
  // meanwhile. Marks stay per image until the lightbox closes.
  const [canvas, setCanvas] = useState<{ key: string; image: LightboxImage } | null>(null);
  const [canvasHistories, setCanvasHistories] = useState<ReadonlyMap<string, CanvasHistory>>(
    () => new Map(),
  );
  const currentSource = useLightboxSlideSource(selected, "current", registry);
  const previousSource = useLightboxSlideSource(previousImage, "previous", registry);
  const nextSource = useLightboxSlideSource(nextImage, "next", registry);
  const { fullSrc, placeholderSrc } = currentSource;
  const current = selected ? { ...selected, src: fullSrc } : undefined;
  const currentImageKey = selected && !isVideo ? lightboxStageKey(selected) : undefined;
  const slideKeys = lightboxSlideKeys(images);
  const pageKey = `${index}:${slideKeys[index] ?? ""}`;
  const goPrevious = () => setIndex((prev) => Math.max(0, prev - 1));
  const goNext = () => setIndex((prev) => Math.min(count - 1, prev + 1));
  // Destructured so render reads `trackActive` without touching the object that holds `trackRef`.
  const {
    controller: swipeController,
    trackRef,
    trackActive,
    onTransitionEnd: onTrackTransitionEnd,
  } = useImageLightboxPager({
    index,
    count,
    pageKey,
    onIndexChange: setIndex,
  });
  const { dialogRef, closeRef } = useImageLightboxFocus(current !== undefined);
  const { controller: dismissController, onTransitionEnd: onDismissTransitionEnd } =
    useImageLightboxDismiss({ dialogRef, pageKey, onClose });
  const {
    scale,
    maxScale,
    pan,
    animate,
    interacting,
    stageRef,
    imageRef,
    zoomIn,
    zoomOut,
    resetZoom,
    onImageLoad,
    onDoubleClick,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel,
    onLostPointerCapture,
    onClickCapture,
  } = useImageLightboxZoom(
    currentImageKey,
    count > 1 ? swipeController : undefined,
    dismissController,
  );

  // Reset the index when a new lightbox opens, and reset zoom/pan whenever
  // the visible image changes (prop or keyboard/button nav) — tracked during
  // render instead of sync setStates in effects.
  const [prevImageKey, setPrevImageKey] = useState({ initial: initialIndex, current: index });
  if (prevImageKey.initial !== initialIndex || prevImageKey.current !== index) {
    const nextIndex = prevImageKey.initial !== initialIndex ? initialIndex : index;
    setPrevImageKey({ initial: initialIndex, current: nextIndex });
    if (nextIndex !== index) setIndex(nextIndex);
    resetZoom();
  }

  // A live gallery update (a pending host-held blob resolving) replaces the
  // image array while this lightbox stays open: keep the user on the same
  // source by relocating the index, falling back to a clamp when it vanished.
  const [previousImages, setPreviousImages] = useState(images);
  if (previousImages !== images) {
    const previousSrc = lightboxImageKey(previousImages[index]);
    const located = previousSrc
      ? images.findIndex(
          (image) => lightboxImageKey(image) === previousSrc || image.previewSrc === previousSrc,
        )
      : -1;
    const nextIndex = located >= 0 ? located : Math.min(index, Math.max(0, images.length - 1));
    setPreviousImages(images);
    if (located >= 0) setPrevImageKey({ initial: initialIndex, current: nextIndex });
    if (nextIndex !== index) setIndex(nextIndex);
  }

  // The canvas controls unmount, so focus returns to the button that stays.
  const exitCanvas = () => {
    setCanvas(null);
    closeRef.current?.focus({ preventScroll: true });
  };
  const exitCanvasOnEscape = useEffectEvent(exitCanvas);

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.target instanceof Element && e.target.closest('[data-slot="color-picker-popover"]')) {
        // The canvas color picker opens outside the dialog and handles its own keys.
        return;
      } else if (e.key === "Tab") {
        trapDialogTab(e, dialogRef.current);
      } else if (canvas) {
        if (e.key === "Escape") exitCanvasOnEscape();
      } else if (e.key === "Escape") {
        onClose();
      } else if (e.target instanceof HTMLVideoElement) {
        return;
      } else if (e.key === "ArrowLeft") {
        setIndex((prev) => Math.max(0, prev - 1));
      } else if (e.key === "ArrowRight") {
        setIndex((prev) => Math.min(count - 1, prev + 1));
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose, count, dialogRef, canvas]);

  if (!current || !selected) return null;

  const slideKey = (slideIndex: number) => slideKeys[slideIndex] ?? String(slideIndex);
  const originalStatus = isVideo
    ? undefined
    : currentSource.isFailed
      ? "unavailable"
      : placeholderSrc && !currentSource.isDecoded
        ? "loading"
        : undefined;

  // While the original loads, the actions still work when they can read its bytes.
  const actionImage = isVideo
    ? undefined
    : current.src
      ? current
      : current.readBytes && placeholderSrc
        ? { ...current, src: placeholderSrc }
        : undefined;

  return createPortal(
    <div // eslint-disable-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-noninteractive-element-interactions -- backdrop click-to-dismiss is mouse-only by design; Escape (handled via the useEffect above) is the keyboard equivalent
      ref={dialogRef}
      className={`poracode-image-lightbox${canvas ? " poracode-image-lightbox--canvas" : ""}`}
      onClick={(event) => {
        // A click beside the canvas must not discard a drawing.
        if (canvas) return;
        const target = event.target;
        if (
          target === event.currentTarget ||
          (target instanceof HTMLElement &&
            BACKDROP_CLASSES.some((className) => target.classList.contains(className)))
        ) {
          onClose();
        }
      }}
      onTransitionEnd={onDismissTransitionEnd}
      role="dialog"
      aria-modal="true"
      aria-label={current.alt || (isVideo ? t`Video preview` : t`Image preview`)}
    >
      <button
        ref={closeRef}
        type="button"
        className={`${floatingGlassSurfaceClass} poracode-image-lightbox__close`}
        aria-label={canvas ? t`Back to preview` : t`Close preview`}
        onClick={canvas ? exitCanvas : onClose}
      >
        <X className="size-4" />
      </button>

      {count > 1 && !canvas ? (
        <button
          type="button"
          className={`${floatingGlassSurfaceClass} poracode-image-lightbox__nav poracode-image-lightbox__nav--prev`}
          aria-label={t`Previous image`}
          disabled={index <= 0}
          onClick={(e) => {
            e.stopPropagation();
            goPrevious();
          }}
        >
          <ChevronLeft className="size-5" />
        </button>
      ) : null}

      <div
        ref={stageRef}
        className={`poracode-image-lightbox__stage${count > 1 ? " poracode-image-lightbox__stage--with-strip" : ""}`}
        style={{ containerType: "size" }}
        {...(!isVideo
          ? {
              onClickCapture,
              onPointerDown,
              onPointerMove,
              onPointerUp,
              onPointerCancel,
              onLostPointerCapture,
            }
          : {})}
      >
        <div
          ref={trackRef}
          className={`poracode-image-lightbox__track${trackActive ? " poracode-image-lightbox__track--active" : ""}`}
          onTransitionEnd={onTrackTransitionEnd}
        >
          {previousImage ? (
            <ImageLightboxSlide
              key={slideKey(index - 1)}
              image={previousImage}
              position="previous"
              source={previousSource}
              registry={registry}
            />
          ) : null}
          <ImageLightboxSlide
            key={slideKey(index)}
            image={selected}
            position="current"
            source={currentSource}
            registry={registry}
            zoom={{ imageRef, scale, pan, animate, interacting, onDoubleClick, onImageLoad }}
          />
          {nextImage ? (
            <ImageLightboxSlide
              key={slideKey(index + 1)}
              image={nextImage}
              position="next"
              source={nextSource}
              registry={registry}
            />
          ) : null}
        </div>
      </div>

      {count > 1 && !canvas ? (
        <button
          type="button"
          className={`${floatingGlassSurfaceClass} poracode-image-lightbox__nav poracode-image-lightbox__nav--next`}
          aria-label={t`Next image`}
          disabled={index >= count - 1}
          onClick={(e) => {
            e.stopPropagation();
            goNext();
          }}
        >
          <ChevronRight className="size-5" />
        </button>
      ) : null}

      {canvas ? (
        <ImageCanvasEditor
          image={canvas.image}
          composerId={props.composerId}
          history={canvasHistories.get(canvas.key) ?? EMPTY_CANVAS_HISTORY}
          onHistoryChange={(history) =>
            setCanvasHistories((previous) => new Map(previous).set(canvas.key, history))
          }
          onExit={exitCanvas}
          onAttached={onClose}
        />
      ) : (
        <div className="poracode-image-lightbox__footer">
          <div className="poracode-image-lightbox__footer-controls">
            {!isVideo ? (
              <div className={lightboxBarClass}>
                <LightboxBarButton
                  label={t`Zoom out`}
                  icon={ZoomOut}
                  isDisabled={scale <= MIN_SCALE}
                  onPress={zoomOut}
                />
                <span className="poracode-image-lightbox__zoom-value" aria-live="polite">
                  {Math.round(scale * 100)}%
                </span>
                <LightboxBarButton
                  label={t`Zoom in`}
                  icon={ZoomIn}
                  isDisabled={scale >= maxScale}
                  onPress={zoomIn}
                />
                {actionImage ? (
                  <>
                    <LightboxBarDivider />
                    <ImageLightboxActions image={actionImage} />
                    <LightboxBarButton
                      label={t`Switch to canvas mode`}
                      icon={Brush}
                      onPress={() =>
                        setCanvas({ key: lightboxStageKey(selected), image: actionImage })
                      }
                    />
                  </>
                ) : null}
              </div>
            ) : null}
            {originalStatus ? <ImageLightboxOriginalStatus status={originalStatus} /> : null}
            {count > 1 ? (
              <span className={`${lightboxBarClass} poracode-image-lightbox__counter`}>
                {index + 1} / {count}
              </span>
            ) : null}
          </div>
          {count > 1 ? (
            <LightboxThumbnailStrip
              images={images}
              activeIndex={index}
              activeSrc={current.src || placeholderSrc || ""}
              onSelect={setIndex}
            />
          ) : null}
        </div>
      )}
    </div>,
    document.body,
  );
}

import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { toast } from "@heroui/react";
import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { fetchImageBytes, decodeImageToCanvas, encodeCanvas } from "@/renderer/utils/imageActions";
import { imageUrlMetadata } from "@/renderer/utils/imageUrlMetadata";
import { useCurrentComposerImageTarget, type ComposerImage } from "./composerImageTargets";
import { ImageCanvasAreas, type CanvasMargins, onCanvasFieldKeyDown } from "./ImageCanvasAreas";
import { CANVAS_COLORS, ImageCanvasToolbar } from "./ImageCanvasToolbar";
import {
  addCanvasMark,
  canvasAreaAt,
  canvasAreaBounds,
  redoCanvasChange,
  removeCanvasArea,
  saveCanvasArea,
  undoCanvasChange,
  type CanvasArea,
  type CanvasHistory,
} from "./imageCanvasHistory";
import {
  CANVAS_TEXT_LINE_HEIGHT,
  CANVAS_TEXT_WEIGHT,
  canvasTextFont,
  cropCanvas,
  layoutCanvasText,
  paintCanvas,
  paintLiveStroke,
  type CanvasMark,
  type CanvasPoint,
  type CanvasTool,
} from "./imageCanvasMarks";
import type { useImageLightboxZoom } from "./useImageLightboxZoom";
import type { LightboxImage } from "./lightboxTypes";

/** Sizes on screen; dividing by the display scale gives the size in image pixels. */
const STROKE_WIDTH_PX = 4;
const TEXT_SIZE_PX = 20;
/** Shorter drags are slips of the pointer, not arrows, rectangles or prompt boxes. */
const MIN_DRAG_PX = 4;
/** Height the two bars cover at the lower edge of a page. Same as in ImageCanvasEditor.css. */
const PAGE_BARS_PX = 96;
/** iOS Safari's canvas area limit; larger originals are scaled down to it. */
const MAX_CANVAS_PIXELS = 16_777_216;

/** Focus moving between these keeps the text being typed open. */
const TEXT_EDITING_SELECTOR =
  '.poracode-image-canvas__text, [data-slot="color-picker-trigger"], [data-slot="color-picker-popover"]';

/** At module level, so a render (each step of a color drag) does not take focus back. */
function focusTextField(field: HTMLTextAreaElement | null): void {
  field?.focus({ preventScroll: true });
}

interface CanvasBase {
  canvas: HTMLCanvasElement;
  /** Photos stay JPEG: a full-size PNG of one is many times larger. */
  mime: "image/png" | "image/jpeg";
}

interface LiveStroke {
  pointerId: number;
  mark: CanvasMark;
  /** The pen mark's own point list, appended to in place until the stroke ends. */
  points: CanvasPoint[];
}

/** A prompt box being dragged out. */
interface LiveArea {
  pointerId: number;
  from: CanvasPoint;
  to: CanvasPoint;
}

interface TextDraft {
  at: CanvasPoint;
  size: number;
  text: string;
}

/** Frees the pixels now; Safari otherwise counts them against its limit until collected. */
function releaseCanvas(canvas: HTMLCanvasElement): void {
  canvas.width = 0;
  canvas.height = 0;
}

async function loadCanvasBase(image: LightboxImage): Promise<CanvasBase> {
  const data = image.readBytes ? await image.readBytes() : await fetchImageBytes(image.src);
  const mime = image.mime ?? imageUrlMetadata(image.src).mime;
  return {
    canvas: await decodeImageToCanvas(data, mime, MAX_CANVAS_PIXELS),
    mime: data[0] === 0xff && data[1] === 0xd8 ? "image/jpeg" : "image/png",
  };
}

/** File name of the edited copy: the original's name, marked and with the encoded type. */
export function editedImageFileName(
  image: Pick<LightboxImage, "src" | "alt" | "fileName">,
  mime: CanvasBase["mime"],
): string {
  const original = image.fileName ?? imageUrlMetadata(image.src, image.alt).fileName;
  return `${original.replace(/\.[^.]*$/, "")}-edited.${mime === "image/jpeg" ? "jpg" : "png"}`;
}

let measuringContext: CanvasRenderingContext2D | null = null;
function measureText(size: number): (text: string) => number {
  measuringContext ??= document.createElement("canvas").getContext("2d");
  const ctx = measuringContext;
  if (!ctx) return () => 0;
  ctx.font = canvasTextFont(size);
  return (text) => ctx.measureText(text).width;
}

/** Drawing on a page where it is, instead of on an image in the lightbox. */
interface CanvasPage {
  /**
   * Screen size of one picture pixel that puts the still exactly over the page.
   * Without it the still is fitted above the bars.
   */
  readonly scale?: number | undefined;
  readonly onClose: () => void;
}

/**
 * Canvas mode of the image lightbox and the browser: draw and write over one
 * image, then copy, save or attach the result. With prompts written on parts of the image,
 * attaching sends those parts, each with its prompt, instead of the whole. The
 * original is never changed. The history lives in the surface around, so
 * leaving canvas mode and coming back keeps the marks.
 */
export function ImageCanvasEditor(props: {
  image: LightboxImage;
  composerId?: string | undefined;
  /** Takes the images when no composer on screen can. */
  awayComposer?: ReturnType<typeof useCurrentComposerImageTarget>;
  page?: CanvasPage;
  controlsHost?: HTMLDivElement;
  onSaved?: (marks: CanvasHistory["marks"]) => void;
  zoom?: ReturnType<typeof useImageLightboxZoom>;
  history: CanvasHistory;
  onHistoryChange: (history: CanvasHistory) => void;
  onExit: () => void;
  onAttached: () => void;
}) {
  const { t } = useLingui();
  const { image, page, history, onHistoryChange, onExit, onAttached } = props;
  const attachToComposer = useCurrentComposerImageTarget(props.composerId) ?? props.awayComposer;
  const { zoom } = props;
  const localStageRef = useRef<HTMLDivElement>(null);
  const stageRef = zoom?.stageRef ?? localStageRef;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const liveCanvasRef = useRef<HTMLCanvasElement>(null);
  const strokeRef = useRef<LiveStroke | null>(null);
  const liveAreaRef = useRef<LiveArea | null>(null);
  const liveAreaBoxRef = useRef<HTMLDivElement>(null);
  const closedDraftRef = useRef(false);
  const [attaching, setAttaching] = useState(false);
  const [base, setBase] = useState<CanvasBase | null>(null);
  const [stage, setStage] = useState({ width: 0, height: 0 });
  const [tool, setTool] = useState<CanvasTool>("pen");
  const [color, setColor] = useState<string>(CANVAS_COLORS[0].value);
  // At most one of the two is open: starting either finishes the other.
  const [textDraft, setTextDraft] = useState<TextDraft | null>(null);
  const [areaDraft, setAreaDraft] = useState<CanvasArea | null>(null);

  const failToOpen = useEffectEvent(() => {
    toast.danger(t`Unable to open this image in canvas mode.`);
    onExit();
  });
  useEffect(() => {
    if (!image.src && !image.readBytes) return;
    let active = true;
    void loadCanvasBase(image).then(
      (loaded) => {
        if (active) setBase(loaded);
        else releaseCanvas(loaded.canvas);
      },
      () => {
        if (active) failToOpen();
      },
    );
    return () => {
      active = false;
    };
  }, [image]);

  useEffect(() => {
    if (!base) return;
    const picture = canvasRef.current;
    return () => {
      releaseCanvas(base.canvas);
      if (picture) releaseCanvas(picture);
    };
  }, [base]);

  useLayoutEffect(() => {
    const element = stageRef.current;
    if (!element) return;
    const measure = () => setStage({ width: element.clientWidth, height: element.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [stageRef]);

  function paintLive(stroke: CanvasMark | null) {
    if (base && liveCanvasRef.current) {
      paintLiveStroke(liveCanvasRef.current, base.canvas.width, stroke);
    }
  }
  const paintLiveEvent = useEffectEvent(paintLive);
  useLayoutEffect(() => {
    if (!base || !canvasRef.current) return;
    try {
      paintCanvas(canvasRef.current, base.canvas, history.marks);
    } catch {
      // The browser is out of canvas memory.
      failToOpen();
      return;
    }
    // A finished stroke is in the picture now; both change in the same frame.
    paintLiveEvent(strokeRef.current?.mark ?? null);
  }, [base, history.marks]);

  const size = base ? { width: base.canvas.width, height: base.canvas.height } : null;
  const widthFit = size ? stage.width / size.width : 1;
  const heightFit = size ? stage.height / size.height : 1;
  const largest = !size
    ? 1
    : page
      ? // A page keeps its size and scrolls, unless there is room for more.
        Math.max(page.scale ?? 0, heightFit)
      : Math.min(heightFit, 1);
  const fit = Math.min(widthFit, largest) || 1;
  const scale = fit * (zoom?.scale ?? 1);
  const pan = zoom?.pan ?? { x: 0, y: 0 };
  const measureZoom = useEffectEvent(() => {
    if (!size) return;
    zoom?.measureCanvas({
      naturalWidth: size.width,
      naturalHeight: size.height,
      clientWidth: size.width * fit,
      clientHeight: size.height * fit,
    });
  });
  useLayoutEffect(() => {
    if (base && stage.width && stage.height) measureZoom();
  }, [base, stage]);
  const sheet = { width: (size?.width ?? 0) * scale, height: (size?.height ?? 0) * scale };
  const marginY = (stage.height - sheet.height) / 2;
  const margins: CanvasMargins = {
    left: (stage.width - sheet.width) / 2 + pan.x,
    right: (stage.width - sheet.width) / 2 - pan.x,
    ...(page?.scale === undefined
      ? { above: marginY + pan.y, below: marginY - pan.y }
      : { above: 0, below: Math.max(0, 2 * marginY - PAGE_BARS_PX) }),
  };
  // Never finer than the picture itself, so a stroke looks the same once it is finished.
  const liveScale = Math.min(1, scale * window.devicePixelRatio);

  /** Finishes the text or prompt being typed. Returns the history including it. */
  function commitDraft(): CanvasHistory {
    let next = history;
    if (textDraft) {
      setTextDraft(null);
      if (textDraft.text.trim() !== "")
        next = addCanvasMark(history, { kind: "text", color, ...textDraft });
    }
    if (areaDraft) {
      setAreaDraft(null);
      const prompt = areaDraft.prompt.trim();
      // A box is only worth keeping with a prompt; an emptied one keeps its last.
      if (prompt !== "") next = saveCanvasArea(history, { ...areaDraft, prompt });
    }
    if (next !== history) onHistoryChange(next);
    return next;
  }

  // A tab switch or a hidden panel takes the open field away without a blur.
  const keepDraft = useEffectEvent(() => void commitDraft());
  useEffect(() => () => keepDraft(), []);

  const handleKeyDown = useEffectEvent((event: KeyboardEvent) => {
    // The open text field and the picker's hex field keep their own undo.
    if (event.target instanceof Element && event.target.matches('textarea, input[type="text"]')) {
      return;
    }
    if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
    // Beside a page, a composer or terminal keeps its own undo.
    if (
      event.target instanceof Element &&
      event.target !== document.body &&
      !event.target.contains(stageRef.current) &&
      !stageRef.current?.parentElement?.contains(event.target) &&
      !event.target.closest(TEXT_EDITING_SELECTOR)
    ) {
      return;
    }
    const key = event.key.toLowerCase();
    if (key !== "z" && key !== "y") return;
    event.preventDefault();
    if (attaching || strokeRef.current || liveAreaRef.current) return;
    onHistoryChange(
      key === "y" || event.shiftKey ? redoCanvasChange(history) : undoCanvasChange(history),
    );
  });
  useEffect(() => {
    const listener = (event: KeyboardEvent) => handleKeyDown(event);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);

  function imagePoints(
    canvas: HTMLCanvasElement,
    events: readonly { clientX: number; clientY: number }[],
  ): CanvasPoint[] {
    const { left, top } = canvas.getBoundingClientRect();
    return events.map((event) => ({
      x: (event.clientX - left) / scale,
      y: (event.clientY - top) / scale,
    }));
  }

  function onPointerDown(event: ReactPointerEvent<HTMLCanvasElement>) {
    if (!event.isPrimary || event.button !== 0) return;
    // Beside a page, focus may be in the composer; its keys are for the canvas now.
    const surface = stageRef.current?.parentElement;
    if (page && !surface?.contains(document.activeElement)) surface?.focus({ preventScroll: true });
    // A press outside the open field finishes it and does nothing else.
    closedDraftRef.current = textDraft !== null || areaDraft !== null;
    if (closedDraftRef.current) {
      commitDraft();
      return;
    }
    if (tool === "text") return;
    const points = imagePoints(event.currentTarget, [event]);
    const point = points[0]!;
    if (tool === "prompt") {
      event.currentTarget.setPointerCapture(event.pointerId);
      liveAreaRef.current = { pointerId: event.pointerId, from: point, to: point };
      return;
    }
    const width = STROKE_WIDTH_PX / scale;
    const mark: CanvasMark =
      tool === "pen"
        ? { kind: "pen", color, width, points }
        : { kind: tool, color, width, from: point, to: point };
    event.currentTarget.setPointerCapture(event.pointerId);
    strokeRef.current = { pointerId: event.pointerId, mark, points };
    paintLive(mark);
  }

  /** Moves the box's element directly: a drag renders nothing. */
  function showLiveArea(area: LiveArea | null) {
    const box = liveAreaBoxRef.current;
    if (!box) return;
    const bounds = area && size ? canvasAreaBounds(area.from, area.to, size) : null;
    box.style.display = bounds ? "block" : "none";
    if (!bounds) return;
    box.style.left = `${bounds.x * scale}px`;
    box.style.top = `${bounds.y * scale}px`;
    box.style.width = `${bounds.width * scale}px`;
    box.style.height = `${bounds.height * scale}px`;
  }

  function endLiveArea(event: ReactPointerEvent<HTMLCanvasElement>, keep: boolean) {
    const area = liveAreaRef.current;
    if (!area || area.pointerId !== event.pointerId) return;
    liveAreaRef.current = null;
    showLiveArea(null);
    if (!keep || !size) return;
    const { from, to } = area;
    if (Math.hypot(to.x - from.x, to.y - from.y) * scale < MIN_DRAG_PX) {
      const pressed = canvasAreaAt(history.areas, from);
      if (pressed) setAreaDraft(pressed);
      return;
    }
    const bounds = canvasAreaBounds(from, to, size);
    if (bounds) setAreaDraft({ id: crypto.randomUUID(), ...bounds, prompt: "" });
  }

  function onPointerMove(event: ReactPointerEvent<HTMLCanvasElement>) {
    const area = liveAreaRef.current;
    if (area?.pointerId === event.pointerId) {
      area.to = imagePoints(event.currentTarget, [event])[0]!;
      showLiveArea(area);
      return;
    }
    const stroke = strokeRef.current;
    if (!stroke || stroke.pointerId !== event.pointerId) return;
    const { mark } = stroke;
    if (mark.kind === "pen") {
      const samples = event.nativeEvent.getCoalescedEvents?.() ?? [];
      const moves = samples.length > 0 ? samples : [event];
      stroke.points.push(...imagePoints(event.currentTarget, moves));
    } else if (mark.kind !== "text") {
      stroke.mark = { ...mark, to: imagePoints(event.currentTarget, [event])[0]! };
    }
    paintLive(stroke.mark);
  }

  function endStroke(event: ReactPointerEvent<HTMLCanvasElement>, keep: boolean) {
    endLiveArea(event, keep);
    const stroke = strokeRef.current;
    if (!stroke || stroke.pointerId !== event.pointerId) return;
    strokeRef.current = null;
    const { mark } = stroke;
    const slipped =
      (mark.kind === "arrow" || mark.kind === "rectangle") &&
      Math.hypot(mark.to.x - mark.from.x, mark.to.y - mark.from.y) * scale < MIN_DRAG_PX;
    if (keep && !slipped) onHistoryChange(addCanvasMark(history, mark));
    else paintLive(null);
  }

  function onClick(event: ReactMouseEvent<HTMLCanvasElement>) {
    if (tool !== "text" || closedDraftRef.current) return;
    const point = imagePoints(event.currentTarget, [event])[0]!;
    const textSize = TEXT_SIZE_PX / scale;
    // Center the first line on the pointer.
    const y = point.y - (textSize * CANVAS_TEXT_LINE_HEIGHT) / 2;
    setTextDraft({ at: { x: point.x, y }, size: textSize, text: "" });
  }

  /** Leaving the text field finishes the text, unless it is to pick its color. */
  function onTextBlur(event: ReactFocusEvent) {
    // Still focused: the user only went to another window.
    if (event.target === document.activeElement) return;
    const next = event.relatedTarget;
    if (next instanceof Element && next.closest(TEXT_EDITING_SELECTOR)) return;
    commitDraft();
  }

  /** The picture with everything on it, and the prompts written for its parts. */
  function finishPicture() {
    const canvas = canvasRef.current;
    if (!base || !canvas) throw new Error("The image is still loading");
    const { marks, areas } = commitDraft();
    // Text committed just now is not on screen until React renders.
    if (marks !== history.marks) paintCanvas(canvas, base.canvas, marks);
    return { canvas, areas, marks };
  }

  // Each save owns the marks it encoded, even if editing continues during the dialog.
  const savingMarks = useRef(history.marks);
  async function readEditedBytes(mime: CanvasBase["mime"]) {
    const picture = finishPicture();
    savingMarks.current = picture.marks;
    return encodeCanvas(picture.canvas, mime);
  }

  async function attach(send: (images: readonly ComposerImage[]) => void) {
    const { canvas, areas } = finishPicture();
    const toFile = async (picture: HTMLCanvasElement) =>
      new File([await encodeCanvas(picture, outputMime)], outputName, { type: outputMime });
    const images: ComposerImage[] = [];
    for (const { prompt, ...bounds } of areas) {
      const crop = cropCanvas(canvas, bounds);
      try {
        images.push({
          file: await toFile(crop),
          prompt,
          ...(image.sourceUrl ? { sourceUrl: image.sourceUrl } : {}),
        });
      } finally {
        releaseCanvas(crop);
      }
    }
    if (images.length === 0) images.push({ file: await toFile(canvas) });
    // Canvas mode was left while the picture was being encoded.
    if (!canvasRef.current) return;
    onAttached();
    send(images);
  }

  const outputMime = base?.mime ?? "image/png";
  const outputName = editedImageFileName(image, outputMime);
  // The prompt being typed is attached too, so it counts already.
  const isNewPrompt =
    !!areaDraft?.prompt.trim() && history.areas.every((area) => area.id !== areaDraft.id);
  const promptCount = history.areas.length + (isNewPrompt ? 1 : 0);
  const textLayout =
    textDraft && size
      ? layoutCanvasText(
          textDraft.text,
          textDraft.at,
          textDraft.size,
          size,
          measureText(textDraft.size),
        )
      : null;

  return (
    <>
      <div
        ref={stageRef}
        className="poracode-image-canvas__stage"
        data-loaded={size !== null || undefined}
        inert={attaching}
        onPointerDown={
          zoom
            ? (event) => {
                if (
                  event.target !== event.currentTarget &&
                  !(event.target instanceof HTMLCanvasElement)
                )
                  return;
                if (event.pointerType === "touch" && !event.isPrimary) {
                  // A pinch cancels the tentative stroke or prompt started by the first finger.
                  strokeRef.current = null;
                  liveAreaRef.current = null;
                  showLiveArea(null);
                  paintLive(null);
                }
                zoom.onPointerDown(event);
              }
            : undefined
        }
        onPointerMove={zoom?.onPointerMove}
        onPointerUp={zoom?.onPointerUp}
        onPointerCancel={zoom?.onPointerCancel}
        onLostPointerCapture={zoom?.onLostPointerCapture}
        onClickCapture={zoom?.onClickCapture}
      >
        {size ? (
          <div
            className="poracode-image-canvas__sheet"
            style={{ ...sheet, left: pan.x, top: pan.y }}
          >
            <canvas
              ref={canvasRef}
              className="poracode-image-canvas__surface"
              data-tool={tool}
              width={size.width}
              height={size.height}
              role="img"
              aria-label={image.alt || t`Image canvas`}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={(event) => endStroke(event, true)}
              onPointerCancel={(event) => endStroke(event, false)}
              // Keeps focus where it is, so a press cannot blur a text field it just opened.
              onMouseDown={(event) => event.preventDefault()}
              onClick={onClick}
            />
            <canvas
              ref={liveCanvasRef}
              className="poracode-image-canvas__live"
              width={Math.ceil(size.width * liveScale)}
              height={Math.ceil(size.height * liveScale)}
              aria-hidden
            />
            <div
              ref={liveAreaBoxRef}
              className="poracode-image-canvas__area"
              style={{ display: "none" }}
              aria-hidden
            />
            <ImageCanvasAreas
              areas={history.areas}
              draft={areaDraft}
              sheet={sheet}
              margins={margins}
              scale={scale}
              isPrompting={tool === "prompt"}
              onEdit={(area) => {
                commitDraft();
                setAreaDraft(area);
              }}
              onDraftChange={setAreaDraft}
              onDone={commitDraft}
              onCancel={() => setAreaDraft(null)}
              onDelete={(area) => {
                setAreaDraft(null);
                onHistoryChange(removeCanvasArea(history, area.id));
              }}
            />
            {textDraft && textLayout ? (
              <textarea
                ref={focusTextField}
                className="poracode-image-canvas__text"
                aria-label={t`Text`}
                rows={textLayout.lines.length}
                spellCheck={false}
                value={textDraft.text}
                onChange={(event) => setTextDraft({ ...textDraft, text: event.target.value })}
                onKeyDown={(event) =>
                  onCanvasFieldKeyDown(event, commitDraft, () => setTextDraft(null))
                }
                onBlur={onTextBlur}
                style={{
                  left: textLayout.x * scale,
                  top: textLayout.y * scale,
                  width: textLayout.width * scale,
                  height:
                    textLayout.lines.length * textDraft.size * CANVAS_TEXT_LINE_HEIGHT * scale,
                  fontSize: textDraft.size * scale,
                  fontWeight: CANVAS_TEXT_WEIGHT,
                  lineHeight: CANVAS_TEXT_LINE_HEIGHT,
                  color,
                }}
              />
            ) : null}
          </div>
        ) : (
          <span role="status" className="poracode-image-canvas__loading">{t`Loading…`}</span>
        )}
      </div>
      <ImageCanvasToolbar
        controlsHost={props.controlsHost}
        onSaved={() => props.onSaved?.(savingMarks.current)}
        zoom={zoom}
        tool={tool}
        onToolChange={setTool}
        color={color}
        onColorChange={setColor}
        onPickerBlur={onTextBlur}
        onPickerKeyDown={(event) => {
          if (event.key !== "Escape" || !textDraft) return;
          event.stopPropagation();
          setTextDraft(null);
        }}
        canUndo={!attaching && history.past.length > 0}
        canRedo={!attaching && history.future.length > 0}
        onUndo={() => onHistoryChange(undoCanvasChange(history))}
        onRedo={() => onHistoryChange(redoCanvasChange(history))}
        isLoading={!base}
        output={{
          src: image.src,
          alt: image.alt ?? "",
          fileName: outputName,
          mime: outputMime,
          readBytes: () => readEditedBytes(outputMime),
        }}
        readOutputPng={() => readEditedBytes("image/png")}
        {...(page ? { onClose: page.onClose } : {})}
        {...(attachToComposer
          ? {
              attach: {
                label:
                  promptCount > 0
                    ? t`${plural(promptCount, {
                        one: "Attach # prompt to composer",
                        other: "Attach # prompts to composer",
                      })}`
                    : t`Attach to composer`,
                run: async () => {
                  // Attaching can close the editor. Keep every crop on the same revision.
                  if (strokeRef.current || liveAreaRef.current) return;
                  setAttaching(true);
                  try {
                    await attach(attachToComposer);
                  } finally {
                    setAttaching(false);
                  }
                },
              },
            }
          : {})}
      />
    </>
  );
}

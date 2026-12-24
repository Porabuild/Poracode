import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { toast } from "@heroui/react";
import { useLingui } from "@lingui/react/macro";
import { fetchImageBytes, decodeImageToCanvas, encodeCanvas } from "@/renderer/utils/imageActions";
import { imageUrlMetadata } from "@/renderer/utils/imageUrlMetadata";
import { useCurrentComposerImageTarget } from "./composerImageTargets";
import { CANVAS_COLORS, ImageCanvasToolbar } from "./ImageCanvasToolbar";
import {
  addCanvasMark,
  CANVAS_TEXT_LINE_HEIGHT,
  CANVAS_TEXT_WEIGHT,
  canvasTextFont,
  layoutCanvasText,
  paintCanvas,
  paintLiveStroke,
  redoCanvasMark,
  undoCanvasMark,
  type CanvasHistory,
  type CanvasMark,
  type CanvasPoint,
  type CanvasTool,
} from "./imageCanvasMarks";
import type { LightboxImage } from "./lightboxTypes";

/** Sizes on screen; dividing by the display scale gives the size in image pixels. */
const STROKE_WIDTH_PX = 4;
const TEXT_SIZE_PX = 20;
/** Shorter drags are slips of the pointer, not arrows or rectangles. */
const MIN_DRAG_PX = 4;
/** Small images are enlarged on screen so there is room to draw on them. */
const MIN_DISPLAY_EDGE_PX = 480;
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

/**
 * Canvas mode of the image lightbox: draw and write over one image, then copy,
 * save or attach the result. The original is never changed. The history lives
 * in the lightbox, so leaving canvas mode and coming back keeps the marks.
 */
export function ImageCanvasEditor(props: {
  image: LightboxImage;
  composerId: string | undefined;
  history: CanvasHistory;
  onHistoryChange: (history: CanvasHistory) => void;
  onExit: () => void;
  onAttached: () => void;
}) {
  const { t } = useLingui();
  const { image, history, onHistoryChange, onExit, onAttached } = props;
  const attachToComposer = useCurrentComposerImageTarget(props.composerId);
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const liveCanvasRef = useRef<HTMLCanvasElement>(null);
  const strokeRef = useRef<LiveStroke | null>(null);
  const closedTextRef = useRef(false);
  const [base, setBase] = useState<CanvasBase | null>(null);
  const [stage, setStage] = useState({ width: 0, height: 0 });
  const [tool, setTool] = useState<CanvasTool>("pen");
  const [color, setColor] = useState<string>(CANVAS_COLORS[0].value);
  const [textDraft, setTextDraft] = useState<TextDraft | null>(null);

  const failToOpen = useEffectEvent(() => {
    toast.danger(t`Unable to open this image in canvas mode.`);
    onExit();
  });
  useEffect(() => {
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
  }, []);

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
  const scale = size
    ? Math.min(
        stage.width / size.width,
        stage.height / size.height,
        Math.max(1, MIN_DISPLAY_EDGE_PX / Math.max(size.width, size.height)),
      ) || 1
    : 1;
  // Never finer than the picture itself, so a stroke looks the same once it is finished.
  const liveScale = Math.min(1, scale * window.devicePixelRatio);

  /** Turns the open text field into a mark. Returns the marks including it. */
  function commitText(): readonly CanvasMark[] {
    if (!textDraft) return history.marks;
    setTextDraft(null);
    if (textDraft.text.trim() === "") return history.marks;
    const next = addCanvasMark(history, { kind: "text", color, ...textDraft });
    onHistoryChange(next);
    return next.marks;
  }

  const handleKeyDown = useEffectEvent((event: KeyboardEvent) => {
    // The open text field and the picker's hex field keep their own undo.
    if (event.target instanceof Element && event.target.matches('textarea, input[type="text"]')) {
      return;
    }
    if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
    const key = event.key.toLowerCase();
    if (key !== "z" && key !== "y") return;
    event.preventDefault();
    if (strokeRef.current) return;
    onHistoryChange(
      key === "y" || event.shiftKey ? redoCanvasMark(history) : undoCanvasMark(history),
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
    // A press outside the open text field finishes it and does nothing else.
    closedTextRef.current = textDraft !== null;
    if (textDraft) {
      commitText();
      return;
    }
    if (tool === "text") return;
    const points = imagePoints(event.currentTarget, [event]);
    const point = points[0]!;
    const width = STROKE_WIDTH_PX / scale;
    const mark: CanvasMark =
      tool === "pen"
        ? { kind: "pen", color, width, points }
        : { kind: tool, color, width, from: point, to: point };
    event.currentTarget.setPointerCapture(event.pointerId);
    strokeRef.current = { pointerId: event.pointerId, mark, points };
    paintLive(mark);
  }

  function onPointerMove(event: ReactPointerEvent<HTMLCanvasElement>) {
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
    if (tool !== "text" || closedTextRef.current) return;
    const point = imagePoints(event.currentTarget, [event])[0]!;
    const textSize = TEXT_SIZE_PX / scale;
    // Center the first line on the pointer.
    const y = point.y - (textSize * CANVAS_TEXT_LINE_HEIGHT) / 2;
    setTextDraft({ at: { x: point.x, y }, size: textSize, text: "" });
  }

  /** Leaving the text field finishes the text, unless it is to pick its color. */
  function onTextBlur(event: ReactFocusEvent) {
    const next = event.relatedTarget;
    if (next instanceof Element && next.closest(TEXT_EDITING_SELECTOR)) return;
    commitText();
  }

  function onTextKeyDown(event: ReactKeyboardEvent<HTMLTextAreaElement>) {
    // Keys of an input method (229 where `isComposing` is unset) belong to it, Escape included.
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      event.stopPropagation();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      commitText();
    } else if (event.key === "Escape") {
      // Drops the text only; the lightbox handles Escape at the window.
      event.stopPropagation();
      setTextDraft(null);
    }
  }

  async function readEditedBytes(mime: CanvasBase["mime"]) {
    const canvas = canvasRef.current;
    if (!base || !canvas) throw new Error("The image is still loading");
    const marks = commitText();
    // Text committed just now is not on screen until React renders.
    if (marks !== history.marks) paintCanvas(canvas, base.canvas, marks);
    return encodeCanvas(canvas, mime);
  }

  const outputMime = base?.mime ?? "image/png";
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
      <div ref={stageRef} className="poracode-image-canvas__stage">
        {size ? (
          <div
            className="poracode-image-canvas__sheet"
            style={{ width: size.width * scale, height: size.height * scale }}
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
            {textDraft && textLayout ? (
              <textarea
                ref={focusTextField}
                className="poracode-image-canvas__text"
                aria-label={t`Text`}
                rows={textLayout.lines.length}
                spellCheck={false}
                value={textDraft.text}
                onChange={(event) => setTextDraft({ ...textDraft, text: event.target.value })}
                onKeyDown={onTextKeyDown}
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
        canUndo={history.marks.length > 0}
        canRedo={history.undone.length > 0}
        onUndo={() => onHistoryChange(undoCanvasMark(history))}
        onRedo={() => onHistoryChange(redoCanvasMark(history))}
        isLoading={!base}
        output={{
          src: image.src,
          alt: image.alt ?? "",
          fileName: editedImageFileName(image, outputMime),
          mime: outputMime,
          readBytes: () => readEditedBytes(outputMime),
        }}
        readOutputPng={() => readEditedBytes("image/png")}
        {...(attachToComposer
          ? {
              onAttach: (file: File) => {
                // Canvas mode was left while the picture was being encoded.
                if (!stageRef.current) return;
                onAttached();
                attachToComposer(file);
              },
            }
          : {})}
      />
    </>
  );
}

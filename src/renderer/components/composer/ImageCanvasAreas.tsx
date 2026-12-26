import type { CSSProperties, FocusEvent, KeyboardEvent } from "react";
import { Check, Trash2 } from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import { floatingPopoverSurfaceClass } from "@/renderer/components/layout/floatingGlass";
import { LightboxBarButton } from "./ImageLightboxChrome";
import type { CanvasArea } from "./imageCanvasHistory";

interface Size {
  readonly width: number;
  readonly height: number;
}

const PROMPT_WIDTH_PX = 320;
/** Room the prompt needs beside its box, at the tallest it grows. */
const PROMPT_HEIGHT_PX = 144;
const PROMPT_GAP_PX = 8;
/** A comment is readable on a box narrower than this, by running past its edge. */
const LABEL_WIDTH_PX = 240;

/** A label and its distance to the box. */
const LABEL_ROOM_PX = 30;
const LABEL_INSET_PX = 6;

/** Free space around the picture, in screen pixels. */
export interface CanvasMargins {
  readonly left: number;
  readonly right: number;
  readonly above: number;
  readonly below: number;
}

/** Below the box, else above it, else over its lower part. Never past the margins. */
function promptPlacement(
  area: CanvasArea,
  sheet: Size,
  margins: CanvasMargins,
  scale: number,
): CSSProperties {
  const width = Math.min(PROMPT_WIDTH_PX, sheet.width + margins.left + margins.right);
  const top = area.y * scale;
  const bottom = (area.y + area.height) * scale;
  const left = Math.max(
    -margins.left,
    Math.min(area.x * scale, sheet.width + margins.right - width),
  );
  if (sheet.height + margins.below - bottom >= PROMPT_HEIGHT_PX)
    return { width, left, top: bottom + PROMPT_GAP_PX };
  if (top + margins.above >= PROMPT_HEIGHT_PX)
    return { width, left, bottom: sheet.height - top + PROMPT_GAP_PX };
  return { width, left, bottom: sheet.height - bottom + PROMPT_GAP_PX };
}

/** Above the box, else below it, so it does not hide what the box marks; else inside. */
function labelPlacement(
  area: CanvasArea,
  sheet: Size,
  margins: CanvasMargins,
  scale: number,
): CSSProperties {
  const left = area.x * scale + margins.left;
  const width = area.width * scale;
  const roomToRight = sheet.width + margins.left + margins.right - left;
  const beside = `calc(100% + ${LABEL_INSET_PX}px)`;
  const roomBelow = sheet.height + margins.below - (area.y + area.height) * scale;
  const vertical: CSSProperties =
    area.y * scale + margins.above >= LABEL_ROOM_PX
      ? { bottom: beside }
      : roomBelow >= LABEL_ROOM_PX
        ? { top: beside }
        : { top: LABEL_INSET_PX };
  const inset = vertical.top === LABEL_INSET_PX ? LABEL_INSET_PX : 0;
  return {
    ...vertical,
    // A narrow box at the right edge has its label run to the left.
    ...(roomToRight >= Math.min(LABEL_WIDTH_PX, left + width)
      ? { left: inset, maxWidth: Math.min(Math.max(width, LABEL_WIDTH_PX), roomToRight) - inset }
      : { right: inset, maxWidth: Math.min(LABEL_WIDTH_PX, left + width) - inset }),
  };
}

/** Scrolls a page that is taller than its panel, so its prompt is not under the bars. */
function revealPrompt(prompt: HTMLDivElement | null): void {
  prompt?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
}

/** At module level, so a render while typing does not move the caret. */
function focusPrompt(field: HTMLTextAreaElement | null): void {
  if (!field) return;
  field.focus({ preventScroll: true });
  field.setSelectionRange(field.value.length, field.value.length);
}

/** Keys of a field on the canvas: Enter finishes it, Shift+Enter breaks the line, Escape drops it. */
export function onCanvasFieldKeyDown(
  event: KeyboardEvent<HTMLTextAreaElement>,
  onDone: () => void,
  onCancel: () => void,
): void {
  // Keys of an input method (229 where `isComposing` is unset) belong to it, Escape included.
  if (event.nativeEvent.isComposing || event.keyCode === 229) {
    event.stopPropagation();
  } else if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    onDone();
  } else if (event.key === "Escape") {
    // Closes the field only; the surface around handles Escape at the window.
    event.stopPropagation();
    onCancel();
  }
}

/** The numbered boxes with their prompts over the picture, and the field of the open one. */
export function ImageCanvasAreas(props: {
  areas: readonly CanvasArea[];
  /** The area whose prompt is open. A new one is not in `areas` yet. */
  draft: CanvasArea | null;
  sheet: Size;
  margins: CanvasMargins;
  scale: number;
  /** Whether the whole label opens its prompt. Other tools draw through its text. */
  isPrompting: boolean;
  onEdit: (area: CanvasArea) => void;
  onDraftChange: (draft: CanvasArea) => void;
  /** Keeps the prompt. */
  onDone: () => void;
  /** Drops what was typed since the prompt was opened. */
  onCancel: () => void;
  onDelete: (area: CanvasArea) => void;
}) {
  const { t } = useLingui();
  const { areas, draft, scale } = props;
  const isNew = draft !== null && areas.every((area) => area.id !== draft.id);
  const boxes = isNew ? [...areas, draft] : areas;
  const draftNumber = boxes.findIndex((area) => area.id === draft?.id) + 1;

  function onBlur(event: FocusEvent<HTMLDivElement>) {
    // Still focused: the user only went to another window.
    if (event.target === document.activeElement) return;
    if (!event.currentTarget.contains(event.relatedTarget)) props.onDone();
  }

  return (
    <>
      {boxes.map((area, index) => (
        <div
          key={area.id}
          className="poracode-image-canvas__area"
          data-active={area.id === draft?.id || undefined}
          style={{
            left: area.x * scale,
            top: area.y * scale,
            width: area.width * scale,
            height: area.height * scale,
          }}
        >
          {area.id === draft?.id ? null : (
            <button
              type="button"
              className={`${floatingPopoverSurfaceClass} poracode-image-canvas__area-label`}
              style={labelPlacement(area, props.sheet, props.margins, scale)}
              data-pressable={props.isPrompting || undefined}
              aria-label={t`Edit prompt ${index + 1}`}
              title={area.prompt}
              onClick={() => props.onEdit(area)}
            >
              <span className="poracode-image-canvas__area-number">{index + 1}</span>
              <span className="poracode-image-canvas__area-text">{area.prompt}</span>
            </button>
          )}
        </div>
      ))}
      {draft ? (
        <div // eslint-disable-line jsx-a11y/no-static-element-interactions -- not a control: it keeps focus in the field and notices when focus leaves
          key={draft.id}
          ref={revealPrompt}
          className={`${floatingPopoverSurfaceClass} poracode-image-canvas__prompt`}
          style={promptPlacement(draft, props.sheet, props.margins, scale)}
          onBlur={onBlur}
          onMouseDown={(event) => {
            // Safari does not focus buttons: the press would close the prompt before its click.
            if (!(event.target instanceof HTMLTextAreaElement)) event.preventDefault();
          }}
        >
          <span className="poracode-image-canvas__area-number" aria-hidden>
            {draftNumber}
          </span>
          <textarea
            ref={focusPrompt}
            className="poracode-image-canvas__prompt-field"
            aria-label={t`Prompt ${draftNumber}`}
            placeholder={t`Describe what to do here`}
            rows={1}
            value={draft.prompt}
            onChange={(event) => props.onDraftChange({ ...draft, prompt: event.target.value })}
            onKeyDown={(event) => onCanvasFieldKeyDown(event, props.onDone, props.onCancel)}
          />
          <LightboxBarButton
            label={t`Delete prompt`}
            icon={Trash2}
            onPress={() => props.onDelete(draft)}
          />
          <LightboxBarButton
            label={t`Done`}
            icon={Check}
            isPrimary
            isDisabled={draft.prompt.trim() === ""}
            onPress={props.onDone}
          />
        </div>
      ) : null}
    </>
  );
}

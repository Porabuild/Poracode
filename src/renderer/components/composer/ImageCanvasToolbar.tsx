import type { FocusEvent, KeyboardEvent } from "react";
import { msg } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { MoveUpRight, Pencil, Redo2, Square, Type, Undo2, type LucideIcon } from "lucide-react";
import { ImageCanvasCustomColor } from "./ImageCanvasCustomColor";
import { ImageLightboxActions } from "./ImageLightboxActions";
import { lightboxBarClass, LightboxBarButton, LightboxBarDivider } from "./ImageLightboxChrome";
import type { CanvasTool } from "./imageCanvasMarks";
import type { LightboxImage } from "./lightboxTypes";

/** Annotation ink. It is part of the exported picture, so it ignores the app theme. */
export const CANVAS_COLORS = [
  { value: "#ef4444", label: msg`Red` },
  { value: "#facc15", label: msg`Yellow` },
  { value: "#22c55e", label: msg`Green` },
  { value: "#3b82f6", label: msg`Blue` },
  { value: "#ffffff", label: msg`White` },
  { value: "#111111", label: msg`Black` },
] as const;

const TOOLS = [
  { id: "pen", label: msg`Pen`, icon: Pencil },
  { id: "arrow", label: msg`Arrow`, icon: MoveUpRight },
  { id: "rectangle", label: msg`Rectangle`, icon: Square },
  { id: "text", label: msg`Text`, icon: Type },
] as const satisfies readonly { id: CanvasTool; label: unknown; icon: LucideIcon }[];

export function ImageCanvasToolbar(props: {
  tool: CanvasTool;
  onToolChange: (tool: CanvasTool) => void;
  color: string;
  onColorChange: (color: string) => void;
  /** Events of the color picker, which works on text that is still being typed. */
  onPickerBlur: (event: FocusEvent) => void;
  onPickerKeyDown: (event: KeyboardEvent) => void;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  /** The edited picture. It cannot be read while the original loads. */
  output: LightboxImage;
  readOutputPng: () => Promise<Uint8Array<ArrayBuffer>>;
  isLoading: boolean;
  onAttach?: (file: File) => void;
}) {
  const { t } = useLingui();
  return (
    <div className="poracode-image-lightbox__footer">
      <div className="poracode-image-lightbox__footer-controls">
        <div className={lightboxBarClass} role="toolbar" aria-label={t`Drawing tools`}>
          {TOOLS.map((tool) => (
            <LightboxBarButton
              key={tool.id}
              label={t(tool.label)}
              icon={tool.icon}
              pressed={props.tool === tool.id}
              autoFocus={tool.id === "pen"} // eslint-disable-line jsx-a11y/no-autofocus -- the button that opened canvas mode is gone, so focus moves here
              onPress={() => props.onToolChange(tool.id)}
            />
          ))}
          <LightboxBarDivider />
          {CANVAS_COLORS.map((color) => (
            <button
              key={color.value}
              type="button"
              className="poracode-image-canvas__color"
              aria-label={t(color.label)}
              aria-pressed={props.color === color.value}
              // Recolors text being typed without closing its field.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => props.onColorChange(color.value)}
              style={{ color: color.value }}
            />
          ))}
          <div // eslint-disable-line jsx-a11y/no-static-element-interactions -- not a control: it only observes the picker, whose popover's React events pass through here too
            className="contents"
            onBlur={props.onPickerBlur}
            onKeyDown={props.onPickerKeyDown}
          >
            <ImageCanvasCustomColor
              color={props.color}
              isActive={CANVAS_COLORS.every((color) => color.value !== props.color)}
              onColorChange={props.onColorChange}
            />
          </div>
        </div>
        <div className={lightboxBarClass}>
          <LightboxBarButton
            label={t`Undo`}
            icon={Undo2}
            isDisabled={!props.canUndo}
            onPress={props.onUndo}
          />
          <LightboxBarButton
            label={t`Redo`}
            icon={Redo2}
            isDisabled={!props.canRedo}
            onPress={props.onRedo}
          />
          <LightboxBarDivider />
          <ImageLightboxActions
            image={props.output}
            isDisabled={props.isLoading}
            readPngBytes={props.readOutputPng}
            {...(props.onAttach ? { onAttach: props.onAttach } : {})}
          />
        </div>
      </div>
    </div>
  );
}
